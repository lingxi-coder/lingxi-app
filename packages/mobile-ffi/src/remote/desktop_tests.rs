//! Both native adapters run these tests through real signaling, pairing and tunnel RPC.
use super::*;
use remote_control_client::signaling::host_path;
use std::sync::atomic::AtomicUsize;

async fn presence(rig: &Rig, online: bool) {
    rig.host.publish_presence().await;
    let db = &rig.client.core.parts.rtdb;
    let path = host_path(UID, &rig.host.host_id).unwrap();
    let mut record = db.get(&path).await.unwrap();
    record["platform"] = json!("darwin");
    record["online"] = json!(online);
    db.put(&path, &record).await.unwrap();
}

fn state(seq: u64, revision: u64, phase: &str, observe: bool) -> Value {
    let mut value = json!({"version":3,"executor":"Mac Bot","seq":seq,"revision":revision,
                            "blocked":0,"occupied":false});
    if seq > 0 {
        value["observeOnly"] = json!(observe);
        value["phase"] = json!(phase);
    }
    value
}

fn responder(host: &FakeHost, reply: impl Fn(&Value) -> Value + Send + Sync + 'static) {
    host.configure(|config| {
        config.respond = Some(Arc::new(move |method, params| {
            (method == "bot.desktop").then(|| Ok(reply(params)))
        }));
    });
}

async fn wait(grant: &BotDesktopGrant, phase: &str) -> BotDesktopStateFfi {
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut seen = 0;
        loop {
            let next = grant.next_state(seen).await;
            if next.phase == phase {
                return next;
            }
            assert_ne!(seen, next.change, "grant closed before {phase}: {next:?}");
            seen = next.change;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("missing phase {phase}"))
}

async fn authorize(rig: &Rig) -> (Arc<BotDesktopGrant>, String, BotDesktopStateFfi) {
    presence(rig, true).await;
    let grant = rig
        .client
        .grant_bot_desktop(
            "one".into(),
            "Phone Bot".into(),
            rig.host.host_id.clone(),
            "Studio Mac".into(),
        )
        .await
        .unwrap();
    let pairing = wait(&grant, "pairing").await;
    assert_eq!(pairing.code.as_deref().unwrap().len(), 6);
    assert!(!pairing.can_start);
    let id = rig
        .host
        .conns()
        .into_iter()
        .find(|conn| conn.pending)
        .unwrap()
        .conn_id;
    rig.host.approve(&id).await;
    let ready = wait(&grant, "ready").await;
    assert!(ready.can_start && ready.code.is_none());
    (grant, id, ready)
}

async fn start(rig: &Rig, grant: &BotDesktopGrant, change: u64, observe: bool) -> bool {
    grant
        .start_task(
            "one".into(),
            rig.host.host_id.clone(),
            change,
            "Find the report".into(),
            observe,
        )
        .await
}

#[tokio::test(start_paused = true)]
async fn desktop_rechecks_online_mac_and_consent_label_before_dial() {
    let rig = rig();
    let attempt = || {
        rig.client.grant_bot_desktop(
            "one".into(),
            "Phone Bot".into(),
            rig.host.host_id.clone(),
            "Studio Mac".into(),
        )
    };
    assert!(attempt().await.is_err());
    rig.host.publish_presence().await;
    assert!(attempt().await.is_err()); // The fixture does not yet advertise the supported host platform.
    presence(&rig, false).await;
    assert!(attempt().await.is_err());
    presence(&rig, true).await;
    assert!(rig
        .client
        .grant_bot_desktop(
            "one".into(),
            "Phone Bot".into(),
            rig.host.host_id.clone(),
            "Old name".into()
        )
        .await
        .is_err());
    assert!(rig.host.offers_seen().is_empty());
}

#[tokio::test(start_paused = true)]
async fn desktop_pairs_fresh_and_confines_start_stop_to_bot_device_sequence() {
    let rig = rig();
    responder(&rig.host, |p| match p["action"].as_str().unwrap() {
        "subscribe" => state(0, 1, "", true),
        "start" => state(
            p["seq"].as_u64().unwrap(),
            if p["seq"] == 1 { 2 } else { 4 },
            "working",
            p["observeOnly"].as_bool().unwrap(),
        ),
        "stop" => state(1, 3, "stopped", true),
        _ => panic!("unexpected method"),
    });
    let (grant, id, ready) = authorize(&rig).await;
    let init = &requests_of(&rig.host, "initialize")[0];
    assert_eq!(init["app"]["platform"], "bot-desktop");
    assert!(init.get("push_installation_id").is_none());
    assert!(rig.client.connection_state().is_none());
    assert!(rig.store.state.lock().unwrap().identity.is_none());
    assert!(rig.store.state.lock().unwrap().pins.is_empty());
    let host = &rig.host.host_id;
    for (bot, target, task) in [
        ("two", host.as_str(), "work"),
        ("one", "another", "work"),
        ("one", host, "  "),
        ("one", host, "bad\ncommand"),
        ("one", host, "word\u{202e}"),
    ] {
        assert!(
            !grant
                .start_task(bot.into(), target.into(), ready.change, task.into(), true)
                .await
        );
    }
    assert!(
        !grant
            .start_task(
                "one".into(),
                host.clone(),
                ready.change,
                "📔".repeat(601),
                true
            )
            .await
    );
    assert!(start(&rig, &grant, ready.change, true).await);
    let running = wait(&grant, "working").await;
    assert_eq!(running.seq, 1);
    assert!(!start(&rig, &grant, ready.change, false).await);
    assert!(!grant.stop_task("two".into(), host.clone(), 1).await);
    assert!(!grant.stop_task("one".into(), host.clone(), 2).await);
    assert!(grant.stop_task("one".into(), host.clone(), 1).await);
    let stopped = wait(&grant, "stopped").await;
    assert!(stopped.can_start);
    assert!(!start(&rig, &grant, ready.change, true).await);
    assert!(start(&rig, &grant, stopped.change, false).await);
    let next = wait(&grant, "working").await;
    assert_eq!((next.seq, next.observe_only), (2, false));
    assert!(!grant.stop_task("one".into(), host.clone(), 1).await);
    let sent = requests_of(&rig.host, "bot.desktop");
    assert_eq!(sent[0], json!({"version":3,"seq":0,"action":"subscribe"}));
    assert_eq!(
        sent[1],
        json!({"version":3,"seq":1,"action":"start","task":"Find the report","observeOnly":true})
    );
    assert_eq!(sent[2], json!({"version":3,"seq":1,"action":"stop"}));
    assert!(requests_of(&rig.host, "sessions.watch").is_empty());
    rig.host
        .notify(&id, "bot.desktop.state", state(1, 9, "ended", true))
        .await;
    rig.host
        .notify(&id, "bot.desktop.state", state(2, 5, "ended", false))
        .await;
    assert_eq!(wait(&grant, "ended").await.seq, 2);
    grant.revoke();
    let (again, _, _) = authorize(&rig).await;
    let peers = rig.host.conns();
    assert_ne!(peers[0].device_id, peers[1].device_id);
    again.revoke();
}

#[tokio::test(start_paused = true)]
async fn desktop_heartbeat_repairs_missing_push_and_stops_after_completion() {
    let rig = rig();
    let count = Arc::new(AtomicUsize::new(0));
    let beats = count.clone();
    responder(&rig.host, move |p| match p["action"].as_str().unwrap() {
        "subscribe" if p["seq"] == 0 => state(0, 1, "", true),
        "start" => state(1, 2, "confirm", true),
        "heartbeat" => {
            beats.fetch_add(1, Ordering::SeqCst);
            json!({"version":3,"seq":1,"revision":4})
        }
        "subscribe" => state(1, 4, "ended", true),
        _ => panic!("unexpected request"),
    });
    let (grant, _, ready) = authorize(&rig).await;
    assert!(start(&rig, &grant, ready.change, true).await);
    let done = wait(&grant, "ended").await;
    assert!(done.can_start && !done.can_stop);
    tokio::time::advance(Duration::from_secs(7)).await;
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn desktop_revoke_drains_only_exact_stop_receipt_and_never_renews() {
    let rig = rig();
    responder(&rig.host, |p| match p["action"].as_str().unwrap() {
        "subscribe" => state(0, 1, "", true),
        "start" => state(1, 2, "observing", true),
        "stop" => state(1, 3, "stopping", true),
        _ => panic!("unexpected request"),
    });
    let (grant, id, ready) = authorize(&rig).await;
    assert!(start(&rig, &grant, ready.change, true).await);
    wait(&grant, "observing").await;
    grant.revoke();
    let stopping = wait(&grant, "stopping").await;
    assert!(stopping.revoked && !stopping.can_start && !stopping.can_stop);
    assert!(!start(&rig, &grant, stopping.change, true).await);
    until("stop", || requests_of(&rig.host, "bot.desktop").len() == 3).await;
    rig.host
        .notify(&id, "bot.desktop.state", state(1, 2, "ended", true))
        .await;
    rig.host
        .notify(&id, "bot.desktop.state", state(1, 4, "working", true))
        .await;
    rig.host
        .notify(&id, "bot.desktop.state", state(1, 5, "stopped", true))
        .await;
    let receipt = wait(&grant, "stopped").await;
    assert!(receipt.revoked && !receipt.can_start);
    assert_eq!(requests_of(&rig.host, "bot.desktop").len(), 3);
}

#[tokio::test(start_paused = true)]
async fn desktop_timeout_is_unconfirmed_and_stop_is_retryable() {
    let rig = rig();
    let count = AtomicUsize::new(0);
    responder(&rig.host, move |p| match p["action"].as_str().unwrap() {
        "subscribe" => state(0, 1, "", true),
        "start" => state(1, 2, "approval", false),
        "stop" if count.fetch_add(1, Ordering::SeqCst) == 0 => state(1, 3, "stopping", false),
        "stop" => state(1, 4, "stopped", false),
        _ => panic!("unexpected request"),
    });
    let (grant, _, ready) = authorize(&rig).await;
    assert!(start(&rig, &grant, ready.change, false).await);
    wait(&grant, "approval").await;
    assert!(
        grant
            .stop_task("one".into(), rig.host.host_id.clone(), 1)
            .await
    );
    until("stop reached host", || {
        requests_of(&rig.host, "bot.desktop").len() == 3
    })
    .await;
    // Keep the tunnel responsive while withholding only the terminal stop receipt.
    tokio::time::sleep(Duration::from_secs(21)).await;
    let pending = wait(&grant, "unconfirmed").await;
    assert!(!pending.can_start && pending.can_stop, "{pending:?}");
    assert!(
        grant
            .stop_task("one".into(), rig.host.host_id.clone(), 1)
            .await
    );
    wait(&grant, "stopped").await;
}

#[tokio::test(start_paused = true)]
async fn desktop_rejects_malformed_state_and_stale_occupancy() {
    let rig = rig();
    responder(&rig.host, |_| state(0, 1, "", true));
    let (grant, id, ready) = authorize(&rig).await;
    let mut busy = state(0, 2, "", true);
    busy["occupied"] = json!(true);
    rig.host.notify(&id, "bot.desktop.state", busy).await;
    let changed = grant.next_state(ready.change).await;
    assert!(changed.occupied && !changed.can_start);
    assert!(!start(&rig, &grant, ready.change, true).await);
    rig.host
        .notify(&id, "bot.desktop.state", state(1, 3, "working", false))
        .await;
    assert!(wait(&grant, "interrupted").await.revoked);
    tokio::time::advance(Duration::from_secs(30)).await;
    assert_eq!(rig.host.offers_seen().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn desktop_unexpected_approval_or_pairing_code_never_admits_commands() {
    for auto in [true, false] {
        let rig = rig();
        presence(&rig, true).await;
        rig.host.configure(|config| {
            config.skip_pairing = auto;
            config.wrong_pairing_code = !auto;
        });
        let grant = rig
            .client
            .grant_bot_desktop(
                "one".into(),
                "Phone Bot".into(),
                rig.host.host_id.clone(),
                "Studio Mac".into(),
            )
            .await
            .unwrap();
        let state = wait(&grant, "interrupted").await;
        assert!(!state.can_start && state.revoked);
        assert!(requests_of(&rig.host, "bot.desktop").is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn desktop_session_is_distinct_from_regular_viewer_and_ends_on_account_teardown() {
    let rig = rig();
    rig.host.publish_presence().await;
    rig.client.connect(rig.host.host_id.clone()).await.unwrap();
    until("pairing", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Pairing)
    })
    .await;
    let ordinary = rig.host.conns()[0].clone();
    rig.host.approve(&ordinary.conn_id).await;
    until("ready", || {
        rig.recorder
            .states()
            .iter()
            .any(|s| s.phase == RemoteConnectionPhaseFfi::Ready)
    })
    .await;
    let original_identity = rig.store.state.lock().unwrap().identity.clone();
    responder(&rig.host, |p| match p["action"].as_str().unwrap() {
        "subscribe" => state(0, 1, "", true),
        "start" => state(1, 2, "working", true),
        "stop" => state(1, 3, "stopped", true),
        _ => panic!("unexpected request"),
    });
    let (grant, id, ready) = authorize(&rig).await;
    assert_ne!(id, ordinary.conn_id);
    assert_ne!(
        rig.host
            .conns()
            .iter()
            .find(|c| c.conn_id == id)
            .unwrap()
            .device_id,
        ordinary.device_id
    );
    assert!(start(&rig, &grant, ready.change, true).await);
    wait(&grant, "working").await;
    assert_eq!(
        rig.client.connection_state().unwrap().phase,
        RemoteConnectionPhaseFfi::Ready
    );
    assert!(rig.store.state.lock().unwrap().identity == original_identity);
    drop(rig.client);
    assert!(wait(&grant, "stopped").await.revoked);
    assert!(rig
        .host
        .requests()
        .iter()
        .all(|(key, method, _)| method != "bot.desktop" || key == &id));
}

#[tokio::test(start_paused = true)]
async fn desktop_disconnect_does_not_replay_or_report_success() {
    let rig = rig();
    responder(&rig.host, |p| {
        if p["seq"] == 0 {
            state(0, 1, "", true)
        } else {
            state(1, 2, "working", true)
        }
    });
    let (grant, id, ready) = authorize(&rig).await;
    assert!(start(&rig, &grant, ready.change, true).await);
    wait(&grant, "working").await;
    rig.host
        .notify(&id, "bot.desktop.state", json!({"version":3,"closed":true}))
        .await;
    let lost = wait(&grant, "interrupted").await;
    assert!(lost.revoked && !lost.can_start && !lost.can_stop);
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(rig.host.offers_seen().len(), 1);
    assert_eq!(requests_of(&rig.host, "bot.desktop").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn desktop_rejects_wrong_mode_noninteger_revision_and_expired_protocol() {
    for field in ["observeOnly", "revision", "version", "executor", "phase"] {
        let rig = rig();
        responder(&rig.host, |p| {
            if p["seq"] == 0 {
                state(0, 1, "", true)
            } else {
                state(1, 2, "working", true)
            }
        });
        let (grant, id, ready) = authorize(&rig).await;
        assert!(start(&rig, &grant, ready.change, true).await);
        wait(&grant, "working").await;
        let mut raw = state(1, 3, "acting", true);
        raw[field] = match field {
            "observeOnly" => json!(false),
            "revision" => json!(3.25),
            "version" => json!(2),
            "executor" => json!("Other bot"),
            _ => json!("done"),
        };
        rig.host.notify(&id, "bot.desktop.state", raw).await;
        assert!(wait(&grant, "interrupted").await.revoked);
    }
}

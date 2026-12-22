//! Private authenticated Desktop control. No ClientCommand discriminator:
//! an older bridge must never interpret a restricted turn as a plain prompt.
use super::*;
use orchestrator::desktop_assistance::DesktopLease;
use serde_json::json;

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Capabilities,
    Start {
        session_id: String,
        turn_id: u64,
        text: String,
        observe_only: bool,
        events: bool,
    },
    Stop {
        turn_id: u64,
    },
    Renew {
        turn_id: u64,
    },
    Decide {
        turn_id: u64,
        id: u64,
        allow: bool,
    },
}

impl BridgeConnection {
    pub(super) async fn desktop_request(&self, request_id: u64, params: Utf16JsonProjection) {
        let result = self.desktop_command(request_id, params).await;
        let response = match result {
            Ok(None) => return, // start already acknowledged before TurnStarted
            Ok(Some(result)) => Frame::Response(BridgeResponse {
                id: request_id,
                result: Some(result),
                error: None,
            }),
            Err(message) => Self::error_response(request_id, message),
        };
        if let Some(sink) = self.out.lock().await.as_ref() {
            let _ = sink.send(response);
        }
    }

    async fn desktop_command(
        &self,
        request_id: u64,
        params: Utf16JsonProjection,
    ) -> Result<Option<Utf16JsonProjection>, &'static str> {
        let driver = self.driver.as_ref().ok_or("no desktop driver")?;
        let desktop = driver
            .desktop_assistance()
            .ok_or("desktop assistance unavailable")?;
        let command =
            deserialize_source::<Request>(&params).map_err(|_| "invalid desktop request")?;
        let result = match command {
            // Side-effect-free negotiation. A client must verify both features
            // on this connection before entrusting the bridge with a prompt.
            Request::Capabilities => json!({"events": true, "ordered_stop": true}),
            Request::Start {
                session_id,
                turn_id,
                text,
                observe_only,
                events,
            } => {
                if !events
                    || text.trim().is_empty()
                    || text.len() > 8192
                    || turn_id == 0
                    || turn_id > 9007199254740991
                    || driver.current_session_id().await.as_deref() != Some(&session_id)
                    || self.reject_if_policy_refused(None).await
                {
                    return Err("desktop task refused");
                }
                if let Some(router) = &self.router {
                    router.stop_realtime_audio().await;
                }
                // Reserve the same slot as ordinary turns. Never enqueue a desktop
                // seed: the queue cannot carry the lifetime of this authority.
                let (generation, cancel, lease) = {
                    let _handoff = self.turn_handoff.lock().await;
                    if desktop.is_active()
                        || self.active_turn.accepts_turn_events()
                        || self.resume_interactions.accepts_turn_events()
                        || self.queue.has_main_thread_commands().await
                        || driver.current_session_id().await.as_deref() != Some(&session_id)
                    {
                        return Err("desktop session busy");
                    }
                    let reserve = || {
                        self.turn_running
                            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                            .is_ok()
                    };
                    if !match &self.policy_helper_refusal {
                        Some(probe) => probe.with_not_refused(reserve).unwrap_or(false),
                        None => reserve(),
                    } {
                        return Err("desktop session unavailable");
                    }
                    let (generation, cancel) = self
                        .active_turn
                        .begin_with_session(Some(turn_id), Some(session_id));
                    let Some(lease) = desktop.begin(turn_id, observe_only, cancel.clone()) else {
                        self.active_turn.finish(generation);
                        self.turn_running.store(false, Ordering::SeqCst);
                        return Err("desktop task unavailable");
                    };
                    (generation, cancel, lease)
                };
                self.handle_prompt_seed_with_batch(
                    text.into(),
                    vec![],
                    Some(turn_id),
                    None,
                    None,
                    Some(ReservedDesktop {
                        generation,
                        cancel,
                        lease,
                        request_id,
                    }),
                    None,
                )
                .await;
                return Ok(None);
            }
            Request::Renew { turn_id } => {
                if !desktop.renew(turn_id) {
                    return Err("desktop task expired");
                }
                json!({"renewed":turn_id})
            }
            Request::Stop { turn_id } => {
                // Ordered behind Start, including when the start reply was lost.
                // The normal priority Cancel interrupts work immediately.
                let _handoff = self.turn_handoff.lock().await;
                json!({"turn_id":turn_id,"inactive":!desktop.request_stop(turn_id)})
            }
            Request::Decide { turn_id, id, allow } => {
                if self
                    .active_turn
                    .cancellation_target(Some(turn_id))
                    .is_none()
                    || !self.active_turn.accepts_interactions()
                    || !desktop.decide(turn_id, id, allow)
                {
                    return Err("desktop action expired");
                }
                json!({"decided": id})
            }
        };
        serialize_source(&result)
            .map(Some)
            .map_err(|_| "invalid desktop result")
    }
}

pub(super) struct ReservedDesktop {
    pub(super) generation: u64,
    pub(super) cancel: CancellationToken,
    pub(super) lease: DesktopLease,
    pub(super) request_id: u64,
}

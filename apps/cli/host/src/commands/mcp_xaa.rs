//! `mcp xaa` — manage the XAA (SEP-990) IdP connection.
//!
//! XAA lets an MCP server authenticate silently: instead of a per-server OAuth
//! consent, the client caches ONE id_token from a configured identity provider
//! and exchanges it for a per-server access token. This module is the operator
//! surface over that — configure the IdP once (`setup`), obtain the id_token
//! (`login`), inspect (`show`), and revoke (`clear`).
//!
//! The engine underneath (`mcp::xaa_idp`) already existed in full — OIDC
//! discovery, the PKCE browser flow, the id_token cache and its 60s expiry
//! buffer — with no way to reach it from a terminal. Only the writers this
//! surface needs (`save_id_token_from_jwt`, `save_idp_client_secret`,
//! `clear_idp_client_secret`) were added alongside it.
//!
//! Ports `mcpXaaIdp.ts` (`claude mcp xaa`, 2.1.220 @238626210). Message text is
//! byte-faithful to the oracle except that command names in remediation hints
//! are rebranded (`lingxi-cli mcp xaa setup`) — telling a user to run a binary
//! that does not exist would be a defect, not fidelity.

use clap::{Args, Subcommand};
use lingxi_core::host::CredentialStoragePolicy;
use platform_posix::{PosixClock, PosixHttp};
use std::sync::Arc;

use crate::exit_codes::{RUNTIME_ERROR, SUCCESS};

/// Env var carrying the IdP client secret. Reading the secret from the
/// environment rather than argv keeps it out of the process table and shell
/// history; `--client-secret` is only the opt-IN.
const CLIENT_SECRET_ENV: &str = "MCP_XAA_IDP_CLIENT_SECRET";

/// `mcp xaa <sub>`.
#[derive(Debug, Clone, Subcommand)]
pub enum Sub {
    /// Configure the IdP connection (one-time setup for all XAA-enabled servers)
    Setup(SetupArgs),
    /// Cache an IdP id_token so XAA-enabled MCP servers authenticate silently.
    /// Default: run the OIDC browser login. With --id-token: write a
    /// pre-obtained JWT directly (used by conformance/e2e tests where the mock
    /// IdP does not serve /authorize).
    Login(LoginArgs),
    /// Show the current IdP connection config
    Show,
    /// Clear the IdP connection config and cached id_token
    Clear,
}

/// `mcp xaa setup` options.
#[derive(Debug, Clone, Args)]
pub struct SetupArgs {
    /// IdP issuer URL (OIDC discovery)
    #[arg(long)]
    pub issuer: String,
    /// LingXi's client_id at the IdP
    #[arg(long = "client-id")]
    pub client_id: String,
    /// Read IdP client secret from MCP_XAA_IDP_CLIENT_SECRET env var
    #[arg(long = "client-secret")]
    pub client_secret: bool,
    // Typed as a String rather than a u16 so an out-of-range value produces the
    // oracle's message instead of clap's. Deliberately NOT a doc comment: clap
    // renders those into `--help`, and an implementation note has no business
    // in user-facing output.
    /// Fixed loopback callback port (only if IdP does not honor RFC 8252 port-any matching)
    #[arg(long = "callback-port", value_name = "port")]
    pub callback_port: Option<String>,
}

/// `mcp xaa login` options.
#[derive(Debug, Clone, Args)]
pub struct LoginArgs {
    /// Ignore any cached id_token and re-login (useful after IdP-side
    /// revocation)
    #[arg(long)]
    pub force: bool,
    /// Write this pre-obtained id_token directly to cache, skipping the OIDC
    /// browser login
    #[arg(long = "id-token", value_name = "jwt")]
    pub id_token: Option<String>,
}

/// Env gate for the whole `xaa` group.
///
/// The oracle registers this group only when `CLAUDE_CODE_ENABLE_XAA` is
/// truthy (`vZ()`, 2.1.220 @228861934) — `claude mcp xaa show` on a default
/// install answers `error: unknown command 'xaa'`. Registering it
/// unconditionally would advertise an enterprise IdP surface the oracle keeps
/// behind a flag, so the gate is reproduced here.
///
/// `LINGXI_ENABLE_XAA` is accepted alongside the `CLAUDE_CODE_` name, matching
/// how this port handles its other dual-named env flags.
#[must_use]
pub fn xaa_enabled() -> bool {
    ["LINGXI_ENABLE_XAA", "CLAUDE_CODE_ENABLE_XAA"]
        .iter()
        .any(|k| lingxi_core::host::env::is_env_truthy(std::env::var(k).ok().as_deref()))
}

/// Dispatch `mcp xaa`.
pub async fn run(sub: &Sub) -> i32 {
    if !xaa_enabled() {
        // Byte-matches the oracle's commander error for an unregistered group.
        eprintln!("error: unknown command 'xaa'");
        return RUNTIME_ERROR;
    }
    match sub {
        Sub::Setup(a) => run_setup(a).await,
        Sub::Login(a) => run_login(a).await,
        Sub::Show => run_show().await,
        Sub::Clear => run_clear().await,
    }
}

// ---------------------------------------------------------------------------
// Issuer validation (mcpXaaIdp.ts, the `setup` action).
// ---------------------------------------------------------------------------

/// Use the OAuth transport's URL parser for the loopback exception. A manual
/// split can disagree about the host when an authority contains a backslash.
fn parse_issuer(raw: &str) -> Option<reqwest::Url> {
    let (_, rest) = raw.split_once("://")?;
    if rest.starts_with('/') || raw.contains('\\') || raw.chars().any(char::is_whitespace) {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    if !url.username().is_empty() || url.password().is_some() || url.host_str().is_none() {
        return None;
    }
    Some(url)
}

/// Is this a loopback host, for which plain `http://` is permitted?
///
/// RFC 8252 §7.3: a loopback redirect cannot be intercepted off-host, so the
/// https requirement is relaxed there and only there.
fn is_loopback(hostname: &str) -> bool {
    matches!(hostname, "localhost" | "127.0.0.1" | "[::1]")
}

/// Validation outcome for `setup`, so the ordering is testable without a
/// filesystem, a keychain, or a settings file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SetupCheck {
    Ok { callback_port: Option<u16> },
    Err(String),
}

/// Validate `setup` inputs in the oracle's order: issuer parse → issuer scheme
/// → callback port → client-secret env.
///
/// The order is behavioural, not cosmetic. A caller who passes both a bad
/// issuer and a bad port must be told about the issuer first, because fixing
/// the port would not have helped.
pub(crate) fn check_setup(
    issuer: &str,
    callback_port: Option<&str>,
    want_client_secret: bool,
    client_secret_env: Option<&str>,
) -> SetupCheck {
    let Some(parsed) = parse_issuer(issuer) else {
        let display = if issuer.contains(['@', '?', '#']) || issuer.chars().any(char::is_control) {
            "[redacted]"
        } else {
            issuer
        };
        return SetupCheck::Err(format!(
            "Error: --issuer must be a valid URL (got \"{display}\")"
        ));
    };
    let host = parsed.host_str().unwrap_or_default();
    let scheme_ok = parsed.scheme() == "https" || (parsed.scheme() == "http" && is_loopback(host));
    if !scheme_ok {
        let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
        return SetupCheck::Err(format!(
            "Error: --issuer must use https:// (got \"{}://{host}{port}\")",
            parsed.scheme()
        ));
    }
    let port = match callback_port {
        None => None,
        Some(raw) => match raw.trim().parse::<u32>() {
            Ok(n) if (1..=65_535).contains(&n) => Some(n as u16),
            _ => {
                return SetupCheck::Err(
                    "Error: --callback-port must be an integer in [1, 65535]".to_string(),
                )
            }
        },
    };
    if want_client_secret && client_secret_env.is_none_or(str::is_empty) {
        return SetupCheck::Err(format!(
            "Error: --client-secret requires {CLIENT_SECRET_ENV} env var"
        ));
    }
    SetupCheck::Ok {
        callback_port: port,
    }
}

/// Does switching from `prev` to `next` invalidate the cached credentials?
///
/// Either a different issuer (normalized — a trailing slash or a host-case
/// change is not a switch) or a different client_id at the same issuer. In both
/// cases the cached id_token was minted for something that no longer applies,
/// so keeping it would silently authenticate as the wrong principal.
pub(crate) fn credentials_invalidated(
    prev: &mcp::xaa_idp::XaaIdpSettings,
    next_issuer: &str,
    next_client_id: &str,
) -> bool {
    mcp::xaa_idp::issuer_key(&prev.issuer) != mcp::xaa_idp::issuer_key(next_issuer)
        || prev.client_id != next_client_id
}

// ---------------------------------------------------------------------------
// Subcommand bodies.
// ---------------------------------------------------------------------------

async fn run_setup(a: &SetupArgs) -> i32 {
    let env_secret = std::env::var(CLIENT_SECRET_ENV).ok();
    let callback_port = match check_setup(
        &a.issuer,
        a.callback_port.as_deref(),
        a.client_secret,
        env_secret.as_deref(),
    ) {
        SetupCheck::Ok { callback_port } => callback_port,
        SetupCheck::Err(msg) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
    };

    let previous = read_xaa_settings();

    let mut entry = serde_json::Map::new();
    entry.insert("issuer".into(), serde_json::Value::String(a.issuer.clone()));
    entry.insert(
        "clientId".into(),
        serde_json::Value::String(a.client_id.clone()),
    );
    if let Some(p) = callback_port {
        entry.insert("callbackPort".into(), serde_json::Value::from(p));
    }
    if let Err(e) = write_xaa_settings(Some(serde_json::Value::Object(entry))) {
        eprintln!("Error writing settings: {e}");
        return RUNTIME_ERROR;
    }

    // Settings are committed. Everything past here touches the keychain, which
    // is OPTIONAL unless a secret was actually requested: reporting a failure
    // when the user never asked for a secret would say the connection was not
    // configured when in fact it was.
    let storage_and_clock = storage_and_clock().await;

    if let Ok((storage, _)) = &storage_and_clock {
        if let Some(prev) = previous {
            if credentials_invalidated(&prev, &a.issuer, &a.client_id) {
                let _ = mcp::xaa_idp::clear_cached_id_token(storage, &prev.issuer).await;
                let _ = mcp::xaa_idp::clear_idp_client_secret(storage, &prev.issuer).await;
            }
        }
    }

    if a.client_secret {
        if let Some(secret) = env_secret.as_deref() {
            let saved = match &storage_and_clock {
                Ok((storage, clock)) => {
                    mcp::xaa_idp::save_idp_client_secret(storage, clock, &a.issuer, secret).await
                }
                Err(e) => Err(lingxi_core::host::McpError::OAuth(e.clone().into())),
            };
            if let Err(e) = saved {
                eprintln!(
                    "Error: settings written but keychain save failed \u{2014} {e}. \
                     Re-run with --client-secret once keychain is available."
                );
                return RUNTIME_ERROR;
            }
        }
    }

    println!("XAA IdP connection configured for {}", a.issuer);
    SUCCESS
}

async fn run_login(a: &LoginArgs) -> i32 {
    let Some(cfg) = read_xaa_settings() else {
        eprintln!("Error: no XAA IdP connection. Run 'lingxi-cli mcp xaa setup' first.");
        return RUNTIME_ERROR;
    };
    let (storage, clock) = match storage_and_clock().await {
        Ok(v) => v,
        Err(e) => {
            eprintln!("IdP login failed: {e}");
            return RUNTIME_ERROR;
        }
    };

    // `--id-token` short-circuits the browser entirely: cache the JWT as given
    // and report when it expires.
    if let Some(jwt) = a.id_token.as_deref() {
        return match mcp::xaa_idp::save_id_token_from_jwt(&storage, &clock, &cfg.issuer, jwt).await
        {
            Ok(expires_at) => {
                println!(
                    "id_token cached for {} (expires {})",
                    cfg.issuer,
                    lingxi_core::types::iso8601::iso8601_utc(expires_at)
                );
                SUCCESS
            }
            Err(e) => {
                eprintln!("id_token cache write failed: {e}");
                RUNTIME_ERROR
            }
        };
    }

    if a.force {
        let _ = mcp::xaa_idp::clear_cached_id_token(&storage, &cfg.issuer).await;
    }

    match mcp::xaa_idp::get_cached_id_token(&storage, &clock, &cfg.issuer).await {
        Ok(Some(_)) => {
            println!(
                "Already logged in to {} (cached id_token still valid). Use --force to re-login.",
                cfg.issuer
            );
            return SUCCESS;
        }
        Ok(None) => {}
        Err(e) => {
            eprintln!("IdP login failed: {e}");
            return RUNTIME_ERROR;
        }
    }

    println!("Opening browser for IdP login at {}\u{2026}", cfg.issuer);
    let _ = std::io::Write::flush(&mut std::io::stdout());

    let http = match http_transport() {
        Ok(h) => h,
        Err(e) => {
            eprintln!("IdP login failed: {e}");
            return RUNTIME_ERROR;
        }
    };
    let idp_secret = match mcp::xaa_idp::get_idp_client_secret(&storage, &cfg.issuer).await {
        Ok(secret) => secret,
        Err(_) => {
            eprintln!("IdP login failed: cannot read the client secret from credential storage.");
            return RUNTIME_ERROR;
        }
    };
    let on_url: mcp::oauth::OnAuthorizationUrl = Arc::new(|url: &str| {
        super::mcp::open_native_browser(url);
        print!("If the browser did not open, visit:\n  {url}\n");
        let _ = std::io::Write::flush(&mut std::io::stdout());
    });

    match mcp::xaa_idp::acquire_idp_id_token(
        &http,
        &clock,
        &storage,
        &on_url,
        &cfg,
        idp_secret.as_deref(),
    )
    .await
    {
        Ok(_) => {
            println!("Logged in. MCP servers with --xaa will now authenticate silently.");
            SUCCESS
        }
        Err(e) => {
            eprintln!("IdP login failed: {e}");
            RUNTIME_ERROR
        }
    }
}

async fn run_show() -> i32 {
    let Some(cfg) = read_xaa_settings() else {
        println!("No XAA IdP connection configured.");
        return SUCCESS;
    };
    let (storage, clock) = match storage_and_clock().await {
        Ok(v) => v,
        Err(e) => {
            eprintln!("Error reading credential storage: {e}");
            return RUNTIME_ERROR;
        }
    };
    // A storage ERROR is not the same as an absent entry. `unwrap_or(None)`
    // would render a timing-out keychain as "not logged in" / "no secret",
    // which is a claim the command cannot support — and the user would go
    // re-run a login that was never the problem.
    let has_secret = mcp::xaa_idp::get_idp_client_secret(&storage, &cfg.issuer)
        .await
        .map(|v| v.is_some())
        .ok();
    let logged_in = mcp::xaa_idp::get_cached_id_token(&storage, &clock, &cfg.issuer)
        .await
        .map(|v| v.is_some())
        .ok();

    print!("{}", render_show(&cfg, has_secret, logged_in));
    SUCCESS
}

/// The `show` block, as a string so its exact layout is testable.
///
/// Field labels are padded to a fixed column; `Callback port` appears only when
/// one is configured, matching the oracle's conditional write.
/// `has_secret` / `logged_in` are `None` when credential storage could not be
/// read at all — rendered as an explicit unknown rather than as a "no".
pub(crate) fn render_show(
    cfg: &mcp::xaa_idp::XaaIdpSettings,
    has_secret: Option<bool>,
    logged_in: Option<bool>,
) -> String {
    let mut out = String::new();
    out.push_str(&format!("Issuer:        {}\n", cfg.issuer));
    out.push_str(&format!("Client ID:     {}\n", cfg.client_id));
    if let Some(p) = cfg.callback_port {
        out.push_str(&format!("Callback port: {p}\n"));
    }
    out.push_str(&format!(
        "Client secret: {}\n",
        match has_secret {
            Some(true) => "(stored in keychain)",
            Some(false) => "(not set \u{2014} PKCE-only)",
            None => "(unknown \u{2014} credential storage unavailable)",
        }
    ));
    out.push_str(&format!(
        "Logged in:     {}\n",
        match logged_in {
            Some(true) => "yes (id_token cached)",
            Some(false) => "no \u{2014} run 'lingxi-cli mcp xaa login'",
            None => "unknown \u{2014} credential storage unavailable",
        }
    ));
    out.push('\n');
    out
}

async fn run_clear() -> i32 {
    let previous = read_xaa_settings();
    if let Err(e) = write_xaa_settings(None) {
        eprintln!("Error writing settings: {e}");
        return RUNTIME_ERROR;
    }
    if let Some(cfg) = previous {
        if let Ok((storage, _clock)) = storage_and_clock().await {
            let _ = mcp::xaa_idp::clear_cached_id_token(&storage, &cfg.issuer).await;
            let _ = mcp::xaa_idp::clear_idp_client_secret(&storage, &cfg.issuer).await;
        }
    }
    println!("XAA IdP connection cleared");
    SUCCESS
}

// ---------------------------------------------------------------------------
// Settings + runtime plumbing.
// ---------------------------------------------------------------------------

fn user_settings_path() -> std::path::PathBuf {
    crate::run::lingxi_home_dir().join("settings.json")
}

/// Read the `xaaIdp` slice of user settings.
fn read_xaa_settings() -> Option<mcp::xaa_idp::XaaIdpSettings> {
    let raw = std::fs::read_to_string(user_settings_path()).ok()?;
    mcp::xaa_idp::XaaIdpSettings::from_settings_tiers(&[&raw])
}

fn write_xaa_settings(value: Option<serde_json::Value>) -> Result<(), String> {
    write_xaa_settings_at(&user_settings_path(), value)
}

/// Share the locked, atomic writer and refuse to replace unreadable settings.
fn write_xaa_settings_at(
    path: &std::path::Path,
    value: Option<serde_json::Value>,
) -> Result<(), String> {
    migrations::settings_update::update_settings(path, vec![("xaaIdp".into(), value)])
}

async fn storage_and_clock() -> Result<
    (
        Arc<dyn lingxi_core::host::SecureStorage>,
        Arc<dyn lingxi_core::host::Clock>,
    ),
    String,
> {
    let home = crate::run::lingxi_home_dir();
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "default".to_string());
    let storage = credential_storage(user, home.clone(), home.join(".credentials.json"))
        .await
        .map_err(|e| e.to_string())?;
    let clock: Arc<dyn lingxi_core::host::Clock> = Arc::new(PosixClock::new());
    Ok((storage, clock))
}

async fn credential_storage(
    user: String,
    home: std::path::PathBuf,
    credentials_path: std::path::PathBuf,
) -> Result<Arc<dyn lingxi_core::host::SecureStorage>, lingxi_core::host::SecureStorageError> {
    #[cfg(windows)]
    {
        platform_windows::secure_storage_for_policy(
            user,
            home,
            credentials_path,
            CredentialStoragePolicy::NativePreferred,
        )
        .await
    }
    #[cfg(not(windows))]
    {
        platform_posix::secure_storage_for_policy(
            user,
            home,
            credentials_path,
            CredentialStoragePolicy::NativePreferred,
        )
        .await
    }
}

fn http_transport() -> Result<Arc<dyn lingxi_core::host::HttpTransport>, String> {
    Ok(Arc::new(PosixHttp::new()) as Arc<dyn lingxi_core::host::HttpTransport>)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(issuer: &str, client_id: &str) -> mcp::xaa_idp::XaaIdpSettings {
        mcp::xaa_idp::XaaIdpSettings {
            issuer: issuer.into(),
            client_id: client_id.into(),
            callback_port: None,
        }
    }

    // ---- issuer validation ------------------------------------------------

    #[test]
    fn https_issuer_is_accepted() {
        assert_eq!(
            check_setup("https://idp.example", None, false, None),
            SetupCheck::Ok {
                callback_port: None
            }
        );
    }

    #[test]
    fn plain_http_is_rejected_with_scheme_and_host() {
        assert_eq!(
            check_setup("http://idp.example:8080/x", None, false, None),
            SetupCheck::Err(
                "Error: --issuer must use https:// (got \"http://idp.example:8080\")".into()
            )
        );
    }

    #[test]
    fn http_loopback_is_exempt() {
        for host in ["localhost", "127.0.0.1", "[::1]"] {
            assert_eq!(
                check_setup(&format!("http://{host}:9000"), None, false, None),
                SetupCheck::Ok {
                    callback_port: None
                },
                "{host} must be exempt"
            );
        }
    }

    #[test]
    fn a_loopback_lookalike_host_is_not_exempt() {
        // `localhost.evil.com` merely starts with the loopback name.
        match check_setup("http://localhost.evil.com", None, false, None) {
            SetupCheck::Err(m) => assert!(m.contains("must use https://"), "{m}"),
            other => panic!("expected rejection, got {other:?}"),
        }
    }

    #[test]
    fn unparseable_issuer_is_reported_before_scheme() {
        assert_eq!(
            check_setup("not a url", None, false, None),
            SetupCheck::Err("Error: --issuer must be a valid URL (got \"not a url\")".into())
        );
    }

    #[test]
    fn rejects_ambiguous_or_invalid_authorities_without_echoing_credentials() {
        for issuer in [
            "https://localhost:bad",
            "https://host:65536",
            "http://[::1]suffix",
            r"http://remote.example\@localhost",
            "https://user:private@idp.example",
        ] {
            let SetupCheck::Err(message) = check_setup(issuer, None, false, None) else {
                panic!("unexpectedly accepted {issuer}");
            };
            assert!(!message.contains("private"));
        }
    }

    #[test]
    fn issuer_error_precedes_port_error() {
        // Both are wrong; the issuer must be reported, since fixing the port
        // alone would not have helped.
        match check_setup("nope", Some("0"), false, None) {
            SetupCheck::Err(m) => assert!(m.contains("--issuer"), "{m}"),
            other => panic!("expected issuer error, got {other:?}"),
        }
    }

    // ---- callback port ----------------------------------------------------

    #[test]
    fn callback_port_bounds_are_inclusive() {
        for (raw, want) in [("1", Some(1u16)), ("65535", Some(65_535))] {
            assert_eq!(
                check_setup("https://i.example", Some(raw), false, None),
                SetupCheck::Ok {
                    callback_port: want
                }
            );
        }
    }

    #[test]
    fn callback_port_rejects_zero_overflow_and_non_numeric() {
        for raw in ["0", "65536", "abc", "-1", "1.5", ""] {
            assert_eq!(
                check_setup("https://i.example", Some(raw), false, None),
                SetupCheck::Err("Error: --callback-port must be an integer in [1, 65535]".into()),
                "{raw:?} must be rejected"
            );
        }
    }

    // ---- client secret ----------------------------------------------------

    #[test]
    fn client_secret_flag_requires_the_env_var() {
        assert_eq!(
            check_setup("https://i.example", None, true, None),
            SetupCheck::Err(
                "Error: --client-secret requires MCP_XAA_IDP_CLIENT_SECRET env var".into()
            )
        );
    }

    #[test]
    fn an_empty_env_var_counts_as_absent() {
        // Present-but-empty would otherwise store an empty secret and report
        // success, leaving a confidential client silently unauthenticated.
        assert_eq!(
            check_setup("https://i.example", None, true, Some("")),
            SetupCheck::Err(
                "Error: --client-secret requires MCP_XAA_IDP_CLIENT_SECRET env var".into()
            )
        );
    }

    #[test]
    fn env_var_is_ignored_without_the_flag() {
        assert_eq!(
            check_setup("https://i.example", None, false, Some("s3cret")),
            SetupCheck::Ok {
                callback_port: None
            }
        );
    }

    // ---- credential invalidation -----------------------------------------

    #[test]
    fn same_issuer_and_client_keeps_credentials() {
        let prev = settings("https://idp.example/", "client-a");
        assert!(!credentials_invalidated(
            &prev,
            "https://idp.example",
            "client-a"
        ));
    }

    #[test]
    fn changed_client_id_invalidates_credentials() {
        let prev = settings("https://idp.example", "client-a");
        assert!(credentials_invalidated(
            &prev,
            "https://idp.example",
            "client-b"
        ));
    }

    #[test]
    fn changed_issuer_invalidates_credentials() {
        let prev = settings("https://idp.example", "client-a");
        assert!(credentials_invalidated(
            &prev,
            "https://other.example",
            "client-a"
        ));
    }

    #[test]
    fn host_case_alone_is_not_a_change() {
        let prev = settings("https://IdP.Example", "client-a");
        assert!(!credentials_invalidated(
            &prev,
            "https://idp.example",
            "client-a"
        ));
    }

    // ---- settings read-modify-write --------------------------------------

    #[test]
    fn setting_and_clearing_xaa_preserve_unrelated_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings.json");
        let before =
            serde_json::json!({"model":"opus","permissions":{"defaultMode":"acceptEdits"}});
        std::fs::write(&path, before.to_string()).unwrap();
        let settings = serde_json::json!({"issuer":"https://i.example","clientId":"c"});
        write_xaa_settings_at(&path, Some(settings.clone())).unwrap();
        let read =
            || serde_json::from_slice::<serde_json::Value>(&std::fs::read(&path).unwrap()).unwrap();
        let after = read();
        assert_eq!(after["model"], "opus");
        assert_eq!(after["permissions"], before["permissions"]);
        assert_eq!(after["xaaIdp"], settings);
        write_xaa_settings_at(&path, None).unwrap();
        assert_eq!(read(), before);
        write_xaa_settings_at(&path, None).unwrap();
        assert_eq!(read(), before);
    }

    #[test]
    fn absent_settings_file_starts_from_an_empty_object() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("new").join("settings.json");
        write_xaa_settings_at(&path, Some(serde_json::json!({"issuer":"x"}))).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(v["xaaIdp"]["issuer"], "x");
    }

    #[test]
    fn unreadable_or_non_object_settings_are_never_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings.json");
        for before in [b"{ broken".as_slice(), b"[1,2]", b"\xff"] {
            std::fs::write(&path, before).unwrap();
            assert!(write_xaa_settings_at(&path, None).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), before);
        }
    }

    // ---- show rendering ---------------------------------------------------

    #[test]
    fn show_omits_callback_port_when_unset() {
        let out = render_show(
            &settings("https://i.example", "cid"),
            Some(false),
            Some(false),
        );
        assert!(!out.contains("Callback port"), "{out}");
        assert!(
            out.contains("Client secret: (not set \u{2014} PKCE-only)"),
            "{out}"
        );
        assert!(
            out.contains("Logged in:     no \u{2014} run 'lingxi-cli mcp xaa login'"),
            "{out}"
        );
    }

    #[test]
    fn show_includes_callback_port_when_set() {
        let mut cfg = settings("https://i.example", "cid");
        cfg.callback_port = Some(9000);
        let out = render_show(&cfg, Some(true), Some(true));
        assert!(out.contains("Callback port: 9000\n"), "{out}");
        assert!(out.contains("Client secret: (stored in keychain)"), "{out}");
        assert!(
            out.contains("Logged in:     yes (id_token cached)"),
            "{out}"
        );
    }

    #[test]
    fn show_reports_unknown_rather_than_no_when_storage_is_unreadable() {
        // Rendering a storage ERROR as "no" would send the user to re-run a
        // login that was never the problem.
        let out = render_show(&settings("https://i.example", "cid"), None, None);
        assert!(
            out.contains("Client secret: (unknown \u{2014} credential storage unavailable)"),
            "{out}"
        );
        assert!(
            out.contains("Logged in:     unknown \u{2014} credential storage unavailable"),
            "{out}"
        );
        assert!(
            !out.contains("PKCE-only"),
            "must not claim a state it cannot read: {out}"
        );
    }

    #[test]
    fn show_ends_with_a_blank_line() {
        let out = render_show(
            &settings("https://i.example", "cid"),
            Some(false),
            Some(false),
        );
        assert!(out.ends_with("\n\n"), "{out:?}");
    }
}

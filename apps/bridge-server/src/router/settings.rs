use super::EngineCommandRouter;
use crate::settings_bridge::apply_patch;
use crate::settings_bridge::lower_snapshot;
use crate::settings_bridge::permission_destination;
use crate::settings_bridge::permission_paths;
use crate::settings_bridge::permission_rule_from_wire;
use client::adapter::controls::lower_conversation_controls;
use client::adapter::ClientEventSink;
use client::protocol::commands::PermissionBehaviorDto;
use client::protocol::commands::WritableScopeDto;
use client::protocol::events::ClientEvent;
use client::protocol::events::ErrorKindDto;
use client::protocol::text::ClientTextDto;
use std::path::PathBuf;

/// Decode a `ClientCommand::UpdateSettings.patch_json` wire string into the
/// shallow `(key, Option<value>)` patch [`crate::settings_bridge::apply_patch`]
/// expects. A JSON `null` value means "delete this key" (documented on the
/// wire field); any other value means "set this key". Pulled out as a pure
/// function — rather than left inline in [`EngineCommandRouter::apply_settings_patch`]
/// — so the untrusted-input decoding step has its own unit tests independent
/// of a router/sink/settings-context fixture.
///
/// # Errors
/// `patch_json` is not valid JSON, or it parses to something other than a
/// JSON object (a bare array/string/number/bool/null patch is rejected, not
/// silently coerced).
pub(crate) fn parse_settings_patch(
    patch_json: &str,
) -> Result<Vec<(String, Option<serde_json::Value>)>, String> {
    match serde_json::from_str::<serde_json::Value>(patch_json) {
        Ok(serde_json::Value::Object(map)) => Ok(map
            .into_iter()
            .map(|(k, v)| {
                let v = if v.is_null() { None } else { Some(v) };
                (k, v)
            })
            .collect()),
        Ok(other) => Err(format!(
            "settings patch must be a JSON object, got: {other}"
        )),
        Err(e) => Err(format!("settings patch is not valid JSON: {e}")),
    }
}

impl EngineCommandRouter {
    pub(super) async fn apply_fusion_admin(
        &self,
        command: client::protocol::commands::FusionAdminCommandDto,
        sink: &dyn ClientEventSink,
    ) {
        if !super::FUSION_AVAILABLE {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Protocol,
                message: "This configuration action is unavailable.".into(),
            })
            .await;
            return;
        }
        // Main-process credential preparation can fail before slash dispatch.
        // This private action records the already failed invocation and never
        // retries resolution or execution against a potentially changed default.
        if command.action == "record_failure" {
            let display = match command
                .payload_json
                .as_deref()
                .ok_or_else(|| "Fusion failure payload is required".to_string())
                .and_then(parse_fusion_failure)
            {
                Ok((raw, error)) => harness_runtime::desktop::record_fusion_command_failure(
                    self.handle.as_ref(),
                    &raw,
                    &error,
                )
                .await
                .unwrap_or_else(|storage| {
                    format!("{error}\nCould not save the Fusion failure: {storage}")
                }),
                Err(error) => error,
            };
            sink.emit(ClientEvent::SlashCommandResult {
                turn_id: None,
                display: display.into(),
                is_error: true,
            })
            .await;
            return;
        }
        let Some(context) = self.settings.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: "Fusion administration unavailable: missing settings context".into(),
            })
            .await;
            return;
        };
        configuration_admin::fusion_admin::handle_command(context, command, sink).await;
    }

    pub(super) fn reasoning_settings_path(&self) -> Option<PathBuf> {
        self.session_store
            .as_ref()
            .map(|store| store.lingxi_home.join("settings.json"))
    }
    pub(super) fn persisted_reasoning_selection(
        &self,
    ) -> Option<lingxi_core::host::ReasoningSelection> {
        self.reasoning_settings_path().and_then(|path| {
            command_api::builtins::effort::load_reasoning_default_selection_at(&path)
        })
    }
    pub(super) fn persist_reasoning_selection(
        &self,
        selection: &lingxi_core::host::ReasoningSelection,
    ) -> Result<(), String> {
        let Some(path) = self.reasoning_settings_path() else {
            return Ok(());
        };
        command_api::builtins::effort::persist_reasoning_default_selection_at(
            &path,
            Some(selection),
        )
    }
    pub(super) async fn restore_persisted_reasoning_selection(&self) -> Result<(), String> {
        let Some(selection) = self.persisted_reasoning_selection() else {
            return Ok(());
        };
        self.handle
            .set_reasoning_selection(selection)
            .await
            .map_err(|error| error.to_string())?;
        Ok(())
    }
    pub(super) async fn emit_controls_snapshot(&self, sink: &dyn ClientEventSink) {
        let Some(controls) = self.handle.conversation_controls().await else {
            return;
        };
        let fast_mode = self.handle.fast_mode().await;
        let proactivity = self.handle.native_proactivity_snapshot();
        let controls = lower_conversation_controls(controls, proactivity);
        sink.emit(ClientEvent::ConversationControlsChanged { controls })
            .await;

        sink.emit(ClientEvent::FastModeChanged { enabled: fast_mode })
            .await;
    }
    /// Read, merge and emit the layered settings. This listing was defined in
    /// the protocol from the start and, until now, matched the same do-nothing
    /// arm as `Memory`: it logged a debug line and emitted nothing at all.
    ///
    /// Without a settings context there is nothing to read, so it says so
    /// rather than reverting to silence — silence is precisely the defect this
    /// path exists to remove.
    pub(super) async fn emit_settings_snapshot(&self, sink: &dyn ClientEventSink) {
        let Some(context) = self.settings.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: "settings listing unavailable: this connection was built without a \
                          settings context"
                    .to_string()
                    .into(),
            })
            .await;
            return;
        };

        let snapshot = match context.snapshot() {
            Ok(snapshot) => snapshot,
            Err(error) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Internal,
                    message: settings_listing_error_message(&error),
                })
                .await;
                return;
            }
        };
        let lowered = match lower_snapshot(&snapshot) {
            Ok(lowered) => lowered,
            Err(error) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Internal,
                    message: settings_listing_error_message(&error),
                })
                .await;
                return;
            }
        };
        sink.emit(ClientEvent::SettingsSnapshot {
            effective_json: lowered.effective_json,
            provenance_json: lowered.provenance_json,
            files_json: Some(lowered.files_json),
            active_json: Some(lowered.active_json),
            locked: Some(lowered.locked),
            layers_json: Some(lowered.layers_json),
            merged_keys: Some(lowered.merged_keys),
        })
        .await;
    }
    /// Decode `patch_json` via [`parse_settings_patch`] and apply it to
    /// `destination` through [`crate::settings_bridge::apply_patch`]. On
    /// success, resends the settings snapshot so the caller sees the write it
    /// just made reflected back (rather than requiring a separate
    /// `RefreshListings{Settings}` round-trip). On any failure — no settings
    /// context, a patch that fails to parse (see [`parse_settings_patch`]), or
    /// `apply_patch`'s own errors (reserved key, broken destination file,
    /// write failure) — emits the SAME [`ClientEvent::Error`] path the rest of
    /// this router uses, rather than a dedicated failure event.
    pub(super) async fn apply_settings_patch(
        &self,
        destination: WritableScopeDto,
        patch_json: &str,
        sink: &dyn ClientEventSink,
    ) {
        let Some(context) = self.settings.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: "settings update unavailable: this connection was built without a \
                          settings context"
                    .to_string()
                    .into(),
            })
            .await;
            return;
        };

        let patch = match parse_settings_patch(patch_json) {
            Ok(patch) => patch,
            Err(message) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Protocol,
                    message: message.into(),
                })
                .await;
                return;
            }
        };

        if !super::FUSION_AVAILABLE && patch.iter().any(|(key, _)| key == "fusion") {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Protocol,
                message: "This setting is unavailable.".into(),
            })
            .await;
            return;
        }
        if patch
            .iter()
            .any(|(key, _)| matches!(key.as_str(), "providers" | "routing" | "providerRegion"))
        {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Protocol,
                message:
                    "Provider settings are Host-global; use the Host provider settings command."
                        .into(),
            })
            .await;
            return;
        }

        let suggestion_setting = patch
            .iter()
            .find(|(key, _)| key == "promptSuggestionEnabled")
            .and_then(|(_, value)| value.as_ref().and_then(serde_json::Value::as_bool));
        match apply_patch(&context.paths, destination, patch) {
            Ok(()) => {
                if let Some(enabled) = suggestion_setting {
                    let _ = self.handle.prompt_suggestion_setting_changed(enabled).await;
                }
                self.emit_settings_snapshot(sink).await;
            }
            Err(message) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Internal,
                    message: message.into(),
                })
                .await;
            }
        }
    }
    /// Shared preflight for the three persisted-permission commands
    /// ([`ClientCommand::UpdatePermissionRules`],
    /// [`ClientCommand::SetDefaultPermissionMode`],
    /// [`ClientCommand::UpdateWorkspaceDirectories`]): resolve the active
    /// [`SettingsContext`] into the `permission` crate's two-root paths, or
    /// report the same "no settings context" gap
    /// [`Self::apply_settings_patch`] reports on the generic path.
    pub(super) async fn require_permission_paths(
        &self,
        sink: &dyn ClientEventSink,
    ) -> Option<permission::PermissionPaths> {
        let Some(context) = self.settings.as_ref() else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: "permission update unavailable: this connection was built without a \
                          settings context"
                    .to_string()
                    .into(),
            })
            .await;
            return None;
        };
        Some(permission_paths(&context.paths))
    }
    /// Route [`ClientCommand::UpdatePermissionRules`] to
    /// `permission::persist_permission_rule_set` — never reimplementing its
    /// per-destination lock, atomic write, or alias-normalizing de-dup. `add`
    /// and `remove` are each persisted in their own call (the persister does
    /// one same-behavior set per transaction); a rule string is never
    /// rejected here — [`permission_rule_from_wire`] parses infallibly,
    /// matching claude-code's own parser.
    pub(super) async fn apply_permission_rule_update(
        &self,
        destination: WritableScopeDto,
        behavior: PermissionBehaviorDto,
        add: Vec<String>,
        remove: Vec<String>,
        sink: &dyn ClientEventSink,
    ) {
        let Some(paths) = self.require_permission_paths(sink).await else {
            return;
        };
        let dest = permission_destination(destination);
        let to_add: Vec<permission::PermissionRule> = add
            .iter()
            .map(|raw| permission_rule_from_wire(raw, behavior, destination))
            .collect();
        let to_remove: Vec<permission::PermissionRule> = remove
            .iter()
            .map(|raw| permission_rule_from_wire(raw, behavior, destination))
            .collect();

        let mut changed = false;
        for (rules, add_flag) in [(&to_add, true), (&to_remove, false)] {
            if rules.is_empty() {
                continue;
            }
            match permission::persist_permission_rule_set(rules, add_flag, dest, &paths).await {
                Ok(did_change) => changed |= did_change,
                Err(error) => {
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Internal,
                        message: format!("failed to persist permission rules: {error}").into(),
                    })
                    .await;
                    // `add` and `remove` are two SEPARATE transactions. If the
                    // `add` half already landed durably before this half
                    // errored, the file has genuinely changed — telling the
                    // caller only "it failed" would leave its view of
                    // settings stale and silently wrong. The error still says
                    // the operation did not complete; the snapshot says what
                    // is actually on disk now. Both are true.
                    if changed {
                        self.emit_settings_snapshot(sink).await;
                    }
                    return;
                }
            }
        }

        if changed {
            self.emit_settings_snapshot(sink).await;
        } else {
            // Ok(false) with no error means nothing on disk actually moved —
            // an empty add/remove set, or every entry already matched what
            // was there. Silence here would look identical to a successful
            // write from the caller's side, so it is reported rather than
            // swallowed.
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Rejected,
                message: "no permission rule changed: `add`/`remove` were empty, or every \
                          entry already matched the file"
                    .to_string()
                    .into(),
            })
            .await;
        }
    }
    /// Route [`ClientCommand::SetDefaultPermissionMode`] to
    /// `permission::persist_permission_mode`. Distinct from the
    /// session-scoped [`ClientCommand::SetPermissionMode`]: this writes the
    /// DEFAULT mode a future session boots into. `persist_permission_mode`
    /// deliberately refuses to persist `"bypassPermissions"` (a security
    /// property — persisting it would silently re-enter bypass mode on the
    /// next session load), and that refusal is reported here rather than
    /// swallowed.
    pub(super) async fn apply_default_permission_mode(
        &self,
        destination: WritableScopeDto,
        mode: String,
        sink: &dyn ClientEventSink,
    ) {
        let Some(paths) = self.require_permission_paths(sink).await else {
            return;
        };
        let dest = permission_destination(destination);
        match permission::persist_permission_mode(&mode, dest, &paths).await {
            Ok(true) => self.emit_settings_snapshot(sink).await,
            Ok(false) if mode == "bypassPermissions" => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Rejected,
                    message: "`bypassPermissions` is session-scoped and is deliberately never \
                              persisted as the default mode"
                        .to_string()
                        .into(),
                })
                .await;
            }
            Ok(false) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Rejected,
                    message: format!(
                        "default permission mode was not persisted: `{mode}` is unrecognized, \
                         or already the current default"
                    )
                    .into(),
                })
                .await;
            }
            Err(error) => {
                sink.emit(ClientEvent::Error {
                    kind: ErrorKindDto::Internal,
                    message: format!("failed to persist default permission mode: {error}").into(),
                })
                .await;
            }
        }
    }
    /// Route [`ClientCommand::UpdateWorkspaceDirectories`] to
    /// `permission::persist_workspace_directories`, the same
    /// add-then-remove, report-if-nothing-changed shape as
    /// [`Self::apply_permission_rule_update`].
    pub(super) async fn apply_workspace_directories_update(
        &self,
        destination: WritableScopeDto,
        add: Vec<String>,
        remove: Vec<String>,
        sink: &dyn ClientEventSink,
    ) {
        let Some(paths) = self.require_permission_paths(sink).await else {
            return;
        };
        let dest = permission_destination(destination);

        let mut changed = false;
        for (directories, add_flag) in [(&add, true), (&remove, false)] {
            if directories.is_empty() {
                continue;
            }
            match permission::persist_workspace_directories(directories, add_flag, dest, &paths)
                .await
            {
                Ok(did_change) => changed |= did_change,
                Err(error) => {
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Internal,
                        message: format!("failed to persist workspace directories: {error}").into(),
                    })
                    .await;
                    // Same honesty property as `apply_permission_rule_update`:
                    // `add` and `remove` are two SEPARATE transactions, so an
                    // `add` that already landed before `remove` errored is a
                    // real, durable change. Report it alongside the error
                    // rather than leaving the caller's view stale.
                    if changed {
                        self.emit_settings_snapshot(sink).await;
                    }
                    return;
                }
            }
        }

        if changed {
            self.emit_settings_snapshot(sink).await;
        } else {
            sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Rejected,
                message: "no workspace directory changed: `add`/`remove` were empty, or every \
                          entry already matched the file"
                    .to_string()
                    .into(),
            })
            .await;
        }
    }
}
fn settings_listing_error_message(error: &lingxi_core::settings::SettingsError) -> ClientTextDto {
    let mut units: Vec<u16> = "settings listing failed: ".encode_utf16().collect();
    units.extend(
        error
            .message_projection()
            .string_units("")
            .expect("settings error message is a root string"),
    );
    ClientTextDto::from_code_units(units)
}

#[cfg(test)]
mod error_text_tests {
    use super::settings_listing_error_message;
    use lingxi_core::settings::SettingsError;
    use lingxi_core::types::utf16_json::Utf16JsonProjection;

    #[test]
    fn settings_listing_error_keeps_source_surrogate_after_prefix() {
        let message = Utf16JsonProjection::root_string("�".into(), vec![0xd800]).unwrap();
        let diagnostics = Utf16JsonProjection::object(Vec::new()).unwrap();
        let error = SettingsError::source_failure("managed", message, diagnostics, None);

        assert_eq!(
            settings_listing_error_message(&error).code_units,
            "settings listing failed: "
                .encode_utf16()
                .chain([0xd800])
                .collect::<Vec<_>>(),
        );
    }
}

fn parse_fusion_failure(payload: &str) -> Result<(String, String), String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Failure {
        raw: String,
        error: String,
    }
    let failure: Failure = serde_json::from_str(payload)
        .map_err(|error| format!("Invalid Fusion failure payload: {error}"))?;
    if failure.raw.len() > 131_072 || failure.error.len() > 32_768 {
        return Err("Fusion failure payload is too large".into());
    }
    Ok((failure.raw, failure.error))
}

#[cfg(test)]
mod fusion_failure_tests {
    use super::parse_fusion_failure;

    #[test]
    fn failure_payload_is_strict_and_bounded() {
        let payload = serde_json::json!({"raw":"/fusion --strategy user:review inspect", "error":"Unavailable"});
        assert_eq!(
            parse_fusion_failure(&payload.to_string()).unwrap(),
            (
                "/fusion --strategy user:review inspect".into(),
                "Unavailable".into(),
            )
        );
        assert!(parse_fusion_failure(r#"{"raw":"/fusion inspect"}"#).is_err());
        assert!(parse_fusion_failure(
            r#"{"raw":"/fusion inspect","error":"unavailable","strategy":"user:other"}"#
        )
        .is_err());
        assert!(parse_fusion_failure(
            &serde_json::json!({"raw":"/fusion inspect","error":"x".repeat(32_769)}).to_string()
        )
        .is_err());
    }
}

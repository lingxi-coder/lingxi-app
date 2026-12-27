//! Product effort choices. Provider defaults remain internal runtime state.
use std::sync::Arc;

use async_trait::async_trait;
use command_api::model::{BuiltinCommandHandler, CommandResult};
use command_api::parser::ParsedSlashCommand;
use lingxi_core::host::effort::{
    javascript_whitespace, trim_js_whitespace, EffortCommandSnapshot, LEVELS,
};
use lingxi_core::host::{OrchestratorHandle, ReasoningSelection};
use lingxi_core::types::utf16_json::Utf16JsonProjection;

fn projection_from_utf16(code_units: Vec<u16>) -> Utf16JsonProjection {
    let display = String::from_utf16_lossy(&code_units);
    Utf16JsonProjection::root_string(display, code_units)
        .expect("display text is derived from the same exact UTF-16 units")
}

fn invalid_argument_display(raw_args: &[u16], choices: &str) -> Utf16JsonProjection {
    let mut code_units = "Unknown option: ".encode_utf16().collect::<Vec<_>>();
    code_units.extend_from_slice(raw_args);
    code_units.extend(". Options: ".encode_utf16());
    code_units.extend(choices.encode_utf16());
    projection_from_utf16(code_units)
}

fn is_ultracode_option(value: &str) -> bool {
    matches!(
        value
            .split(javascript_whitespace)
            .filter(|token| !token.is_empty())
            .collect::<Vec<_>>()
            .as_slice(),
        ["ultracode"] | ["ultracode", "on"] | ["ultracode", "off"]
    )
}

/// One provider-filtered choice set for typeahead, /help and validation.
struct EffortChoices {
    levels: Vec<&'static str>,
    ultra: bool,
}

impl EffortChoices {
    async fn read(
        handle: &dyn OrchestratorHandle,
        snapshot: Option<&EffortCommandSnapshot>,
    ) -> Self {
        let controls = handle.conversation_controls().await;
        let levels = LEVELS
            .into_iter()
            .filter(|level| {
                controls.as_ref().is_some_and(|controls| {
                    controls.reasoning_spec.available.iter().any(|selection| {
                    matches!(selection, ReasoningSelection::Level { id } if id == *level)
                })
                })
            })
            .collect();
        let ultra = snapshot.is_some_and(|snapshot| snapshot.capabilities.xhigh)
            && handle.dynamic_workflows_enabled().await;
        Self { levels, ultra }
    }

    fn options(&self, separator: &str) -> String {
        let mut options = self.levels.clone();
        options.push("auto");
        if self.ultra {
            options.push("ultracode [on|off]");
        }
        options.join(separator)
    }

    fn help(&self) -> String {
        let mut text = format!("Usage: /effort [{}]\nEffort levels:", self.options("|"));
        for level in &self.levels {
            text.push_str(match *level {
                "low" => "\n- low: Quick, straightforward implementation",
                "medium" => "\n- medium: Balanced approach with standard testing",
                "high" => "\n- high: Comprehensive implementation with extensive testing",
                "xhigh" => {
                    "\n- xhigh: Extended reasoning with thorough analysis (on supported models)"
                }
                "max" => "\n- max: Maximum capability with deepest reasoning (on supported models)",
                _ => continue,
            });
        }
        text.push_str("\n- auto: Use the default effort level for your model");
        if self.ultra {
            text.push_str("\nUltracode (any effort level, this session only):\n- ultracode [on|off]: dynamic workflows on every task");
        }
        text
    }
}

/// Resolve the hint off the UI thread when refreshing the slash menu. A
/// missing snapshot falls back to the generic host hint.
pub async fn effort_argument_hint(handle: &dyn OrchestratorHandle) -> Option<String> {
    let snapshot = handle.effort_command_snapshot().await.ok()??;
    let choices = EffortChoices::read(handle, Some(&snapshot)).await;
    Some(format!("[{}]", choices.options("|")))
}

pub(crate) struct EffortHandler {
    handle: Arc<dyn OrchestratorHandle>,
}

impl EffortHandler {
    pub(crate) fn new(handle: Arc<dyn OrchestratorHandle>) -> Self {
        Self { handle }
    }
}

#[async_trait]
impl BuiltinCommandHandler for EffortHandler {
    async fn handle(&self, args: &ParsedSlashCommand) -> CommandResult {
        let raw_args_units = args.raw_args.string_units("").unwrap_or_default();
        // `raw_args_utf8` refuses a source projection with an isolated surrogate;
        // that input can still be shown in an error projection below without
        // replacing its exact UTF-16 code unit.
        let value = args
            .raw_args_utf8()
            .map(|raw| trim_js_whitespace(raw).to_ascii_lowercase());
        let snapshot = match self.handle.effort_command_snapshot().await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                return CommandResult::Done {
                    display: Some(format!("Failed to read effort state: {error}").into()),
                };
            }
        };
        if let Some(query @ ("current" | "status")) = value.as_deref() {
            // The runtime knows whether the level is automatic, capped or
            // explicit. Keep the provider fallback when no snapshot exists.
            if snapshot.is_some() {
                let mut request = args.clone();
                request.raw_args = query.into();
                return command_api::builtins::effort::EffortHandler::new(self.handle.clone())
                    .handle(&request)
                    .await;
            }
            let level = self
                .handle
                .current_effort()
                .await
                .unwrap_or_else(|| "Model default".into());
            return CommandResult::Done {
                display: Some(format!("Current effort level: {level}").into()),
            };
        }
        let choices = EffortChoices::read(self.handle.as_ref(), snapshot.as_ref()).await;
        // Keep the product's "unset" and "med" spellings accepted.
        if value.as_deref().is_some_and(|value| {
            matches!(value, "auto" | "unset")
                || choices.levels.contains(&value)
                || (value == "med" && choices.levels.contains(&"medium"))
                || (choices.ultra && is_ultracode_option(value))
        }) {
            return command_api::builtins::effort::EffortHandler::new(self.handle.clone())
                .handle(args)
                .await;
        }

        let display = match value.as_deref() {
            Some(value) if matches!(value, "" | "help" | "-h" | "--help") => choices.help().into(),
            Some(_) | None => invalid_argument_display(&raw_args_units, &choices.options(", ")),
        };
        CommandResult::Done {
            display: Some(display),
        }
    }

    fn name(&self) -> &str {
        "effort"
    }
    fn description(&self) -> &str {
        "Set the model's effort level"
    }
    fn argument_hint(&self) -> Option<&str> {
        Some("[level|auto|unset]")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lingxi_core::host::effort::{EffortCapabilities, EffortCommandSnapshot, EffortState};
    use lingxi_core::host::effort_table::SessionEffort;
    use lingxi_core::host::{
        ConversationControls, PermissionControlState, ReasoningControlSpec, StatusSnapshot,
    };
    use lingxi_core::types::utf16_json::Utf16JsonProjection;
    use orchestrator::test_support::MockOrchestratorHandle;

    fn parsed(args: &str) -> ParsedSlashCommand {
        command_api::parser::parse_slash_command(&Utf16JsonProjection::from(format!(
            "/effort {args}"
        )))
        .expect("valid effort command")
    }

    fn parsed_units(raw_args: &[u16]) -> ParsedSlashCommand {
        let mut input_units = "/effort ".encode_utf16().collect::<Vec<_>>();
        input_units.extend_from_slice(raw_args);
        let input = projection_from_utf16(input_units);
        command_api::parser::parse_slash_command(&input).expect("valid effort command")
    }

    #[tokio::test]
    async fn auto_and_unset_clear_a_previously_selected_effort_level() {
        let handle = Arc::new(MockOrchestratorHandle::new());
        let model = "anthropic/claude-sonnet-4-5";
        handle.set_status_snapshot(StatusSnapshot {
            model: model.into(),
            ..StatusSnapshot::default()
        });
        handle.set_conversation_controls(ConversationControls {
            plan_active: false,
            model_reference: model.into(),
            permission: PermissionControlState {
                requested: "default".into(),
                effective: "default".into(),
                modes: Vec::new(),
            },
            requested_reasoning_selection: ReasoningSelection::Automatic,
            effective_reasoning_selection: ReasoningSelection::Automatic,
            reasoning_spec: ReasoningControlSpec {
                available: LEVELS
                    .into_iter()
                    .map(|id| ReasoningSelection::Level { id: id.into() })
                    .collect(),
                selections_persistable: true,
                budget_range: None,
                provider_default: ReasoningSelection::Automatic,
                forced: false,
                modifiable: true,
                disabled_reason: None,
            },
        });

        let base = EffortCommandSnapshot {
            model: model.into(),
            settings_key: "claude-sonnet-4-5".into(),
            session: SessionEffort::Default,
            primary: None,
            capabilities: EffortCapabilities {
                supported: true,
                max: true,
                xhigh: true,
                thinking_disabled_cap: false,
            },
            state: EffortState::default(),
            user_settings_path: None,
            save_default: false,
            organization_start_effort: None,
        };
        handle.set_effort_command_source(move |active_model, session| {
            let mut snapshot = base.clone();
            snapshot.model = active_model.into();
            snapshot.primary = match &session {
                SessionEffort::Level(value) => Some(value.clone()),
                SessionEffort::Inherit | SessionEffort::Default => None,
            };
            snapshot.session = session;
            Ok(Some(snapshot))
        });

        handle.set_dynamic_workflows_gate(true, false);
        assert_eq!(
            effort_argument_hint(handle.as_ref()).await.as_deref(),
            Some("[low|medium|high|xhigh|max|auto|ultracode [on|off]]")
        );
        handle.set_dynamic_workflows_gate(false, false);
        assert_eq!(
            effort_argument_hint(handle.as_ref()).await.as_deref(),
            Some("[low|medium|high|xhigh|max|auto]")
        );
        let handler = EffortHandler::new(handle.clone());
        for reset in ["auto", "unset"] {
            handler.handle(&parsed("high")).await;
            assert_eq!(
                handle
                    .effort_command_snapshot()
                    .await
                    .unwrap()
                    .unwrap()
                    .session,
                SessionEffort::Level(serde_json::Value::String("high".into()))
            );

            handler.handle(&parsed(reset)).await;
            assert_eq!(
                handle
                    .effort_command_snapshot()
                    .await
                    .unwrap()
                    .unwrap()
                    .session,
                SessionEffort::Default,
                "{reset} clears the current session override"
            );
            assert_eq!(handle.current_effort().await, None);
        }
    }

    #[tokio::test]
    async fn ultracode_accepts_ascii_case_and_javascript_whitespace() {
        let handle = Arc::new(MockOrchestratorHandle::new());
        let model = "anthropic/claude-sonnet-4-5";
        handle.set_status_snapshot(StatusSnapshot {
            model: model.into(),
            ..StatusSnapshot::default()
        });
        handle.set_dynamic_workflows_gate(true, false);
        handle.set_effort_command_source(move |active_model, session| {
            Ok(Some(EffortCommandSnapshot {
                model: active_model.into(),
                settings_key: "claude-sonnet-4-5".into(),
                session,
                primary: None,
                capabilities: EffortCapabilities {
                    supported: true,
                    max: true,
                    xhigh: true,
                    thinking_disabled_cap: false,
                },
                state: EffortState::default(),
                user_settings_path: None,
                save_default: false,
                organization_start_effort: None,
            }))
        });

        let result = EffortHandler::new(handle.clone())
            .handle(&parsed("ULTRACODE\u{00a0}ON"))
            .await;
        assert!(handle.ultracode_enabled().await);
        let CommandResult::Done {
            display: Some(display),
        } = result
        else {
            panic!("ultracode option must complete normally");
        };
        assert!(display.string_at("").unwrap().starts_with("Ultracode on"));
    }

    #[test]
    fn help_only_lists_choices_available_on_the_active_model() {
        let choices = EffortChoices {
            levels: vec!["low", "high"],
            ultra: false,
        };
        assert_eq!(choices.help(), "Usage: /effort [low|high|auto]\nEffort levels:\n- low: Quick, straightforward implementation\n- high: Comprehensive implementation with extensive testing\n- auto: Use the default effort level for your model");
        assert_eq!(choices.options(", "), "low, high, auto");
    }

    #[tokio::test]
    async fn invalid_utf16_argument_is_preserved_in_error_display() {
        let handle = Arc::new(MockOrchestratorHandle::new());
        handle.set_effort_command_source(|_, _| Ok(None));
        let raw_args = [b'X' as u16, 0xd800, b'Y' as u16];

        let result = EffortHandler::new(handle)
            .handle(&parsed_units(&raw_args))
            .await;
        let CommandResult::Done {
            display: Some(display),
        } = result
        else {
            panic!("invalid option must return a display message");
        };
        let mut expected = "Unknown option: ".encode_utf16().collect::<Vec<_>>();
        expected.extend_from_slice(&raw_args);
        expected.extend(". Options: auto".encode_utf16());
        assert_eq!(display.string_units(""), Some(expected));
    }
}

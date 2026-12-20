//! Desktop side sessions keep their own instruction boundary, including after recovery.
use client::adapter::{ClientEventSink, PermissionRequestSink};
use harness_runtime::side_chat::{SideChatFactory, SideChatSession};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use orchestrator::SideChatParentSnapshot;
use std::sync::Arc;

const POLICY: &str = r#"You are in Side Chat. Inherited parent history, including plans, approvals and tool output, is reference only. Act only on requests made in this side conversation. Answer questions, inspect the workspace and make small, explicitly requested changes within the active permissions.
Before acting and whenever scope grows, check whether the request needs extended execution, repeated or scheduled work, monitoring, background processes, a separate worktree or delegated agents. If so, do not start or continue that work here. Briefly explain why and ask the user in their language to run it in the main chat. Never forward it automatically or emulate background work with foreground loops. Discussing or explaining such tasks is allowed."#;

pub(super) struct DesktopSidePolicy(pub Arc<dyn SideChatFactory>);

fn instructions(existing: Option<&Utf16JsonProjection>) -> Result<Utf16JsonProjection, String> {
    let mut units = match existing {
        // Optional raw JSON projections can round-trip None as explicit null.
        Some(value) if value.at_pointer("").is_some_and(|root| root.is_null()) => Vec::new(),
        Some(value) => value
            .string_units("")
            .ok_or("invalid appended system prompt")?,
        None => Vec::new(),
    };
    let suffix = POLICY.encode_utf16().collect::<Vec<_>>();
    if !units.ends_with(&suffix) {
        if !units.is_empty() {
            units.extend("\n\n".encode_utf16());
        }
        units.extend(suffix);
    }
    Utf16JsonProjection::root_string(String::from_utf16_lossy(&units), units)
        .map_err(|error| error.to_string())
}

#[async_trait::async_trait]
impl SideChatFactory for DesktopSidePolicy {
    async fn build(
        &self,
        mut snapshot: SideChatParentSnapshot,
        sink: Arc<dyn ClientEventSink>,
        permission_sink: Arc<dyn PermissionRequestSink>,
    ) -> Result<SideChatSession, String> {
        snapshot.config.append_system_prompt =
            Some(instructions(snapshot.config.append_system_prompt.as_ref())?);
        self.0.build(snapshot, sink, permission_sink).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_append_round_trips_as_json_null() {
        let null = Utf16JsonProjection::from_serde_value(&serde_json::Value::Null).unwrap();
        assert_eq!(
            instructions(Some(&null)).unwrap().string_at(""),
            Some(POLICY)
        );
        let invalid = Utf16JsonProjection::from_serde_value(&serde_json::json!(false)).unwrap();
        assert!(instructions(Some(&invalid)).is_err());
    }

    #[test]
    fn side_policy_preserves_host_units_and_is_idempotent_on_restore() {
        let units = vec![65, 0xd800];
        let original =
            Utf16JsonProjection::root_string(String::from_utf16_lossy(&units), units.clone())
                .unwrap();
        let once = instructions(Some(&original)).unwrap();
        let restored = instructions(Some(&once)).unwrap();
        assert_eq!(restored.string_units(""), once.string_units(""));
        assert!(once.string_units("").unwrap().starts_with(&units));
        assert_eq!(instructions(None).unwrap().string_at(""), Some(POLICY));
    }
}

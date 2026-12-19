#![forbid(unsafe_code)]
//! Resume transcript replay: persisted conversation → rendered scrollback.
//!
//! When a session is RESUMED (`--resume` / `--continue` / the picker), the
//! prior conversation must be visible in the TUI before the user continues —
//! claude-code seeds the REPL's message list from the loaded transcript
//! (`main.tsx` → `loadConversationForResume` → `initialMessages` →
//! `useState(initialMessages ?? [])`), so the user sees the existing history
//! on the very first frame. A FRESH session passes no initial messages and
//! starts empty.
//!
//! This module is the Rust analog of that seed step. It maps the persisted
//! [`lingxi_core::types::ConversationMessage`] history (loaded by
//! `session::SessionStorage::load` / `session::jsonl::load_session`) into the
//! TUI's [`RenderedMessage`] scrollback, reusing the SAME per-kind mapping the
//! live event path uses ([`crate::streaming::apply_event`]):
//!
//! - `User` text block      → [`RenderedMessage::UserText`]
//! - `Assistant` text block → [`RenderedMessage::AssistantText`]
//! - `Assistant` tool-use   → [`RenderedMessage::AssistantToolUse`] (input stashed
//!   in a side-table keyed by `ToolUseId`)
//! - `User` tool-result     → [`RenderedMessage::UserToolResult`], grouped under
//!   its originating tool-use via that side-table (the claude-code
//!   `sourceToolUseID` correlation) and decorated with the diff inputs derived
//!   by [`tui_core::active_turn::diff_inputs_for`] — exactly as the live
//!   `ToolUseResult` event does.
//! - `Assistant`/`User` thinking → [`RenderedMessage::AssistantThinking`]
//!   (collapsed) / [`RenderedMessage::AssistantRedactedThinking`] (no body).
//!   A `RedactedThinking` block replays as the bodyless `✻ Thinking…`
//!   placeholder, the resume-time analog of codex's `replay_thread_item`
//!   rendering a `Reasoning` item whose raw content is hidden.
//!
//! Ordinary `System` messages and `Image` blocks are NOT replayed: system lines
//! are reconstructed at runtime from settings + memory on resume. The one
//! exception is `subtype:"compact_boundary"`, which is paired with its following
//! transcript-only compact-summary user message and reconstructed as one
//! [`RenderedMessage::CompactBoundary`]. The hidden summary is never rendered as
//! an ordinary user row.

use lingxi_core::types::utf16_json::Utf16JsonProjection;
use lingxi_core::types::{ContentBlock, ConversationMessage, ToolUseId};
use std::collections::HashMap;
use tui_core::message::RenderedMessage;
use tui_core::orchestrator_bridge::projection_to_display_value;

/// Build the seeded scrollback for a resumed session from its persisted
/// conversation history (in file/arrival order).
///
/// Pure + terminal-free: no I/O, no clock reads on the hot blocks (text rows
/// carry a `0` resume timestamp — see below). Tool results are correlated to
/// their tool-use by id through a local side-table, mirroring the live
/// `tool_call_inputs` stash in [`crate::state::AppState`].
///
/// Timestamps: replayed text rows use `0` (epoch) rather than `now()` so the
/// seed is deterministic and a replay is reproducible; the prior turn's real
/// wall-clock isn't carried on `ConversationMessage` (only the transcript
/// envelope holds it, and the renderer shows timestamps only on hover/expand).
#[must_use]
pub fn rebuild_messages(history: &[ConversationMessage]) -> Vec<RenderedMessage> {
    let mut acc = ReplayAcc::default();
    for msg in history {
        match msg {
            ConversationMessage::User {
                content,
                is_compact_summary,
                is_visible_in_transcript_only,
                origin,
                ..
            } => {
                if *is_compact_summary {
                    acc.attach_compact_summary(content);
                } else if !*is_visible_in_transcript_only {
                    acc.push_user_message(
                        content,
                        origin.as_ref(),
                        &msg.id().as_uuid().to_string(),
                    );
                }
            }
            ConversationMessage::Assistant { content, .. } => acc.push_assistant_blocks(content),
            ConversationMessage::System {
                subtype,
                compact_metadata,
                ..
            } if subtype.as_deref() == Some("compact_boundary") => {
                acc.push_compact_boundary(
                    compact_metadata
                        .as_ref()
                        .and_then(|metadata| metadata.messages_summarized)
                        .unwrap_or_default(),
                );
            }
            // Ordinary system lines are reconstructed at runtime.
            ConversationMessage::System { .. } => {}
        }
    }
    acc.out
}

/// Build the seeded scrollback directly from the LOADER's raw JSONL messages
/// (`session::jsonl::load_session` → `Vec<JsonlMessage>`), the shape the CLI's
/// `--resume <uuid>` path already has in hand.
///
/// Each `JsonlMessage` carries `message_type` (`"user"`/`"assistant"`/…) and a
/// raw `message` JSON whose `content` is either a string or an array of content
/// blocks. We decode `content` into `Vec<ContentBlock>` (accepting both shapes,
/// exactly as `orchestrator::resume::extract_content_blocks` does) and route by
/// type through the SAME per-block mapping as [`rebuild_messages`]. `system` and
/// any non-user/assistant entry types are skipped (reconstructed at runtime).
#[must_use]
pub fn rebuild_from_jsonl(messages: &[session::jsonl::JsonlMessage]) -> Vec<RenderedMessage> {
    rebuild_from_jsonl_impl(messages, false)
}

/// Attach persisted transcript UUIDs to replayed rows for deep-link navigation.
/// Fullscreen selection still uses tool-use IDs for tool rows.
#[must_use]
pub fn rebuild_from_jsonl_with_request_ids(
    messages: &[session::jsonl::JsonlMessage],
) -> Vec<RenderedMessage> {
    rebuild_from_jsonl_impl(messages, true)
}

pub(crate) fn turn_duration_line(
    elapsed: std::time::Duration,
    timestamp: Option<&str>,
) -> Option<RenderedMessage> {
    let end = session::jsonl::schema::cli_turn_time(timestamp)?;
    let seconds = elapsed.as_secs();
    let duration = if seconds < 60 {
        format!("{seconds}s")
    } else {
        format!("{}m {}s", seconds / 60, seconds % 60)
    };
    Some(RenderedMessage::SystemText {
        body: format!("✻ Worked for {duration} · done {end}"),
        timestamp: 0,
        is_error: false,
    })
}

fn rebuild_from_jsonl_impl(
    messages: &[session::jsonl::JsonlMessage],
    with_request_ids: bool,
) -> Vec<RenderedMessage> {
    let mut acc = ReplayAcc::default();
    for m in messages {
        // The full routed transcript also contains subagent/sidechain rows.
        // They belong to their own transcript and must never appear in the
        // main session's scrollback.
        if m.is_sidechain {
            continue;
        }
        let blocks = decode_content_blocks(&m.message);
        let first_row = acc.out.len();
        match m.message_type.as_str() {
            "user" => {
                let compact_summary = m
                    .extra
                    .at_pointer("/isCompactSummary")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false);
                let transcript_only = m
                    .extra
                    .at_pointer("/isVisibleInTranscriptOnly")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false);
                if compact_summary {
                    acc.attach_compact_summary(&blocks);
                } else if !transcript_only {
                    acc.push_user_message(&blocks, m.origin_projection.as_ref(), &m.uuid);
                }
            }
            "assistant" => acc.push_assistant_blocks(&blocks),
            "system" if m.extra.string_at("/subtype") == Some("compact_boundary") => {
                let messages_before = m
                    .extra
                    .number_at("/compactMetadata/messagesSummarized")
                    .filter(|count| {
                        count.is_finite()
                            && count.fract() == 0.0
                            && *count >= 0.0
                            && *count <= f64::from(u32::MAX)
                    })
                    .map(|count| count as u32)
                    .unwrap_or_default();
                acc.push_compact_boundary(messages_before);
            }
            "system"
                if with_request_ids && m.extra.string_at("/subtype") == Some("turn_duration") =>
            {
                if let Some(ms) = m.extra.number_at("/durationMs").filter(|v| {
                    v.is_finite() && *v >= 0.0 && v.fract() == 0.0 && *v <= u32::MAX as f64
                }) {
                    if let Some(line) = turn_duration_line(
                        std::time::Duration::from_millis(ms as u64),
                        Some(&m.timestamp),
                    ) {
                        acc.out.push(line);
                    }
                }
            }
            // ordinary system / attachment / summary / sidechain — not replayed.
            _ => {}
        }
        if with_request_ids && !m.uuid.is_empty() {
            for row in &mut acc.out[first_row..] {
                *row = RenderedMessage::IdentifiedTranscriptRow {
                    message: Box::new(row.clone()),
                    request_id: m.uuid.clone(),
                };
            }
        }
    }
    acc.out
}

/// Best-effort exact-source `message.content` → `Vec<ContentBlock>` decode.
/// Mirrors `orchestrator::resume::extract_content_blocks`: a string becomes a
/// single text block, retaining isolated UTF-16 units in `TextJsUtf16`; an array
/// is deserialized directly from its exact JSON source. Anything else (or a
/// decode failure) yields no rows.
fn decode_content_blocks(message: &Utf16JsonProjection) -> Vec<ContentBlock> {
    let Some(content) = message.get_property("content") else {
        return Vec::new();
    };
    if let Some(text) = content.as_str() {
        let units = content.code_units().unwrap_or_default();
        return if String::from_utf16(units).is_ok() {
            vec![ContentBlock::Text {
                text: text.to_owned(),
                citations: None,
            }]
        } else {
            vec![ContentBlock::TextJsUtf16 {
                text: text.to_owned(),
                utf16_code_units: units.to_vec(),
                citations: None,
            }]
        };
    }
    if content.array_len().is_some() {
        let Ok(content) = message
            .subprojection("/content")
            .and_then(|projection| projection.to_json_string())
        else {
            return Vec::new();
        };
        return serde_json::from_str::<Vec<ContentBlock>>(&content).unwrap_or_default();
    }
    Vec::new()
}

/// Replay accumulator: the rendered rows plus the tool-call side-table that
/// correlates a later `ToolResult` to its originating `ToolUse` (the resume-time
/// analog of `AppState.tool_call_inputs` / claude-code's `sourceToolUseID`).
#[derive(Default)]
struct ReplayAcc {
    out: Vec<RenderedMessage>,
    tool_inputs: HashMap<ToolUseId, serde_json::Value>,
    tool_names: HashMap<ToolUseId, String>,
}

impl ReplayAcc {
    fn push_compact_boundary(&mut self, messages_before: u32) {
        if matches!(
            self.out.last(),
            Some(RenderedMessage::CompactBoundary { .. })
        ) {
            return;
        }
        self.out.push(RenderedMessage::CompactBoundary {
            messages_before,
            messages_after: 0,
            summary: String::new(),
        });
    }

    fn attach_compact_summary(&mut self, content: &[ContentBlock]) {
        let summary = content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text { text, .. } | ContentBlock::TextJsUtf16 { text, .. } => {
                    Some(text.as_str())
                }
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        if summary.is_empty() {
            return;
        }
        let Some(RenderedMessage::CompactBoundary {
            summary: accumulated,
            ..
        }) = self.out.last_mut()
        else {
            // A torn/legacy transcript may contain the hidden summary without
            // its boundary. It must remain hidden rather than leak as a user row.
            return;
        };
        if !accumulated.is_empty() {
            accumulated.push('\n');
        }
        accumulated.push_str(&summary);
    }

    /// Host identity, rather than document wording or adjacent tool output,
    /// keeps dynamic Skill companions in the existing expandable tool panel.
    fn push_user_message(
        &mut self,
        content: &[ContentBlock],
        origin: Option<&Utf16JsonProjection>,
        row_id: &str,
    ) {
        let name = origin
            .filter(|value| value.string_at("/type") == Some("skill_activation"))
            .and_then(|value| value.string_at("/skill_name"))
            .filter(|name| !name.trim().is_empty());
        for (index, block) in content.iter().enumerate() {
            match (name, block) {
                (
                    Some(name),
                    ContentBlock::Text { text, .. } | ContentBlock::TextJsUtf16 { text, .. },
                ) => {
                    self.out.push(RenderedMessage::UserToolResult {
                        id: format!("skill-instructions:{row_id}:{index}").into(),
                        tool: "Skill".into(),
                        result: serde_json::json!({"success": true, "commandName": name, "body": text}),
                        input: Some(serde_json::json!({"skill": name})),
                        old_string: None, new_string: None, file_path: None,
                    });
                }
                _ => push_user_block(block, &self.tool_inputs, &self.tool_names, &mut self.out),
            }
        }
    }

    fn push_assistant_blocks(&mut self, content: &[ContentBlock]) {
        for block in content {
            push_assistant_block(
                block,
                &mut self.tool_inputs,
                &mut self.tool_names,
                &mut self.out,
            );
        }
    }
}

/// Map one block of a persisted USER message into scrollback.
fn push_user_block(
    block: &ContentBlock,
    tool_inputs: &HashMap<ToolUseId, serde_json::Value>,
    tool_names: &HashMap<ToolUseId, String>,
    out: &mut Vec<RenderedMessage>,
) {
    match block {
        ContentBlock::Text { text, .. } | ContentBlock::TextJsUtf16 { text, .. } => {
            out.push(RenderedMessage::UserText {
                body: text.clone(),
                timestamp: 0,
            });
        }
        ContentBlock::ToolResult {
            tool_use_id,
            content,
            is_error,
            ..
        } => {
            // Recover the tool name + the originating call input (for the diff
            // fields) from the side-table populated by the earlier ToolUse. If
            // the pairing call is missing (torn transcript), fall back to an
            // empty tool name and no diff inputs — the result still renders.
            let tool = tool_names.get(tool_use_id).cloned().unwrap_or_default();
            let call_input = tool_inputs.get(tool_use_id).cloned();
            let (old_string, new_string, file_path) = call_input
                .as_ref()
                .map_or((None, None, None), |input| {
                    tui_core::active_turn::diff_inputs_for(&tool, input)
                });
            // The live renderer recognizes failures by their error field.
            // Use the persisted boolean, never words in a successful payload.
            let text = content.string_at("").unwrap_or_default();
            let result = if *is_error == Some(true) {
                serde_json::json!({"error":text})
            } else {
                serde_json::Value::String(text.to_owned())
            };
            out.push(RenderedMessage::UserToolResult {
                id: tool_use_id.clone(),
                tool,
                result,
                old_string,
                new_string,
                file_path,
                input: call_input,
            });
        }
        // Redacted reasoning replays as the bodyless `✻ Thinking…` placeholder,
        // mirroring codex's `replay_thread_item` for a `Reasoning` item whose
        // raw content is hidden (`config.show_raw_agent_reasoning == false`):
        // the redacted block carries no displayable text, only the marker.
        ContentBlock::RedactedThinking { .. } => {
            out.push(RenderedMessage::AssistantRedactedThinking);
        }
        // A user message may also carry an Image or Document block (paste/PDF
        // path); the persisted block has no scrollback id/metadata, so it is not
        // replayed.
        ContentBlock::Image { .. }
        | ContentBlock::Document { .. }
        | ContentBlock::ToolUse { .. }
        | ContentBlock::Thinking { .. }
        // Low-frequency server-side blocks are preserved in the JSONL for
        // resume/replay byte parity but have no scrollback renderer.
        | ContentBlock::ServerToolUse { .. }
        | ContentBlock::ConnectorText { .. }
        | ContentBlock::AdvisorToolResult { .. }
        | ContentBlock::MediaAnalysis { .. }
        | ContentBlock::ProviderContent { .. } => {}
    }
}

/// Map one block of a persisted ASSISTANT message into scrollback, updating the
/// tool side-table for the corresponding result.
fn push_assistant_block(
    block: &ContentBlock,
    tool_inputs: &mut HashMap<ToolUseId, serde_json::Value>,
    tool_names: &mut HashMap<ToolUseId, String>,
    out: &mut Vec<RenderedMessage>,
) {
    match block {
        ContentBlock::Text { text, .. } | ContentBlock::TextJsUtf16 { text, .. } => {
            out.push(RenderedMessage::AssistantText {
                body: text.clone(),
                timestamp: 0,
            });
        }
        ContentBlock::ToolUse { id, name, input, .. } => {
            let input = projection_to_display_value(input);
            tool_inputs.insert(id.clone(), input.clone());
            tool_names.insert(id.clone(), name.clone());
            out.push(RenderedMessage::AssistantToolUse {
                id: id.clone(),
                tool: name.clone(),
                input: input.clone(),
            });
        }
        ContentBlock::Thinking { thinking, .. } => {
            // Collapsed by default — same default the live AssistantThinking
            // path uses (expanded state lives in AppState.expanded).
            out.push(RenderedMessage::AssistantThinking {
                thinking: thinking.clone(),
                expanded: false,
            });
        }
        // Redacted reasoning replays as the bodyless `✻ Thinking…` placeholder,
        // mirroring codex's `replay_thread_item` for a `Reasoning` item whose
        // raw content is hidden (`config.show_raw_agent_reasoning == false`).
        ContentBlock::RedactedThinking { .. } => {
            out.push(RenderedMessage::AssistantRedactedThinking);
        }
        // A tool result block should never appear on an assistant message;
        // images and documents aren't replayed (see module docs).
        ContentBlock::ToolResult { .. }
        | ContentBlock::Image { .. }
        | ContentBlock::Document { .. }
        // Low-frequency server-side blocks are preserved in the JSONL for
        // resume/replay byte parity but have no scrollback renderer.
        | ContentBlock::ServerToolUse { .. }
        | ContentBlock::ConnectorText { .. }
        | ContentBlock::AdvisorToolResult { .. }
        | ContentBlock::MediaAnalysis { .. }
        | ContentBlock::ProviderContent { .. } => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lingxi_core::types::{ImageSource, MessageId};

    #[test]
    fn skill_origin_renders_revised_instructions_as_a_panel_without_an_adjacent_call() {
        let text = "# Renamed guide\n\nEntirely revised instructions.";
        let mut message = user_text(text);
        if let ConversationMessage::User { origin, .. } = &mut message {
            *origin = Some(
                Utf16JsonProjection::parse(
                    r#"{"type":"skill_activation","skill_name":"lingxi-api"}"#,
                )
                .unwrap(),
            );
        }
        let rows = rebuild_messages(&[message]);
        assert!(
            matches!(&rows[0], RenderedMessage::UserToolResult { tool, result, .. }
            if tool == "Skill" && result["body"] == text)
        );
        let theme = tui_core::theme::Theme::dark();
        let plain = |verbose| {
            crate::message::render_message(&rows[0], 80, &theme, verbose)
                .iter()
                .map(|line| {
                    line.spans
                        .iter()
                        .map(|span| span.text.as_str())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        assert!(!plain(false).contains("Revised instructions"));
        assert!(plain(true).contains("Entirely revised instructions"));
        let mut raw = jsonl("user", &serde_json::json!(text));
        raw.origin_projection = Some(
            Utf16JsonProjection::parse(r#"{"type":"skill_activation","skill_name":"lingxi-api"}"#)
                .unwrap(),
        );
        let uuid = raw.uuid.clone();
        let restored = rebuild_from_jsonl_with_request_ids(&[raw]);
        assert!(
            matches!(&restored[0], RenderedMessage::IdentifiedTranscriptRow { message, request_id }
            if request_id == &uuid && matches!(message.as_ref(), RenderedMessage::UserToolResult { .. }))
        );
        assert!(matches!(
            &rebuild_messages(&[user_text(text)])[0],
            RenderedMessage::UserText { .. }
        ));
    }

    fn user_text(text: &str) -> ConversationMessage {
        ConversationMessage::User {
            api_message_override: None,
            interrupted_by_shutdown: None,
            refused_message_id: None,
            id: MessageId::new(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                citations: None,
            }],
            is_meta: false,
            is_compact_summary: false,
            is_visible_in_transcript_only: false,
            turn_companion: None,
            usage_limit_note: None,
            origin: None,
            turn_origin: None,
        }
    }

    fn assistant_text(text: &str) -> ConversationMessage {
        ConversationMessage::Assistant {
            per_turn_effort: None,
            id: MessageId::new(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                citations: None,
            }],
            resumable: None,
            stop_reason: None,
        }
    }

    #[test]
    fn empty_history_seeds_no_messages() {
        assert!(rebuild_messages(&[]).is_empty());
    }

    #[test]
    fn user_then_assistant_text_in_order() {
        let h = vec![user_text("hello"), assistant_text("hi there")];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 2);
        assert!(matches!(
            &out[0],
            RenderedMessage::UserText { body, timestamp } if body == "hello" && *timestamp == 0
        ));
        assert!(matches!(
            &out[1],
            RenderedMessage::AssistantText { body, .. } if body == "hi there"
        ));
    }

    #[test]
    fn tool_use_then_result_groups_by_id_and_carries_diff_inputs() {
        let id = ToolUseId::new();
        let h = vec![
            ConversationMessage::Assistant {
                per_turn_effort: None,
                id: MessageId::new(),
                content: vec![ContentBlock::ToolUse {
                    id: id.clone(),
                    name: "Edit".into(),
                    input: Utf16JsonProjection::from_serde_value(&serde_json::json!({
                        "file_path": "/tmp/x.rs",
                        "old_string": "a",
                        "new_string": "b",
                    }))
                    .unwrap(),
                    provider_id: None,
                }],
                resumable: None,
                stop_reason: None,
            },
            ConversationMessage::User {
                api_message_override: None,
                interrupted_by_shutdown: None,
                refused_message_id: None,
                id: MessageId::new(),
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: id.clone(),
                    content: "edited".into(),
                    is_error: Some(false),
                    provider_tool_use_id: None,
                    content_blocks: None,
                }],
                is_meta: false,
                is_compact_summary: false,
                is_visible_in_transcript_only: false,
                turn_companion: None,
                usage_limit_note: None,
                origin: None,
                turn_origin: None,
            },
        ];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 2);
        match &out[0] {
            RenderedMessage::AssistantToolUse { id: gid, tool, .. } => {
                assert_eq!(*gid, id);
                assert_eq!(tool, "Edit");
            }
            other => panic!("expected AssistantToolUse, got {other:?}"),
        }
        match &out[1] {
            RenderedMessage::UserToolResult {
                id: gid,
                tool,
                result,
                old_string,
                new_string,
                file_path,
                ..
            } => {
                // grouped under its originating tool-use (sourceToolUseID).
                assert_eq!(*gid, id);
                assert_eq!(tool, "Edit");
                assert_eq!(result, &serde_json::Value::String("edited".into()));
                // diff inputs derived from the call via diff_inputs_for.
                assert_eq!(old_string.as_deref(), Some("a"));
                assert_eq!(new_string.as_deref(), Some("b"));
                assert_eq!(file_path.as_deref(), Some("/tmp/x.rs"));
            }
            other => panic!("expected UserToolResult, got {other:?}"),
        }
    }

    #[test]
    fn orphan_tool_result_renders_without_pairing_call() {
        // A torn transcript: a result with no preceding tool-use. It must still
        // render (empty tool name, no diff inputs) rather than be dropped.
        let id = ToolUseId::new();
        let h = vec![ConversationMessage::User {
            api_message_override: None,
            interrupted_by_shutdown: None,
            refused_message_id: None,
            id: MessageId::new(),
            content: vec![ContentBlock::ToolResult {
                tool_use_id: id,
                content: "stdout".into(),
                is_error: Some(false),
                provider_tool_use_id: None,
                content_blocks: None,
            }],
            is_meta: false,
            is_compact_summary: false,
            is_visible_in_transcript_only: false,
            turn_companion: None,
            usage_limit_note: None,
            origin: None,
            turn_origin: None,
        }];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 1);
        match &out[0] {
            RenderedMessage::UserToolResult {
                tool,
                old_string,
                new_string,
                file_path,
                ..
            } => {
                assert_eq!(tool, "");
                assert!(old_string.is_none() && new_string.is_none() && file_path.is_none());
            }
            other => panic!("expected UserToolResult, got {other:?}"),
        }
    }

    #[test]
    fn denied_read_keeps_its_failure_after_resume_and_verbose_expansion() {
        let id = uuid::Uuid::new_v4();
        for denied in [true, false] {
            let input = format!(
                "{}\n{}\n",
                serde_json::json!({"type":"assistant","uuid":"a","sessionId":"s","message":{"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Read","input":{"file_path":"document.txt"}}]}}),
                serde_json::json!({"type":"user","uuid":"b","sessionId":"s","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"is_error":denied,"content":"access denied"}]}})
            );
            let rows = session::jsonl::route_lines(&input);
            let messages = rebuild_from_jsonl_with_request_ids(&rows.messages_in_order);
            let mut transcript = crate::transcript::Transcript::from_messages(messages);
            transcript.set_session_spacing(true);
            let theme = tui_core::theme::Theme::dark();
            let text = transcript
                .visible_fullscreen_lines(90, &theme)
                .iter()
                .map(ToString::to_string)
                .collect::<String>();
            assert!(text.contains("Read 1 file"), "{text}");
            assert_eq!(text.contains("1 failed"), denied, "{text}");
            transcript.set_render_mode(crate::history_cell::RenderMode {
                verbose: true,
                raw: false,
            });
            let details = transcript
                .visible_fullscreen_lines(90, &theme)
                .iter()
                .map(ToString::to_string)
                .collect::<String>();
            assert!(details.contains("document.txt"), "{details}");
        }
    }

    #[test]
    fn thinking_block_replays_collapsed() {
        let h = vec![ConversationMessage::Assistant {
            per_turn_effort: None,
            id: MessageId::new(),
            content: vec![ContentBlock::Thinking {
                thinking: "reasoning".into(),
                signature: None,
            }],
            resumable: None,
            stop_reason: None,
        }];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::AssistantThinking { thinking, expanded }
                if thinking == "reasoning" && !*expanded
        ));
    }

    #[test]
    fn redacted_thinking_block_replays_as_placeholder() {
        // Codex replays a hidden-raw `Reasoning` item as the bodyless thinking
        // marker; the LingXi analog is a persisted `RedactedThinking` block,
        // which must render as `AssistantRedactedThinking` rather than be
        // dropped (it previously fell into the silent-skip arm).
        let h = vec![ConversationMessage::Assistant {
            per_turn_effort: None,
            id: MessageId::new(),
            content: vec![ContentBlock::RedactedThinking {
                data: "opaque-payload".into(),
            }],
            resumable: None,
            stop_reason: None,
        }];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::AssistantRedactedThinking
        ));
    }

    #[test]
    fn redacted_thinking_on_user_message_also_replays() {
        // The wire transcript can carry a redacted-thinking block on a user-role
        // entry (provider replay envelope); it replays identically.
        let h = vec![ConversationMessage::User {
            api_message_override: None,
            interrupted_by_shutdown: None,
            refused_message_id: None,
            id: MessageId::new(),
            content: vec![ContentBlock::RedactedThinking {
                data: "opaque".into(),
            }],
            is_meta: false,
            is_compact_summary: false,
            is_visible_in_transcript_only: false,
            turn_companion: None,
            usage_limit_note: None,
            origin: None,
            turn_origin: None,
        }];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::AssistantRedactedThinking
        ));
    }

    #[test]
    fn system_and_image_blocks_are_not_replayed() {
        let h = vec![
            ConversationMessage::System {
                api_system: None,
                id: MessageId::new(),
                content: "you are a helpful assistant".into(),
                subtype: None,
                compact_metadata: None,
                refusal_fallback: None,
                model_fallback: None,
            },
            ConversationMessage::User {
                api_message_override: None,
                interrupted_by_shutdown: None,
                refused_message_id: None,
                id: MessageId::new(),
                content: vec![ContentBlock::Image {
                    source: ImageSource::Url {
                        url: "https://example/x.png".into(),
                    },
                }],
                is_meta: false,
                is_compact_summary: false,
                is_visible_in_transcript_only: false,
                turn_companion: None,
                usage_limit_note: None,
                origin: None,
                turn_origin: None,
            },
        ];
        assert!(rebuild_messages(&h).is_empty());
    }

    /// A `JsonlMessage` built from a wire-shape JSON line — the loader output
    /// the CLI `--resume <uuid>` path holds. Exercises [`rebuild_from_jsonl`].
    fn jsonl(message_type: &str, content: &serde_json::Value) -> session::jsonl::JsonlMessage {
        serde_json::from_value(serde_json::json!({
            "type": message_type,
            "uuid": uuid::Uuid::new_v4().to_string(),
            "parentUuid": null,
            "sessionId": uuid::Uuid::new_v4().to_string(),
            "timestamp": "2026-05-25T14:30:00.000Z",
            "cwd": "/tmp",
            "version": "0.0.0",
            "message": { "content": content },
        }))
        .expect("valid JsonlMessage")
    }

    #[test]
    fn jsonl_string_content_becomes_one_text_row() {
        // claude-code persists simple text turns as a bare string `content`.
        let msgs = vec![jsonl("user", &serde_json::json!("hi from jsonl"))];
        let out = rebuild_from_jsonl(&msgs);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::UserText { body, .. } if body == "hi from jsonl"
        ));
    }

    #[test]
    fn replay_retains_lone_surrogate_units_until_the_rendered_message_boundary() {
        for source in [
            r#"{"content":"a\ud800b"}"#,
            r#"{"content":[{"type":"text","text":"a\ud800b"}]}"#,
        ] {
            let message = Utf16JsonProjection::parse(source).expect("exact source JSON");
            let blocks = decode_content_blocks(&message);
            let [ContentBlock::TextJsUtf16 {
                text,
                utf16_code_units,
                ..
            }] = blocks.as_slice()
            else {
                panic!("expected one exact UTF-16 text block, got {blocks:?}");
            };
            assert_eq!(text, "a�b");
            assert_eq!(
                utf16_code_units.as_slice(),
                &[b'a' as u16, 0xd800, b'b' as u16]
            );
        }
    }

    #[test]
    fn jsonl_prose_rows_retain_top_level_uuid() {
        let user = jsonl("user", &serde_json::json!("hello"));
        let user_uuid = user.uuid.clone();
        let assistant = jsonl("assistant", &serde_json::json!("answer"));
        let assistant_uuid = assistant.uuid.clone();
        let out = rebuild_from_jsonl_with_request_ids(&[user, assistant]);
        assert!(matches!(
            &out[0],
            RenderedMessage::IdentifiedTranscriptRow { message, request_id }
                if request_id == &user_uuid
                    && matches!(message.as_ref(), RenderedMessage::UserText { body, .. } if body == "hello")
        ));
        assert!(matches!(
            &out[1],
            RenderedMessage::IdentifiedTranscriptRow { message, request_id }
                if request_id == &assistant_uuid
                    && matches!(message.as_ref(), RenderedMessage::AssistantText { body, .. } if body == "answer")
        ));
    }

    #[test]
    fn jsonl_sidechain_rows_are_not_replayed_into_main_scrollback() {
        let mut sidechain_user = jsonl("user", &serde_json::json!("subagent prompt"));
        sidechain_user.is_sidechain = true;
        let mut sidechain_assistant = jsonl("assistant", &serde_json::json!("subagent answer"));
        sidechain_assistant.is_sidechain = true;
        let main = jsonl("user", &serde_json::json!("main prompt"));

        let out = rebuild_from_jsonl(&[sidechain_user, sidechain_assistant, main]);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::UserText { body, .. } if body == "main prompt"
        ));
    }

    #[test]
    fn typed_compact_history_replays_one_boundary_and_hides_summary_user_row() {
        let metadata = lingxi_core::types::CompactBoundaryMetadata {
            trigger: lingxi_core::types::CompactTrigger::Manual,
            messages_summarized: Some(8),
            ..Default::default()
        };
        let history = vec![
            ConversationMessage::compact_boundary(
                MessageId::new(),
                "Conversation compacted".to_string(),
                metadata,
            ),
            ConversationMessage::compact_summary(
                MessageId::new(),
                "private compact summary".to_string(),
            ),
            assistant_text("visible tail"),
        ];

        let out = rebuild_messages(&history);
        assert_eq!(out.len(), 2);
        assert!(matches!(
            &out[0],
            RenderedMessage::CompactBoundary {
                messages_before: 8,
                summary,
                ..
            } if summary == "private compact summary"
        ));
        assert!(matches!(
            &out[1],
            RenderedMessage::AssistantText { body, .. } if body == "visible tail"
        ));
    }

    #[test]
    fn jsonl_compact_summary_is_not_rendered_as_user_text() {
        let session_id = uuid::Uuid::new_v4().to_string();
        let boundary: session::jsonl::JsonlMessage = serde_json::from_value(serde_json::json!({
            "type": "system",
            "uuid": uuid::Uuid::new_v4().to_string(),
            "parentUuid": null,
            "sessionId": session_id,
            "timestamp": "2026-07-28T00:00:00.000Z",
            "subtype": "compact_boundary",
            "content": "Conversation compacted",
            "level": "info",
            "compactMetadata": {
                "trigger": "manual",
                "messagesSummarized": 4
            }
        }))
        .expect("boundary");
        let summary: session::jsonl::JsonlMessage = serde_json::from_value(serde_json::json!({
            "type": "user",
            "uuid": uuid::Uuid::new_v4().to_string(),
            "parentUuid": boundary.uuid,
            "sessionId": session_id,
            "timestamp": "2026-07-28T00:00:01.000Z",
            "cwd": "/tmp",
            "version": "0.12.0",
            "message": { "content": "hidden summary" },
            "isVisibleInTranscriptOnly": true,
            "isCompactSummary": true
        }))
        .expect("summary");

        let out = rebuild_from_jsonl(&[boundary, summary]);
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            RenderedMessage::CompactBoundary {
                messages_before: 4,
                summary,
                ..
            } if summary == "hidden summary"
        ));
    }

    #[test]
    fn jsonl_tool_use_then_result_groups_by_id() {
        let id = ToolUseId::new();
        // The persisted transcript serializes a `ToolUseId` via its derived
        // `Serialize` (a bare UUID), NOT its `tu:`-prefixed `Display`. Build the
        // fixture id the same way the engine writes it so the decode round-trips.
        let id_wire = serde_json::to_value(id.clone()).unwrap();
        let msgs = vec![
            jsonl(
                "assistant",
                &serde_json::json!([
                    { "type": "text", "text": "reading" },
                    { "type": "tool_use", "id": id_wire.clone(), "name": "Read",
                      "input": { "file_path": "/a" } },
                ]),
            ),
            jsonl(
                "user",
                &serde_json::json!([
                    { "type": "tool_result", "tool_use_id": id_wire,
                      "content": "file body", "is_error": false },
                ]),
            ),
        ];
        let identified = rebuild_from_jsonl_with_request_ids(&msgs);
        assert!(matches!(
            &identified[0],
            RenderedMessage::IdentifiedTranscriptRow { message, request_id }
                if request_id == &msgs[0].uuid
                    && matches!(message.as_ref(), RenderedMessage::AssistantText { .. })
        ));
        assert!(matches!(
            &identified[1],
            RenderedMessage::IdentifiedTranscriptRow { message, request_id }
                if request_id == &msgs[0].uuid
                    && matches!(message.as_ref(), RenderedMessage::AssistantToolUse { id: tool_id, .. } if tool_id == &id)
        ));
        assert!(matches!(
            &identified[2],
            RenderedMessage::IdentifiedTranscriptRow { message, request_id }
                if request_id == &msgs[1].uuid
                    && matches!(message.as_ref(), RenderedMessage::UserToolResult { id: tool_id, .. } if tool_id == &id)
        ));
        let out = rebuild_from_jsonl(&msgs);
        assert_eq!(out.len(), 3);
        assert!(
            matches!(&out[0], RenderedMessage::AssistantText { body, .. } if body == "reading")
        );
        assert!(
            matches!(&out[1], RenderedMessage::AssistantToolUse { id: gid, tool, .. } if *gid == id && tool == "Read")
        );
        match &out[2] {
            RenderedMessage::UserToolResult {
                id: gid,
                tool,
                result,
                ..
            } => {
                assert_eq!(*gid, id);
                assert_eq!(tool, "Read");
                assert_eq!(result, &serde_json::Value::String("file body".into()));
            }
            other => panic!("expected UserToolResult, got {other:?}"),
        }
    }

    #[test]
    fn jsonl_system_entries_are_skipped() {
        let msgs = vec![
            jsonl("system", &serde_json::json!("system prompt")),
            jsonl("user", &serde_json::json!("real turn")),
        ];
        let out = rebuild_from_jsonl(&msgs);
        assert_eq!(out.len(), 1);
        assert!(matches!(&out[0], RenderedMessage::UserText { body, .. } if body == "real turn"));
    }

    #[test]
    fn multi_block_assistant_message_preserves_block_order() {
        // assistant text + tool-use in ONE message → two rows, in order.
        let id = ToolUseId::new();
        let h = vec![ConversationMessage::Assistant {
            per_turn_effort: None,
            id: MessageId::new(),
            content: vec![
                ContentBlock::Text {
                    text: "let me read it".into(),
                    citations: None,
                },
                ContentBlock::ToolUse {
                    id,
                    name: "Read".into(),
                    input: Utf16JsonProjection::from_serde_value(
                        &serde_json::json!({"file_path": "/a"}),
                    )
                    .unwrap(),
                    provider_id: None,
                },
            ],
            resumable: None,
            stop_reason: None,
        }];
        let out = rebuild_messages(&h);
        assert_eq!(out.len(), 2);
        assert!(
            matches!(&out[0], RenderedMessage::AssistantText { body, .. } if body == "let me read it")
        );
        assert!(
            matches!(&out[1], RenderedMessage::AssistantToolUse { tool, .. } if tool == "Read")
        );
    }
}

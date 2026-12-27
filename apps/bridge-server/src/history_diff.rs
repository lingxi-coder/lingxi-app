//! Desktop history keeps the normal diff geometry and word emphasis. The
//! renderer can color the visible lines after disclosure, so don't run syntect
//! for every saved edit on the page. Live events use the ordinary adapter.
use client::adapter::{
    lowering::{lower_conversation_message_with, lower_transcript_with_identities},
    turn::{lower_content_block_with, ToolUseIndex},
};
use client::protocol::message::{MessageBlockDto, MessageDto};
use lingxi_core::types::{
    utf16_json::Utf16JsonProjection, ContentBlock, ConversationMessage, MessageId,
};
use std::collections::HashMap;

pub(crate) fn lower(
    history: &[ConversationMessage],
    results: &HashMap<String, Utf16JsonProjection>,
) -> Vec<(MessageId, MessageDto)> {
    if std::env::var(format!("{}DESKTOP_LAZY_DIFFS", branding::ENV_PREFIX)).as_deref() != Ok("1") {
        return lower_transcript_with_identities(history, results);
    }
    lower_plain(history, results)
}

// A shebang or XML/PHP opener can select a grammar even without a path.
// Give those inputs an explicit plain-text hint for the private copy only.
fn defer_syntax(input: &mut Utf16JsonProjection) -> bool {
    let first = ["/content", "/new_string", "/old_string"]
        .into_iter()
        .find_map(|key| input.string_at(key)?.lines().next());
    if client::presentation::render::syntax::detect_language_with_first_line(None, None, first)
        .is_some()
    {
        return Utf16JsonProjection::from_serde_value(&serde_json::json!("diff.txt"))
            .and_then(|hint| input.set_field("file_path", hint))
            .is_ok();
    }
    matches!(input.remove_field("file_path"), Ok(true))
}

fn lower_plain(
    history: &[ConversationMessage],
    results: &HashMap<String, Utf16JsonProjection>,
) -> Vec<(MessageId, MessageDto)> {
    // Use the adapter's incremental pairing index. Calls are lowered from the
    // untouched input exactly once. Only the pairing index used by a later
    // result gets a syntax-free projection, never the model or wire call.
    let mut index = ToolUseIndex::default();
    let mut paths = HashMap::new();
    let mut rows = Vec::with_capacity(history.len());
    let mut start = 0;
    for (i, message) in history.iter().enumerate() {
        let (content, meta) = match message {
            ConversationMessage::Assistant { content, .. } => (content, false),
            ConversationMessage::User {
                content,
                is_meta,
                is_visible_in_transcript_only: false,
                is_compact_summary: false,
                ..
            } => (content, *is_meta),
            _ => continue,
        };
        if !content.iter().any(|b| {
            matches!(
                b,
                ContentBlock::ToolUse { .. } | ContentBlock::ToolResult { .. }
            )
        }) {
            continue;
        }
        // Preserve canonical boundary/summary merging and scheduled companion
        // suppression on runs that do not need the cross-message tool index.
        if start < i {
            rows.extend(lower_transcript_with_identities(
                &history[start..i],
                results,
            ));
        }
        start = i + 1;
        let mut row = if meta {
            let blocks: Vec<_> = content
                .iter()
                .filter(|b| matches!(b, ContentBlock::ToolResult { .. }))
                .filter_map(|b| lower_content_block_with(b, &mut index))
                .collect();
            if blocks.is_empty() {
                continue;
            }
            MessageDto {
                transcript_uuid: Some(message.id().as_uuid().to_string()),
                role: "user".into(),
                skill_name: None,
                sent_at_ms: None,
                images: Vec::new(),
                loop_wakeup: None,
                visualization_context: None,
                blocks,
            }
        } else {
            lower_conversation_message_with(message, &mut index)
        };
        for block in &mut row.blocks {
            match block {
                MessageBlockDto::ToolUse { id, tool, .. } => {
                    paths.remove(id);
                    if matches!(tool.as_str(), "Edit" | "Write") {
                        if let Some((_, input)) = index.get(id) {
                            if let Some(path) = input.string_at("/file_path").map(str::to_owned) {
                                let mut plain = input.clone();
                                if defer_syntax(&mut plain) {
                                    index.record(id, tool, &plain);
                                    paths.insert(id.clone(), path);
                                }
                            }
                        }
                    }
                }
                MessageBlockDto::ToolResult {
                    id,
                    display,
                    result_json,
                    ..
                } => {
                    if let Some(data) = results.get(id) {
                        *result_json = data
                            .to_json_string()
                            .expect("validated persisted tool result")
                            .into();
                    }
                    if let (Some(diff), Some(path)) = (&mut display.diff, paths.get(id)) {
                        if diff.file_path.is_none() || diff.file_path.as_deref() == Some("diff.txt")
                        {
                            diff.file_path = Some(path.clone());
                            diff.language = None;
                        }
                    }
                }
                _ => {}
            }
        }
        rows.push((message.id(), row));
    }
    if start < history.len() {
        rows.extend(lower_transcript_with_identities(&history[start..], results));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn replay_preserves_inputs_headers_counts_and_word_emphasis_without_syntax() {
        let id = uuid::Uuid::new_v4();
        let mut source = String::new();
        for (tool, input) in [
            (
                "Edit",
                json!({"file_path":"src/一.rs","old_string":"let x = 1;","new_string":"let x = 2;"}),
            ),
            (
                "Write",
                json!({"file_path":"src/two.py","content":"#!/usr/bin/python3\nprint(\"你好\")\n".repeat(40)}),
            ),
        ] {
            for (role, block) in [
                (
                    "assistant",
                    json!({"type":"tool_use","id":tool,"name":tool,"input":input}),
                ),
                (
                    "user",
                    json!({"type":"tool_result","tool_use_id":tool,"content":"ok"}),
                ),
            ] {
                source.push_str(
                    &json!({"sessionId":id,"uuid":uuid::Uuid::new_v4(),"type":role,
                    "timestamp":"2026-11-12T00:00:00Z","message":{"role":role,"content":[block]}})
                    .to_string(),
                );
                source.push('\n');
            }
        }
        let rows = session::jsonl::route_lines(&source).messages_in_order;
        let state = orchestrator::resume::state_from_messages(id, &rows);
        let before = serde_json::to_string(&state.history).unwrap();
        let lazy = lower_plain(&state.history, &HashMap::new());
        assert_eq!(before, serde_json::to_string(&state.history).unwrap());
        let original = lower_transcript_with_identities(&state.history, &HashMap::new());
        assert_eq!(lazy.len(), original.len());
        let mut diffs = 0;
        for ((id, row), (other_id, original)) in lazy.iter().zip(original) {
            assert_eq!(*id, other_id);
            assert_eq!(row.blocks.len(), original.blocks.len());
            for (block, other) in row.blocks.iter().zip(&original.blocks) {
                if let (
                    MessageBlockDto::ToolResult { display, .. },
                    MessageBlockDto::ToolResult { display: old, .. },
                ) = (block, other)
                {
                    let diff = display.diff.as_ref().unwrap();
                    let eager = old.diff.as_ref().unwrap();
                    assert!(diff.language.is_none());
                    assert_eq!(diff.file_path, eager.file_path);
                    assert_eq!(display.headline, old.headline);
                    assert_eq!(
                        (diff.additions, diff.removals),
                        (eager.additions, eager.removals)
                    );
                    assert_eq!(diff.rows.len(), eager.rows.len());
                    for (plain, colored) in diff.rows.iter().zip(&eager.rows) {
                        let parts = |row: &client::protocol::tool_display::DiffRowDto| {
                            row.segments
                                .iter()
                                .flat_map(|s| s.text.chars().map(|c| (c, s.emph)))
                                .collect::<Vec<_>>()
                        };
                        assert_eq!(parts(plain), parts(colored));
                    }
                    diffs += 1;
                } else {
                    assert_eq!(block, other);
                }
            }
        }
        assert_eq!(diffs, 2);
    }
}

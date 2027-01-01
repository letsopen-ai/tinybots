//! Normalizer for ACP `session/update` notifications into `tinybots_protocol`
//! `CallEventPayload` events, plus a delta coalescer for streaming output.

use std::collections::HashMap;

use serde_json::Value;
use tinybots_protocol::{
    CallEventPayload, MAX_CALL_EVENT_TEXT_CHARS, MAX_PLAN_ENTRIES, MAX_TOOL_LOCATIONS, PlanEntry,
};

const MAX_BLOCK_ID_CHARS: usize = 128;
const MAX_TOOL_ID_CHARS: usize = 128;
const MAX_TOOL_TITLE_CHARS: usize = 512;
const MAX_TOOL_KIND_CHARS: usize = 64;
const MAX_TOOL_STATUS_CHARS: usize = 64;
const MAX_LOCATION_CHARS: usize = 512;
const MAX_PLAN_CONTENT_CHARS: usize = 1_024;
const MAX_PLAN_STATUS_CHARS: usize = 64;
const MAX_PLAN_PRIORITY_CHARS: usize = 32;
const MAX_COST_AMOUNT_CHARS: usize = 64;
const MAX_COST_CURRENCY_CHARS: usize = 16;
const DIFF_PREVIEW_CHARS: usize = 400;

const COALESCE_FLUSH_CHARS: usize = 8_192;
const KIND_MESSAGE: u8 = 0;
const KIND_THOUGHT: u8 = 1;

struct ToolMeta {
    title: String,
    kind: Option<String>,
    status: String,
}

/// Converts ACP `session/update` notification params into normalized
/// `CallEventPayload` values while tracking tool metadata, final assistant
/// message text, and latest token usage.
#[derive(Default)]
pub struct Normalizer {
    tools: HashMap<String, ToolMeta>,
    messages: Vec<(String, String)>,
    used_tokens: Option<u64>,
}

impl Normalizer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the last non-empty (after trimming) assistant message text across
    /// blocks in arrival order. Returns raw text without trimming.
    pub fn take_final_answer(&self) -> String {
        self.messages
            .iter()
            .rev()
            .find(|(_, text)| !text.trim().is_empty())
            .map(|(_, text)| text.clone())
            .unwrap_or_default()
    }

    /// Returns the latest `used` token count observed from a `usage_update`.
    pub fn used_tokens(&self) -> Option<u64> {
        self.used_tokens
    }

    /// Normalizes a single ACP `session/update` notification `params` object.
    /// Unknown or malformed payloads return an empty vector and never panic.
    pub fn handle_update(&mut self, params: &Value) -> Vec<CallEventPayload> {
        let Some(update) = params.get("update").and_then(Value::as_object) else {
            return Vec::new();
        };
        let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
            return Vec::new();
        };

        match kind {
            "agent_message_chunk" => self.handle_message_chunk(params, update, false),
            "agent_thought_chunk" => self.handle_message_chunk(params, update, true),
            "tool_call" => self.handle_tool_call(update, false),
            "tool_call_update" => self.handle_tool_call(update, true),
            "plan" => self.handle_plan(update),
            "usage_update" => self.handle_usage(update),
            _ => Vec::new(),
        }
    }

    fn handle_message_chunk(
        &mut self,
        params: &Value,
        update: &serde_json::Map<String, Value>,
        is_thought: bool,
    ) -> Vec<CallEventPayload> {
        let Some(content) = update.get("content").and_then(Value::as_object) else {
            return Vec::new();
        };
        if let Some(block_type) = content.get("type").and_then(Value::as_str)
            && block_type != "text"
        {
            return Vec::new();
        }
        let Some(raw_text) = content.get("text").and_then(Value::as_str) else {
            return Vec::new();
        };
        if raw_text.is_empty() {
            return Vec::new();
        }

        let default_id = if is_thought { "thought-1" } else { "msg-1" };
        let block_id = non_empty_str(update.get("messageId"))
            .or_else(|| {
                params
                    .get("_meta")
                    .and_then(|m| non_empty_str(m.get("messageId")))
            })
            .unwrap_or(default_id);
        let block_id = truncate_chars(block_id, MAX_BLOCK_ID_CHARS);

        if !is_thought {
            if let Some((_, existing)) = self.messages.iter_mut().find(|(id, _)| id == &block_id) {
                existing.push_str(raw_text);
            } else {
                self.messages.push((block_id.clone(), raw_text.to_string()));
            }
        }

        // Never drop the tail of an oversized chunk: split it into bounded
        // deltas so the full generated text reaches the activity stream.
        let kind = if is_thought { KIND_THOUGHT } else { KIND_MESSAGE };
        emit_chunked_deltas(kind, &block_id, raw_text)
    }

    fn handle_tool_call(
        &mut self,
        update: &serde_json::Map<String, Value>,
        is_update: bool,
    ) -> Vec<CallEventPayload> {
        let Some(raw_id) = non_empty_str(update.get("toolCallId")) else {
            return Vec::new();
        };
        let tool_call_id = truncate_chars(raw_id, MAX_TOOL_ID_CHARS);
        let prev = self.tools.get(&tool_call_id);

        let tool_kind = non_empty_str(update.get("kind"))
            .map(|k| truncate_chars(k, MAX_TOOL_KIND_CHARS))
            .or_else(|| {
                if is_update {
                    prev.and_then(|p| p.kind.clone())
                } else {
                    None
                }
            });

        let title = non_empty_str(update.get("title"))
            .map(|t| truncate_chars(t, MAX_TOOL_TITLE_CHARS))
            .or_else(|| prev.map(|p| p.title.clone()))
            .or_else(|| tool_kind.clone())
            .unwrap_or_else(|| "Tool".to_string());

        let default_status = if is_update { "in_progress" } else { "pending" };
        let status = non_empty_str(update.get("status"))
            .map(|s| truncate_chars(s, MAX_TOOL_STATUS_CHARS))
            .or_else(|| {
                if is_update {
                    prev.map(|p| p.status.clone())
                } else {
                    None
                }
            })
            .unwrap_or_else(|| default_status.to_string());

        let locations = update
            .get("locations")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| non_empty_str(item.get("path")))
                    .take(MAX_TOOL_LOCATIONS)
                    .map(|p| truncate_chars(p, MAX_LOCATION_CHARS))
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());

        let content = update.get("content").and_then(summarize_content);

        self.tools.insert(
            tool_call_id.clone(),
            ToolMeta {
                title: title.clone(),
                kind: tool_kind.clone(),
                status: status.clone(),
            },
        );

        vec![CallEventPayload::ToolCall {
            tool_call_id,
            title,
            tool_kind,
            status,
            locations,
            content,
        }]
    }

    fn handle_plan(&self, update: &serde_json::Map<String, Value>) -> Vec<CallEventPayload> {
        let Some(raw_entries) = update.get("entries").and_then(Value::as_array) else {
            return Vec::new();
        };

        let mut entries = Vec::new();
        for item in raw_entries {
            if entries.len() >= MAX_PLAN_ENTRIES {
                break;
            }
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(content_str) = non_empty_str(obj.get("content")) else {
                continue;
            };
            let content = truncate_chars(content_str, MAX_PLAN_CONTENT_CHARS);
            let status = non_empty_str(obj.get("status"))
                .map(|s| truncate_chars(s, MAX_PLAN_STATUS_CHARS))
                .unwrap_or_else(|| "pending".to_string());
            let priority = non_empty_str(obj.get("priority"))
                .map(|p| truncate_chars(p, MAX_PLAN_PRIORITY_CHARS));

            entries.push(PlanEntry {
                content,
                status,
                priority,
            });
        }

        if entries.is_empty() {
            Vec::new()
        } else {
            vec![CallEventPayload::Plan { entries }]
        }
    }

    fn handle_usage(&mut self, update: &serde_json::Map<String, Value>) -> Vec<CallEventPayload> {
        let Some(used) = update.get("used").and_then(Value::as_u64) else {
            return Vec::new();
        };
        let Some(size) = update.get("size").and_then(Value::as_u64) else {
            return Vec::new();
        };

        let (cost_amount, cost_currency) = match update.get("cost").and_then(Value::as_object) {
            Some(cost) => {
                let amount = cost.get("amount").and_then(|v| match v {
                    Value::String(s) if !s.is_empty() => {
                        Some(truncate_chars(s, MAX_COST_AMOUNT_CHARS))
                    }
                    Value::Number(n) => Some(truncate_chars(&n.to_string(), MAX_COST_AMOUNT_CHARS)),
                    _ => None,
                });
                let currency = non_empty_str(cost.get("currency"))
                    .map(|c| truncate_chars(c, MAX_COST_CURRENCY_CHARS));
                (amount, currency)
            }
            None => (None, None),
        };

        self.used_tokens = Some(used);

        vec![CallEventPayload::Usage {
            used,
            size,
            cost_amount,
            cost_currency,
        }]
    }
}

/// Summarizes an ACP tool call `content` array into a sanitized text string
/// capped at `MAX_CALL_EVENT_TEXT_CHARS` characters.
pub fn summarize_content(value: &Value) -> Option<String> {
    let items = value.as_array()?;
    let mut parts = Vec::new();

    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(block_type) = obj.get("type").and_then(Value::as_str) else {
            continue;
        };

        match block_type {
            "content" => {
                if let Some(inner) = obj.get("content").and_then(Value::as_object)
                    && inner.get("type").and_then(Value::as_str) == Some("text")
                    && let Some(text) = inner.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    parts.push(text.to_string());
                }
            }
            "text" => {
                if let Some(text) = obj.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    parts.push(text.to_string());
                }
            }
            "diff" => {
                if let Some(path) = non_empty_str(obj.get("path")) {
                    let mut section = format!("diff {path}");
                    if let Some(old_text) = obj.get("oldText").and_then(Value::as_str)
                        && !old_text.is_empty()
                    {
                        section.push_str("\n- ");
                        section.push_str(&truncate_chars(old_text, DIFF_PREVIEW_CHARS));
                    }
                    if let Some(new_text) = obj.get("newText").and_then(Value::as_str)
                        && !new_text.is_empty()
                    {
                        section.push_str("\n+ ");
                        section.push_str(&truncate_chars(new_text, DIFF_PREVIEW_CHARS));
                    }
                    parts.push(section);
                }
            }
            "terminal" => {
                if let Some(term_id) = non_empty_str(obj.get("terminalId")) {
                    parts.push(format!("terminal {term_id}"));
                }
            }
            _ => {}
        }
    }

    if parts.is_empty() {
        return None;
    }

    let cleaned = sanitize_text(&parts.join("\n"), MAX_CALL_EVENT_TEXT_CHARS);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Strips ANSI CSI escape sequences and control characters (preserving `\n` and
/// `\t`), then truncates to at most `max_chars` Unicode scalar values.
pub fn sanitize_text(input: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(input.len().min(max_chars.saturating_mul(4)));
    let mut count = 0usize;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                // Consume '[' and skip CSI parameter/intermediate bytes until final byte.
                chars.next();
                for seq_ch in chars.by_ref() {
                    if ('@'..='~').contains(&seq_ch) {
                        break;
                    }
                }
                continue;
            }
            // Drop lone ESC control character.
            continue;
        }
        if ch.is_control() && ch != '\n' && ch != '\t' {
            continue;
        }
        if count >= max_chars {
            break;
        }
        out.push(ch);
        count += 1;
    }

    out
}

/// Coalesces consecutive `MessageDelta` / `ThoughtDelta` events per block so
/// streaming updates are emitted in larger bounded chunks without reordering.
#[derive(Default)]
pub struct DeltaCoalescer {
    order: Vec<(u8, String)>,
    pending: HashMap<(u8, String), String>,
}

impl DeltaCoalescer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `true` when at least one delta block is buffered.
    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Pushes an event into the coalescer.
    ///
    /// Consecutive `MessageDelta` / `ThoughtDelta` events accumulate per
    /// `(kind, block_id)` and are emitted once a block reaches 8192 characters.
    /// Any non-delta event flushes all pending deltas first, then emits itself.
    pub fn push(&mut self, event: CallEventPayload) -> Vec<CallEventPayload> {
        let (kind, block_id, text) = match event {
            CallEventPayload::MessageDelta { block_id, text } => (KIND_MESSAGE, block_id, text),
            CallEventPayload::ThoughtDelta { block_id, text } => (KIND_THOUGHT, block_id, text),
            other => {
                let mut out = self.flush();
                out.push(other);
                return out;
            }
        };

        if text.is_empty() {
            return Vec::new();
        }

        let key = (kind, block_id);
        let buf = self.pending.entry(key.clone()).or_insert_with(|| {
            self.order.push(key.clone());
            String::new()
        });
        buf.push_str(&text);

        if buf.chars().count() >= COALESCE_FLUSH_CHARS {
            let text = self.pending.remove(&key).unwrap_or_default();
            self.order.retain(|k| k != &key);
            emit_chunked_deltas(key.0, &key.1, &text)
        } else {
            Vec::new()
        }
    }

    /// Flushes all buffered delta blocks in insertion order.
    pub fn flush(&mut self) -> Vec<CallEventPayload> {
        let mut out = Vec::new();
        let order = std::mem::take(&mut self.order);
        for key in order {
            if let Some(text) = self.pending.remove(&key) {
                out.extend(emit_chunked_deltas(key.0, &key.1, &text));
            }
        }
        out
    }
}

fn emit_chunked_deltas(kind: u8, block_id: &str, text: &str) -> Vec<CallEventPayload> {
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let chunk = cap_bytes_char_boundary(rest, MAX_CALL_EVENT_TEXT_CHARS);
        if chunk.is_empty() {
            break;
        }
        let payload = if kind == KIND_THOUGHT {
            CallEventPayload::ThoughtDelta {
                block_id: block_id.to_string(),
                text: chunk.to_string(),
            }
        } else {
            CallEventPayload::MessageDelta {
                block_id: block_id.to_string(),
                text: chunk.to_string(),
            }
        };
        out.push(payload);
        rest = &rest[chunk.len()..];
    }
    out
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    match input.char_indices().nth(max_chars) {
        Some((idx, _)) => input[..idx].to_string(),
        None => input.to_string(),
    }
}

fn cap_bytes_char_boundary(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tinybots_protocol::CallActivityState;

    #[test]
    fn message_and_thought_chunks_normalize_and_exclude_thought_from_final() {
        let mut norm = Normalizer::new();

        let e1 = norm.handle_update(&json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "thinking..." }
            }
        }));
        assert_eq!(
            e1,
            vec![CallEventPayload::ThoughtDelta {
                block_id: "thought-1".to_string(),
                text: "thinking...".to_string(),
            }]
        );
        assert_eq!(norm.take_final_answer(), "");

        let e2 = norm.handle_update(&json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Hello " }
            }
        }));
        let e3 = norm.handle_update(&json!({
            "sessionId": "s1",
            "_meta": { "messageId": "m-meta" },
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "world" }
            }
        }));
        // Non-text content blocks are ignored.
        let e4 = norm.handle_update(&json!({
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "image", "data": "abc" }
            }
        }));

        assert_eq!(
            e2,
            vec![CallEventPayload::MessageDelta {
                block_id: "msg-1".to_string(),
                text: "Hello ".to_string(),
            }]
        );
        assert_eq!(
            e3,
            vec![CallEventPayload::MessageDelta {
                block_id: "m-meta".to_string(),
                text: "world".to_string(),
            }]
        );
        assert!(e4.is_empty());
        assert_eq!(norm.take_final_answer(), "world");
    }

    #[test]
    fn oversized_message_and_thought_chunks_are_split_not_truncated() {
        let big = "éa".repeat(12_000); // 36,000 bytes with 2-byte characters.
        let mut norm = Normalizer::new();
        let events = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m-big",
                "content": { "type": "text", "text": big }
            }
        }));
        assert!(events.len() >= 3);
        let mut joined = String::new();
        for event in &events {
            match event {
                CallEventPayload::MessageDelta { block_id, text } => {
                    assert_eq!(block_id, "m-big");
                    assert!(!text.is_empty());
                    assert!(text.len() <= MAX_CALL_EVENT_TEXT_CHARS);
                    joined.push_str(text);
                }
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(joined, big);
        assert_eq!(norm.take_final_answer(), big);

        let mut thought_norm = Normalizer::new();
        let thought_events = thought_norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": big }
            }
        }));
        assert!(thought_events.len() >= 3);
        let mut thought_joined = String::new();
        for event in &thought_events {
            match event {
                CallEventPayload::ThoughtDelta { block_id, text } => {
                    assert_eq!(block_id, "thought-1");
                    assert!(!text.is_empty());
                    assert!(text.len() <= MAX_CALL_EVENT_TEXT_CHARS);
                    thought_joined.push_str(text);
                }
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(thought_joined, big);
        assert_eq!(thought_norm.take_final_answer(), "");
    }

    #[test]
    fn multiple_message_ids_select_last_non_empty_final_answer() {
        let mut norm = Normalizer::new();

        norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m1",
                "content": { "type": "text", "text": "First " }
            }
        }));
        norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m2",
                "content": { "type": "text", "text": "Second answer" }
            }
        }));
        norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m1",
                "content": { "type": "text", "text": "part 2" }
            }
        }));
        norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m3",
                "content": { "type": "text", "text": "   \n\t  " }
            }
        }));

        // m3 is whitespace-only so m2 (last non-empty in creation order) wins.
        assert_eq!(norm.take_final_answer(), "Second answer");
    }

    #[test]
    fn tool_call_and_update_preserve_metadata_and_summarize_content() {
        let mut norm = Normalizer::new();

        let created = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-1",
                "title": "Edit file",
                "kind": "edit",
                "locations": [{ "path": "src/main.rs" }, { "path": "" }],
                "content": [
                    { "type": "diff", "path": "src/main.rs", "oldText": "a", "newText": "b" },
                    { "type": "terminal", "terminalId": "term-9" }
                ]
            }
        }));
        assert_eq!(
            created,
            vec![CallEventPayload::ToolCall {
                tool_call_id: "tc-1".to_string(),
                title: "Edit file".to_string(),
                tool_kind: Some("edit".to_string()),
                status: "pending".to_string(),
                locations: Some(vec!["src/main.rs".to_string()]),
                content: Some("diff src/main.rs\n- a\n+ b\nterminal term-9".to_string()),
            }]
        );

        let updated = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "status": "completed",
                "content": [
                    { "type": "content", "content": { "type": "text", "text": "done" } },
                    { "type": "text", "text": "\x1b[32mok\x1b[0m" }
                ]
            }
        }));
        assert_eq!(
            updated,
            vec![CallEventPayload::ToolCall {
                tool_call_id: "tc-1".to_string(),
                title: "Edit file".to_string(),
                tool_kind: Some("edit".to_string()),
                status: "completed".to_string(),
                locations: None,
                content: Some("done\nok".to_string()),
            }]
        );

        // Update without prior tool_call defaults status to in_progress and title to Tool.
        let orphan = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-2"
            }
        }));
        assert_eq!(
            orphan,
            vec![CallEventPayload::ToolCall {
                tool_call_id: "tc-2".to_string(),
                title: "Tool".to_string(),
                tool_kind: None,
                status: "in_progress".to_string(),
                locations: None,
                content: None,
            }]
        );
    }

    #[test]
    fn tool_call_locations_are_capped() {
        let mut norm = Normalizer::new();
        let locs: Vec<Value> = (0..(MAX_TOOL_LOCATIONS + 10))
            .map(|i| json!({ "path": format!("file-{i}.rs") }))
            .collect();

        let events = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-cap",
                "locations": locs
            }
        }));

        match &events[0] {
            CallEventPayload::ToolCall {
                locations: Some(paths),
                ..
            } => assert_eq!(paths.len(), MAX_TOOL_LOCATIONS),
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn plan_mapping_defaults_and_skips_empty() {
        let mut norm = Normalizer::new();

        let empty = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "plan",
                "entries": [{ "content": "" }, "bad"]
            }
        }));
        assert!(empty.is_empty());

        let events = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "plan",
                "entries": [
                    { "content": "Write code" },
                    { "content": "Run tests", "status": "in_progress", "priority": "high" }
                ]
            }
        }));
        assert_eq!(
            events,
            vec![CallEventPayload::Plan {
                entries: vec![
                    PlanEntry {
                        content: "Write code".to_string(),
                        status: "pending".to_string(),
                        priority: None,
                    },
                    PlanEntry {
                        content: "Run tests".to_string(),
                        status: "in_progress".to_string(),
                        priority: Some("high".to_string()),
                    },
                ]
            }]
        );
    }

    #[test]
    fn usage_update_with_cost_and_invalid_ignored() {
        let mut norm = Normalizer::new();

        let missing = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "usage_update",
                "used": 100
            }
        }));
        assert!(missing.is_empty());
        assert_eq!(norm.used_tokens(), None);

        let negative = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "usage_update",
                "used": -1,
                "size": 1000
            }
        }));
        assert!(negative.is_empty());

        let valid = norm.handle_update(&json!({
            "update": {
                "sessionUpdate": "usage_update",
                "used": 1234,
                "size": 200000,
                "cost": { "amount": 0.42, "currency": "USD" }
            }
        }));
        assert_eq!(
            valid,
            vec![CallEventPayload::Usage {
                used: 1234,
                size: 200000,
                cost_amount: Some("0.42".to_string()),
                cost_currency: Some("USD".to_string()),
            }]
        );
        assert_eq!(norm.used_tokens(), Some(1234));
    }

    #[test]
    fn unknown_and_malformed_updates_are_ignored() {
        let mut norm = Normalizer::new();
        assert!(norm.handle_update(&json!(null)).is_empty());
        assert!(norm.handle_update(&json!({})).is_empty());
        assert!(
            norm.handle_update(&json!({
                "update": { "sessionUpdate": "something_new" }
            }))
            .is_empty()
        );
        assert!(
            norm.handle_update(&json!({
                "update": { "sessionUpdate": "tool_call" }
            }))
            .is_empty()
        );
    }

    #[test]
    fn sanitize_strips_ansi_and_control_and_truncates_on_char_boundary() {
        let raw = "\x1b[31mred\x1b[0m\x07\n\t你好世界";
        let cleaned = sanitize_text(raw, 7);
        assert_eq!(cleaned, "red\n\t你好");
        assert!(sanitize_text("\x1b[12;34", 10).is_empty());
    }

    #[test]
    fn delta_coalescer_coalesces_same_block_and_flushes_on_non_delta() {
        let mut c = DeltaCoalescer::new();
        assert!(!c.has_pending());

        assert!(
            c.push(CallEventPayload::MessageDelta {
                block_id: "m1".to_string(),
                text: "Hel".to_string(),
            })
            .is_empty()
        );
        assert!(
            c.push(CallEventPayload::MessageDelta {
                block_id: "m1".to_string(),
                text: "lo".to_string(),
            })
            .is_empty()
        );
        assert!(c.has_pending());

        let status = CallEventPayload::Status {
            state: CallActivityState::Running,
            stop_reason: None,
            message: None,
        };
        let out = c.push(status.clone());
        assert!(!c.has_pending());
        assert_eq!(
            out,
            vec![
                CallEventPayload::MessageDelta {
                    block_id: "m1".to_string(),
                    text: "Hello".to_string(),
                },
                status,
            ]
        );
    }

    #[test]
    fn delta_coalescer_flushes_at_threshold_and_preserves_order() {
        let mut c = DeltaCoalescer::new();

        let big = "a".repeat(COALESCE_FLUSH_CHARS);
        let flushed = c.push(CallEventPayload::MessageDelta {
            block_id: "big".to_string(),
            text: big.clone(),
        });
        assert_eq!(
            flushed,
            vec![CallEventPayload::MessageDelta {
                block_id: "big".to_string(),
                text: big,
            }]
        );
        assert!(!c.has_pending());

        assert!(
            c.push(CallEventPayload::ThoughtDelta {
                block_id: "t1".to_string(),
                text: "one".to_string(),
            })
            .is_empty()
        );
        assert!(
            c.push(CallEventPayload::MessageDelta {
                block_id: "m1".to_string(),
                text: "two".to_string(),
            })
            .is_empty()
        );
        assert!(
            c.push(CallEventPayload::ThoughtDelta {
                block_id: "t1".to_string(),
                text: "!".to_string(),
            })
            .is_empty()
        );

        let out = c.flush();
        assert!(!c.has_pending());
        assert_eq!(
            out,
            vec![
                CallEventPayload::ThoughtDelta {
                    block_id: "t1".to_string(),
                    text: "one!".to_string(),
                },
                CallEventPayload::MessageDelta {
                    block_id: "m1".to_string(),
                    text: "two".to_string(),
                },
            ]
        );
    }
}

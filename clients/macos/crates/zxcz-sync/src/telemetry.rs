use serde::{Deserialize, Serialize};
use serde_json::Value;
use zxcz_wire::ThreadProjection;

/// Exact Web-parity per-thread telemetry snapshot derived from `ThreadProjection`,
/// mirroring `packages/client-runtime/src/state/turnTelemetry.ts`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TurnTelemetry {
    pub running_count: u32,
    pub measured_model: Option<String>,
    pub tps: Option<f64>,
    pub ttft_seconds: Option<f64>,
    pub cache_hit_percent: Option<f64>,
    pub turn_cost_usd: Option<f64>,
    pub turn_cost_currency: Option<String>,
    pub context_used_tokens: Option<u64>,
    pub context_max_tokens: Option<u64>,
    pub context_used_percent: Option<f64>,
    pub context_cached_pct: f64,
    pub context_cache_write_pct: f64,
    pub context_uncached_pct: f64,
    pub context_reasoning_pct: f64,
    pub context_output_pct: f64,
    pub context_other_pct: f64,
}

fn opt_f64_eq(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => x.to_bits() == y.to_bits(),
        (None, None) => true,
        _ => false,
    }
}

impl PartialEq for TurnTelemetry {
    fn eq(&self, other: &Self) -> bool {
        self.running_count == other.running_count
            && self.measured_model == other.measured_model
            && opt_f64_eq(self.tps, other.tps)
            && opt_f64_eq(self.ttft_seconds, other.ttft_seconds)
            && opt_f64_eq(self.cache_hit_percent, other.cache_hit_percent)
            && opt_f64_eq(self.turn_cost_usd, other.turn_cost_usd)
            && self.turn_cost_currency == other.turn_cost_currency
            && self.context_used_tokens == other.context_used_tokens
            && self.context_max_tokens == other.context_max_tokens
            && opt_f64_eq(self.context_used_percent, other.context_used_percent)
            && self.context_cached_pct.to_bits() == other.context_cached_pct.to_bits()
            && self.context_cache_write_pct.to_bits() == other.context_cache_write_pct.to_bits()
            && self.context_uncached_pct.to_bits() == other.context_uncached_pct.to_bits()
            && self.context_reasoning_pct.to_bits() == other.context_reasoning_pct.to_bits()
            && self.context_output_pct.to_bits() == other.context_output_pct.to_bits()
            && self.context_other_pct.to_bits() == other.context_other_pct.to_bits()
    }
}

impl Eq for TurnTelemetry {}

impl TurnTelemetry {
    pub fn has_data(&self) -> bool {
        self.running_count > 0
            || self.tps.is_some()
            || self.ttft_seconds.is_some()
            || self.cache_hit_percent.is_some()
            || self.turn_cost_usd.is_some()
            || self.context_used_tokens.is_some()
    }
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn u64_field(v: &Value, key: &str) -> Option<u64> {
    v.get(key)
        .and_then(|x| x.as_u64().or_else(|| x.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(|n| n.round() as u64)))
}

fn f64_field(v: &Value, key: &str) -> Option<f64> {
    v.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
}

fn is_active_run_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("preparing" | "queued" | "starting" | "running" | "waiting")
    )
}

fn is_executed_or_active_run(run: &Value) -> bool {
    !matches!(str_field(run, "status"), Some("cancelled" | "queued"))
        || str_field(run, "startedAt").is_some()
        || str_field(run, "workStartedAt").is_some()
}

fn is_delivered_turn(turn: &Value) -> bool {
    !matches!(str_field(turn, "status"), Some("cancelled" | "superseded"))
}

fn is_generation_item_type(t: Option<&str>) -> bool {
    matches!(
        t,
        Some(
            "assistant_message"
                | "reasoning"
                | "proposed_plan"
                | "todo_list"
                | "file_change"
                | "command_execution"
                | "file_search"
                | "web_search"
                | "dynamic_tool"
                | "subagent"
        )
    )
}

fn is_text_generation_item_type(t: Option<&str>) -> bool {
    matches!(
        t,
        Some("assistant_message" | "reasoning" | "proposed_plan")
    )
}

fn is_tool_wait_item_type(t: Option<&str>) -> bool {
    matches!(
        t,
        Some(
            "command_execution"
                | "dynamic_tool"
                | "file_change"
                | "file_search"
                | "web_search"
        )
    )
}

/// Parses an ISO-8601 / RFC3339 UTC or offset timestamp string into epoch milliseconds.
pub fn parse_epoch_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut idx = 19usize;
    let mut millis: i64 = 0;
    if idx < bytes.len() && bytes[idx] == b'.' {
        idx += 1;
        let start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &s[start..idx];
        if !frac.is_empty() {
            let mut m = 0i64;
            let mut weight = 100i64;
            for ch in frac.bytes().take(3) {
                m += (ch - b'0') as i64 * weight;
                weight /= 10;
            }
            millis = m;
        }
    }

    let mut tz_offset_secs: i64 = 0;
    if idx < bytes.len() {
        match bytes[idx] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign: i64 = if bytes[idx] == b'+' { 1 } else { -1 };
                let rest = &s[idx + 1..];
                if rest.len() >= 5 && rest.as_bytes()[2] == b':' {
                    let oh: i64 = rest[0..2].parse().ok()?;
                    let om: i64 = rest[3..5].parse().ok()?;
                    tz_offset_secs = sign * (oh * 3600 + om * 60);
                } else if rest.len() >= 4 {
                    let oh: i64 = rest[0..2].parse().ok()?;
                    let om: i64 = rest[2..4].parse().ok()?;
                    tz_offset_secs = sign * (oh * 3600 + om * 60);
                }
            }
            _ => {}
        }
    }

    // Howard Hinnant's civil-from-days inverse algorithm (days since 1970-01-01).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = if month > 2 { month as i64 - 3 } else { month as i64 + 9 };
    let doy = (153 * m_adj + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;

    let total_secs = days * 86400 + hour * 3600 + minute * 60 + second - tz_offset_secs;
    Some(total_secs * 1000 + millis)
}

fn epoch_field(v: &Value, key: &str) -> Option<i64> {
    match v.get(key)? {
        Value::String(s) => parse_epoch_ms(s),
        Value::Number(n) => n.as_i64(),
        _ => None,
    }
}

fn estimate_tokens_from_text(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        let code = ch as u32;
        if (0x3400..=0x9fff).contains(&code)
            || (0xf900..=0xfaff).contains(&code)
            || (0x3040..=0x30ff).contains(&code)
            || (0xac00..=0xd7af).contains(&code)
        {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    let est = (cjk as f64 * 0.7 + other as f64 / 4.0).round() as u64;
    est.max(1)
}

fn merge_intervals(mut intervals: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    intervals.retain(|(s, e)| e > s);
    if intervals.is_empty() {
        return Vec::new();
    }
    intervals.sort_unstable_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut merged = Vec::with_capacity(intervals.len());
    let (mut cur_s, mut cur_e) = intervals[0];
    for (s, e) in intervals.into_iter().skip(1) {
        if s <= cur_e {
            if e > cur_e {
                cur_e = e;
            }
        } else {
            merged.push((cur_s, cur_e));
            cur_s = s;
            cur_e = e;
        }
    }
    merged.push((cur_s, cur_e));
    merged
}

fn subtract_intervals(base: Vec<(i64, i64)>, excluded: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    let mb = merge_intervals(base);
    if mb.is_empty() {
        return Vec::new();
    }
    let me = merge_intervals(excluded);
    if me.is_empty() {
        return mb;
    }
    let mut result = Vec::new();
    let mut ex_idx = 0usize;
    for (b_start, b_end) in mb {
        let mut cursor = b_start;
        while ex_idx < me.len() && me[ex_idx].1 <= b_start {
            ex_idx += 1;
        }
        let mut scan = ex_idx;
        while scan < me.len() && me[scan].0 < b_end {
            let (e_start, e_end) = me[scan];
            if e_start > cursor {
                result.push((cursor, e_start.min(b_end)));
            }
            if e_end > cursor {
                cursor = e_end;
            }
            if cursor >= b_end {
                break;
            }
            scan += 1;
        }
        if cursor < b_end {
            result.push((cursor, b_end));
        }
    }
    result
}

fn sum_intervals_ms(intervals: &[(i64, i64)]) -> i64 {
    intervals.iter().map(|(s, e)| (e - s).max(0)).sum()
}

struct ModelRate {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
}

fn resolve_fallback_rate(model: Option<&str>) -> Option<ModelRate> {
    let raw = model?.trim();
    if raw.is_empty() {
        return None;
    }
    let lower = raw.to_lowercase();
    let m = lower.rsplit('/').next().unwrap_or(&lower);
    if m.contains("claude") && m.contains("opus") {
        Some(ModelRate {
            input: 15.0,
            output: 75.0,
            cache_read: 1.5,
            cache_write: 18.75,
        })
    } else if m.contains("claude") && m.contains("haiku") {
        Some(ModelRate {
            input: 0.8,
            output: 4.0,
            cache_read: 0.08,
            cache_write: 1.0,
        })
    } else if m.contains("claude") {
        Some(ModelRate {
            input: 3.0,
            output: 15.0,
            cache_read: 0.3,
            cache_write: 3.75,
        })
    } else if m.contains("gpt-5")
        || m.contains("gpt-6")
        || m.contains("codex")
        || m.starts_with("o3")
        || m.starts_with("o4")
    {
        Some(ModelRate {
            input: 2.5,
            output: 15.0,
            cache_read: 0.25,
            cache_write: 2.5,
        })
    } else if m.contains("gemini") && m.contains("flash") {
        Some(ModelRate {
            input: 0.3,
            output: 2.5,
            cache_read: 0.03,
            cache_write: 0.3,
        })
    } else if m.contains("gemini") {
        Some(ModelRate {
            input: 1.25,
            output: 10.0,
            cache_read: 0.125,
            cache_write: 1.25,
        })
    } else if m.contains("grok") {
        Some(ModelRate {
            input: 3.0,
            output: 15.0,
            cache_read: 0.75,
            cache_write: 3.0,
        })
    } else {
        None
    }
}

#[derive(Default)]
struct ContextSnapshot {
    used_tokens: Option<u64>,
    max_tokens: Option<u64>,
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_output_tokens: Option<u64>,
    last_input_tokens: Option<u64>,
    last_cached_input_tokens: Option<u64>,
    last_output_tokens: Option<u64>,
    last_reasoning_output_tokens: Option<u64>,
    duration_ms: Option<i64>,
    cost_amount: Option<f64>,
    cost_currency: Option<String>,
}

fn extract_context_snapshot(
    proj: &ThreadProjection,
    active_provider_thread_id: Option<&str>,
) -> Option<ContextSnapshot> {
    let active_pt = active_provider_thread_id.and_then(|pid| {
        proj.provider_threads
            .iter()
            .find(|pt| str_field(pt, "id") == Some(pid))
    });

    // Latest providerTurn tokenUsage on the active provider thread (mirrors latestProviderTurnTokenUsage).
    let mut latest_turn_usage: Option<(&Value, i64)> = None;
    for turn in &proj.provider_turns {
        if let Some(pid) = active_provider_thread_id
            && str_field(turn, "providerThreadId") != Some(pid)
        {
            continue;
        }
        if let Some(tu) = turn.get("tokenUsage").filter(|v| v.is_object()) {
            let ts = epoch_field(tu, "updatedAt").unwrap_or(0);
            if latest_turn_usage.is_none_or(|(_, prev_ts)| ts >= prev_ts) {
                latest_turn_usage = Some((tu, ts));
            }
        }
    }

    let pt_usage = active_pt
        .and_then(|pt| pt.get("contextUsage"))
        .filter(|v| v.is_object());

    // Pick whichever source has the newest timestamp or data (preferring rich contextUsage when equal).
    let primary = match (pt_usage, latest_turn_usage) {
        (Some(cu), Some((tu, tu_ts))) => {
            let cu_ts = epoch_field(cu, "updatedAt").unwrap_or(0);
            if tu_ts > cu_ts { tu } else { cu }
        }
        (Some(cu), None) => cu,
        (None, Some((tu, _))) => tu,
        (None, None) => return None,
    };

    let fallback = pt_usage.filter(|&cu| !std::ptr::eq(cu, primary));

    let get_u64 = |k: &str| u64_field(primary, k).or_else(|| fallback.and_then(|f| u64_field(f, k)));
    let cost_obj = primary
        .get("cost")
        .or_else(|| fallback.and_then(|f| f.get("cost")))
        .filter(|v| v.is_object());

    Some(ContextSnapshot {
        used_tokens: get_u64("usedTokens"),
        max_tokens: get_u64("maxTokens"),
        input_tokens: get_u64("inputTokens"),
        cached_input_tokens: get_u64("cachedInputTokens"),
        output_tokens: get_u64("outputTokens"),
        reasoning_output_tokens: get_u64("reasoningOutputTokens"),
        last_input_tokens: get_u64("lastInputTokens"),
        last_cached_input_tokens: get_u64("lastCachedInputTokens"),
        last_output_tokens: get_u64("lastOutputTokens"),
        last_reasoning_output_tokens: get_u64("lastReasoningOutputTokens"),
        duration_ms: get_u64("durationMs").map(|v| v as i64),
        cost_amount: cost_obj.and_then(|c| f64_field(c, "amount")),
        cost_currency: cost_obj
            .and_then(|c| str_field(c, "currency"))
            .map(ToString::to_string),
    })
}

#[derive(Default)]
struct ExtractedUsage {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    cache_creation_tokens: u64,
    output_tokens: Option<u64>,
    reasoning_tokens: u64,
}

fn turn_has_token_counts(turn: &Value) -> bool {
    if let Some(ttu) = turn.get("turnTokenUsage").filter(|v| v.is_object())
        && (u64_field(ttu, "inputTokens").is_some() || u64_field(ttu, "outputTokens").is_some())
    {
        return true;
    }
    if let Some(lu) = turn.get("tokenUsage").filter(|v| v.is_object())
        && (u64_field(lu, "inputTokens").is_some() || u64_field(lu, "outputTokens").is_some())
    {
        return true;
    }
    false
}

fn extract_turn_usage(
    turn: Option<&Value>,
    ctx: Option<&ContextSnapshot>,
    is_target_latest: bool,
    has_target_run: bool,
) -> ExtractedUsage {
    if let Some(t) = turn {
        if let Some(ttu) = t.get("turnTokenUsage").filter(|v| v.is_object())
            && (u64_field(ttu, "inputTokens").is_some() || u64_field(ttu, "outputTokens").is_some())
        {
            return ExtractedUsage {
                input_tokens: u64_field(ttu, "inputTokens"),
                cached_input_tokens: u64_field(ttu, "cachedInputTokens"),
                cache_creation_tokens: u64_field(ttu, "cacheCreationTokens").unwrap_or(0),
                output_tokens: u64_field(ttu, "outputTokens"),
                reasoning_tokens: u64_field(ttu, "reasoningTokens").unwrap_or(0),
            };
        }
        if let Some(lu) = t.get("tokenUsage").filter(|v| v.is_object())
            && (u64_field(lu, "inputTokens").is_some() || u64_field(lu, "outputTokens").is_some())
        {
            return ExtractedUsage {
                input_tokens: u64_field(lu, "inputTokens"),
                cached_input_tokens: u64_field(lu, "cachedInputTokens"),
                cache_creation_tokens: 0,
                output_tokens: u64_field(lu, "outputTokens"),
                reasoning_tokens: u64_field(lu, "reasoningOutputTokens").unwrap_or(0),
            };
        }
    }
    if turn.is_none() && has_target_run {
        return ExtractedUsage::default();
    }
    if is_target_latest && let Some(c) = ctx {
        if c.last_input_tokens.is_some() || c.last_output_tokens.is_some() {
            return ExtractedUsage {
                input_tokens: c.last_input_tokens,
                cached_input_tokens: c.last_cached_input_tokens,
                cache_creation_tokens: 0,
                output_tokens: c.last_output_tokens,
                reasoning_tokens: c.last_reasoning_output_tokens.unwrap_or(0),
            };
        }
        return ExtractedUsage {
            input_tokens: c.input_tokens,
            cached_input_tokens: c.cached_input_tokens,
            cache_creation_tokens: 0,
            output_tokens: c.output_tokens,
            reasoning_tokens: c.reasoning_output_tokens.unwrap_or(0),
        };
    }
    ExtractedUsage::default()
}

fn item_matches(item: &Value, run_id: Option<&str>, turn_id: Option<&str>) -> bool {
    if let Some(rid) = run_id {
        if str_field(item, "runId") != Some(rid) {
            return false;
        }
        if let Some(tid) = turn_id
            && let Some(item_tid) = str_field(item, "providerTurnId")
            && item_tid != tid
        {
            return false;
        }
        true
    } else if let Some(tid) = turn_id {
        str_field(item, "providerTurnId") == Some(tid)
    } else {
        false
    }
}

fn find_first_output_ms(
    proj: &ThreadProjection,
    run_id: Option<&str>,
    turn_id: Option<&str>,
    run_start_ms: Option<i64>,
) -> Option<i64> {
    let mut earliest: Option<i64> = None;
    for pti in &proj.visible_turn_items {
        let item = &pti.item;
        if !is_generation_item_type(str_field(item, "type")) {
            continue;
        }
        if !item_matches(item, run_id, turn_id) {
            continue;
        }
        let ts = epoch_field(item, "startedAt")
            .or_else(|| epoch_field(item, "completedAt"))
            .or_else(|| epoch_field(item, "updatedAt"));
        let Some(ts) = ts else { continue };
        if let Some(rs) = run_start_ms
            && ts < rs - 1_000
        {
            continue;
        }
        if earliest.is_none_or(|e| ts < e) {
            earliest = Some(ts);
        }
    }
    earliest
}

fn find_latest_item_ms(
    proj: &ThreadProjection,
    run_id: Option<&str>,
    turn_id: Option<&str>,
) -> Option<i64> {
    let mut latest: Option<i64> = None;
    for pti in &proj.visible_turn_items {
        let item = &pti.item;
        if !is_generation_item_type(str_field(item, "type")) {
            continue;
        }
        if !item_matches(item, run_id, turn_id) {
            continue;
        }
        for key in ["completedAt", "updatedAt", "startedAt"] {
            if let Some(ts) = epoch_field(item, key)
                && latest.is_none_or(|l| ts > l)
            {
                latest = Some(ts);
            }
        }
    }
    latest
}

struct GenMetrics {
    streamed_tokens: u64,
    generation_duration_ms: i64,
    tool_wait_intervals: Vec<(i64, i64)>,
}

fn compute_text_generation_metrics(
    proj: &ThreadProjection,
    run_id: Option<&str>,
    turn_id: Option<&str>,
) -> GenMetrics {
    let mut streamed_tokens: u64 = 0;
    let mut gen_intervals = Vec::new();
    let mut tool_intervals = Vec::new();

    let source_items: Vec<&Value> = if !proj.turn_items.is_empty() {
        proj.turn_items.iter().collect()
    } else {
        proj.visible_turn_items.iter().map(|p| &p.item).collect()
    };

    for item in source_items {
        let ty = str_field(item, "type");
        let is_text = is_text_generation_item_type(ty);
        let is_tool = is_tool_wait_item_type(ty);
        if !is_text && !is_tool {
            continue;
        }
        if !item_matches(item, run_id, turn_id) {
            continue;
        }
        let start_ms = epoch_field(item, "startedAt");
        let end_ms = epoch_field(item, "completedAt").or_else(|| epoch_field(item, "updatedAt"));
        if is_text {
            let text = str_field(item, "text")
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    if ty == Some("reasoning") {
                        str_field(item, "summary")
                    } else {
                        None
                    }
                })
                .unwrap_or("");
            streamed_tokens = streamed_tokens.saturating_add(estimate_tokens_from_text(text));
            if let (Some(s), Some(e)) = (start_ms, end_ms)
                && e > s
            {
                gen_intervals.push((s, e));
            }
        } else if is_tool
            && let (Some(s), Some(e)) = (start_ms, end_ms)
            && e > s
        {
            tool_intervals.push((s, e));
        }
    }

    let effective_gen = subtract_intervals(gen_intervals, tool_intervals.clone());
    GenMetrics {
        streamed_tokens,
        generation_duration_ms: sum_intervals_ms(&effective_gen),
        tool_wait_intervals: tool_intervals,
    }
}

pub fn derive_turn_telemetry(proj: &ThreadProjection) -> TurnTelemetry {
    let active_provider_thread_id = str_field(&proj.thread, "activeProviderThreadId");
    let delivered_turns: Vec<&Value> = proj
        .provider_turns
        .iter()
        .filter(|t| is_delivered_turn(t))
        .collect();

    let active_runs = proj
        .runs
        .iter()
        .filter(|r| is_active_run_status(str_field(r, "status")))
        .count() as u32;
    let active_turns_without_runs = if active_runs == 0 {
        delivered_turns
            .iter()
            .filter(|t| matches!(str_field(t, "status"), Some("running" | "pending")))
            .count() as u32
    } else {
        0
    };
    let active_subagents = proj
        .subagents
        .iter()
        .filter(|s| is_active_run_status(str_field(s, "status")))
        .count() as u32;
    let running_count = active_runs + active_turns_without_runs + active_subagents;

    let mut ordered_runs: Vec<&Value> = proj
        .runs
        .iter()
        .filter(|r| is_executed_or_active_run(r))
        .collect();
    ordered_runs.sort_by_key(|r| {
        (
            epoch_field(r, "workStartedAt")
                .or_else(|| epoch_field(r, "startedAt"))
                .or_else(|| epoch_field(r, "requestedAt"))
                .unwrap_or(0),
            u64_field(r, "ordinal").unwrap_or(0),
        )
    });

    let target_run: Option<&Value> = ordered_runs
        .iter()
        .rev()
        .find(|r| is_active_run_status(str_field(r, "status")))
        .copied()
        .or_else(|| ordered_runs.last().copied());
    let latest_run = ordered_runs.last().copied();
    let is_target_latest = match (target_run, latest_run) {
        (Some(tr), Some(lr)) => str_field(tr, "id") == str_field(lr, "id"),
        _ => true,
    };

    let target_turn: Option<&Value> = if let Some(tr) = target_run {
        if let Some(attempt_id) = str_field(tr, "activeAttemptId") {
            delivered_turns
                .iter()
                .rev()
                .find(|t| str_field(t, "runAttemptId") == Some(attempt_id))
                .copied()
        } else {
            None
        }
        .or_else(|| {
            let rid = str_field(tr, "id")?;
            delivered_turns
                .iter()
                .rev()
                .find(|t| str_field(t, "runId") == Some(rid))
                .copied()
        })
    } else {
        delivered_turns
            .iter()
            .rev()
            .find(|t| {
                active_provider_thread_id
                    .is_none_or(|pid| str_field(t, "providerThreadId") == Some(pid))
            })
            .copied()
    };

    let target_run_id = target_run.and_then(|r| str_field(r, "id"));
    let target_turn_id = target_turn.and_then(|t| str_field(t, "id"));

    let effective_start_ms = target_turn
        .and_then(|t| epoch_field(t, "startedAt"))
        .or_else(|| target_run.and_then(|r| epoch_field(r, "startedAt")))
        .or_else(|| target_run.and_then(|r| epoch_field(r, "requestedAt")));
    let first_output_ms = find_first_output_ms(proj, target_run_id, target_turn_id, effective_start_ms);

    let ttft_seconds = match (effective_start_ms, first_output_ms) {
        (Some(start), Some(first)) => Some(((first - start).max(0) as f64) / 1000.0),
        _ => None,
    };

    let ctx = extract_context_snapshot(proj, active_provider_thread_id);
    let raw_usage = extract_turn_usage(target_turn, ctx.as_ref(), is_target_latest, target_run.is_some());

    let is_target_active = target_turn
        .is_some_and(|t| matches!(str_field(t, "status"), Some("running" | "pending")))
        || target_run.is_some_and(|r| is_active_run_status(str_field(r, "status")));

    let fallback_usage_turn: Option<&Value> =
        if is_target_active && raw_usage.input_tokens.is_none() && raw_usage.output_tokens.is_none() {
            delivered_turns
                .iter()
                .rev()
                .find(|t| {
                    target_turn_id.is_none_or(|tid| str_field(t, "id") != Some(tid))
                        && active_provider_thread_id
                            .is_none_or(|pid| str_field(t, "providerThreadId") == Some(pid))
                        && turn_has_token_counts(t)
                })
                .copied()
        } else {
            None
        };
    let fallback_usage_run: Option<&Value> = fallback_usage_turn.and_then(|ft| {
        let aid = str_field(ft, "runAttemptId")?;
        ordered_runs
            .iter()
            .find(|r| str_field(r, "activeAttemptId") == Some(aid))
            .copied()
    });

    let metrics_turn = fallback_usage_turn.or(target_turn);
    let metrics_run = if fallback_usage_turn.is_some() {
        fallback_usage_run
    } else {
        target_run
    };
    let usage = if fallback_usage_turn.is_some() {
        extract_turn_usage(fallback_usage_turn, ctx.as_ref(), false, fallback_usage_run.is_some())
    } else {
        raw_usage
    };

    let cache_hit_percent = match (usage.input_tokens, usage.cached_input_tokens) {
        (Some(inp), Some(cached)) if inp > 0 => {
            Some(((cached as f64 / inp as f64) * 100.0).clamp(0.0, 100.0))
        }
        _ => None,
    };

    let metrics_run_id = metrics_run.and_then(|r| str_field(r, "id"));
    let metrics_turn_id = metrics_turn.and_then(|t| str_field(t, "id"));
    let turn_start_ms = metrics_turn
        .and_then(|t| epoch_field(t, "startedAt"))
        .or_else(|| metrics_run.and_then(|r| epoch_field(r, "startedAt")))
        .or_else(|| metrics_run.and_then(|r| epoch_field(r, "requestedAt")));
    let metrics_first_output_ms = if fallback_usage_turn.is_some() {
        find_first_output_ms(proj, metrics_run_id, metrics_turn_id, turn_start_ms)
    } else {
        first_output_ms
    };
    let turn_completed_ms = metrics_turn
        .and_then(|t| epoch_field(t, "completedAt"))
        .or_else(|| metrics_run.and_then(|r| epoch_field(r, "completedAt")));

    let is_metrics_active = fallback_usage_turn.is_none()
        && (metrics_turn.is_some_and(|t| matches!(str_field(t, "status"), Some("running" | "pending")))
            || metrics_run.is_some_and(|r| is_active_run_status(str_field(r, "status"))));

    let metrics_gen = compute_text_generation_metrics(proj, metrics_run_id, metrics_turn_id);
    let active_gen = if fallback_usage_turn.is_some() {
        compute_text_generation_metrics(proj, target_run_id, target_turn_id)
    } else {
        GenMetrics {
            streamed_tokens: metrics_gen.streamed_tokens,
            generation_duration_ms: metrics_gen.generation_duration_ms,
            tool_wait_intervals: metrics_gen.tool_wait_intervals.clone(),
        }
    };

    let live_updated_ms = metrics_turn
        .and_then(|t| t.get("tokenUsage"))
        .and_then(|tu| epoch_field(tu, "updatedAt"));
    let latest_item_ms = find_latest_item_ms(proj, metrics_run_id, metrics_turn_id);
    let active_end_ms = match (live_updated_ms, latest_item_ms) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let end_ms = turn_completed_ms.or(if is_metrics_active { active_end_ms } else { None });

    let live_streamed_active = is_target_active
        && usage.output_tokens.is_none()
        && active_gen.streamed_tokens > 0
        && active_gen.generation_duration_ms >= 200;

    let mut tps: Option<f64> = None;
    if live_streamed_active {
        tps = Some(active_gen.streamed_tokens as f64 / (active_gen.generation_duration_ms as f64 / 1000.0));
    } else if let Some(out_tokens) = usage.output_tokens.filter(|&v| v > 0) {
        let mut gen_duration_ms: Option<i64> = None;
        if metrics_gen.generation_duration_ms >= 200 {
            gen_duration_ms = Some(metrics_gen.generation_duration_ms);
        } else if let (Some(end), Some(start)) = (end_ms, turn_start_ms) {
            let decode_start = match metrics_first_output_ms {
                Some(fo) if fo >= start && end - fo >= 200 => fo,
                _ => start,
            };
            if end > decode_start {
                let elapsed = sum_intervals_ms(&subtract_intervals(
                    vec![(decode_start, end)],
                    metrics_gen.tool_wait_intervals.clone(),
                ));
                if elapsed >= 50 {
                    gen_duration_ms = Some(elapsed);
                }
            }
        } else if is_target_latest
            && fallback_usage_turn.is_none()
            && let Some(dur) = ctx.as_ref().and_then(|c| c.duration_ms).filter(|&d| d >= 50)
        {
            gen_duration_ms = Some(dur);
        }
        if let Some(dur) = gen_duration_ms {
            tps = Some(out_tokens as f64 / (dur as f64 / 1000.0));
        }
    }

    fn first_model_of<'a>(turn: Option<&'a Value>) -> Option<&'a str> {
        turn.and_then(|t| t.get("turnTokenUsage"))
            .and_then(|u| u.get("models"))
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .or_else(|| turn.and_then(|t| str_field(t, "model")))
    }
    fn run_model_of<'a>(run: Option<&'a Value>) -> Option<&'a str> {
        run.and_then(|r| r.get("modelSelection"))
            .and_then(|ms| str_field(ms, "model"))
    }
    let thread_model = proj
        .thread
        .get("modelSelection")
        .and_then(|ms| str_field(ms, "model"));

    let measured_model = first_model_of(target_turn)
        .or_else(|| run_model_of(target_run))
        .or_else(|| first_model_of(metrics_turn))
        .or(thread_model)
        .map(ToString::to_string);
    let cost_model = first_model_of(metrics_turn)
        .or_else(|| run_model_of(metrics_run))
        .or(measured_model.as_deref());

    let provider_cost = if is_target_latest && fallback_usage_turn.is_none() {
        ctx.as_ref().and_then(|c| c.cost_amount.map(|a| (a, c.cost_currency.clone())))
    } else {
        None
    };

    let mut turn_cost_usd: Option<f64> = None;
    let mut turn_cost_currency: Option<String> = None;
    if let Some((amount, currency)) = provider_cost {
        turn_cost_usd = Some(amount);
        turn_cost_currency = currency.or_else(|| Some("USD".to_string()));
    } else if let Some(rates) = resolve_fallback_rate(cost_model) {
        if usage.input_tokens.is_some() || usage.output_tokens.is_some() {
            let raw_input = usage.input_tokens.unwrap_or(0);
            let cached = raw_input.min(usage.cached_input_tokens.unwrap_or(0));
            let cache_write = raw_input.saturating_sub(cached).min(usage.cache_creation_tokens);
            let uncached = raw_input.saturating_sub(cached).saturating_sub(cache_write);
            let output = usage.output_tokens.unwrap_or(0);
            turn_cost_usd = Some(
                (uncached as f64 * rates.input
                    + cached as f64 * rates.cache_read
                    + cache_write as f64 * rates.cache_write
                    + output as f64 * rates.output)
                    / 1_000_000.0,
            );
            turn_cost_currency = Some("USD".to_string());
        } else if live_streamed_active {
            turn_cost_usd = Some((active_gen.streamed_tokens as f64 * rates.output) / 1_000_000.0);
            turn_cost_currency = Some("USD".to_string());
        }
    }

    let context_used_tokens = ctx.as_ref().and_then(|c| c.used_tokens);
    let context_max_tokens = ctx.as_ref().and_then(|c| c.max_tokens);
    let context_used_percent = match (context_used_tokens, context_max_tokens) {
        (Some(used), Some(max)) if max > 0 => Some(((used as f64 / max as f64) * 100.0).clamp(0.0, 100.0)),
        _ => None,
    };

    let (mut c_cached, mut c_write, mut c_uncached, mut c_reason, mut c_out, mut c_other) =
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    if let (Some(ctx_ref), Some(used), Some(max), Some(used_pct)) = (
        ctx.as_ref(),
        context_used_tokens,
        context_max_tokens,
        context_used_percent,
    ) && used > 0
        && max > 0
        && used_pct > 0.0
    {
        let raw_input = ctx_ref
            .input_tokens
            .or(if is_target_latest { usage.input_tokens } else { None })
            .unwrap_or(0);
        let raw_cached = raw_input.min(
            ctx_ref
                .cached_input_tokens
                .or(if is_target_latest { usage.cached_input_tokens } else { None })
                .unwrap_or(0),
        );
        let raw_write = raw_input
            .saturating_sub(raw_cached)
            .min(if is_target_latest { usage.cache_creation_tokens } else { 0 });
        let raw_uncached = raw_input.saturating_sub(raw_cached).saturating_sub(raw_write);
        let raw_output = ctx_ref
            .output_tokens
            .or(if is_target_latest { usage.output_tokens } else { None })
            .unwrap_or(0);
        let raw_reasoning = raw_output.min(
            ctx_ref
                .reasoning_output_tokens
                .unwrap_or(if is_target_latest { usage.reasoning_tokens } else { 0 }),
        );
        let raw_vis_output = raw_output.saturating_sub(raw_reasoning);

        let detailed_total = raw_cached + raw_write + raw_uncached + raw_vis_output + raw_reasoning;
        if detailed_total == 0 {
            c_other = used_pct;
        } else {
            let budget = (used as f64).min((used_pct / 100.0) * max as f64);
            let scale = if detailed_total as f64 > budget {
                budget / detailed_total as f64
            } else {
                1.0
            };
            let pct_for = |tokens: u64| ((tokens as f64 * scale) / max as f64) * 100.0;
            c_cached = pct_for(raw_cached);
            c_write = pct_for(raw_write);
            c_uncached = pct_for(raw_uncached);
            c_out = pct_for(raw_vis_output);
            c_reason = pct_for(raw_reasoning);
            let attributed = c_cached + c_write + c_uncached + c_out + c_reason;
            c_other = (used_pct - attributed).max(0.0);
        }
    }

    TurnTelemetry {
        running_count,
        measured_model,
        tps,
        ttft_seconds,
        cache_hit_percent,
        turn_cost_usd,
        turn_cost_currency,
        context_used_tokens,
        context_max_tokens,
        context_used_percent,
        context_cached_pct: c_cached,
        context_cache_write_pct: c_write,
        context_uncached_pct: c_uncached,
        context_reasoning_pct: c_reason,
        context_output_pct: c_out,
        context_other_pct: c_other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use zxcz_wire::ProjectedTurnItem;

    #[test]
    fn derives_exact_web_parity_telemetry_metrics() {
        let proj = ThreadProjection {
            thread: json!({
                "id": "t1",
                "title": "Test",
                "activeProviderThreadId": "pt1",
                "modelSelection": { "model": "claude-opus-4-6" }
            }),
            runs: vec![json!({
                "id": "r1",
                "ordinal": 1,
                "status": "completed",
                "activeAttemptId": "a1",
                "startedAt": "2026-12-18T02:00:00.000Z",
                "completedAt": "2026-12-18T02:00:20.000Z",
                "modelSelection": { "model": "claude-opus-4-6" }
            })],
            attempts: vec![],
            nodes: vec![],
            subagents: vec![],
            provider_sessions: vec![],
            provider_threads: vec![json!({
                "id": "pt1",
                "contextUsage": {
                    "usedTokens": 182000,
                    "maxTokens": 1000000,
                    "inputTokens": 170000,
                    "cachedInputTokens": 163710,
                    "outputTokens": 2490,
                    "updatedAt": "2026-12-18T02:00:20.000Z"
                }
            })],
            provider_turns: vec![json!({
                "id": "turn1",
                "providerThreadId": "pt1",
                "runAttemptId": "a1",
                "status": "completed",
                "startedAt": "2026-12-18T02:00:00.000Z",
                "completedAt": "2026-12-18T02:00:20.000Z",
                "turnTokenUsage": {
                    "inputTokens": 170000,
                    "cachedInputTokens": 163710,
                    "outputTokens": 2490,
                    "models": ["claude-opus-4-6"]
                }
            })],
            runtime_requests: vec![],
            messages: vec![],
            plans: vec![],
            turn_items: vec![json!({
                "id": "i1",
                "type": "assistant_message",
                "runId": "r1",
                "providerTurnId": "turn1",
                "startedAt": "2026-12-18T02:00:10.000Z",
                "completedAt": "2026-12-18T02:00:20.000Z",
                "text": "Hello world"
            })],
            checkpoint_scopes: vec![],
            checkpoints: vec![],
            context_handoffs: vec![],
            context_transfers: vec![],
            visible_turn_items: vec![ProjectedTurnItem {
                position: 0,
                visibility: "visible".into(),
                source_thread_id: "t1".into(),
                source_item_id: "i1".into(),
                item: json!({
                    "id": "i1",
                    "type": "assistant_message",
                    "runId": "r1",
                    "providerTurnId": "turn1",
                    "startedAt": "2026-12-18T02:00:10.000Z",
                    "completedAt": "2026-12-18T02:00:20.000Z",
                    "text": "Hello world"
                }),
            }],
            updated_at: "2026-12-18T02:00:20.000Z".into(),
        };

        let t = derive_turn_telemetry(&proj);
        assert_eq!(t.running_count, 0);
        assert_eq!(t.measured_model.as_deref(), Some("claude-opus-4-6"));
        assert!((t.tps.unwrap() - 249.0).abs() < 0.01);
        assert!((t.ttft_seconds.unwrap() - 10.0).abs() < 0.01);
        assert!((t.cache_hit_percent.unwrap() - 96.3).abs() < 0.05);
        assert!(t.turn_cost_usd.unwrap() > 0.5);
        assert_eq!(t.context_used_tokens, Some(182000));
        assert_eq!(t.context_max_tokens, Some(1000000));
        assert!((t.context_used_percent.unwrap() - 18.2).abs() < 0.01);
        assert!(t.context_cached_pct > 15.0);
    }
}

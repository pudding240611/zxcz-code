use std::borrow::Cow;
use std::collections::HashMap;

use pulldown_cmark::{Alignment, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyledSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strikethrough: bool,
    pub math: bool,
    pub link_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TableAlignment {
    None,
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableCell {
    pub spans: Vec<StyledSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableRow {
    pub cells: Vec<TableCell>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RenderedBlock {
    Heading {
        level: u8,
        spans: Vec<StyledSpan>,
    },
    Paragraph {
        spans: Vec<StyledSpan>,
    },
    CodeBlock {
        language: Option<String>,
        code: String,
    },
    Quote {
        depth: u8,
        spans: Vec<StyledSpan>,
    },
    ListItem {
        ordered_index: Option<u32>,
        depth: u8,
        task_checked: Option<bool>,
        spans: Vec<StyledSpan>,
    },
    Table {
        alignments: Vec<TableAlignment>,
        headers: Vec<TableCell>,
        rows: Vec<TableRow>,
    },
    MathBlock {
        latex: String,
    },
    ThematicBreak,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub new_start: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedDiff {
    pub files: Vec<DiffFile>,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlignedDiffCellKind {
    Context,
    Removed,
    Added,
    Empty,
    WhitespaceMuted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffInlineSpan {
    pub start_utf16: u32,
    pub len_utf16: u32,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlignedDiffCell {
    pub line_number: Option<u32>,
    pub text: String,
    pub kind: AlignedDiffCellKind,
    pub source_index: Option<u32>,
    pub inline_spans: Vec<DiffInlineSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlignedDiffRow {
    pub left: AlignedDiffCell,
    pub right: AlignedDiffCell,
}

#[derive(Debug, Clone, Copy)]
struct TopBlockBoundary {
    start: usize,
    end: usize,
    is_list: bool,
    blocks_len: usize,
}

fn markdown_options() -> Options {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_MATH);
    opts
}

/// Normalizes common LaTeX macros for SwiftMath compatibility.
pub fn normalize_latex_for_swiftmath(raw: &str) -> String {
    raw.trim()
        .replace("\\dfrac", "\\frac")
        .replace("\\tfrac", "\\frac")
        .replace("\\implies", "\\Rightarrow")
        .replace("\\iff", "\\Leftrightarrow")
        .replace("\\land", "\\wedge")
        .replace("\\lor", "\\vee")
}

/// Converts LaTeX `\[...\]` and `\(...\)` delimiters outside fenced/inline code into
/// `$$...$$` and `$...$` so `pulldown_cmark`'s `ENABLE_MATH` parses them uniformly.
fn preprocess_latex_delimiters(input: &str) -> Cow<'_, str> {
    if !input.contains("\\[") && !input.contains("\\(") {
        return Cow::Borrowed(input);
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 8);
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut fence: Option<(u8, usize)> = None;
    let mut inline_ticks: usize = 0;

    while i < len {
        if at_line_start && inline_ticks == 0 {
            let mut j = i;
            let mut indent = 0usize;
            while j < len && bytes[j] == b' ' && indent < 3 {
                j += 1;
                indent += 1;
            }
            if j < len && (bytes[j] == b'`' || bytes[j] == b'~') {
                let ch = bytes[j];
                let mut count = 0usize;
                while j + count < len && bytes[j + count] == ch {
                    count += 1;
                }
                if count >= 3 {
                    if let Some((fch, fcount)) = fence {
                        if fch == ch && count >= fcount {
                            let mut k = j + count;
                            while k < len && (bytes[k] == b' ' || bytes[k] == b'\t') {
                                k += 1;
                            }
                            if k == len || bytes[k] == b'\n' || bytes[k] == b'\r' {
                                fence = None;
                            }
                        }
                    } else if ch == b'~' || !input[j + count..].lines().next().unwrap_or("").contains('`') {
                        fence = Some((ch, count));
                    }
                    let line_end = input[i..].find('\n').map(|o| i + o + 1).unwrap_or(len);
                    out.push_str(&input[i..line_end]);
                    i = line_end;
                    at_line_start = true;
                    continue;
                }
            }
        }

        if fence.is_some() {
            let line_end = input[i..].find('\n').map(|o| i + o + 1).unwrap_or(len);
            out.push_str(&input[i..line_end]);
            i = line_end;
            at_line_start = true;
            continue;
        }

        if bytes[i] == b'`' {
            let mut count = 0usize;
            while i + count < len && bytes[i + count] == b'`' {
                count += 1;
            }
            if inline_ticks == 0 {
                inline_ticks = count;
            } else if inline_ticks == count {
                inline_ticks = 0;
            }
            out.push_str(&input[i..i + count]);
            i += count;
            at_line_start = false;
            continue;
        }

        if inline_ticks == 0 && bytes[i] == b'\\' && i + 1 < len {
            if bytes[i + 1] == b'[' {
                if let Some(rel_close) = input[i + 2..].find("\\]") {
                    let body = &input[i + 2..i + 2 + rel_close];
                    out.push_str("$$");
                    out.push_str(body);
                    out.push_str("$$");
                    i = i + 2 + rel_close + 2;
                    at_line_start = false;
                    continue;
                }
            } else if bytes[i + 1] == b'(' {
                if let Some(rel_close) = input[i + 2..].find("\\)") {
                    let body = &input[i + 2..i + 2 + rel_close];
                    if !body.contains('\n') {
                        out.push('$');
                        out.push_str(body);
                        out.push('$');
                        i = i + 2 + rel_close + 2;
                        at_line_start = false;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
        at_line_start = ch == '\n';
    }

    Cow::Owned(out)
}

/// Stabilizes incomplete trailing Markdown tokens while a turn is actively streaming
/// (inspired by `vercel/streamdown`'s `remend` & `SwiftStreamingMarkdown`), preventing
/// Setext heading flashes, partial pipe-table delimiter noise, and flickering inline markers.
pub fn repair_streaming_markdown(input: &str) -> Cow<'_, str> {
    if input.is_empty() {
        return Cow::Borrowed(input);
    }

    // Single-pass check for whether the tail is inside an unclosed fenced code block.
    let mut fence: Option<(u8, usize)> = None;
    for line in input.lines() {
        let trimmed = line.trim_start_matches(' ');
        if line.len() - trimmed.len() <= 3 {
            let b = trimmed.as_bytes();
            if !b.is_empty() && (b[0] == b'`' || b[0] == b'~') {
                let ch = b[0];
                let count = b.iter().take_while(|&&c| c == ch).count();
                if count >= 3 {
                    if let Some((fch, fcount)) = fence {
                        if fch == ch && count >= fcount && trimmed[count..].trim().is_empty() {
                            fence = None;
                        }
                    } else if ch == b'~' || !trimmed[count..].contains('`') {
                        fence = Some((ch, count));
                    }
                }
            }
        }
    }
    if fence.is_some() {
        return Cow::Borrowed(input);
    }

    let mut owned: Option<String> = None;

    // 1. Suppress partial trailing GFM table delimiter line (e.g. "| A | B |\n| :--")
    // so raw pipe characters don't flash before the separator row finishes.
    {
        let s = owned.as_deref().unwrap_or(input);
        if !s.ends_with('\n')
            && let Some(last_nl) = s.rfind('\n')
        {
            let prev_part = &s[..last_nl];
            let last_line = s[last_nl + 1..].trim();
            let prev_line = prev_part.rsplit('\n').next().unwrap_or("").trim();
            if prev_line.starts_with('|')
                && prev_line.ends_with('|')
                && !last_line.is_empty()
                && last_line.starts_with('|')
                && !last_line.ends_with('|')
                && last_line
                    .bytes()
                    .all(|c| matches!(c, b'|' | b'-' | b':' | b' ' | b'\t'))
            {
                owned = Some(prev_part.to_string());
            }
        }
    }

    // 2. Setext anti-flash: prevent a line of only `-` or `=` directly under text from
    // flashing into a huge H1/H2 before the user's horizontal rule completes.
    {
        let s = owned.as_deref().unwrap_or(input);
        if !s.ends_with('\n')
            && let Some(last_nl) = s.rfind('\n')
        {
            let prev_line = s[..last_nl].rsplit('\n').next().unwrap_or("").trim();
            let last_line = s[last_nl + 1..].trim();
            if !prev_line.is_empty()
                && !last_line.is_empty()
                && (last_line.bytes().all(|b| b == b'-') || last_line.bytes().all(|b| b == b'='))
            {
                let mut buf = s.to_string();
                buf.push('\u{200B}');
                owned = Some(buf);
            }
        }
    }

    // 3. Stabilize incomplete trailing links `[label](partial-url` and unclosed inline markers
    // on the active final line.
    {
        let s = owned.as_deref().unwrap_or(input);
        let line_start = s.rfind('\n').map(|idx| idx + 1).unwrap_or(0);
        let tail_line = &s[line_start..];
        let mut repaired_line = tail_line.to_string();
        let mut changed = false;

        // Strip trailing incomplete link destination `[label](https://...` -> `label`
        let open_backticks = count_unescaped_backticks(&repaired_line);
        if open_backticks % 2 == 0
            && let Some(mid) = repaired_line.rfind("](")
            && !repaired_line[mid + 2..].contains(')')
            && let Some(open_br) = repaired_line[..mid].rfind('[')
        {
            let is_image = open_br > 0 && repaired_line.as_bytes()[open_br - 1] == b'!';
            let label = repaired_line[open_br + 1..mid].to_string();
            let replace_from = if is_image { open_br - 1 } else { open_br };
            repaired_line.replace_range(replace_from.., &label);
            changed = true;
        }

        // Speculatively close unclosed inline backtick, bold `**`, or strikethrough `~~`
        // unless preceded by a trailing escape `\`.
        let trailing_escape = ends_with_odd_backslashes(&repaired_line);
        if !trailing_escape {
            if count_unescaped_backticks(&repaired_line) % 2 == 1 {
                repaired_line.push('`');
                changed = true;
            } else {
                if count_marker_outside_code(&repaired_line, b'*', 2) % 2 == 1
                    && !repaired_line.ends_with("**")
                {
                    repaired_line.push_str("**");
                    changed = true;
                }
                if count_marker_outside_code(&repaired_line, b'~', 2) % 2 == 1
                    && !repaired_line.ends_with("~~")
                {
                    repaired_line.push_str("~~");
                    changed = true;
                }
            }
        }

        if changed {
            let mut buf = String::with_capacity(line_start + repaired_line.len());
            buf.push_str(&s[..line_start]);
            buf.push_str(&repaired_line);
            owned = Some(buf);
        }
    }

    match owned {
        Some(buf) => Cow::Owned(buf),
        None => Cow::Borrowed(input),
    }
}

fn ends_with_odd_backslashes(s: &str) -> bool {
    let count = s.bytes().rev().take_while(|&b| b == b'\\').count();
    count % 2 == 1
}

fn count_unescaped_backticks(s: &str) -> usize {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut count = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            let run = bytes[i..].iter().take_while(|&&b| b == b'`').count();
            if run == 1 {
                count += 1;
            }
            i += run;
            continue;
        }
        i += 1;
    }
    count
}

fn count_marker_outside_code(s: &str, ch: u8, width: usize) -> usize {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut in_code = false;
    let mut count = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && !in_code {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if !in_code && i + width <= bytes.len() && bytes[i..i + width].iter().all(|&b| b == ch) {
            count += 1;
            i += width;
            continue;
        }
        i += 1;
    }
    count
}

/// Parses CommonMark + GFM Markdown into UniFFI-friendly structured blocks.
pub fn parse_markdown(input: &str) -> Vec<RenderedBlock> {
    parse_markdown_internal(input, false).0
}

/// Parses streaming Markdown with incomplete-syntax stabilization on the active tail.
pub fn parse_markdown_streaming(input: &str) -> Vec<RenderedBlock> {
    parse_markdown_internal(input, true).0
}

struct TableBuilder {
    alignments: Vec<TableAlignment>,
    headers: Vec<TableCell>,
    rows: Vec<TableRow>,
    in_head: bool,
    current_row: Vec<TableCell>,
    in_cell: bool,
}

fn parse_markdown_internal(
    raw_input: &str,
    is_streaming: bool,
) -> (Vec<RenderedBlock>, Option<(usize, usize)>) {
    if raw_input.trim().is_empty() {
        return (Vec::new(), None);
    }
    let repaired: Cow<'_, str> = if is_streaming {
        repair_streaming_markdown(raw_input)
    } else {
        Cow::Borrowed(raw_input)
    };
    let normalized = preprocess_latex_delimiters(repaired.as_ref());
    let input = normalized.as_ref();
    let allow_checkpoint = matches!(repaired, Cow::Borrowed(_)) && matches!(normalized, Cow::Borrowed(_));

    let parser = Parser::new_ext(input, markdown_options()).into_offset_iter();
    let mut blocks: Vec<RenderedBlock> = Vec::new();
    let mut boundaries: Vec<TopBlockBoundary> = Vec::new();
    let mut top_depth: usize = 0;
    let mut current_top_start: usize = 0;
    let mut current_top_is_list = false;

    let mut spans: Vec<StyledSpan> = Vec::new();
    let mut bold_depth: usize = 0;
    let mut italic_depth: usize = 0;
    let mut strike_depth: usize = 0;
    let mut link_stack: Vec<String> = Vec::new();
    let mut in_quote: usize = 0;
    let mut heading_level: Option<u8> = None;
    let mut list_stack: Vec<Option<u64>> = Vec::new();
    let mut active_list_index: Option<u32> = None;
    let mut active_task_checked: Option<bool> = None;
    let mut in_list_item = false;
    let mut code_block: Option<(Option<String>, String)> = None;
    let mut table_builder: Option<TableBuilder> = None;

    let flush_spans = |blocks: &mut Vec<RenderedBlock>,
                       spans: &mut Vec<StyledSpan>,
                       heading_level: Option<u8>,
                       in_quote: usize,
                       in_list_item: bool,
                       list_depth: u8,
                       active_list_index: Option<u32>,
                       active_task_checked: &mut Option<bool>| {
        if spans.is_empty() {
            return;
        }
        let taken = std::mem::take(spans);
        if let Some(level) = heading_level {
            blocks.push(RenderedBlock::Heading {
                level,
                spans: taken,
            });
        } else if in_list_item {
            blocks.push(RenderedBlock::ListItem {
                ordered_index: active_list_index,
                depth: list_depth,
                task_checked: active_task_checked.take(),
                spans: taken,
            });
        } else if in_quote > 0 {
            blocks.push(RenderedBlock::Quote {
                depth: in_quote.min(u8::MAX as usize) as u8,
                spans: taken,
            });
        } else {
            blocks.push(RenderedBlock::Paragraph { spans: taken });
        }
    };

    for (event, range) in parser {
        let list_depth = list_stack.len().saturating_sub(1).min(u8::MAX as usize) as u8;
        match event {
            Event::Start(tag) => {
                if top_depth == 0 {
                    current_top_start = range.start;
                    current_top_is_list = matches!(tag, Tag::List(_));
                }
                top_depth += 1;
                match tag {
                    Tag::Heading { level, .. } => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        heading_level = Some(level as u8);
                    }
                    Tag::Paragraph => {}
                    Tag::BlockQuote(_) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        in_quote += 1;
                    }
                    Tag::CodeBlock(kind) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        let lang = match kind {
                            CodeBlockKind::Fenced(info) => {
                                let first = info.split_whitespace().next().unwrap_or("").trim();
                                if first.is_empty() {
                                    None
                                } else {
                                    Some(first.to_string())
                                }
                            }
                            CodeBlockKind::Indented => None,
                        };
                        code_block = Some((lang, String::new()));
                    }
                    Tag::List(start) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        list_stack.push(start);
                    }
                    Tag::Item => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        in_list_item = true;
                        active_task_checked = None;
                        active_list_index = list_stack.last_mut().and_then(|opt| {
                            opt.as_mut().map(|n| {
                                let cur = *n;
                                *n += 1;
                                cur as u32
                            })
                        });
                    }
                    Tag::Table(alignments) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        table_builder = Some(TableBuilder {
                            alignments: alignments
                                .into_iter()
                                .map(|a| match a {
                                    Alignment::None => TableAlignment::None,
                                    Alignment::Left => TableAlignment::Left,
                                    Alignment::Center => TableAlignment::Center,
                                    Alignment::Right => TableAlignment::Right,
                                })
                                .collect(),
                            headers: Vec::new(),
                            rows: Vec::new(),
                            in_head: false,
                            current_row: Vec::new(),
                            in_cell: false,
                        });
                    }
                    Tag::TableHead => {
                        if let Some(tb) = table_builder.as_mut() {
                            tb.in_head = true;
                            tb.current_row.clear();
                        }
                    }
                    Tag::TableRow => {
                        if let Some(tb) = table_builder.as_mut() {
                            tb.in_head = false;
                            tb.current_row.clear();
                        }
                    }
                    Tag::TableCell => {
                        if let Some(tb) = table_builder.as_mut() {
                            tb.in_cell = true;
                            spans.clear();
                        }
                    }
                    Tag::Strong => bold_depth += 1,
                    Tag::Emphasis => italic_depth += 1,
                    Tag::Strikethrough => strike_depth += 1,
                    Tag::Link { dest_url, .. } => link_stack.push(dest_url.to_string()),
                    _ => {}
                }
            }
            Event::End(tag_end) => {
                top_depth = top_depth.saturating_sub(1);
                match tag_end {
                    TagEnd::Heading(_) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        heading_level = None;
                    }
                    TagEnd::Paragraph => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                    }
                    TagEnd::BlockQuote(_) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        in_quote = in_quote.saturating_sub(1);
                    }
                    TagEnd::CodeBlock => {
                        if let Some((language, mut code)) = code_block.take() {
                            if code.ends_with('\n') {
                                code.pop();
                            }
                            blocks.push(RenderedBlock::CodeBlock { language, code });
                        }
                    }
                    TagEnd::List(_) => {
                        list_stack.pop();
                    }
                    TagEnd::Item => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        in_list_item = false;
                        active_list_index = None;
                        active_task_checked = None;
                    }
                    TagEnd::TableCell => {
                        if let Some(tb) = table_builder.as_mut() {
                            tb.current_row.push(TableCell {
                                spans: std::mem::take(&mut spans),
                            });
                            tb.in_cell = false;
                        }
                    }
                    TagEnd::TableHead => {
                        if let Some(tb) = table_builder.as_mut() {
                            tb.headers = std::mem::take(&mut tb.current_row);
                            tb.in_head = false;
                        }
                    }
                    TagEnd::TableRow => {
                        if let Some(tb) = table_builder.as_mut() {
                            let cells = std::mem::take(&mut tb.current_row);
                            if !cells.is_empty() {
                                tb.rows.push(TableRow { cells });
                            }
                        }
                    }
                    TagEnd::Table => {
                        if let Some(tb) = table_builder.take()
                            && (!tb.headers.is_empty() || !tb.rows.is_empty())
                        {
                            blocks.push(RenderedBlock::Table {
                                alignments: tb.alignments,
                                headers: tb.headers,
                                rows: tb.rows,
                            });
                        }
                    }
                    TagEnd::Strong => bold_depth = bold_depth.saturating_sub(1),
                    TagEnd::Emphasis => italic_depth = italic_depth.saturating_sub(1),
                    TagEnd::Strikethrough => strike_depth = strike_depth.saturating_sub(1),
                    TagEnd::Link => {
                        link_stack.pop();
                    }
                    _ => {}
                }
                if top_depth == 0 {
                    boundaries.push(TopBlockBoundary {
                        start: current_top_start,
                        end: range.end,
                        is_list: current_top_is_list,
                        blocks_len: blocks.len(),
                    });
                }
            }
            Event::Text(text) => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push_str(&text);
                } else {
                    push_span(
                        &mut spans,
                        &text,
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        false,
                        link_stack.last().map(String::as_str),
                    );
                }
            }
            Event::Code(code) => {
                push_span(
                    &mut spans,
                    &code,
                    bold_depth > 0,
                    italic_depth > 0,
                    true,
                    strike_depth > 0,
                    false,
                    link_stack.last().map(String::as_str),
                );
            }
            Event::InlineMath(latex) => {
                let normalized_math = normalize_latex_for_swiftmath(&latex);
                if !normalized_math.is_empty() {
                    push_span(
                        &mut spans,
                        &normalized_math,
                        false,
                        false,
                        false,
                        false,
                        true,
                        None,
                    );
                }
            }
            Event::DisplayMath(latex) => {
                let normalized_math = normalize_latex_for_swiftmath(&latex);
                if !normalized_math.is_empty() {
                    if table_builder.as_ref().is_some_and(|tb| tb.in_cell) {
                        push_span(
                            &mut spans,
                            &normalized_math,
                            false,
                            false,
                            false,
                            false,
                            true,
                            None,
                        );
                    } else {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            list_depth,
                            active_list_index,
                            &mut active_task_checked,
                        );
                        blocks.push(RenderedBlock::MathBlock {
                            latex: normalized_math,
                        });
                    }
                }
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                let lower = html.trim().to_ascii_lowercase();
                if lower == "<br>" || lower == "<br/>" || lower == "<br />" {
                    push_span(
                        &mut spans,
                        "\n",
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        false,
                        link_stack.last().map(String::as_str),
                    );
                }
            }
            Event::SoftBreak => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push('\n');
                } else {
                    push_span(
                        &mut spans,
                        " ",
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        false,
                        link_stack.last().map(String::as_str),
                    );
                }
            }
            Event::HardBreak => {
                if let Some((_, ref mut buf)) = code_block {
                    buf.push('\n');
                } else {
                    push_span(
                        &mut spans,
                        "\n",
                        bold_depth > 0,
                        italic_depth > 0,
                        false,
                        strike_depth > 0,
                        false,
                        link_stack.last().map(String::as_str),
                    );
                }
            }
            Event::TaskListMarker(checked) => {
                active_task_checked = Some(checked);
            }
            Event::Rule => {
                flush_spans(
                    &mut blocks,
                    &mut spans,
                    heading_level,
                    in_quote,
                    in_list_item,
                    list_depth,
                    active_list_index,
                    &mut active_task_checked,
                );
                blocks.push(RenderedBlock::ThematicBreak);
                if top_depth == 0 {
                    boundaries.push(TopBlockBoundary {
                        start: range.start,
                        end: range.end,
                        is_list: false,
                        blocks_len: blocks.len(),
                    });
                }
            }
            _ => {}
        }
    }

    let final_list_depth = list_stack.len().saturating_sub(1).min(u8::MAX as usize) as u8;
    flush_spans(
        &mut blocks,
        &mut spans,
        heading_level,
        in_quote,
        in_list_item,
        final_list_depth,
        active_list_index,
        &mut active_task_checked,
    );
    let checkpoint = if allow_checkpoint {
        select_safe_checkpoint(input, &boundaries)
    } else {
        None
    };
    (blocks, checkpoint)
}

fn select_safe_checkpoint(input: &str, boundaries: &[TopBlockBoundary]) -> Option<(usize, usize)> {
    if boundaries.len() < 2 {
        return None;
    }
    let bytes = input.as_bytes();
    for i in (0..=(boundaries.len() - 2)).rev() {
        if boundaries[i].is_list {
            continue;
        }
        let next_start = line_start_before(bytes, boundaries[i + 1].start);
        if next_start > boundaries[i].start
            && next_start >= boundaries[i].end
            && input.is_char_boundary(next_start)
            && ends_with_blank_line(&bytes[..next_start])
        {
            return Some((next_start, boundaries[i].blocks_len));
        }
    }
    None
}

fn line_start_before(bytes: &[u8], mut offset: usize) -> usize {
    while offset > 0 && matches!(bytes[offset - 1], b' ' | b'\t') {
        offset -= 1;
    }
    offset
}

fn ends_with_blank_line(prefix: &[u8]) -> bool {
    let mut i = prefix.len();
    if i == 0 || prefix[i - 1] != b'\n' {
        return false;
    }
    i -= 1;
    if i > 0 && prefix[i - 1] == b'\r' {
        i -= 1;
    }
    while i > 0 && matches!(prefix[i - 1], b' ' | b'\t') {
        i -= 1;
    }
    i > 0 && prefix[i - 1] == b'\n'
}

fn push_span(
    spans: &mut Vec<StyledSpan>,
    text: &str,
    bold: bool,
    italic: bool,
    code: bool,
    strikethrough: bool,
    math: bool,
    link_url: Option<&str>,
) {
    if text.is_empty() {
        return;
    }
    if !math
        && !code
        && let Some(last) = spans.last_mut()
        && !last.math
        && !last.code
        && last.bold == bold
        && last.italic == italic
        && last.strikethrough == strikethrough
        && last.link_url.as_deref() == link_url
    {
        last.text.push_str(text);
        return;
    }
    spans.push(StyledSpan {
        text: text.to_string(),
        bold,
        italic,
        code,
        strikethrough,
        math,
        link_url: link_url.map(str::to_owned),
    });
}

/// Parses a standard git unified diff into structured files, hunks, and numbered lines.
pub fn parse_unified_diff(raw: &str) -> ParsedDiff {
    enum State {
        Headers,
        GitHeader,
        Hunk(HunkRange, HunkRange),
        Recovering,
    }
    let mut files: Vec<Option<DiffFile>> = Vec::new();
    let mut state = State::Headers;
    let mut truncated = false;
    let mut lines = raw.lines().peekable();

    while let Some(line) = lines.next() {
        if line == "[truncated]" {
            truncated = true;
            state = State::Recovering;
            continue;
        }
        if line.starts_with("\\ ") {
            continue; // A no-newline annotation belongs to neither side.
        }
        if let State::Hunk(old, new) = &mut state {
            // Even "--- " and "+++ " are payload when they fit the declared ranges.
            if let Some(row) = hunk_line(line, old, new) {
                if let Some(Some(file)) = files.last_mut()
                    && let Some(hunk) = file.hunks.last_mut()
                {
                    match row.kind {
                        DiffLineKind::Added => file.additions += 1,
                        DiffLineKind::Removed => file.deletions += 1,
                        DiffLineKind::Context => {}
                    }
                    hunk.lines.push(row);
                }
                continue;
            }
            state = if old.left == 0 && new.left == 0 {
                State::Headers
            } else {
                State::Recovering
            };
        }
        if let Some(rest) = line.strip_prefix("diff --git ") {
            files.push(parse_diff_git_header(rest));
            state = State::GitHeader;
        } else if matches!(state, State::GitHeader)
            && let Some((old, to)) = line
                .strip_prefix("rename from ")
                .map(|s| (s, "rename to "))
                .or_else(|| line.strip_prefix("copy from ").map(|s| (s, "copy to ")))
            && let Some(new) = lines.peek().and_then(|s| s.strip_prefix(to))
            && let Some(slot) = files.last_mut()
        {
            *slot = git_path(old)
                .zip(git_path(new))
                .map(|(a, b)| diff_file(&a, &b));
            lines.next();
        } else if let Some(old) = line.strip_prefix("--- ")
            && let Some(new) = lines.peek().copied().and_then(|l| l.strip_prefix("+++ "))
        {
            // After malformed input a bare pair could still be user text.
            if matches!(state, State::Recovering)
                && !lines
                    .clone()
                    .nth(1)
                    .is_some_and(|s| hunk_ranges(s).is_some() || is_binary_header(s))
            {
                continue;
            }
            lines.next();
            // An unquoted tab separates the timestamp; any spaces before it belong to the path.
            let header_path = |s: &str| git_path(s.split_once('\t').map_or(s, |(path, _)| path));
            let file = header_path(old)
                .zip(header_path(new))
                .and_then(|(a, b)| side_file(&a, &b));
            if let Some(slot) = files
                .last_mut()
                .filter(|_| matches!(state, State::GitHeader))
            {
                *slot = file;
            } else {
                files.push(file);
            }
            state = State::Headers;
        } else if line.starts_with("@@ ") {
            state = State::Recovering;
            if let Some(slot) = files.last_mut()
                && let Some((old, new)) = hunk_ranges(line)
            {
                if let Some(file) = slot {
                    let estimated_lines = old.left.max(new.left).min(1_024) as usize;
                    file.hunks.push(DiffHunk {
                        header: line.to_owned(),
                        old_start: old.next,
                        new_start: new.next,
                        lines: Vec::with_capacity(estimated_lines),
                    });
                }
                state = State::Hunk(old, new);
            }
        } else if is_binary_header(line)
            && let Some(Some(file)) = files.last_mut()
        {
            file.is_binary = true;
            state = State::Headers;
        }
    }

    // The wire path is UTF-8. Keep unsupported sections out of the UI rather than aliasing a real file.
    truncated |= files.iter().any(Option::is_none);
    let files: Vec<_> = files.into_iter().flatten().collect();
    let total_additions = files.iter().map(|f| f.additions).sum();
    let total_deletions = files.iter().map(|f| f.deletions).sum();

    ParsedDiff {
        files,
        total_additions,
        total_deletions,
        truncated,
    }
}

fn git_path(token: &str) -> Option<String> {
    if token.starts_with('"') {
        let (path, rest) = quoted_path(token)?;
        return rest.is_empty().then_some(path);
    }
    (!token.is_empty() && !token.as_bytes().contains(&0)).then(|| token.to_owned())
}

fn quoted_path(token: &str) -> Option<(String, &str)> {
    let mut input = token.strip_prefix('"')?.bytes();
    let mut output = Vec::new();
    let octal = |b| match b {
        b'0'..=b'7' => Some(b - b'0'),
        _ => None,
    };
    while let Some(b) = input.next() {
        let b = match b {
            b'"' => {
                let path = String::from_utf8(output).ok()?;
                return (!path.is_empty()).then(|| (path, &token[token.len() - input.len()..]));
            }
            b'\\' => match input.next()? {
                b'a' => 7,
                b'b' => 8,
                b't' => b'\t',
                b'n' => b'\n',
                b'v' => 11,
                b'f' => 12,
                b'r' => b'\r',
                b @ (b'"' | b'\\') => b,
                b @ b'0'..=b'3' => {
                    (b - b'0') << 6 | octal(input.next()?)? << 3 | octal(input.next()?)?
                }
                _ => return None,
            },
            literal => literal,
        };
        if b == 0 {
            return None;
        }
        output.push(b);
    }
    None
}

fn parse_diff_git_header(rest: &str) -> Option<DiffFile> {
    let (old, new) = if rest.starts_with('"') {
        let (old, tail) = quoted_path(rest)?;
        (old, git_path(tail.strip_prefix(' ')?)?)
    } else {
        // An ordinary name may contain " b/" itself. For unchanged paths the two sides have equal length.
        let equal = rest.split_at_checked(rest.len() / 2).and_then(|(a, b)| {
            let b = b.strip_prefix(' ')?;
            (a.strip_prefix("a/").unwrap_or(a) == b.strip_prefix("b/").unwrap_or(b))
                .then_some((a, b))
        });
        let (old, new) = equal.or_else(|| {
            let mut raw = rest.match_indices(" b/");
            let i = if let Some(i) = rest.find(" \"") {
                i
            } else if let Some((i, _)) = raw.next() {
                if raw.next().is_some() {
                    return None;
                }
                i
            } else {
                let (a, b) = rest.split_once(' ')?;
                return (!b.contains(' ')).then_some((a, b));
            };
            Some((&rest[..i], &rest[i + 1..]))
        })?;
        (git_path(old)?, git_path(new)?)
    };
    side_file(&old, &new)
}

fn side_file(old: &str, new: &str) -> Option<DiffFile> {
    let old = old.strip_prefix("a/").unwrap_or(old);
    let new = new.strip_prefix("b/").unwrap_or(new);
    (!old.is_empty() && !new.is_empty()).then(|| diff_file(old, new))
}

fn diff_file(old: &str, new: &str) -> DiffFile {
    DiffFile {
        path: if new == "/dev/null" { old } else { new }.to_owned(),
        old_path: (old != new && old != "/dev/null" && new != "/dev/null").then(|| old.to_owned()),
        additions: 0,
        deletions: 0,
        is_binary: false,
        hunks: Vec::new(),
    }
}

fn is_binary_header(line: &str) -> bool {
    line.starts_with("Binary files ") || line == "GIT binary patch"
}

struct HunkRange {
    next: u32,
    left: u32,
}

impl HunkRange {
    fn parse(range: &str) -> Option<Self> {
        if !range.bytes().all(|c| c.is_ascii_digit() || c == b',') {
            return None;
        }
        let (start, count) = range.split_once(',').unwrap_or((range, "1"));
        let next = start.parse::<u32>().ok()?;
        let left = count.parse::<u32>().ok()?;
        if left > 0 && (next == 0 || next.checked_add(left - 1).is_none()) {
            return None;
        }
        Some(Self { next, left })
    }

    fn take(&mut self) -> u32 {
        let n = self.next;
        self.left -= 1;
        if self.left > 0 {
            self.next += 1;
        }
        n
    }
}

fn hunk_ranges(line: &str) -> Option<(HunkRange, HunkRange)> {
    let mut fields = line.strip_prefix("@@ ")?.split_ascii_whitespace();
    let old = HunkRange::parse(fields.next()?.strip_prefix('-')?)?;
    let new = HunkRange::parse(fields.next()?.strip_prefix('+')?)?;
    (fields.next() == Some("@@")).then_some((old, new))
}

fn hunk_line(line: &str, old: &mut HunkRange, new: &mut HunkRange) -> Option<DiffLine> {
    let (kind, old_line, new_line) = match line.as_bytes().first()? {
        b'+' if new.left > 0 => (DiffLineKind::Added, None, Some(new.take())),
        b'-' if old.left > 0 => (DiffLineKind::Removed, Some(old.take()), None),
        b' ' if old.left > 0 && new.left > 0 => {
            (DiffLineKind::Context, Some(old.take()), Some(new.take()))
        }
        _ => return None,
    };
    Some(DiffLine {
        kind,
        old_line,
        new_line,
        text: line[1..].to_owned(),
    })
}

const MAX_DIFF_PAIR_CELLS: usize = 4_096;
const MAX_DIFF_TOKEN_CELLS: usize = 16_384;
const MAX_INLINE_DIFF_BYTES: usize = 2_048;

#[derive(Debug, Clone, Copy)]
struct DiffToken<'a> {
    text: &'a str,
    start_utf16: u32,
    len_utf16: u32,
}

fn tokenize_for_inline_diff(line: &str) -> Vec<DiffToken<'_>> {
    let mut tokens = Vec::new();
    let mut iter = line.char_indices().peekable();
    let mut utf16_pos: u32 = 0;

    fn char_class(ch: char) -> u8 {
        if ch.is_whitespace() {
            0
        } else if ch.is_alphanumeric() || ch == '_' {
            1
        } else {
            2
        }
    }

    while let Some(&(start_byte, first_ch)) = iter.peek() {
        let cls = char_class(first_ch);
        let start_u16 = utf16_pos;
        let mut end_byte = start_byte;
        let mut len_u16: u32 = 0;
        if cls == 2 {
            // Single punctuation/symbol token so `foo(a)` highlights `(` / `a` / `)` cleanly.
            iter.next();
            end_byte = start_byte + first_ch.len_utf8();
            len_u16 = first_ch.len_utf16() as u32;
        } else {
            while let Some(&(b_idx, ch)) = iter.peek() {
                if char_class(ch) != cls {
                    break;
                }
                iter.next();
                end_byte = b_idx + ch.len_utf8();
                len_u16 += ch.len_utf16() as u32;
            }
        }
        utf16_pos += len_u16;
        tokens.push(DiffToken {
            text: &line[start_byte..end_byte],
            start_utf16: start_u16,
            len_utf16: len_u16,
        });
    }
    tokens
}

fn normalized_whitespace_eq(a: &str, b: &str) -> bool {
    let mut ia = a.split_whitespace();
    let mut ib = b.split_whitespace();
    loop {
        match (ia.next(), ib.next()) {
            (Some(wa), Some(wb)) if wa == wb => continue,
            (None, None) => return true,
            _ => return false,
        }
    }
}

/// Fast similarity ratio in [0, 1000] based on shared non-whitespace token lengths.
fn line_similarity_milli(a: &[DiffToken<'_>], b: &[DiffToken<'_>]) -> u32 {
    if a.is_empty() && b.is_empty() {
        return 1_000;
    }
    let mut freq: HashMap<&str, i32> = HashMap::new();
    let mut total_a: u32 = 0;
    for t in a {
        if t.text.chars().all(char::is_whitespace) {
            continue;
        }
        *freq.entry(t.text).or_insert(0) += 1;
        total_a += t.len_utf16;
    }
    let mut total_b: u32 = 0;
    let mut matched: u32 = 0;
    for t in b {
        if t.text.chars().all(char::is_whitespace) {
            continue;
        }
        total_b += t.len_utf16;
        if let Some(count) = freq.get_mut(t.text)
            && *count > 0
        {
            *count -= 1;
            matched += t.len_utf16;
        }
    }
    let denom = total_a + total_b;
    if denom == 0 {
        return 0;
    }
    ((matched as u64 * 2_000) / denom as u64) as u32
}

fn merge_inline_spans(raw: Vec<DiffInlineSpan>) -> Vec<DiffInlineSpan> {
    let mut out: Vec<DiffInlineSpan> = Vec::with_capacity(raw.len());
    for span in raw {
        if span.len_utf16 == 0 {
            continue;
        }
        if let Some(last) = out.last_mut()
            && last.changed == span.changed
            && last.start_utf16 + last.len_utf16 == span.start_utf16
        {
            last.len_utf16 += span.len_utf16;
            continue;
        }
        out.push(span);
    }
    out
}

/// Computes word-level inline diff spans in UTF-16 offsets for a homologous (removed, added) pair
/// with `MAX_DIFF_TOKEN_CELLS` protection so minified lines never stall.
fn compute_inline_word_diff(
    old_text: &str,
    new_text: &str,
) -> (Vec<DiffInlineSpan>, Vec<DiffInlineSpan>) {
    if old_text == new_text
        || old_text.is_empty()
        || new_text.is_empty()
        || old_text.len() > MAX_INLINE_DIFF_BYTES
        || new_text.len() > MAX_INLINE_DIFF_BYTES
    {
        return (Vec::new(), Vec::new());
    }
    let old_toks = tokenize_for_inline_diff(old_text);
    let new_toks = tokenize_for_inline_diff(new_text);
    let m = old_toks.len();
    let n = new_toks.len();
    if m == 0 || n == 0 || m.saturating_mul(n) > MAX_DIFF_TOKEN_CELLS {
        return (Vec::new(), Vec::new());
    }
    if line_similarity_milli(&old_toks, &new_toks) < 280 {
        return (Vec::new(), Vec::new());
    }

    // Standard LCS DP over token slices (bounded by MAX_DIFF_TOKEN_CELLS <= 16,384 cells).
    let cols = n + 1;
    let mut dp = vec![0u32; (m + 1) * cols];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i * cols + j] = if old_toks[i].text == new_toks[j].text {
                dp[(i + 1) * cols + (j + 1)] + old_toks[i].len_utf16.max(1)
            } else {
                dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
            };
        }
    }

    let mut old_spans = Vec::with_capacity(m);
    let mut new_spans = Vec::with_capacity(n);
    let (mut i, mut j) = (0usize, 0usize);
    while i < m && j < n {
        if old_toks[i].text == new_toks[j].text {
            old_spans.push(DiffInlineSpan {
                start_utf16: old_toks[i].start_utf16,
                len_utf16: old_toks[i].len_utf16,
                changed: false,
            });
            new_spans.push(DiffInlineSpan {
                start_utf16: new_toks[j].start_utf16,
                len_utf16: new_toks[j].len_utf16,
                changed: false,
            });
            i += 1;
            j += 1;
        } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
            old_spans.push(DiffInlineSpan {
                start_utf16: old_toks[i].start_utf16,
                len_utf16: old_toks[i].len_utf16,
                changed: true,
            });
            i += 1;
        } else {
            new_spans.push(DiffInlineSpan {
                start_utf16: new_toks[j].start_utf16,
                len_utf16: new_toks[j].len_utf16,
                changed: true,
            });
            j += 1;
        }
    }
    while i < m {
        old_spans.push(DiffInlineSpan {
            start_utf16: old_toks[i].start_utf16,
            len_utf16: old_toks[i].len_utf16,
            changed: true,
        });
        i += 1;
    }
    while j < n {
        new_spans.push(DiffInlineSpan {
            start_utf16: new_toks[j].start_utf16,
            len_utf16: new_toks[j].len_utf16,
            changed: true,
        });
        j += 1;
    }

    (merge_inline_spans(old_spans), merge_inline_spans(new_spans))
}

/// Aligns a unified diff hunk into homologous side-by-side rows with word-level inline diff spans
/// (inspired by `dandavison/delta`'s `align.rs` + `edits.rs`, bounded by `MAX_DIFF_PAIR_CELLS`).
pub fn align_diff_hunk(lines: &[DiffLine], hide_whitespace: bool) -> Vec<AlignedDiffRow> {
    let mut rows = Vec::with_capacity(lines.len());
    let mut idx = 0usize;

    while idx < lines.len() {
        let line = &lines[idx];
        if line.kind == DiffLineKind::Context {
            rows.push(AlignedDiffRow {
                left: AlignedDiffCell {
                    line_number: line.old_line,
                    text: line.text.clone(),
                    kind: AlignedDiffCellKind::Context,
                    source_index: Some(idx as u32),
                    inline_spans: Vec::new(),
                },
                right: AlignedDiffCell {
                    line_number: line.new_line,
                    text: line.text.clone(),
                    kind: AlignedDiffCellKind::Context,
                    source_index: Some(idx as u32),
                    inline_spans: Vec::new(),
                },
            });
            idx += 1;
            continue;
        }

        let mut removed: Vec<(usize, &DiffLine)> = Vec::new();
        while idx < lines.len() && lines[idx].kind == DiffLineKind::Removed {
            removed.push((idx, &lines[idx]));
            idx += 1;
        }
        let mut added: Vec<(usize, &DiffLine)> = Vec::new();
        while idx < lines.len() && lines[idx].kind == DiffLineKind::Added {
            added.push((idx, &lines[idx]));
            idx += 1;
        }

        let r_len = removed.len();
        let a_len = added.len();

        // Build aligned (Option<removed_idx>, Option<added_idx>) pairs.
        let mut pairs: Vec<(Option<usize>, Option<usize>)> = Vec::with_capacity(r_len.max(a_len));
        if r_len == 0 {
            for a_i in 0..a_len {
                pairs.push((None, Some(a_i)));
            }
        } else if a_len == 0 {
            for r_i in 0..r_len {
                pairs.push((Some(r_i), None));
            }
        } else if r_len.saturating_mul(a_len) <= MAX_DIFF_PAIR_CELLS {
            let r_toks: Vec<_> = removed
                .iter()
                .map(|(_, l)| {
                    if l.text.len() <= MAX_INLINE_DIFF_BYTES {
                        tokenize_for_inline_diff(&l.text)
                    } else {
                        Vec::new()
                    }
                })
                .collect();
            let a_toks: Vec<_> = added
                .iter()
                .map(|(_, l)| {
                    if l.text.len() <= MAX_INLINE_DIFF_BYTES {
                        tokenize_for_inline_diff(&l.text)
                    } else {
                        Vec::new()
                    }
                })
                .collect();

            // Needleman-Wunsch-style DP maximizing homologous similarity (min match threshold 350/1000).
            let cols = a_len + 1;
            let mut dp = vec![0i32; (r_len + 1) * cols];
            let mut choice = vec![0u8; (r_len + 1) * cols]; // 1 = pair, 2 = skip removed, 3 = skip added
            for i in (0..r_len).rev() {
                for j in (0..a_len).rev() {
                    let sim = line_similarity_milli(&r_toks[i], &a_toks[j]) as i32;
                    let pair_bonus = if sim >= 350 { sim } else { -1 };
                    let score_pair = if pair_bonus >= 0 {
                        dp[(i + 1) * cols + (j + 1)] + pair_bonus
                    } else {
                        i32::MIN / 2
                    };
                    let score_del = dp[(i + 1) * cols + j];
                    let score_ins = dp[i * cols + (j + 1)];
                    if score_pair >= score_del && score_pair >= score_ins {
                        dp[i * cols + j] = score_pair;
                        choice[i * cols + j] = 1;
                    } else if score_del >= score_ins {
                        dp[i * cols + j] = score_del;
                        choice[i * cols + j] = 2;
                    } else {
                        dp[i * cols + j] = score_ins;
                        choice[i * cols + j] = 3;
                    }
                }
            }
            let (mut i, mut j) = (0usize, 0usize);
            while i < r_len && j < a_len {
                match choice[i * cols + j] {
                    1 => {
                        pairs.push((Some(i), Some(j)));
                        i += 1;
                        j += 1;
                    }
                    2 => {
                        pairs.push((Some(i), None));
                        i += 1;
                    }
                    _ => {
                        pairs.push((None, Some(j)));
                        j += 1;
                    }
                }
            }
            while i < r_len {
                pairs.push((Some(i), None));
                i += 1;
            }
            while j < a_len {
                pairs.push((None, Some(j)));
                j += 1;
            }
        } else {
            let count = r_len.max(a_len);
            for k in 0..count {
                pairs.push((
                    if k < r_len { Some(k) } else { None },
                    if k < a_len { Some(k) } else { None },
                ));
            }
        }

        for (r_opt, a_opt) in pairs {
            let rem = r_opt.map(|k| removed[k]);
            let add = a_opt.map(|k| added[k]);
            let ws_only = hide_whitespace
                && rem.is_some()
                && add.is_some()
                && normalized_whitespace_eq(&rem.unwrap().1.text, &add.unwrap().1.text);
            let (left_spans, right_spans) = match (rem, add) {
                (Some((_, rl)), Some((_, al))) if !ws_only => {
                    compute_inline_word_diff(&rl.text, &al.text)
                }
                _ => (Vec::new(), Vec::new()),
            };

            let left = match rem {
                Some((src_idx, rl)) => AlignedDiffCell {
                    line_number: rl.old_line,
                    text: rl.text.clone(),
                    kind: if ws_only {
                        AlignedDiffCellKind::WhitespaceMuted
                    } else {
                        AlignedDiffCellKind::Removed
                    },
                    source_index: Some(src_idx as u32),
                    inline_spans: left_spans,
                },
                None => AlignedDiffCell {
                    line_number: None,
                    text: String::new(),
                    kind: AlignedDiffCellKind::Empty,
                    source_index: None,
                    inline_spans: Vec::new(),
                },
            };

            let right = match add {
                Some((src_idx, al)) => AlignedDiffCell {
                    line_number: al.new_line,
                    text: al.text.clone(),
                    kind: if ws_only {
                        AlignedDiffCellKind::WhitespaceMuted
                    } else {
                        AlignedDiffCellKind::Added
                    },
                    source_index: Some(src_idx as u32),
                    inline_spans: right_spans,
                },
                None => AlignedDiffCell {
                    line_number: None,
                    text: String::new(),
                    kind: AlignedDiffCellKind::Empty,
                    source_index: None,
                    inline_spans: Vec::new(),
                },
            };

            rows.push(AlignedDiffRow { left, right });
        }
    }

    rows
}

const DEFAULT_RENDER_CACHE_CAPACITY: usize = 1_024;
const NONE_LRU_IDX: usize = usize::MAX;
const FNV1A_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;

struct CachedRenderEntry {
    full_hash: u64,
    full_len: usize,
    is_streaming: bool,
    reparse_offset: usize,
    reparse_prefix_hash: u64,
    has_link_ref_marker: bool,
    frozen_blocks: Vec<RenderedBlock>,
    blocks: Vec<RenderedBlock>,
    #[cfg(test)]
    last_reparse_offset: usize,
}

struct LruSlot {
    key: String,
    prev: usize,
    next: usize,
    entry: CachedRenderEntry,
}

/// Content-hashed incremental Markdown cache with O(1) LRU eviction so streaming only re-parses active tail blocks.
pub struct RenderCache {
    index: HashMap<String, usize>,
    slots: Vec<LruSlot>,
    head: usize,
    tail: usize,
    max_entries: usize,
}

impl Default for RenderCache {
    fn default() -> Self {
        Self::with_capacity(DEFAULT_RENDER_CACHE_CAPACITY)
    }
}

impl RenderCache {
    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            index: HashMap::new(),
            slots: Vec::new(),
            head: NONE_LRU_IDX,
            tail: NONE_LRU_IDX,
            max_entries: max_entries.max(1),
        }
    }

    pub fn get_or_parse(&mut self, item_id: &str, markdown: &str) -> Vec<RenderedBlock> {
        self.get_or_parse_with_streaming(item_id, markdown, false)
    }

    pub fn get_or_parse_with_streaming(
        &mut self,
        item_id: &str,
        markdown: &str,
        is_streaming: bool,
    ) -> Vec<RenderedBlock> {
        let bytes = markdown.as_bytes();

        if let Some(&idx) = self.index.get(item_id) {
            let entry = &self.slots[idx].entry;
            let can_append = bytes.len() >= entry.full_len
                && !entry.has_link_ref_marker
                && entry.reparse_offset > 0
                && entry.reparse_offset <= bytes.len()
                && markdown.is_char_boundary(entry.reparse_offset);

            if can_append {
                let prefix_hash = fnv1a_64(&bytes[..entry.reparse_offset]);
                if prefix_hash == entry.reparse_prefix_hash {
                    let full_hash = fnv1a_64_continue(prefix_hash, &bytes[entry.reparse_offset..]);
                    if bytes.len() == entry.full_len
                        && full_hash == entry.full_hash
                        && entry.is_streaming == is_streaming
                    {
                        let cached = entry.blocks.clone();
                        self.move_to_front(idx);
                        return cached;
                    }
                    let scan_from = entry.full_len.saturating_sub(1);
                    if !contains_bracket_colon(&bytes[scan_from..]) {
                        let reparse_from = entry.reparse_offset;
                        let tail = &markdown[reparse_from..];
                        let (tail_blocks, checkpoint) =
                            parse_markdown_internal(tail, is_streaming);
                        let mut blocks =
                            Vec::with_capacity(entry.frozen_blocks.len() + tail_blocks.len());
                        blocks.extend(entry.frozen_blocks.iter().cloned());
                        blocks.extend(tail_blocks);

                        let entry_mut = &mut self.slots[idx].entry;
                        entry_mut.full_hash = full_hash;
                        entry_mut.full_len = bytes.len();
                        entry_mut.is_streaming = is_streaming;
                        #[cfg(test)]
                        {
                            entry_mut.last_reparse_offset = reparse_from;
                        }
                        if let Some((rel_next, tail_frozen_len)) = checkpoint {
                            let new_reparse = reparse_from + rel_next;
                            let total_frozen = entry_mut.frozen_blocks.len() + tail_frozen_len;
                            entry_mut.frozen_blocks.clear();
                            entry_mut
                                .frozen_blocks
                                .extend(blocks[..total_frozen].iter().cloned());
                            entry_mut.reparse_offset = new_reparse;
                            entry_mut.reparse_prefix_hash = fnv1a_64_continue(
                                prefix_hash,
                                &bytes[reparse_from..new_reparse],
                            );
                        }
                        entry_mut.blocks = blocks.clone();
                        self.move_to_front(idx);
                        return blocks;
                    }
                }
            }

            let hash = fnv1a_64(bytes);
            let entry = &self.slots[idx].entry;
            if bytes.len() == entry.full_len
                && hash == entry.full_hash
                && entry.is_streaming == is_streaming
            {
                let cached = entry.blocks.clone();
                self.move_to_front(idx);
                return cached;
            }

            let next_entry = build_entry(markdown, bytes, hash, is_streaming);
            let blocks = next_entry.blocks.clone();
            self.slots[idx].entry = next_entry;
            self.move_to_front(idx);
            return blocks;
        }

        let hash = fnv1a_64(bytes);
        let entry = build_entry(markdown, bytes, hash, is_streaming);
        let blocks = entry.blocks.clone();
        self.insert_new(item_id.to_string(), entry);
        blocks
    }

    #[cfg(test)]
    pub fn last_reparse_offset(&self, item_id: &str) -> Option<usize> {
        self.index
            .get(item_id)
            .map(|&idx| self.slots[idx].entry.last_reparse_offset)
    }

    fn insert_new(&mut self, key: String, entry: CachedRenderEntry) {
        if self.slots.len() >= self.max_entries {
            let lru_idx = self.tail;
            debug_assert_ne!(lru_idx, NONE_LRU_IDX);
            let old_key = std::mem::replace(&mut self.slots[lru_idx].key, key.clone());
            self.index.remove(&old_key);
            self.slots[lru_idx].entry = entry;
            self.index.insert(key, lru_idx);
            self.move_to_front(lru_idx);
            return;
        }

        let idx = self.slots.len();
        self.slots.push(LruSlot {
            key: key.clone(),
            prev: NONE_LRU_IDX,
            next: self.head,
            entry,
        });
        if self.head != NONE_LRU_IDX {
            self.slots[self.head].prev = idx;
        }
        self.head = idx;
        if self.tail == NONE_LRU_IDX {
            self.tail = idx;
        }
        self.index.insert(key, idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == idx {
            return;
        }
        let prev = self.slots[idx].prev;
        let next = self.slots[idx].next;
        if prev != NONE_LRU_IDX {
            self.slots[prev].next = next;
        }
        if next != NONE_LRU_IDX {
            self.slots[next].prev = prev;
        } else {
            self.tail = prev;
        }
        self.slots[idx].prev = NONE_LRU_IDX;
        self.slots[idx].next = self.head;
        if self.head != NONE_LRU_IDX {
            self.slots[self.head].prev = idx;
        }
        self.head = idx;
        if self.tail == NONE_LRU_IDX {
            self.tail = idx;
        }
    }
}

fn build_entry(
    markdown: &str,
    bytes: &[u8],
    full_hash: u64,
    is_streaming: bool,
) -> CachedRenderEntry {
    let has_link_ref_marker = contains_bracket_colon(bytes);
    let (blocks, checkpoint) = parse_markdown_internal(markdown, is_streaming);
    let (reparse_offset, frozen_blocks, reparse_prefix_hash) = if has_link_ref_marker {
        (0, Vec::new(), FNV1A_OFFSET_BASIS)
    } else if let Some((offset, frozen_len)) = checkpoint {
        (
            offset,
            blocks[..frozen_len].to_vec(),
            fnv1a_64(&bytes[..offset]),
        )
    } else {
        (0, Vec::new(), FNV1A_OFFSET_BASIS)
    };
    CachedRenderEntry {
        full_hash,
        full_len: bytes.len(),
        is_streaming,
        reparse_offset,
        reparse_prefix_hash,
        has_link_ref_marker,
        frozen_blocks,
        blocks,
        #[cfg(test)]
        last_reparse_offset: 0,
    }
}

fn contains_bracket_colon(bytes: &[u8]) -> bool {
    bytes.windows(2).any(|w| w == b"]:")
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    fnv1a_64_continue(FNV1A_OFFSET_BASIS, bytes)
}

fn fnv1a_64_continue(mut h: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_markdown_headings_inline_styles_lists_and_code_blocks() {
        let md = "# Title\n\nHello **bold** and `inline` [link](https://example.com).\n\n```rust\nfn main() {}\n```\n\n- [x] Done\n- Pending";
        let blocks = parse_markdown(md);
        assert!(matches!(blocks[0], RenderedBlock::Heading { level: 1, .. }));
        assert!(matches!(blocks[1], RenderedBlock::Paragraph { .. }));
        assert!(matches!(
            &blocks[2],
            RenderedBlock::CodeBlock { language: Some(lang), code } if lang == "rust" && code == "fn main() {}"
        ));
        assert!(matches!(blocks[3], RenderedBlock::ListItem { .. }));
        assert!(matches!(blocks[4], RenderedBlock::ListItem { .. }));
    }

    const TABLE_HEADER: &str = "| Plan | Cost |\n| --- | --- |";

    #[test]
    fn streamed_table_header_stays_separate_from_data_rows() {
        let mut cache = RenderCache::default();
        let header = cache.get_or_parse("reply", TABLE_HEADER);
        assert_eq!(header.len(), 1);
        match &header[0] {
            RenderedBlock::Table { headers, rows, .. } => {
                assert_eq!(headers.len(), 2);
                assert!(rows.is_empty());
            }
            other => panic!("expected Table block, got {other:?}"),
        }

        let markdown = format!("{TABLE_HEADER}\n| Basic | 10 |\n| Pro | 20 |");
        let parsed = cache.get_or_parse("reply", &markdown);
        assert_eq!(parsed.len(), 1);
        match &parsed[0] {
            RenderedBlock::Table { headers, rows, .. } => {
                assert_eq!(headers.len(), 2);
                assert_eq!(rows.len(), 2);
            }
            other => panic!("expected Table block, got {other:?}"),
        }
        assert_eq!(parsed, parse_markdown(&markdown));
    }

    #[test]
    fn parses_gfm_tables_alignments_task_lists_and_math() {
        let md = concat!(
            "| Name | Score |\n",
            "| :--- | ---: |\n",
            "| **Alpha** | `99` |\n\n",
            "- [x] Checked\n  - Nested child\n\n",
            "Inline $x^2 + \\dfrac{1}{2}$ and \\(a \\implies b\\).\n\n",
            "$$\n\\sum_{i=1}^n i\n$$\n\n",
            "\\[E = mc^2\\]"
        );
        let blocks = parse_markdown(md);
        assert!(matches!(
            &blocks[0],
            RenderedBlock::Table { alignments, headers, rows }
            if alignments == &[TableAlignment::Left, TableAlignment::Right]
                && headers.len() == 2
                && rows.len() == 1
        ));
        assert!(matches!(
            &blocks[1],
            RenderedBlock::ListItem { depth: 0, task_checked: Some(true), .. }
        ));
        assert!(matches!(
            &blocks[2],
            RenderedBlock::ListItem { depth: 1, task_checked: None, .. }
        ));
        match &blocks[3] {
            RenderedBlock::Paragraph { spans } => {
                let math_spans: Vec<&str> = spans.iter().filter(|s| s.math).map(|s| s.text.as_str()).collect();
                assert_eq!(math_spans, vec!["x^2 + \\frac{1}{2}", "a \\Rightarrow b"]);
            }
            other => panic!("expected paragraph with math spans, got {other:?}"),
        }
        assert!(matches!(&blocks[4], RenderedBlock::MathBlock { latex } if latex.contains("\\sum")));
        assert!(matches!(&blocks[5], RenderedBlock::MathBlock { latex } if latex == "E = mc^2"));
    }

    #[test]
    fn streaming_repair_stabilizes_setext_partial_tables_links_and_inline_markers() {
        // Setext anti-flash: "Hello\n---" without trailing newline stays paragraph, not Heading.
        let setext_blocks = parse_markdown_streaming("Hello\n---");
        assert!(!matches!(setext_blocks.first(), Some(RenderedBlock::Heading { .. })));

        // Unclosed bold and code markers close cleanly while streaming.
        let bold_blocks = parse_markdown_streaming("Working on **streaming");
        match &bold_blocks[0] {
            RenderedBlock::Paragraph { spans } => {
                assert!(spans.iter().any(|s| s.bold && s.text == "streaming"));
            }
            other => panic!("expected paragraph, got {other:?}"),
        }

        // Incomplete trailing link strips unfinished URL tail instead of showing raw `[docs](https://`.
        let link_blocks = parse_markdown_streaming("See [docs](https://exam");
        match &link_blocks[0] {
            RenderedBlock::Paragraph { spans } => {
                let joined: String = spans.iter().map(|s| s.text.as_str()).collect();
                assert_eq!(joined, "See docs");
            }
            other => panic!("expected paragraph, got {other:?}"),
        }

        // Partial table separator line is suppressed until complete.
        let partial_table = parse_markdown_streaming("| A | B |\n| :--");
        assert!(matches!(partial_table.first(), Some(RenderedBlock::Paragraph { .. })));
    }

    #[test]
    fn table_header_without_data_stays_separate_from_the_next_paragraph() {
        let expected = [
            parse_markdown(TABLE_HEADER),
            parse_markdown("After the table."),
        ]
        .concat();
        assert_eq!(
            parse_markdown(&format!("{TABLE_HEADER}\n\nAfter the table.")),
            expected
        );
    }

    #[test]
    fn parses_unified_diff_with_line_numbers_and_counts() {
        let diff = "\
diff --git a/src/lib.rs b/src/lib.rs
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -10,3 +10,4 @@ fn demo() {
 let a = 1;
-let b = 2;
+let b = 3;
+let c = 4;
";
        let parsed = parse_unified_diff(diff);
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.files[0].path, "src/lib.rs");
        assert_eq!(parsed.total_additions, 2);
        assert_eq!(parsed.total_deletions, 1);
        assert!(!parsed.truncated);
        let lines = &parsed.files[0].hunks[0].lines;
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].old_line, Some(10));
        assert_eq!(lines[0].new_line, Some(10));
        assert_eq!(lines[1].kind, DiffLineKind::Removed);
        assert_eq!(lines[1].old_line, Some(11));
        assert_eq!(lines[2].kind, DiffLineKind::Added);
        assert_eq!(lines[2].new_line, Some(11));
        assert_eq!(lines[3].new_line, Some(12));
    }

    #[test]
    fn header_like_sql_and_text_are_numbered_hunk_lines() {
        let parsed = parse_unified_diff(concat!(
            "diff --git a/query.sql b/query.sql\n--- a/query.sql\n+++ b/query.sql\n",
            "@@ -10,3 +10,4 @@ report -300 +700\n context\n",
            "--- old SQL comment\n+++ new heading\n+extra\n after\n",
            "@@ -42 +43 @@\n--- a/pretend.sql\n\\ No newline at end of file\n+++ b/pretend.sql\n",
        ));
        assert_eq!(parsed.files.len(), 1);
        let file = &parsed.files[0];
        assert_eq!(file.path, "query.sql");
        assert_eq!((file.additions, file.deletions), (3, 2));
        assert_eq!((parsed.total_additions, parsed.total_deletions), (3, 2));
        assert_eq!(file.hunks.len(), 2);
        let rows: Vec<_> = file
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .map(|l| (l.kind, l.old_line, l.new_line, l.text.as_str()))
            .collect();
        use DiffLineKind::*;
        assert_eq!(
            rows,
            [
                (Context, Some(10), Some(10), "context"),
                (Removed, Some(11), None, "-- old SQL comment"),
                (Added, None, Some(11), "++ new heading"),
                (Added, None, Some(12), "extra"),
                (Context, Some(12), Some(13), "after"),
                (Removed, Some(42), None, "-- a/pretend.sql"),
                (Added, None, Some(43), "++ b/pretend.sql"),
            ]
        );
    }

    #[test]
    fn plain_file_boundaries_follow_empty_and_implicit_ranges() {
        let parsed = parse_unified_diff(concat!(
            "--- /dev/null\t2020-01-01\n+++ b/new file\t2020-01-02\n",
            "@@ -0,0 +1,2 @@\n+++ added text\n+last\n\\ No newline at end of file\n",
            "--- a/old file\t2020-01-02\n+++ /dev/null\t2020-01-03\n",
            "@@ -1,2 +0,0 @@\n--- removed text\n-last\n",
            "--- a/third\n+++ b/third\n@@ -1 +1 @@\n shared\n",
        ));
        let files: Vec<_> = parsed
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.additions, f.deletions, f.hunks.len()))
            .collect();
        assert_eq!(
            files,
            [("new file", 2, 0, 1), ("old file", 0, 2, 1), ("third", 0, 0, 1)]
        );
        assert_eq!((parsed.total_additions, parsed.total_deletions), (2, 2));
        let added = &parsed.files[0].hunks[0];
        let deleted = &parsed.files[1].hunks[0];
        assert_eq!((added.old_start, added.new_start), (0, 1));
        assert_eq!((deleted.old_start, deleted.new_start), (1, 0));
        for (i, (a, d)) in added.lines.iter().zip(&deleted.lines).enumerate() {
            let n = Some(i as u32 + 1);
            assert_eq!((a.old_line, a.new_line), (None, n));
            assert_eq!((d.old_line, d.new_line), (n, None));
        }
        assert_eq!(added.lines[0].text, "++ added text");
        assert_eq!(deleted.lines[0].text, "-- removed text");
    }

    #[test]
    fn incomplete_or_invalid_hunks_do_not_number_unrelated_text() {
        let parsed = parse_unified_diff(concat!(
            "diff --git a/first b/first\n--- a/first\n+++ b/first\n",
            "@@ -4,3 +7,2 @@\n kept\n-tail\n[truncated]\n+not a row\n",
            "@@ -missing +9 @@\n-not a row\n--- fake name\n+++ fake name\n+not a row\n",
            "@@ -8 +9 not closed\n+not a row\n",
            "@@ -4294967295,2 +0,0 @@\n-not a row\n",
            "@@ -0,0 +4294967295 @@\n+last coordinate\n+outside declared range\n+++ not a path\n",
            "@@ -invalid +missing @@\n--- a/recovered\n+++ b/recovered\n@@ -1 +1 @@\n context\n",
            "diff --git a/old.bin b/new.bin\nsimilarity index 88%\n",
            "rename from old.bin\nrename to new.bin\n",
            "Binary files a/old.bin and b/new.bin differ\n",
        ));
        assert!(parsed.truncated);
        assert_eq!(parsed.files.len(), 3);
        assert_eq!((parsed.total_additions, parsed.total_deletions), (1, 1));
        let file = &parsed.files[0];
        assert_eq!((file.path.as_str(), file.hunks.len()), ("first", 2));
        assert_eq!(file.hunks[0].lines.len(), 2);
        let last = &file.hunks[1].lines;
        assert_eq!(last.len(), 1);
        assert_eq!(
            (last[0].new_line, last[0].text.as_str()),
            (Some(u32::MAX), "last coordinate")
        );
        let recovered = &parsed.files[1];
        assert_eq!(recovered.path, "recovered");
        assert_eq!(recovered.hunks[0].lines[0].new_line, Some(1));
        let rename = &parsed.files[2];
        assert_eq!(
            (rename.old_path.as_deref(), rename.path.as_str()),
            (Some("old.bin"), "new.bin")
        );
        assert!(rename.is_binary && rename.hunks.is_empty());
    }

    #[test]
    fn git_path_spelling_survives_headers_and_timestamps() {
        let parsed = parse_unified_diff(concat!(
            "diff --git a/trail b/trail\n--- a/trail\n+++ b/trail\n@@ -1 +1 @@\n same\n",
            "--- a/trail \t2020-01-01\n+++ b/trail \t2020-01-02\n@@ -1 +1 @@\n same\n",
            "diff --git \"a/caf\\303\\251\" \"b/caf\\303\\251\"\n",
            "--- \"a/caf\\303\\251\"\n+++ \"b/caf\\303\\251\"\n@@ -1 +1 @@\n café\n",
            "--- a/cafe\u{301}\n+++ b/cafe\u{301}\n@@ -1 +1 @@\n context\n",
            "diff --git a/dir b/blob  b/dir b/blob \nGIT binary patch\n",
            "diff --git a/a/old  \"b/b/q\\\"\\\\\\t \"\nsimilarity index 100%\n",
            "rename from a/old \nrename to \"b/q\\\"\\\\\\t \"\n",
        ));
        let rows: Vec<_> = parsed
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.old_path.as_deref(), f.is_binary))
            .collect();
        assert!(!parsed.truncated);
        assert_eq!(
            rows,
            [
                ("trail", None, false),
                ("trail ", None, false),
                ("café", None, false),
                ("cafe\u{301}", None, false),
                ("dir b/blob ", None, true),
                ("b/q\"\\\t ", Some("a/old "), false),
            ]
        );
    }

    #[test]
    fn preserves_git_generated_path_bytes_and_hunk_rows() {
        let raw = include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/git_paths_patch.rs"
        ));
        let parsed = parse_unified_diff(raw);
        let paths: Vec<_> = parsed.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(
            paths,
            ["cafe\u{301}", "caf\u{e9}", "note", "note ", "quote\"\\\t "]
        );
        assert_eq!((parsed.total_additions, parsed.total_deletions, parsed.truncated), (5, 5, false));
        for file in &parsed.files {
            assert_eq!((file.additions, file.deletions, file.hunks.len()), (1, 1, 1));
            let rows: Vec<_> = file.hunks[0]
                .lines
                .iter()
                .map(|line| (line.old_line, line.new_line, line.text.as_str()))
                .collect();
            assert_eq!(
                rows,
                [(Some(1), None, "old"), (None, Some(1), "new"), (Some(2), Some(2), "context")]
            );
        }
    }

    #[test]
    fn unsupported_paths_are_partial_and_cannot_claim_another_files_hunk() {
        for name in [r#"bad\377"#, r#"bad\q"#, r#"bad\000"#, r#"bad\400"#] {
            let patch = format!(
                concat!(
                    "--- a/ok\n+++ b/ok\n@@ -1 +1 @@\n-old\n+new\n",
                    "diff --git \"a/{}\" \"b/{}\"\n--- \"a/{}\"\n+++ \"b/{}\"\n",
                    "@@ -1 +1 @@\n--- a/not-a-file\n+++ b/not-a-file\n",
                    "--- a/recovered\n+++ b/recovered\n@@ -1 +1 @@\n shared\n",
                ),
                name, name, name, name
            );
            let result = parse_unified_diff(&patch);
            assert!(result.truncated, "{name:?}");
            let files: Vec<_> = result
                .files
                .iter()
                .map(|f| (&*f.path, f.hunks.len()))
                .collect();
            assert_eq!(files, [("ok", 1), ("recovered", 1)]);
            assert_eq!((result.total_additions, result.total_deletions), (1, 1));
        }
    }

    #[test]
    fn render_cache_hits_on_identical_content_and_invalidates_on_change() {
        let mut cache = RenderCache::default();
        let a = cache.get_or_parse("item-1", "Hello");
        let b = cache.get_or_parse("item-1", "Hello");
        assert_eq!(a, b);
        let c = cache.get_or_parse("item-1", "Hello world");
        assert_ne!(a, c);
    }

    #[test]
    fn incremental_streaming_matches_full_parse_across_tricky_markdown() {
        let doc = concat!(
            "# Architecture Notes\n\n",
            "Intro paragraph with **bold**, *italic*, and `code`.\n\n",
            "> Quote line 1\n> quote continuation\n\n",
            "```rust\nfn hello() -> &'static str { \"world\" }\n```\n\n",
            "1. First ordered item\n\n",
            "2. Second loose ordered item\n\n",
            "1. Third auto-numbered item\n\n",
            "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\n",
            "Setext heading\n===\n\n",
            "中文 🚀 multi-byte paragraph with [inline link](https://example.com) and trailing tokens."
        );

        let mut cache = RenderCache::default();
        let mut prefix = String::new();
        for ch in doc.chars() {
            prefix.push(ch);
            let incremental = cache.get_or_parse("stream-tricky", &prefix);
            let full = parse_markdown(&prefix);
            assert_eq!(
                incremental, full,
                "mismatch at prefix len {}:\n{:?}",
                prefix.len(),
                prefix
            );
        }
        assert!(
            cache.last_reparse_offset("stream-tricky").unwrap_or(0) > 0,
            "expected multi-block stream to advance reparse offset"
        );
    }

    #[test]
    fn incremental_cache_invalidates_on_reference_link_definitions() {
        let part1 = "Paragraph referencing [ref].\n\nSecond paragraph.\n\nThird paragraph.";
        let part2 = "\n\n[ref]: https://example.com";
        let full = format!("{part1}{part2}");

        let mut cache = RenderCache::default();
        assert_eq!(cache.get_or_parse("ref-doc", part1), parse_markdown(part1));
        assert_eq!(cache.get_or_parse("ref-doc", &full), parse_markdown(&full));
    }

    #[test]
    fn render_cache_lru_evicts_least_recently_used_entry() {
        let mut cache = RenderCache::with_capacity(2);
        let _ = cache.get_or_parse("a", "# Alpha");
        let _ = cache.get_or_parse("b", "# Beta");
        // Touch "a" so "b" becomes LRU.
        let _ = cache.get_or_parse("a", "# Alpha");
        // Inserting "c" must evict "b", while "a" keeps its entry.
        let _ = cache.get_or_parse("c", "# Gamma");
        assert!(cache.index.contains_key("a"));
        assert!(!cache.index.contains_key("b"));
        assert!(cache.index.contains_key("c"));
    }

    #[test]
    fn align_diff_hunk_pairs_homologous_lines_and_emits_word_level_utf16_spans() {
        let lines = vec![
            DiffLine {
                kind: DiffLineKind::Removed,
                old_line: Some(10),
                new_line: None,
                text: "let timeout = 100;".into(),
            },
            DiffLine {
                kind: DiffLineKind::Removed,
                old_line: Some(11),
                new_line: None,
                text: "let label = \"中文旧值\";".into(),
            },
            DiffLine {
                kind: DiffLineKind::Added,
                old_line: None,
                new_line: Some(10),
                text: "// inserted comment".into(),
            },
            DiffLine {
                kind: DiffLineKind::Added,
                old_line: None,
                new_line: Some(11),
                text: "let timeout = 250;".into(),
            },
            DiffLine {
                kind: DiffLineKind::Added,
                old_line: None,
                new_line: Some(12),
                text: "let label = \"中文新值\";".into(),
            },
        ];

        let aligned = align_diff_hunk(&lines, false);
        assert_eq!(aligned.len(), 3);
        // Inserted comment stays unpaired on the right, preserving homologous pairing below it.
        assert_eq!(aligned[0].left.kind, AlignedDiffCellKind::Empty);
        assert_eq!(aligned[0].right.text, "// inserted comment");
        // timeout line pairs cleanly and highlights only `100` -> `250`.
        assert_eq!(aligned[1].left.text, "let timeout = 100;");
        assert_eq!(aligned[1].right.text, "let timeout = 250;");
        let changed_left: Vec<_> = aligned[1]
            .left
            .inline_spans
            .iter()
            .filter(|s| s.changed)
            .collect();
        let changed_right: Vec<_> = aligned[1]
            .right
            .inline_spans
            .iter()
            .filter(|s| s.changed)
            .collect();
        assert_eq!(changed_left.len(), 1);
        assert_eq!(changed_right.len(), 1);
        assert_eq!(changed_left[0].start_utf16, 14);
        assert_eq!(changed_left[0].len_utf16, 3);
        assert_eq!(changed_right[0].start_utf16, 14);
        assert_eq!(changed_right[0].len_utf16, 3);
        // CJK line also pairs cleanly with valid UTF-16 offsets.
        assert_eq!(aligned[2].left.kind, AlignedDiffCellKind::Removed);
        assert_eq!(aligned[2].right.kind, AlignedDiffCellKind::Added);
        assert!(aligned[2].right.inline_spans.iter().any(|s| s.changed));
    }
}

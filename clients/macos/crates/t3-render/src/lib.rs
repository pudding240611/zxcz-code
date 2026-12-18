use std::collections::HashMap;

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyledSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strikethrough: bool,
    pub link_url: Option<String>,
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
        spans: Vec<StyledSpan>,
    },
    ListItem {
        ordered_index: Option<u32>,
        spans: Vec<StyledSpan>,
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
    opts
}

/// Parses CommonMark + GFM Markdown into flat UniFFI-friendly styled blocks.
pub fn parse_markdown(input: &str) -> Vec<RenderedBlock> {
    parse_markdown_internal(input).0
}

fn parse_markdown_internal(input: &str) -> (Vec<RenderedBlock>, Option<(usize, usize)>) {
    if input.trim().is_empty() {
        return (Vec::new(), None);
    }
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
    let mut in_list_item = false;
    let mut code_block: Option<(Option<String>, String)> = None;

    let flush_spans = |blocks: &mut Vec<RenderedBlock>,
                       spans: &mut Vec<StyledSpan>,
                       heading_level: Option<u8>,
                       in_quote: usize,
                       in_list_item: bool,
                       active_list_index: Option<u32>| {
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
                spans: taken,
            });
        } else if in_quote > 0 {
            blocks.push(RenderedBlock::Quote { spans: taken });
        } else {
            blocks.push(RenderedBlock::Paragraph { spans: taken });
        }
    };

    for (event, range) in parser {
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
                            active_list_index,
                        );
                        heading_level = Some(level as u8);
                    }
                    Tag::Paragraph => {}
                    Tag::BlockQuote(_) => {
                        in_quote += 1;
                    }
                    Tag::CodeBlock(kind) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            active_list_index,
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
                            active_list_index,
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
                            active_list_index,
                        );
                        in_list_item = true;
                        active_list_index = list_stack.last_mut().and_then(|opt| {
                            opt.as_mut().map(|n| {
                                let cur = *n;
                                *n += 1;
                                cur as u32
                            })
                        });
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
                            active_list_index,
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
                            active_list_index,
                        );
                    }
                    TagEnd::BlockQuote(_) => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            active_list_index,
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
                            active_list_index,
                        );
                        in_list_item = false;
                        active_list_index = None;
                    }
                    TagEnd::Strong => bold_depth = bold_depth.saturating_sub(1),
                    TagEnd::Emphasis => italic_depth = italic_depth.saturating_sub(1),
                    TagEnd::Strikethrough => strike_depth = strike_depth.saturating_sub(1),
                    TagEnd::Link => {
                        link_stack.pop();
                    }
                    TagEnd::TableHead | TagEnd::TableRow => {
                        flush_spans(
                            &mut blocks,
                            &mut spans,
                            heading_level,
                            in_quote,
                            in_list_item,
                            active_list_index,
                        );
                    }
                    TagEnd::TableCell => {
                        push_span(
                            &mut spans,
                            " | ",
                            false,
                            false,
                            false,
                            false,
                            None,
                        );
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
                    link_stack.last().map(String::as_str),
                );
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
                        link_stack.last().map(String::as_str),
                    );
                }
            }
            Event::TaskListMarker(checked) => {
                push_span(
                    &mut spans,
                    if checked { "[x] " } else { "[ ] " },
                    false,
                    false,
                    true,
                    false,
                    None,
                );
            }
            Event::Rule => {
                flush_spans(
                    &mut blocks,
                    &mut spans,
                    heading_level,
                    in_quote,
                    in_list_item,
                    active_list_index,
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

    flush_spans(
        &mut blocks,
        &mut spans,
        heading_level,
        in_quote,
        in_list_item,
        active_list_index,
    );
    let checkpoint = select_safe_checkpoint(input, &boundaries);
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
    link_url: Option<&str>,
) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut()
        && last.bold == bold
        && last.italic == italic
        && last.code == code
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

const DEFAULT_RENDER_CACHE_CAPACITY: usize = 1_024;
const NONE_LRU_IDX: usize = usize::MAX;
const FNV1A_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;

struct CachedRenderEntry {
    full_hash: u64,
    full_len: usize,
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
                    if bytes.len() == entry.full_len && full_hash == entry.full_hash {
                        let cached = entry.blocks.clone();
                        self.move_to_front(idx);
                        return cached;
                    }
                    let scan_from = entry.full_len.saturating_sub(1);
                    if !contains_bracket_colon(&bytes[scan_from..]) {
                        let reparse_from = entry.reparse_offset;
                        let tail = &markdown[reparse_from..];
                        let (tail_blocks, checkpoint) = parse_markdown_internal(tail);
                        let mut blocks =
                            Vec::with_capacity(entry.frozen_blocks.len() + tail_blocks.len());
                        blocks.extend(entry.frozen_blocks.iter().cloned());
                        blocks.extend(tail_blocks);

                        let entry_mut = &mut self.slots[idx].entry;
                        entry_mut.full_hash = full_hash;
                        entry_mut.full_len = bytes.len();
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
            if bytes.len() == entry.full_len && hash == entry.full_hash {
                let cached = entry.blocks.clone();
                self.move_to_front(idx);
                return cached;
            }

            let next_entry = build_entry(markdown, bytes, hash);
            let blocks = next_entry.blocks.clone();
            self.slots[idx].entry = next_entry;
            self.move_to_front(idx);
            return blocks;
        }

        let hash = fnv1a_64(bytes);
        let entry = build_entry(markdown, bytes, hash);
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

fn build_entry(markdown: &str, bytes: &[u8], full_hash: u64) -> CachedRenderEntry {
    let has_link_ref_marker = contains_bracket_colon(bytes);
    let (blocks, checkpoint) = parse_markdown_internal(markdown);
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

        let markdown = format!("{TABLE_HEADER}\n| Basic | 10 |\n| Pro | 20 |");
        let rows = cache.get_or_parse("reply", &markdown);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows.first(), header.first());
        assert_eq!(rows, parse_markdown(&markdown));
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
}

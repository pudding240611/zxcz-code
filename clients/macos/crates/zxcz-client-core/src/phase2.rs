use zxcz_render::{
    AlignedDiffCell, AlignedDiffCellKind, AlignedDiffRow, DiffFile, DiffHunk, DiffInlineSpan,
    DiffLine, DiffLineKind, ParsedDiff, RenderedBlock, StyledSpan, TableAlignment, TableCell,
    TableRow,
};
use zxcz_sync::{
    HostResourceTelemetryView, ProviderCatalogEntry, ProviderModelOptionChoice,
    ProviderModelOptionDescriptor, ProviderModelView, QuotaAccountView, QuotaWindowView,
};

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiStyledSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strikethrough: bool,
    pub math: bool,
    pub link_url: Option<String>,
}

impl From<StyledSpan> for FfiStyledSpan {
    fn from(s: StyledSpan) -> Self {
        Self {
            text: s.text,
            bold: s.bold,
            italic: s.italic,
            code: s.code,
            strikethrough: s.strikethrough,
            math: s.math,
            link_url: s.link_url,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum FfiTableAlignment {
    None,
    Left,
    Center,
    Right,
}

impl From<TableAlignment> for FfiTableAlignment {
    fn from(a: TableAlignment) -> Self {
        match a {
            TableAlignment::None => Self::None,
            TableAlignment::Left => Self::Left,
            TableAlignment::Center => Self::Center,
            TableAlignment::Right => Self::Right,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiTableCell {
    pub spans: Vec<FfiStyledSpan>,
}

impl From<TableCell> for FfiTableCell {
    fn from(c: TableCell) -> Self {
        Self {
            spans: c.spans.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiTableRow {
    pub cells: Vec<FfiTableCell>,
}

impl From<TableRow> for FfiTableRow {
    fn from(r: TableRow) -> Self {
        Self {
            cells: r.cells.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Enum)]
pub enum FfiRenderedBlock {
    Heading {
        level: u8,
        spans: Vec<FfiStyledSpan>,
    },
    Paragraph {
        spans: Vec<FfiStyledSpan>,
    },
    CodeBlock {
        language: Option<String>,
        code: String,
    },
    Quote {
        depth: u8,
        spans: Vec<FfiStyledSpan>,
    },
    ListItem {
        ordered_index: Option<u32>,
        depth: u8,
        task_checked: Option<bool>,
        spans: Vec<FfiStyledSpan>,
    },
    Table {
        alignments: Vec<FfiTableAlignment>,
        headers: Vec<FfiTableCell>,
        rows: Vec<FfiTableRow>,
    },
    MathBlock {
        latex: String,
    },
    ThematicBreak,
}

impl From<RenderedBlock> for FfiRenderedBlock {
    fn from(b: RenderedBlock) -> Self {
        match b {
            RenderedBlock::Heading { level, spans } => Self::Heading {
                level,
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::Paragraph { spans } => Self::Paragraph {
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::CodeBlock { language, code } => Self::CodeBlock { language, code },
            RenderedBlock::Quote { depth, spans } => Self::Quote {
                depth,
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::ListItem {
                ordered_index,
                depth,
                task_checked,
                spans,
            } => Self::ListItem {
                ordered_index,
                depth,
                task_checked,
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::Table {
                alignments,
                headers,
                rows,
            } => Self::Table {
                alignments: alignments.into_iter().map(Into::into).collect(),
                headers: headers.into_iter().map(Into::into).collect(),
                rows: rows.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::MathBlock { latex } => Self::MathBlock { latex },
            RenderedBlock::ThematicBreak => Self::ThematicBreak,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderModelOptionChoice {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub is_default: bool,
}

impl From<ProviderModelOptionChoice> for FfiProviderModelOptionChoice {
    fn from(c: ProviderModelOptionChoice) -> Self {
        Self {
            id: c.id,
            label: c.label,
            description: c.description,
            is_default: c.is_default,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderModelOptionDescriptor {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub kind: String,
    pub role: Option<String>,
    pub options: Vec<FfiProviderModelOptionChoice>,
    pub default_text_value: Option<String>,
    pub default_bool_value: Option<bool>,
}

impl From<ProviderModelOptionDescriptor> for FfiProviderModelOptionDescriptor {
    fn from(d: ProviderModelOptionDescriptor) -> Self {
        Self {
            id: d.id,
            label: d.label,
            description: d.description,
            kind: d.kind,
            role: d.role,
            options: d.options.into_iter().map(Into::into).collect(),
            default_text_value: d.default_text_value,
            default_bool_value: d.default_bool_value,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderModel {
    pub slug: String,
    pub name: String,
    pub reasoning_option_id: Option<String>,
    pub reasoning_options: Vec<FfiProviderModelOptionChoice>,
    pub excluded_reasoning_option_ids: Vec<String>,
    pub option_descriptors: Vec<FfiProviderModelOptionDescriptor>,
}

impl From<ProviderModelView> for FfiProviderModel {
    fn from(m: ProviderModelView) -> Self {
        Self {
            slug: m.slug,
            name: m.name,
            reasoning_option_id: m.reasoning_option_id,
            reasoning_options: m.reasoning_options.into_iter().map(Into::into).collect(),
            excluded_reasoning_option_ids: m.excluded_reasoning_option_ids,
            option_descriptors: m.option_descriptors.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderEntry {
    pub instance_id: String,
    pub driver: String,
    pub display_name: String,
    pub enabled: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub status: String,
    pub message: Option<String>,
    pub auth_status: String,
    pub auth_type: Option<String>,
    pub auth_label: Option<String>,
    pub auth_email: Option<String>,
    pub usage_unavailable_message: Option<String>,
    pub can_authenticate: bool,
    pub can_logout: bool,
    pub can_install: bool,
    pub is_default: bool,
    pub supports_plan_mode: bool,
    pub models: Vec<FfiProviderModel>,
}

impl From<ProviderCatalogEntry> for FfiProviderEntry {
    fn from(p: ProviderCatalogEntry) -> Self {
        Self {
            instance_id: p.instance_id,
            driver: p.driver,
            display_name: p.display_name,
            enabled: p.enabled,
            installed: p.installed,
            version: p.version,
            status: p.status,
            message: p.message,
            auth_status: p.auth_status,
            auth_type: p.auth_type,
            auth_label: p.auth_label,
            auth_email: p.auth_email,
            usage_unavailable_message: p.usage_unavailable_message,
            can_authenticate: p.can_authenticate,
            can_logout: p.can_logout,
            can_install: p.can_install,
            is_default: p.is_default,
            supports_plan_mode: p.supports_plan_mode,
            models: p.models.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiQuotaWindow {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

impl From<QuotaWindowView> for FfiQuotaWindow {
    fn from(w: QuotaWindowView) -> Self {
        Self {
            label: w.label,
            used_percent: w.used_percent,
            resets_at: w.resets_at,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiQuotaAccount {
    pub source_label: String,
    pub account_id: String,
    pub driver: String,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub windows: Vec<FfiQuotaWindow>,
}

impl From<QuotaAccountView> for FfiQuotaAccount {
    fn from(a: QuotaAccountView) -> Self {
        Self {
            source_label: a.source_label,
            account_id: a.account_id,
            driver: a.driver,
            email: a.email,
            plan: a.plan,
            windows: a.windows.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiHostTelemetry {
    pub read_at: String,
    pub cpu_percent: f64,
    pub rss_bytes: u64,
    pub process_count: u32,
}

impl From<HostResourceTelemetryView> for FfiHostTelemetry {
    fn from(t: HostResourceTelemetryView) -> Self {
        Self {
            read_at: t.read_at,
            cpu_percent: t.cpu_percent,
            rss_bytes: t.rss_bytes,
            process_count: t.process_count,
        }
    }
}

#[derive(Debug, Clone, Copy, uniffi::Enum)]
pub enum FfiDiffLineKind {
    Context,
    Added,
    Removed,
}

impl From<DiffLineKind> for FfiDiffLineKind {
    fn from(k: DiffLineKind) -> Self {
        match k {
            DiffLineKind::Context => Self::Context,
            DiffLineKind::Added => Self::Added,
            DiffLineKind::Removed => Self::Removed,
        }
    }
}

impl From<FfiDiffLineKind> for DiffLineKind {
    fn from(k: FfiDiffLineKind) -> Self {
        match k {
            FfiDiffLineKind::Context => Self::Context,
            FfiDiffLineKind::Added => Self::Added,
            FfiDiffLineKind::Removed => Self::Removed,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiDiffLine {
    pub kind: FfiDiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub text: String,
}

impl From<DiffLine> for FfiDiffLine {
    fn from(l: DiffLine) -> Self {
        Self {
            kind: l.kind.into(),
            old_line: l.old_line,
            new_line: l.new_line,
            text: l.text,
        }
    }
}

impl From<FfiDiffLine> for DiffLine {
    fn from(l: FfiDiffLine) -> Self {
        Self {
            kind: l.kind.into(),
            old_line: l.old_line,
            new_line: l.new_line,
            text: l.text,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum FfiAlignedDiffCellKind {
    Context,
    Removed,
    Added,
    Empty,
    WhitespaceMuted,
}

impl From<AlignedDiffCellKind> for FfiAlignedDiffCellKind {
    fn from(k: AlignedDiffCellKind) -> Self {
        match k {
            AlignedDiffCellKind::Context => Self::Context,
            AlignedDiffCellKind::Removed => Self::Removed,
            AlignedDiffCellKind::Added => Self::Added,
            AlignedDiffCellKind::Empty => Self::Empty,
            AlignedDiffCellKind::WhitespaceMuted => Self::WhitespaceMuted,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct FfiDiffInlineSpan {
    pub start_utf16: u32,
    pub len_utf16: u32,
    pub changed: bool,
}

impl From<DiffInlineSpan> for FfiDiffInlineSpan {
    fn from(s: DiffInlineSpan) -> Self {
        Self {
            start_utf16: s.start_utf16,
            len_utf16: s.len_utf16,
            changed: s.changed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiAlignedDiffCell {
    pub line_number: Option<u32>,
    pub text: String,
    pub kind: FfiAlignedDiffCellKind,
    pub source_index: Option<u32>,
    pub inline_spans: Vec<FfiDiffInlineSpan>,
}

impl From<AlignedDiffCell> for FfiAlignedDiffCell {
    fn from(c: AlignedDiffCell) -> Self {
        Self {
            line_number: c.line_number,
            text: c.text,
            kind: c.kind.into(),
            source_index: c.source_index,
            inline_spans: c.inline_spans.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiAlignedDiffRow {
    pub left: FfiAlignedDiffCell,
    pub right: FfiAlignedDiffCell,
}

impl From<AlignedDiffRow> for FfiAlignedDiffRow {
    fn from(r: AlignedDiffRow) -> Self {
        Self {
            left: r.left.into(),
            right: r.right.into(),
        }
    }
}

#[uniffi::export]
pub fn align_diff_hunk(lines: Vec<FfiDiffLine>, hide_whitespace: bool) -> Vec<FfiAlignedDiffRow> {
    let raw: Vec<DiffLine> = lines.into_iter().map(Into::into).collect();
    zxcz_render::align_diff_hunk(&raw, hide_whitespace)
        .into_iter()
        .map(Into::into)
        .collect()
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiDiffHunk {
    pub header: String,
    pub old_start: u32,
    pub new_start: u32,
    pub lines: Vec<FfiDiffLine>,
}

impl From<DiffHunk> for FfiDiffHunk {
    fn from(h: DiffHunk) -> Self {
        Self {
            header: h.header,
            old_start: h.old_start,
            new_start: h.new_start,
            lines: h.lines.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiDiffRepository {
    pub id: String,
    pub name: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiDiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub hunks: Vec<FfiDiffHunk>,
    #[uniffi(default = None)]
    pub repository: Option<FfiDiffRepository>,
}

impl From<DiffFile> for FfiDiffFile {
    fn from(f: DiffFile) -> Self {
        Self {
            path: f.path,
            old_path: f.old_path,
            additions: f.additions,
            deletions: f.deletions,
            is_binary: f.is_binary,
            hunks: f.hunks.into_iter().map(Into::into).collect(),
            repository: None,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiParsedDiff {
    pub files: Vec<FfiDiffFile>,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub truncated: bool,
}

impl From<ParsedDiff> for FfiParsedDiff {
    fn from(d: ParsedDiff) -> Self {
        Self {
            files: d.files.into_iter().map(Into::into).collect(),
            total_additions: d.total_additions,
            total_deletions: d.total_deletions,
            truncated: d.truncated,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiOptimizationProposal {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub disposition: String,
    pub priority: Option<u32>,
    pub revision: u64,
    pub updated_at: String,
    pub latest_source_kind: Option<String>,
}

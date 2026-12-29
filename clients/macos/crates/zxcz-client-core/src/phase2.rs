use zxcz_render::{DiffFile, DiffHunk, DiffLine, DiffLineKind, ParsedDiff, RenderedBlock, StyledSpan};
use zxcz_sync::{
    HostResourceTelemetryView, ProviderCatalogEntry, ProviderModelOptionChoice, ProviderModelView,
    QuotaAccountView, QuotaWindowView,
};

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiStyledSpan {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strikethrough: bool,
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
            link_url: s.link_url,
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
        spans: Vec<FfiStyledSpan>,
    },
    ListItem {
        ordered_index: Option<u32>,
        spans: Vec<FfiStyledSpan>,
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
            RenderedBlock::Quote { spans } => Self::Quote {
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::ListItem {
                ordered_index,
                spans,
            } => Self::ListItem {
                ordered_index,
                spans: spans.into_iter().map(Into::into).collect(),
            },
            RenderedBlock::ThematicBreak => Self::ThematicBreak,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProviderModelOptionChoice {
    pub id: String,
    pub label: String,
}

impl From<ProviderModelOptionChoice> for FfiProviderModelOptionChoice {
    fn from(c: ProviderModelOptionChoice) -> Self {
        Self {
            id: c.id,
            label: c.label,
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
}

impl From<ProviderModelView> for FfiProviderModel {
    fn from(m: ProviderModelView) -> Self {
        Self {
            slug: m.slug,
            name: m.name,
            reasoning_option_id: m.reasoning_option_id,
            reasoning_options: m.reasoning_options.into_iter().map(Into::into).collect(),
            excluded_reasoning_option_ids: m.excluded_reasoning_option_ids,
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

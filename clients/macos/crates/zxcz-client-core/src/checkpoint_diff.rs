use serde_json::Value;
use zxcz_render::parse_unified_diff;

use crate::{CoreError, FfiDiffFile, FfiDiffRepository, FfiParsedDiff};

pub(crate) fn parse(result: &Value) -> Result<FfiParsedDiff, CoreError> {
    let invalid = || CoreError::Sync { message: "Invalid checkpoint diff response.".into() };
    let root = result["diff"].as_str().ok_or_else(invalid)?;
    let mut parsed = FfiParsedDiff::from(parse_unified_diff(root));
    if let Some(repositories) = result.get("repositories") {
        for entry in repositories.as_array().ok_or_else(invalid)? {
            let patch = entry["diff"].as_str().ok_or_else(invalid)?;
            if patch.trim().is_empty() { continue; }
            let required = |field: &str| {
                entry[field].as_str().filter(|value| !value.trim().is_empty()).ok_or_else(invalid)
            };
            let repository = FfiDiffRepository {
                id: required("repositoryPath")?.into(),
                name: required("name")?.into(),
                relative_path: entry["relativePath"].as_str().ok_or_else(invalid)?.into(),
            };
            let section = parse_unified_diff(patch);
            parsed.total_additions += section.total_additions;
            parsed.total_deletions += section.total_deletions;
            parsed.truncated |= section.truncated;
            parsed.files.extend(section.files.into_iter().map(|file| FfiDiffFile {
                repository: Some(repository.clone()),
                ..file.into()
            }));
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn patch(value: &str) -> String {
        format!("diff --git a/src/shared.rs b/src/shared.rs\n--- a/src/shared.rs\n+++ b/src/shared.rs\n@@ -1 +1 @@\n-old\n+{value}\n")
    }

    fn repository(id: &str, path: &str, diff: &str) -> Value {
        json!({ "repositoryPath": id, "name": "shared", "relativePath": path, "diff": diff })
    }

    #[test]
    fn identical_paths_have_distinct_scopes_and_patch_contents_in_server_order() {
        let value = json!({ "diff": patch("root"), "repositories": [
            repository("/fixture/parent", "../parent", &(patch("parent") + "\n[truncated]")),
            repository("/fixture/empty", "empty", " "),
            repository("/fixture/nested", "nested", &patch("nested")),
        ]});
        let result = parse(&value).unwrap();
        let rows: Vec<_> = result.files.iter().map(|file| (
            file.repository.as_ref().map(|r| (&*r.id, &*r.name, &*r.relative_path)),
            file.path.as_str(), file.hunks[0].lines[1].text.as_str(),
        )).collect();
        assert_eq!(rows, [
            (None, "src/shared.rs", "root"),
            (Some(("/fixture/parent", "shared", "../parent")), "src/shared.rs", "parent"),
            (Some(("/fixture/nested", "shared", "nested")), "src/shared.rs", "nested"),
        ]);
        assert_eq!((result.total_additions, result.total_deletions, result.truncated), (3, 3, true));
    }

    #[test]
    fn retains_byte_distinct_git_paths_in_each_repository() {
        let patch = include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/git_paths_patch.rs"
        ));
        let result = parse(&json!({"diff": "", "repositories": [
            repository("/fixture/one", "one", patch),
            repository("/fixture/two", "two", patch),
        ]})).unwrap();
        let paths = ["cafe\u{301}", "caf\u{e9}", "note", "note ", "quote\"\\\t "];
        let expected: Vec<_> = ["/fixture/one", "/fixture/two"].into_iter()
            .flat_map(|repo| paths.map(|path| (repo, path))).collect();
        let actual: Vec<_> = result.files.iter()
            .map(|file| (file.repository.as_ref().unwrap().id.as_str(), file.path.as_str()))
            .collect();
        assert_eq!(actual, expected);
        let keys: std::collections::HashSet<_> = actual.into_iter().collect();
        assert_eq!(keys.len(), 10);
        assert_eq!((result.total_additions, result.total_deletions, result.truncated), (10, 10, false));
        for file in &result.files {
            assert_eq!((file.additions, file.deletions, file.hunks.len()), (1, 1, 1));
            assert_eq!(file.hunks[0].lines.len(), 3);
        }
    }

    #[test]
    fn legacy_root_repository_only_and_marker_only_results_keep_their_meaning() {
        let root = parse(&json!({"diff": patch("root")})).unwrap();
        assert_eq!(root.files.len(), 1);
        assert!(root.files[0].repository.is_none() && !root.truncated);

        let repo = repository("/fixture/worktree", "", &patch("tracked"));
        let result = parse(&json!({"diff": "", "repositories": [repo]})).unwrap();
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].repository.as_ref().unwrap().id, "/fixture/worktree");
        assert_eq!((result.total_additions, result.total_deletions), (1, 1));

        let clamped = repository("/fixture/nested", "nested", "\n\n[truncated]");
        let result = parse(&json!({"diff": "", "repositories": [clamped]})).unwrap();
        assert!(result.files.is_empty() && result.truncated);
        let incomplete = json!({"diff": patch("valid root"), "repositories": [{"diff": patch("no owner")}]});
        assert!(matches!(parse(&incomplete), Err(CoreError::Sync { .. })));
    }
}

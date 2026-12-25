import Foundation

@inline(__always)
func check(_ cond: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !cond() {
        fputs("FAIL \(file):\(line): \(message)\n", stderr)
        exit(1)
    }
}

// 1. Profile ID validation
check(ProfileRoamingHelpers.isValidProfileId("personal"), "personal should be valid")
check(ProfileRoamingHelpers.isValidProfileId("work_team-1"), "work_team-1 should be valid")
check(ProfileRoamingHelpers.isValidProfileId(String(repeating: "a", count: 32)), "32-char slug should be valid")
check(!ProfileRoamingHelpers.isValidProfileId(String(repeating: "a", count: 33)), "33-char slug should fail")
check(!ProfileRoamingHelpers.isValidProfileId("Work"), "uppercase profile ID should fail")
check(!ProfileRoamingHelpers.isValidProfileId("-work"), "leading dash profile ID should fail")
check(!ProfileRoamingHelpers.isValidProfileId(""), "empty profile ID should fail")

// 2. Entry slug & reserved MCP slug detection
check(ProfileRoamingHelpers.isValidEntrySlug("release-check_1"), "valid entry slug")
check(!ProfileRoamingHelpers.isValidEntrySlug("Release-Check"), "uppercase entry slug should fail")
check(ProfileRoamingHelpers.isReservedMcpSlug("workspace"), "workspace is reserved")
check(ProfileRoamingHelpers.isReservedMcpSlug("workspace-direct"), "workspace-direct is reserved")
check(ProfileRoamingHelpers.isReservedMcpSlug("workspace-session-2"), "workspace-session-2 is reserved")
check(ProfileRoamingHelpers.isReservedMcpSlug("t3-code-session"), "t3-code-session is reserved")
check(!ProfileRoamingHelpers.isReservedMcpSlug("docs-mcp"), "docs-mcp is allowed")
check(!ProfileRoamingHelpers.isReservedMcpSlug("workspace-helper"), "workspace-helper is allowed")

// 3. Env var list parsing
check(ProfileRoamingHelpers.parseEnvVarList("") == [], "empty env var list returns empty array")
check(
    ProfileRoamingHelpers.parseEnvVarList("DOCS_TOKEN, API_KEY\nDOCS_TOKEN") == ["DOCS_TOKEN", "API_KEY"],
    "env var list should split on commas/whitespace and deduplicate preserving order"
)
check(ProfileRoamingHelpers.parseEnvVarList("docs_token") == nil, "lowercase env var should fail")
check(ProfileRoamingHelpers.parseEnvVarList("1BAD_VAR") == nil, "digit-leading env var should fail")
check(
    ProfileRoamingHelpers.parseEnvVarList("A, B, C, D, E, F, G, H, I") == nil,
    "more than 8 env vars should fail"
)
check(
    ProfileRoamingHelpers.parseEnvVarList("A, B, C, D, E, F, G, H")?.count == 8,
    "exactly 8 env vars should pass"
)

// 4. Non-secret MCP URL validation
check(ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/sse"), "HTTPS URL should pass")
check(ProfileRoamingHelpers.isValidNonSecretMcpUrl("http://127.0.0.1:8080/mcp"), "loopback IPv4 HTTP should pass")
check(ProfileRoamingHelpers.isValidNonSecretMcpUrl("http://localhost:3000/v1"), "localhost HTTP should pass")
check(ProfileRoamingHelpers.isValidNonSecretMcpUrl("http://[::1]:8080/mcp"), "loopback IPv6 HTTP should pass")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("http://mcp.example.com/sse"), "non-loopback HTTP should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://user:pass@mcp.example.com/sse"), "userinfo URL should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/sse?key=1"), "query string URL should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/sse#frag"), "fragment URL should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/a/../b"), "dot segment URL should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/%2e%2e/secret"), "percent-encoded dot segment should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/sk-1234567890abcdef"), "OpenAI-style key in path should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/ghp_abcdefghijklm"), "GitHub PAT in path should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl("https://mcp.example.com/%ZZ"), "malformed percent escape should fail")
check(!ProfileRoamingHelpers.isValidNonSecretMcpUrl(" https://mcp.example.com/sse "), "untrimmed URL should fail")

// 5. Personal AGENTS.md [until:YYYY-MM-DD] UTC expiry parsing & UTF-8 budget
let utc2026Dec31EndMs: Int64 = 1_798_761_599_999 // 2026-12-31T23:59:59.999Z
let utc2027Jan01StartMs: Int64 = 1_798_761_600_000 // 2027-01-01T00:00:00.000Z

let sample = """
- Always answer concisely.\r
\r
- [until:2026-12-31] Use Codex priority mode.\r
- [UNTIL:2024-02-29] Leap day expired rule.\r
- [until:2025-02-29] Invalid date is ignored.
"""

let beforeMidnight = ProfileRoamingHelpers.parsePersonalInstructions(sample, nowUtcMs: utc2026Dec31EndMs)
check(beforeMidnight.expiredCount == 1, "Only 2024-02-29 should be expired at 2026-12-31T23:59:59.999Z")
check(beforeMidnight.lines[2].expiresOn == "2026-12-31" && !beforeMidnight.lines[2].expired, "2026-12-31 line should still be active at 23:59:59.999Z")
check(beforeMidnight.lines[3].expiresOn == "2024-02-29" && beforeMidnight.lines[3].expired, "2024-02-29 leap day should be expired")
check(beforeMidnight.lines[4].expiresOn == nil && !beforeMidnight.lines[4].expired, "Invalid calendar date 2025-02-29 should be ignored")

let atMidnight = ProfileRoamingHelpers.parsePersonalInstructions(sample, nowUtcMs: utc2027Jan01StartMs)
check(atMidnight.expiredCount == 2, "Both 2026-12-31 and 2024-02-29 should be expired at 2027-01-01T00:00:00.000Z")
check(
    atMidnight.activeText == "- Always answer concisely.\n\n- [until:2025-02-29] Invalid date is ignored.",
    "Active text should omit expired lines and collapse redundant blank lines"
)

// UTF-8 byte budget (each CJK char is 3 bytes in UTF-8)
let cjk1200 = String(repeating: "中", count: 1200) // 3600 bytes
check(ProfileRoamingHelpers.utf8ByteCount(cjk1200) == 3600, "1200 CJK chars should be 3600 UTF-8 bytes")
check(ProfileRoamingHelpers.isValidPersonalInstructions(cjk1200), "3600 UTF-8 bytes should pass")
check(!ProfileRoamingHelpers.isValidPersonalInstructions(cjk1200 + "a"), "3601 UTF-8 bytes should fail")
check(!ProfileRoamingHelpers.isValidPersonalInstructions("hello\0world"), "NUL byte should fail")

// 6. MCP config snippet
let snippet = ProfileRoamingHelpers.mcpTemplateConfigSnippet(
    slug: "docs-mcp",
    transport: "http",
    url: "https://mcp.example.com/sse"
)
check(snippet.contains("\"docs-mcp\""), "snippet should contain slug")
check(snippet.contains("\"https://mcp.example.com/sse\""), "snippet should preserve unescaped URL")

// 7. Push failure formatting
check(
    ProfileRoamingHelpers.formatPushFailure(
        reason: "target_has_local_edits",
        targetRevision: 4,
        message: nil,
        peerLabel: "Seattle"
    ) == "Seattle has local edits at rev 4. Confirm to replace them.",
    "target_has_local_edits should include target revision"
)
check(
    ProfileRoamingHelpers.formatPushFailure(
        reason: "insufficient_access",
        targetRevision: nil,
        message: nil,
        peerLabel: "Seattle"
    ) == "Pushing roaming bundles requires a full-access link to Seattle.",
    "insufficient_access should explain full-access requirement"
)
check(
    ProfileRoamingHelpers.formatPushFailure(
        reason: "rejected",
        targetRevision: nil,
        message: "Server refused push.",
        peerLabel: "Seattle"
    ) == "Server refused push.",
    "rejected should surface server message when present"
)

// 8. Unsupported server detection
check(
    ProfileRoamingHelpers.isUnsupportedProfileRoamingError("Unknown RPC method: profileRoaming.get"),
    "Unknown RPC method should be recognized as unsupported"
)
check(
    !ProfileRoamingHelpers.isUnsupportedProfileRoamingError("Personal instructions must not contain credentials."),
    "Credential rejection should not be treated as unsupported"
)

print("ProfileRoamingHelpers tests passed.")

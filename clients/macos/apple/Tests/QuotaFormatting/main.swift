import Foundation

private func check(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !condition() {
        fputs("FAIL \(file):\(line): \(message)\n", stderr)
        exit(1)
    }
}

private func testCompactPlanLabels() {
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Business Subscription") == "Team",
          "Business subscription should map to Team")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Business Premium Subscription") == "Team Pro",
          "Business premium subscription should map to Team Pro")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Plus Subscription") == "Plus",
          "Plus subscription should map to Plus")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Pro 200 Subscription") == "Pro 200",
          "Pro 200 subscription should map to Pro 200")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Pro 100 Subscription") == "Pro 100",
          "Pro 100 subscription should map to Pro 100")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Pro 500 Subscription") == "Pro 500",
          "Pro 500 subscription should map to Pro 500")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Enterprise Subscription") == "Enterprise",
          "Enterprise subscription should map to Enterprise")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Edu Subscription") == "Edu",
          "Edu subscription should map to Edu")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Free Subscription") == "Free",
          "Free subscription should map to Free")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Go Subscription") == "Go",
          "Go subscription should map to Go")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Subscription") == "ChatGPT",
          "Generic ChatGPT subscription should map to ChatGPT")
    check(QuotaPlanLabelFormatter.compactLabel("Claude Subscription") == "Claude",
          "Claude subscription should map to Claude")
    check(QuotaPlanLabelFormatter.compactLabel("Max") == "Max",
          "Already-short plan labels like Max should stay unchanged")
    check(QuotaPlanLabelFormatter.compactLabel("Ultra") == "Ultra",
          "Already-short plan labels like Ultra should stay unchanged")
    check(QuotaPlanLabelFormatter.compactLabel("team") == "Team",
          "Raw lowercase team slug should map to Team")
    check(QuotaPlanLabelFormatter.compactLabel("self_serve_business_usage_based") == "Team",
          "Raw self_serve_business_usage_based slug should map to Team")
    check(QuotaPlanLabelFormatter.compactLabel("ChatGPT Custom Tier Subscription") == "Custom Tier",
          "Fallback should strip ChatGPT prefix and Subscription suffix")
    check(QuotaPlanLabelFormatter.compactLabel("   ") == "",
          "Whitespace-only input should return empty string")
}

private func testRemainingPercent() {
    check(QuotaPlanLabelFormatter.remainingPercent(from: 0) == 100, "0% used -> 100% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: 37.4) == 63, "37.4% used -> 63% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: 37.6) == 62, "37.6% used -> 62% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: 100) == 0, "100% used -> 0% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: -5) == 100, "negative used clamps to 100% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: 120) == 0, ">100 used clamps to 0% left")
    check(QuotaPlanLabelFormatter.remainingPercent(from: .nan) == 0, "NaN returns 0")
}

private func testCompactDriverLabels() {
    check(QuotaPlanLabelFormatter.compactDriverLabel("antigravity") == "Antigravity", "antigravity -> Antigravity")
    check(QuotaPlanLabelFormatter.compactDriverLabel("codex") == "Codex", "codex -> Codex")
    check(QuotaPlanLabelFormatter.compactDriverLabel("claudeAgent") == "Claude", "claudeAgent -> Claude")
    check(QuotaPlanLabelFormatter.compactDriverLabel("cursor") == "Cursor", "cursor -> Cursor")
    check(QuotaPlanLabelFormatter.compactDriverLabel("grok") == "Grok", "grok -> Grok")
    check(QuotaPlanLabelFormatter.compactDriverLabel("custom") == "custom", "unknown driver preserved")
}

testCompactPlanLabels()
testCompactDriverLabels()
testRemainingPercent()
print("QuotaFormatting tests passed.")

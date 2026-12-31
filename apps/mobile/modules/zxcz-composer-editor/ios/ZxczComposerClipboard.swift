import UIKit

enum ZxczComposerClipboard {
  static let fragmentType = "de.zxcz.context-fragment"
  static let legacyFragmentType = "app.t3.context-fragment"
  static let contextFragmentExpirationSeconds: TimeInterval = 300

  // Pasted thread links become chips in JS; packages/shared/src/threadLinks.ts parses them.
  static func hasThreadLink(_ text: String) -> Bool {
    text.contains("workspace-thread://v2/") ||
      text.contains("t3-thread://v2/") ||
      text.contains("zxcz-code://threads/") ||
      text.contains("https://app.t3.codes/threads/")
  }

  static func write(text: String, fragment: String) {
    var items: [String: Any] = ["public.utf8-plain-text": text]
    if let data = fragment.data(using: .utf8),
       var payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let records = payload["records"] as? [[String: Any]] {
      var selected = records.filter { record in
        guard let id = record["contextId"] as? String else { return false }
        return text.contains("/\(id))")
      }
      let screenshots = Set(selected.compactMap { $0["screenshotContextId"] as? String })
      selected.append(contentsOf: records.filter { screenshots.contains($0["contextId"] as? String ?? "") && !text.contains("/\($0["contextId"] as? String ?? ""))") })
      payload["records"] = selected
      if !selected.isEmpty, let encoded = try? JSONSerialization.data(withJSONObject: payload), let raw = String(data: encoded, encoding: .utf8) {
        let attribute = raw.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        let escaped = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
        items[fragmentType] = encoded
        items["public.html"] = Data("<pre data-t3-context-fragment=\"\(attribute)\">\(escaped)</pre>".utf8)
      }
    }
    if items[fragmentType] != nil {
      // Keep internal context fragments off Universal Clipboard and auto-expire them.
      UIPasteboard.general.setItems(
        [items],
        options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(Self.contextFragmentExpirationSeconds),
        ]
      )
    } else {
      UIPasteboard.general.items = [items]
    }
  }

  static func read() -> [String: String] {
    let board = UIPasteboard.general
    let fragment = [fragmentType, legacyFragmentType]
      .lazy
      .compactMap { board.data(forPasteboardType: $0) }
      .compactMap { String(data: $0, encoding: .utf8) }
      .first { !$0.isEmpty } ?? ""
    return [
      "text": board.string ?? "",
      "fragment": fragment,
      "html": board.data(forPasteboardType: "public.html").flatMap { String(data: $0, encoding: .utf8) } ?? "",
    ]
  }
}

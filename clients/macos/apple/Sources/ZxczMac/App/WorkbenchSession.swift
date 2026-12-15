import SwiftUI

enum WorkbenchSession: String, CaseIterable, Identifiable {
    case primary, secondary
    var id: Self { self }

    enum Status: String {
        case waiting = "Waiting", notLive = "Not Live"
        case attention = "Needs Attention", active = "Active Run", ready = "Ready"

        var canAct: Bool {
            switch self {
            case .waiting, .notLive: return false
            case .attention, .active, .ready: return true
            }
        }
    }

    struct Summary {
        let status: Status
        let rawTitle: String?

        var title: String? {
            guard let rawTitle else { return nil }
            let line = rawTitle.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return line.isEmpty ? nil : line
        }
    }
}

struct CompactSessionPicker: View {
    @Binding var selection: WorkbenchSession
    let primary, secondary: WorkbenchSession.Summary

    var body: some View {
        Picker("Visible session", selection: $selection) {
            ForEach(WorkbenchSession.allCases) { lane in
                let summary = lane == .primary ? primary : secondary
                let name = summary.title ?? "Conversation"
                let number = lane == .primary ? 1 : 2
                Text(verbatim: "\(number) · \(summary.status.rawValue) · \(name)")
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityLabel(Text("Session \(number), \(summary.status.rawValue), \(name)"))
                    .help(Text(verbatim: name))
                    .tag(lane)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .padding(10)
        .frame(maxWidth: .infinity)
        .background(.bar)
    }
}

import AppKit
import Foundation
import SwiftUI

struct PendingImageAttachment: Identifiable, Equatable {
    let id: String
    let name: String
    let mimeType: String
    let data: Data

    var sizeBytes: Int { data.count }

    var dataUrl: String {
        "data:\(mimeType);base64,\(data.base64EncodedString())"
    }

    var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file)
    }

    static func fromFileURL(_ url: URL) -> PendingImageAttachment? {
        guard let data = try? Data(contentsOf: url), !data.isEmpty, data.count <= 10 * 1024 * 1024 else {
            return nil
        }
        let ext = url.pathExtension.lowercased()
        let mime: String
        switch ext {
        case "png": mime = "image/png"
        case "jpg", "jpeg": mime = "image/jpeg"
        case "webp": mime = "image/webp"
        case "gif": mime = "image/gif"
        default: return nil
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return PendingImageAttachment(id: "img_\(cleanId)", name: url.lastPathComponent, mimeType: mime, data: data)
    }

    static func fromPasteboardImage(_ image: NSImage) -> PendingImageAttachment? {
        guard let tiff = image.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]),
              png.count <= 10 * 1024 * 1024 else {
            return nil
        }
        let cleanId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        return PendingImageAttachment(
            id: "img_\(cleanId)",
            name: "pasted-\(cleanId.prefix(6)).png",
            mimeType: "image/png",
            data: png
        )
    }
}

struct GitRefItem: Identifiable, Hashable, Sendable {
    var id: String { name }
    let name: String
    let current: Bool
    let isDefault: Bool
    let isRemote: Bool
}

struct SlashCommandOption: Identifiable, Hashable, Sendable {
    enum Kind: String, Sendable {
        case builtIn
        case providerCommand
        case skill
    }
    let id: String
    let command: String       // without leading "/"
    let description: String
    let kind: Kind
    let providerName: String?

    var displayLabel: String { "/\(command)" }
}

struct LiveDiffPreviewResult: Sendable {
    let parsed: FfiParsedDiff
    let baseRef: String?
    let headRef: String?
    let title: String
    let truncated: Bool
}

enum ChangesSourceMode: String, CaseIterable, Identifiable {
    case workingTree = "working-tree"
    case branchRange = "branch-range"
    case checkpoint = "checkpoint"

    var id: Self { self }

    var label: String {
        switch self {
        case .workingTree: return "Working Tree"
        case .branchRange: return "Branch"
        case .checkpoint: return "Checkpoint"
        }
    }
}

enum ReasoningEffortLevel: String, CaseIterable, Identifiable {
    case auto = ""
    case low = "low"
    case medium = "medium"
    case high = "high"
    case xhigh = "xhigh"

    var id: Self { self }

    var label: String {
        switch self {
        case .auto: return "Auto"
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        case .xhigh: return "Max"
        }
    }
}

extension ClientStore {
    // MARK: - Generic RPC Bridge

    func callRpc(_ method: String, payload: [String: Any] = [:]) async throws -> [String: Any] {
        guard let env = activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to a server."])
        }
        let payloadData = try JSONSerialization.data(withJSONObject: payload, options: [])
        let payloadJson = String(data: payloadData, encoding: .utf8) ?? "{}"
        let core = self.core
        let raw: String = try await Task.detached(priority: .userInitiated) {
            try core.callRpcJson(environmentId: env, method: method, payloadJson: payloadJson)
        }.value
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return obj
    }

    // MARK: - Project CRUD

    func createProject(title: String, workspaceRoot: String, createIfMissing: Bool) async throws {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRoot = workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty, !trimmedRoot.isEmpty else {
            throw NSError(domain: "ZxczMac", code: 2, userInfo: [NSLocalizedDescriptionKey: "Project title and workspace path are required."])
        }
        let projectId = "proj:\(UUID().uuidString.lowercased())"
        let commandId = "cmd:\(UUID().uuidString.lowercased())"
        _ = try await callRpc("projects.mutate", payload: [
            "type": "project.create",
            "commandId": commandId,
            "projectId": projectId,
            "title": trimmedTitle,
            "workspaceRoot": trimmedRoot,
            "createWorkspaceRootIfMissing": createIfMissing,
        ])
    }

    func createNewProject(name: String) async throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NSError(domain: "ZxczMac", code: 2, userInfo: [NSLocalizedDescriptionKey: "Project name is required."])
        }
        _ = try await callRpc("projects.createNew", payload: ["name": trimmed])
    }

    func updateProject(projectId: String, title: String? = nil, pinned: Bool? = nil, archived: Bool? = nil) async throws {
        var payload: [String: Any] = [
            "type": "project.update",
            "commandId": "cmd:\(UUID().uuidString.lowercased())",
            "projectId": projectId,
        ]
        if let title { payload["title"] = title.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let pinned { payload["pinned"] = pinned }
        if let archived { payload["archived"] = archived }
        _ = try await callRpc("projects.mutate", payload: payload)
    }

    func deleteProject(projectId: String, force: Bool = true) async throws {
        _ = try await callRpc("projects.mutate", payload: [
            "type": "project.delete",
            "commandId": "cmd:\(UUID().uuidString.lowercased())",
            "projectId": projectId,
            "force": force,
        ])
    }

    // MARK: - Thread CRUD & Runtime/Effort

    func renameThread(_ threadId: String, title: String) async throws {
        guard let env = activeProfile?.environmentId else { return }
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.renameThread(environmentId: env, threadId: threadId, title: title)
        }.value
    }

    func deleteThread(_ threadId: String) async throws {
        guard let env = activeProfile?.environmentId else { return }
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.deleteThread(environmentId: env, threadId: threadId)
        }.value
        if selectedThreadId == threadId {
            selectThread(nil)
        }
        if secondaryThreadId == threadId {
            selectSecondaryThread(nil)
        }
    }

    func setActiveThreadRuntimeMode(_ mode: String) {
        guard let tid = selectedThreadId else { return }
        let core = self.core
        Task.detached(priority: .userInitiated) {
            try? core.setThreadRuntimeMode(threadId: tid, runtimeMode: mode)
        }
    }

    func setActiveThreadModelWithEffort(
        providerInstanceId: String,
        driver: String,
        model: String,
        reasoningEffort: ReasoningEffortLevel
    ) {
        guard let env = activeProfile?.environmentId, let tid = selectedThreadId else { return }
        let core = self.core
        let effort: String? = reasoningEffort == .auto ? nil : reasoningEffort.rawValue
        Task.detached(priority: .userInitiated) {
            try? core.setThreadModelWithEffort(
                environmentId: env,
                threadId: tid,
                providerInstanceId: providerInstanceId,
                driver: driver,
                model: model,
                reasoningEffort: effort
            )
        }
    }

    // MARK: - Rich Message Dispatch (Attachments + Queue/Steer)

    func sendRichMessage(
        threadId: String,
        text: String,
        images: [PendingImageAttachment],
        dispatchMode: String,
        targetRunId: String?
    ) async throws {
        guard let env = activeProfile?.environmentId else {
            throw NSError(domain: "ZxczMac", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected."])
        }
        let messageId = "msg:\(UUID().uuidString.lowercased())"
        var persistedAttachments: [[String: Any]] = []

        if !images.isEmpty {
            let uploadPayload: [[String: Any]] = images.map { img in
                [
                    "id": img.id,
                    "type": "image",
                    "name": img.name,
                    "mimeType": img.mimeType,
                    "sizeBytes": img.sizeBytes,
                    "dataUrl": img.dataUrl,
                ]
            }
            let res = try await callRpc("assets.persistChatAttachments", payload: [
                "threadId": threadId,
                "messageId": messageId,
                "attachments": uploadPayload,
            ])
            if let list = res["attachments"] as? [[String: Any]] {
                persistedAttachments = list
            }
        }

        let attachData = try JSONSerialization.data(withJSONObject: persistedAttachments, options: [])
        let attachJson = String(data: attachData, encoding: .utf8) ?? "[]"
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.dispatchMessageJson(
                environmentId: env,
                threadId: threadId,
                messageId: messageId,
                text: text,
                attachmentsJson: attachJson,
                dispatchMode: dispatchMode,
                targetRunId: targetRunId
            )
        }.value
    }

    // MARK: - Workspace Files & Live Git Diff / Branches

    func workspaceRoot(for threadId: String?) -> String? {
        guard let threadId,
              let row = sidebar.threads.first(where: { $0.id == threadId }),
              let project = sidebar.projects.first(where: { $0.id == row.projectId }) else {
            return nil
        }
        return project.workspaceRoot.isEmpty ? nil : project.workspaceRoot
    }

    func threadBranch(for threadId: String?) -> String? {
        guard let threadId,
              let row = sidebar.threads.first(where: { $0.id == threadId }) else {
            return nil
        }
        return row.branch
    }

    func searchProjectFiles(cwd: String, query: String) async -> [String] {
        do {
            let res = try await callRpc("projects.searchEntries", payload: [
                "cwd": cwd,
                "query": query,
                "limit": 15,
            ])
            guard let entries = res["entries"] as? [[String: Any]] else { return [] }
            return entries.compactMap { $0["path"] as? String }
        } catch {
            return []
        }
    }

    func fetchLiveGitDiff(cwd: String, sourceKind: String) async throws -> LiveDiffPreviewResult {
        let res = try await callRpc("review.getDiffPreview", payload: [
            "cwd": cwd,
            "sourceKind": sourceKind,
        ])
        let sources = res["sources"] as? [[String: Any]] ?? []
        let chosen = sources.first(where: { ($0["kind"] as? String) == sourceKind }) ?? sources.first
        let rawDiff = (chosen?["diff"] as? String) ?? ""
        let baseRef = chosen?["baseRef"] as? String
        let headRef = chosen?["headRef"] as? String
        let title = (chosen?["title"] as? String) ?? (sourceKind == "branch-range" ? "Branch Changes" : "Working Tree")
        let truncated = (chosen?["truncated"] as? Bool) ?? false
        let core = self.core
        let parsed = await Task.detached(priority: .userInitiated) {
            core.parseUnifiedDiff(rawDiff: rawDiff)
        }.value
        return LiveDiffPreviewResult(
            parsed: parsed,
            baseRef: baseRef,
            headRef: headRef,
            title: title,
            truncated: truncated
        )
    }

    func fetchGitRefs(cwd: String) async -> [GitRefItem] {
        do {
            let res = try await callRpc("vcs.listRefs", payload: ["cwd": cwd])
            guard let refs = res["refs"] as? [[String: Any]] else { return [] }
            return refs.compactMap { item in
                guard let name = item["name"] as? String else { return nil }
                return GitRefItem(
                    name: name,
                    current: (item["current"] as? Bool) ?? false,
                    isDefault: (item["isDefault"] as? Bool) ?? false,
                    isRemote: (item["isRemote"] as? Bool) ?? false
                )
            }
        } catch {
            return []
        }
    }

    func switchGitRef(cwd: String, refName: String) async throws {
        _ = try await callRpc("vcs.switchRef", payload: [
            "cwd": cwd,
            "refName": refName,
        ])
    }

    func pullGit(cwd: String) async throws {
        _ = try await callRpc("vcs.pull", payload: ["cwd": cwd])
    }

    func respondUserInput(threadId: String, requestId: String, answer: String) async throws {
        guard let env = activeProfile?.environmentId else { return }
        let payload: [String: Any] = ["answer": answer]
        let data = try JSONSerialization.data(withJSONObject: payload, options: [])
        let answersJson = String(data: data, encoding: .utf8) ?? "{}"
        let core = self.core
        try await Task.detached(priority: .userInitiated) {
            try core.respondUserInputJson(
                environmentId: env,
                threadId: threadId,
                requestId: requestId,
                answersJson: answersJson
            )
        }.value
    }

    // MARK: - Provider Slash Commands & Skills (from server.getConfig)

    func fetchProviderSlashCommands() async -> [SlashCommandOption] {
        do {
            let res = try await callRpc("server.getConfig", payload: [:])
            let providers = res["providers"] as? [[String: Any]] ?? []
            var seen = Set<String>()
            var result: [SlashCommandOption] = []
            for p in providers {
                let pName = (p["displayName"] as? String) ?? (p["provider"] as? String)
                if let cmds = p["slashCommands"] as? [[String: Any]] {
                    for c in cmds {
                        guard let rawName = c["name"] as? String else { continue }
                        let name = rawName.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
                        guard !name.isEmpty, seen.insert("cmd:\(name.lowercased())").inserted else { continue }
                        let desc = (c["description"] as? String)
                            ?? ((c["input"] as? [String: Any])?["hint"] as? String)
                            ?? "Run provider command"
                        result.append(SlashCommandOption(
                            id: "provider:\(name)",
                            command: name,
                            description: desc,
                            kind: .providerCommand,
                            providerName: pName
                        ))
                    }
                }
                if let skills = p["skills"] as? [[String: Any]] {
                    for s in skills {
                        guard let rawName = s["name"] as? String else { continue }
                        let name = rawName.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
                        guard !name.isEmpty, seen.insert("skill:\(name.lowercased())").inserted else { continue }
                        let desc = (s["description"] as? String) ?? "Use skill"
                        result.append(SlashCommandOption(
                            id: "skill:\(name)",
                            command: name,
                            description: desc,
                            kind: .skill,
                            providerName: pName
                        ))
                    }
                }
            }
            return result
        } catch {
            return []
        }
    }
}

import AppKit
import CryptoKit
import Foundation
import Observation
import SwiftUI

struct MacAppReleaseInfo: Equatable, Sendable {
    let version: String
    let buildNumber: Int
    let tag: String
    let assetName: String
    let downloadUrl: URL
    let sha256: String?
    let ed25519Signature: String?
    let sizeBytes: Int64?
    let publishedAt: String?
    let notes: String
    let releasePageUrl: URL?

    init(
        version: String,
        buildNumber: Int,
        tag: String,
        assetName: String,
        downloadUrl: URL,
        sha256: String?,
        ed25519Signature: String? = nil,
        sizeBytes: Int64?,
        publishedAt: String?,
        notes: String,
        releasePageUrl: URL?
    ) {
        self.version = version
        self.buildNumber = buildNumber
        self.tag = tag
        self.assetName = assetName
        self.downloadUrl = downloadUrl
        self.sha256 = sha256
        self.ed25519Signature = ed25519Signature
        self.sizeBytes = sizeBytes
        self.publishedAt = publishedAt
        self.notes = notes
        self.releasePageUrl = releasePageUrl
    }

    var displayVersion: String {
        buildNumber > 0 ? "v\(version) (build \(buildNumber))" : "v\(version)"
    }
}

enum ReleaseSignatureVerification: Equatable, Sendable {
    case verified
    case skippedNoPinnedKey
    case missingSignature
    case invalidPublicKey
    case invalidSignature
}

enum AppUpdatePhase: Equatable {
    case idle
    case checking
    case upToDate
    case available(MacAppReleaseInfo)
    case downloading(MacAppReleaseInfo, progress: Double, receivedBytes: Int64, totalBytes: Int64)
    case verifying(MacAppReleaseInfo)
    case installing(MacAppReleaseInfo)
    case readyInFinder(MacAppReleaseInfo, extractedAppUrl: URL, reason: String)
    case failed(String)
}

/// Native macOS auto-updater backed by GitHub Releases (`macos-v*` tags built by `fork-macos-app.yml`).
/// Features:
/// - Automatic background check (rate-limited to every 6 hours) + on-demand check
/// - Prefers signed-checksum `macos-latest.json` manifest (falls back to release zip + `SHA256SUMS`)
/// - Streaming download with progress + strict SHA-256 verification via `CryptoKit`
/// - Atomic `.app` replacement (backup → swap → `lsregister -f` → relaunch) with rollback on error
@MainActor
@Observable
final class AppUpdater {
    static let shared = AppUpdater()

    var phase: AppUpdatePhase = .idle
    var showUpdateSheet: Bool = false
    var lastCheckedAt: Date?

    private let lastCheckKey = "mac.updater.lastCheckedEpoch"
    private var activeTask: Task<Void, Never>?
    private var activeOperationId = UUID()

    var currentVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.1.0"
    }

    var currentBuildNumber: Int {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
           let parsed = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        {
            return parsed
        }
        return 0
    }

    var currentDisplayVersion: String {
        currentBuildNumber > 0 ? "v\(currentVersion) (build \(currentBuildNumber))" : "v\(currentVersion)"
    }

    var availableRelease: MacAppReleaseInfo? {
        switch phase {
        case .available(let info),
             .downloading(let info, _, _, _),
             .verifying(let info),
             .installing(let info),
             .readyInFinder(let info, _, _):
            return info
        default:
            return nil
        }
    }

    private init() {
        let ts = UserDefaults.standard.double(forKey: lastCheckKey)
        if ts > 0 {
            lastCheckedAt = Date(timeIntervalSince1970: ts)
        }
    }

    func checkInBackgroundIfDue() {
        guard MacPreferences.shared.autoCheckAppUpdates else { return }
        if let last = lastCheckedAt, Date().timeIntervalSince(last) < 6 * 3600 {
            return
        }
        checkForUpdates(interactive: false)
    }

    func checkForUpdates(interactive: Bool) {
        if interactive {
            showUpdateSheet = true
        }
        switch phase {
        case .checking, .downloading, .verifying, .installing:
            return
        default:
            break
        }

        let repo = MacPreferences.shared.updateGitHubRepo
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isValidGitHubRepo(repo) else {
            if interactive {
                phase = .failed("Invalid GitHub repository format (expected owner/repo).")
            }
            return
        }

        let opId = UUID()
        activeOperationId = opId
        let localVersion = currentVersion
        let localBuild = currentBuildNumber
        phase = .checking
        activeTask?.cancel()
        activeTask = Task { [weak self] in
            guard let self else { return }
            do {
                let release = try await Self.fetchLatestMacRelease(repo: repo, localVersion: localVersion)
                guard self.activeOperationId == opId, !Task.isCancelled else { return }
                let now = Date()
                self.lastCheckedAt = now
                UserDefaults.standard.set(now.timeIntervalSince1970, forKey: self.lastCheckKey)

                guard let release else {
                    self.phase = .upToDate
                    return
                }
                if Self.isNewer(
                    remoteVersion: release.version,
                    remoteBuild: release.buildNumber,
                    thanLocalVersion: localVersion,
                    localBuild: localBuild
                ) {
                    self.phase = .available(release)
                } else {
                    self.phase = .upToDate
                }
            } catch is CancellationError {
                guard self.activeOperationId == opId else { return }
                self.phase = .idle
            } catch {
                guard self.activeOperationId == opId else { return }
                if interactive {
                    self.phase = .failed(error.localizedDescription)
                } else {
                    self.phase = .idle
                }
            }
        }
    }

    func downloadAndInstall(_ release: MacAppReleaseInfo) {
        switch phase {
        case .downloading, .verifying, .installing:
            return
        default:
            break
        }

        guard Self.isTrustedGitHubHttpsUrl(release.downloadUrl) else {
            phase = .failed("Update blocked: untrusted download URL.")
            return
        }
        guard let expectedHash = Self.normalizedSha256(release.sha256) else {
            phase = .failed("Update blocked: release is missing a valid SHA-256 checksum.")
            return
        }

        let opId = UUID()
        activeOperationId = opId
        phase = .downloading(release, progress: 0, receivedBytes: 0, totalBytes: release.sizeBytes ?? 0)
        activeTask?.cancel()
        activeTask = Task { [weak self] in
            guard let self else { return }
            let stagingDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("zxczCode-update-\(UUID().uuidString)", isDirectory: true)
            var keepStagingDir = false
            defer {
                if !keepStagingDir {
                    try? FileManager.default.removeItem(at: stagingDir)
                }
            }
            do {
                guard let verifiedExpectedHash = Self.normalizedSha256(release.sha256),
                      verifiedExpectedHash == expectedHash else {
                    self.phase = .failed("Update blocked: release is missing a valid SHA-256 checksum.")
                    return
                }
                try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
                let zipUrl = stagingDir.appendingPathComponent("update.zip")

                let downloadedUrl = try await Self.downloadFile(
                    from: release.downloadUrl,
                    to: zipUrl
                ) { [weak self] received, expected in
                    Task { @MainActor in
                        guard let self, self.activeOperationId == opId else { return }
                        guard case .downloading = self.phase else { return }
                        let total = expected > 0 ? expected : (release.sizeBytes ?? 0)
                        let frac = total > 0 ? min(max(Double(received) / Double(total), 0), 1) : 0
                        self.phase = .downloading(release, progress: frac, receivedBytes: received, totalBytes: total)
                    }
                }

                guard self.activeOperationId == opId, !Task.isCancelled else { return }
                self.phase = .verifying(release)

                let actualHash = try await Task.detached(priority: .userInitiated) {
                    try Self.sha256Hex(of: downloadedUrl)
                }.value
                guard self.activeOperationId == opId, !Task.isCancelled else { return }
                guard actualHash == verifiedExpectedHash else {
                    self.phase = .failed("SHA-256 verification failed. Expected \(verifiedExpectedHash.prefix(12))…, got \(actualHash.prefix(12))…")
                    return
                }

                let pinnedPublicKey = Bundle.main.object(forInfoDictionaryKey: "ZxczUpdateEd25519PublicKey") as? String
                let signingPayload = Self.canonicalReleaseSigningPayload(
                    version: release.version,
                    buildNumber: release.buildNumber,
                    tag: release.tag,
                    sha256: actualHash
                )
                switch Self.verifyEd25519Signature(
                    payload: signingPayload,
                    signatureBase64: release.ed25519Signature,
                    publicKeyBase64: pinnedPublicKey
                ) {
                case .verified, .skippedNoPinnedKey:
                    break
                case .missingSignature:
                    self.phase = .failed("Update blocked: release is missing a required Ed25519 signature.")
                    return
                case .invalidPublicKey:
                    self.phase = .failed("Update blocked: configured Ed25519 signing key is invalid.")
                    return
                case .invalidSignature:
                    self.phase = .failed("Update blocked: Ed25519 signature verification failed.")
                    return
                }

                self.phase = .installing(release)
                let extractDir = stagingDir.appendingPathComponent("extracted", isDirectory: true)
                try FileManager.default.createDirectory(at: extractDir, withIntermediateDirectories: true)

                try await Task.detached(priority: .userInitiated) {
                    try Self.runProcess("/usr/bin/ditto", args: ["-xk", downloadedUrl.path, extractDir.path])
                }.value
                guard self.activeOperationId == opId, !Task.isCancelled else { return }

                let extractedApp = try Self.findExtractedAppBundle(in: extractDir)
                let symlinkVals = try extractedApp.resourceValues(forKeys: [.isSymbolicLinkKey])
                guard symlinkVals.isSymbolicLink != true else {
                    self.phase = .failed("Downloaded archive contains an invalid app bundle symlink.")
                    return
                }
                let expectedBundleId = Bundle.main.bundleIdentifier ?? "dev.zxcz.code.macos"
                let extractedBundleId = Bundle(url: extractedApp)?.bundleIdentifier
                guard extractedBundleId == expectedBundleId else {
                    self.phase = .failed("Downloaded app bundle identifier mismatch.")
                    return
                }
                try await Task.detached(priority: .userInitiated) {
                    try Self.runProcess("/usr/bin/codesign", args: ["--verify", "--deep", "--strict", extractedApp.path])
                }.value
                guard self.activeOperationId == opId, !Task.isCancelled else { return }

                _ = try? await Task.detached(priority: .utility) {
                    try Self.runProcess("/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", extractedApp.path])
                }.value
                guard self.activeOperationId == opId, !Task.isCancelled else { return }

                // Verify extracted binary exists and is executable
                let execUrl = extractedApp.appendingPathComponent("Contents/MacOS/ZxczMac")
                guard FileManager.default.isExecutableFile(atPath: execUrl.path) else {
                    self.phase = .failed("Downloaded archive does not contain a valid zxczCode.app executable.")
                    return
                }

                let currentBundleUrl = Bundle.main.bundleURL
                guard currentBundleUrl.pathExtension == "app",
                      !currentBundleUrl.path.contains("/AppTranslocation/"),
                      FileManager.default.isWritableFile(atPath: currentBundleUrl.deletingLastPathComponent().path)
                else {
                    keepStagingDir = true
                    self.phase = .readyInFinder(
                        release,
                        extractedAppUrl: extractedApp,
                        reason: "Current app location is read-only. Move the verified zxczCode.app to /Applications manually."
                    )
                    return
                }

                try Self.launchSwapHelperAndTerminate(
                    newApp: extractedApp,
                    targetApp: currentBundleUrl,
                    stagingDir: stagingDir
                )
                keepStagingDir = true
            } catch is CancellationError {
                guard self.activeOperationId == opId else { return }
                self.phase = .available(release)
            } catch {
                guard self.activeOperationId == opId else { return }
                self.phase = .failed(error.localizedDescription)
            }
        }
    }

    func cancelActiveOperation() {
        activeOperationId = UUID()
        activeTask?.cancel()
        activeTask = nil
        if case .downloading(let info, _, _, _) = phase {
            phase = .available(info)
        } else if case .verifying(let info) = phase {
            phase = .available(info)
        } else if case .installing(let info) = phase {
            phase = .available(info)
        } else if case .checking = phase {
            phase = .idle
        }
    }

    // MARK: - SemVer & Build Comparison

    static func isNewer(
        remoteVersion: String,
        remoteBuild: Int,
        thanLocalVersion localVersion: String,
        localBuild: Int
    ) -> Bool {
        let cmp = compareSemVer(remoteVersion, localVersion)
        if cmp != 0 {
            return cmp > 0
        }
        return remoteBuild > localBuild
    }

    private static func compareSemVer(_ lhs: String, _ rhs: String) -> Int {
        func splitCoreAndPre(_ raw: String) -> ([Int], String?) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
            let parts = trimmed.split(separator: "-", maxSplits: 1)
            let nums = parts[0].split(separator: ".").map { Int($0) ?? 0 }
            let pre = parts.count > 1 ? String(parts[1]) : nil
            return (nums, pre)
        }
        let (lNums, lPre) = splitCoreAndPre(lhs)
        let (rNums, rPre) = splitCoreAndPre(rhs)
        let count = max(lNums.count, rNums.count)
        for i in 0..<count {
            let l = i < lNums.count ? lNums[i] : 0
            let r = i < rNums.count ? rNums[i] : 0
            if l != r { return l < r ? -1 : 1 }
        }
        switch (lPre, rPre) {
        case (nil, nil): return 0
        case (nil, .some): return 1   // stable > prerelease
        case (.some, nil): return -1  // prerelease < stable
        case (.some(let lp), .some(let rp)):
            if lp == rp { return 0 }
            return lp.localizedStandardCompare(rp) == .orderedAscending ? -1 : 1
        }
    }

    // MARK: - GitHub Releases Discovery

    private nonisolated static func isValidGitHubRepo(_ repo: String) -> Bool {
        let parts = repo.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let owner = String(parts[0])
        let name = String(parts[1])
        guard owner != ".", owner != "..", name != ".", name != ".." else { return false }
        return repo.range(
            of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#,
            options: .regularExpression
        ) != nil
    }

    private nonisolated static func isTrustedGitHubHttpsUrl(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              url.port == nil,
              let host = url.host?.lowercased()
        else { return false }
        return host == "github.com"
            || host == "api.github.com"
            || (host.hasSuffix(".githubusercontent.com") && host.count > ".githubusercontent.com".count)
    }

    private nonisolated static func normalizedSha256(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              trimmed.count == 64,
              trimmed.unicodeScalars.allSatisfy({
                  ($0.value >= 48 && $0.value <= 57) || ($0.value >= 97 && $0.value <= 102)
              })
        else {
            return nil
        }
        return trimmed
    }

    private struct GitHubReleaseDTO: Decodable {
        let tag_name: String
        let name: String?
        let body: String?
        let draft: Bool?
        let prerelease: Bool?
        let html_url: String?
        let published_at: String?
        let assets: [GitHubAssetDTO]
    }

    private struct GitHubAssetDTO: Decodable {
        let name: String
        let size: Int64?
        let browser_download_url: String
    }

    private struct MacLatestManifestDTO: Decodable {
        let version: String
        let buildNumber: Int?
        let tag: String?
        let assetName: String?
        let downloadUrl: String
        let sha256: String?
        let ed25519Signature: String?
        let size: Int64?
        let publishedAt: String?
        let notes: String?
    }

    nonisolated static let neutralUserAgent = "zxcz-client"
    nonisolated static let neutralAcceptLanguage = "en-US"

    /// Canonical signing payload verified offline by CryptoKit Ed25519 when a release signing key is pinned.
    nonisolated static func canonicalReleaseSigningPayload(
        version: String,
        buildNumber: Int,
        tag: String,
        sha256: String
    ) -> Data {
        Data("\(version)\n\(buildNumber)\n\(tag)\n\(sha256.lowercased())".utf8)
    }

    /// Offline CryptoKit Ed25519 verification hook for signed macOS release manifests.
    nonisolated static func verifyEd25519Signature(
        payload: Data,
        signatureBase64: String?,
        publicKeyBase64: String?
    ) -> ReleaseSignatureVerification {
        guard let keyB64 = publicKeyBase64?.trimmingCharacters(in: .whitespacesAndNewlines),
              !keyB64.isEmpty else {
            return .skippedNoPinnedKey
        }
        guard let keyData = Data(base64Encoded: keyB64),
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: keyData) else {
            return .invalidPublicKey
        }
        guard let sigB64 = signatureBase64?.trimmingCharacters(in: .whitespacesAndNewlines),
              !sigB64.isEmpty else {
            return .missingSignature
        }
        guard let sigData = Data(base64Encoded: sigB64),
              sigData.count == 64 else {
            return .invalidSignature
        }
        return publicKey.isValidSignature(sigData, for: payload) ? .verified : .invalidSignature
    }

    /// Ephemeral session with constant neutral headers so macOS never leaks OS version or system locale.
    private static func makeNeutralSession(delegate: URLSessionDelegate? = nil) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.httpAdditionalHeaders = [
            "User-Agent": neutralUserAgent,
            "Accept-Language": neutralAcceptLanguage,
        ]
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    private static func makeNeutralRequest(url: URL, timeoutInterval: TimeInterval) -> URLRequest {
        var request = URLRequest(url: url, timeoutInterval: timeoutInterval)
        request.assumesHTTP3Capable = false
        request.setValue(neutralUserAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(neutralAcceptLanguage, forHTTPHeaderField: "Accept-Language")
        return request
    }

    private static func fetchLatestMacRelease(repo: String, localVersion: String) async throws -> MacAppReleaseInfo? {
        guard isValidGitHubRepo(repo),
              let url = URL(string: "https://api.github.com/repos/\(repo)/releases?per_page=25"),
              isTrustedGitHubHttpsUrl(url) else {
            throw NSError(domain: "AppUpdater", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid GitHub API URL"])
        }
        let session = makeNeutralSession()
        defer { session.finishTasksAndInvalidate() }
        var req = makeNeutralRequest(url: url, timeoutInterval: 20)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")

        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw NSError(
                domain: "AppUpdater",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "GitHub API returned HTTP \(http.statusCode)"]
            )
        }

        let releases = try JSONDecoder().decode([GitHubReleaseDTO].self, from: data)
        let localIsPrerelease = localVersion.contains("-")
        let candidates = releases.filter { rel in
            guard rel.draft != true, rel.tag_name.lowercased().hasPrefix("macos-v") else {
                return false
            }
            if !localIsPrerelease {
                if rel.prerelease == true || parseVersionFromTag(rel.tag_name).contains("-") {
                    return false
                }
            }
            return true
        }
        let sorted = candidates.sorted { lhs, rhs in
            let lVer = parseVersionFromTag(lhs.tag_name)
            let lBuild = parseBuildFromTag(lhs.tag_name)
            let rVer = parseVersionFromTag(rhs.tag_name)
            let rBuild = parseBuildFromTag(rhs.tag_name)
            if lVer == rVer && lBuild == rBuild {
                return (lhs.published_at ?? "") > (rhs.published_at ?? "")
            }
            return isNewer(remoteVersion: lVer, remoteBuild: lBuild, thanLocalVersion: rVer, localBuild: rBuild)
        }
        guard let latest = sorted.first else {
            return nil
        }

        let parsedPageUrl = latest.html_url.flatMap(URL.init(string:))
        let releasePageUrl = parsedPageUrl.flatMap { isTrustedGitHubHttpsUrl($0) ? $0 : nil }

        // Prefer structured `macos-latest.json` manifest attached by `fork-macos-app.yml`
        if let manifestAsset = latest.assets.first(where: { $0.name == "macos-latest.json" }),
           let manifestUrl = URL(string: manifestAsset.browser_download_url),
           isTrustedGitHubHttpsUrl(manifestUrl)
        {
            let mReq = makeNeutralRequest(url: manifestUrl, timeoutInterval: 15)
            if let (mData, mResp) = try? await session.data(for: mReq),
               let http = mResp as? HTTPURLResponse, (200...299).contains(http.statusCode),
               let manifest = try? JSONDecoder().decode(MacLatestManifestDTO.self, from: mData),
               let dlUrl = URL(string: manifest.downloadUrl),
               isTrustedGitHubHttpsUrl(dlUrl),
               let verifiedSha256 = normalizedSha256(manifest.sha256)
            {
                return MacAppReleaseInfo(
                    version: manifest.version,
                    buildNumber: manifest.buildNumber ?? parseBuildFromTag(latest.tag_name),
                    tag: manifest.tag ?? latest.tag_name,
                    assetName: manifest.assetName ?? dlUrl.lastPathComponent,
                    downloadUrl: dlUrl,
                    sha256: verifiedSha256,
                    ed25519Signature: manifest.ed25519Signature,
                    sizeBytes: manifest.size,
                    publishedAt: manifest.publishedAt ?? latest.published_at,
                    notes: manifest.notes ?? latest.body ?? "",
                    releasePageUrl: releasePageUrl
                )
            }
        }

        // Fallback: pick `*-macos-arm64.zip` + `SHA256SUMS` directly from release assets
        guard let zipAsset = latest.assets.first(where: {
            $0.name.lowercased().hasSuffix(".zip") && $0.name.lowercased().contains("macos")
        }), let dlUrl = URL(string: zipAsset.browser_download_url),
              isTrustedGitHubHttpsUrl(dlUrl) else {
            return nil
        }

        var sha256: String?
        if let sumAsset = latest.assets.first(where: { $0.name == "SHA256SUMS" }),
           let sumUrl = URL(string: sumAsset.browser_download_url),
           isTrustedGitHubHttpsUrl(sumUrl)
        {
            let sumReq = makeNeutralRequest(url: sumUrl, timeoutInterval: 15)
            if let (sumData, sumResp) = try? await session.data(for: sumReq),
               let sumHttp = sumResp as? HTTPURLResponse,
               (200...299).contains(sumHttp.statusCode),
               let sumText = String(data: sumData, encoding: .utf8)
            {
                for line in sumText.split(whereSeparator: \.isNewline) {
                    let cols = line.split(whereSeparator: \.isWhitespace)
                    guard cols.count >= 2 else { continue }
                    let rawName = cols[1].hasPrefix("*") ? String(cols[1].dropFirst()) : String(cols[1])
                    if (rawName as NSString).lastPathComponent == zipAsset.name,
                       let validHash = normalizedSha256(String(cols[0]))
                    {
                        sha256 = validHash
                        break
                    }
                }
            }
        }

        return MacAppReleaseInfo(
            version: parseVersionFromTag(latest.tag_name),
            buildNumber: parseBuildFromTag(latest.tag_name),
            tag: latest.tag_name,
            assetName: zipAsset.name,
            downloadUrl: dlUrl,
            sha256: sha256,
            sizeBytes: zipAsset.size,
            publishedAt: latest.published_at,
            notes: latest.body ?? "",
            releasePageUrl: releasePageUrl
        )
    }

    private static func parseVersionFromTag(_ tag: String) -> String {
        let stripped = tag.replacingOccurrences(of: "^macos-v", with: "", options: [.regularExpression, .caseInsensitive])
        if let range = stripped.range(of: #"-b[0-9]+$"#, options: .regularExpression) {
            return String(stripped[..<range.lowerBound])
        }
        return stripped
    }

    private static func parseBuildFromTag(_ tag: String) -> Int {
        if let range = tag.range(of: #"-b([0-9]+)$"#, options: .regularExpression) {
            let suffix = tag[range].dropFirst(2)
            return Int(suffix) ?? 0
        }
        return 0
    }

    // MARK: - Download, SHA-256 & Atomic Swap

    private final class DownloadDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
        let destination: URL
        let onProgress: @Sendable (Int64, Int64) -> Void
        private let lock = NSLock()
        private var continuation: CheckedContinuation<URL, Error>?
        private var finished = false
        private var terminalError: Error?

        init(destination: URL, onProgress: @escaping @Sendable (Int64, Int64) -> Void) {
            self.destination = destination
            self.onProgress = onProgress
        }

        func installContinuation(_ cont: CheckedContinuation<URL, Error>) -> Bool {
            let earlyError: Error? = lock.withLock {
                if finished {
                    return terminalError ?? CancellationError()
                }
                continuation = cont
                return nil
            }
            if let earlyError {
                cont.resume(throwing: earlyError)
                return false
            }
            return true
        }

        func failIfNeeded(with error: Error) {
            let cont: CheckedContinuation<URL, Error>? = lock.withLock {
                guard !finished else { return nil }
                finished = true
                terminalError = error
                let c = continuation
                continuation = nil
                return c
            }
            cont?.resume(throwing: error)
        }

        private func finish(returning url: URL) {
            let cont: CheckedContinuation<URL, Error>? = lock.withLock {
                guard !finished else { return nil }
                finished = true
                let c = continuation
                continuation = nil
                return c
            }
            cont?.resume(returning: url)
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            if request.url?.scheme?.lowercased() == "https" {
                var sanitized = request
                sanitized.assumesHTTP3Capable = false
                sanitized.setValue(AppUpdater.neutralUserAgent, forHTTPHeaderField: "User-Agent")
                sanitized.setValue(AppUpdater.neutralAcceptLanguage, forHTTPHeaderField: "Accept-Language")
                completionHandler(sanitized)
            } else {
                completionHandler(nil)
            }
        }

        func urlSession(
            _ session: URLSession,
            downloadTask: URLSessionDownloadTask,
            didWriteData bytesWritten: Int64,
            totalBytesWritten: Int64,
            totalBytesExpectedToWrite: Int64
        ) {
            onProgress(totalBytesWritten, totalBytesExpectedToWrite)
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
            if let http = downloadTask.response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                failIfNeeded(with: NSError(
                    domain: "AppUpdater",
                    code: http.statusCode,
                    userInfo: [NSLocalizedDescriptionKey: "Download failed with HTTP \(http.statusCode)."]
                ))
                return
            }
            do {
                if FileManager.default.fileExists(atPath: destination.path) {
                    try FileManager.default.removeItem(at: destination)
                }
                try FileManager.default.moveItem(at: location, to: destination)
                finish(returning: destination)
            } catch {
                failIfNeeded(with: error)
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            failIfNeeded(with: error ?? CancellationError())
        }
    }

    private static func downloadFile(
        from url: URL,
        to destination: URL,
        onProgress: @escaping @Sendable (Int64, Int64) -> Void
    ) async throws -> URL {
        let delegate = DownloadDelegate(destination: destination, onProgress: onProgress)
        let session = makeNeutralSession(delegate: delegate)
        defer { session.finishTasksAndInvalidate() }

        let req = makeNeutralRequest(url: url, timeoutInterval: 300)
        let task = session.downloadTask(with: req)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                guard delegate.installContinuation(cont) else {
                    task.cancel()
                    session.invalidateAndCancel()
                    return
                }
                if Task.isCancelled {
                    task.cancel()
                    session.invalidateAndCancel()
                    delegate.failIfNeeded(with: CancellationError())
                    return
                }
                task.resume()
            }
        } onCancel: {
            session.invalidateAndCancel()
            delegate.failIfNeeded(with: CancellationError())
        }
    }

    private nonisolated static func sha256Hex(of fileUrl: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileUrl)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 1_048_576) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private nonisolated static func runProcess(_ executable: String, args: [String]) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        let errPipe = Pipe()
        proc.standardError = errPipe
        try proc.run()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            let errStr = String(data: errData, encoding: .utf8) ?? "Exit code \(proc.terminationStatus)"
            throw NSError(domain: "AppUpdater", code: Int(proc.terminationStatus), userInfo: [
                NSLocalizedDescriptionKey: "\(executable) failed: \(errStr.trimmingCharacters(in: .whitespacesAndNewlines))"
            ])
        }
    }

    private static func findExtractedAppBundle(in dir: URL) throws -> URL {
        let items = try FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        )
        if let app = items.first(where: { $0.pathExtension == "app" }) {
            return app
        }
        throw NSError(domain: "AppUpdater", code: 2, userInfo: [
            NSLocalizedDescriptionKey: "No .app bundle found inside the downloaded zip archive."
        ])
    }

    @MainActor
    private static func launchSwapHelperAndTerminate(
        newApp: URL,
        targetApp: URL,
        stagingDir: URL
    ) throws {
        let pid = ProcessInfo.processInfo.processIdentifier
        let scriptUrl = stagingDir.appendingPathComponent("apply-update.sh")
        let script = """
        #!/bin/sh
        trap '' HUP
        set -eu
        PID="$1"
        NEW_APP="$2"
        TARGET_APP="$3"
        STAGING_DIR="$4"
        BACKUP_APP="${TARGET_APP}.backup-$$"

        # Wait up to 30s for the current app process to exit cleanly
        i=0
        while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 300 ]; do
          sleep 0.1
          i=$((i + 1))
        done
        if kill -0 "$PID" 2>/dev/null; then
          rm -rf "$STAGING_DIR"
          exit 1
        fi

        # Atomic swap with rollback safety
        if [ -e "$TARGET_APP" ]; then
          mv "$TARGET_APP" "$BACKUP_APP"
        fi
        if mv "$NEW_APP" "$TARGET_APP"; then
          rm -rf "$BACKUP_APP" "$STAGING_DIR"
        else
          if [ -e "$BACKUP_APP" ]; then
            mv "$BACKUP_APP" "$TARGET_APP" || true
          fi
          exit 1
        fi

        /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET_APP" >/dev/null 2>&1 || true
        open -n "$TARGET_APP"
        """
        try script.write(to: scriptUrl, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: scriptUrl.path)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = [scriptUrl.path, "\(pid)", newApp.path, targetApp.path, stagingDir.path]
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try proc.run()

        // AppKit silently refuses NSApp.terminate(nil) while a modal sheet (AppUpdateSheet) is attached.
        // Dismiss the update sheet and end any attached sheets first, then terminate with a guaranteed exit fallback.
        AppUpdater.shared.showUpdateSheet = false
        for window in NSApp.windows {
            if let sheet = window.attachedSheet {
                window.endSheet(sheet)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            NSApp.terminate(nil)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            exit(0)
        }
    }
}

/// Native macOS Software Update modal sheet.
struct AppUpdateSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    private var updater: AppUpdater { AppUpdater.shared }
    private var theme: AppTheme { AppTheme(scheme: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                if let icon = Bundle.main.image(forResource: "AppIcon") {
                    Image(nsImage: icon)
                        .resizable()
                        .frame(width: 44, height: 44)
                } else {
                    Image(systemName: "arrow.down.app.fill")
                        .font(.system(size: 32))
                        .foregroundStyle(theme.accent)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text("Software Update")
                        .font(.system(size: 16, weight: .semibold))
                    Text("Current version: \(updater.currentDisplayVersion)")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }

            Divider()

            statusBody

            Divider()

            HStack {
                if let checked = updater.lastCheckedAt {
                    Text("Checked \(checked.formatted(date: .omitted, time: .shortened))")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                actionButtons
            }
        }
        .padding(18)
        .frame(width: 460)
    }

    @ViewBuilder
    private var statusBody: some View {
        switch updater.phase {
        case .idle:
            Text("Check GitHub Releases (`\(MacPreferences.shared.updateGitHubRepo)`) for newer Apple Silicon builds.")
                .font(.callout)
                .foregroundStyle(.secondary)
        case .checking:
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Checking GitHub Releases…")
                    .font(.callout)
            }
            .padding(.vertical, 8)
        case .upToDate:
            Label("You're up to date! (\(updater.currentDisplayVersion))", systemImage: "checkmark.circle.fill")
                .foregroundStyle(.green)
                .font(.callout.weight(.medium))
                .padding(.vertical, 6)
        case .available(let info):
            releaseDetailsView(info)
        case .downloading(let info, let progress, let received, let total):
            VStack(alignment: .leading, spacing: 8) {
                Text("Downloading \(info.displayVersion)…")
                    .font(.callout.weight(.medium))
                ProgressView(value: progress)
                HStack {
                    Text(ByteCountFormatter.string(fromByteCount: received, countStyle: .file))
                    if total > 0 {
                        Text("/ \(ByteCountFormatter.string(fromByteCount: total, countStyle: .file))")
                    }
                    Spacer()
                    Text("\(Int((progress * 100).rounded()))%")
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            }
        case .verifying(let info):
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Verifying SHA-256 signature for \(info.displayVersion)…")
                    .font(.callout)
            }
            .padding(.vertical, 8)
        case .installing(let info):
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Installing \(info.displayVersion) and preparing relaunch…")
                    .font(.callout)
            }
            .padding(.vertical, 8)
        case .readyInFinder(let info, let extractedAppUrl, let reason):
            VStack(alignment: .leading, spacing: 8) {
                Label("Verified \(info.displayVersion)", systemImage: "checkmark.shield.fill")
                    .foregroundStyle(.green)
                    .font(.callout.weight(.semibold))
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button("Reveal zxczCode.app in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([extractedAppUrl])
                }
                .buttonStyle(.borderedProminent)
            }
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
                .font(.callout)
                .textSelection(.enabled)
        }
    }

    private func releaseDetailsView(_ info: MacAppReleaseInfo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("New version available: \(info.displayVersion)", systemImage: "sparkles")
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(theme.accent)
                Spacer()
                if let size = info.sizeBytes, size > 0 {
                    Text(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            if !info.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ScrollView {
                    Text(info.notes)
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: 150)
                .padding(8)
                .background(theme.bgSurface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.borderSubtle, lineWidth: 0.7))
            }
            if let sha = info.sha256 {
                Text("SHA-256: \(sha.prefix(16))…")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
            }
        }
    }

    @ViewBuilder
    private var actionButtons: some View {
        switch updater.phase {
        case .checking, .downloading, .verifying, .installing:
            Button("Cancel") { updater.cancelActiveOperation() }
                .keyboardShortcut(.cancelAction)
        case .available(let info):
            if let page = info.releasePageUrl {
                Button("Release Notes") { NSWorkspace.shared.open(page) }
            }
            Button("Later") { dismiss() }
            Button("Download & Relaunch") {
                updater.downloadAndInstall(info)
            }
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.defaultAction)
        default:
            Button("Check Again") {
                updater.checkForUpdates(interactive: true)
            }
            Button("Close") { dismiss() }
                .keyboardShortcut(.cancelAction)
        }
    }
}

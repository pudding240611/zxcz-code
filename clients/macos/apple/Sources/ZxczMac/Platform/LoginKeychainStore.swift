import Foundation
#if canImport(Security)
import Security
#endif

struct StoredCredentials: Codable, Sendable {
    var accessToken: String
    var tokenType: String
    var expiresAtEpochSecs: Int64?
    var dpopPrivateKeyPem: String?
    var cfClientId: String?
    var cfClientSecret: String?
}

struct CredentialBinding: Codable, Equatable, Sendable {
    let environmentId, url, slot: String

    init?(environmentId: String, url: String, slot: String?) {
        guard !environmentId.isEmpty, !url.isEmpty, let slot, UUID(uuidString: slot) != nil else { return nil }
        self.environmentId = environmentId
        self.url = url
        self.slot = slot
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        // Swift String equality normalizes Unicode; endpoint paths and Rust identifiers are byte-sensitive.
        lhs.url.utf8.elementsEqual(rhs.url.utf8) && lhs.environmentId.utf8.elementsEqual(rhs.environmentId.utf8)
            && lhs.slot == rhs.slot
    }
}

struct LoginKeychainStore {
    private struct Entry: Codable { let owner: CredentialBinding; let credentials: StoredCredentials }
    let read: (String) -> Data?
    let add: (String, Data) -> Int32
    let update: (String, Data) -> Int32
    let remove: (String) -> Void

    enum SaveError: LocalizedError {
        case binding, encoding, keychain(Int32)

        var errorDescription: String? {
            switch self {
            case .binding: return "Saved credentials do not match this server. Pair it again."
            case .encoding: return "Could not prepare credentials for the Login Keychain."
            case .keychain(let status): return "Could not save credentials in the Login Keychain (OSStatus \(status))."
            }
        }
    }

    func load(_ owner: CredentialBinding) -> StoredCredentials? {
        guard let data = read(owner.slot), let entry = try? JSONDecoder().decode(Entry.self, from: data),
              entry.owner == owner else { return nil }
        return entry.credentials
    }

    // Stage is insert-only: a duplicate, including an existing committed slot, is never overwritten.
    @discardableResult
    func stage(_ credentials: StoredCredentials, at owner: CredentialBinding) throws -> String {
        try write(credentials, at: owner, using: add)
        return owner.slot
    }

    func renew(_ owner: CredentialBinding, accessToken: String, expiresAt: Int64?) throws {
        guard var credentials = load(owner) else { throw SaveError.binding }
        credentials.accessToken = accessToken
        credentials.expiresAtEpochSecs = expiresAt
        try write(credentials, at: owner, using: update)
    }

    private func write(_ credentials: StoredCredentials, at owner: CredentialBinding,
                       using operation: (String, Data) -> Int32) throws {
        guard let data = try? JSONEncoder().encode(Entry(owner: owner, credentials: credentials)) else {
            throw SaveError.encoding
        }
        let status = operation(owner.slot, data)
        guard status == 0 else { throw SaveError.keychain(status) }
    }

    #if canImport(Security)
    // A separate service keeps fresh random slots disjoint from all legacy environment-name accounts.
    static let system = Self(read: { slot in
        var q = query(slot)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }, add: { slot, data in
        var q = query(slot)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(q as CFDictionary, nil)
    }, update: { slot, data in
        SecItemUpdate(query(slot) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    }, remove: { slot in
        _ = SecItemDelete(query(slot) as CFDictionary)
    })

    private static func query(_ slot: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "dev.zxcz.code.macos.paired-credentials",
         kSecAttrAccount as String: slot,
         kSecUseDataProtectionKeychain as String: false]
    }
    #endif
}

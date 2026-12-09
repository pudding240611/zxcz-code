import Foundation
#if canImport(Security)
import Security
#endif

/// Persists sensitive server credentials (access token, DPoP P-256 PEM, CF Access service token)
/// in the traditional macOS Login Keychain (`kSecUseDataProtectionKeychain = false`).
///
/// Using the Login Keychain works on ad-hoc / unsigned builds without requiring paid Developer ID
/// `keychain-access-groups` entitlements (which fail with `errSecMissingEntitlement / -34018`).
struct StoredCredentials: Codable, Sendable {
    var accessToken: String
    var tokenType: String
    var expiresAtEpochSecs: Int64?
    var dpopPrivateKeyPem: String?
    var cfClientId: String?
    var cfClientSecret: String?
}

enum LoginKeychainStore {
    enum SaveError: LocalizedError {
        case encoding
        case keychain(Int32)

        var errorDescription: String? {
            switch self {
            case .encoding:
                return "Could not prepare credentials for the Login Keychain."
            case let .keychain(status):
                return "Could not save credentials in the Login Keychain (OSStatus \(status))."
            }
        }
    }

    static func replace(
        _ credentials: StoredCredentials, notFound: Int32, duplicate: Int32,
        update: (Data) -> Int32, add: (Data) -> Int32
    ) throws {
        guard let data = try? JSONEncoder().encode(credentials) else { throw SaveError.encoding }
        var status = update(data)
        if status == notFound {
            status = add(data)
            // Another client may insert the item between our update and add.
            if status == duplicate { status = update(data) }
        }
        guard status == 0 else { throw SaveError.keychain(status) }
    }

    #if canImport(Security)
    private static func query(for environmentId: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dev.zxcz.code.macos.credentials",
            kSecAttrAccount as String: environmentId,
            kSecUseDataProtectionKeychain as String: false,
        ]
    }

    static func save(_ creds: StoredCredentials, for environmentId: String) throws {
        let item = query(for: environmentId)
        try replace(
            creds, notFound: errSecItemNotFound, duplicate: errSecDuplicateItem,
            update: { data in
                let changes = [kSecValueData as String: data]
                return SecItemUpdate(item as CFDictionary, changes as CFDictionary)
            },
            add: { data in
                var newItem = item
                newItem[kSecValueData as String] = data
                newItem[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
                return SecItemAdd(newItem as CFDictionary, nil)
            }
        )
    }

    static func load(for environmentId: String) -> StoredCredentials? {
        var item = query(for: environmentId)
        item[kSecReturnData as String] = true
        item[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(item as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(StoredCredentials.self, from: data)
    }

    static func delete(for environmentId: String) {
        _ = SecItemDelete(query(for: environmentId) as CFDictionary)
    }
    #endif
}

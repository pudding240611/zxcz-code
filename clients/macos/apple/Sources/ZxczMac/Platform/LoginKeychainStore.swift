import Foundation
import Security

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
    private static let service = "dev.zxcz.code.macos.credentials"

    static func save(_ creds: StoredCredentials, for environmentId: String) throws {
        let data = try JSONEncoder().encode(creds)
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: environmentId,
            kSecUseDataProtectionKeychain as String: false,
        ]
        SecItemDelete(baseQuery as CFDictionary)

        var insertQuery = baseQuery
        insertQuery[kSecValueData as String] = data
        insertQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock

        let status = SecItemAdd(insertQuery as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(
                domain: NSOSStatusErrorDomain,
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Login Keychain save failed (OSStatus \(status))"]
            )
        }
    }

    static func load(for environmentId: String) -> StoredCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: environmentId,
            kSecUseDataProtectionKeychain as String: false,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(StoredCredentials.self, from: data)
    }

    static func delete(for environmentId: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: environmentId,
            kSecUseDataProtectionKeychain as String: false,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

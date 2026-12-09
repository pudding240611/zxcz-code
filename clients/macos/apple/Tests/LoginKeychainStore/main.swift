import Foundation

// This storage double only handles synthetic data; no test opens the system Keychain.
final class MemoryKeychain {
    static let missing: Int32 = -1
    static let duplicate: Int32 = -2
    static let denied: Int32 = -3
    var stored: Data?
    var nextUpdateFailure: Int32?
    var insertBeforeAdd: Data?
    var denyAdd = false
    var attempts = [String]()

    func save(_ credentials: StoredCredentials) throws {
        try LoginKeychainStore.replace(
            credentials, notFound: Self.missing, duplicate: Self.duplicate,
            update: { data in
                self.attempts.append("update")
                guard self.stored != nil else { return Self.missing }
                if let status = self.nextUpdateFailure { return status }
                self.stored = data
                return 0
            },
            add: { data in
                self.attempts.append("add")
                if let concurrent = self.insertBeforeAdd { self.stored = concurrent }
                if self.stored != nil { return Self.duplicate }
                if self.denyAdd { return Self.denied }
                self.stored = data
                return 0
            }
        )
    }

    func load() throws -> StoredCredentials? {
        try stored.map { try JSONDecoder().decode(StoredCredentials.self, from: $0) }
    }
}

let first = StoredCredentials(accessToken: "fixture-first", tokenType: "Bearer")
let next = StoredCredentials(accessToken: "fixture-next", tokenType: "Bearer")
let keychain = MemoryKeychain()
try keychain.save(first)
precondition(keychain.attempts == ["update", "add"])
keychain.attempts = []
keychain.nextUpdateFailure = MemoryKeychain.denied
func expectDenied(_ keychain: MemoryKeychain) throws {
    do {
        try keychain.save(next)
        preconditionFailure("Expected the write to fail")
    } catch let error as LoginKeychainStore.SaveError {
        guard case let .keychain(status) = error else {
            preconditionFailure("Expected a Keychain status")
        }
        precondition(status == MemoryKeychain.denied)
        precondition(error.localizedDescription
            == "Could not save credentials in the Login Keychain (OSStatus -3).")
    }
}
try expectDenied(keychain)
var loaded = try keychain.load()
precondition(loaded?.accessToken == first.accessToken && keychain.attempts == ["update"])
keychain.nextUpdateFailure = nil
keychain.attempts = []
try keychain.save(next)
loaded = try keychain.load()
precondition(loaded?.accessToken == next.accessToken && keychain.attempts == ["update"])

let missing = MemoryKeychain()
missing.denyAdd = true
try expectDenied(missing)
precondition(missing.stored == nil && missing.attempts == ["update", "add"])

for denied in [false, true] {
    let race = MemoryKeychain()
    race.insertBeforeAdd = try JSONEncoder().encode(first)
    if denied {
        race.nextUpdateFailure = MemoryKeychain.denied
        try expectDenied(race)
    } else {
        try race.save(next)
    }
    loaded = try race.load()
    precondition(loaded?.accessToken == (denied ? first.accessToken : next.accessToken))
    precondition(race.attempts == ["update", "add", "update"])
}

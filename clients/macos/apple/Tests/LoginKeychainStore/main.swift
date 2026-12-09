import Foundation

let memory = MemoryKeychain(), vault = memory.store
let old = CredentialBinding(environmentId: "A", url: "https://first.invalid/path", slot: UUID().uuidString)!
let next = CredentialBinding(environmentId: "A", url: "https://second.invalid/path", slot: UUID().uuidString)!
let first = StoredCredentials(accessToken: "fixture-first", tokenType: "Bearer", cfClientId: "fixture-service")
let second = StoredCredentials(accessToken: "fixture-next", tokenType: "Bearer")
let originalSlot = try vault.stage(first, at: old)
precondition(originalSlot == old.slot)
let originalBytes = memory.cells[old.slot]
func expectFailure(_ body: () throws -> Void) {
    do { try body(); preconditionFailure("expected a safe write failure") } catch is LoginKeychainStore.SaveError {}
    catch { preconditionFailure("unexpected error kind") }
}
expectFailure { try vault.stage(second, at: old) }
memory.deniedAdd = true
expectFailure { try vault.stage(second, at: next) }
precondition(memory.cells[old.slot] == originalBytes && memory.cells[next.slot] == nil)
memory.deniedAdd = false
try vault.stage(second, at: next)
precondition(vault.load(old)?.accessToken == "fixture-first" && vault.load(next)?.accessToken == "fixture-next")
for wrong in [
    CredentialBinding(environmentId: "B", url: old.url, slot: old.slot)!,
    CredentialBinding(environmentId: old.environmentId, url: next.url, slot: old.slot)!,
    CredentialBinding(environmentId: old.environmentId, url: old.url + "/", slot: old.slot)!,
] {
    precondition(vault.load(wrong) == nil)
    expectFailure { try vault.renew(wrong, accessToken: "fixture-wrong", expiresAt: nil) }
}
precondition(CredentialBinding(environmentId: "A", url: old.url, slot: nil) == nil)
let composed = CredentialBinding(environmentId: "A", url: old.url + "/\u{e9}", slot: old.slot)!
let decomposed = CredentialBinding(environmentId: "A", url: old.url + "/e\u{0301}", slot: old.slot)!
precondition(composed.url == decomposed.url && composed != decomposed)
memory.deniedUpdate = true
expectFailure { try vault.renew(old, accessToken: "fixture-denied", expiresAt: nil) }
precondition(memory.cells[old.slot] == originalBytes)
memory.deniedUpdate = false
try vault.renew(old, accessToken: "fixture-renewed", expiresAt: 12)
precondition(vault.load(old)?.cfClientId == "fixture-service" && vault.load(old)?.expiresAtEpochSecs == 12)
precondition(vault.load(next)?.accessToken == "fixture-next")
memory.cells[old.slot] = try JSONEncoder().encode(first) // Previously unbound shape.
precondition(vault.load(old) == nil)
expectFailure { try vault.renew(old, accessToken: "fixture-ignored", expiresAt: nil) }
print("Bound secret staging and renewal checks passed without accessing the system Keychain.")

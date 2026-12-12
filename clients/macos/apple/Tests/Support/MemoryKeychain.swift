import Foundation

// Synthetic bytes only. The production encoder, decoder, origin checks and write ordering stay in use.
final class MemoryKeychain {
    var cells: [String: Data] = [:]
    var updates: [String] = []
    var reads: [String] = []
    var deniedAdd = false, deniedUpdate = false
    var afterInsert: (() -> Void)?
    lazy var store = LoginKeychainStore(read: { [unowned self] slot in
        reads.append(slot)
        return cells[slot]
    }, add: { [unowned self] slot, data in
        guard !deniedAdd else { return -3 }
        guard cells[slot] == nil else { return -2 }
        cells[slot] = data
        afterInsert?()
        return 0
    }, update: { [unowned self] slot, data in
        guard !deniedUpdate, cells[slot] != nil else { return -3 }
        cells[slot] = data
        updates.append(slot)
        return 0
    }, remove: { [unowned self] slot in cells[slot] = nil })
}

import Foundation

struct ThreadDiffState<Value> {
    private(set) var value: Value?
    private(set) var isLoading = false
    private var generation: UInt64 = 0

    init() {}

    mutating func reset() {
        value = nil
        isLoading = false
    }

    mutating func begin() -> UInt64 {
        generation &+= 1
        isLoading = true
        return generation
    }

    mutating func finish(_ id: UInt64, _ result: Result<Value?, Error>) -> String? {
        guard isLoading, generation == id else { return nil }
        isLoading = false
        switch result {
        case .success(let next):
            value = next
            return nil
        case .failure(let error):
            return error.localizedDescription
        }
    }
}

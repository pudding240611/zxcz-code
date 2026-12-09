struct CacheStartup<Value> {
    enum Phase {
        case idle
        case opening
        case unavailable
        case ready(Value)
    }

    private(set) var phase: Phase = .idle

    var value: Value? {
        guard case .ready(let value) = phase else { return nil }
        return value
    }

    mutating func begin() -> Bool {
        switch phase {
        case .idle, .unavailable:
            phase = .opening
            return true
        case .opening, .ready:
            return false
        }
    }

    mutating func finish(_ value: Value?) {
        guard case .opening = phase else { return }
        phase = value.map(Phase.ready) ?? .unavailable
    }
}

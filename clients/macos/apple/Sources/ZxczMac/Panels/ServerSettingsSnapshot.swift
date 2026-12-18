import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

struct DecodedServerSettings: Equatable, Sendable {
    static let empty = DecodedServerSettings()

    private let bools: [String: Bool]
    private let strings: [String: String]
    private let nestedBools: [String: [String: Bool]]

    init(
        bools: [String: Bool] = [:],
        strings: [String: String] = [:],
        nestedBools: [String: [String: Bool]] = [:]
    ) {
        self.bools = bools
        self.strings = strings
        self.nestedBools = nestedBools
    }

    static func decode(json raw: String?) -> DecodedServerSettings {
        guard let raw,
              let data = raw.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .empty
        }
        var bools: [String: Bool] = [:]
        var strings: [String: String] = [:]
        var nestedBools: [String: [String: Bool]] = [:]
        for (key, value) in dict {
            if let boolValue = Self.exactBool(value) {
                bools[key] = boolValue
            } else if let stringValue = value as? String {
                strings[key] = stringValue
            } else if let nested = value as? [String: Any] {
                var childBools: [String: Bool] = [:]
                for (nestedKey, nestedValue) in nested {
                    if let boolValue = Self.exactBool(nestedValue) {
                        childBools[nestedKey] = boolValue
                    }
                }
                if !childBools.isEmpty {
                    nestedBools[key] = childBools
                }
            }
        }
        return DecodedServerSettings(bools: bools, strings: strings, nestedBools: nestedBools)
    }

    // JSONSerialization boxes both Bool and numeric values as NSNumber on Darwin.
    private static func exactBool(_ value: Any) -> Bool? {
        #if canImport(CoreFoundation)
        guard let number = value as? NSNumber,
              CFGetTypeID(number as CFTypeRef) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
        #else
        return value as? Bool
        #endif
    }

    func bool(_ key: String, fallback: Bool) -> Bool {
        bools[key] ?? fallback
    }

    func string(_ key: String, fallback: String) -> String {
        strings[key] ?? fallback
    }

    func optionalString(_ key: String) -> String? {
        strings[key]
    }

    func nestedBool(_ parent: String, key: String, fallback: Bool) -> Bool {
        nestedBools[parent]?[key] ?? fallback
    }
}

struct ServerSettingsCache: Equatable, Sendable {
    private(set) var rawJson: String?
    private(set) var decoded: DecodedServerSettings = .empty
    private(set) var decodeCount: UInt64 = 0

    @discardableResult
    mutating func store(json: String?, predecoded: DecodedServerSettings? = nil) -> Bool {
        guard rawJson != json else { return false }
        rawJson = json
        if let json {
            decoded = predecoded ?? DecodedServerSettings.decode(json: json)
            decodeCount &+= 1
        } else {
            decoded = .empty
        }
        return true
    }

    mutating func clear() {
        rawJson = nil
        decoded = .empty
    }
}

import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

struct DecodedServerSettings: Equatable, Sendable {
    static let empty = DecodedServerSettings()

    private let bools: [String: Bool]
    private let strings: [String: String]
    private let ints: [String: Int]
    private let nestedBools: [String: [String: Bool]]
    private let nestedStrings: [String: [String: String]]

    init(
        bools: [String: Bool] = [:],
        strings: [String: String] = [:],
        ints: [String: Int] = [:],
        nestedBools: [String: [String: Bool]] = [:],
        nestedStrings: [String: [String: String]] = [:]
    ) {
        self.bools = bools
        self.strings = strings
        self.ints = ints
        self.nestedBools = nestedBools
        self.nestedStrings = nestedStrings
    }

    static func decode(json raw: String?) -> DecodedServerSettings {
        guard let raw,
              let data = raw.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .empty
        }
        var bools: [String: Bool] = [:]
        var strings: [String: String] = [:]
        var ints: [String: Int] = [:]
        var nestedBools: [String: [String: Bool]] = [:]
        var nestedStrings: [String: [String: String]] = [:]
        for (key, value) in dict {
            if let boolValue = Self.exactBool(value) {
                bools[key] = boolValue
            } else if let intValue = value as? Int {
                ints[key] = intValue
            } else if let stringValue = value as? String {
                strings[key] = stringValue
            } else if let nested = value as? [String: Any] {
                var childBools: [String: Bool] = [:]
                var childStrings: [String: String] = [:]
                for (nestedKey, nestedValue) in nested {
                    if let boolValue = Self.exactBool(nestedValue) {
                        childBools[nestedKey] = boolValue
                    } else if let stringValue = nestedValue as? String {
                        childStrings[nestedKey] = stringValue
                    }
                }
                if !childBools.isEmpty {
                    nestedBools[key] = childBools
                }
                if !childStrings.isEmpty {
                    nestedStrings[key] = childStrings
                }
            }
        }
        return DecodedServerSettings(
            bools: bools,
            strings: strings,
            ints: ints,
            nestedBools: nestedBools,
            nestedStrings: nestedStrings
        )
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

    func int(_ key: String) -> Int? {
        ints[key]
    }

    func nestedBool(_ parent: String, key: String, fallback: Bool) -> Bool {
        nestedBools[parent]?[key] ?? fallback
    }

    func nestedString(_ parent: String, key: String) -> String? {
        nestedStrings[parent]?[key]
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

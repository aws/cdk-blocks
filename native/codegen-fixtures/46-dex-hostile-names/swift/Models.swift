import Foundation


public nonisolated enum Format: RawRepresentable, Codable, Hashable, Sendable {
    case v10
    case _169
    case c_
    case c__
    case _18_
    case _1_week
    case aBC_d_e_f
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "v1.0": self = .v10
        case "16:9": self = ._169
        case "C#": self = .c_
        case "C++": self = .c__
        case "18+": self = ._18_
        case "1 week": self = ._1_week
        case "a.b:c#d+e f": self = .aBC_d_e_f
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .v10: return "v1.0"
        case ._169: return "16:9"
        case .c_: return "C#"
        case .c__: return "C++"
        case ._18_: return "18+"
        case ._1_week: return "1 week"
        case .aBC_d_e_f: return "a.b:c#d+e f"
        case .unknown(let value): return value
        }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        switch (lhs, rhs) {
        case (.v10, .v10): return true
        case (._169, ._169): return true
        case (.c_, .c_): return true
        case (.c__, .c__): return true
        case (._18_, ._18_): return true
        case (._1_week, ._1_week): return true
        case (.aBC_d_e_f, .aBC_d_e_f): return true
        case let (.unknown(lhs), .unknown(rhs)): return lhs == rhs
        default: return false
        }
    }

    public func hash(into hasher: inout Hasher) {
        switch self {
        case .v10: hasher.combine(0)
        case ._169: hasher.combine(1)
        case .c_: hasher.combine(2)
        case .c__: hasher.combine(3)
        case ._18_: hasher.combine(4)
        case ._1_week: hasher.combine(5)
        case .aBC_d_e_f: hasher.combine(6)
        case .unknown(let value):
            hasher.combine(7)
            hasher.combine(value)
        }
    }
}

public nonisolated enum ItemMode: RawRepresentable, Codable, Hashable, Sendable {
    case v10
    case _169
    case c_
    case c__
    case _18_
    case _1_week
    case aBC_d_e_f
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "v1.0": self = .v10
        case "16:9": self = ._169
        case "C#": self = .c_
        case "C++": self = .c__
        case "18+": self = ._18_
        case "1 week": self = ._1_week
        case "a.b:c#d+e f": self = .aBC_d_e_f
        default: self = .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .v10: return "v1.0"
        case ._169: return "16:9"
        case .c_: return "C#"
        case .c__: return "C++"
        case ._18_: return "18+"
        case ._1_week: return "1 week"
        case .aBC_d_e_f: return "a.b:c#d+e f"
        case .unknown(let value): return value
        }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        switch (lhs, rhs) {
        case (.v10, .v10): return true
        case (._169, ._169): return true
        case (.c_, .c_): return true
        case (.c__, .c__): return true
        case (._18_, ._18_): return true
        case (._1_week, ._1_week): return true
        case (.aBC_d_e_f, .aBC_d_e_f): return true
        case let (.unknown(lhs), .unknown(rhs)): return lhs == rhs
        default: return false
        }
    }

    public func hash(into hasher: inout Hasher) {
        switch self {
        case .v10: hasher.combine(0)
        case ._169: hasher.combine(1)
        case .c_: hasher.combine(2)
        case .c__: hasher.combine(3)
        case ._18_: hasher.combine(4)
        case ._1_week: hasher.combine(5)
        case .aBC_d_e_f: hasher.combine(6)
        case .unknown(let value):
            hasher.combine(7)
            hasher.combine(value)
        }
    }
}

public nonisolated struct Item: Codable, Sendable {
    public let a_b: Int?
    public let c_: String?
    public let file_name: String
    public let format: Format
    public let mode: ItemMode?
    public let ns_key: String?
    public let with_space: Bool?

    enum CodingKeys: String, CodingKey {
        case a_b = "a+b"
        case c_ = "c#"
        case file_name = "file.name"
        case format
        case mode
        case ns_key = "ns:key"
        case with_space = "with space"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.a_b, forKey: .a_b)
        try c.encodeIfPresent(self.c_, forKey: .c_)
        try c.encode(self.file_name, forKey: .file_name)
        try c.encode(self.format, forKey: .format)
        try c.encodeIfPresent(self.mode, forKey: .mode)
        try c.encodeIfPresent(self.ns_key, forKey: .ns_key)
        try c.encodeIfPresent(self.with_space, forKey: .with_space)
    }

    public init(a_b: Int? = nil, c_: String? = nil, file_name: String, format: Format, mode: ItemMode? = nil, ns_key: String? = nil, with_space: Bool? = nil) {
        self.a_b = a_b
        self.c_ = c_
        self.file_name = file_name
        self.format = format
        self.mode = mode
        self.ns_key = ns_key
        self.with_space = with_space
    }
}
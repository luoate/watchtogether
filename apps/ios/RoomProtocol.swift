import CryptoKit
import Foundation

enum VideoSource: String, CaseIterable, Identifiable {
    case x, youtube, bilibili, douyin, peertube, tiktok, twitch, vimeo, mixed

    var id: String { rawValue }

    var title: String {
        switch self {
        case .x: return "X"
        case .youtube: return "YouTube"
        case .bilibili: return "哔哩哔哩"
        case .douyin: return "抖音"
        case .peertube: return "PeerTube"
        case .tiktok: return "TikTok"
        case .twitch: return "Twitch"
        case .vimeo: return "Vimeo"
        case .mixed: return "混合来源"
        }
    }

    var recommendationSources: [String] {
        self == .mixed ? Self.allCases.filter { $0 != .mixed }.map(\.rawValue) : [rawValue]
    }
}

struct RoomEnvelope: Codable {
    var v = 1
    let roomId: String
    let senderId: String
    let clientSeq: Int
    var nonce = ""
    var ciphertext = ""
    var seq: Int?
    var serverTime: Double?
    var expiresAt: Double?
    var channel: String?
    var slot: String?
    var sessionId: String?
}

struct IntentVersion: Codable, Comparable {
    let counter: Int
    let actor: String

    static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.counter == rhs.counter ? lhs.actor < rhs.actor : lhs.counter < rhs.counter
    }

    var generation: String { "\(counter):\(actor)" }
}

struct DirectHLSPlayback: Codable, Hashable {
    let url: String
    var referer: String?
    var origin: String?
    var userAgent: String?

    var playlist: URL? {
        guard let value = Self.httpsURL(url), value.pathExtension.lowercased() == "m3u8" else { return nil }
        return value
    }

    static func httpsURL(_ value: String) -> URL? {
        guard value.utf8.count <= 4_096, value.rangeOfCharacter(from: .controlCharacters) == nil,
              let components = URLComponents(string: value), components.scheme == "https",
              let host = components.host, !host.isEmpty, components.user == nil, components.password == nil,
              components.port == nil || components.port == 443, components.fragment == nil else { return nil }
        return components.url
    }
}

struct HLSCatalog: Codable, Identifiable {
    let id: String
    let name: String
}

struct RoomMedia: Codable, Identifiable, Equatable {
    struct Variant: Codable, Equatable {
        let url: String
        var bitrate: Int? = nil
        var contentType: String? = nil
    }

    let id: String
    var platform: String?
    var rawId: String?
    var text: String?
    var handle: String?
    var channelId: String?
    var poster: String?
    var durationMs: Double?
    var variants: [Variant]?
    var aspect: Double?
    var pageUrl: String?
    var isDirectHLS: Bool { id.hasPrefix("hls:") }

    var title: String {
        let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? id : String(trimmed.prefix(160))
    }

    var providesFollow: Bool { isXItem || id.hasPrefix("yt:") }

    private var isXItem: Bool { id.range(of: #"^[0-9]{5,25}$"#, options: .regularExpression) != nil }

    var url: URL? {
        guard isXItem else { return nil }
        return (variants ?? []).sorted { ($0.bitrate ?? 0) > ($1.bitrate ?? 0) }
            .compactMap { URL(string: $0.url) }
            .first {
                let host = $0.host?.lowercased() ?? ""
                return $0.scheme == "https" && (host == "video.twimg.com" || host.hasSuffix(".video.twimg.com"))
                    && $0.user == nil && $0.password == nil
            }
    }

    var posterURL: URL? {
        if let poster, let url = URL(string: poster), Self.isPosterURL(url) { return url }
        if id.hasPrefix("yt:"), original != nil {
            return URL(string: "https://i.ytimg.com/vi/\(id.dropFirst(3))/hqdefault.jpg")
        }
        return nil
    }

    static func isPosterURL(_ url: URL) -> Bool {
        guard url.scheme == "https", url.user == nil, url.password == nil,
              url.port == nil || url.port == 443, let host = url.host?.lowercased() else { return false }
        return ["pbs.twimg.com", "i.ytimg.com", "i9.ytimg.com"].contains {
            host == $0 || host.hasSuffix("." + $0)
        }
    }

    var original: URL? {
        let parts = id.split(separator: ":", maxSplits: 1).map(String.init)
        if parts.count == 1, isXItem {
            return URL(string: "https://x.com/i/status/" + id)
        }
        guard parts.count == 2 else { return nil }
        let value = parts[1]
        switch parts[0] {
        case "hls":
            guard let pageUrl else { return nil }
            return DirectHLSPlayback.httpsURL(pageUrl)
        case "yt":
            guard value.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil else { return nil }
            return URL(string: "https://www.youtube.com/watch?v=" + value)
        case "bilibili":
            let split = value.split(separator: "~", maxSplits: 1).map(String.init)
            guard let base = split.first, base.range(of: #"^BV[A-Za-z0-9]{10}$"#, options: .regularExpression) != nil else { return nil }
            let page = split.count == 2 ? Int(split[1]) : nil
            return URL(string: "https://www.bilibili.com/video/" + base + (page.map { "?p=\($0)" } ?? ""))
        case "douyin", "tiktok", "twitch", "vimeo", "peertube":
            return originalSiteURL(parts[0], value)
        default:
            return nil
        }
    }

    static func fromLink(_ raw: String) -> RoomMedia? {
        guard let url = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.user == nil, url.password == nil, let host = url.host?.lowercased() else { return nil }
        let paths = url.path.split(separator: "/").map(String.init)
        let platform: String
        let value: String
        switch host {
        case "youtu.be":
            guard let first = paths.first else { return nil }
            platform = "youtube"; value = first
        case "youtube.com", "www.youtube.com", "m.youtube.com":
            platform = "youtube"
            if paths.first == "shorts", paths.count == 2 { value = paths[1] }
            else if let id = url.queryItems?.first(where: { $0.name == "v" })?.value { value = id }
            else { return nil }
        case "bilibili.com", "www.bilibili.com", "m.bilibili.com":
            guard paths.count == 2, paths[0] == "video" else { return nil }
            let page = url.queryItems?.first(where: { $0.name == "p" })?.value.flatMap(Int.init)
            platform = "bilibili"; value = paths[1] + (page.map { $0 > 1 ? "~\($0)" : "" } ?? "")
        case "douyin.com", "www.douyin.com":
            guard paths.count == 2, paths[0] == "video" else { return nil }
            platform = "douyin"; value = paths[1]
        case "vimeo.com", "www.vimeo.com":
            guard (1...2).contains(paths.count) else { return nil }
            platform = "vimeo"; value = paths.joined(separator: "~")
        case "twitch.tv", "www.twitch.tv":
            guard paths.count == 2, paths[0] == "videos" else { return nil }
            platform = "twitch"; value = "v" + paths[1]
        case "clips.twitch.tv":
            guard paths.count == 1 else { return nil }
            platform = "twitch"; value = "c" + paths[0]
        case "framatube.org", "tilvids.com", "peertube.tv":
            guard paths.count == 2, paths[0] == "w" else { return nil }
            platform = "peertube"; value = host + "~" + paths[1]
        default: return nil
        }
        let prefix = platform == "youtube" ? "yt" : platform
        let media = RoomMedia(id: prefix + ":" + value, platform: platform, rawId: value,
                             text: platform.capitalized + " · " + value)
        return media.original != nil ? media : nil
    }

    static func resolverID(_ input: String) -> String? {
        if let item = fromLink(input) { return item.id }
        guard let url = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
              let host = url.host?.lowercased(), let address = url.url?.absoluteString, address.utf8.count <= 290 else { return nil }
        let name = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if ["v.douyin.com", "b23.tv", "vm.tiktok.com", "vt.tiktok.com"].contains(name)
            || (name == "tiktok.com" && url.path.range(of: #"^/t/[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil) {
            return "short:" + RoomCipher.encode(Data(address.utf8))
        }
        if ["x.com", "twitter.com", "mobile.twitter.com"].contains(name) {
            let parts = url.path.split(separator: "/")
            guard let status = parts.firstIndex(of: "status"), parts.indices.contains(status + 1) else { return nil }
            let id = String(parts[status + 1])
            return id.range(of: #"^[0-9]{5,25}$"#, options: .regularExpression) == nil ? nil : id
        }
        if name == "tiktok.com", let id = url.path.split(separator: "/").last,
           id.range(of: #"^[0-9]{10,22}$"#, options: .regularExpression) != nil,
           url.path.contains("/video/") {
            return "tiktok:" + id
        }
        return nil
    }

    private func originalSiteURL(_ site: String, _ value: String) -> URL? {
        switch site {
        case "douyin":
            return value.allSatisfy(\.isNumber) ? URL(string: "https://www.douyin.com/video/" + value) : nil
        case "tiktok":
            return value.allSatisfy(\.isNumber) ? URL(string: "https://www.tiktok.com/player/v1/" + value) : nil
        case "vimeo":
            guard value.range(of: #"^[0-9]+(?:~[0-9a-fA-F]{10})?$"#, options: .regularExpression) != nil else { return nil }
            return URL(string: "https://vimeo.com/" + value.replacingOccurrences(of: "~", with: "/"))
        case "twitch":
            guard value.range(of: #"^(?:v[0-9]+|c[A-Za-z0-9_-]+)$"#, options: .regularExpression) != nil else { return nil }
            let prefix = value.hasPrefix("v") ? "https://www.twitch.tv/videos/" : "https://clips.twitch.tv/"
            return URL(string: prefix + value.dropFirst())
        case "peertube":
            let parts = value.split(separator: "~", maxSplits: 1).map(String.init)
            guard parts.count == 2, ["framatube.org", "tilvids.com", "peertube.tv"].contains(parts[0]),
                  parts[1].range(of: #"^[A-Za-z0-9-]+$"#, options: .regularExpression) != nil else { return nil }
            return URL(string: "https://" + parts[0] + "/w/" + parts[1])
        default:
            return nil
        }
    }
}

extension RoomMedia {
    enum CodingKeys: String, CodingKey {
        case id, platform, rawId, text, handle, channelId, poster, durationMs, variants, aspect, pageUrl
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        platform = try? values.decode(String.self, forKey: .platform)
        rawId = try? values.decode(String.self, forKey: .rawId)
        text = try? values.decode(String.self, forKey: .text)
        handle = try? values.decode(String.self, forKey: .handle)
        channelId = try? values.decode(String.self, forKey: .channelId)
        poster = try? values.decode(String.self, forKey: .poster)
        durationMs = try? values.decode(Double.self, forKey: .durationMs)
        variants = try? values.decode([Variant].self, forKey: .variants)
        pageUrl = try? values.decode(String.self, forKey: .pageUrl)
        aspect = try? values.decode(Double.self, forKey: .aspect)
        if aspect == nil, let pair = try? values.decode([Double].self, forKey: .aspect),
           pair.count == 2, pair[0] > 0, pair[1] > 0 {
            aspect = pair[0] / pair[1]
        }
    }
}

struct RoomPlayback: Codable, Equatable {
    let itemId: String
    let paused: Bool
    let positionMs: Double
    let anchorServerMs: Double
    var rate: Double = 1
    var generation: String?
    var updatedBy: String?

    func position(at serverTime: Double) -> Double {
        (positionMs + (paused ? 0 : max(0, serverTime - anchorServerMs) * rate)) / 1000
    }
}

struct RoomEvent: Codable {
    var type: String
    var items: [RoomMedia]?
    var item: RoomMedia?
    var direct: DirectHLSPlayback?
    var catalogs: [HLSCatalog]?
    var catalogId: String?
    var cursor: String?
    var mode: String?
    var action: String?
    var text: String?
    var fromItemId: String?
    var toItemId: String?
    var selectItemId: String?
    var afterItemId: String?
    var itemId: String?
    var index: Int?
    var moveToFront: Bool?
    var autoPlay: Bool?
    var paused: Bool?
    var positionMs: Double?
    var anchorServerMs: Double?
    var rate: Double?
    var updatedBy: String?
    var seek: Bool?
    var version: IntentVersion?
    var generation: String?
    var requestId: String?
    var query: String?
    var platform: String?
    var batchId: String?
    var origin: String?
    var starter: Bool?
    var limit: Int?
    var userId: String?
    var expiresAt: Double?
    var sources: [RecommendationSource]?
    var excludeIds: [String]?
    var interestTopics: [String]?
    var message: String?
    var failures: [DiscoveryFailure]?
    var targetClient: String?
    var targetSession: String?
    var state: RoomRecovery?
    var signalProtocol: Int?

    enum CodingKeys: String, CodingKey {
        case type, items, item, direct, catalogs, catalogId, cursor, mode, action, text, fromItemId, toItemId, selectItemId, afterItemId
        case itemId, index, moveToFront, autoPlay, paused, positionMs, anchorServerMs, rate, updatedBy, seek
        case version, generation, requestId, targetClient, targetSession, state
        case query, platform, batchId, origin, starter, limit, userId, expiresAt, sources, excludeIds, interestTopics, message, failures
        case signalProtocol = "protocol"
    }
}

struct RoomRecovery: Codable {
    var items: [RoomMedia]
    var index: Int
    var playback: RoomPlayback?
    var versions: [String: IntentVersion]
    var generation: String
}

struct RoomCipher {
    enum Failure: Error { case invalidKey, invalidEnvelope }
    let roomId: String
    private let key: SymmetricKey

    init(roomId: String, roomKey: String) throws {
        guard let data = Self.decode(roomKey), data.count == 32 else { throw Failure.invalidKey }
        self.roomId = roomId
        key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: data),
            salt: Data(roomId.utf8), info: Data("wt-room-v1".utf8), outputByteCount: 32)
    }

    func seal(_ event: RoomEvent, sender: String, sequence: Int, slot: String? = nil, session: String? = nil) throws -> RoomEnvelope {
        var envelope = RoomEnvelope(roomId: roomId, senderId: sender, clientSeq: sequence,
                                    channel: slot == nil ? nil : "signal", slot: slot, sessionId: session)
        let body = try JSONEncoder().encode(event)
        guard body.count <= 46_000 else { throw Failure.invalidEnvelope }
        let sealed = try AES.GCM.seal(body, using: key, authenticating: aad(envelope))
        envelope.nonce = Self.encode(Data(sealed.nonce))
        envelope.ciphertext = Self.encode(sealed.ciphertext + sealed.tag)
        return envelope
    }

    func open(_ envelope: RoomEnvelope) throws -> RoomEvent {
        try open(envelope, as: RoomEvent.self)
    }

    func open<Value: Decodable>(_ envelope: RoomEnvelope, as type: Value.Type) throws -> Value {
        guard envelope.roomId == roomId, envelope.v == 1, envelope.clientSeq > 0,
              let nonce = Self.decode(envelope.nonce), nonce.count == 12,
              let data = Self.decode(envelope.ciphertext), data.count >= 16 else { throw Failure.invalidEnvelope }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce),
                                       ciphertext: data.dropLast(16), tag: data.suffix(16))
        return try JSONDecoder().decode(type, from: AES.GCM.open(box, using: key, authenticating: aad(envelope)))
    }

    private func aad(_ envelope: RoomEnvelope) throws -> Data {
        if envelope.channel == nil, envelope.slot == nil, envelope.sessionId == nil {
            return Data("v1|\(roomId)|\(envelope.senderId)|\(envelope.clientSeq)".utf8)
        }
        guard envelope.channel == "signal", let slot = envelope.slot,
              ["status", "request", "response"].contains(slot), let session = envelope.sessionId, !session.isEmpty else {
            throw Failure.invalidEnvelope
        }
        return try JSONSerialization.data(withJSONObject: [1, roomId, envelope.senderId, envelope.clientSeq,
                                                            "signal", slot, session], options: .withoutEscapingSlashes)
    }

    static func randomKey() -> String { SymmetricKey(size: .bits256).withUnsafeBytes { encode(Data($0)) } }
    static func publicKey(_ id: String) -> String { encode(Data(("wt-public-room-v1:" + id + "............").prefix(32).utf8)) }

    static func encode(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ value: String) -> Data? {
        guard value.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else { return nil }
        let base = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: base + String(repeating: "=", count: (4 - base.count % 4) % 4))
    }
}

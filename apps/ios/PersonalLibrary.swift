import CryptoKit
import Foundation
import SwiftUI
import zlib

struct LibraryPayload: Codable {
    var v = 1
    let iv: String
    let ct: String
    var zip: String?
}

enum LibraryCodec {
    enum Failure: Error { case invalidPayload, tooLarge }
    private static let key = SymmetricKey(data: Data(SHA256.hash(data: Data("wt-library-fixed-v1|123".utf8))))

    static func seal<T: Encodable>(_ value: T, user: String, kind: String) throws -> LibraryPayload {
        let plain = try JSONEncoder().encode(value)
        guard plain.count <= 8_000_000 else { throw Failure.tooLarge }
        let packed = try gzip(plain, writing: true)
        let compressed = packed.count < plain.count
        let sealed = try AES.GCM.seal(compressed ? packed : plain, using: key, authenticating: aad(user, kind))
        let ciphertext = RoomCipher.encode(sealed.ciphertext + sealed.tag)
        guard ciphertext.count <= 700_000 else { throw Failure.tooLarge }
        return LibraryPayload(iv: RoomCipher.encode(Data(sealed.nonce)), ct: ciphertext, zip: compressed ? "gzip" : nil)
    }

    static func open<T: Decodable>(_ payload: LibraryPayload, user: String, kind: String) throws -> T {
        guard payload.v == 1, payload.ct.count <= 700_000, payload.zip == nil || payload.zip == "gzip",
              let iv = RoomCipher.decode(payload.iv), iv.count == 12,
              let ciphertext = RoomCipher.decode(payload.ct), ciphertext.count >= 16 else { throw Failure.invalidPayload }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ciphertext.dropLast(16), tag: ciphertext.suffix(16))
        let bytes = try AES.GCM.open(box, using: key, authenticating: aad(user, kind))
        let plain = payload.zip == "gzip" ? try gzip(bytes, writing: false) : bytes
        return try JSONDecoder().decode(T.self, from: plain)
    }

    private static func aad(_ user: String, _ kind: String) -> Data {
        Data("wt-library-v1|\(user)|\(kind)".utf8)
    }

    private static func gzip(_ bytes: Data, writing: Bool) throws -> Data {
        var stream = z_stream()
        let size = Int32(MemoryLayout<z_stream>.size)
        let status = writing
            ? deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, size)
            : inflateInit2_(&stream, 31, ZLIB_VERSION, size)
        guard status == Z_OK else { throw Failure.invalidPayload }
        defer { if writing { deflateEnd(&stream) } else { inflateEnd(&stream) } }
        var input = Array(bytes)
        var output = Data()
        var chunk = [UInt8](repeating: 0, count: 32_768)
        let capacity = chunk.count
        try input.withUnsafeMutableBufferPointer { source in
            stream.next_in = source.baseAddress
            stream.avail_in = UInt32(source.count)
            while true {
                let result = chunk.withUnsafeMutableBufferPointer { buffer in
                    stream.next_out = buffer.baseAddress
                    stream.avail_out = UInt32(capacity)
                    return writing ? deflate(&stream, Z_FINISH) : inflate(&stream, Z_NO_FLUSH)
                }
                let generated = capacity - Int(stream.avail_out)
                guard output.count + generated <= 8_000_000 else { throw Failure.tooLarge }
                output.append(contentsOf: chunk.prefix(generated))
                if result == Z_STREAM_END { break }
                guard result == Z_OK, generated > 0 else { throw Failure.invalidPayload }
            }
        }
        return output
    }
}

struct FollowedAuthor: Codable, Identifiable, Equatable {
    var platform: String?
    var handle: String?
    var channelId: String?
    var name: String?
    var avatar: String?
    var addedAt: Double?
    var lastCheckedAt: Double?
    var lastItemId: String?
    var muted: Bool?

    var id: String {
        let key = channelId.flatMap { $0.isEmpty ? nil : $0 } ?? handle ?? ""
        return (platform == "youtube" ? "yt:" : "") + key.lowercased()
    }

    var title: String {
        if let handle, !handle.isEmpty { return "@" + handle }
        return name.flatMap { $0.isEmpty ? nil : $0 } ?? channelId ?? id
    }

    var url: URL? {
        if platform == "youtube" {
            if let channelId, channelId.range(of: #"^UC[A-Za-z0-9_-]{20,30}$"#, options: .regularExpression) != nil {
                return URL(string: "https://www.youtube.com/channel/" + channelId)
            }
            if let handle, handle.range(of: #"^[A-Za-z0-9_.-]{3,30}$"#, options: .regularExpression) != nil {
                return URL(string: "https://www.youtube.com/@" + handle)
            }
        } else if let handle, handle.range(of: #"^[A-Za-z0-9_]{1,30}$"#, options: .regularExpression) != nil {
            return URL(string: "https://x.com/" + handle)
        }
        return nil
    }

    static func author(of item: RoomMedia) -> Self? {
        guard item.providesFollow else { return nil }
        let handle = item.handle?.trimmingCharacters(in: CharacterSet(charactersIn: "@"))
        let value = Self(platform: item.id.hasPrefix("yt:") ? "youtube" : nil,
                         handle: handle, channelId: item.channelId, addedAt: Date().timeIntervalSince1970 * 1000)
        return value.url == nil ? nil : value
    }
}

@MainActor
final class PersonalLibrary: ObservableObject {
    private struct Cache: Codable {
        var favorites: [RoomMedia] = []
        var history: [RoomMedia] = []
        var follows: [FollowedAuthor] = []
        var seen: [String] = []
        var savedTopics: [String]?
        var topics: [String] {
            get { savedTopics ?? [] }
            set { savedTopics = newValue }
        }
        var pending: [String: [String: String]] = [:]
        var imported: Set<String> = []
    }

    private struct LibraryResponse: Decodable {
        struct Record: Decodable { let payload: LibraryPayload }
        let items: [String: Record]
    }

    private struct Write: Encodable { let kind: String; let payload: LibraryPayload }

    @Published private var cache: Cache
    @Published private var legacyIDs: Set<String>
    @Published private(set) var syncing = false
    @Published private(set) var syncMessage = ""
    private var scheduled: Task<Void, Never>?
    private let api: WatchAPI
    private let account: WatchAccount
    private let token: String
    private let cacheKey: String
    private let legacyKey: String

    init(api: WatchAPI, account: WatchAccount, token: String) {
        self.api = api
        self.account = account
        self.token = token
        let scope = api.identity + ":" + account.id
        cacheKey = "personal-library:" + scope
        legacyKey = "favorite-ids:" + scope
        cache = UserDefaults.standard.data(forKey: cacheKey).flatMap { try? JSONDecoder().decode(Cache.self, from: $0) } ?? Cache()
        let legacy = UserDefaults.standard.string(forKey: legacyKey) ?? ""
        legacyIDs = Set(legacy.split(separator: "\n").map(String.init))
    }

    var favorites: [RoomMedia] { cache.favorites }
    var legacyFavorites: [RoomMedia] {
        let migrated = Set(cache.favorites.map(\.id))
        return legacyIDs.subtracting(migrated).sorted()
            .map { RoomMedia(id: $0) }.filter { $0.original != nil }
    }
    var history: [RoomMedia] { cache.history }
    var userID: String { account.id }
    var follows: [FollowedAuthor] { cache.follows }
    var seen: [String] { cache.seen }
    var topics: [String] { cache.topics }

    func collectionSession(_ collection: SoloCollection, startingAt itemID: String) -> RoomConnection? {
        let items = collection == .favorites ? favorites + legacyFavorites : history
        return RoomConnection(soloAPI: api, accountToken: token, collection: collection, items: items, startingAt: itemID)
    }

    func addTopic(_ input: String) -> String? {
        let normalized = input.components(separatedBy: .controlCharacters).joined(separator: " ")
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let topic = String(decoding: normalized.utf16.prefix(40), as: UTF16.self)
        let id = topic.lowercased()
        guard !topic.isEmpty else { return "请输入关键词。" }
        guard !topics.contains(where: { $0.lowercased() == id }) else { return "已保存这个关键词。" }
        guard topics.count < 16 else { return "最多可保存 16 个关键词。" }
        cache.topics.insert(topic, at: 0)
        changed("topics", id: id)
        return nil
    }

    func removeTopic(_ topic: String) {
        let id = topic.lowercased()
        cache.topics.removeAll { $0.lowercased() == id }
        changed("topics", id: id)
    }

    func isFavorite(_ item: RoomMedia) -> Bool {
        legacyIDs.contains(item.id) || cache.favorites.contains { $0.id == item.id }
    }

    func importLegacy(_ items: [RoomMedia]) {
        guard !legacyIDs.isEmpty else { return }
        for item in items where legacyIDs.remove(item.id) != nil {
            if !isFavorite(item) { addFavorite(item) }
        }
        saveLegacy()
    }

    func removeLegacy(_ item: RoomMedia) {
        legacyIDs.remove(item.id)
        saveLegacy()
    }

    func toggleFavorite(_ item: RoomMedia) {
        if isFavorite(item) {
            removeLegacy(item)
            cache.favorites.removeAll { $0.id == item.id }
            changed("favorites", id: item.id)
        } else { addFavorite(item) }
    }

    private func addFavorite(_ item: RoomMedia) {
        cache.favorites.insert(item, at: 0)
        cache.favorites = Array(cache.favorites.prefix(300))
        changed("favorites", id: item.id)
    }

    private func saveLegacy() {
        UserDefaults.standard.set(legacyIDs.sorted().joined(separator: "\n"), forKey: legacyKey)
    }

    func toggleFollow(_ author: FollowedAuthor) {
        if follows.contains(where: { $0.id == author.id }) { cache.follows.removeAll { $0.id == author.id } }
        else {
            guard cache.follows.count < 50 else { syncMessage = "关注已达到 50 位上限。"; return }
            cache.follows.insert(author, at: 0)
        }
        changed("follows", id: author.id)
    }

    func record(_ item: RoomMedia) {
        guard cache.history.first?.id != item.id else { return }
        cache.history.removeAll { $0.id == item.id }
        cache.history.insert(item, at: 0)
        cache.history = Array(cache.history.prefix(100))
        cache.seen.removeAll { $0 == item.id }
        cache.seen.append(item.id)
        cache.seen = Array(cache.seen.suffix(1_000))
        changed("seen", id: item.id)
    }

    private func changed(_ kind: String, id: String) {
        cache.pending[kind, default: [:]][id] = UUID().uuidString
        save()
        scheduleSync()
    }

    private func save() {
        if let bytes = try? JSONEncoder().encode(cache) { UserDefaults.standard.set(bytes, forKey: cacheKey) }
    }

    private func scheduleSync() {
        scheduled?.cancel()
        scheduled = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 700_000_000) }
            catch { return }
            self?.scheduled = nil
            await self?.sync()
        }
    }

    func sync() async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        syncMessage = "正在同步…"
        do {
            let response: LibraryResponse = try await api.get("/api/me/library", token: token)
            var allSucceeded = true
            do { try await syncKind("favorites", response: response, storage: \Cache.favorites, limit: 300, id: { $0.id }) }
            catch { allSucceeded = false }
            do { try await syncKind("follows", response: response, storage: \Cache.follows, limit: 50, id: { $0.id }) }
            catch { allSucceeded = false }
            do { try await syncKind("seen", response: response, storage: \Cache.seen, limit: 1_000, newestLast: true, id: { $0 }) }
            catch { allSucceeded = false }
            do { try await syncKind("topics", response: response, storage: \Cache.topics, limit: 16, id: { $0.lowercased() }) }
            catch { allSucceeded = false }
            importLegacy(cache.favorites)
            syncMessage = allSucceeded ? "已同步" : "部分资料未同步，本机改动已保留。"
            if allSucceeded, cache.pending.values.contains(where: { !$0.isEmpty }) { scheduleSync() }
        } catch {
            syncMessage = "同步未完成，本机改动已保留。"
        }
    }

    private func syncKind<T: Codable>(_ kind: String, response: LibraryResponse,
                                      storage: WritableKeyPath<Cache, [T]>, limit: Int, newestLast: Bool = false,
                                      id: (T) -> String) async throws {
        let changes = cache.pending[kind] ?? [:]
        let local = cache[keyPath: storage]
        let remote: [T] = try response.items[kind].map { try LibraryCodec.open($0.payload, user: account.id, kind: kind) } ?? []
        let initial = !cache.imported.contains(kind)
        let retained = remote.filter { changes[id($0)] == nil }
        let changed = local.filter { initial || changes[id($0)] != nil }
        let ordered = newestLast ? retained + changed : changed + retained
        var ids = Set<String>()
        let unique = (newestLast ? Array(ordered.reversed()) : ordered).filter { ids.insert(id($0)).inserted }
        cache[keyPath: storage] = newestLast ? Array(unique.prefix(limit).reversed()) : Array(unique.prefix(limit))
        save()
        if !changes.isEmpty || (initial && !local.isEmpty) {
            let payload = try LibraryCodec.seal(cache[keyPath: storage], user: account.id, kind: kind)
            let _: WatchAPI.Empty = try await api.post("/api/me/library", token: token, method: "PUT", body: Write(kind: kind, payload: payload))
            for (key, revision) in changes where cache.pending[kind]?[key] == revision { cache.pending[kind]?[key] = nil }
        }
        cache.imported.insert(kind)
        save()
    }
}

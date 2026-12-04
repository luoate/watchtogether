import Foundation
import Security
import SwiftUI

struct WatchAccount: Codable {
    let id: String
    let username: String
    let displayName: String
}

struct AccountReply: Decodable {
    let user: WatchAccount
    let token: String?
}

struct RoomInfo: Decodable, Identifiable {
    let roomId: String
    let mode: String
    let visibility: String
    let name: String?
    var id: String { roomId }
}

struct RoomList: Decodable { let rooms: [RoomInfo] }

enum SoloCollection: String {
    case favorites = "收藏播放"
    case history = "历史播放"
    case catalog = "站点播放"
}

struct HLSCatalogError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct InvitationReply: Decodable {
    let roomId: String
    let isOwner: Bool
    let state: String
}

struct RelayError: LocalizedError {
    let status: Int
    let code: String

    var errorDescription: String? {
        switch code {
        case "auth_required": return "登录已失效，请重新登录。"
        case "account_not_found": return "找不到这个账号，请联系管理员。"
        case "bad_username": return "请检查用户名。"
        case "computer_offline": return "电脑端解析服务未连接，请检查 daemon 和站点设置。"
        case "solo_resolver_offline": return "电脑端的单人解析未在线，请检查 daemon 是否连接到当前站点。"
        case "solo_resolver_failed": return "电脑端未能解析这次请求。"
        case "solo_resolver_timeout": return "电脑端响应超时，请重试。"
        case "computer_room_timeout": return "电脑端在线，但尚未加入此房间。请检查 daemon 的房间状态后重试。"
        case "computer_owner_required": return "请让房主连接电脑端解析服务。"
        case "room_full": return "房间已满。"
        case "room_private": return "这是私人房间。"
        case "room_not_found": return "房间不存在或已经过期。"
        case "invitation_expired": return "邀请已过期。"
        case "missing_key": return "请粘贴包含密钥的完整房间链接。"
        case "invalid_server": return "请输入有效的 HTTPS 站点地址。模拟器也可使用本机预览地址。"
        case "invitation_waiting": return "等待朋友接受这个邀请。"
        case "invalid_link": return "请输入本站房间号或完整链接。"
        default: return "请求失败（\(status)），请重试。"
        }
    }
}

struct WatchAPI {
    struct Empty: Codable {}
    private struct ErrorBody: Decodable { let error: String }

    let base: URL
    let http: URLSession

    init?(input: String) {
        guard let url = URL(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.host != nil, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/" else { return nil }
        let local = ["localhost", "127.0.0.1"].contains(url.host ?? "")
        guard url.scheme == "https" || (url.scheme == "http" && local) else { return nil }
        base = url
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        http = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
    }

    var identity: String { base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) }

    func get<Result: Decodable>(_ path: String, token: String? = nil) async throws -> Result {
        try await request(path, token: token, method: "GET", body: nil)
    }

    func post<Result: Decodable, Body: Encodable>(_ path: String, token: String? = nil,
                  method: String = "POST", body: Body) async throws -> Result {
        try await request(path, token: token, method: method, body: JSONEncoder().encode(body))
    }

    private func request<Result: Decodable>(_ path: String, token: String?, method: String, body: Data?) async throws -> Result {
        let endpoint = URL(string: path, relativeTo: base)!.absoluteURL
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await http.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(response.statusCode) else {
            let code = (try? JSONDecoder().decode(ErrorBody.self, from: data).error) ?? ""
            throw RelayError(status: response.statusCode, code: code)
        }
        return try JSONDecoder().decode(Result.self, from: data)
    }

    func roomURL(_ id: String, key: String?) -> URL {
        var url = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        url.path = "/s/" + id
        if let key { url.fragment = "k=" + key }
        return url.url!
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}

enum Credentials {
    private static let service = "local.watchtogether.ios"
    static func read(_ account: String) -> String? {
        var query = key(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func save(_ value: String, for account: String) {
        let query = key(account)
        let data = Data(value.utf8)
        let update = [kSecValueData as String: data]
        if SecItemUpdate(query as CFDictionary, update as CFDictionary) == errSecItemNotFound {
            var insert = query
            insert[kSecValueData as String] = data
            insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(insert as CFDictionary, nil)
        }
    }

    static func remove(_ account: String) { SecItemDelete(key(account) as CFDictionary) }

    private static func key(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }
}

enum RoomLink {
    case room(id: String, key: String?)
    case invitation(id: String, key: String)

    static func parse(_ input: String, api: WatchAPI) throws -> Self {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if validRoom(value.uppercased()) { return .room(id: value.uppercased(), key: nil) }
        guard let url = URLComponents(string: value), let origin = URLComponents(url: api.base, resolvingAgainstBaseURL: false),
              url.host?.lowercased() == origin.host?.lowercased(), url.scheme == origin.scheme,
              (url.port ?? (url.scheme == "https" ? 443 : 80)) == (origin.port ?? (origin.scheme == "https" ? 443 : 80)),
              url.user == nil, url.password == nil else { throw RelayError(status: 400, code: "invalid_link") }
        let parts = url.path.split(separator: "/").map(String.init)
        let fragment = url.fragment ?? ""
        let key = fragment.split(separator: "&").first { $0.hasPrefix("k=") }.map { String($0.dropFirst(2)) }
        let validated = key.flatMap { $0.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil ? $0 : nil }
        guard parts.count == 2 else { throw RelayError(status: 400, code: "invalid_link") }
        if ["r", "s"].contains(parts[0]), validRoom(parts[1].uppercased()) {
            return .room(id: parts[1].uppercased(), key: validated)
        }
        if parts[0] == "i", let validated,
           parts[1].range(of: #"^[A-Za-z0-9_-]{32,64}$"#, options: .regularExpression) != nil {
            return .invitation(id: parts[1], key: validated)
        }
        throw RelayError(status: 400, code: "invalid_link")
    }

    private static func validRoom(_ id: String) -> Bool {
        id.range(of: #"^[A-Z0-9]{6}$"#, options: .regularExpression) != nil
    }
}

private struct Peer: Decodable {
    let clientId: String
    let sessionId: String
    let name: String
}

private struct Snapshot: Decodable {
    let token: String?
    let participants: [Peer]
    let envelopes: [RoomEnvelope]
    let signals: [RoomEnvelope]
    let serverTime: Double
    let signalSupported: Bool?
    let mode: String?
    let agentConnected: Bool?
}

@MainActor
final class RoomConnection: ObservableObject {
    let api: WatchAPI
    @Published private(set) var info: RoomInfo
    let invite: URL?
    private let accountToken: String
    private let cipher: RoomCipher?
    private let roomKey: String?
    private var discoveryID: String?
    private var queueRecommendations = false
    private var discoveryTimeout: Task<Void, Never>?
    @Published private(set) var agentConnected = false
    @Published private(set) var discoveryBusy = false
    @Published private(set) var discoverySource: VideoSource?
    @Published private(set) var discoveryMessage = ""
    @Published private(set) var discoveryItems: [RoomMedia] = []
    @Published private(set) var soloFeedLoading = false
    @Published private(set) var soloFeedMessage = ""
    @Published private(set) var resolvingMediaID: String?
    @Published private(set) var directStreams: [String: DirectHLSPlayback] = [:]
    private var mediaResolveRequest: UUID?
    private var soloFeedID: String?
    private var soloStarterConsumed = false
    private var soloInitialLoaded = false
    private var soloFeedRetryAfter: [VideoSource: Date] = [:]
    private let client = "ios-" + UUID().uuidString.lowercased()
    private let session = UUID().uuidString.lowercased()

    @Published private(set) var state = RoomState()
    @Published private(set) var connected = false
    @Published private(set) var status = "正在连接"
    @Published private(set) var count = 0
    @Published private(set) var sending = false
    private var run: Task<Void, Never>?
    private var epoch = 0
    private var token: String?
    private var cursor = 0
    private var sequence = 0
    private var clockOffset = 0.0
    private var signalSequences: [String: Int] = [:]
    private var recoveryRequest: String?
    private var supportsSignals = false
    let soloCollection: SoloCollection?

    init(api: WatchAPI, info: RoomInfo, key: String, accountToken: String) throws {
        self.api = api
        self.info = info
        self.invite = api.roomURL(info.roomId, key: info.visibility == "public" ? nil : key)
        self.accountToken = accountToken
        self.roomKey = key
        self.cipher = try RoomCipher(roomId: info.roomId, roomKey: key)
        self.soloCollection = nil
    }

    init(soloAPI api: WatchAPI, accountToken: String, collection: SoloCollection? = nil) {
        self.api = api
        self.accountToken = accountToken
        self.info = RoomInfo(roomId: "local-solo", mode: "local-solo", visibility: "private", name: nil)
        self.invite = nil
        self.cipher = nil
        self.soloCollection = collection
        self.roomKey = nil
        connected = true
        status = "单人观看"
    }

    convenience init?(soloAPI api: WatchAPI, accountToken: String, collection: SoloCollection,
                      items: [RoomMedia], startingAt itemID: String) {
        self.init(soloAPI: api, accountToken: accountToken, collection: collection)
        guard state.openCollection(items, at: itemID, time: serverTime) else { return nil }
    }

    var isLocalSolo: Bool { cipher == nil }

    func loadHLSCatalogs() async throws -> [HLSCatalog] {
        let reply = try await requestHLSCatalog(RoomEvent(type: "solo:hls:catalogs"))
        return reply.catalogs ?? []
    }

    func loadHLSCatalogPage(id: String, cursor: String?) async throws -> (items: [RoomMedia], cursor: String?) {
        let reply = try await requestHLSCatalog(RoomEvent(type: "solo:hls:list", catalogId: id, cursor: cursor))
        let items = (reply.items ?? []).filter { $0.isDirectHLS && $0.original != nil }
        return (items, reply.cursor)
    }

    private func requestHLSCatalog(_ input: RoomEvent) async throws -> RoomEvent {
        guard isLocalSolo, connected else { throw HLSCatalogError(message: "单人连接尚未就绪。") }
        var event = input
        let requestID = "ios-catalog-" + UUID().uuidString.lowercased()
        event.requestId = requestID
        let replies = try await SoloResolver(api: api, token: accountToken).resolve(event) {
            self.connected && !Task.isCancelled
        }
        guard let reply = replies.first(where: { $0.requestId == requestID && $0.type == event.type }) else {
            let reason = replies.first(where: { $0.requestId == requestID && $0.type == "agent:error" })?.message
            throw HLSCatalogError(message: reason ?? "电脑端没有返回 HLS 列表，请检查 daemon 版本。")
        }
        return reply
    }

    func openHLSCatalog(_ items: [RoomMedia], startingAt itemID: String) -> RoomConnection? {
        guard isLocalSolo else { return nil }
        return RoomConnection(soloAPI: api, accountToken: accountToken, collection: .catalog,
                              items: items, startingAt: itemID)
    }

    private var path: String { "/api/rooms/" + info.roomId }
    private var localTime: Double { Date().timeIntervalSince1970 * 1000 }
    var serverTime: Double { localTime + clockOffset }
    var isSolo: Bool { info.mode == "solo" }

    func start() {
        if isLocalSolo { connected = true; return }
        guard run == nil else { return }
        epoch += 1
        let current = epoch
        run = Task { [weak self] in await self?.loop(epoch: current) }
    }

    func suspend(leaving: Bool = false, position: Double? = nil) {
        epoch += 1
        run?.cancel()
        run = nil
        connected = false
        if isLocalSolo {
            soloFeedID = nil
            soloFeedLoading = false
            mediaResolveRequest = nil
            resolvingMediaID = nil
            if let playback = state.playback, !playback.paused {
                applyLocal(RoomEvent(type: "playback", itemId: playback.itemId, paused: true,
                                     positionMs: (position ?? playback.position(at: serverTime)) * 1_000,
                                     anchorServerMs: serverTime, rate: playback.rate))
            }
            finishDiscovery(leaving || !discoveryBusy ? "" : "找片已暂停，请重试。")
            return
        }
        if leaving {
            finishDiscovery("")
        }
        if leaving, let token {
            self.token = nil
            let endpoint = path + "/leave"
            let api = api
            Task { let _: WatchAPI.Empty? = try? await api.post(endpoint, token: token, body: WatchAPI.Empty()) }
        }
    }

    func resolvePlaybackIfNeeded(_ item: RoomMedia, refresh: Bool = false) async {
        let page = item.isDirectHLS ? item.original : nil
        let legacyX = soloCollection != nil && item.url == nil && item.original?.host == "x.com"
        guard isLocalSolo, connected, state.current?.id == item.id, !Task.isCancelled,
              (page != nil && (refresh || directStreams[item.id] == nil)) || legacyX else { return }
        let request = UUID()
        mediaResolveRequest = request
        resolvingMediaID = item.id
        defer {
            if mediaResolveRequest == request {
                mediaResolveRequest = nil
                resolvingMediaID = nil
            }
        }

        let id = "ios-collection-" + request.uuidString.lowercased()
        let event = page.map { RoomEvent(type: "solo:hls", requestId: id, query: $0.absoluteString) }
            ?? RoomEvent(type: "agent:fetch", mode: "append", itemId: item.id, requestId: id)
        guard let replies = try? await SoloResolver(api: api, token: accountToken).resolve(event, isCurrent: {
            self.mediaResolveRequest == request && self.state.current?.id == item.id && !Task.isCancelled
        }), mediaResolveRequest == request, !Task.isCancelled,
              let reply = replies.first(where: { $0.requestId == id }),
              let media = reply.item, media.id == item.id else { return }
        if page != nil {
            guard let stream = reply.direct, stream.playlist != nil else { return }
            directStreams[item.id] = stream
        } else if media.url == nil {
            return
        }
        state.updateCurrentMedia(media)
    }

    private func loop(epoch current: Int) async {
        var delay: UInt64 = 500_000_000
        var lastActivity = 0.0
        defer { if epoch == current { run = nil } }
        while epoch == current, !Task.isCancelled {
            do {
                let requestStart = localTime
                let snapshot: Snapshot
                let joining = token == nil
                if joining {
                    snapshot = try await api.post(path + "/join", body: [
                        "clientId": client, "sessionId": session, "sessionToken": accountToken,
                    ])
                } else {
                    snapshot = try await api.get(path + "/poll?after=\(cursor)", token: token)
                }
                guard epoch == current, !Task.isCancelled else { return }
                let recovered = !connected
                clockOffset = snapshot.serverTime - (requestStart + localTime) / 2
                if joining { token = snapshot.token }
                guard token != nil else { throw URLError(.badServerResponse) }
                if let mode = snapshot.mode, mode != info.mode {
                    info = RoomInfo(roomId: info.roomId, mode: mode, visibility: info.visibility, name: info.name)
                }
                agentConnected = snapshot.agentConnected == true
                apply(snapshot)
                connected = true
                status = "已连接"
                supportsSignals = snapshot.signalSupported == true
                if supportsSignals, !isSolo {
                    if recovered { await requestRecovery() }
                    await handleSignals(snapshot)
                }
                if state.playback?.paused == false, serverTime - lastActivity > 70_000 {
                    lastActivity = serverTime
                    let _: WatchAPI.Empty? = try? await api.post(path + "/activity", token: token, body: ["playing": true])
                }
                delay = 600_000_000
            } catch {
                guard epoch == current, !Task.isCancelled else { return }
                connected = false
                if let error = error as? RelayError {
                    if error.status == 401, token != nil { token = nil }
                    else if [401, 403, 404, 409, 410].contains(error.status) {
                        status = error.localizedDescription
                        return
                    }
                }
                status = "连接中断，正在重连"
                delay = min(delay * 2, 5_000_000_000)
            }
            try? await Task.sleep(nanoseconds: delay)
        }
    }

    private func apply(_ snapshot: Snapshot) {
        guard let cipher else { return }
        var nextState = state
        count = snapshot.participants.filter { $0.clientId != "" }.count
        let names = Dictionary(snapshot.participants.map { ($0.clientId, $0.name) }, uniquingKeysWith: { first, _ in first })
        for envelope in snapshot.envelopes.sorted(by: { ($0.seq ?? 0) < ($1.seq ?? 0) }) {
            guard let seq = envelope.seq, seq > cursor else { continue }
            cursor = seq
            guard envelope.roomId == info.roomId, envelope.channel == nil, let event = try? cipher.open(envelope) else { continue }
            receiveDiscovery(event)
            nextState.receive(event, envelope: envelope, author: envelope.senderId == client ? "我" : (names[envelope.senderId] ?? "房间成员"))
        }
        if !snapshot.envelopes.isEmpty { state = nextState }
    }

    func discover(_ input: String, source: VideoSource, userID: String, watched: [String],
                  recommend: Bool = false, addToQueue: Bool = false, topics: [String] = []) async {
        guard connected, soloCollection == nil, !discoveryBusy else { return }
        let input = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = "browse-" + UUID().uuidString.lowercased()
        var event: RoomEvent
        if recommend {
            event = RoomEvent(type: "recommend:request", mode: "random", requestId: id,
                              platform: source.rawValue, batchId: id, origin: "manual", userId: userID,
                              sources: source.recommendationSources.map { RecommendationSource(kind: "explore", platform: $0, weight: 1) })
        } else if let itemID = RoomMedia.resolverID(input) {
            event = RoomEvent(type: "agent:fetch", mode: "append", itemId: itemID, requestId: id)
        } else if isLocalSolo, let page = DirectHLSPlayback.httpsURL(input) {
            event = RoomEvent(type: "solo:hls", requestId: id, query: page.absoluteString)
        } else if input.hasPrefix("http://") || input.hasPrefix("https://") {
            discoverySource = source
            discoveryItems = []
            discoveryMessage = "暂时无法识别这个视频链接。"
            return
        } else if !input.isEmpty {
            event = RoomEvent(type: "search:request", requestId: id, query: String(input.prefix(500)), platform: source.rawValue, userId: userID)
        } else { return }
        if recommend { event.interestTopics = topics }
        event.excludeIds = Array(Set(watched.suffix(300) + state.items.map(\.id)))
        discoveryBusy = true
        discoverySource = source
        discoveryID = id
        queueRecommendations = recommend && addToQueue
        discoveryItems = []
        discoveryMessage = agentConnected || isLocalSolo ? "正在获取视频…" : "正在等电脑端加入房间…"
        do {
            if isLocalSolo {
                if recommend { event.expiresAt = serverTime + 80_000 }
                let replies = try await SoloResolver(api: api, token: accountToken).resolve(event) { self.discoveryID == id }
                guard discoveryID == id else { return }
                agentConnected = true
                let results = replies.filter {
                    $0.requestId == id && ["item", "solo:hls:item", "search:items", "recommend:items", "agent:error"].contains($0.type)
                }
                guard !results.isEmpty else {
                    finishDiscovery("电脑端没有返回与本次请求匹配的结果。")
                    return
                }
                for reply in results {
                    if reply.type == "solo:hls:item" {
                        await openDirectHLS(reply)
                        continue
                    }
                    if reply.type == "item" { applyLocal(reply) }
                    receiveDiscovery(reply)
                }
                return
            }
            try await connectResolver()
            guard discoveryID == id else { return }
            discoveryMessage = "正在获取视频…"
            if recommend { event.expiresAt = serverTime + 80_000 }
            guard await send(event) else { throw URLError(.networkConnectionLost) }
            // The encrypted reply arrives through the room poll, independently of this request.
            guard discoveryID == id else { return }
            discoveryTimeout = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: 95_000_000_000) } catch { return }
                if self?.discoveryID == id { self?.finishDiscovery("电脑端响应超时，请重试。") }
            }
        } catch {
            if discoveryID == id {
                if isLocalSolo { agentConnected = false }
                finishDiscovery(error.localizedDescription)
            }
        }
    }

    private func openDirectHLS(_ event: RoomEvent) async {
        guard let item = event.item, item.isDirectHLS, item.original != nil,
              let stream = event.direct, stream.playlist != nil else {
            finishDiscovery("电脑端没有返回可播放的 HLS 地址。")
            return
        }
        directStreams[item.id] = stream
        if !state.items.contains(where: { $0.id == item.id }) {
            let count = await enqueue([item], reclaimPlayed: true, autoplay: true)
            guard discoveryID == event.requestId else { return }
            guard count > 0 else {
                directStreams[item.id] = nil
                finishDiscovery("队列已满，暂时无法添加视频。")
                return
            }
        }
        if state.current?.id != item.id {
            applyLocal(RoomEvent(type: "queue:jump", toItemId: item.id, paused: false))
        }
        finishDiscovery("HLS 视频已就绪。")
    }

    func fillSoloQueue(source: VideoSource, userID: String, watched: [String], topics: [String],
                       automatic: Bool) async {
        let initial = state.items.isEmpty && !soloInitialLoaded
        let canUseStarter = source == .x || source == .mixed
        let starter = initial && canUseStarter && !soloStarterConsumed
        guard isLocalSolo, soloCollection == nil, connected, !Task.isCancelled, soloFeedID == nil, !discoveryBusy,
              initial || automatic, state.upcomingCount < 4,
              soloFeedRetryAfter[source, default: .distantPast] <= .now else { return }
        let capacity = 100 - state.items.count + max(0, state.index)
        let limit = min(4 - state.upcomingCount, capacity)
        guard limit > 0 else { return }

        let id = "ios-feed-" + UUID().uuidString.lowercased()
        soloFeedID = id
        soloFeedLoading = true
        soloFeedMessage = ""
        defer {
            if soloFeedID == id {
                soloFeedID = nil
                soloFeedLoading = false
            }
        }

        let excluded = Array(Set(watched.suffix(1_000) + state.items.map(\.id)))
        let event = RoomEvent(type: "recommend:request", mode: "random", requestId: id, platform: source.rawValue,
                              batchId: id, origin: starter ? "initial" : "auto", starter: starter, limit: limit,
                              userId: userID, expiresAt: serverTime + 80_000,
                              sources: source.recommendationSources.map { RecommendationSource(kind: "explore", platform: $0, weight: 1) },
                              excludeIds: excluded, interestTopics: topics)
        do {
            let replies = try await SoloResolver(api: api, token: accountToken).resolve(event) {
                self.soloFeedID == id && !Task.isCancelled
            }
            guard soloFeedID == id, !Task.isCancelled else { return }
            agentConnected = true
            guard let result = replies.first(where: { $0.requestId == id && $0.type == "recommend:items" }) else {
                soloFeedMessage = replies.first(where: { $0.requestId == id })?.message ?? "电脑端没有返回推荐。"
                soloFeedRetryAfter[source] = .now.addingTimeInterval(30)
                return
            }
            if starter { soloStarterConsumed = true }
            // The viewer may have added videos or swiped while the resolver was running.
            let needed = max(0, 4 - state.upcomingCount)
            let count = await enqueue(Array((result.items ?? []).prefix(needed)), reclaimPlayed: true, autoplay: true)
            if count > 0 {
                soloInitialLoaded = true
            } else if !starter && needed > 0 {
                soloFeedMessage = result.failures?.first?.message ?? "电脑端暂时没有可补充的视频。"
                soloFeedRetryAfter[source] = .now.addingTimeInterval(30)
            }
        } catch {
            guard soloFeedID == id, !Task.isCancelled else { return }
            if !discoveryBusy { agentConnected = false }
            soloFeedMessage = error.localizedDescription
            soloFeedRetryAfter[source] = .now.addingTimeInterval(30)
        }
    }

    private func connectResolver() async throws {
        if agentConnected { return }
        let key: ComputerKey = try await api.get("/api/computer/key")
        guard let roomKey, key.publicKey != nil else { throw RelayError(status: 409, code: "computer_offline") }
        let wrapper = try key.wrap(roomKey, roomId: info.roomId)
        do {
            let _: WatchAPI.Empty = try await api.post(path + "/computer-key", token: accountToken, method: "PUT",
                                                        body: ["wrappedKey": wrapper])
        } catch let error as RelayError where error.status == 403 {
            throw RelayError(status: 409, code: "computer_owner_required")
        }
        for _ in 0..<50 {
            if agentConnected { return }
            guard connected, discoveryID != nil else { throw CancellationError() }
            try await Task.sleep(nanoseconds: 600_000_000)
        }
        throw RelayError(status: 409, code: "computer_room_timeout")
    }

    private func receiveDiscovery(_ event: RoomEvent) {
        guard let id = discoveryID, event.requestId == id else { return }
        switch event.type {
        case "search:items", "recommend:items":
            var seen = Set<String>()
            discoveryItems = Array((event.items ?? []).filter {
                ($0.url != nil || $0.original != nil) && seen.insert($0.id).inserted
            }.prefix(100))
            if event.type == "recommend:items", queueRecommendations, !discoveryItems.isEmpty {
                queueRecommendations = false
                discoveryTimeout?.cancel()
                discoveryTimeout = nil
                let items = discoveryItems
                Task { await self.queueDiscovery(items, requestID: id) }
            } else {
                finishDiscovery(discoveryItems.isEmpty ? (event.failures?.first?.message ?? "没有找到可用视频。") : "")
            }
        case "agent:error": finishDiscovery(event.message ?? "电脑端无法处理此请求。")
        case "item":
            if let item = event.item, item.url != nil || item.original != nil {
                finishDiscovery("视频已解析并加入队列。")
            } else { finishDiscovery("电脑端返回的视频没有可用地址。") }
        default: break
        }
    }

    private func finishDiscovery(_ message: String) {
        discoveryTimeout?.cancel()
        discoveryTimeout = nil
        discoveryID = nil
        queueRecommendations = false
        discoveryBusy = false
        discoveryMessage = message
    }

    private func queueDiscovery(_ items: [RoomMedia], requestID: String) async {
        guard discoveryID == requestID else { return }
        let count = await enqueue(items, autoplay: isLocalSolo)
        guard discoveryID == requestID else { return }
        finishDiscovery(count > 0 ? "已将 \(count) 条推荐加入队列。" : "暂时无法加入队列。可在找片里重试。")
    }

    func enqueue(_ item: RoomMedia) async -> Bool { await enqueue([item]) > 0 }

    private func enqueue(_ candidates: [RoomMedia], reclaimPlayed: Bool = false, autoplay: Bool = false) async -> Int {
        var seen = Set(state.items.map(\.id))
        var items: [RoomMedia] = []
        let reclaimable = reclaimPlayed ? max(0, state.index) : 0
        for candidate in candidates {
            guard state.items.count + items.count < 100 + reclaimable else { break }
            guard candidate.url != nil || candidate.original != nil else { continue }
            guard seen.insert(candidate.id).inserted else { continue }
            let batch = items + [candidate]
            guard let bytes = try? JSONEncoder().encode(batch), bytes.count <= 40_000 else { continue }
            items = batch
        }
        guard !items.isEmpty, connected, soloCollection == nil else { return 0 }
        let overflow = state.items.count + items.count - 100
        if overflow > 0 {
            var trimmed = state
            trimmed.discardOldestPlayed(overflow)
            state = trimmed
            let retainedIDs = Set(trimmed.items.map(\.id) + items.map(\.id))
            directStreams = directStreams.filter { retainedIDs.contains($0.key) }
        }
        guard await send(RoomEvent(type: "queue:add", items: items, autoPlay: autoplay ? true : nil)) else { return 0 }
        return items.count
    }

    func enableSharing() async {
        guard isSolo else { return }
        do {
            let updated: RoomInfo = try await api.post(path, token: accountToken, method: "PATCH", body: ["mode": "shared"])
            info = updated
        } catch {
            status = error.localizedDescription
        }
    }

    private func applyLocal(_ input: RoomEvent) {
        var nextState = state
        let event = nextState.stamp(input, actor: client + "/" + session)
        sequence += 1
        let envelope = RoomEnvelope(roomId: info.roomId, senderId: client, clientSeq: sequence, serverTime: serverTime)
        nextState.receive(event, envelope: envelope, author: "我")
        state = nextState
    }

    func send(_ input: RoomEvent) async -> Bool {
        guard connected else { return false }
        if isLocalSolo {
            if soloCollection != nil, !["playback", "queue:jump", "queue:next", "queue:prev"].contains(input.type) {
                return false
            }
            applyLocal(input)
            return true
        }
        guard let token, let cipher, !sending else { return false }
        sending = true
        defer { sending = false }
        let current = epoch
        var nextState = state
        let event = nextState.stamp(input, actor: client + "/" + session)
        state = nextState
        do {
            sequence += 1
            let envelope = try cipher.seal(event, sender: client, sequence: sequence)
            // Retrying the same envelope is safe because the Worker deduplicates sender + sequence.
            do {
                let _: WatchAPI.Empty = try await api.post(path + "/messages", token: token, body: envelope)
            } catch let error as URLError where [.timedOut, .networkConnectionLost].contains(error.code) {
                guard current == epoch else { return false }
                let _: WatchAPI.Empty = try await api.post(path + "/messages", token: token, body: envelope)
            }
            return current == epoch
        } catch {
            if current == epoch { status = error.localizedDescription }
            return false
        }
    }

    private func requestRecovery() async {
        let id = UUID().uuidString
        recoveryRequest = id
        await signal(RoomEvent(type: "SYNC_REQUEST", requestId: id, targetClient: client,
                               targetSession: session, signalProtocol: 2), slot: "request")
    }

    private func signal(_ event: RoomEvent, slot: String) async {
        guard let token, let cipher else { return }
        sequence += 1
        guard let envelope = try? cipher.seal(event, sender: client, sequence: sequence, slot: slot, session: session) else { return }
        let _: WatchAPI.Empty? = try? await api.post(path + "/signals", token: token, body: envelope)
    }

    private func handleSignals(_ snapshot: Snapshot) async {
        guard let cipher else { return }
        let current = epoch
        for envelope in snapshot.signals {
            guard current == epoch, envelope.senderId != client, let sessionId = envelope.sessionId, let slot = envelope.slot,
                  let expires = envelope.expiresAt, let sent = envelope.serverTime, expires > serverTime, expires <= sent + 10_000,
                  snapshot.participants.contains(where: { $0.clientId == envelope.senderId && $0.sessionId == sessionId }) else { continue }
            let identity = envelope.senderId + "/" + sessionId + "/" + slot
            guard envelope.clientSeq > (signalSequences[identity] ?? 0),
                  let event = try? cipher.open(envelope), event.signalProtocol == 2 else { continue }
            if signalSequences.count >= 200 { signalSequences.removeAll(keepingCapacity: true) }
            signalSequences[identity] = envelope.clientSeq
            if slot == "request", event.type == "SYNC_REQUEST", event.targetClient == envelope.senderId,
               event.targetSession == sessionId, let id = event.requestId {
                await signal(RoomEvent(type: "SYNC_STATE", requestId: id, targetClient: envelope.senderId,
                                      targetSession: sessionId, state: state.recovery, signalProtocol: 2), slot: "response")
            } else if slot == "response", event.type == "SYNC_STATE", event.targetClient == client,
                      event.targetSession == session, event.requestId == recoveryRequest,
                      let candidate = event.state {
                var nextState = state
                nextState.restore(candidate)
                state = nextState
            }
        }
    }
}

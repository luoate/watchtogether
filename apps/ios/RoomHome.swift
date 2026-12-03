import SwiftUI

@MainActor
final class RoomHomeModel: ObservableObject {
    @Published var server: String
    @Published var user: WatchAccount?
    @Published var library: PersonalLibrary?
    @Published var rooms: [RoomInfo] = []
    @Published var publicRooms: [RoomInfo] = []
    @Published var room: RoomConnection?
    @Published var pending: PendingInvitation?
    @Published var error = ""
    @Published var busy = false
    private var api: WatchAPI?
    private var token: String?

    struct PendingInvitation: Identifiable {
        let id: String
        let key: String
    }

    init() {
        let defaultServer = "https://watchtogether.flaredpond2.chatgpt.site"
        server = UserDefaults.standard.string(forKey: "room-server") ?? defaultServer
    }

    func restore() async {
        guard let api = WatchAPI(input: server), let token = Credentials.read("session:" + api.identity) else { return }
        await perform {
            do {
                let reply: AccountReply = try await api.get("/api/auth/me", token: token)
                self.api = api
                self.token = token
                user = reply.user
                library = PersonalLibrary(api: api, account: reply.user, token: token)
                try await loadRooms()
            } catch let error as RelayError where error.status == 401 {
                Credentials.remove("session:" + api.identity)
                throw error
            }
        }
    }

    func login(_ username: String) async {
        await perform {
            guard let api = WatchAPI(input: server) else {
                throw RelayError(status: 400, code: "invalid_server")
            }
            let input = username.trimmingCharacters(in: .whitespacesAndNewlines)
            let reply: AccountReply = try await api.post("/api/auth/login", body: ["username": input])
            guard let token = reply.token else { throw URLError(.badServerResponse) }
            self.api = api
            self.token = token
            UserDefaults.standard.set(api.identity, forKey: "room-server")
            Credentials.save(token, for: "session:" + api.identity)
            user = reply.user
            library = PersonalLibrary(api: api, account: reply.user, token: token)
            try await loadRooms()
        }
    }

    func logout() {
        if let api { Credentials.remove("session:" + api.identity) }
        room?.suspend(leaving: true)
        room = nil
        pending = nil
        user = nil
        library = nil
        token = nil
        api = nil
        rooms = []
        publicRooms = []
        error = ""
    }

    func startSolo() -> Bool {
        do {
            let (api, token) = try credentials()
            room = RoomConnection(soloAPI: api, accountToken: token)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func createSharedRoom() async {
        await perform {
            let (api, token) = try credentials()
            let created: RoomInfo = try await api.post("/api/rooms", token: token, body: ["mode": "shared"])
            let key = RoomCipher.randomKey()
            try open(created, key: key)
        }
    }

    func enter(_ input: String) async {
        await perform {
            let (api, token) = try credentials()
            switch try RoomLink.parse(input, api: api) {
            case let .room(id, key):
                let info: RoomInfo = try await api.get("/api/rooms/" + id)
                try open(info, key: key)
            case let .invitation(id, key):
                let invitation: InvitationReply = try await api.get("/api/invitations/" + id, token: token)
                if invitation.state == "active" {
                    let info: RoomInfo = try await api.get("/api/rooms/" + invitation.roomId)
                    try open(info, key: key)
                } else if invitation.isOwner {
                    throw RelayError(status: 409, code: "invitation_waiting")
                } else {
                    pending = PendingInvitation(id: id, key: key)
                }
            }
        }
    }

    func accept(_ invitation: PendingInvitation) async {
        pending = nil
        await perform {
            let (api, token) = try credentials()
            let reply: InvitationReply = try await api.post("/api/invitations/" + invitation.id + "/accept",
                                                             token: token, body: WatchAPI.Empty())
            let info: RoomInfo = try await api.get("/api/rooms/" + reply.roomId)
            try open(info, key: invitation.key)
        }
    }

    func closeRoom() async {
        let wasLocal = room?.isLocalSolo == true
        room?.suspend(leaving: true)
        room = nil
        if !wasLocal { await refresh() }
    }

    func refresh() async { await perform { try await loadRooms() } }

    private func loadRooms() async throws {
        let (api, token) = try credentials()
        async let personal: RoomList = api.get("/api/me/rooms", token: token)
        async let listed: RoomList = api.get("/api/rooms/public")
        (rooms, publicRooms) = try await (personal.rooms, listed.rooms)
    }

    private func credentials() throws -> (WatchAPI, String) {
        guard let api, let token else { throw RelayError(status: 401, code: "auth_required") }
        return (api, token)
    }

    private func open(_ info: RoomInfo, key: String?) throws {
        let (api, token) = try credentials()
        guard let user else { throw RelayError(status: 401, code: "auth_required") }
        let address = "room:" + api.identity + ":" + user.id + ":" + info.roomId
        let roomKey = info.visibility == "public" ? RoomCipher.publicKey(info.roomId) : key ?? Credentials.read(address)
        guard let roomKey else { throw RelayError(status: 400, code: "missing_key") }
        room = try RoomConnection(api: api, info: info, key: roomKey, accountToken: token)
        if info.visibility != "public" { Credentials.save(roomKey, for: address) }
    }

    private func perform(_ operation: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        error = ""
        defer { busy = false }
        do { try await operation() }
        catch { self.error = error.localizedDescription }
    }
}

struct RoomHome: View {
    @StateObject private var model = RoomHomeModel()
    @State private var username = ""
    @State private var entry = ""
    @State private var offline = false
    @State private var librarySection: LibrarySection?
    @State private var startWithSearch = false
    @State private var showingHLSTest = false

    var body: some View {
        Group {
            if let room = model.room, let user = model.user, let library = model.library {
                RoomScreen(room: room, library: library, userID: user.id, startWithSearch: startWithSearch) {
                    startWithSearch = false
                    Task { await model.closeRoom() }
                }
                .id(room.info.id)
            } else if offline {
                TheaterView(onClose: { offline = false })
            } else {
                home
            }
        }
        .task { await model.restore() }
    }

    private var home: some View {
        NavigationStack {
            List {
                if let user = model.user {
                    Section {
                        Text(user.displayName)
                        Button("单人观看 · 推荐", systemImage: "play.rectangle") { openSolo() }
                        Button("搜索与关键词", systemImage: "magnifyingglass") { openSolo(search: true) }
                    }
                    Section("资料库") {
                        Button("关注列表", systemImage: "person.crop.circle") { librarySection = .follows }
                        Button("收藏列表", systemImage: "heart") { librarySection = .favorites }
                        Button("观看历史", systemImage: "clock") { librarySection = .history }
                    }
                    Section("多人一起看") {
                        Button("创建一起看房间", systemImage: "person.2") { Task { await model.createSharedRoom() } }
                        TextField("房间号或完整邀请链接", text: $entry)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("进入") { Task { await model.enter(entry) } }
                            .disabled(entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    roomList("最近房间", rooms: model.rooms)
                    roomList("公开房间", rooms: model.publicRooms)
                } else {
                    Section("登录") {
                        TextField("WatchTogether 站点地址", text: $model.server)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        TextField("用户名", text: $username)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("登录") { Task { await model.login(username) } }
                            .disabled(username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                if !model.error.isEmpty { Text(model.error).foregroundStyle(.orange) }
                if model.busy { ProgressView() }
                Button("打开离线剧场") { offline = true }
                Button("HLS 直连验证", systemImage: "waveform.path") { showingHLSTest = true }
            }
            .navigationTitle("WatchTogether")
            .sheet(item: $librarySection) { section in
                if let library = model.library { LibrarySheet(library: library, section: section) }
            }
            .sheet(isPresented: $showingHLSTest) { DirectHLSTestView() }
            .refreshable { if model.user != nil { await model.refresh() } }
            .toolbar {
                if model.user != nil {
                    Button("退出登录") { model.logout() }.disabled(model.busy)
                }
            }
            .alert("接受观看邀请？", isPresented: Binding(
                get: { model.pending != nil },
                set: { if !$0 { model.pending = nil } }
            ), presenting: model.pending) { invitation in
                Button("接受") { Task { await model.accept(invitation) } }
                Button("取消", role: .cancel) {}
            }
        }
    }

    private func openSolo(search: Bool = false) {
        startWithSearch = search
        if !model.startSolo() { startWithSearch = false }
    }

    @ViewBuilder private func roomList(_ title: String, rooms: [RoomInfo]) -> some View {
        if !rooms.isEmpty {
            Section(title) {
                ForEach(rooms) { room in
                    Button(room.name.flatMap { $0.isEmpty ? nil : $0 } ?? room.roomId) {
                        Task { await model.enter(room.roomId) }
                    }
                }
            }
        }
    }
}

struct RoomScreen: View {
    @ObservedObject var room: RoomConnection
    @ObservedObject var library: PersonalLibrary
    let userID: String
    let startWithSearch: Bool
    let onClose: () -> Void

    var body: some View {
        TheaterView(room: room, library: library, userID: userID, startWithSearch: startWithSearch, onClose: onClose)
            .task { await library.sync() }
            .onChange(of: room.state.items) { library.importLegacy($0) }
            .onAppear { room.start() }
    }
}

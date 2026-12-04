import SwiftUI

enum LibrarySection: String, Identifiable {
    case favorites = "收藏列表"
    case follows = "关注列表"
    case history = "观看历史"
    var id: String { rawValue }

    var collection: SoloCollection? {
        switch self {
        case .favorites: return .favorites
        case .history: return .history
        case .follows: return nil
        }
    }
}

private struct OpenedCollection: Identifiable {
    let id = UUID()
    let room: RoomConnection
}

struct LibrarySheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var library: PersonalLibrary
    let section: LibrarySection
    var enqueue: ((RoomMedia) async -> Bool)?
    var onPlayingCollection: ((Bool) -> Void)?
    @State private var feedback = ""
    @State private var openedCollection: OpenedCollection?

    var body: some View {
        NavigationStack {
            List {
                if !feedback.isEmpty { Text(feedback).foregroundStyle(.secondary) }
                switch section {
                case .favorites:
                    if library.favorites.isEmpty && library.legacyFavorites.isEmpty {
                        Text("还没有收藏").foregroundStyle(.secondary)
                    }
                    ForEach(library.favorites) { item in
                        mediaRow(item)
                            .swipeActions {
                                Button("取消收藏", role: .destructive) { library.toggleFavorite(item) }
                            }
                    }
                    ForEach(library.legacyFavorites) { item in
                        mediaRow(item)
                            .swipeActions {
                                Button("取消收藏", role: .destructive) { library.removeLegacy(item) }
                            }
                    }
                case .history:
                    if library.history.isEmpty { Text("还没有本机观看记录").foregroundStyle(.secondary) }
                    ForEach(library.history) { mediaRow($0) }
                case .follows:
                    if library.follows.isEmpty { Text("还没有关注").foregroundStyle(.secondary) }
                    ForEach(library.follows) { author in
                        if let url = author.url {
                            Link(author.title, destination: url)
                                .swipeActions {
                                    Button("取消关注", role: .destructive) { library.toggleFollow(author) }
                                }
                        }
                    }
                }
            }
            .refreshable { await library.sync() }
            .navigationTitle(section.rawValue)
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom) {
                if !library.syncMessage.isEmpty {
                    Text(library.syncMessage).font(.footnote).foregroundStyle(.secondary)
                        .padding(8).frame(maxWidth: .infinity).background(.bar)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { Task { await library.sync() } } label: {
                        Label("同步资料库", systemImage: "arrow.clockwise")
                    }
                    .disabled(library.syncing)
                }
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
        }
        .task { await library.sync() }
        .fullScreenCover(item: $openedCollection, onDismiss: { onPlayingCollection?(false) }) { collection in
            RoomScreen(room: collection.room, library: library, userID: library.userID, startWithSearch: false) {
                collection.room.suspend(leaving: true)
                openedCollection = nil
            }
        }
    }

    private func mediaRow(_ item: RoomMedia) -> some View {
        HStack(spacing: 12) {
            Button {
                guard let collection = section.collection,
                      let room = library.collectionSession(collection, startingAt: item.id) else {
                    feedback = "暂时无法打开这个视频。"
                    return
                }
                feedback = ""
                onPlayingCollection?(true)
                openedCollection = OpenedCollection(room: room)
            } label: {
                MediaRowLabel(item: item)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("open-library-video-\(item.id)")
            Menu {
                if let enqueue {
                    Button("加入房间队列", systemImage: "plus") {
                        Task { feedback = await enqueue(item) ? "已加入队列。" : "暂时无法加入队列。" }
                    }
                }
                if let original = item.original {
                    Link(destination: original) { Label("打开原站", systemImage: "arrow.up.right.square") }
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .frame(width: 30, height: 44)
                    .contentShape(Rectangle())
                    .accessibilityLabel("视频操作")
            }
            .buttonStyle(.borderless)
        }
    }
}

struct DiscoverySheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var room: RoomConnection
    @ObservedObject var library: PersonalLibrary
    let userID: String
    @State private var query = ""
    @State private var keyword = ""
    @State private var keywordMessage = ""
    @State private var requestedLink: String?
    @State private var requestedHLSPage: URL?
    @Binding var source: VideoSource
    var onPlayingCollection: ((Bool) -> Void)?
    @State private var feedback = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VideoSourcePicker(selection: $source)
                        .disabled(room.discoveryBusy)
                    TextField("输入关键词或粘贴视频链接", text: $query)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { request() }
                    Button("搜索或解析链接", systemImage: "magnifyingglass") { request() }
                        .disabled(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || room.discoveryBusy || room.sending || !room.connected)
                    Button("刷一批推荐", systemImage: "sparkles") { request(recommend: true) }
                        .disabled(room.discoveryBusy || room.sending || !room.connected)
                    if room.isLocalSolo {
                        NavigationLink {
                            HLSCatalogSites(room: room, library: library, onPlayingCollection: onPlayingCollection)
                        } label: {
                            Label("HLS 站点列表", systemImage: "list.bullet.rectangle")
                        }
                    }
                } footer: {
                    Text(room.agentConnected ? "电脑端已连接" : "通过电脑端搜索、解析和获取推荐。")
                }
                Section("搜索结果") {
                    if room.discoveryBusy { ProgressView(room.discoveryMessage) }
                    else if room.discoverySource == source && !room.discoveryMessage.isEmpty { Text(room.discoveryMessage) }
                    if !feedback.isEmpty { Text(feedback).foregroundStyle(.secondary) }
                    ForEach(room.discoverySource == source ? room.discoveryItems : []) { item in
                        Button {
                            let wasEmpty = room.state.items.isEmpty
                            Task {
                                if await room.enqueue(item) {
                                    if wasEmpty { dismiss() }
                                    else { feedback = "已加入队列。" }
                                } else { feedback = "暂时无法加入队列。" }
                            }
                        } label: {
                            HStack(spacing: 12) {
                                MediaRowLabel(item: item)
                                Spacer()
                                Image(systemName: "plus.circle")
                            }
                        }
                        .disabled(room.sending || !room.connected || room.state.items.contains(where: { $0.id == item.id }))
                    }
                }
                Section("保存的关键词") {
                    HStack {
                        TextField("添加常用关键词", text: $keyword)
                            .textInputAutocapitalization(.never)
                            .submitLabel(.done)
                            .onSubmit(saveKeyword)
                        Button("保存", action: saveKeyword)
                            .buttonStyle(.borderless)
                            .disabled(keyword.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if !keywordMessage.isEmpty {
                        Text(keywordMessage).font(.footnote).foregroundStyle(.secondary)
                    }
                    ForEach(library.topics, id: \.self) { topic in
                        Button {
                            query = topic
                            request()
                        } label: {
                            Label(topic, systemImage: "magnifyingglass")
                        }
                        .disabled(room.discoveryBusy || room.sending || !room.connected)
                        .swipeActions {
                            Button("删除", role: .destructive) { library.removeTopic(topic) }
                        }
                    }
                }
            }
            .onChange(of: source) { _ in feedback = "" }
            .onChange(of: room.discoveryBusy) { busy in
                if !busy {
                    if room.isLocalSolo {
                        let current = room.state.current
                        if let requestedLink, current?.id == requestedLink { dismiss() }
                        if let requestedHLSPage, current?.isDirectHLS == true, current?.original == requestedHLSPage { dismiss() }
                    }
                    self.requestedLink = nil
                    requestedHLSPage = nil
                }
            }
            .navigationTitle("搜索与关键词")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
        }
    }

    private func saveKeyword() {
        if let message = library.addTopic(keyword) { keywordMessage = message }
        else { keyword = ""; keywordMessage = "" }
    }

    private func request(recommend: Bool = false) {
        feedback = ""
        let input = query
        let selectedSource = source
        requestedLink = recommend ? nil : RoomMedia.resolverID(input.trimmingCharacters(in: .whitespacesAndNewlines))
        requestedHLSPage = recommend || requestedLink != nil ? nil
            : DirectHLSPlayback.httpsURL(input.trimmingCharacters(in: .whitespacesAndNewlines))
        Task {
            await room.discover(input, source: selectedSource, userID: userID, watched: library.seen,
                                recommend: recommend, topics: library.topics)
        }
    }
}

private struct HLSCatalogSites: View {
    @ObservedObject var room: RoomConnection
    let library: PersonalLibrary
    let onPlayingCollection: ((Bool) -> Void)?
    @State private var catalogs: [HLSCatalog] = []
    @State private var loading = false
    @State private var error = ""

    var body: some View {
        List {
            if loading {
                ProgressView("正在读取电脑端站点…")
            } else if !error.isEmpty {
                Text(error).foregroundStyle(.secondary)
                Button("重试") { Task { await reload() } }
            } else if catalogs.isEmpty {
                Text("请在电脑端 HLS 站点设置里填写列表地址和链接选择器。").foregroundStyle(.secondary)
            }
            ForEach(catalogs) { catalog in
                NavigationLink(catalog.name) {
                    HLSCatalogItems(room: room, library: library, catalog: catalog,
                                    onPlayingCollection: onPlayingCollection)
                }
            }
        }
        .navigationTitle("HLS 站点")
        .refreshable { await reload() }
        .task { if catalogs.isEmpty { await reload() } }
    }

    private func reload() async {
        guard !loading else { return }
        loading = true
        error = ""
        defer { loading = false }
        do { catalogs = try await room.loadHLSCatalogs() }
        catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
}

private struct HLSCatalogItems: View {
    @ObservedObject var room: RoomConnection
    let library: PersonalLibrary
    let catalog: HLSCatalog
    let onPlayingCollection: ((Bool) -> Void)?
    @State private var items: [RoomMedia] = []
    @State private var cursor: String?
    @State private var loaded = false
    @State private var loading = false
    @State private var error = ""
    @State private var opened: OpenedCollection?

    var body: some View {
        List {
            ForEach(items) { item in
                Button {
                    if let session = room.openHLSCatalog(items, startingAt: item.id) {
                        onPlayingCollection?(true)
                        opened = OpenedCollection(room: session)
                    }
                } label: {
                    MediaRowLabel(item: item)
                }
                .buttonStyle(.plain)
            }
            if loading { ProgressView("正在读取网页列表…") }
            if !error.isEmpty { Text(error).foregroundStyle(.secondary) }
            if !loading && (cursor != nil || !error.isEmpty) {
                Button(error.isEmpty ? "加载更多" : "重新读取列表") {
                    Task { await load(reset: !error.isEmpty || cursor == nil) }
                }
            } else if loaded && !loading && items.isEmpty && error.isEmpty {
                Text("这个列表暂时没有可显示的视频。").foregroundStyle(.secondary)
            }
        }
        .navigationTitle(catalog.name)
        .task { if !loaded { await load(reset: true) } }
        .refreshable { await load(reset: true) }
        .fullScreenCover(item: $opened, onDismiss: { onPlayingCollection?(false) }) { collection in
            RoomScreen(room: collection.room, library: library, userID: library.userID, startWithSearch: false) {
                collection.room.suspend(leaving: true)
                opened = nil
            }
        }
    }

    private func load(reset: Bool) async {
        guard !loading else { return }
        loading = true
        error = ""
        defer { loading = false }
        do {
            let page = try await room.loadHLSCatalogPage(id: catalog.id, cursor: reset ? nil : cursor)
            if reset { items = [] }
            var ids = Set(items.map(\.id))
            items += page.items.filter { ids.insert($0.id).inserted }
            cursor = page.cursor
            loaded = true
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}

private struct MediaRowLabel: View {
    let item: RoomMedia

    var body: some View {
        HStack(spacing: 12) {
            VideoArtwork(url: item.posterURL, size: .row)
                .frame(width: 96, height: 54)
                .clipShape(RoundedRectangle(cornerRadius: 7))
            Text(item.title)
                .foregroundStyle(.primary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
        }
    }
}

struct VideoSourcePicker: View {
    @Binding var selection: VideoSource

    var body: some View {
        Picker("视频源", selection: $selection) {
            ForEach(VideoSource.allCases) { source in
                Text(source.title).tag(source)
            }
        }
        .accessibilityIdentifier("video-source-picker")
    }
}

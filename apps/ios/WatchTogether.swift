import AVKit
import SwiftUI

@main
struct WatchTogether: App {
    var body: some Scene {
        WindowGroup {
            RoomHome()
                .preferredColorScheme(.dark)
        }
    }
}

private struct Clip: Identifiable {
    let id: String
    let title: String
    let fillsFrame: Bool
    var media: RoomMedia? = nil
    var direct: DirectHLSPlayback? = nil

    var format: String { media == nil ? (fillsFrame ? "竖屏" : "横屏") : (media?.platform ?? "").capitalized }
    var url: URL? { direct?.playlist ?? (media == nil ? mediaURL("mp4") : media?.url) }
    var playbackKey: String {
        id + "|" + (url?.absoluteString ?? "") + "|" + (direct.map { String($0.hashValue) } ?? "")
    }
    var thumbnail: UIImage? {
        guard media == nil else { return nil }
        return mediaURL("jpg").flatMap { UIImage(contentsOfFile: $0.path) }
    }
    var original: URL? { media?.original }

    private func mediaURL(_ extensionName: String) -> URL? {
        Bundle.main.url(forResource: id, withExtension: extensionName, subdirectory: "DemoMedia")
    }

    static let samples = [
        Clip(id: "dunes", title: "暮色沙丘", fillsFrame: true),
        Clip(id: "ocean", title: "月下潮汐", fillsFrame: false),
    ]
}

struct TheaterView: View {
    let room: RoomConnection?
    let onClose: () -> Void
    let library: PersonalLibrary?
    let userID: String
    @AppStorage private var favoriteIDs: String
    @AppStorage("discovery-video-source") private var videoSource = VideoSource.x
    @AppStorage("solo-auto-fill") private var soloAutoFill = true

    init(room: RoomConnection? = nil, library: PersonalLibrary? = nil, userID: String = "",
         startWithSearch: Bool = false, onClose: @escaping () -> Void = {}) {
        self.room = room
        self.onClose = onClose
        self.library = library
        self.userID = userID
        _panel = State(initialValue: startWithSearch ? .discovery : nil)
        _favoriteIDs = AppStorage(wrappedValue: "", "favorite-ids:offline")
    }
    private enum Panel: String, Identifiable {
        case queue, chat, discovery, favorites, follows
        var id: String { rawValue }
    }
    private struct SoloFeedConfiguration: Equatable {
        let source: VideoSource
        let automatic: Bool
        let active: Bool
    }

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var playback = NativePlayback()
    @State private var localIndex = 0
    @State private var clearScreen = false
    @State private var fullscreen = false
    @State private var queueLink = ""
    @State private var queueError = ""
    @State private var started = false
    @State private var loadedClip: String?
    @State private var appliedLocalIntent: RoomPlayback?
    @State private var collectionPresented = false
    @State private var panel: Panel?
    @State private var scrubPosition: Double?
    @State private var messages: [ChatMessage] = []
    @GestureState private var dragOffset: CGFloat = 0

    private let tint = Color(red: 1, green: 0.67, blue: 0.48)
    private let clearProgressGap: CGFloat = 12
    private let clearProgressHitHeight: CGFloat = 22
    private var isCollection: Bool { room?.soloCollection != nil }
    private var clipIndices: Range<Int> { 0..<(room?.state.items.count ?? Clip.samples.count) }
    private var index: Int { room?.state.index ?? localIndex }
    private var clip: Clip? { clip(at: index) }
    private var nextClip: Clip? { clip(at: index + 1) }
    private var previousClip: Clip? { clip(at: index - 1) }

    private func clip(at index: Int) -> Clip? {
        guard clipIndices.contains(index) else { return nil }
        guard let room else { return Clip.samples[index] }
        let item = room.state.items[index]
        return Clip(id: item.id, title: item.title, fillsFrame: (item.aspect ?? 1.7) < 1, media: item,
                    direct: room.isLocalSolo ? room.directStreams[item.id] : nil)
    }

    private var preloadURL: URL? {
        guard scenePhase == .active, !collectionPresented, clip?.playbackKey == loadedClip,
              playback.status == .ready || clip?.url == nil else { return nil }
        let next = nextClip.flatMap { $0.direct == nil ? $0.url : nil }
        let previous = previousClip.flatMap { $0.direct == nil ? $0.url : nil }
        let url = next ?? previous
        return url == clip?.url ? nil : url
    }
    private var feedConfiguration: SoloFeedConfiguration {
        SoloFeedConfiguration(source: videoSource, automatic: soloAutoFill,
                              active: scenePhase == .active && panel != .discovery && !collectionPresented && !isCollection)
    }
    private var canOperate: Bool { room.map { $0.connected && !$0.sending } ?? true }
    private var canPlay: Bool {
        clip?.url != nil && clip?.playbackKey == loadedClip && playback.status == .ready && canOperate
    }
    private var favorites: [String] { favoriteIDs.split(separator: "\n").map(String.init) }
    private var favorited: Bool {
        if let item = clip?.media, let library { return library.isFavorite(item) }
        return clip.map { favorites.contains($0.id) } ?? false
    }
    private var displayPosition: Double { scrubPosition ?? playback.position }

    var body: some View {
        ZStack {
            GeometryReader { geometry in
                ZStack {
                    if let nextClip {
                        poster(nextClip)
                            .opacity(dragOffset < 0 ? 1 : 0)
                            .offset(y: geometry.size.height + dragOffset)
                    }
                    if let previousClip {
                        poster(previousClip)
                            .opacity(dragOffset > 0 ? 1 : 0)
                            .offset(y: -geometry.size.height + dragOffset)
                    }
                    ZStack {
                        if let clip {
                            poster(clip)
                            if clip.url != nil, loadedClip == clip.playbackKey, !fullscreen {
                                PlayerSurface(player: playback.player, fillsFrame: clip.fillsFrame)
                                    .id(clip.playbackKey)
                            }
                        }
                    }
                    .frame(width: geometry.size.width, height: geometry.size.height)
                    .clipped()
                    .offset(y: dragOffset)
                }
                .frame(width: geometry.size.width, height: geometry.size.height)
                .clipped()
                .accessibilityHidden(true)
                .overlay {
                    if !clearScreen {
                        ZStack {
                            playbackTouchSurface
                            playbackOverlay
                        }
                        .simultaneousGesture(swipe)
                    }
                }
            }
            .background(.black)
            .ignoresSafeArea()

            if clearScreen {
                // This surface respects the safe area and ends above the scrubber.
                playbackTouchSurface
                    .simultaneousGesture(swipe)
                    .padding(.bottom, clearProgressGap + clearProgressHitHeight)
                clearControls
            } else {
                LinearGradient(stops: [
                    .init(color: .black.opacity(0.68), location: 0),
                    .init(color: .clear, location: 0.24),
                    .init(color: .clear, location: 0.52),
                    .init(color: .black.opacity(0.90), location: 1),
                ], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
                .allowsHitTesting(false)
                .accessibilityHidden(true)

                VStack(spacing: 0) {
                    header
                    Spacer(minLength: 32)
                    footer
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 6)
            }
        }
        .tint(tint)
        .sheet(item: $panel) { selected in
            switch selected {
            case .discovery:
                if let room, let library {
                    DiscoverySheet(room: room, library: library, userID: userID, source: $videoSource,
                                   onPlayingCollection: setCollectionPresented)
                }
            case .favorites, .follows:
                if let room, let library {
                    LibrarySheet(library: library, section: selected == .favorites ? .favorites : .follows,
                                 enqueue: room.isLocalSolo ? nil : { await room.enqueue($0) },
                                 onPlayingCollection: setCollectionPresented)
                }
            case .queue:
                queueSheet
            case .chat:
                ChatSheet(messages: room?.state.chat ?? messages, connected: canOperate) { text in
                    if let room { return await room.send(RoomEvent(type: "chat", text: text)) }
                    messages.append(ChatMessage(text: text))
                    return true
                }
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .fullScreenCover(isPresented: $fullscreen) { fullscreenPlayer }
        .onAppear {
            guard !started else { return }
            started = true
            loadClip()
        }
        .onChange(of: clip?.playbackKey) { key in
            guard loadedClip != key else { return }
            loadClip()
        }
        .task(id: preloadURL) { [preloadURL] in
            guard !Task.isCancelled else { return }
            playback.prepare(preloadURL)
        }
        .task(id: scenePhase == .active && room?.connected == true ? clip?.id : nil) {
            if scenePhase == .active, let room, room.connected, let item = clip?.media, isCollection || item.isDirectHLS {
                await room.resolvePlaybackIfNeeded(item)
            }
        }
        .task(id: feedConfiguration) { [feedConfiguration] in
            guard feedConfiguration.active, let room, room.isLocalSolo, let library else { return }
            while !Task.isCancelled {
                await room.fillSoloQueue(source: feedConfiguration.source, userID: userID, watched: library.seen,
                                         topics: library.topics, automatic: feedConfiguration.automatic)
                do { try await Task.sleep(nanoseconds: 1_000_000_000) }
                catch { return }
            }
        }
        .onChange(of: room?.state.playback) { _ in
            if let room { applyRoomPlayback(room) }
        }
        .onChange(of: playback.isPlaying && playback.position >= 2) { watched in
            if watched, let item = clip?.media { library?.record(item) }
        }
        .onChange(of: playback.status) { _ in
            if let room { applyRoomPlayback(room) }
        }
        .task {
            guard let room else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 1_000_000_000) }
                catch { return }
                applyRoomPlayback(room)
            }
        }
        .onChange(of: room?.connected) { connected in
            if connected == true, let room { applyRoomPlayback(room) }
            if connected == false { playback.pause() }
        }
        .onChange(of: scenePhase) { phase in
            if phase == .background {
                room?.suspend(position: playback.position)
                playback.pause()
                playback.discardPreload()
            }
            if phase == .active { room?.start() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            playback.discardPreload()
        }
    }

    private func loadClip(_ next: Clip? = nil, autoplay: Bool = false) {
        let selected = next ?? clip
        scrubPosition = nil
        appliedLocalIntent = nil
        playback.load(selected?.url, autoplay: autoplay, assetOptions: selected?.direct?.assetOptions ?? [:])
        loadedClip = selected?.playbackKey
        if let room { applyRoomPlayback(room) }
    }

    private var playbackTouchSurface: some View {
        Color.clear
            .contentShape(Rectangle())
            .onTapGesture(perform: togglePlay)
            .accessibilityHidden(true)
    }

    private func setCollectionPresented(_ presented: Bool) {
        collectionPresented = presented
        guard let room else { return }
        if presented {
            if room.isLocalSolo, playback.isPlaying {
                sendPlayback(paused: true, time: playback.position, room: room)
            }
            playback.pause()
            playback.discardPreload()
        } else {
            applyRoomPlayback(room)
        }
    }

    private var header: some View {
        HStack(spacing: 9) {
            iconButton("返回", "chevron.left", id: "leave-room", action: onClose)
            Image(systemName: "play.rectangle.fill")
                .font(.system(size: 21, weight: .medium))
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            Text(room?.soloCollection?.rawValue ?? (room?.isLocalSolo == true ? "单人推荐" : room?.info.roomId ?? "WatchTogether"))
                .font(.system(size: 20, weight: .semibold))
            Spacer()
            if room?.isLocalSolo != true {
                Label(room.map { $0.connected ? "\($0.count) 人 · \($0.status)" : $0.status } ?? "离线预览",
                      systemImage: room == nil ? "iphone" : "person.2")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 11)
                    .padding(.vertical, 7)
                    .background(.black.opacity(0.35), in: Capsule())
                    .overlay { Capsule().strokeBorder(.white.opacity(0.15)) }
            }
        }
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .bottom, spacing: 16) {
                VStack(alignment: .leading, spacing: 8) {
                    if room != nil && !isCollection {
                        Menu {
                            VideoSourcePicker(selection: $videoSource)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "play.rectangle")
                                Text(videoSource.title)
                                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
                            }
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 11)
                            .frame(minHeight: 44)
                            .background(.black.opacity(0.45), in: Capsule())
                        }
                        .accessibilityLabel("视频源")
                        .accessibilityValue(videoSource.title)
                        .accessibilityIdentifier("stage-video-source")

                        HStack(spacing: 12) {
                            Button { panel = .discovery } label: { Label("搜索", systemImage: "magnifyingglass") }
                            Button { panel = .follows } label: { Label("关注", systemImage: "person.crop.circle") }
                            Button { panel = .favorites } label: { Label("收藏", systemImage: "heart") }
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.plain)
                    }
                    if let clip, !clip.format.isEmpty {
                        Text(clip.format)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(tint)
                    }
                    Text(clip?.title ?? "还没有视频")
                        .font(.system(.largeTitle, design: .default, weight: .bold))
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("clip-title")
                        .lineLimit(3)
                }
                Spacer(minLength: 8)
                VStack(spacing: 8) {
                    favoriteButton()
                    if followedAuthor != nil { followButton() }
                    iconButton("清屏", "eye.slash", id: "clear-screen") { clearScreen = true }
                        .disabled(clip == nil)
                    iconButton("全屏", "arrow.up.left.and.arrow.down.right", id: "fullscreen") { fullscreen = true }
                        .disabled(clip?.url == nil)
                    if room?.isLocalSolo != true {
                        iconButton("聊天", "bubble.left", id: "show-chat") { panel = .chat }
                    }
                    iconButton("队列", "list.bullet", id: "show-queue") { panel = .queue }
                    if let room {
                        if room.isSolo {
                            iconButton("开启一起看", "person.badge.plus", id: "enable-sharing") {
                                Task { await room.enableSharing() }
                            }
                        } else if let invite = room.invite {
                            ShareLink(item: invite) {
                                Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44)
                                    .background(.white.opacity(0.10), in: Circle())
                            }
                            .accessibilityLabel("分享房间")
                        }
                    }
                }
            }
            Slider(value: Binding(
                get: { displayPosition },
                set: { scrubPosition = $0 }
            ), in: 0...max(0.01, playback.duration), onEditingChanged: endScrubbing)
            .disabled(!canPlay || playback.duration <= 0)
            .accessibilityLabel("播放进度")
            .accessibilityValue(time(displayPosition))
            .accessibilityIdentifier("progress")

            HStack(spacing: 9) {
                Text("\(time(displayPosition)) / \(time(playback.duration))")
                    .font(.system(.caption, design: .monospaced))
                    .monospacedDigit()
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundStyle(.white.opacity(0.78))
                    .accessibilityIdentifier("timecode")
                Spacer()
                iconButton(playback.isPlaying ? "暂停" : "播放",
                           playback.isPlaying ? "pause.fill" : "play.fill", id: "transport-play") {
                    togglePlay()
                }
                .disabled(!canPlay)
                iconButton(playback.isMuted ? "开启声音" : "静音",
                           playback.isMuted ? "speaker.slash.fill" : "speaker.wave.2", id: "mute") {
                    playback.toggleMute()
                }
                Spacer()
                iconButton("上一条", "chevron.up", id: "previous-clip") { select(index - 1) }
                    .disabled(index <= 0 || !canOperate)
                iconButton("下一条", "chevron.down", id: "next-clip") { select(index + 1) }
                    .disabled(!clipIndices.contains(index + 1) || !canOperate)
            }
        }
    }

    @ViewBuilder private var playbackOverlay: some View {
        if let clip, room?.resolvingMediaID == clip.id {
            ProgressView("正在解析视频…")
        } else if let clip, let original = clip.original, clip.url == nil {
            Link(destination: original) {
                Label("打开原站", systemImage: "arrow.up.right.square")
            }
            .buttonStyle(.borderedProminent)
        } else if clip == nil, let room {
            VStack(spacing: 14) {
                Button {
                    Task {
                        await room.discover("", source: videoSource, userID: userID, watched: library?.seen ?? [],
                                            recommend: true, addToQueue: true, topics: library?.topics ?? [])
                    }
                } label: {
                    Label("获取\(videoSource == .mixed ? "" : videoSource.title)推荐", systemImage: "sparkles")
                }
                .buttonStyle(.borderedProminent)
                    .disabled(!canOperate || room.discoveryBusy || room.soloFeedLoading)
                if room.discoveryBusy { ProgressView(room.discoveryMessage) }
                else if room.soloFeedLoading { ProgressView("正在从电脑端获取视频…") }
                else if !room.discoveryMessage.isEmpty {
                    Text(room.discoveryMessage).font(.footnote).multilineTextAlignment(.center)
                } else if !room.soloFeedMessage.isEmpty {
                    Text(room.soloFeedMessage).font(.footnote).multilineTextAlignment(.center)
                }
            }
            .padding(20)
            .frame(maxWidth: 320)
        } else if clip != nil {
            switch playback.status {
            case .loading:
                ProgressView().tint(.white).accessibilityLabel("正在加载视频")
            case .failed:
                VStack(spacing: 12) {
                    Text("无法播放视频")
                    Button("重试") {
                        if let room, let item = clip?.media, item.isDirectHLS {
                            Task {
                                await room.resolvePlaybackIfNeeded(item, refresh: true)
                                if self.clip?.id == item.id, playback.status == .failed { loadClip() }
                            }
                        } else {
                            loadClip()
                        }
                    }
                        .buttonStyle(.borderedProminent)
                    if let original = clip?.original { Link("打开原站", destination: original) }
                }
                .padding(20)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
            case .ready:
                if !playback.isPlaying {
                    Button {
                        togglePlay()
                    } label: {
                        Image(systemName: "play.fill")
                            .font(.system(size: 29, weight: .semibold))
                            .offset(x: 2)
                            .frame(width: 72, height: 72)
                            .background(.black.opacity(0.33), in: Circle())
                            .overlay { Circle().strokeBorder(.white.opacity(0.28)) }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("播放")
                    .accessibilityIdentifier("stage-play")
                    .disabled(!canPlay)
                }
            }
        }
    }

    private var fullscreenPlayer: some View {
        ZStack(alignment: .topTrailing) {
            SystemPlayer(player: playback.player).ignoresSafeArea()
            VStack {
                HStack {
                    Spacer()
                    iconButton("退出全屏", "xmark", id: "close-fullscreen") { fullscreen = false }
                }
                Spacer()
                Slider(value: Binding(get: { displayPosition }, set: { scrubPosition = $0 }),
                       in: 0...max(playback.duration, 0.01), onEditingChanged: endScrubbing)
                    .accessibilityLabel("播放进度")
                    .disabled(!canPlay || playback.duration <= 0)
                iconButton(playback.isPlaying ? "暂停" : "播放", playback.isPlaying ? "pause.fill" : "play.fill",
                           id: "fullscreen-play", action: togglePlay)
                    .disabled(!canPlay)
            }
            .padding(24)
        }
        .background(.black)
        .preferredColorScheme(.dark)
    }

    private var followedAuthor: FollowedAuthor? {
        clip?.media.flatMap { FollowedAuthor.author(of: $0) }
    }

    private func favoriteButton(compact: Bool = false) -> some View {
        iconButton(favorited ? "取消点赞和收藏" : "点赞并收藏", favorited ? "heart.fill" : "heart",
                   id: "favorite", compact: compact, action: toggleFavorite)
            .foregroundStyle(favorited ? tint : .white)
            .disabled(clip == nil)
    }

    private func followButton(compact: Bool = false) -> some View {
        let author = followedAuthor
        let following = library?.follows.contains { $0.id == author?.id } == true
        return iconButton(following ? "取消关注" : "关注作者",
                          following ? "person.crop.circle.badge.checkmark" : "person.crop.circle.badge.plus",
                          id: "follow-author", compact: compact) {
            if let author { library?.toggleFollow(author) }
        }
        .foregroundStyle(following ? tint : .white)
        .disabled(author == nil || library == nil)
    }

    private var clearControls: some View {
        VStack(alignment: .trailing, spacing: 0) {
            Spacer()
            VStack(spacing: 2) {
                favoriteButton(compact: true)
                followButton(compact: true)
                iconButton("退出清屏", "eye", id: "restore-controls", compact: true) { clearScreen = false }
            }
            .padding(.trailing, 8)
            clearProgress
                .padding(.bottom, clearProgressGap)
        }
    }

    private var clearProgress: some View {
        GeometryReader { geometry in
            let duration = max(0.01, playback.duration)
            let fraction = min(1, max(0, displayPosition / duration))
            ZStack(alignment: .bottomLeading) {
                Color.clear
                Rectangle().fill(.black.opacity(0.6)).frame(height: 3)
                Rectangle().fill(.white.opacity(0.44)).frame(height: 2)
                Rectangle().fill(tint).frame(width: geometry.size.width * fraction, height: 2)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { value in
                    guard canPlay, playback.duration > 0, geometry.size.width > 0 else { return }
                    scrubPosition = min(1, max(0, value.location.x / geometry.size.width)) * duration
                }
                .onEnded { _ in endScrubbing(false) })
        }
        .frame(height: clearProgressHitHeight)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("播放进度")
        .accessibilityValue(time(displayPosition))
        .accessibilityIdentifier("clear-progress")
        .accessibilityAdjustableAction { direction in
            guard canPlay, playback.duration > 0 else { return }
            switch direction {
            case .increment: scrubPosition = min(playback.duration, displayPosition + 5)
            case .decrement: scrubPosition = max(0, displayPosition - 5)
            @unknown default: return
            }
            endScrubbing(false)
        }
    }

    private func toggleFavorite() {
        guard let clip else { return }
        if let item = clip.media, let library {
            library.toggleFavorite(item)
            return
        }
        var next = favorites.filter { $0 != clip.id }
        if !favorited { next.append(clip.id) }
        favoriteIDs = next.joined(separator: "\n")
    }

    private func togglePlay() {
        guard canPlay else { return }
        if let room {
            let replay = !playback.isPlaying && playback.position >= playback.duration - 0.05
            sendPlayback(paused: playback.isPlaying, time: replay ? 0 : playback.position, room: room)
        } else {
            playback.togglePlayback()
        }
    }

    private func sendPlayback(paused: Bool, time: Double, room: RoomConnection, seek: Bool = false) {
        guard let clip, room.state.current?.id == clip.id else { return }
        let event = RoomEvent(type: "playback", itemId: clip.id, paused: paused, positionMs: (time * 1000).rounded(),
                              anchorServerMs: room.serverTime, rate: 1, seek: seek)
        Task { _ = await room.send(event) }
    }

    private func applyRoomPlayback(_ room: RoomConnection) {
        guard room.connected, scenePhase == .active, !collectionPresented, scrubPosition == nil,
              loadedClip == clip?.playbackKey, playback.status == .ready,
              let intent = room.state.playback, intent.itemId == clip?.id else { return }
        if room.isLocalSolo {
            guard playback.duration > 0, appliedLocalIntent != intent else { return }
            appliedLocalIntent = intent
            playback.synchronize(paused: intent.paused, position: intent.positionMs / 1_000, rate: intent.rate, tolerance: 0.05)
        } else {
            playback.synchronize(paused: intent.paused, position: intent.position(at: room.serverTime), rate: intent.rate)
        }
    }

    private func iconButton(_ title: String, _ icon: String, id: String, compact: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 17, weight: .semibold))
                .frame(width: compact ? 34 : 44, height: compact ? 34 : 44)
                .background(compact ? .black.opacity(0.55) : .white.opacity(0.10), in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
    }

    private var swipe: some Gesture {
        DragGesture(minimumDistance: 18)
            .updating($dragOffset) { value, offset, transaction in
                let motion = value.translation
                guard let direction = swipeDirection(motion) else { return }
                let hasNeighbor = clipIndices.contains(index + direction)
                transaction.animation = reduceMotion ? nil : .easeOut(duration: 0.13)
                offset = hasNeighbor ? motion.height : motion.height * 0.22
            }
            .onEnded { value in
                let motion = value.translation
                guard let direction = swipeDirection(motion), abs(motion.height) >= 60 else { return }
                select(index + direction)
            }
    }

    private func swipeDirection(_ motion: CGSize) -> Int? {
        guard abs(motion.height) > abs(motion.width) * 1.2 else { return nil }
        return motion.height < 0 ? 1 : -1
    }

    private func select(_ newIndex: Int) {
        guard canOperate, newIndex != index, let target = clip(at: newIndex) else { return }
        scrubPosition = nil
        let resume = playback.isPlaying
        if let room {
            let event = RoomEvent(type: "queue:jump", toItemId: target.id, index: newIndex, paused: !room.isLocalSolo && !resume)
            Task { _ = await room.send(event) }
        } else {
            localIndex = newIndex
            loadClip(target, autoplay: resume)
        }
    }

    private func endScrubbing(_ editing: Bool) {
        guard !editing, let target = scrubPosition else { return }
        if let room { sendPlayback(paused: !playback.isPlaying, time: target, room: room, seek: true) }
        else { playback.seek(to: target) }
        scrubPosition = nil
    }

    private var queueSheet: some View {
        NavigationStack {
            List {
                if let room, !isCollection {
                    if room.isLocalSolo {
                        Section {
                            Toggle("自动补片", isOn: $soloAutoFill)
                            if room.soloFeedLoading { ProgressView("正在补片…") }
                            else if !room.soloFeedMessage.isEmpty {
                                Text(room.soloFeedMessage).font(.footnote).foregroundStyle(.secondary)
                            }
                        } footer: {
                            Text("剩余待播不足 4 条时，按当前视频源补齐。")
                        }
                    }
                    Section("添加视频") {
                        TextField("X、YouTube、哔哩哔哩等视频链接", text: $queueLink)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("加入队列") { enqueue(room) }.disabled(!canOperate || room.discoveryBusy || queueLink.isEmpty)
                        if !queueError.isEmpty { Text(queueError).foregroundStyle(.orange) }
                        if room.discoveryBusy { ProgressView(room.discoveryMessage) }
                        else if !room.discoveryMessage.isEmpty { Text(room.discoveryMessage).font(.footnote) }
                    }
                }
                ForEach(clipIndices.compactMap { index in clip(at: index).map { (index, $0) } },
                        id: \.1.id) { offset, item in
                Button {
                    select(offset)
                    panel = nil
                } label: {
                    HStack(spacing: 12) {
                        poster(item, size: .row)
                            .frame(width: 54, height: 58)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.title).font(.headline)
                            Text(offset == index ? "当前视频 · \(item.format)" : item.format)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if offset == index {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(tint)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("queue-\(item.id)")
                .disabled(!canOperate)
                }
            }
            .navigationTitle(room?.soloCollection?.rawValue ?? "播放队列")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { panel = nil }.accessibilityIdentifier("close-queue")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func enqueue(_ room: RoomConnection) {
        let link = queueLink
        guard let item = RoomMedia.fromLink(link) else {
            let id = RoomMedia.resolverID(link)
            let page = room.isLocalSolo ? DirectHLSPlayback.httpsURL(link.trimmingCharacters(in: .whitespacesAndNewlines)) : nil
            guard id != nil || page != nil else {
                queueError = "暂时无法识别这个链接，请使用支持站点的完整播放页地址。"
                return
            }
            guard !room.state.items.contains(where: { $0.id == id }) else {
                queueError = "这条视频已经在队列里。"
                return
            }
            queueError = ""
            Task {
                await room.discover(link, source: videoSource, userID: userID, watched: library?.seen ?? [])
                if let page, room.state.current?.original == page { panel = nil }
            }
            return
        }
        guard !room.state.items.contains(where: { $0.id == item.id }) else {
            queueError = "这条视频已经在队列里。"
            return
        }
        Task {
            if await room.enqueue(item) {
                queueLink = ""
                queueError = ""
            } else { queueError = "加入队列失败，请重试。" }
        }
    }

    private func poster(_ item: Clip, size: VideoArtwork.Size = .stage) -> some View {
        GeometryReader { geometry in
            ZStack {
                Color.black
                if let media = item.media {
                    VideoArtwork(url: media.posterURL, size: size, contentMode: item.fillsFrame ? .fill : .fit)
                } else if let image = item.thumbnail {
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: item.fillsFrame ? .fill : .fit)
                        .frame(width: geometry.size.width, height: geometry.size.height)
                }
            }
            .clipped()
        }
    }

    private func time(_ seconds: Double) -> String {
        let whole = Int(seconds.rounded(.down))
        return String(format: "%d:%02d", whole / 60, whole % 60)
    }
}

struct SystemPlayer: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = false
        controller.allowsPictureInPicturePlayback = false
        return controller
    }
    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player { controller.player = player }
    }
    static func dismantleUIViewController(_ controller: AVPlayerViewController, coordinator: ()) {
        controller.player = nil
    }
}

private struct ChatSheet: View {
    @Environment(\.dismiss) private var dismiss
    let messages: [ChatMessage]
    let connected: Bool
    let onSend: (String) async -> Bool
    @State private var draft = ""
    @State private var sending = false
    @State private var sendError = false
    private var trimmedDraft: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            List {
                if messages.isEmpty {
                    Text("还没有消息。")
                        .foregroundStyle(.secondary)
                }
                ForEach(messages) { message in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(message.author).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        Text(message.text)
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                VStack {
                    if sendError { Text("消息未发送，请重试。").foregroundStyle(.orange) }
                    HStack(spacing: 12) {
                    TextField("输入消息", text: $draft)
                        .textFieldStyle(.roundedBorder)
                        .submitLabel(.send)
                        .onSubmit(send)
                        .accessibilityIdentifier("chat-input")
                    Button("发送", action: send)
                        .buttonStyle(.borderedProminent)
                        .disabled(trimmedDraft.isEmpty || sending || !connected)
                        .accessibilityIdentifier("chat-send")
                    }
                }
                .padding(12)
                .background(.bar)
            }
            .navigationTitle("聊天")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }.accessibilityIdentifier("close-chat")
                }
            }
        }
    }

    private func send() {
        guard !trimmedDraft.isEmpty, connected, !sending else { return }
        sending = true
        let message = trimmedDraft
        Task {
            let sent = await onSend(message)
            sendError = !sent
            if sent, trimmedDraft == message { draft = "" }
            sending = false
        }
    }
}

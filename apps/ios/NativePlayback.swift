import AVFoundation
import SwiftUI

extension DirectHLSPlayback {
    var assetOptions: [String: Any] {
        var options: [String: Any] = [:]
        let fields = ["Referer": referer, "Origin": origin].compactMapValues { value in
            value.flatMap { DirectHLSPlayback.httpsURL($0) == nil ? nil : $0 }
        }
        if !fields.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = fields }
        if let userAgent, userAgent.utf8.count <= 512, userAgent.rangeOfCharacter(from: .controlCharacters) == nil {
            options[AVURLAssetHTTPUserAgentKey] = userAgent
        }
        return options
    }
}

@MainActor
final class NativePlayback: ObservableObject {
    enum Status: Equatable {
        case loading, ready, failed
    }

    @Published private(set) var player = AVPlayer()
    @Published private(set) var status = Status.loading
    @Published private(set) var position = 0.0
    @Published private(set) var duration = 0.0
    @Published private(set) var isPlaying = false
    @Published private(set) var isMuted = false

    private var generation = 0
    private var seekRevision = 0
    private var pendingSeek = false
    private var reachedEnd = false
    private var timeObserver: (player: AVPlayer, token: Any)?
    private var statusObserver: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var preload: PreloadedVideo?

    init() {
        player.actionAtItemEnd = .pause
    }

    deinit {
        if let timeObserver { timeObserver.player.removeTimeObserver(timeObserver.token) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    }

    func prepare(_ url: URL?) {
        if preload?.url == url { return }
        discardPreload()
        if let url { preload = PreloadedVideo(url: url) }
    }

    func discardPreload() {
        preload?.player.cancelPendingPrerolls()
        preload?.player.replaceCurrentItem(with: nil)
        preload = nil
    }

    func load(_ url: URL?, autoplay: Bool = false, assetOptions: [String: Any] = [:]) {
        generation += 1
        let loadingGeneration = generation
        statusObserver = nil
        if let timeObserver { timeObserver.player.removeTimeObserver(timeObserver.token) }
        timeObserver = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        pause()
        player.currentItem?.cancelPendingSeeks()
        player.replaceCurrentItem(with: nil)
        position = 0
        duration = 0
        pendingSeek = false
        reachedEnd = false
        status = .loading

        guard let url else {
            status = .failed
            return
        }
        let item: AVPlayerItem
        if assetOptions.isEmpty, let preload, preload.url == url, preload.player.status != .failed,
           let prepared = preload.player.currentItem, prepared.status != .failed {
            // The buffered data stays with the player that prepared it.
            self.preload = nil
            prepared.preferredForwardBufferDuration = 0
            player = preload.player
            player.actionAtItemEnd = .pause
            player.isMuted = isMuted
            item = prepared
        } else {
            discardPreload()
            item = AVPlayerItem(asset: AVURLAsset(url: url, options: assetOptions))
            player.replaceCurrentItem(with: item)
        }
        statusObserver = item.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
            Task { @MainActor in
                self?.updateStatus(generation: loadingGeneration)
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == loadingGeneration else { return }
                self.reachedEnd = true
                self.position = self.duration
                self.pause()
            }
        }
        let timeToken = player.addPeriodicTimeObserver(
            forInterval: CMTime(value: 1, timescale: 8), queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == loadingGeneration,
                      !self.pendingSeek, !self.reachedEnd, self.isPlaying else { return }
                let time = self.player.currentTime().seconds
                if time.isFinite { self.position = min(self.duration, max(0, time)) }
            }
        }
        timeObserver = (player, timeToken)
        updateStatus(generation: loadingGeneration)
        if autoplay, status != .failed { play() }
    }

    private func updateStatus(generation: Int) {
        guard self.generation == generation, let item = player.currentItem else { return }
        switch item.status {
        case .readyToPlay:
            let seconds = item.duration.seconds
            duration = seconds.isFinite ? max(0, seconds) : 0
            status = .ready
        case .failed:
            status = .failed
            pause()
        default:
            break
        }
    }

    func synchronize(paused: Bool, position target: Double, rate: Double, tolerance: Double? = nil) {
        guard status == .ready, duration > 0, target.isFinite else { return }
        let position = min(target, duration)
        let current = pendingSeek ? self.position : player.currentTime().seconds
        if (!pendingSeek || tolerance != nil), abs(current - position) > (tolerance ?? (paused ? 0.35 : 1.6)) {
            seek(to: position)
        }
        if paused || position >= duration - 0.1 {
            if isPlaying { pause() }
        } else if !isPlaying {
            play()
            player.rate = Float(rate)
        } else if player.rate != Float(rate) {
            player.rate = Float(rate)
        }
    }

    func togglePlayback() {
        guard status == .ready else { return }
        if isPlaying {
            pause()
        } else if reachedEnd {
            seek(to: 0)
            play()
        } else {
            play()
        }
    }

    private func play() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        player.play()
        isPlaying = true
    }

    func pause() {
        player.pause()
        isPlaying = false
    }

    func toggleMute() {
        isMuted.toggle()
        player.isMuted = isMuted
    }

    func seek(to seconds: Double) {
        guard status == .ready, let item = player.currentItem else { return }
        let target = min(max(0, seconds), duration)
        position = target
        reachedEnd = false
        pendingSeek = true
        seekRevision += 1
        let revision = seekRevision
        let source = generation
        item.cancelPendingSeeks()
        player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == source, self.seekRevision == revision else { return }
                self.pendingSeek = false
            }
        }
    }
}

@MainActor
private final class PreloadedVideo {
    let url: URL
    let player: AVPlayer
    private var playerObserver: NSKeyValueObservation?
    private var itemObserver: NSKeyValueObservation?
    private var priming = false

    init(url: URL) {
        self.url = url
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = 2
        player = AVPlayer(playerItem: item)
        player.isMuted = true
        let onStatus: () -> Void = { [weak self] in
            Task { @MainActor in self?.primeIfReady() }
        }
        playerObserver = player.observe(\.status, options: [.initial, .new]) { _, _ in onStatus() }
        itemObserver = item.observe(\.status, options: [.initial, .new]) { _, _ in onStatus() }
    }

    private func primeIfReady() {
        guard !priming, player.status == .readyToPlay, player.currentItem?.status == .readyToPlay else { return }
        priming = true
        player.preroll(atRate: 1, completionHandler: nil)
    }
}

struct PlayerSurface: UIViewRepresentable {
    let player: AVPlayer
    let fillsFrame: Bool

    func makeUIView(context: Context) -> Surface {
        Surface()
    }

    func updateUIView(_ view: Surface, context: Context) {
        view.playerLayer.videoGravity = fillsFrame ? .resizeAspectFill : .resizeAspect
        view.attach(player)
    }

    static func dismantleUIView(_ view: Surface, coordinator: ()) {
        view.attach(nil)
    }

    final class Surface: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
        private var displayObserver: NSKeyValueObservation?

        func attach(_ player: AVPlayer?) {
            guard playerLayer.player !== player else { return }
            displayObserver = nil
            playerLayer.opacity = 0
            playerLayer.player = player
            guard player != nil else { return }
            displayObserver = playerLayer.observe(\.isReadyForDisplay, options: [.initial, .new]) { [weak self] _, _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.playerLayer.opacity = self.playerLayer.isReadyForDisplay ? 1 : 0
                }
            }
        }
    }
}

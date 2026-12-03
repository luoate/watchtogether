import AVFoundation
import SwiftUI

struct DirectHLSTestView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var playback = NativePlayback()
    @State private var address = ""
    @State private var includesHeaders = false
    @State private var referer = ""
    @State private var origin = ""
    @State private var userAgent = ""
    @State private var mode: String?
    @State private var validationMessage = ""
    @State private var scrubPosition: Double?
    @State private var failureNotes: [String] = []
    @State private var failedToFinish = false
    @FocusState private var focusedInput: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if mode != nil {
                    SystemPlayer(player: playback.player)
                        .frame(height: 190)
                        .background(.black)
                        .accessibilityHidden(true)
                }
                testForm
            }
            .navigationTitle("HLS 直连验证")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
        .onChange(of: playback.status) { _ in readErrors() }
        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.newErrorLogEntryNotification)) { event in
            if let item = event.object as? AVPlayerItem, item === playback.player.currentItem { readErrors() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification)) { event in
            if let item = event.object as? AVPlayerItem, item === playback.player.currentItem {
                failedToFinish = true
                readErrors()
            }
        }
        .onChange(of: scenePhase) { phase in
            if phase == .background { playback.pause() }
        }
        .onDisappear { playback.load(nil) }
    }

    private var testForm: some View {
        Form {
            Section("测试流") {
                input("HTTPS 播放列表地址", value: $address, keyboard: .URL)
                    .accessibilityIdentifier("hls-address")
                Toggle("启用自定义请求头", isOn: $includesHeaders)
                    .accessibilityIdentifier("hls-headers")
                if includesHeaders {
                    input("Referer", value: $referer, keyboard: .URL)
                        .accessibilityIdentifier("hls-referer")
                    input("Origin", value: $origin, keyboard: .URL)
                        .accessibilityIdentifier("hls-origin")
                    input("User-Agent（可选）", value: $userAgent)
                        .accessibilityIdentifier("hls-user-agent")
                }
                Button("开始新一轮") { start() }
                    .accessibilityIdentifier("hls-start")
                if !validationMessage.isEmpty { Text(validationMessage).foregroundStyle(.orange) }
            }

            if let mode {
                Section("播放") {
                    Text("\(mode) · \(status)")
                        .accessibilityIdentifier("hls-status")
                    Slider(value: Binding(
                        get: { min(playback.duration, scrubPosition ?? playback.position) },
                        set: { scrubPosition = $0 }
                    ), in: 0...max(0.01, playback.duration)) { editing in
                        if !editing, let scrubPosition {
                            playback.seek(to: scrubPosition)
                            self.scrubPosition = nil
                        }
                    }
                    .disabled(playback.status != .ready || playback.duration <= 0)
                    .accessibilityLabel("播放进度")
                    Text("\(Int(playback.position)) 秒")
                        .monospacedDigit()
                        .accessibilityIdentifier("hls-position")
                    Button(playback.isPlaying ? "暂停" : "继续播放") { playback.togglePlayback() }
                        .disabled(playback.status != .ready)
                }

                Section {
                    if failureNotes.isEmpty {
                        Text("暂无播放错误").foregroundStyle(.secondary)
                    } else {
                        ForEach(failureNotes.indices, id: \.self) { index in
                            Text(failureNotes[index]).font(.footnote.monospaced()).textSelection(.enabled)
                        }
                    }
                } header: {
                    Text("播放诊断")
                } footer: {
                    Text("请求头是否送达，以测试源服务端的访问日志为准。")
                }
            }
        }
    }

    private var status: String {
        if failedToFinish { return "播放中断" }
        switch playback.status {
        case .loading: return "正在加载"
        case .ready: return "视频已就绪"
        case .failed: return "播放失败"
        }
    }

    private func input(_ label: String, value: Binding<String>, keyboard: UIKeyboardType = .default) -> some View {
        TextField(label, text: value)
            .keyboardType(keyboard)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .focused($focusedInput, equals: label)
    }

    private func start() {
        guard let url = Self.streamURL(address) else {
            validationMessage = "请输入有效的 HTTPS 播放列表地址。"
            return
        }
        var options: [String: Any] = [:]
        if includesHeaders {
            let headers = ["Referer": referer, "Origin": origin, "User-Agent": userAgent]
            guard headers.values.allSatisfy({ !Self.hasControlCharacters($0) }) else {
                validationMessage = "请求头不能包含换行或其他控制字符。"
                return
            }
            let referer = referer.trimmingCharacters(in: .whitespaces)
            let origin = origin.trimmingCharacters(in: .whitespaces)
            let agent = userAgent.trimmingCharacters(in: .whitespaces)
            guard !referer.isEmpty || !origin.isEmpty || !agent.isEmpty else {
                validationMessage = "请至少填写一个请求头。"
                return
            }
            var fields: [String: String] = [:]
            if !referer.isEmpty {
                guard Self.httpsComponents(referer) != nil else {
                    validationMessage = "Referer 必须是 HTTPS 地址。"
                    return
                }
                fields["Referer"] = referer
            }
            if !origin.isEmpty {
                guard var components = Self.httpsComponents(origin),
                      components.path.isEmpty || components.path == "/", components.query == nil else {
                    validationMessage = "Origin 只填写 HTTPS 源站地址，可包含端口。"
                    return
                }
                components.path = ""
                fields["Origin"] = components.string
            }
            if !fields.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = fields }
            if !agent.isEmpty { options[AVURLAssetHTTPUserAgentKey] = agent }
        }
        mode = includesHeaders ? "自定义请求头开启" : "自定义请求头关闭"
        focusedInput = nil
        validationMessage = ""
        scrubPosition = nil
        failureNotes = []
        failedToFinish = false
        playback.load(url, autoplay: true, assetOptions: options)
    }

    private static func streamURL(_ input: String) -> URL? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        #if targetEnvironment(simulator)
        if !hasControlCharacters(text), let components = URLComponents(string: text), components.scheme == "http",
           let host = components.host, ["127.0.0.1", "localhost"].contains(host),
           components.user == nil, components.password == nil, components.fragment == nil {
            return components.url
        }
        #endif
        return httpsComponents(text)?.url
    }

    private static func httpsComponents(_ text: String) -> URLComponents? {
        guard !hasControlCharacters(text), let value = URLComponents(string: text), value.scheme == "https",
              let host = value.host, !host.isEmpty,
              value.user == nil, value.password == nil, value.fragment == nil else { return nil }
        return value
    }

    private static func hasControlCharacters(_ text: String) -> Bool {
        text.rangeOfCharacter(from: .controlCharacters) != nil
    }

    private func readErrors() {
        guard let item = playback.player.currentItem else { return }
        var notes: [String] = []
        if let error = item.error as NSError? { notes.append("\(error.domain) \(error.code)") }
        for event in (item.errorLog()?.events ?? []).suffix(8) {
            let resource = event.uri.flatMap { URLComponents(string: $0) }
            let kind = resource?.url?.pathExtension.lowercased() ?? ""
            let type = ["m3u8", "ts", "m4s", "mp4", "aac", "key"].contains(kind) ? "*." + kind : ""
            let domain = resource?.host ?? ""
            let location = [domain, type].filter { !$0.isEmpty }.joined(separator: " ")
            let note = "\(event.errorDomain) \(event.errorStatusCode) \(location)"
                .trimmingCharacters(in: .whitespaces)
            if !notes.contains(note) { notes.append(note) }
        }
        failureNotes = notes
    }
}

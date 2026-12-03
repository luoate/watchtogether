import ImageIO
import SwiftUI

struct VideoArtwork: View {
    enum Size: Int {
        case row = 320
        case stage = 960
    }

    let url: URL?
    let size: Size
    var contentMode: ContentMode = .fill

    @State private var loaded: (url: URL, image: UIImage)?

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                size == .stage ? Color.black : Color(white: 0.12)
                if let loaded, loaded.url == url {
                    Image(uiImage: loaded.image)
                        .resizable()
                        .aspectRatio(contentMode: contentMode)
                        .frame(width: geometry.size.width, height: geometry.size.height)
                } else {
                    Image(systemName: "play.rectangle")
                        .font(size == .row ? .title3 : .largeTitle)
                        .foregroundStyle(.secondary)
                }
            }
            .clipped()
        }
        .accessibilityHidden(true)
        .task(id: url) {
            guard let url else { loaded = nil; return }
            let image = await VideoArtworkCache.shared.image(for: url, pixels: size.rawValue)
            guard !Task.isCancelled else { return }
            loaded = image.map { (url, $0) }
        }
    }
}

private actor VideoArtworkCache {
    static let shared = VideoArtworkCache()

    private let images = NSCache<NSString, UIImage>()
    private let session: URLSession

    init() {
        images.countLimit = 100
        images.totalCostLimit = 24 * 1_024 * 1_024
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = URLCache(memoryCapacity: 4 * 1_024 * 1_024, diskCapacity: 28 * 1_024 * 1_024)
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.httpMaximumConnectionsPerHost = 3
        configuration.timeoutIntervalForRequest = 10
        session = URLSession(configuration: configuration, delegate: PosterRedirects(), delegateQueue: nil)
    }

    func image(for url: URL, pixels: Int) async -> UIImage? {
        guard RoomMedia.isPosterURL(url) else { return nil }
        let key = "\(pixels):\(url.absoluteString)" as NSString
        if let image = images.object(forKey: key) { return image }
        guard let (data, response) = try? await session.data(from: url), !Task.isCancelled,
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              data.count <= 8 * 1_024 * 1_024,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: pixels,
                  kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { return nil }
        let image = UIImage(cgImage: thumbnail)
        images.setObject(image, forKey: key, cost: thumbnail.bytesPerRow * thumbnail.height)
        return image
    }

    private final class PosterRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(request.url.flatMap { RoomMedia.isPosterURL($0) ? request : nil })
        }
    }
}

import CryptoKit
import Foundation

struct ComputerKey: Decodable {
    struct PublicKey: Codable {
        let kty: String
        let crv: String
        let x: String
        let y: String
    }

    struct Wrapped: Codable {
        var v = 1
        let keyId: String
        let epk: PublicKey
        let nonce: String
        let ciphertext: String
    }

    let publicKey: PublicKey?
    let keyId: String
    let soloAvailable: Bool?

    func wrap(_ roomKey: String, roomId: String) throws -> Wrapped {
        let info = "wt-computer-key-v1"
        guard let key = publicKey, key.kty == "EC", key.crv == "P-256",
              let x = RoomCipher.decode(key.x), x.count == 32, let y = RoomCipher.decode(key.y), y.count == 32,
              let secret = RoomCipher.decode(roomKey), secret.count == 32 else { throw RoomCipher.Failure.invalidKey }
        let derivedId = RoomCipher.encode(Data(SHA256.hash(data: Data("P-256|\(key.x)|\(key.y)".utf8))))
        guard String(derivedId.prefix(22)) == keyId else { throw RoomCipher.Failure.invalidKey }
        let publicPoint = try P256.KeyAgreement.PublicKey(x963Representation: Data([4]) + x + y)
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let shared = try ephemeral.sharedSecretFromKeyAgreement(with: publicPoint)
        let wrapKey = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(roomId.utf8),
                                                     sharedInfo: Data(info.utf8), outputByteCount: 32)
        let sealed = try AES.GCM.seal(secret, using: wrapKey, authenticating: Data("\(info)|\(roomId)|\(keyId)".utf8))
        let point = ephemeral.publicKey.x963Representation
        let epk = PublicKey(kty: "EC", crv: "P-256", x: RoomCipher.encode(Data(point[1..<33])),
                            y: RoomCipher.encode(Data(point[33..<65])))
        return Wrapped(keyId: keyId, epk: epk, nonce: RoomCipher.encode(Data(sealed.nonce)),
                       ciphertext: RoomCipher.encode(sealed.ciphertext + sealed.tag))
    }
}

struct RecommendationSource: Codable {
    let kind: String
    let platform: String
    let weight: Int
}

struct DiscoveryFailure: Codable {
    let message: String?
}

struct SoloResolver {
    struct Request: Encodable {
        let wrappedKey: ComputerKey.Wrapped
        let request: RoomEnvelope
    }

    struct Response: Decodable {
        struct Reply: Decodable {
            let failed: Bool?
            let envelope: RoomEnvelope?

            init(from decoder: Decoder) throws {
                struct Result: Decodable { let failed: Bool? }
                failed = try Result(from: decoder).failed
                envelope = failed == true ? nil : try RoomEnvelope(from: decoder)
            }
        }
        let reply: Reply?
    }

    struct Replies: Decodable { let replies: [RoomEvent] }

    let api: WatchAPI
    let token: String

    func resolve(_ event: RoomEvent, isCurrent: @MainActor () -> Bool) async throws -> [RoomEvent] {
        let key: ComputerKey = try await api.get("/api/computer/key", token: token)
        guard key.soloAvailable == true, key.publicKey != nil else {
            throw RelayError(status: 409, code: "solo_resolver_offline")
        }
        guard await isCurrent() else { throw CancellationError() }
        let identifier = UUID().uuidString.lowercased()
        let scope = "solo-job-" + identifier
        let secret = RoomCipher.randomKey()
        let cipher = try RoomCipher(roomId: scope, roomKey: secret)
        let endpoint = "/api/solo/requests/" + identifier
        let request = Request(wrappedKey: try key.wrap(secret, roomId: scope),
                              request: try cipher.seal(event, sender: "viewer", sequence: 1))
        let _: WatchAPI.Empty = try await api.post(endpoint, token: token, body: request)
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(95))
        while clock.now < deadline {
            try await Task.sleep(nanoseconds: 900_000_000)
            guard await isCurrent() else { throw CancellationError() }
            let response: Response
            do { response = try await api.get(endpoint, token: token) }
            catch let error as RelayError where error.status >= 500 { continue }
            catch is URLError { continue }
            guard let reply = response.reply else { continue }
            guard let envelope = reply.envelope, envelope.senderId == "computer", envelope.channel == nil else {
                throw RelayError(status: 502, code: "solo_resolver_failed")
            }
            return try cipher.open(envelope, as: Replies.self).replies
        }
        throw RelayError(status: 408, code: "solo_resolver_timeout")
    }
}

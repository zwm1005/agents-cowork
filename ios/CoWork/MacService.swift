import Foundation
import CryptoKit
import Security

enum LinkError: String, LocalizedError {
    case invalid = "请使用 Mac「我的 iPhone」中生成的配对二维码或完整链接。"
    case secureStorage = "无法保存设备凭据。请解锁 iPhone，并在 Mac 上解除配对后重试。"
    case network = "无法连接 Mac。请检查网络、局域网权限和 Mac 上的只读服务。"
    case identity = "Mac 身份验证失败。请检查地址并重新配对。"
    case missing = "会话已移出项目、归档或分页失效，请重新选择。"
    case unavailable = "Mac 暂时无法读取 Codex，请在电脑上检查登录状态后刷新。"
    var errorDescription: String? { rawValue }
}

private extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

struct Endpoint: Codable, Sendable {
    let host: String
    let port: Int
    let pin: String

    static func parse(_ text: String) throws -> (Endpoint, String) {
        let parts = text.trimmed.components(separatedBy: "/")
        guard parts.count == 7, parts[0] == "cowork:", parts[1].isEmpty, parts[2] == "pair",
              let port = Int(parts[4]), (1...65535).contains(port),
              parts[5].range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
              parts[6].range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
            throw LinkError.invalid
        }
        let address = parts[3]
        let bytes = address.split(separator: ".").compactMap { UInt8($0) }
        guard bytes.count == 4, bytes.map(String.init).joined(separator: ".") == address,
              address == "127.0.0.1" || bytes[0] == 10 ||
              (bytes[0] == 192 && bytes[1] == 168) || (bytes[0] == 172 && (16...31).contains(bytes[1])) ||
              (bytes[0] == 100 && (64...127).contains(bytes[1])) else {
            throw LinkError.invalid
        }
        return (Endpoint(host: address, port: port, pin: parts[5]), parts[6])
    }
}

private final class PinnedConnection: NSObject, URLSessionTaskDelegate {
    let endpoint: Endpoint
    init(_ endpoint: Endpoint) { self.endpoint = endpoint }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.host == endpoint.host, space.port == endpoint.port,
              space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = space.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first,
              Data(SHA256.hash(data: SecCertificateCopyData(leaf) as Data)).hex == endpoint.pin else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct HistoryPage: Decodable, Sendable {
    struct Segment: Decodable, Sendable {
        let user: Bool
        let text: String
    }
    struct Round: Identifiable, Decodable, Sendable {
        let id: String
        let messages: [Segment]
    }
    let turns: [Round]
    let cursor: String?
    let project: String
    let thread: String
}

private struct RemoteCatalog: Decodable {
    struct Project: Decodable {
        let id, name, directoryHint: String
    }
    struct Row: Decodable {
        let id, project, title, branch: String
        let updated: TimeInterval
    }
    let projects: [Project]
    let threads: [Row]
    let partial: Bool
}

private struct Link: Codable, Sendable {
    let endpoint: Endpoint
    let privateKey: Data
    var grant: String
    var mac: Mac { Mac(id: endpoint.pin, name: "我的 Mac") }

    func exchange<T: Decodable>(_ payload: [String:String], as: T.Type) async throws -> T {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config, delegate: PinnedConnection(endpoint), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let base = URL(string: "https://\(endpoint.host):\(endpoint.port)")!
        func request(_ path: String, body: Data? = nil) async throws -> Data {
            var req = URLRequest(url: base.appendingPathComponent(path))
            req.timeoutInterval = body == nil ? 10 : (payload["op"] == "pair" ? 120 : 50)
            if let body {
                req.httpMethod = "POST"
                req.httpBody = body
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            do {
                let (data, response) = try await session.data(for: req)
                switch (response as? HTTPURLResponse)?.statusCode {
                case 200: return data
                case 403: throw ServiceError.revoked
                case 410: throw ServiceError.expired
                case 409: throw LinkError.missing
                case 401: throw LinkError.identity
                default: throw LinkError.unavailable
                }
            } catch let error as URLError {
                switch error.code {
                case .cancelled, .secureConnectionFailed, .serverCertificateUntrusted,
                     .userCancelledAuthentication: throw LinkError.identity
                default: throw LinkError.network
                }
            }
        }
        let challenge = try await request("challenge")
        guard let nonce = try JSONDecoder().decode([String:String].self, from: challenge)["nonce"] else {
            throw LinkError.identity
        }
        var fields = payload
        fields["pin"] = endpoint.pin
        fields["nonce"] = nonce
        if !grant.isEmpty {
            fields["grant"] = grant
        }
        let key = try P256.Signing.PrivateKey(rawRepresentation: privateKey)
        let message = try JSONEncoder().encode(fields)
        let signature = try key.signature(for: message).derRepresentation.base64EncodedString()
        let envelope = ["data": String(decoding: message, as: UTF8.self), "signature": signature]
        let response = try await request("v1", body: JSONEncoder().encode(envelope))
        return try JSONDecoder().decode(T.self, from: response)
    }
}

private struct LinkStorage: Sendable {
    let account: String
    private var query: [String:Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "io.github.zwm1005.agentscowork.ios.private-mac",
         kSecAttrAccount as String: account]
    }

    func read() -> Link? {
        var match = query
        match[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(match as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(Link.self, from: data)
    }

    func save(_ link: Link) throws {
        var record = query
        record[kSecValueData as String] = try JSONEncoder().encode(link)
        record[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else { throw LinkError.secureStorage }
    }

    func clear() {
        SecItemDelete(query as CFDictionary)
    }
}

actor MacService: PersonalService {
    private let storage: LinkStorage
    private var prepared: (ticket: Pairing, link: Link, invite: String)?

    init(account: String = "primary") {
        storage = LinkStorage(account: account)
    }

    func devices() -> [Mac] {
        storage.read().map { [$0.mac] } ?? []
    }

    func prepare(_ value: String) throws -> Pairing {
        guard storage.read() == nil else { throw ServiceError.conflict }
        let (endpoint, token) = try Endpoint.parse(value)
        let key = P256.Signing.PrivateKey()
        let publicKey = key.publicKey.derRepresentation.base64EncodedString()
        let digest = Data(SHA256.hash(data: Data((token + ":" + publicKey).utf8))).hex
        let link = Link(endpoint: endpoint, privateKey: key.rawRepresentation, grant: "")
        let ticket = Pairing(device: link.mac, code: digest.prefix(6).uppercased(), expires: Date().addingTimeInterval(120))
        prepared = (ticket, link, token)
        return ticket
    }

    func confirm(_ challenge: Pairing) async throws {
        guard let item = prepared, item.ticket == challenge, item.ticket.expires > Date() else {
            throw ServiceError.expired
        }
        prepared = nil
        var link = item.link
        let key = try P256.Signing.PrivateKey(rawRepresentation: link.privateKey)
        let result = try await link.exchange(["op": "pair", "invite": item.invite,
                                              "key": key.publicKey.derRepresentation.base64EncodedString()],
                                             as: [String:String].self)
        guard let id = result["grant"], UUID(uuidString: id) != nil else { throw LinkError.identity }
        link.grant = id
        do {
            try storage.save(link)
        } catch {
            _ = try? await link.exchange(["op": "unlink"], as: [String:String].self)
            throw error
        }
    }

    func revoke(_ mac: Mac) async {
        guard let link = storage.read(), link.mac == mac else { return }
        storage.clear()
        _ = try? await link.exchange(["op": "unlink"], as: [String:String].self)
    }

    func snapshot(for mac: Mac) async throws -> Snapshot {
        guard let link = storage.read(), link.mac == mac, let grant = UUID(uuidString: link.grant) else {
            throw ServiceError.revoked
        }
        do {
            let remote = try await link.exchange(["op":"snapshot"], as: RemoteCatalog.self)
            let projects = remote.projects.map {
                Workspace(id: $0.id, name: $0.name, directoryHint: $0.directoryHint, branch: "")
            }
            let threads = remote.threads.map {
                Conversation(id: $0.id, project: $0.project, branch: $0.branch, title: $0.title,
                             updated: Date(timeIntervalSince1970: $0.updated), turns: [], state: .idle)
            }
            return Snapshot(device: mac, grant: grant, projects: projects, threads: threads,
                            readOnly: true, partial: remote.partial)
        } catch ServiceError.revoked {
            storage.clear()
            throw ServiceError.revoked
        }
    }

    func history(for target: Destination, cursor: String?) async throws -> HistoryPage {
        guard let link = storage.read(), link.mac.id == target.device, UUID(uuidString: link.grant) == target.grant,
              let thread = target.thread else { throw ServiceError.revoked }
        var fields = ["op":"history", "thread":thread, "project":target.project]
        fields["cursor"] = cursor
        do {
            let result = try await link.exchange(fields, as: HistoryPage.self)
            guard result.thread == thread, result.project == target.project else { throw LinkError.identity }
            return result
        } catch ServiceError.revoked {
            storage.clear()
            throw ServiceError.revoked
        }
    }

    func beginPairing() throws -> Pairing { throw LinkError.invalid }
    func submit(_ operation: SessionOperation) throws -> Receipt { throw ServiceError.readOnly }
    func receipt(for operation: SessionOperation) throws -> Receipt? { throw ServiceError.readOnly }
}

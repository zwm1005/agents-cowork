import Foundation

/// In-memory stand-in for the paired Mac. No Codex credentials, networking or file access.
actor DemoService: PersonalService {
    private var sessions: [String: Snapshot]
    private var challenge: Pairing?
    private var results: [UUID: (SessionOperation, Receipt)] = [:]
    private let now: @Sendable () -> Date

    init(now: @escaping @Sendable () -> Date = { Date() }) {
        self.now = now
        let first = DemoData.development
        sessions = [first.id: DemoData.sessions(on: first, now: now())]
    }

    func devices() -> [Mac] {
        [DemoData.development, DemoData.notebook].filter { sessions[$0.id] != nil }
    }

    func beginPairing() throws -> Pairing {
        guard let device = [DemoData.development, DemoData.notebook].first(where: {
            sessions[$0.id] == nil
        }) else { throw ServiceError.conflict }
        let request = Pairing(device: device, code: String(Int.random(in: 100000...999999)),
                              expires: now().addingTimeInterval(120))
        challenge = request
        return request
    }

    func confirm(_ request: Pairing) throws {
        guard challenge == request, request.expires > now() else { throw ServiceError.expired }
        challenge = nil
        sessions[request.device.id] = DemoData.sessions(on: request.device, now: now())
    }

    func revoke(_ mac: Mac) {
        sessions[mac.id] = nil
        results = results.filter { $0.value.0.target.device != mac.id }
        challenge = nil
    }

    func snapshot(for mac: Mac) throws -> Snapshot {
        guard var data = sessions[mac.id], data.device == mac else { throw ServiceError.revoked }
        for index in data.threads.indices {
            if let request = data.threads[index].question, request.expires <= now() {
                data.threads[index].state = .unknown
                data.threads[index].version += 1
            }
        }
        sessions[mac.id] = data
        return data
    }

    func receipt(for operation: SessionOperation) throws -> Receipt? {
        guard sessions[operation.target.device]?.grant == operation.target.grant else {
            throw ServiceError.revoked
        }
        guard let (prior, result) = results[operation.id] else { return nil }
        guard prior == operation else { throw ServiceError.conflict }
        return result
    }

    // No suspension between checking the operation, updating the turn and recording the result.
    func submit(_ operation: SessionOperation) throws -> Receipt {
        if let result = try receipt(for: operation) {
            return result
        }
        let target = operation.target
        guard var data = sessions[target.device],
              let project = data.projects.first(where: { $0.id == target.project }) else {
            throw ServiceError.revoked
        }
        guard !data.readOnly else { throw ServiceError.readOnly }
        let previous = data.conversation(target)
        guard previous?.id == target.thread,
              previous?.turns.last?.id == operation.lastTurn,
              previous?.version == operation.version else { throw ServiceError.conflict }

        let turn: Turn
        switch operation.action {
        case .message(let text):
            guard data.canSend(to: target) else { throw ServiceError.readOnly }
            guard !text.trimmed.isEmpty, text.count <= 8000 else { throw ServiceError.invalid }
            turn = Turn(input: text.trimmed, reply: "模拟 Mac 已收到这条消息，未调用 Codex 或修改文件。")
        case .answer(let id, let reply):
            guard let request = previous?.question, request.id == id,
                  request.expires > now() else { throw ServiceError.conflict }
            turn = try DemoData.response(to: reply, question: request)
        }

        let threadID: String
        if let index = data.threads.firstIndex(where: { $0.id == target.thread && $0.project == target.project }) {
            data.threads[index].turns.append(turn)
            data.threads[index].updated = now()
            data.threads[index].version += 1
            data.threads[index].state = .idle
            threadID = data.threads[index].id
        } else {
            threadID = UUID().uuidString
            let title = String(turn.input.replacingOccurrences(of: "\n", with: " ").prefix(24))
            data.threads.insert(Conversation(id: threadID, project: project.id, branch: project.branch,
                                             title: title, updated: now(), turns: [turn], state: .idle), at: 0)
        }
        let destination = data.destination(target.project, thread: threadID)
        let receipt = Receipt(id: operation.id, destination: destination)
        sessions[target.device] = data
        results[operation.id] = (operation, receipt)
        return receipt
    }
}

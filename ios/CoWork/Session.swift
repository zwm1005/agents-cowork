import Foundation

struct Mac: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
}

struct Workspace: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let directoryHint: String
    let branch: String
}

struct Destination: Hashable, Sendable {
    let device: String
    let grant: UUID
    let project: String
    let thread: String?
}

struct Snapshot: Sendable {
    let device: Mac
    var grant = UUID()
    let projects: [Workspace]
    var threads: [Conversation]
    let readOnly: Bool
    var partial = false

    func destination(_ project: String, thread: String? = nil) -> Destination {
        Destination(device: device.id, grant: grant, project: project, thread: thread)
    }

    func conversations(in project: String) -> [Conversation] {
        threads.filter { $0.project == project }.sorted { $0.updated > $1.updated }
    }

    func search(_ query: String) -> (projects: [Workspace], threads: [Conversation]) {
        let term = query.trimmed
        if term.isEmpty {
            return (projects, [])
        }
        let matches = projects.filter {
            $0.name.localizedStandardContains(term) || $0.directoryHint.localizedStandardContains(term)
        }
        return (matches, threads.filter { $0.title.localizedStandardContains(term) }
            .sorted { $0.updated > $1.updated })
    }

    func conversation(_ target: Destination) -> Conversation? {
        guard device.id == target.device, grant == target.grant else { return nil }
        return threads.first { $0.id == target.thread && $0.project == target.project }
    }

    func canSend(to target: Destination) -> Bool {
        guard !readOnly, device.id == target.device, grant == target.grant,
              projects.contains(where: { $0.id == target.project }) else { return false }
        if target.thread == nil {
            return true
        }
        return conversation(target)?.state == .idle
    }
}

struct Conversation: Identifiable, Sendable {
    enum State: Equatable, Sendable {
        case idle
        case waiting(Question)
        case external
        case approval
        case unknown
    }

    let id: String
    let project: String
    let branch: String
    let title: String
    var updated: Date
    var turns: [Turn]
    var state: State
    var version: Int = 1

    var question: Question? {
        if case .waiting(let request) = state {
            return request
        }
        return nil
    }

    var status: String {
        switch state {
        case .idle: "已结束"
        case .waiting: "待回答"
        case .external: "电脑执行中"
        case .approval: "待审批"
        case .unknown: "待核对"
        }
    }
}

struct Turn: Identifiable, Sendable {
    var id = UUID()
    let input: String
    let reply: String
    var files: [Change] = []
    var simulatedTestCount: Int?
}

struct Question: Identifiable, Equatable, Sendable {
    let id: UUID
    let prompt: String
    let options: [String]
    let expires: Date
}

struct Change: Identifiable, Sendable {
    let id: String
    let oldStart: Int
    let newStart: Int
    let lines: [Line]

    struct Line: Identifiable, Sendable {
        let id: Int
        let old: Int?
        let new: Int?
        let sign: Character
        let text: String
    }

    init(_ file: String, start: Int, newStart: Int? = nil, lines: [String]) {
        id = file
        oldStart = start
        self.newStart = newStart ?? start
        var old = start
        var new = self.newStart
        self.lines = lines.enumerated().map { index, raw in
            let sign = raw.first ?? " "
            let line = Line(id: index, old: sign == "+" ? nil : old,
                            new: sign == "-" ? nil : new, sign: sign, text: String(raw.dropFirst()))
            if sign != "+" {
                old += 1
            }
            if sign != "-" {
                new += 1
            }
            return line
        }
    }

    var additions: Int { lines.filter { $0.sign == "+" }.count }
    var deletions: Int { lines.filter { $0.sign == "-" }.count }

    var hunk: String {
        "@@ -\(oldStart),\(lines.count - additions) +\(newStart),\(lines.count - deletions) @@"
    }
}

enum Reply: Equatable, Sendable {
    case option(Int)
    case custom(String)

    func text(for question: Question) -> String? {
        switch self {
        case .option(let index):
            return question.options.indices.contains(index) ? question.options[index] : nil
        case .custom(let text):
            return text.trimmed.isEmpty ? nil : text.trimmed
        }
    }
}

struct SessionOperation: Equatable, Sendable {
    enum Action: Equatable, Sendable {
        case message(String)
        case answer(UUID, Reply)
    }

    let id = UUID()
    let target: Destination
    let version: Int?
    let lastTurn: UUID?
    var action: Action
}

struct Receipt: Sendable {
    let id: UUID
    let destination: Destination
}

struct Pairing: Identifiable, Sendable, Equatable {
    let id = UUID()
    let device: Mac
    let code: String
    let expires: Date
}

enum ServiceError: String, Error, LocalizedError {
    case revoked = "授权已失效，请重新配对。"
    case expired = "配对码失效，请重新发起配对。"
    case readOnly = "当前会话仅限查看，请回到电脑处理。"
    case conflict = "会话已更新或问题已处理，请核对最新状态。"
    case invalid = "内容为空、过长或选项无效。"
    case pending = "操作结果待核对，请先刷新会话，切勿重复发送。"

    var errorDescription: String? { rawValue }
}

protocol PersonalService: Sendable {
    func devices() async -> [Mac]
    func beginPairing() async throws -> Pairing
    func confirm(_ challenge: Pairing) async throws
    func revoke(_ mac: Mac) async
    func snapshot(for mac: Mac) async throws -> Snapshot
    func submit(_ operation: SessionOperation) async throws -> Receipt
    func receipt(for operation: SessionOperation) async throws -> Receipt?
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

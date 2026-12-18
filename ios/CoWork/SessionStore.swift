import Foundation
import Observation

enum Page: String, CaseIterable {
    case chat = "对话"
    case changes = "代码变更"
    case questions = "待回答"
}

enum Panel: Identifiable {
    case devices, projects, conversations, review(SessionOperation, Question, String)

    var id: String {
        switch self {
        case .devices: "devices"
        case .projects: "projects"
        case .conversations: "conversations"
        case .review(let operation, _, _): operation.id.uuidString
        }
    }
}

struct AnswerDraft {
    var option: Int? = 0
    var custom = ""
    var reply: Reply { option.map(Reply.option) ?? .custom(custom) }
}

@MainActor @Observable
final class SessionStore {
    private let service: any PersonalService
    private(set) var devices: [Mac] = []
    private(set) var snapshot: Snapshot?
    private(set) var target: Destination?
    private(set) var lastSync: Date?
    private(set) var busy = false
    private(set) var offline = false
    private(set) var pairing: Pairing?
    private(set) var lastWorkspace: Workspace?
    private var readingHistory = false
    private var drafts: [Destination: String] = [:]
    private var answers: [UUID: AnswerDraft] = [:]
    private var unconfirmed: [Destination: SessionOperation] = [:]
    var page = Page.chat
    var panel: Panel?
    var selectedTurn: UUID?
    var errorMessage: String?

    init(service: any PersonalService = DemoService()) {
        self.service = service
    }

    var live: MacService? { service as? MacService }

    func prepareLink(_ text: String) async {
        guard let live, !busy else { return }
        do {
            pairing = try await live.prepare(text)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func closeThread() {
        lastWorkspace = project
        target = nil
    }

    func history(_ destination: Destination, before cursor: String?) async throws -> HistoryPage {
        guard let live, let device, target == destination else { throw LinkError.missing }
        guard !readingHistory else { throw LinkError.unavailable }
        readingHistory = true
        defer { readingHistory = false }
        do {
            return try await live.history(for: destination, cursor: cursor)
        } catch ServiceError.revoked {
            await forget(device)
            throw ServiceError.revoked
        } catch LinkError.missing {
            closeThread()
            readingHistory = false
            await refresh()
            errorMessage = LinkError.missing.rawValue
            throw LinkError.missing
        }
    }

    var device: Mac? { snapshot?.device }
    var project: Workspace? { snapshot?.projects.first { $0.id == target?.project } }
    var thread: Conversation? { target.flatMap { snapshot?.conversation($0) } }
    var pending: Bool { target.flatMap { unconfirmed[$0] } != nil }
    var draft: String {
        get { target.flatMap { drafts[$0] } ?? "" }
        set {
            if let target {
                drafts[target] = newValue.isEmpty ? nil : newValue
            }
        }
    }
    var answer: AnswerDraft {
        get { thread?.question.flatMap { answers[$0.id] } ?? AnswerDraft() }
        set {
            if let question = thread?.question {
                answers[question.id] = newValue
            }
        }
    }

    var canSend: Bool {
        guard let target, !busy, !offline, !pending else { return false }
        return snapshot?.canSend(to: target) == true && !draft.trimmed.isEmpty && draft.count <= 8000
    }

    var canAnswer: Bool {
        guard let question = thread?.question, !busy, !offline, !pending,
              snapshot?.readOnly == false, question.expires > Date(),
              let text = answer.reply.text(for: question) else { return false }
        return text.count <= 2000
    }

    var hint: String {
        if pending {
            return "操作结果待核对 · 刷新以查询回执"
        }
        if offline {
            return "电脑离线 · 草稿保留在本次演示中"
        }
        if snapshot?.readOnly == true {
            return "此设备仅允许查看 · 模拟演示"
        }
        if draft.count > 8000 {
            return "消息不能超过 8,000 字"
        }
        switch thread?.state {
        case .external: return "电脑执行中 · 仅可查看，请回电脑处理"
        case .approval: return "等待电脑审批 · 手机仅可查看"
        case .unknown: return "状态待核对 · 请回到电脑确认"
        default: return "仅自己可见 · 模拟演示，不连接真实设备"
        }
    }

    func start() async {
        guard !busy, snapshot == nil else { return }
        busy = true
        defer { busy = false }
        devices = await service.devices()
        if let first = devices.first {
            await load(first)
        }
    }

    func select(_ mac: Mac) async {
        guard !busy, devices.contains(mac) else { return }
        busy = true
        defer { busy = false }
        panel = nil
        pairing = nil
        await load(mac)
    }

    func refresh() async {
        guard let device = device ?? devices.first, !busy, !readingHistory, !offline || live != nil else { return }
        busy = true
        defer { busy = false }
        await load(device)
    }

    func toggleOffline() async {
        guard !busy else { return }
        offline.toggle()
        if !offline {
            await refresh()
        }
    }

    func beginPairing() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            pairing = try await service.beginPairing()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func cancelPairing() {
        pairing = nil
    }

    func acceptPairing() async {
        guard let pairing, !busy else { return }
        busy = true
        defer {
            self.pairing = nil
            busy = false
        }
        do {
            try await service.confirm(pairing)
            devices = await service.devices()
            panel = nil
            await load(pairing.device)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func revoke() async {
        guard let device = device ?? devices.first, !busy else { return }
        busy = true
        defer { busy = false }
        await service.revoke(device)
        await forget(device)
    }

    private func forget(_ mac: Mac) async {
        drafts = drafts.filter { $0.key.device != mac.id }
        unconfirmed = unconfirmed.filter { $0.key.device != mac.id }
        answers.removeAll()
        snapshot = nil
        target = nil
        lastSync = nil
        lastWorkspace = nil
        selectedTurn = nil
        offline = false
        panel = nil
        pairing = nil
        devices = await service.devices()
    }

    private func load(_ mac: Mac) async {
        do {
            let switching = device != mac
            let original = switching ? nil : target
            var requested = original
            var resolved: SessionOperation?
            if let original, let operation = unconfirmed[original],
               let receipt = try await service.receipt(for: operation) {
                requested = try validate(receipt, for: operation)
                resolved = operation
            }
            let data = try await service.snapshot(for: mac)
            guard data.device == mac else { throw ServiceError.revoked }
            if let resolved, let requested, data.conversation(requested) != nil {
                finish(resolved)
            }
            snapshot = data
            lastSync = Date()
            offline = false
            if case .review(let operation, let question, _) = panel,
               data.conversation(operation.target)?.question?.id != question.id {
                panel = nil
                errorMessage = ServiceError.conflict.rawValue
            }
            if switching {
                answers.removeAll()
            }
            if let requested, requested.grant == data.grant, data.projects.contains(where: { $0.id == requested.project }),
               requested.thread == nil || data.conversation(requested) != nil {
                if requested != target || resolved != nil {
                    show(requested)
                }
            } else if live != nil {
                if let lastWorkspace, !data.projects.contains(lastWorkspace) {
                    self.lastWorkspace = nil
                }
                show(nil)
            } else {
                let first = data.projects.first
                let recent = first.flatMap { data.conversations(in: $0.id).first }
                show(first.map { data.destination($0.id, thread: recent?.id) })
            }
        } catch ServiceError.revoked {
            await forget(mac)
            errorMessage = ServiceError.revoked.rawValue
        } catch {
            if mac == device || live != nil {
                offline = true
            }
            if live != nil {
                snapshot = nil
                target = nil
                lastWorkspace = nil
                panel = nil
            }
            errorMessage = error.localizedDescription
        }
    }

    func open(_ workspace: Workspace, threadID: String? = nil) {
        guard let snapshot, !busy, snapshot.projects.contains(workspace) else { return }
        let route = snapshot.destination(workspace.id, thread: threadID)
        guard threadID == nil ? !snapshot.readOnly : snapshot.conversation(route) != nil else { return }
        show(route)
        panel = nil
    }

    private func show(_ destination: Destination?) {
        target = destination
        page = .chat
        selectedTurn = thread?.turns.last?.id
    }

    func viewChanges(for turn: Turn) {
        selectedTurn = turn.id
        page = .changes
    }

    func reviewAnswer() {
        guard let target, let question = thread?.question, canAnswer,
              let text = answer.reply.text(for: question) else { return }
        panel = .review(SessionOperation(target: target, version: thread?.version, lastTurn: thread?.turns.last?.id,
                                  action: .answer(question.id, answer.reply)), question, text)
    }

    func send() async {
        guard let target, canSend else { return }
        await submit(SessionOperation(target: target, version: thread?.version, lastTurn: thread?.turns.last?.id,
                               action: .message(draft)))
    }

    func submit(_ operation: SessionOperation) async {
        guard operation.target == target, !busy, !offline, !pending else { return }
        busy = true
        defer { busy = false }
        panel = nil
        do {
            let receipt = try await service.submit(operation)
            let destination = try validate(receipt, for: operation)
            guard let device else { throw ServiceError.pending }
            let fresh = try await service.snapshot(for: device)
            guard fresh.conversation(destination) != nil else { throw ServiceError.pending }
            snapshot = fresh
            lastSync = Date()
            finish(operation)
            show(destination)
        } catch ServiceError.revoked {
            if let device {
                await forget(device)
            }
            errorMessage = ServiceError.revoked.rawValue
        } catch let error as ServiceError where error != .pending {
            errorMessage = error.rawValue
            if let device {
                await load(device)
            }
        } catch {
            unconfirmed[operation.target] = operation
            errorMessage = ServiceError.pending.rawValue
        }
    }

    private func validate(_ receipt: Receipt, for operation: SessionOperation) throws -> Destination {
        let result = receipt.destination
        let origin = operation.target
        guard receipt.id == operation.id, result.device == origin.device, result.grant == origin.grant,
              result.project == origin.project,
              result.thread != nil, origin.thread == nil || result.thread == origin.thread else {
            throw ServiceError.pending
        }
        return result
    }

    private func finish(_ operation: SessionOperation) {
        unconfirmed[operation.target] = nil
        switch operation.action {
        case .message(let sent):
            if drafts[operation.target] == sent {
                drafts[operation.target] = nil
            }
        case .answer(let id, _):
            answers[id] = nil
        }
    }
}

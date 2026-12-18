import Foundation
import Testing
@testable import CoWork

@MainActor
struct SessionTests {
    @Test func newThreadAndContinuation() async throws {
        let store = SessionStore()
        await store.start()
        let empty = try #require(store.snapshot?.projects.last)
        store.open(empty)
        #expect(store.thread == nil)
        #expect(store.snapshot?.conversations(in: empty.id).isEmpty == true)
        store.draft = "检查一下当前项目"
        await store.send()
        let thread = try #require(store.thread)
        #expect(store.draft.isEmpty)
        #expect(thread.turns.count == 1)
        store.draft = "再看看日志"
        await store.send()
        #expect(store.thread?.id == thread.id)
        #expect(store.thread?.turns.count == 2)
        #expect(store.snapshot?.conversations(in: empty.id).count == 1)
        #expect(store.thread?.turns.last?.files.isEmpty == true)
        #expect(store.thread?.turns.last?.simulatedTestCount == nil)
    }

    @Test func searchAndIsolation() async throws {
        let store = SessionStore()
        await store.start()
        let snapshot = try #require(store.snapshot)
        #expect(snapshot.search("  CoDeX ").projects.map(\.id) == ["cowork"])
        #expect(snapshot.search("订单").threads.map(\.id) == ["retry", "api"])
        #expect(snapshot.search("     ").projects.map(\.id) == ["orders", "cowork", "mine", "empty"])
        let original = try #require(store.thread)
        store.draft = "当前问题的草稿"
        store.open(snapshot.projects[0], threadID: "refund")
        #expect(store.draft.isEmpty)
        store.draft = "退款草稿"
        store.open(snapshot.projects[1], threadID: "retry")
        #expect(store.thread?.id == "refund")
        store.open(snapshot.projects[0], threadID: original.id)
        #expect(store.draft == "当前问题的草稿")
        #expect(!store.canSend)
        await store.beginPairing()
        await store.acceptPairing()
        #expect(store.snapshot?.search("订单").threads.isEmpty == true)
        #expect(store.snapshot?.readOnly == true)
        #expect(store.draft.isEmpty)
        store.draft = "其他设备"
        #expect(!store.canSend)
        await store.select(snapshot.device)
        #expect(store.draft == "当前问题的草稿")
        await store.revoke()
        #expect(store.snapshot == nil)
        #expect(store.target == nil)
        await store.beginPairing()
        await store.acceptPairing()
        #expect(store.draft.isEmpty)
    }

    @Test func readOnlyAndOffline() async throws {
        let store = SessionStore()
        await store.start()
        let data = try #require(store.snapshot)
        await store.toggleOffline()
        #expect(!store.canAnswer)
        store.draft = "待发送"
        await store.toggleOffline()
        #expect(store.canAnswer)
        #expect(store.draft == "待发送")
        for thread in data.threads where thread.state == .external || thread.state == .approval {
            let project = try #require(data.projects.first { $0.id == thread.project })
            store.open(project, threadID: thread.id)
            store.draft = "不要执行"
            await store.send()
            #expect(!store.canSend)
            #expect(!store.canAnswer)
            #expect(store.thread?.turns.count == 1)
            #expect(store.draft == "不要执行")
        }
    }

    @Test func answerPreservesDraftAndDiff() async throws {
        let store = SessionStore()
        await store.start()
        let original = try #require(store.thread)
        let file = try #require(original.turns[0].files.first)
        #expect(file.hunk == "@@ -36,3 +36,4 @@")
        #expect(file.additions == 2 && file.deletions == 1)
        #expect(file.lines[1].old == 37 && file.lines[1].new == nil)
        #expect(file.lines[2].old == nil && file.lines[2].new == 37)
        #expect(file.lines.last?.old == 38 && file.lines.last?.new == 39)
        store.draft = "保留草稿"
        store.answer.option = 1
        store.reviewAnswer()
        guard case .review(let op, _, let answer) = store.panel else {
            Issue.record("没有确认步骤")
            return
        }
        #expect(answer == "重试 2 次，间隔 1 秒")
        await store.submit(op)
        let current = try #require(store.thread)
        #expect(current.id == original.id && current.turns.count == 2)
        #expect(current.turns.first?.id == original.turns.first?.id)
        #expect(current.turns.last?.reply.contains("1000 ms") == true)
        #expect(current.question == nil)
        #expect(store.draft == "保留草稿")
        #expect(store.canSend)
        #expect(store.selectedTurn == current.turns.last?.id)
    }

    @Test func customAnswerMustHaveText() async throws {
        let store = SessionStore()
        await store.start()
        store.answer.option = nil
        store.answer.custom = "   "
        #expect(!store.canAnswer)
        store.answer.custom = "  暂不调整  "
        store.reviewAnswer()
        guard case .review(let op, _, _) = store.panel else {
            Issue.record("未显示自定义答案")
            return
        }
        await store.submit(op)
        #expect(store.thread?.turns.last?.input == "暂不调整")
        #expect(store.thread?.turns.last?.files.isEmpty == true)
        #expect(store.thread?.turns.last?.simulatedTestCount == nil)
    }
}

/// Simulate a connection loss after the Mac accepted the operation.
private struct DroppedReply: PersonalService {
    let server = DemoService()
    func devices() async -> [Mac] { await server.devices() }
    func beginPairing() async throws -> Pairing { try await server.beginPairing() }
    func confirm(_ challenge: Pairing) async throws { try await server.confirm(challenge) }
    func revoke(_ mac: Mac) async { await server.revoke(mac) }
    func snapshot(for mac: Mac) async throws -> Snapshot { try await server.snapshot(for: mac) }
    func submit(_ operation: SessionOperation) async throws -> Receipt {
        _ = try await server.submit(operation)
        throw URLError(.networkConnectionLost)
    }
    func receipt(for operation: SessionOperation) async throws -> Receipt? {
        try await server.receipt(for: operation)
    }
}

extension SessionTests {
    @Test func refreshRetrievesLostReceiptWithoutResending() async throws {
        let store = SessionStore(service: DroppedReply())
        await store.start()
        let workspace = try #require(store.snapshot?.projects.last)
        store.open(workspace)
        store.draft = "只执行一次"
        await store.send()
        #expect(store.pending)
        #expect(!store.canSend)
        #expect(store.draft == "只执行一次")
        await store.send()
        await store.refresh()
        #expect(!store.pending)
        #expect(store.thread?.turns.count == 1)
        #expect(store.snapshot?.conversations(in: workspace.id).count == 1)
        #expect(store.draft.isEmpty)
    }

    @Test func staleReviewClosesAfterAnotherClientAnswers() async throws {
        let mac = DemoService()
        let phone = SessionStore(service: mac)
        let other = SessionStore(service: mac)
        await phone.start()
        await other.start()
        phone.reviewAnswer()
        other.reviewAnswer()
        guard case .review(let op, _, _) = other.panel else {
            Issue.record("缺少待回答请求")
            return
        }
        await other.submit(op)
        await phone.refresh()
        #expect(phone.panel == nil)
        #expect(phone.errorMessage == ServiceError.conflict.rawValue)
        #expect(phone.thread?.question == nil)
        #expect(phone.thread?.turns.count == 2)
    }
}

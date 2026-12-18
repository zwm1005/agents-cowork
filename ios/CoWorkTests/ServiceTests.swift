import Foundation
import Testing
import os
@testable import CoWork

struct ServiceTests {
    @Test func pairingIsSingleUseAndExpires() async throws {
        let clock = OSAllocatedUnfairLock(initialState: Date())
        let service = DemoService(now: { clock.withLock { $0 } })
        let first = try await service.beginPairing()
        clock.withLock { $0.addTimeInterval(120) }
        await #expect(throws: ServiceError.expired) { try await service.confirm(first) }
        let next = try await service.beginPairing()
        try await service.confirm(next)
        await #expect(throws: ServiceError.expired) { try await service.confirm(next) }
        let snapshot = try await service.snapshot(for: next.device)
        let write = SessionOperation(target: snapshot.destination("mine"), version: nil, lastTurn: nil, action: .message("拒绝"))
        await #expect(throws: ServiceError.readOnly) { try await service.submit(write) }
    }

    @Test func replayAfterRevokeFailsEvenIfRepaired() async throws {
        let service = DemoService()
        let data = try await service.snapshot(for: DemoData.development)
        let old = SessionOperation(target: data.destination("empty"), version: nil, lastTurn: nil, action: .message("旧请求"))
        await service.revoke(data.device)
        await #expect(throws: ServiceError.revoked) { try await service.snapshot(for: data.device) }
        let pair = try await service.beginPairing()
        try await service.confirm(pair)
        await #expect(throws: ServiceError.revoked) { try await service.submit(old) }
        let new = try await service.snapshot(for: data.device)
        #expect(new.grant != data.grant)
        #expect(new.conversations(in: "empty").isEmpty)
    }

    @Test func duplicateRequestsReturnOneThread() async throws {
        let service = DemoService()
        let data = try await service.snapshot(for: DemoData.development)
        let op = SessionOperation(target: data.destination("empty"), version: nil, lastTurn: nil, action: .message("创建一次"))
        async let first = service.submit(op)
        async let duplicate = service.submit(op)
        let receipts = try await (first, duplicate)
        #expect(receipts.0.destination == receipts.1.destination)
        let updated = try await service.snapshot(for: data.device)
        #expect(updated.conversations(in: "empty").count == 1)
        var modified = op
        modified.action = .message("替换内容")
        await #expect(throws: ServiceError.conflict) { try await service.submit(modified) }
    }

    @Test func onlyOneAnswerAndNoCrossProjectAccess() async throws {
        let service = DemoService()
        let data = try await service.snapshot(for: DemoData.development)
        let thread = try #require(data.threads.first)
        let question = try #require(thread.question)
        func operation(_ project: String, _ choice: Int) -> SessionOperation {
            SessionOperation(target: data.destination(project, thread: thread.id), version: thread.version,
                      lastTurn: thread.turns.last?.id, action: .answer(question.id, .option(choice)))
        }
        let invalid = operation("mine", 0)
        await #expect(throws: ServiceError.conflict) { try await service.submit(invalid) }
        let first = operation(thread.project, 0)
        let second = operation(thread.project, 1)
        _ = try await service.submit(first)
        await #expect(throws: ServiceError.conflict) { try await service.submit(second) }
        let result = try await service.snapshot(for: data.device)
        #expect(result.conversation(first.target)?.turns.count == 2)
    }

    @Test func expiredQuestionBecomesReadOnly() async throws {
        let clock = OSAllocatedUnfairLock(initialState: Date())
        let service = DemoService(now: { clock.withLock { $0 } })
        let data = try await service.snapshot(for: DemoData.development)
        let thread = try #require(data.threads.first)
        let question = try #require(thread.question)
        let op = SessionOperation(target: data.destination(thread.project, thread: thread.id),
                           version: thread.version, lastTurn: thread.turns.last?.id,
                           action: .answer(question.id, .option(1)))
        clock.withLock { $0.addTimeInterval(3601) }
        await #expect(throws: ServiceError.conflict) { try await service.submit(op) }
        let fresh = try await service.snapshot(for: data.device)
        #expect(fresh.conversation(op.target)?.state == .unknown)
        #expect(!fresh.canSend(to: op.target))
    }
}

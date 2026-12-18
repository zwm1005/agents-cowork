import Foundation
import Testing
@testable import CoWork

struct LiveMacTests {
    @Test func privateAddressesAndStrictLinkShape() throws {
        let hex = String(repeating: "1", count: 64)
        for host in ["192.168.1.2","10.10.0.1","100.64.1.2","127.0.0.1"] {
            let (endpoint, _) = try Endpoint.parse("cowork://pair/\(host)/38000/\(hex)/\(hex)")
            #expect(endpoint.host == host)
        }
        for host in ["example.org","10.0.0.2@bad","127.1","8.8.8.8","192.168.01.1"] {
            #expect(throws: LinkError.invalid) {
                try Endpoint.parse("cowork://pair/\(host)/38000/\(hex)/\(hex)")
            }
        }
    }

    // Opt-in. The integration runner provides a private file, never a production pairing.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["COWORK_TEST_FILE"] != nil))
    func macRoundTrip() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["COWORK_TEST_FILE"])
        let file = URL(fileURLWithPath: path)
        let invitation = try String(contentsOf: file, encoding: .utf8)
        let account = "test-" + UUID().uuidString
        let phone = MacService(account: account)
        let ticket = try await phone.prepare(invitation)
        try ticket.code.write(to: file.appendingPathExtension("code"), atomically: true, encoding: .utf8)
        try await phone.confirm(ticket)
        let restarted = MacService(account: account)
        let devices = await restarted.devices()
        let device = try #require(devices.first)
        do {
            let snapshot = try await restarted.snapshot(for: device)
            #expect(snapshot.readOnly)
            #expect(snapshot.projects.count == 1)
            let project = try #require(snapshot.projects.first)
            let row = try #require(snapshot.conversations(in: project.id).first)
            let route = snapshot.destination(project.id, thread: row.id)
            #expect(!snapshot.canSend(to: route))
            let page = try await restarted.history(for: route, cursor: nil)
            let messages = page.turns.flatMap(\.messages)
            #expect(messages.contains { $0.user })
            #expect(messages.contains { !$0.user })
            print("Verified signed read: \(snapshot.projects.count) project, \(snapshot.threads.count) threads, \(page.turns.count) turns, \(messages.count) segments")
            let wrong = snapshot.destination(String(repeating: "a", count: 64), thread: row.id)
            await #expect(throws: LinkError.missing) {
                try await restarted.history(for: wrong, cursor: nil)
            }
        } catch {
            await restarted.revoke(device)
            throw error
        }
        await restarted.revoke(device)
        #expect(await phone.devices().isEmpty)
    }
}

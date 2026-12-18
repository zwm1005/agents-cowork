import Foundation

enum DemoData {
    static let development = Mac(id: "dev", name: "开发 Mac")
    static let notebook = Mac(id: "laptop", name: "随身 Mac")

    static func sessions(on device: Mac, now: Date = Date()) -> Snapshot {
        let orders = Workspace(id: "orders", name: "orders", directoryHint: "code/orders", branch: "main")
        let cowork = Workspace(id: "cowork", name: "agents-cowork", directoryHint: "mine/agents-cowork", branch: "本地目录")
        let mine = Workspace(id: "mine", name: "mine", directoryHint: "code/mine", branch: "main")
        let empty = Workspace(id: "empty", name: "playground", directoryHint: "demo/playground", branch: "main")

        func sample(_ id: String, _ project: Workspace, _ title: String, _ age: TimeInterval,
                    _ input: String, _ reply: String, _ state: Conversation.State = .idle) -> Conversation {
            Conversation(id: id, project: project.id, branch: project.branch, title: title,
                         updated: now.addingTimeInterval(-age),
                         turns: [Turn(input: input, reply: reply)], state: state)
        }

        if device == notebook {
            return Snapshot(device: device, projects: [mine, empty], threads: [
                sample("notes", mine, "整理发布清单", 25, "发布前要核对什么？",
                       "先确认版本号、构建结果和回退包，再检查签名。")
            ], readOnly: true)
        }

        let firstTurn = Turn(
            input: "订单查询超时后帮我加上重试。只改查询，别动下单逻辑。",
            reply: "已把重试限定在订单查询接口，并补了超时测试。下单逻辑保持不变。",
            files: [
                Change("OrderQuery.java", start: 36, lines: [
                    " public Order find(String id) {",
                    "-    return api.get(id);",
                    "+    return retry.onTimeout(1,",
                    "+        () -> api.get(id));",
                    " }"
                ]),
                Change("OrderQueryTest.java", start: 62, lines: [
                    "+@Test void retriesOnTimeout() {",
                    "+    givenTimeoutThenSuccess();",
                    "+    query.find(\"A100\");",
                    "+    verify(api, times(2)).get(\"A100\");",
                    "+}"
                ])
            ])
        let question = Question(id: UUID(), prompt: "查询超时后，按哪种策略重试？",
                                options: ["重试 1 次，间隔 500 ms", "重试 2 次，间隔 1 秒"],
                                expires: now.addingTimeInterval(3600))
        let retry = Conversation(id: "retry", project: orders.id, branch: "fix/retry", title: "订单查询超时重试",
                                 updated: now, turns: [firstTurn], state: .waiting(question))
        return Snapshot(device: device, projects: [orders, cowork, mine, empty], threads: [
            retry,
            sample("refund", orders, "退款回调的幂等校验", 1800, "重复收到退款回调时，怎么避免重复处理？",
                   "先按退款单号查重，再用数据库唯一约束处理并发到达的回调。"),
            sample("api", orders, "订单查询接口联调", 86400, "帮我列一下联调需要覆盖的场景。",
                   "建议覆盖正常返回、订单不存在和上游超时三个场景。"),
            sample("mobile", cowork, "手机端工作区切换", 80, "手机上可以选择电脑里的项目吗？",
                   "可以。选择工作区后，点开之前的会话就能接着聊。"),
            sample("relay", cowork, "中继连接诊断", 90000, "如何区分直连和中继？",
                   "正在检查连接设置，请在发起任务的电脑上查看进度。", .external),
            sample("notes", mine, "整理本地工具说明", 172800, "帮我梳理一下使用说明。",
                   "已整理好说明，等待你在电脑上确认文件写入权限。", .approval)
        ], readOnly: false)
    }

    static func response(to reply: Reply, question: Question) throws -> Turn {
        guard let text = reply.text(for: question), text.count <= 2000 else { throw ServiceError.invalid }
        guard case .option(let index) = reply else {
            return Turn(input: text, reply: "已记录补充要求。自定义内容不会触发模拟代码修改。")
        }
        let times = index + 1
        let delay = times * 500
        return Turn(input: text, reply: "已将查询超时策略调整为重试 \(times) 次，间隔 \(delay) ms。",
                    files: [Change("OrderQuery.java", start: 36, lines: [
                        " public Order find(String id) {",
                        "-    return retry.onTimeout(1,",
                        "+    return retry.onTimeout(\(times),",
                        "+        Duration.ofMillis(\(delay)),",
                        "         () -> api.get(id));",
                        " }"
                    ])], simulatedTestCount: 3)
    }
}

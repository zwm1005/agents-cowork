import SwiftUI

struct HistoryReader: View {
    @Environment(SessionStore.self) private var store
    let target: Destination
    let thread: Conversation
    @State private var rounds: [HistoryPage.Round] = []
    @State private var cursor: String?
    @State private var loading = false
    @State private var failure: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                IconButton(icon: "chevron.left", label: "返回工作区") {
                    store.closeThread()
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(thread.title).lineLimit(2).font(.headline)
                    Text((store.project?.name ?? "") + " · " + thread.branch)
                        .font(.caption).lineLimit(1).foregroundStyle(Color.muted)
                }
                Spacer()
                Tag(text: "只读")
            }.padding(.horizontal, 16).padding(.vertical, 10)
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        if let failure {
                            Text(failure).font(.subheadline).foregroundStyle(Color.negative)
                            Button("重新读取") { Task { await read() } }
                        } else if loading {
                            ProgressView().frame(maxWidth: .infinity)
                        } else if let cursor {
                            Button("加载更早的对话") {
                                Task {
                                    let anchor = rounds.first?.id
                                    await read(before: cursor)
                                    if let anchor {
                                        proxy.scrollTo(anchor, anchor: .top)
                                    }
                                }
                            }
                            .font(.subheadline).foregroundStyle(Color.muted)
                            .frame(maxWidth: .infinity, minHeight: 38)
                        } else if rounds.isEmpty {
                            BlankState(symbol: "text.bubble", title: "暂无可见对话", detail: "仅展示用户与 Codex 的文字消息。")
                        }
                        ForEach(rounds) { round in
                            VStack(alignment: .leading, spacing: 16) {
                                if round.messages.isEmpty {
                                    Text("本轮没有可展示的文字").font(.caption).foregroundStyle(Color.muted)
                                }
                                ForEach(round.messages.indices, id: \.self) { index in
                                    let item = round.messages[index]
                                    if item.user {
                                        Text(verbatim: item.text).lineSpacing(4)
                                            .padding(14).background(Color.soft, in: RoundedRectangle(cornerRadius: 17))
                                            .frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 32)
                                    } else {
                                        VStack(alignment: .leading, spacing: 8) {
                                            if index == 0 || round.messages[index - 1].user {
                                                Label("Codex", systemImage: "terminal.fill").font(.subheadline.bold())
                                            }
                                            Text(verbatim: item.text).lineSpacing(5)
                                                .accessibilityIdentifier("history.reply")
                                        }
                                    }
                                }
                            }
                            .font(.system(size: 15)).textSelection(.enabled)
                            .id(round.id)
                        }
                        Color.clear.frame(height: 2).id("end")
                    }
                    .padding(20)
                }
                .refreshable { await store.refresh() }
                .task(id: thread.updated) {
                    await read()
                }
                .onChange(of: rounds.last?.id) { _, id in
                    if id != nil {
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
            }
        }
    }

    private func read(before cursor: String? = nil) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        failure = nil
        do {
            let page = try await store.history(target, before: cursor)
            guard !Task.isCancelled, store.target == target else { return }
            let retained = cursor == nil ? [] : rounds
            let prior = Set(retained.map(\.id))
            rounds = page.turns.filter { !prior.contains($0.id) } + retained
            self.cursor = page.cursor
        } catch {
            if !Task.isCancelled {
                failure = error.localizedDescription
            }
        }
    }
}

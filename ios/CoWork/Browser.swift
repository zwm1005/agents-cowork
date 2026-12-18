import SwiftUI

struct SheetHeader: View {
    @Environment(\.dismiss) private var dismiss
    let title: String

    var body: some View {
        HStack {
            Text(title).font(.system(size: 19, weight: .bold)).lineLimit(1)
            Spacer()
            IconButton(icon: "xmark", label: "关闭") { dismiss() }
                .accessibilityIdentifier("close")
        }
    }
}

struct Browser: View {
    @Environment(SessionStore.self) private var store
    @State private var workspace: Workspace?
    @State private var query = ""
    @FocusState private var searching: Bool

    init(start: Workspace?) {
        _workspace = State(initialValue: start)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if store.live != nil {
                Text(workspace?.name ?? "工作区")
                    .font(.system(size: 24, weight: .bold)).lineLimit(1)
            } else {
                SheetHeader(title: workspace?.name ?? "选择工作区")
            }
            if let snapshot = store.snapshot {
                if let workspace {
                    Button {
                        self.workspace = nil
                    } label: {
                        Label("所有工作区", systemImage: "arrow.left").font(.system(size: 14, weight: .medium))
                    }.accessibilityIdentifier("allProjects")
                    context("folder", workspace.directoryHint)
                    let threads = snapshot.conversations(in: workspace.id)
                    Text("工作区会话 · \(threads.count)").font(.system(size: 13)).foregroundStyle(Color.muted)
                    ScrollView {
                        if threads.isEmpty {
                            BlankState(symbol: "text.bubble", title: "暂无会话",
                                       detail: snapshot.readOnly ? "当前工作区仅可查看。" : "可以在这里新建第一个会话。")
                        } else {
                            LazyVStack(spacing: 3) {
                                ForEach(threads) { thread in
                                    sessionRow(thread, in: workspace)
                                }
                            }
                        }
                    }
                    if !snapshot.readOnly {
                        Button {
                            store.open(workspace)
                        } label: {
                            Label("在此工作区新建会话", systemImage: "square.and.pencil")
                        }
                        .buttonStyle(PrimaryAction())
                        .accessibilityIdentifier("create")
                    }
                } else {
                    context("laptopcomputer", "\(snapshot.device.name) · Codex 桌面版")
                    HStack(spacing: 10) {
                        Image(systemName: "magnifyingglass").foregroundStyle(Color.muted)
                        TextField("搜索工作区或会话", text: $query)
                            .focused($searching).autocorrectionDisabled().textInputAutocapitalization(.never)
                            .submitLabel(.search).accessibilityIdentifier("search")
                        if !query.isEmpty {
                            Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                                .foregroundStyle(Color.muted).accessibilityLabel("清除搜索")
                        }
                    }
                    .font(.system(size: 15))
                    .padding(.horizontal, 14).frame(height: 44)
                    .background(Color.soft, in: RoundedRectangle(cornerRadius: 13))
                    results(snapshot)
                }
            }
        }
        .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 12)
        .disabled(store.busy)
    }

    private func context(_ icon: String, _ text: String) -> some View {
        HStack {
            Label(text, systemImage: icon).lineLimit(1).truncationMode(.middle)
            Spacer()
            Tag(text: store.live == nil ? "示例数据" : "只读")
        }.font(.system(size: 13)).foregroundStyle(Color.muted)
    }

    private func results(_ snapshot: Snapshot) -> some View {
        let found = snapshot.search(query)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 3) {
                ForEach(found.projects) { project in
                    Button {
                        searching = false
                        workspace = project
                    } label: {
                        BrowserRow(icon: "folder", title: project.name, subtitle: project.directoryHint,
                                   selected: project.id == store.project?.id, check: false) {
                            Text("\(snapshot.conversations(in: project.id).count) 个会话")
                                .font(.system(size: 12)).foregroundStyle(Color.muted)
                        }
                    }.accessibilityIdentifier("project.\(project.id)")
                }
                if !found.threads.isEmpty {
                    Text("匹配的会话").font(.footnote).foregroundStyle(Color.muted).padding(.vertical, 8)
                    ForEach(found.threads) { thread in
                        if let project = snapshot.projects.first(where: { $0.id == thread.project }) {
                            sessionRow(thread, in: project, global: true)
                        }
                    }
                }
                if found.projects.isEmpty && found.threads.isEmpty {
                    BlankState(symbol: "magnifyingglass", title: "没有匹配的结果", detail: "试试其他工作区名或会话标题。")
                }
            }
        }.scrollDismissesKeyboard(.interactively)
    }

    private func sessionRow(_ thread: Conversation, in project: Workspace, global: Bool = false) -> some View {
        let selected = thread.id == store.thread?.id && thread.project == store.project?.id
        let prefix = global ? project.name + " · " : ""
        return Button {
            store.open(project, threadID: thread.id)
        } label: {
            BrowserRow(icon: "ellipsis.message", title: thread.title,
                       subtitle: prefix + thread.branch + " · " + activity(thread.updated),
                       selected: selected, check: selected) {
                if thread.state != .idle {
                    Tag(text: thread.status, dark: thread.question != nil)
                }
            }
        }.accessibilityIdentifier("thread.\(thread.id)")
    }

    private func activity(_ date: Date) -> String {
        if -date.timeIntervalSinceNow < 60 {
            return "刚刚"
        }
        if Calendar.current.isDateInToday(date) {
            return date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
        }
        if Calendar.current.isDateInYesterday(date) {
            return "昨天"
        }
        return date.formatted(.dateTime.month(.twoDigits).day(.twoDigits))
    }
}

struct BrowserRow<Accessory: View>: View {
    let icon: String
    let title: String
    let subtitle: String
    let selected: Bool
    let check: Bool
    @ViewBuilder let accessory: () -> Accessory

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: icon).font(.system(size: 16))
                .frame(width: 38, height: 38)
                .background(.white, in: RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(Color.stroke, lineWidth: 0.8))
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.system(size: 15, weight: .semibold))
                Text(subtitle).font(.system(size: 12)).foregroundStyle(Color.muted)
            }
            .lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 0)
            accessory().fixedSize()
            Image(systemName: check ? "checkmark" : "chevron.right")
                .font(.system(size: 12, weight: .medium)).foregroundStyle(Color.muted)
        }
        .padding(.horizontal, 11).frame(minHeight: 70)
        .background(selected ? Color.soft : .white, in: RoundedRectangle(cornerRadius: 15))
        .contentShape(Rectangle())
    }
}

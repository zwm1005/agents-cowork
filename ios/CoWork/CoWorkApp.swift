import SwiftUI

@main
struct CoWorkApp: App {
    @State private var store = ProcessInfo.processInfo.arguments.contains("--demo") ||
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        ? SessionStore() : SessionStore(service: MacService())
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if store.live != nil {
                    PersonalHome()
                } else {
                    HomeView()
                }
            }
                .environment(store)
                .environment(\.locale, Locale(identifier: "zh_Hans_CN"))
                .tint(.ink)
                .preferredColorScheme(.light)
                .task { await store.start() }
                .onChange(of: phase) { _, next in
                    if next == .active && (store.live == nil || store.snapshot != nil) {
                        Task { await store.refresh() }
                    }
                }
        }
    }
}

extension Color {
    static let ink = Color(red: 0.09, green: 0.095, blue: 0.105)
    static let muted = Color(red: 0.40, green: 0.42, blue: 0.44)
    static let soft = Color(red: 0.949, green: 0.953, blue: 0.958)
    static let stroke = Color(red: 0.87, green: 0.88, blue: 0.89)
    static let positive = Color(red: 0.015, green: 0.47, blue: 0.29)
    static let negative = Color(red: 0.74, green: 0.24, blue: 0.2)
}

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 15, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(.white)
            .background(Color.ink, in: RoundedRectangle(cornerRadius: 13))
            .opacity(enabled ? (configuration.isPressed ? 0.65 : 1) : 0.32)
            .contentShape(Rectangle())
    }
}

struct IconButton: View {
    let icon: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 16, weight: .medium))
                .frame(width: 35, height: 35)
                .overlay(Circle().strokeBorder(Color.stroke, lineWidth: 0.8))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

struct Tag: View {
    let text: String
    var dark = false
    var body: some View {
        Text(text).font(.system(size: 11, weight: .medium))
            .foregroundStyle(dark ? .white : Color.muted)
            .padding(.horizontal, 6).padding(.vertical, 3)
            .background(dark ? Color.ink : .soft, in: RoundedRectangle(cornerRadius: 5))
    }
}

struct BlankState: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol).font(.title).foregroundStyle(Color.muted).padding(.bottom, 4)
            Text(title).font(.headline)
            Text(detail).font(.subheadline).foregroundStyle(Color.muted).lineSpacing(4)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity).padding(.horizontal, 24).padding(.vertical, 60)
    }
}

/// Cover both the main view and any presented sheet in the app switcher.
struct PrivacyCover: ViewModifier {
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content.overlay {
            if phase != .active {
                ZStack {
                    Color.white.ignoresSafeArea()
                    Image("Brand").resizable().frame(width: 56, height: 56)
                }
            }
        }
    }
}

struct ServiceAlert: ViewModifier {
    @Environment(SessionStore.self) private var store

    func body(content: Content) -> some View {
        content.alert("Agents CoWork", isPresented: Binding(
            get: { store.errorMessage != nil },
            set: { isPresented in
                if !isPresented {
                    store.errorMessage = nil
                }
            }
        )) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(store.errorMessage ?? "")
        }
    }
}

enum Editor { case draft, answer }

struct HomeView: View {
    @Environment(SessionStore.self) private var store
    @FocusState private var editor: Editor?

    var body: some View {
        @Bindable var store = store
        VStack(spacing: 0) {
            if editor == nil || store.device == nil {
                brandBar
            }
            if store.device == nil {
                Spacer()
                if store.busy {
                    ProgressView()
                } else {
                    BlankState(symbol: "laptopcomputer", title: "选择一台电脑",
                               detail: "配对模拟 Mac，体验工作区、对话和代码变更。")
                    Button("我的设备") { store.panel = .devices }
                        .buttonStyle(PrimaryAction()).padding(.horizontal, 36)
                }
                Spacer()
            } else if store.project == nil {
                BlankState(symbol: "folder", title: "暂无可见工作区", detail: "请在电脑上检查项目授权。")
                Spacer()
            } else {
                if editor == nil {
                    titleBar
                    tabs
                } else {
                    HStack {
                        Text(store.thread?.title ?? "新建会话").font(.subheadline.weight(.semibold)).lineLimit(1)
                        Spacer()
                        Button("完成") { editor = nil }.font(.subheadline)
                    }.padding(.horizontal, 18).frame(height: 40)
                }
                Divider()
                content
                    .id(store.target)
                    .frame(maxHeight: .infinity)
                if editor != .answer {
                    Composer(editor: $editor)
                }
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(Color.ink)
        .background(Color.white)
        .modifier(PrivacyCover())
        .modifier(ServiceAlert())
        .sheet(item: $store.panel, onDismiss: { store.cancelPairing() }) { panel in
            Group {
                switch panel {
                case .projects:
                    Browser(start: nil)
                        .presentationDetents([.height(470), .large])
                case .conversations:
                    Browser(start: store.project)
                        .presentationDetents([.height(470), .large])
                case .devices:
                    DevicesView()
                        .presentationDetents([.height(460), .large])
                case .review(let operation, let question, let answer):
                    AnswerReview(operation: operation, question: question, answer: answer)
                        .presentationDetents([.height(375), .large])
                }
            }
            .buttonStyle(.plain)
            .foregroundStyle(Color.ink)
            .presentationDragIndicator(.visible)
            .presentationBackground(.white)
            .modifier(PrivacyCover())
            .modifier(ServiceAlert())
        }
        .onChange(of: store.panel?.id) { _, _ in editor = nil }
    }

    var brandBar: some View {
        HStack(spacing: 8) {
            Image("Brand").resizable().frame(width: 26, height: 26)
            Text("Agents CoWork").font(.system(size: 16, weight: .bold)).tracking(-0.5)
            Tag(text: "演示")
            Spacer(minLength: 0)
            Button {
                store.panel = .devices
            } label: {
                HStack(spacing: 7) {
                    if store.device != nil {
                        Circle().fill(store.offline ? Color.muted : .positive)
                            .frame(width: 7, height: 7)
                    }
                    Text(store.device?.name ?? "我的设备").font(.system(size: 13, weight: .semibold))
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .medium))
                }
                .padding(.horizontal, 13).frame(height: 33)
                .background(Color.soft.opacity(0.8), in: Capsule())
                .frame(height: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier("devices")
            .accessibilityValue(store.offline ? "离线" : "模拟设备")
        }
        .padding(.horizontal, 19).padding(.top, 2)
    }

    var titleBar: some View {
        HStack(spacing: 3) {
            VStack(alignment: .leading, spacing: 4) {
                Text(store.thread?.title ?? "新建会话")
                    .font(.system(size: 21, weight: .bold))
                    .lineLimit(1).truncationMode(.tail)
                HStack(spacing: 10) {
                    Button {
                        store.panel = .projects
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "folder").font(.system(size: 12))
                            Text(store.project?.name ?? "").font(.system(size: 13, weight: .medium))
                                .truncationMode(.middle)
                            Image(systemName: "chevron.down").font(.system(size: 9))
                        }
                        .padding(.horizontal, 9).frame(height: 26)
                        .background(Color.soft, in: RoundedRectangle(cornerRadius: 8))
                        .padding(.vertical, 4).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("projects").layoutPriority(1)
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch").font(.system(size: 11))
                        Text(store.thread?.branch ?? store.project?.branch ?? "")
                            .font(.system(size: 11, design: .monospaced))
                    }
                    .foregroundStyle(Color.muted)
                }.lineLimit(1)
            }
            Spacer(minLength: 0)
            IconButton(icon: "line.3.horizontal", label: "会话列表") {
                store.panel = .conversations
            }.accessibilityIdentifier("conversations")
            IconButton(icon: "square.and.pencil", label: "新建会话") {
                if let project = store.project {
                    store.open(project)
                    editor = .draft
                }
            }
            .accessibilityIdentifier("new")
            .disabled(store.snapshot?.readOnly == true || store.busy)
        }
        .padding(.leading, 19).padding(.trailing, 15).padding(.top, 6)
    }

    var tabs: some View {
        HStack(spacing: 24) {
            ForEach(Page.allCases, id: \.self) { page in
                let selected = store.page == page
                Button {
                    store.page = page
                } label: {
                    HStack(spacing: 6) {
                        Text(page.rawValue).font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(selected ? Color.ink : .muted)
                        if page == .questions, store.thread?.question != nil {
                            Tag(text: "1", dark: true)
                        }
                        if page == .changes, let turns = store.thread?.turns {
                            let count = Set(turns.flatMap { $0.files.map(\.id) }).count
                            if count > 0 {
                                Tag(text: String(count))
                            }
                        }
                    }
                    .padding(.horizontal, 2).frame(height: 42)
                    .overlay(alignment: .bottom) {
                        if selected {
                            Rectangle().fill(Color.ink).frame(height: 2)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("tab.\(page.rawValue)")
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
            Spacer(minLength: 0)
            if store.busy {
                ProgressView().controlSize(.small)
            } else if store.pending {
                Button("刷新") { Task { await store.refresh() } }.font(.caption)
            }
        }
        .padding(.horizontal, 19)
    }

    @ViewBuilder var content: some View {
        switch store.page {
        case .chat: TranscriptView(editor: $editor)
        case .questions: QuestionsView(editor: $editor)
        case .changes: ChangesView()
        }
    }
}

struct Composer: View {
    @Environment(SessionStore.self) private var store
    let editor: FocusState<Editor?>.Binding

    var body: some View {
        @Bindable var store = store
        VStack(spacing: 7) {
            HStack(alignment: .bottom, spacing: 4) {
                TextField(store.thread?.question != nil ? "可先写草稿，回答后再发送…" : "给自己的 Codex 发消息…",
                          text: $store.draft, axis: .vertical)
                    .accessibilityIdentifier("draft")
                    .lineLimit(1...4).font(.system(size: 15))
                    .focused(editor, equals: .draft)
                    .padding(.leading, 10).padding(.vertical, 8)
                    .disabled(store.busy)
                Button {
                    editor.wrappedValue = nil
                    Task { await store.send() }
                } label: {
                    Image(systemName: "arrow.up").font(.system(size: 17, weight: .medium))
                        .frame(width: 35, height: 35)
                        .foregroundStyle(.white)
                        .background(store.canSend ? Color.ink : Color(white: 0.72), in: Circle())
                }
                .accessibilityLabel("发送模拟消息")
                .accessibilityIdentifier("send").disabled(!store.canSend)
            }
            .padding(7)
            .background(.white, in: RoundedRectangle(cornerRadius: 25))
            .overlay(RoundedRectangle(cornerRadius: 25).strokeBorder(Color.stroke, lineWidth: 1))
            .shadow(color: .black.opacity(0.04), radius: 5, y: 1)
            if editor.wrappedValue == nil {
                HStack(spacing: 4) {
                    Image(systemName: "lock").font(.system(size: 10))
                    Text(store.hint).font(.system(size: 11))
                }.foregroundStyle(Color.muted)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 5)
    }
}

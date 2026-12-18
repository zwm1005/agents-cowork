import SwiftUI

struct TranscriptView: View {
    @Environment(SessionStore.self) private var store
    let editor: FocusState<Editor?>.Binding

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let thread = store.thread {
                        ForEach(Array(thread.turns.enumerated()), id: \.element.id) { index, turn in
                            TurnView(turn: turn, number: index + 1)
                        }
                        if let question = thread.question {
                            QuestionView(question: question, editor: editor)
                        }
                    } else {
                        BlankState(symbol: "text.bubble", title: "给自己的 Codex 发任务",
                                   detail: "在 \(store.project?.name ?? "") 中发送第一条消息后，将创建一个模拟会话。")
                    }
                    Color.clear.frame(height: 1).id("bottom").padding(.top, -15)
                }
                .padding(.horizontal, 19).padding(.top, 16).padding(.bottom, 6)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await store.refresh() }
            .onChange(of: store.thread?.turns.last?.id, initial: true) { _, _ in
                if (store.thread?.turns.count ?? 0) > 1 {
                    reader.scrollTo("bottom", anchor: .bottom)
                }
            }
            .onChange(of: editor.wrappedValue) { _, focus in
                if focus == .answer {
                    withAnimation { reader.scrollTo("bottom", anchor: .bottom) }
                }
            }
        }
    }
}

private struct TurnView: View {
    @Environment(SessionStore.self) private var store
    let turn: Turn
    let number: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(turn.input)
                .font(.system(size: 15)).lineSpacing(4)
                .padding(.horizontal, 15).padding(.vertical, 11)
                .background(Color.soft, in: UnevenRoundedRectangle(
                    topLeadingRadius: 18, bottomLeadingRadius: 18, bottomTrailingRadius: 5, topTrailingRadius: 18))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 44)
                .textSelection(.enabled)

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "terminal")
                        .font(.system(size: 12, weight: .medium)).foregroundStyle(.white)
                        .frame(width: 26, height: 26).background(Color.ink, in: RoundedRectangle(cornerRadius: 8))
                    Text("Codex").font(.system(size: 15, weight: .semibold))
                    Text("第 \(number) 轮").font(.system(size: 12)).foregroundStyle(Color.muted)
                }
                Text(turn.reply).font(.system(size: 15)).lineSpacing(5).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !turn.files.isEmpty {
                Button {
                    store.viewChanges(for: turn)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "doc.badge.plus").font(.system(size: 15))
                            .frame(width: 32, height: 32)
                            .background(Color.soft, in: RoundedRectangle(cornerRadius: 9))
                        Text("第 \(number) 轮 · 修改了 \(turn.files.count) 个文件")
                            .font(.system(size: 13, weight: .semibold))
                        Spacer(minLength: 2)
                        Counts(files: turn.files)
                        Image(systemName: "chevron.right").font(.caption.weight(.medium))
                    }
                    .padding(.horizontal, 12).frame(minHeight: 54)
                    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color.stroke, lineWidth: 0.9))
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("changes.\(number)")
            }
            if let count = turn.simulatedTestCount {
                Label("模拟测试通过 · \(count) 项", systemImage: "checkmark")
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(Color.positive)
            } else if !turn.files.isEmpty {
                Text("测试未验证").font(.caption).foregroundStyle(Color.muted)
            }
        }
    }
}

struct QuestionsView: View {
    @Environment(SessionStore.self) private var store
    let editor: FocusState<Editor?>.Binding

    var body: some View {
        ScrollView {
            if let thread = store.thread, let question = thread.question {
                VStack(alignment: .leading, spacing: 14) {
                    Text("\(thread.title) · 第 \(thread.turns.count) 轮")
                        .font(.subheadline).foregroundStyle(Color.muted)
                    QuestionView(question: question, editor: editor)
                }.padding(19)
            } else if store.thread?.state == .approval {
                BlankState(symbol: "lock", title: "等待电脑审批", detail: "请在发起任务的电脑上核对操作和权限。")
            } else {
                BlankState(symbol: "checkmark.bubble", title: "没有待回答的问题", detail: "可以回到对话继续查看任务。")
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.refresh() }
    }
}

struct QuestionView: View {
    @Environment(SessionStore.self) private var store
    let question: Question
    let editor: FocusState<Editor?>.Binding

    var body: some View {
        @Bindable var store = store
        VStack(alignment: .leading, spacing: 9) {
            Label("需要你回答", systemImage: "ellipsis.message")
                .font(.system(size: 12, weight: .semibold)).foregroundStyle(Color.muted)
            Text(question.prompt).font(.system(size: 16, weight: .semibold))
            VStack(spacing: 0) {
                ForEach(question.options.indices, id: \.self) { index in
                    option(index, text: question.options[index])
                    Divider()
                }
                option(nil, text: "补充其他要求")
            }
            if store.answer.option == nil {
                TextField("输入补充说明…", text: $store.answer.custom, axis: .vertical)
                    .accessibilityIdentifier("custom")
                    .focused(editor, equals: .answer)
                    .font(.system(size: 14)).lineLimit(2...4).padding(10)
                    .background(Color.soft, in: RoundedRectangle(cornerRadius: 10))
                if store.answer.custom.trimmed.count > 2000 {
                    Text("补充说明不能超过 2,000 字").font(.caption).foregroundStyle(Color.negative)
                }
            }
            Button {
                store.reviewAnswer()
            } label: {
                HStack {
                    Text("回答并继续")
                    Image(systemName: "arrow.right").font(.footnote)
                }
            }
            .buttonStyle(PrimaryAction())
            .disabled(!store.canAnswer)
            .accessibilityIdentifier("reviewAnswer")
        }
        .padding(16)
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Color.stroke, lineWidth: 1))
        .task(id: question.id) {
            let delay = max(0, question.expires.timeIntervalSinceNow)
            try? await Task.sleep(for: .seconds(delay))
            if !Task.isCancelled {
                await store.refresh()
            }
        }
    }

    private func option(_ index: Int?, text: String) -> some View {
        let active = store.answer.option == index
        return Button {
            store.answer.option = index
            editor.wrappedValue = index == nil ? .answer : nil
        } label: {
            HStack(spacing: 10) {
                Circle().strokeBorder(active ? Color.ink : Color.gray.opacity(0.55), lineWidth: active ? 5.5 : 1)
                    .frame(width: 17, height: 17)
                Text(text).font(.system(size: 14))
                if index == 0 {
                    Tag(text: "推荐")
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 40).contentShape(Rectangle())
        }
        .accessibilityIdentifier("option.\(index ?? -1)")
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

struct AnswerReview: View {
    @Environment(SessionStore.self) private var store
    let operation: SessionOperation
    let question: Question
    let answer: String

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SheetHeader(title: "确认回答")
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Label("\(store.device?.name ?? "") · \(store.project?.name ?? "")", systemImage: "folder")
                        .font(.subheadline).foregroundStyle(Color.muted)
                    Text(question.prompt).font(.headline)
                    Text(answer).font(.body)
                        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.soft, in: RoundedRectangle(cornerRadius: 12))
                    Text("仅提交给当前模拟会话，不会执行审批。")
                        .font(.caption).foregroundStyle(Color.muted)
                }
            }
            Button("确认提交") {
                Task { await store.submit(operation) }
            }
            .buttonStyle(PrimaryAction())
            .accessibilityIdentifier("confirmAnswer")
            .disabled(!store.canAnswer || store.thread?.question?.id != question.id)
        }.padding(20)
    }
}

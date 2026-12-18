import SwiftUI

struct Counts: View {
    let files: [Change]
    var body: some View {
        HStack(spacing: 8) {
            Text("+\(files.reduce(0) { $0 + $1.additions })").foregroundStyle(Color.positive)
            Text("−\(files.reduce(0) { $0 + $1.deletions })").foregroundStyle(Color.negative)
        }.font(.system(size: 12, weight: .semibold, design: .monospaced))
    }
}

struct ChangesView: View {
    @Environment(SessionStore.self) private var store

    var body: some View {
        let turns = store.thread?.turns ?? []
        let index = turns.firstIndex { $0.id == store.selectedTurn } ?? max(0, turns.count - 1)
        ScrollView {
            if turns.isEmpty {
                BlankState(symbol: "doc.text", title: "暂无代码变更", detail: "发送任务后可按轮次查看差异。")
            } else {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 12) {
                        roundPicker(turns, index: index)
                        if store.thread?.question != nil {
                            Button {
                                store.page = .questions
                            } label: {
                                HStack {
                                    Text("处理待回答问题")
                                    Image(systemName: "arrow.right")
                                }
                                .font(.system(size: 13, weight: .medium))
                                .frame(height: 34)
                                .contentShape(Rectangle())
                            }
                            .fixedSize()
                            .accessibilityIdentifier("handleQuestion")
                        }
                    }
                    let turn = turns[index]
                    if turn.files.isEmpty {
                        BlankState(symbol: "doc.text", title: "该轮未记录", detail: "没有可展示的文件差异。")
                    } else {
                        HStack {
                            Text("\(turn.files.count) 个文件").font(.system(size: 14, weight: .semibold))
                            if let count = turn.simulatedTestCount {
                                Text("模拟测试通过 · \(count) 项").foregroundStyle(Color.positive).font(.caption)
                            } else {
                                Text("测试未验证").foregroundStyle(Color.muted).font(.caption)
                            }
                            Spacer()
                            Counts(files: turn.files)
                        }
                        ForEach(turn.files) { file in
                            FileDiff(file: file)
                        }.id(turn.id)
                    }
                }.padding(19)
            }
        }.refreshable { await store.refresh() }
    }

    private func roundPicker(_ turns: [Turn], index: Int) -> some View {
        ScrollViewReader { reader in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach(turns.indices, id: \.self) { i in
                        Button {
                            store.selectedTurn = turns[i].id
                        } label: {
                            Text("第 \(i + 1) 轮")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(index == i ? .white : Color.ink)
                                .padding(.horizontal, 13).frame(height: 34)
                                .background(index == i ? Color.ink : .soft, in: Capsule())
                        }
                        .id(i)
                        .accessibilityIdentifier("turn.\(i + 1)")
                        .accessibilityAddTraits(index == i ? .isSelected : [])
                    }
                }
            }
            .onChange(of: index, initial: true) { _, i in reader.scrollTo(i) }
        }
    }
}

private struct FileDiff: View {
    let file: Change
    @State private var expanded = true

    var body: some View {
        VStack(spacing: 0) {
            Button {
                expanded.toggle()
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 11, weight: .medium))
                    Text(file.id).font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .lineLimit(2).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Counts(files: [file])
                }
                .padding(.horizontal, 13).frame(minHeight: 44)
                .background(Color(white: 0.978))
            }
            .accessibilityIdentifier("file.\(file.id)")
            .accessibilityValue(expanded ? "已展开" : "已折叠")
            if expanded {
                Divider()
                Text(file.hunk).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color.muted)
                    .padding(.horizontal, 13).frame(maxWidth: .infinity, minHeight: 27, alignment: .leading)
                    .background(Color.soft)
                ForEach(file.lines) { line in
                    DiffLine(line: line)
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Color.stroke, lineWidth: 1))
    }
}

private struct DiffLine: View {
    let line: Change.Line

    var body: some View {
        let color: Color = line.sign == "+" ? .positive : (line.sign == "-" ? .negative : .ink)
        let background: Color = line.sign == "+" ? Color(red: 0.89, green: 0.97, blue: 0.92)
            : (line.sign == "-" ? Color(red: 1, green: 0.92, blue: 0.92) : .white)
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            number(line.old)
            number(line.new)
            Text(String(line.sign)).frame(width: 12)
            Text(verbatim: line.text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.system(size: 12, design: .monospaced))
        .foregroundStyle(color)
        .padding(.horizontal, 9).padding(.vertical, 5)
        .frame(minHeight: 26)
        .background(background)
    }

    private func number(_ value: Int?) -> some View {
        Text(value.map(String.init) ?? "")
            .foregroundStyle(Color.muted)
            .font(.system(size: 10, design: .monospaced))
            .frame(width: 26, alignment: .trailing)
    }
}

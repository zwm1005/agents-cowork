import SwiftUI
import VisionKit
import AVFoundation

struct PersonalHome: View {
    @Environment(SessionStore.self) private var store
    @Environment(\.scenePhase) private var phase
    @State private var showDevice = false
    @State private var showDemo = false
    @State private var confirmRemoval = false
    @State private var demo = SessionStore()

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                Image("Brand").resizable().frame(width: 27, height: 27)
                Text("Agents CoWork").font(.system(size: 17, weight: .bold)).tracking(-0.45)
                Spacer()
                if !store.devices.isEmpty {
                    Button {
                        showDevice = true
                    } label: {
                        HStack(spacing: 7) {
                            Circle().fill(store.snapshot == nil ? Color.muted : .positive).frame(width: 7, height: 7)
                            Text("我的 Mac")
                            Image(systemName: "chevron.down").font(.caption2)
                        }
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 13).frame(height: 34)
                        .background(Color.soft, in: Capsule())
                    }.accessibilityIdentifier("myMac")
                } else {
                    Tag(text: "个人设备")
                }
            }
            .padding(.horizontal, 20).frame(height: 50)

            if store.snapshot != nil {
                if let destination = store.target, let thread = store.thread {
                    HistoryReader(target: destination, thread: thread)
                        .id(destination)
                } else {
                    Browser(start: store.lastWorkspace)
                }
                Divider()
                HStack(spacing: 6) {
                    Image(systemName: "lock")
                    if store.snapshot?.partial == true {
                        Text("旧归属不可用，列表可能不完整")
                    } else if let last = store.lastSync {
                        Text("只读 · \(last.formatted(date: .omitted, time: .standard)) 同步")
                    }
                    Spacer()
                    if store.busy {
                        ProgressView().controlSize(.small)
                    } else {
                        Button("刷新") { Task { await store.refresh() } }
                            .accessibilityIdentifier("sync")
                    }
                }
                .font(.footnote).foregroundStyle(Color.muted)
                .padding(.horizontal, 20).frame(height: 40)
            } else if !store.devices.isEmpty {
                Spacer()
                if store.busy {
                    ProgressView("正在同步工作区…")
                } else {
                    BlankState(symbol: "wifi.slash", title: "Mac 暂时离线",
                               detail: "请确认两端网络互通，并在 Mac 的「我的 iPhone」中恢复只读连接。")
                    Button("重新连接") { Task { await store.refresh() } }
                        .buttonStyle(PrimaryAction()).padding(.horizontal, 30)
                }
                Spacer()
            } else {
                PairMacView(showDemo: $showDemo)
            }
        }
        .foregroundStyle(Color.ink)
        .buttonStyle(.plain)
        .background(.white)
        .modifier(PrivacyCover())
        .modifier(ServiceAlert())
        .sheet(isPresented: $showDevice) {
            VStack(alignment: .leading, spacing: 18) {
                SheetHeader(title: "我的 Mac")
                Label(store.snapshot == nil ? "离线" : "已连接 · 仅限读取", systemImage: "laptopcomputer")
                if let data = store.snapshot {
                    Text("已授权 \(data.projects.count) 个工作区，共 \(data.threads.count) 条会话。")
                        .font(.subheadline).foregroundStyle(Color.muted)
                }
                Text("更改授权范围请在 Mac 端解除配对后重新勾选工作区。")
                    .font(.subheadline).foregroundStyle(Color.muted)
                Spacer()
                Button("解除配对", role: .destructive) {
                    confirmRemoval = true
                }.disabled(store.busy).accessibilityIdentifier("unpairMac")
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .confirmationDialog("解除这台 Mac 的配对？", isPresented: $confirmRemoval, titleVisibility: .visible) {
                        Button("删除设备密钥和本机会话缓存", role: .destructive) {
                            showDevice = false
                            Task { await store.revoke() }
                        }
                    } message: {
                        Text("如电脑已离线，请同时在 Mac 端解除配对。")
                    }
            }
            .padding(22).presentationDetents([.height(340)]).modifier(PrivacyCover())
        }
        .fullScreenCover(isPresented: $showDemo) {
            VStack(spacing: 0) {
                Button("退出演示，连接我的 Mac") { showDemo = false }.font(.footnote).padding(8)
                HomeView().environment(demo).task { await demo.start() }
            }
        }
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(30))
                } catch {
                    return
                }
                if store.snapshot != nil {
                    await store.refresh()
                }
            }
        }
    }
}

private struct PairMacView: View {
    @Environment(SessionStore.self) private var store
    @Binding var showDemo: Bool
    @State private var scanning = false
    @State private var manual = false
    @State private var link = ""
    @FocusState private var editing: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 22) {
                    Image(systemName: "laptopcomputer").font(.system(size: 50, weight: .light))
                    Image(systemName: "link").foregroundStyle(Color.muted)
                    Image(systemName: "iphone").font(.system(size: 46, weight: .light))
                }
                .frame(maxWidth: .infinity).padding(.top, 48).padding(.bottom, 22)

                if let pairing = store.pairing {
                    Text("核对配对短码").font(.title.bold())
                    Text("发送配对请求后，请核对 Mac 弹窗中的短码。两端一致时，在 Mac 上允许只读访问。")
                        .foregroundStyle(Color.muted).lineSpacing(5)
                    Text(pairing.code).font(.system(size: 38, weight: .semibold, design: .monospaced))
                        .tracking(6).frame(maxWidth: .infinity, minHeight: 98)
                        .background(Color.soft, in: RoundedRectangle(cornerRadius: 18))
                        .accessibilityIdentifier("pairCode")
                    if store.busy {
                        ProgressView("等待 Mac 确认…").frame(maxWidth: .infinity)
                    } else {
                        Button("发送配对请求") { Task { await store.acceptPairing() } }
                            .buttonStyle(PrimaryAction()).accessibilityIdentifier("pairRequest")
                        Button("取消") { store.cancelPairing() }.frame(maxWidth: .infinity)
                    }
                } else {
                    Text("连接我的 Mac").font(.system(size: 29, weight: .bold))
                    Text("在 iPhone 上查看电脑里的工作区和 Codex 会话。配对后，手机只可阅读选定项目的对话。")
                        .lineSpacing(5).foregroundStyle(Color.muted)
                    VStack(alignment: .leading, spacing: 17) {
                        step("1", "让 iPhone 和 Mac 连接同一局域网。")
                        step("2", "在 Mac 上打开「我的 iPhone」，选择工作区并生成二维码。")
                        step("3", "扫码并核对短码，在电脑上确认授权。")
                    }.padding(.vertical, 12)
                    if manual {
                        SecureField("粘贴完整配对链接", text: $link)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .padding(13).background(Color.soft, in: RoundedRectangle(cornerRadius: 12))
                            .focused($editing).accessibilityIdentifier("pairLink")
                            .onSubmit { prepare(link) }
                        Button("核对短码") { prepare(link) }
                            .buttonStyle(PrimaryAction()).disabled(link.trimmed.isEmpty)
                            .accessibilityIdentifier("prepare")
                        Button("返回扫码") {
                            link = ""
                            manual = false
                        }.frame(maxWidth: .infinity)
                    } else {
                        Button {
                            Task {
                                if DataScannerViewController.isSupported,
                                   await AVCaptureDevice.requestAccess(for: .video),
                                   DataScannerViewController.isAvailable {
                                    scanning = true
                                } else {
                                    manual = true
                                }
                            }
                        } label: {
                            Label("扫描配对二维码", systemImage: "qrcode.viewfinder")
                        }.buttonStyle(PrimaryAction())
                        Button("使用配对链接") {
                            manual = true
                        }.frame(maxWidth: .infinity, minHeight: 36)
                            .accessibilityIdentifier("manualPair")
                        Divider()
                        Button("先体验演示数据") { showDemo = true }
                            .font(.subheadline).foregroundStyle(Color.muted)
                            .frame(maxWidth: .infinity, minHeight: 36)
                    }
                }
            }
            .padding(.horizontal, 26).padding(.bottom, 20)
        }
        .scrollDismissesKeyboard(.interactively)
        .sheet(isPresented: $scanning) {
            VStack {
                SheetHeader(title: "扫描 Mac 上的配对码").padding()
                Scanner(unavailable: {
                    scanning = false
                    manual = true
                }) { scanned in
                    guard scanning else { return }
                    scanning = false
                    prepare(scanned)
                }
            }.modifier(PrivacyCover())
        }
    }

    private func step(_ number: String, _ label: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(number).font(.system(size: 13, weight: .semibold))
                .frame(width: 23, height: 23).background(Color.soft, in: Circle())
            Text(label).font(.system(size: 15)).lineSpacing(4)
        }
    }

    private func prepare(_ value: String) {
        editing = false
        link = ""
        Task { await store.prepareLink(value) }
    }
}

private struct Scanner: UIViewControllerRepresentable {
    let unavailable: () -> Void
    let accept: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(accept, unavailable) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                recognizesMultipleItems: false, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        if !scanner.isScanning {
            do {
                try scanner.startScanning()
            } catch {
                Task { @MainActor in
                    unavailable()
                }
            }
        }
    }

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let accept: (String) -> Void
        let unavailable: () -> Void
        init(_ accept: @escaping (String) -> Void, _ unavailable: @escaping () -> Void) {
            self.accept = accept
            self.unavailable = unavailable
        }

        func dataScanner(_ dataScanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            unavailable()
        }

        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for item in addedItems {
                if case .barcode(let barcode) = item, let value = barcode.payloadStringValue,
                   value.hasPrefix("cowork://pair/") {
                    scanner.stopScanning()
                    accept(value)
                    return
                }
            }
        }
    }
}

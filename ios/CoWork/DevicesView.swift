import SwiftUI

struct DevicesView: View {
    @Environment(SessionStore.self) private var store
    @State private var confirmRevoke = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SheetHeader(title: store.pairing == nil ? "我的设备" : "模拟配对")
            if let pairing = store.pairing {
                pairingView(pairing)
            } else {
                deviceList
            }
        }
        .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 12)
        .disabled(store.busy)
        .confirmationDialog("解除与\(store.device?.name ?? "")的模拟配对？",
                            isPresented: $confirmRevoke, titleVisibility: .visible) {
            Button("解除配对并清空", role: .destructive) { Task { await store.revoke() } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("清除这台模拟电脑的会话记录和本次演示草稿。")
        }
    }

    private var deviceList: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("本次演示使用示例数据，退出进程后重置。")
                .font(.footnote).foregroundStyle(Color.muted)
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(store.devices) { device in
                        let selected = device == store.device
                        Button {
                            if selected {
                                store.panel = nil
                            } else {
                                Task { await store.select(device) }
                            }
                        } label: {
                            BrowserRow(icon: "laptopcomputer", title: device.name,
                                       subtitle: subtitle(device), selected: selected, check: selected) {
                                if selected {
                                    Tag(text: store.offline ? "离线" : "在线")
                                }
                            }
                        }
                        .accessibilityIdentifier("device.\(device.id)")
                    }
                    if store.device != nil {
                        HStack {
                            Button {
                                Task { await store.toggleOffline() }
                            } label: {
                                Label(store.offline ? "恢复连接" : "模拟离线",
                                      systemImage: store.offline ? "wifi" : "wifi.slash")
                            }
                            .accessibilityIdentifier("offline")
                            Spacer()
                            Button {
                                Task { await store.refresh() }
                            } label: {
                                Label("刷新会话", systemImage: "arrow.clockwise")
                            }.disabled(store.offline)
                        }
                        .font(.subheadline.weight(.medium)).padding(.vertical, 14)
                        Divider()
                        Button {
                            confirmRevoke = true
                        } label: {
                            Label("解除当前配对", systemImage: "trash").font(.subheadline)
                                .foregroundStyle(Color.negative).padding(.vertical, 12)
                        }
                        .accessibilityIdentifier("revoke")
                    }
                }
            }
            if store.devices.count < 2 {
                Button {
                    Task { await store.beginPairing() }
                } label: {
                    Label("配对模拟 Mac", systemImage: "plus")
                }
                .buttonStyle(PrimaryAction())
                .accessibilityIdentifier("pair")
            }
        }
    }

    private func subtitle(_ mac: Mac) -> String {
        guard mac == store.device, let last = store.lastSync else { return "点击切换电脑" }
        let grant = store.snapshot?.readOnly == true ? "只读" : "可发送、回答"
        return grant + " · " + last.formatted(date: .omitted, time: .standard) + " 同步"
    }

    private func pairingView(_ pairing: Pairing) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "laptopcomputer").font(.system(size: 42)).padding(.top, 10)
            Text(pairing.device.name).font(.headline)
            Text(pairing.code).font(.system(size: 36, weight: .bold, design: .monospaced)).tracking(5)
            Text("核对码 2 分钟内有效，仅演示确认流程。\n不会连接附近的真实电脑。")
                .font(.subheadline).foregroundStyle(Color.muted)
                .multilineTextAlignment(.center).lineSpacing(4)
            Spacer()
            Button("确认模拟配对") { Task { await store.acceptPairing() } }
                .buttonStyle(PrimaryAction()).accessibilityIdentifier("acceptPair")
            Button("取消") { store.cancelPairing() }.font(.subheadline).frame(height: 34)
        }
    }
}

#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"

# 复用已启动的 iPhone，否则选择一台可用的 iPhone。
device="$(xcrun simctl list devices available | awk '
  /iPhone/ && match($0, /[0-9A-Fa-f-]{36}/) {
    id = substr($0, RSTART, RLENGTH)
    if (!first) {
      first = id
    }
    if (/Booted/) {
      running = id
    }
  }
  END {print running ? running : first}
')"
[[ -n "$device" ]] || {
  echo "没有找到可用的 iPhone 模拟器，请先在 Xcode 中安装 iOS 模拟器。"
  exit 1
}

output="$PWD/../.build/ios/DerivedData"
echo "正在编译 Agents CoWork iOS…"
xcodebuild -quiet -project CoWork.xcodeproj -scheme CoWork -configuration Debug \
  -derivedDataPath "$output" -destination "platform=iOS Simulator,id=$device" build
xcrun simctl bootstatus "$device" -b
open "$(xcode-select -p)/Applications/Simulator.app" --args -CurrentDeviceUDID "$device"
xcrun simctl install "$device" "$output/Build/Products/Debug-iphonesimulator/CoWork.app"
xcrun simctl launch --terminate-running-process "$device" io.github.zwm1005.agentscowork.ios \
  -AppleLanguages '(zh-Hans)' -AppleLocale zh_CN
echo "已启动。在 Mac 打开「我的 iPhone」，模拟器请选 127.0.0.1 并使用配对链接。"

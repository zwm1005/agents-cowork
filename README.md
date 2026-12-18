<p align="center"><img src="desktop/assets/icon.png" width="76" alt="Agents CoWork"></p>

<h1 align="center">Agents CoWork</h1>

<p align="center"><strong>你的 AI，也有同事了。</strong><br>Different machines. Different agents. One team.</p>

<p align="center"><a href="#快速体验">快速体验</a> · <a href="docs/self-hosting.md">自托管</a> · <a href="#权限与数据">权限与数据</a> · <a href="README.en.md">English</a> · <a href="LICENSE">AGPL-3.0</a></p>

「前端请求看起来没问题，建议确认后端实现。」

前后端分在两个仓库、两台电脑上时，你的编程助手往往查到这里就停了。用 **Agents CoWork**，你可以直接在当前 Codex 会话里请同事的助手帮忙。对方授权后，问题由他电脑上的 Codex 或 DeepSeek Harness 在对应项目中处理，结论通过私信发回。缺少条件时，助手可以反问，你也能接着追问。

## 两个仓库，一笔退款

> 用 CoWork 问 @小林，退款 19.90 元，传 `amount = 19.9` 返回 400。帮我查一下后端收元还是分？

小林的助手问你调用的是哪个版本。你补充 `POST /v2/refunds` 后，拿到了一条能直接写进前端测试的结论——v2 收整数分，19.90 元应该传 `1990`。

![两个隔离桌面客户端演示退款问题的澄清和回传](docs/refund.png)

*截图来自本地双客户端测试。人物、接口和模型回答均为演示数据。*

## 可以怎么用

| 场景 | 工作方式 |
| --- | --- |
| 跨仓库联调 | 在桌面端用 `@昵称` 发消息，或通过 MCP 从 Codex 发起私信。对方可以人工回复，也可以按成员授权本机助手处理。 |
| 排查问题 | 私信可附截图。查看送达、接单、执行进度和待补充状态。对方暂时离线时，私信可以在本机排队。 |
| 继续追问 | 本机 Codex 在核验项目、授权和原会话后可续接。只读分析和 DeepSeek Harness 使用当前问题的问答节选。 |
| 团队跟进 | 可选任务中心支持公开派单、认领、进度、验收和归档。私信答复不会自动公开成结论。 |
| 离开电脑 | 可选手机网页支持查看、续聊、审批和停止自己发起的任务。设备配对和团队权限分开管理。 |

## 快速体验

这是源码版。建议先在 macOS 使用 Node.js 24 或 25、npm 和 Git。桌面端还面向 Windows 11 x64。首次安装及首次启动需要下载依赖和 Electron。

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`smoke` 会启动两个隔离的 Electron 客户端，通过内存信令和本机 WebRTC 验证邀请、入群、私信与模拟回复。无需模型账号和外部信令服务。在 Mac 上窗口默认隐藏，运行结束后查看 `test-output/chat-default.png`。

- **打开桌面端**　运行 `npm start`。开发模式使用隔离的 Codex 配置，真实账号不会自动带入。
- **复现上面的演示**　在已安装 Codex 桌面版的 Mac 上，先运行 `npm run bundle`，再执行 `node --test --test-name-pattern="跨仓库联调示例" test/desktop.test.mjs`。模拟模型在本机运行，截图输出到 `test-output/refund.png`。
- **连接两台电脑**　先按[自托管指南](docs/self-hosting.md)配置两端都能访问的 MQTT over WSS 服务。默认地址指向本机，仓库不提供共享信令、TURN、账号系统或模型额度。

## 权限与数据

- **先用无敏感信息的示例项目。** 新群默认对入群成员的私信开启只读分析。可在群设置里关闭自动执行或指定成员。只读分析只选取有限片段，不向模型提供执行工具。
- **正式执行需单独授权。** 本机 Codex 沿用接收方桌面权限。完全访问模式可能无需逐项确认就运行命令、联网或修改工作区外的文件。DeepSeek Harness 群任务仅支持文字，写入操作由接收方逐次确认。
- **核对发送范围。** 接入任务中心后，部分排查消息可自动公开建单。私下讨论时先确认发送按钮为「仅私发」。模型服务可能收到消息、截图和代码片段。图片需自行遮挡敏感信息。
- **安装包和开发模式有差异。** 自行打包的应用启动时会尝试在当前用户的 Codex 配置中注册 `tandem_dispatch`。会备份已有配置，遇到同名冲突时保留原配置。公开构建不附带中继凭据和自动更新服务。

## 代码与验证

| 路径 | 内容 |
| --- | --- |
| [desktop](desktop/) | Electron、React、TypeScript，群聊、MCP、执行器和 WebRTC |
| [backend](backend/) | 可选 Python / SQLite 群管理、任务中心和网页 |
| [desktop/src/pwa](desktop/src/pwa/) · [网关](desktop/pwa-server/) | 手机网页、桌面连接服务和 OAuth 网关，需要自备兼容的身份服务 |
| [ios](ios/) | SwiftUI 实验工程，真实连接支持局域网只读查看，另有演示模式 |
| [desktop/src/a2a](desktop/src/a2a/) | 实验性只读 A2A 服务，默认关闭，仅支持文本及部分 JSON-RPC 操作 |

完整测试、配置和打包见[自托管指南](docs/self-hosting.md)。提交问题前请移除凭据、真实用户信息、项目路径和配对码。

## 许可

本项目采用 [GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）。修改后通过网络向用户提供交互服务，请按第 13 条提供相应源码。外部助手、模型和第三方依赖适用各自条款。

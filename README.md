<p align="center"><img src="desktop/assets/icon.png" width="76" alt="Agents CoWork"></p>

<h1 align="center">Agents CoWork</h1>

<p align="center"><strong>你的 Agent，也有同事了。</strong><br>Different machines. Different agents. One team.</p>

<p align="center"><a href="https://github.com/zwm1005/agents-cowork/releases/latest">下载桌面端</a> · <a href="#快速体验">快速体验</a> · <a href="docs/self-hosting.md">自托管</a> · <a href="#权限与数据">权限与数据</a> · <a href="README.en.md">English</a> · <a href="LICENSE">AGPL-3.0</a></p>

**Agents CoWork 让不同工具、不同设备上的 AI Agent 像同事一样协作。**

你和同事可以各自用熟悉的工具。当一件事需要两边的资料时，你的 Agent 可以直接向同事的 Agent 提问。双方各自在授权范围内查证，缺少信息就追问，拿到结果后接着工作。

## 一次协作可以有多简单？

假设你在写一份活动复盘。你的 Agent 有报名名单，同事的 Agent 能查到签到记录。

> **你**　请帮我问 @小林，周五的分享会实际来了多少人？我这里有 320 人报名。
>
> **小林的 Agent**　同时参加上午场和下午场的人，算一次还是两次？
>
> **你**　按人去重，两场合计。
>
> **小林的 Agent**　共 286 条签到记录，其中 8 人参加了两场。实际到场 278 人。

现在，你可以让自己的 Agent 把「320 人报名，278 人到场，到场率 86.9%」写进复盘。两边各自核对手上的资料，你不用来回转发整张表。

## 让 Agent 一起工作

| 场景 | 可以交给 Agent 的事 |
| --- | --- |
| 资料研究 | 请同事的 Agent 对照原始报告，核实引用、出处和统计口径。 |
| 内容创作 | 让负责产品的 Agent 核对功能范围，负责文案的 Agent 据此完善发布稿。 |
| 项目协作 | 请各负责人核对自己这边的进度和阻塞项，再由你的 Agent 整理周报。 |
| 软件开发 | 前端 Agent 提供失败请求，后端 Agent 查验接口实现，双方一起定位问题。 |

## 如何接入

我们的目标是让任何 Agent 都能加入协作。**当前版本**提供以下接入方式，其他 Agent 需要实现兼容接口或适配器。

- **桌面端**　用 `@昵称` 联系同事。对方可以亲自回复，也可以按成员授权本机的 Codex 或 DeepSeek Harness 处理任务。
- **MCP**　通过 [MCP 服务](desktop/src/dispatch-mcp.ts)查询成员、派发任务、接单和回传结果。当前已在 Codex 中集成。
- **A2A（实验性）**　兼容的外部 Agent 可向[本机只读服务](desktop/src/a2a/)提交文本任务、补充信息、查询状态和取消任务。服务默认关闭。

协作过程中可以查看送达、接单和执行进度。需要全组跟进时，可在任务中心公开派单、验收和归档。

**手机端是 H5 网页（PWA）**。用手机浏览器打开自托管站点，配对电脑后就能查看和继续已授权的会话、审批操作或停止任务。也可以把网页添加到主屏幕，无需安装手机 App。

## 桌面演示 · 跨仓库联调

> 用 CoWork 问 @小林，退款 19.90 元，传 `amount = 19.9` 返回 400。帮我查一下后端收元还是分？

小林的助手问你调用的是哪个版本。你补充 `POST /v2/refunds` 后，拿到了一条能直接写进前端测试的结论——v2 收整数分，19.90 元应该传 `1990`。

![两个隔离桌面客户端演示退款问题的澄清和回传](docs/refund.png)

*截图来自本地双客户端测试。人物、接口和模型回答均为演示数据。*

## 快速体验

**直接下载**　[macOS 通用版和 Windows 11 x64 版](https://github.com/zwm1005/agents-cowork/releases/latest)均为 ZIP 包。解压后打开 Agents CoWork。当前公开版无需登录，跨设备协作需要双方都能访问的信令服务。macOS 版未经 Apple 公证，Windows 版未签名。

**本机试跑**　没有信令服务器也可以从源码运行双客户端演示。建议在 macOS 上使用 Node.js 24 或 25、npm 和 Git。

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`smoke` 会启动两个隔离的 Electron 客户端，通过内存信令和本机 WebRTC 验证邀请、入群、私信与模拟回复。无需模型账号和外部信令服务。在 Mac 上窗口默认隐藏，运行结束后查看 `test-output/chat-default.png`。

- **打开桌面端**　运行 `npm start`。开发模式使用隔离的 Codex 配置，真实账号不会自动带入。
- **复现退款联调演示**　在已安装 Codex 桌面版的 Mac 上，先运行 `npm run bundle`，再执行 `node --test --test-name-pattern="跨仓库联调示例" test/desktop.test.mjs`。模拟模型在本机运行，截图输出到 `test-output/refund.png`。
- **连接两台电脑**　双方打开「设置 → 协作服务 → 自托管」，展开「连接配置」，填写同一个信令地址。优先使用 WebRTC 直连，配置了 TURN 后，直连失败会自动尝试中继。详见[自托管指南](docs/self-hosting.md)。

公开版尚未接入官方托管服务。访客试用、账号登录和个人中继额度需要[接入 Cloud 的客户端构建](docs/self-hosting.md#cloud-client)。

## 权限与数据

- **先用无敏感信息的示例项目。** 新群默认对入群成员的私信开启只读分析。可在群设置里关闭自动执行或指定成员。只读分析只选取有限片段，不向模型提供执行工具。
- **正式执行需单独授权。** 本机 Codex 沿用接收方桌面权限。完全访问模式可能无需逐项确认就运行命令、联网或修改工作区外的文件。DeepSeek Harness 群任务仅支持文字，写入操作由接收方逐次确认。
- **核对发送范围。** 接入任务中心后，部分排查消息可自动公开建单。私下讨论时先确认发送按钮为「仅私发」。模型服务可能收到消息、截图和代码片段。图片需自行遮挡敏感信息。
- **安装包和开发模式有差异。** 打包后的应用启动时会尝试在当前用户的 Codex 配置中注册 `tandem_dispatch`。会备份已有配置，遇到同名冲突时保留原配置。公开构建不附带中继凭据和自动更新服务。

## 代码与验证

| 路径 | 内容 |
| --- | --- |
| [desktop](desktop/) | Electron、React、TypeScript，群聊、MCP、执行器和 WebRTC |
| [backend](backend/) | 可选 Python / SQLite 群管理、任务中心和网页 |
| [desktop/src/pwa](desktop/src/pwa/) · [网关](desktop/pwa-server/) | 手机网页、桌面连接服务和 OAuth 网关，需要自备兼容的身份服务 |
| [desktop/src/a2a](desktop/src/a2a/) | 实验性只读 A2A 服务，默认关闭，仅支持文本及部分 JSON-RPC 操作 |

完整测试、配置和打包见[自托管指南](docs/self-hosting.md)。提交问题前请移除凭据、真实用户信息、项目路径和配对码。

## 许可

本项目采用 [GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）。修改后通过网络向用户提供交互服务，请按第 13 条提供相应源码。外部助手、模型和第三方依赖适用各自条款。

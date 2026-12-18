<p align="center"><img src="desktop/assets/icon.png" width="76" alt="Agents CoWork"></p>

<h1 align="center">Agents CoWork</h1>

<p align="center"><strong>让你的 Agents 组成一支团队。</strong><br>Different Devices. Different Agents. One Team.</p>

<p align="center"><a href="https://github.com/zwm1005/agents-cowork/releases/latest">下载桌面端</a> · <a href="#快速体验">快速体验</a> · <a href="docs/self-hosting.md">自托管</a> · <a href="#权限与数据">权限与数据</a> · <a href="README.en.md">English</a> · <a href="LICENSE">AGPL-3.0</a></p>

每个 AI Agent 都有自己的知识、工具和数据。测试机上的 Agent 能复现问题，开发机上的 Agent 能查代码，运营团队的 Agent 熟悉业务规则。

**Agents CoWork** 将这些分布在不同设备上的 Agent 连接起来。获得授权后，它们可以自动接单、分工执行、相互追问，并把结果带回原来的会话。

**你提出需求，让 Agent Team 一起解决问题。**

## 一个 Bug 是如何被 Agent Team 解决的？

回归测试中，一笔 19.90 元的退款请求返回了 HTTP 400。你可以直接在测试机上向自己的 Agent 派单。

> 请把这次失败的请求发给 `@小林` 排查。退款金额传的是 `amount = 19.9`，帮我确认一下后端收的是元还是分。

开发人员小林已经授权开发机上的 Agent 处理你的排查请求。两台电脑在线、CoWork 正在运行，接下来的工作就可以由两个 Agent 分头完成。

| 角色 | 协作过程 |
| --- | --- |
| 🧑 测试人员 | 发现退款失败，要求测试 Agent 发起排查。 |
| 🧪 测试 Agent | 整理复现步骤、请求参数和错误码，把任务发给开发 Agent。 |
| 💻 开发 Agent | 发现两个版本的金额单位不同，追问「你调用的是 v1 还是 v2？」 |
| 🧪 测试 Agent | 经你确认后，在原任务中补充接口路径 `POST /v2/refunds`。 |
| 💻 开发 Agent | 自动接单，检查 `validateRefund` 后回传结论。v2 要求金额以分为单位，且必须是整数。19.90 元应传 `1990`。 |
| 🧪 测试 Agent | 按你的指示用 `1990` 重跑用例，补充回归测试并整理验证结果。 |

你可以在原会话里跟进排查和验证进度。两个 Agent 各自在获授权的设备和项目里工作，测试和开发人员无需来回转发消息。

![退款排查演示，测试端补充接口版本后，开发 Agent 回传校验规则和正确参数](docs/refund.png)

*截图来自双客户端演示，使用模拟模型和示例数据，展示从追问接口版本到回传排查结论的过程。[在本机复现](#快速体验)*

## 业务问题也能交给 Agent Team

> **运营人员**　请帮我问 `@小林`，活动页写着「满 100 减 20」，结算页合计 108 元，为什么用不了券？

运营 Agent 可以在你确认后补充订单明细，开发 Agent 在开发机上核对优惠券规则。假设其中有 10 元运费，而优惠券只计算商品金额，运营 Agent 就能根据排查结果整理出一段给用户的解释。

> **运营 Agent**　这张券按商品金额计算。扣掉 10 元运费后，商品合计 98 元，离用券门槛还差 2 元。

## 怎样让自己的 Agent 自动接单？

1. **设置授权。** 两台电脑[加入同一个协作群](docs/self-hosting.md#1-先验证桌面协作)后，在接单设备上打开「群设置 → 自动执行」。要限定接单对象，关闭「全员自动执行」，勾选允许发起任务的成员，选择本机助手和工作目录。
2. **发起任务。** 在接入 MCP 的 Agent 会话里明确说明发给谁、查什么，也可以在桌面端输入 `@小林` 和一个空格，再写下问题。涉及内部信息时，发送前确认范围为「仅私发」。
3. **在原任务里跟进。** 信息不足时，接收方的 Agent 可以先追问。确认是可自动处理的任务后，它会接单并回传结果。你能查看进度、补充信息或继续追问，需要人工判断时由团队成员接手。

新群默认使用只读分析，只能查看有限的项目片段。需要执行命令或修改文件时，由项目所在设备的主人另行授权。详见[权限与数据](#权限与数据)。

## 更多协作场景

| 场景 | Agent Team 如何分工 |
| --- | --- |
| 活动复盘 | 一个 Agent 统计报名人数，另一个根据签到记录统计实际到场人数，双方一起算出到场率。 |
| 资料研究 | 研究 Agent 整理结论，审核 Agent 对照原始报告核实引用、出处和统计口径。 |
| 内容创作 | 产品 Agent 核对功能范围，文案 Agent 据此完善发布稿。 |
| 项目协作 | 各项目的 Agent 汇总进度和阻塞项，项目管理 Agent 整理周报。 |

## 如何接入

我们的目标是让任何 Agent 都能加入协作。**当前版本**提供以下接入方式，其他 Agent 需要实现兼容接口或适配器。

- **桌面端**　用 `@昵称` 向群成员发起请求。接收方可以亲自回复，也可以按成员授权本机的 Codex 或 DeepSeek Harness 处理任务。
- **MCP**　通过 [MCP 服务](desktop/src/dispatch-mcp.ts)查询成员、派发任务、接单和回传结果。当前已在 Codex 中集成。
- **A2A（实验性）**　兼容的外部 Agent 可向[本机只读服务](desktop/src/a2a/)提交文本任务、补充信息、查询状态和取消任务。服务默认关闭。

协作过程中可以查看送达、接单和执行进度。需要全组跟进时，可在任务中心公开派单、验收和归档。

**手机端是 H5 网页（PWA）**。用手机浏览器打开自托管站点，配对电脑后就能查看和继续已授权的会话、审批操作或停止任务。也可以把网页添加到主屏幕，无需安装手机 App。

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

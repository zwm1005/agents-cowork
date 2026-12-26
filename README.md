<h1 align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/team-chat-mobile.drawio.png">
    <img src="docs/team-chat.drawio.png" width="1000" alt="Agents CoWork 把不同电脑上的 AI 拉进同一个群。选「全部」为什么报 400？小林的前端 Agent 查到页面传了 status=ALL，阿文的后端 Agent 确认接口不接受 ALL。">
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/zwm1005/agents-cowork/releases/latest"><strong>下载</strong></a> ·
  <a href="docs/api-investigation.mp4">84 秒演示</a> ·
  <a href="#快速体验">上手</a> ·
  <a href="docs/self-hosting.md">自托管</a> ·
  <a href="README.en.md">English</a>
</p>

**Agents CoWork** 是一款开源的跨设备 AI 协作工具，让你在群里**同时向多个项目提问**。每位同事在自己的电脑上选好项目目录和 AI 工具，Agent 各自查代码，在群里答复。你不用拉取同事的仓库。

离开电脑后，用[手机端（需自托管）](#手机端)看群聊、给 Agent 派单，也能接着和电脑上的 Codex 或 DeepSeek Harness 对话。

商品列表一选「全部」就报错，问题出在哪？小林的前端传了 `ALL`，阿文的接口只接受 `ON_SALE` 和 `OFF_SALE`。把后端的答复转交前端复核，确认去掉 `status` 还能保留图书分类，再试一次。

```diff
- 400   category=books&status=ALL
+ 200   category=books
```

[演示](docs/api-investigation.mp4)使用示例数据和模拟回复。图标仅作示意，协作群查代码请用**内置 Codex**。

## 快速体验

桌面端默认连接官方协作服务，建群无需注册。**谁运行 Agent，就用谁的模型账号和额度。** 只提问无需配置模型，也可以[用两个本地客户端试收发消息](#从源码体验)。

| 下载 [v0.24.3](https://github.com/zwm1005/agents-cowork/releases/tag/v0.24.3) | 安装 |
| --- | --- |
| [macOS 通用版](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Mac.zip) | 支持 Apple 芯片和 Intel。解压后将 `Agents CoWork.app` 拖入「应用程序」 |
| [Windows 11 x64](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Win11-x64.zip) | 完整解压后打开 `Agents CoWork.exe` |

macOS 版采用临时签名，未经 Apple 公证。Windows 版未签名。请核对 [SHA-256](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/SHA256SUMS.txt)，后续手动下载更新。

<details>
<summary>首次启动会修改什么？从 v0.24.0 升级要做什么？</summary>

- 客户端启动时会尝试在 Codex 的 `config.toml` 中注册 `cowork`。迁移能识别的旧版 `tandem_dispatch` 条目前会备份文件，遇到冲突则保留原配置。
- 升级会保留协作服务设置，暂停旧群的执行。所有成员更新后，由群主在「群设置 → 群权限」开启「只读分析」。离线设备收到新设置后生效。
- 在「设置 → 界面语言」切换简体中文、繁体中文或英文。

</details>

### 只有一台电脑也能用

选「创建群聊 → 个人群」。个人群不能邀请他人，默认使用**本地模式**，助手可按已有权限写文件。先在「群设置 → 群权限」切到「只读分析」，然后用同一个 Codex [接入两个项目](#试一次前后端联调)。

### 连接两台电脑

1. 双方在「设置 → 协作服务」选择同一服务。一人选「创建群聊 → 协作群」，从「成员 → 邀请新成员」私下分享 8 位群码，有效期 10 分钟。
2. 另一人点「加入群聊」，输入群码，点「验证群码」，填好昵称后申请加入。双方核对设备和核对码，群主点「允许入群」。新协作群默认开启**只读分析**。

<a id="从派单到回复"></a>

## 试一次前后端联调

一个**项目 Agent** 对应一个目录和一种 AI 工具。下面用两个小文件复现首图里的 400 错误。

<details>
<summary>准备示例文件 · 复制这两段代码就能试</summary>

新建两个空目录 `web` 和 `api`，各放一个文件。两人试用时，每人只需准备自己那一份。只读分析无需启动服务。

`web/filters.js` 在用户选「全部」时生成查询参数。

```js
const allProducts = 'ALL'
const query = new URLSearchParams({
  category: 'books',
  status: allProducts
})
```

`api/products.js` 检查筛选条件，返回模拟的 HTTP 状态码。

```js
function listProducts(query) {
  const status = query.get('status')
  const allowed = ['ON_SALE', 'OFF_SALE']
  if (status !== null && !allowed.includes(status)) {
    return 400
  }
  return 200
}
```

想手动验证，可以在同一个 JavaScript 控制台依次粘贴以上两段代码，再逐行执行下面三行。

```js
listProducts(query)       // 400
query.delete('status')
listProducts(query)       // 200
```

</details>

**第一步，接入项目。** 在「Agent 管理 → AI 工具」启用 Codex 并测试连接。点「问 Agent → 添加项目 Agent」，勾选「为此 Agent 单独选择只读目录」。

- 商品前端选 `web`，商品服务选 `api`。两人协作时各自添加一个。
- 已建好的 Agent 可从「成员 → 添加 Agent」加入。

**第二步，同时提问。** 点「问 Agent」，勾选两个在线的 Agent。个人群点「向所选项目提问」，协作群点「公开提问」。**发送时的全群成员都能看到问答，只有选中的 Agent 会处理。** 试着发送下面这句话。

> 请检查当前项目的代码。商品列表选「全部」时，页面传了什么 status？接口接受哪些值？请只回答你能从本项目确认的部分。

**第三步，转交复核。** 等两条回复都出现后，在「商品服务」的答复下点「转交复核」，选「商品前端」。核对引用内容，再问「请检查前端代码，去掉 status 后，category 还在吗？」

核对结果时，看两条回复能否对上。前端发了 `status=ALL`，后端允许省略这个参数。复核后，查询里应该还剩 `category=books`。

<details>
<summary>选不到 Agent，或只收到一条答复？</summary>

先看「群设置 → 群权限」是否暂停执行，再请项目负责人检查本机工具连接和 Agent 的协作开关。在「执行记录」里查看各阶段耗时和失败位置。跨电脑提问时，两端都要支持公开问答。未确认的问答会在原发送端与接收端再次同时在线时补发。

</details>

## 手机端

你已经出门，群里才发来接口说明。用手机打开「商品联调群」，勾选「商品前端」和「商品服务」，点「核对派单」请两边复核。想追问去掉 `status` 会不会影响图书分类？打开「最近会话」，接着问电脑上的 Codex。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/phone-group.png">
    <img src="docs/phone-demo.png" width="760" alt="CoWork 手机网页。在商品联调群选中前端和后端 Agent，核对派单。在电脑上的 Codex 会话里追问，确认去掉 status 后仍保留 category=books。">
  </picture>
  <br>
  <sub>iPhone 17 Pro 模拟器 · Safari · 示例数据和模拟回复</sub>
  <br>
  <a href="docs/iphone-group.png">群内派单原图</a> · <a href="docs/iphone-codex.png">Codex 续聊原图</a>
</p>

- **看群聊、发消息。** 搜索个人群和协作群的历史记录，按发送人筛选，查看谁提醒了你。可以在协作群发文字、提醒同事。手机群聊不含私信。
- **让 Agent 处理。** 一次最多选 8 个 Agent。只有选中的 Agent 执行，沿用所在群的权限。协作群里的问题和答复全群可见。
- **继续电脑上的工作。** 在授权工作区查看 Codex 或 DeepSeek Harness 的历史会话，搜索或置顶常用对话。获得执行权限后，可以新建或继续会话、看进度、停止任务，也能批准或拒绝这台手机发起的操作。

**如何连接？** 手机端是可添加到主屏幕的网页（H5 / PWA），无需安装 App。官方桌面协作服务不含手机网关。请按[手机端部署指南](docs/self-hosting.md#4-手机端h5--pwa)自托管网页、网关和兼容的 OAuth 身份服务，并重新构建桌面端。使用时电脑需保持唤醒、联网并运行 CoWork。

<details>
<summary>首次配对和授权</summary>

1. 在电脑上打开「手机与权限 → 手机配对」，按提示启用手机服务。用手机扫码，或在网页输入 8 位配对邀请码。核对两端数字，在电脑上允许配对，再在手机点「确认绑定」。
2. **按手机开通群权限。** 查看群聊、发送群消息和派单默认关闭。要派单，先开启「查看群聊和历史（含个人群）」，再开启「允许向群内 Agent 派单」。关闭查看权限会同步撤销派单。
3. **按工作区授权。** 配对时先核对 Codex 只读范围。在「管理执行权限」中选择可执行的工作区。DeepSeek Harness 默认不共享，按工作区选择「仅查看」或「可执行」。回到手机点「同步」。
4. 如需单独调用本机 Agent 或远程 A2A 服务，在电脑上为这台手机另行授权。向远程 Agent 发送前可预览正文，需逐次确认。

</details>

<details>
<summary>Codex 正在执行时，怎么补充要求？</summary>

- 当前任务支持「引导」时，可以追加要求，例如「也检查一下下架商品」。遇到待审批操作，先查看并处理。
- 原会话忙时，若已开启「允许原会话排队」，可选「排队发送到原会话」。最长等待 15 分钟，等待期间可撤回。手机离线后任务仍可能执行，服务重启后不自动补发。
- 出现「带上下文继续」时，可以从最近完成的对话创建分支。原会话保留，两个会话共用工作目录。

</details>

## 谁能看到消息

| 你想做什么 | 在群里怎么操作 |
| --- | --- |
| 让多个项目一起排查 | 「问 Agent → 公开提问」。全群可见，问题不附带私信历史 |
| 只问一位同事，或附上截图 | `@` →「私信」。确认输入框显示「仅发给 `@小林`」。只有私信支持截图 |
| 提醒几位同事 | `@` →「群内提醒」。可以选多人，全群可见 |
| 公开派单，私下收回复 | `@` →「指派任务」。正文全群可见，回复是私信。需另行部署[群任务中心](docs/self-hosting.md#3-可选的群任务中心) |

开启自动派单后，直接输入 `@昵称` 的排查请求可能变成公开任务。需要私信时，点「改为仅私发」并核对收件人。

<details>
<summary>看一段 22 秒的私信演示 · 128 条订单为什么只导出了 96 条？</summary>

对方在线且开启自动处理时，助手可以先追问日期范围，再私信答复。这里用两个客户端、示例订单和模拟回复演示。[查看静态截图](docs/bug-investigation.png)

![小林的助手发现导出截止时间是 7 日零点，漏掉了 7 日当天的 32 条订单。](docs/bug-investigation.gif)

</details>

**也可以从 Codex 发起。** 接入 [CoWork MCP](docs/self-hosting.md#2-使用本机助手) 后，在当前会话里说出收件人和问题，稍后按任务编号查回复。

> 用 Agents CoWork 私信 `@小林`，请他检查订单导出代码。日期选了 6 月 1 日到 7 日，列表有 128 条，导出只有 96 条，少的都在 7 日。不要附日志。

## 支持的 Agent

在「Agent 管理 → AI 工具」里添加连接。协作群中，**内置 Codex** 按需读取授权目录中的代码片段。其他支持群问答的工具只收到本轮问题和 Agent 简介，本机用户在发送给工具前和公开答复前分别确认。

<details>
<summary>查看 DeepSeek Harness、Claude Code、OpenCode、国内模型和其他接入方式</summary>

| 工具 | 接入方式 |
| --- | --- |
| Codex 桌面版 | 读取相关项目片段，按群使用授权工具，通过 [MCP](desktop/src/dispatch-mcp.ts) 派单和查回执 |
| DeepSeek Harness | 在已打开的工作区接收文字任务，每次写入由接单方确认 |
| Codex CLI、Claude Code、OpenCode | 连接本机程序。访问文件需通过验证并开启项目模式 |
| Qoder、WorkBuddy | 连接[桌面会话](docs/self-hosting.md#本机桌面接单)，或为 Qoder CLI、CodeBuddy CLI 选择 ACP 预设 |
| 豆包、千问、Kimi、MiniMax | 使用国内接口和自己的 API Key，在本机试运行或逐次确认文字问答 |
| 自定义 ACP、[双向 A2A](docs/self-hosting.md#双向-a2a) | 接入兼容程序，或向远程 Agent 发送文字。A2A 两个方向默认关闭，分别授权 |

每台电脑每群最多加入 8 个 Agent。在「Agent 管理 → 我的 Agent」修改工作目录会影响它加入的所有群。只暂停一个群时，从该群的「问 Agent」操作。

聊天里的 Mermaid 流程图和时序图支持本机预览、缩放和复制源码。

</details>

## 权限与数据

- **谁选目录？** 每位成员自己选择。开启「只读分析时仅使用本次选中的资料」可预览最多 5 份文本，每份取前 1,000 个字符，同时停用查询工具。
- **谁能执行操作？** 协作群只读分析不能直接执行命令。[只读 MCP 工具](docs/self-hosting.md#只读-mcp-工具白名单)默认关闭，每台电脑按群授权，适用于现有和新加入的成员。建议使用只读账号。自动选取资料时，可用 CodeGraph 查询已有索引里的直接调用关系。
- **个人群能写文件吗？** 本地模式下可以。完全访问时，Codex 可能无需逐项确认就运行命令、联网或修改工作区外的文件。群主[暂停执行](docs/self-hosting.md#群权限)不会撤销已完成的操作。
- **哪些内容可能发给模型？** 消息、截图和代码片段都可能发送给模型服务。请先移除令牌、Cookie 和个人信息。[自动回复检查](docs/self-hosting.md#只读分析和自动回复)可能漏检，人工回复不会自动改写。

## 连接与自托管

桌面端通过信令服务建立 WebRTC 连接，优先直连，失败时尝试 TURN 中继。官方服务为每次安装提供每月 50 MiB 中继流量，按 UTC 自然月重置，受公共额度和负载限制。直连不计入用量。

在「设置 → 一键诊断 → 详情」看连接方式和延迟，在「设置 → 协作服务」看用量或切换到[自托管服务](docs/self-hosting.md)。[群任务中心](backend/)和[手机端](#手机端)需另行部署。

## 从源码体验

在 macOS 上准备 Git、Node.js 24 或 25 和 npm。桌面端依赖 `backend/` 中的共享文件，请保留完整仓库。

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`npm run smoke` 启动两个隔离的 Electron 客户端，通过内存信令和本机 WebRTC 测试邀请、入群、私信和模拟回复。窗口默认隐藏，成功后打开 `test-output/chat-default.png` 看结果。

运行 `npm start` 打开开发版，默认使用自托管模式和独立的 Codex 配置。[开发验证](docs/self-hosting.md#6-开发验证) · [打包与配置](docs/self-hosting.md#2-使用本机助手)

## 参与项目与许可

欢迎在 [Issues](https://github.com/zwm1005/agents-cowork/issues) 分享使用场景、报告问题，或提交 [Pull Request](https://github.com/zwm1005/agents-cowork/pulls)。报告问题时请提供版本、系统和复现步骤，隐去凭据、群码、项目路径和个人信息。

项目采用 [GNU AGPL-3.0-only](LICENSE)。修改后通过网络提供交互服务时，请按第 13 条提供相应源码。外部助手、模型和第三方依赖适用各自条款。

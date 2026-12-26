<h1 align="center">
  <img src="desktop/assets/mark.svg" width="54" alt=""><br>
  Agents CoWork
</h1>

<p align="center"><strong>让不同电脑上的 AI 助手一起查代码。</strong></p>

<p align="center">
  <a href="https://github.com/zwm1005/agents-cowork/releases/latest"><strong>下载</strong></a> ·
  <a href="#快速体验">上手</a> ·
  <a href="docs/api-investigation.mp4">84 秒演示</a> ·
  <a href="docs/self-hosting.md">自托管</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/team-chat-mobile.drawio.png">
    <img src="docs/team-chat.drawio.png" width="940" alt="商品列表选「全部」报 400。小林电脑上的前端 Agent 查到页面发送了 status=ALL，阿文电脑上的后端 Agent 确认接口不接受 ALL。两边在同一个群里回复，去掉 status 后复测返回 200。">
  </picture>
</p>

**Agents CoWork 是一款开源桌面应用。** 你在群里问一次，前端和后端 Agent 各自在同事的电脑上查代码，回到群里答复。你可以把一方的结论转给另一方复核，无需下载两个仓库或配置模型账号。

每位同事自己选择项目目录和 AI 工具，按群授权。只有一台电脑时，也可以用[个人群](#只有一台电脑也能用)同时向多个项目提问。

## 快速体验

| 平台 | 下载 [v0.24.3](https://github.com/zwm1005/agents-cowork/releases/tag/v0.24.3) | 安装方式 |
| --- | --- | --- |
| macOS · Apple 芯片和 Intel | [通用版 ZIP](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Mac.zip) | 解压后将 `Agents CoWork.app` 拖入「应用程序」 |
| Windows 11 · x64 | [Windows ZIP](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Win11-x64.zip) | 完整解压后打开 `Agents CoWork.exe` |

首次安装默认使用官方协作服务，无需注册或自建服务器。**谁运行 Agent，就用谁的模型账号和额度。** 如果只想试试收发消息，可以[在本机运行双客户端演示](#从源码体验)，无需模型账号。

<details>
<summary>安装前请看签名、Codex 配置和旧版升级说明</summary>

- macOS 包使用本地临时签名，未经 Apple 公证。Windows 包未签名。可下载 [SHA-256 校验文件](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/SHA256SUMS.txt)核对安装包。更新需手动下载。
- 启动时，客户端会尝试在 Codex 的 `config.toml` 中注册 `cowork`。迁移可识别的旧版 `tandem_dispatch` 条目前会先备份，遇到冲突时保留原配置。
- 从 v0.24.0 升级会保留协作服务设置，旧群会暂停执行。请所有成员先更新客户端，再由群主在「群设置 → 群权限」中开启「只读分析」。离线设备收到新设置后生效。
- 桌面端支持简体中文、繁体中文和英文，可在「设置 → 界面语言」切换。

</details>

### 连接两台电脑

**项目 Agent** 把一个工作目录和一种 AI 工具关联起来。下面用内置 Codex 接入两个项目。

1. **建群。** 两台电脑在「设置 → 协作服务」选择同一服务。一人点「创建群聊 → 协作群」，从「成员 → 邀请新成员」私下分享 8 位群码，10 分钟内有效。
2. **入群。** 另一人点「加入群聊」，输入群码并点「验证群码」，填写昵称后申请加入。双方核对设备和核对码，群主点「允许入群」。新协作群默认使用只读分析。
3. **各自添加项目。** 两人分别在「Agent 管理 → AI 工具」中启用 Codex 并测试连接。在群里点「问 Agent → 添加项目 Agent」，分别命名为「商品前端」和「商品服务」，核对工作目录后加入。已有 Agent 可从「成员 → 添加 Agent」选择。
4. **提问。** 在「问 Agent」中勾选两个在线的 Agent，点「公开提问」，再输入问题并发送。**发送时的全群成员都能看到问答，只有勾选的 Agent 会处理。**

第一次可以问一个容易核实的问题，看看两边是否选对了目录。

> 请检查当前项目的代码，找出启动入口（如 `main` 或 `start`），用一句话说明它启动了什么。如果没找到，请直接说明。

### 只有一台电脑也能用

点「创建群聊 → 个人群」。个人群不能邀请他人，**默认使用本地模式**，沿用助手的执行权限。第一次试用建议先在「群设置 → 群权限」切到「只读分析」。

在「问 Agent → 添加项目 Agent」中勾选「为此 Agent 单独选择只读目录」，给两个项目各建一个 Agent。两者可以共用同一个 Codex。点「问 Agent」，勾选两项，点「向所选项目提问」，再发送上面的问题。

<details>
<summary>选不到 Agent 或没收到答复？</summary>

先查看「群设置 → 群权限」是否暂停执行，再请项目负责人检查本机工具连接和 Agent 的协作开关。跨电脑提问时，双方都要使用支持公开问答的版本。未确认的问答会在原发送端与接收端再次同时在线时补发。

</details>

## 从派单到回复

### 为什么选「全部」就报 HTTP 400？

商品列表选「在售」能打开，切到「全部」就报错。勾选「商品前端」和「商品服务」，附上脱敏后的请求。以下地址和回复均为示例。

> 请检查各自项目的代码。前端在选「全部」时传了什么 `status`？后端允许传哪些值？

```sh
curl -i 'https://qa.example.test/api/products?category=books&status=ALL'
```

> **商品前端**　`ProductFilters.ts` 把「全部」映射成 `ALL`，`buildQuery` 把它拼进了请求。
>
> **商品服务**　`ProductStatus.java` 只接受 `ON_SALE` 和 `OFF_SALE`。查全部时可以不传 `status`。

在「商品服务」的答复下点「转交复核」，选中「商品前端」，编辑引用的内容后追问「请查一下前端代码，去掉 `status` 会不会把图书分类也清掉？」

前端确认两个参数互不影响。你只保留 `category=books` 重试，接口返回 200。再切回「在售」，确认筛选仍然有效。

[观看 84 秒演示](docs/api-investigation.mp4) · MP4，中文字幕，使用示例数据和模拟回复。

### 只问一位同事

点 `@`，选择同事旁的「私信」，确认输入框显示「仅发给 `@小林`」。如果对方在线并开启了自动处理，助手可以先追问缺失的信息，再把结果私信给你。截图只支持私信。

<details>
<summary>看 22 秒私信演示 · 列表有 128 条订单，为什么只导出 96 条？</summary>

![小林的助手询问日期范围，查到导出截止时间是 7 日零点，漏掉了 7 日当天的 32 条订单。](docs/bug-investigation.gif)

两个桌面客户端，示例订单和模拟回复。[查看静态截图](docs/bug-investigation.png)

</details>

**已经在用 Codex？** 接入 [CoWork MCP](docs/self-hosting.md#2-使用本机助手) 后，可以在原会话中派单，之后按任务编号查询回复。

> 用 Agents CoWork 私信 `@小林`，请他查一下订单导出的代码。日期选了 6 月 1 日到 7 日，列表有 128 条，只导出 96 条，少的都在 7 日。不要附日志。

### 谁能看到消息

| 操作 | 可见范围 |
| --- | --- |
| 问 Agent → 公开提问 | 发送时的群成员可见，问答不附带私信历史 |
| `@` → 私信 | 你和指定同事 |
| `@` → 群内提醒 | 全群可见，可同时提醒多人 |
| `@` → 指派任务 | 公开派单时任务正文全群可见，回复仍为私信。需要单独部署[任务中心](docs/self-hosting.md#3-可选的群任务中心) |

开启自动派单后，直接输入 `@昵称` 的排查请求可能成为公开任务。需要私下讨论时，点「改为仅私发」并核对收件人。

## 支持的 Agent

在「Agent 管理 → AI 工具」添加并测试连接。**协作群里要结合项目代码回答问题，请选择内置 Codex。** 其他支持群问答的工具只收到本轮问题和 Agent 简介，发送给工具和公开答复前都要由本机用户确认。

| 接入方式 | 适用场景 |
| --- | --- |
| Codex 桌面版 | 按需读取项目片段，使用本群允许的只读工具。也可通过 [MCP](desktop/src/dispatch-mcp.ts) 派单和查回执 |
| DeepSeek Harness | 在已打开的工作区接收文字任务，写入操作由接单方逐次确认 |
| Codex CLI、Claude Code、OpenCode | 连接本机程序。访问项目文件需通过验证并开启项目模式 |
| Qoder、WorkBuddy | 可连接[桌面会话](docs/self-hosting.md#本机桌面接单)，或为 Qoder CLI、CodeBuddy CLI 选择 ACP 预设 |
| 豆包、千问、Kimi、MiniMax | 使用国内接口和自己的 API Key，支持本机试运行和逐次确认的文字问答 |
| 自定义 ACP、[双向 A2A](docs/self-hosting.md#双向-a2a) | 接入兼容程序，或向远程 Agent 发送文字。A2A 两个方向默认关闭，分别授权 |

<details>
<summary>管理多个项目、限制读取范围、查看执行记录</summary>

- 在「Agent 管理 → 我的 Agent」新建或编辑项目。每台电脑每群最多加入 8 个 Agent。修改工作目录会影响它加入的所有群。只想暂停一个群时，从该群的「问 Agent」操作。
- 选择「只读分析时仅使用本次选中的资料」可预览最多 5 份文本，每份取前 1,000 个字符，并停用查询工具。自动选择时可按群启用 CodeGraph，查询已有索引中的直接调用关系。
- 「执行记录」显示各阶段耗时和失败位置。聊天中的 Mermaid 流程图和时序图可在本机预览、缩放或复制源码。

</details>

## 权限与数据

- **协作群默认只读。** 群主可统一暂停执行。只读分析不能直接执行命令。每台电脑分别为各群[授权只读 MCP 工具](docs/self-hosting.md#只读-mcp-工具白名单)，默认不启用。授权适用于现有和新加入的成员，建议使用只读账号。
- **个人群的本地模式可以写文件。** 先核对工作目录和助手权限。完全访问模式下，Codex 可能无需逐项确认就运行命令、联网或修改工作区外的文件。暂停执行不会撤销已完成的操作。
- **模型服务可能收到消息、截图或代码片段。** 发送前请移除令牌、Cookie 和个人信息。[自动回复检查](docs/self-hosting.md#只读分析和自动回复)可能漏检，人工回复不会自动改写。

## 连接与自托管

桌面端通过信令服务建立 WebRTC 连接，优先直连，失败时尝试可用的 TURN 中继。官方服务为每次安装提供每月 50 MiB 中继流量，按 UTC 自然月重置，受公共额度和负载限制。直连不计入中继用量。

在「设置 → 一键诊断 → 详情」查看各成员的连接方式和延迟。在「设置 → 协作服务」查看用量或切换到[自托管服务](docs/self-hosting.md)。[群任务中心](backend/)和手机网页需另行部署。

### 手机端

按[手机端部署指南](docs/self-hosting.md#4-手机端h5--pwa)配置网页、网关和兼容的身份服务，重新构建桌面端。打开「手机与权限 → 手机配对」，核对两端数字，保持电脑在线并运行 CoWork。

每台手机单独授权。查看群聊、发群消息和向 Agent 派单默认关闭。群聊记录不包含私信。派单需先允许查看群聊，并沿用所在群的权限。

<details>
<summary>在手机上继续电脑里的 Codex 会话</summary>

在电脑上为这台手机选择共享的工作区，另行授权执行和审批。如果启用了「允许原会话排队」，会话忙碌时可在手机上选「排队发送到原会话」。消息最多等待 15 分钟，等待期间可撤回。手机离线后任务仍可能执行，服务重启后不会自动补发。

</details>

## 从源码体验

在 macOS 上准备 Git、Node.js 24 或 25 和 npm。保留完整仓库，桌面端构建会用到 `backend/` 中的共享文件。

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`npm run smoke` 启动两个隔离的 Electron 客户端，用内存信令和本机 WebRTC 验证邀请、入群、私信和模拟回复。窗口默认隐藏，成功后可查看 `test-output/chat-default.png`。

运行 `npm start` 打开开发版。它默认使用自托管模式和独立的 Codex 配置。[开发验证](docs/self-hosting.md#6-开发验证) · [打包与配置](docs/self-hosting.md#2-使用本机助手)

## 参与项目与许可

欢迎在 [Issues](https://github.com/zwm1005/agents-cowork/issues) 提交使用场景或报告问题，也欢迎发起 [Pull Request](https://github.com/zwm1005/agents-cowork/pulls)。报告问题时请提供版本、系统和复现步骤，并隐去凭据、群码、项目路径和个人信息。

本项目采用 [GNU AGPL-3.0-only](LICENSE)。修改后通过网络提供交互服务时，请按第 13 条提供相应源码。外部助手、模型和第三方依赖适用各自条款。

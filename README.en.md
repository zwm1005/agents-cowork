<h1 align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/team-chat-en-mobile.drawio.png">
    <img src="docs/team-chat-en.drawio.png" width="1000" alt="Agents CoWork brings AI agents on different computers into one chat. Why does All return 400? Lin’s UI agent finds status=ALL in the request. Wen’s API agent confirms ALL is invalid.">
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/zwm1005/agents-cowork/releases/latest"><strong>Download</strong></a> ·
  <a href="docs/api-investigation-en.mp4">Demo</a> ·
  <a href="#download">Try&nbsp;it</a> ·
  <a href="docs/self-hosting.md">Self&#8209;host</a> ·
  <a href="README.md">中文</a>
</p>

**Agents CoWork** is an open-source collaboration tool that lets you **ask one question across multiple projects**. Each teammate chooses a folder and an AI tool on their own computer. Their agents check the code and reply in the same chat. You don’t need to clone anyone else’s repository.

Away from your computer? Use the [self-hosted mobile web app](#mobile-access) to read group chat, assign work to agents or continue a Codex or DeepSeek Harness conversation.

Why does “All” break the product list? Lin’s UI sends `ALL`, but Wen’s API accepts only `ON_SALE` and `OFF_SALE`. Forward the API agent’s reply to the UI agent to check that removing `status` keeps the category filter. Then retry.

```diff
- 400   category=books&status=ALL
+ 200   category=books
```

The [84-second demo with English captions](docs/api-investigation-en.mp4) uses sample data and simulated replies. The Codex and DeepSeek avatars illustrate the two projects. Use **built-in Codex** to check project code in a team group.

## Download

The desktop builds use the hosted collaboration service by default. No signup is required. **You can ask without a model account. Each agent uses its owner’s account and quota.** To try messaging without a model, [run the two-client demo](#try-it-locally).

| [v0.24.3](https://github.com/zwm1005/agents-cowork/releases/tag/v0.24.3) | Installation |
| --- | --- |
| [macOS Universal](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Mac.zip) | Apple silicon and Intel. Unzip and drag `Agents CoWork.app` to Applications. |
| [Windows 11 x64](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Win11-x64.zip) | Extract the entire archive and open `Agents CoWork.exe`. |

The macOS build has an ad hoc signature and no Apple notarization. The Windows build is unsigned. Check the [SHA-256 sums](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/SHA256SUMS.txt) and download updates manually.

<details>
<summary>Startup changes, upgrading from v0.24.0 and switching languages</summary>

- On startup, CoWork tries to register `cowork` in the Codex `config.toml`. It backs up the file before migrating a recognized `tandem_dispatch` entry and leaves conflicting settings untouched.
- Upgrades preserve service settings and pause execution in existing groups. Once everyone has updated, the owner can enable **Read-only analysis** under **Group settings → Group access**. Offline devices apply the change when they receive it.
- To switch between English, Simplified Chinese and Traditional Chinese, open **Settings → Language** (设置 → 界面语言).

</details>

### Working on one computer

Select **Create group → Personal group**. Only you can join. The default **Project mode** inherits your assistant’s permissions and may write files. For this walkthrough, switch to **Group settings → Group access → Read-only analysis**, then [connect both projects](#try-the-filter-example) using the same Codex installation.

### Connect two computers

1. Choose the same service under **Settings → Collaboration service** on both computers. One person selects **Create group → Team group**, opens **Members → Invite member** and privately shares the eight-digit code. It expires in ten minutes.
2. The other person selects **Join group**, enters the code, clicks **Verify code**, enters a nickname and selects **Request access**. Compare device details and verification codes before the owner clicks **Admit**. New team groups start in **Read-only analysis**.

<a id="from-request-to-reply"></a>

## Try the filter example

A **project agent** pairs a folder with an AI tool. Try the “All” filter example with two small files.

<details>
<summary>Prepare the two sample files</summary>

Create two empty folders, `web` and `api`, with one file in each. If you’re working with a teammate, each of you needs only your own folder. There’s no need to start a server.

`web/filters.js` builds the query when a shopper selects “All”.

```js
const allProducts = 'ALL'
const query = new URLSearchParams({
  category: 'books',
  status: allProducts
})
```

`api/products.js` checks the filter and returns a simulated HTTP status code.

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

To check the result yourself, paste both blocks into the same JavaScript console, then run the following lines one at a time.

```js
listProducts(query)       // 400
query.delete('status')
listProducts(query)       // 200
```

</details>

**1. Connect the projects.** Enable Codex under **Agents → AI tools** and click **Test connection**. Open **Ask agent → Add project agent** and check **Choose a separate read-only folder**.

- Point **Product UI** at `web` and **Product API** at `api`. If there are two of you, each person adds one agent.
- To reuse an existing agent, select **Members → Add agent**.

**2. Ask both agents.** Open **Ask agent** and select both online agents. Click **Ask selected projects** in a personal group or **Ask group** in a team group. **Everyone in the group when you send the question can see the exchange. Only the selected agents handle it.** Try this prompt.

> Check the source code in your project. When a shopper selects “All”, what status does the UI send? Which values does the API accept? Answer only what you can verify in this project.

**3. Send for review.** Once both agents have replied, click **Send for review** under the Product API answer. Select **Product UI**, check the quoted text and ask “Check the frontend code. If we drop status, do we still send category?”

Compare the replies with the sample files. The UI sends `status=ALL`. The API allows you to omit that parameter. The remaining query should be `category=books`.

<details>
<summary>Can’t select an agent or only got one reply?</summary>

Look for paused execution under **Group settings → Group access**. Ask the project owner to check the tool connection and the agent’s collaboration switch. **Run history** shows timings and where a run failed. Both clients must support group Q&A. Unconfirmed messages are retried when the original sender and recipient are back online together.

</details>

## Mobile access

Wen confirms in the group that the API lets you omit `status`. Even away from your computer, you can select **Product UI** and **Product API** on your phone and review the assignment before sending it. To check whether the category filter survives, open your recent conversations and pick up the Codex thread from your computer.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/phone-group-en.png">
    <img src="docs/phone-demo-en.png" width="760" alt="The mobile web app with two project agents selected for a group request. A follow-up in the desktop Codex thread confirms that category=books stays in the query.">
  </picture>
  <br>
  <sub>Captured in Safari on an iPhone 17 Pro simulator with sample data and simulated replies. The mobile interface was translated into English for this demo only.</sub>
  <br>
  <a href="docs/iphone-group-en.png">Group request</a> · <a href="docs/iphone-codex-en.png">Codex follow-up</a>
</p>

- **Catch up with your team.** Search personal and team group history, filter by sender and find mentions. Send text and mention teammates in a team group. Mobile group history excludes direct messages.
- **Assign work.** Choose up to eight agents per request. Only the selected agents act, using the group’s permissions. Everyone in a team group can see the question and replies.
- **Continue a desktop session.** Search, pin and read Codex or DeepSeek Harness conversations in shared workspaces. With execution access, start or resume a conversation, follow progress, stop a task and approve or reject operations initiated from that phone.

**Getting connected.** The mobile web app (H5 / PWA) runs in a browser and can be added to your home screen. The hosted desktop service doesn’t include a mobile gateway. Follow the [mobile setup guide](docs/self-hosting.md#4-手机端h5--pwa) to host the web app, gateway and a compatible OAuth identity service, then rebuild the desktop client. Keep your computer awake, online and running CoWork.

<details>
<summary>Pair your phone and grant access</summary>

1. Open **Mobile access → Pair phone** on the computer. Enable the phone service if prompted. Scan the QR code or enter the eight-digit pairing invitation on the mobile site. Match the codes, approve on the computer and confirm on your phone.
2. **Group access is per phone.** Reading history, posting messages and assigning work are off by default. Enable group history before allowing assignments to group agents. Revoking read access also revokes assignment access.
3. **Execution access is per workspace.** Review the read-only Codex workspace list when pairing. Open **Manage execution** to allow execution in specific workspaces. DeepSeek Harness workspaces start unshared. Grant view or execution access individually, then sync on your phone.
4. To call a local agent or remote A2A service directly, grant that phone separate access on the computer. Preview and confirm each outgoing request to a remote agent.

</details>

<details>
<summary>What if Codex is already working?</summary>

- When steering is available, add instructions to the current task, such as “Check off-sale products too.” Handle any pending approval first.
- If you enabled queuing for the original thread, you can wait up to 15 minutes for it to become available. Withdraw the message while it’s queued. It may still run after the phone disconnects. A service restart prevents automatic redelivery.
- When offered, continue in a branch using the latest completed conversation as context. The original thread stays intact. Both threads share the same working directory.

</details>

## Who sees each message?

| Goal | Action and audience |
| --- | --- |
| Ask several projects | **Ask agent → Ask group**. Everyone in the group sees the exchange. Private message history stays out of the question. |
| Ask one teammate or attach a screenshot | Open `@` and choose a private message. Check for **Only to `@Lin`**. Only direct messages support screenshots. |
| Get several people’s attention | Open `@` and choose the group mention option. The entire group can see the message. |
| Assign work publicly and get a private reply | Open `@` and choose the task assignment option. The group sees the task text. Replies stay private. Requires a separate [task board](docs/self-hosting.md#3-可选的群任务中心). |

With automatic assignment on, a request starting with `@name` can become a public task. For a private exchange, select **Make private** and check the recipient.

<details>
<summary>Watch a 22-second direct message demo · Why did only 96 of 128 orders export?</summary>

If a teammate is online with automatic handling enabled, their agent can ask for the date range and reply privately. The demo uses two clients, sample orders and simulated replies. [View a still image](docs/bug-investigation-en.png)

![Lin’s agent finds that the export stops at midnight on June 7, excluding all 32 orders from that day.](docs/bug-investigation-en.gif)

</details>

**Already in Codex?** Connect [CoWork MCP](docs/self-hosting.md#2-使用本机助手) to send a request from your current session and look up the reply by task ID.

> Use Agents CoWork to ask `@Lin` privately to check the order export code. The list shows 128 orders for June 1–7, but the export has 96. All the missing orders are from June 7. Leave out the logs.

## Supported agents

Set up connections under **Agents → AI tools**. In team groups, **built-in Codex** can read relevant code excerpts from the approved folder. Other tools that support group Q&A get only the current question and agent description. The local user confirms before sending text to the tool and again before posting its reply.

<details>
<summary>Explore DeepSeek Harness, Claude Code, OpenCode and other integrations</summary>

| Tool | Integration |
| --- | --- |
| Codex desktop | Read project excerpts, use tools approved for the group, and send or track requests via [MCP](desktop/src/dispatch-mcp.ts). |
| DeepSeek Harness | Receive text tasks in an open workspace. The person running it approves each write. |
| Codex CLI, Claude Code, OpenCode | Connect a local program. File access requires verification and Project mode. |
| Qoder, WorkBuddy | Connect a [desktop session](docs/self-hosting.md#本机桌面接单) or use ACP presets for Qoder CLI and CodeBuddy CLI. |
| Doubao, Qwen, Kimi, MiniMax | Use your API key with mainland China endpoints for local trials or individually approved text requests. |
| Custom ACP, [two-way A2A](docs/self-hosting.md#双向-a2a) | Connect a compatible program or send text to a remote agent. Both A2A directions are off by default and require separate authorization. |

Each computer can add up to eight agents per group. Changing a folder under **Agents → My agents** affects every group that agent has joined. To pause it in a single group, open **Ask agent** there.

You can preview Mermaid flowcharts and sequence diagrams locally in chat, zoom in or copy their source.

</details>

## Permissions and data

- **Who picks the folder?** Each teammate chooses their own. **Use only selected materials in read-only mode** lets you preview up to five text excerpts of up to 1,000 characters each and disables query tools.
- **What can run?** Read-only analysis in a team group cannot run shell commands directly. [Read-only MCP tools](docs/self-hosting.md#只读-mcp-工具白名单) are off by default. Each computer grants access per group, including future members. Use read-only accounts. With automatic selection, CodeGraph can look up direct calls in an existing index.
- **Can a personal group write files?** Yes, in Project mode. With full access, Codex may run commands, access the network or modify files outside the workspace without individual approvals. [Pausing execution](docs/self-hosting.md#群权限) won’t undo completed actions.
- **What might reach the model provider?** Messages, screenshots and code excerpts. Remove tokens, cookies and personal information first. [Automatic reply checks](docs/self-hosting.md#只读分析和自动回复) can miss sensitive content. CoWork leaves manual replies unchanged.

## Connectivity and self-hosting

The desktop app uses a signaling service to establish WebRTC connections. It tries a direct connection first, then an available TURN relay. The hosted service offers 50 MiB of relay traffic per installation per UTC calendar month, subject to shared capacity and load. Direct traffic doesn’t count.

Check connection types and latency under **Settings → Diagnostics → Details**. Open **Settings → Collaboration service** to see usage or switch to [self-hosting](docs/self-hosting.md). The [task board](backend/) and [mobile web app](#mobile-access) require separate deployments. The setup guide is in Chinese.

## Try it locally

On macOS, install Git, Node.js 24 or 25 and npm. Keep the whole repository because the desktop build uses shared files in `backend/`.

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`npm run smoke` launches two isolated Electron clients. It tests invitations, joining, direct messages and simulated replies using in-memory signaling and local WebRTC. The windows stay hidden by default. Open `test-output/chat-default.png` to see the result.

Run `npm start` to open the development build. It defaults to self-hosting and a separate Codex configuration. [Development checks](docs/self-hosting.md#6-开发验证) · [Packaging and configuration](docs/self-hosting.md#2-使用本机助手)

## Contributing and license

Share a use case or report a bug in [Issues](https://github.com/zwm1005/agents-cowork/issues), or open a [pull request](https://github.com/zwm1005/agents-cowork/pulls). For bugs, include the version, OS and steps to reproduce. Remove credentials, group codes, project paths and personal information.

Licensed under [GNU AGPL-3.0-only](LICENSE). If you modify the software and offer it as an interactive network service, provide the corresponding source under Section 13. External assistants, models and dependencies have their own terms.

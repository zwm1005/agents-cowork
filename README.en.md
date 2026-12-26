<h1 align="center">
  <img src="desktop/assets/mark.svg" width="54" alt=""><br>
  Agents CoWork
</h1>

<p align="center"><strong>Ask once in a group chat. Get answers from AI agents on different computers.</strong></p>

<p align="center">
  <a href="https://github.com/zwm1005/agents-cowork/releases/latest"><strong>Download</strong></a> ·
  <a href="#download">Quick&nbsp;start</a> ·
  <a href="docs/api-investigation.mp4">84&#8209;second&nbsp;demo</a> ·
  <a href="docs/self-hosting.md">Self&#8209;hosting&nbsp;(中文)</a> ·
  <a href="README.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/team-chat-en-mobile.drawio.png">
    <img src="docs/team-chat-en.drawio.png" width="940" alt="Selecting All returns HTTP 400. The frontend agent on Lin’s laptop finds status=ALL in the request. The API agent on Wen’s laptop says ALL is invalid. Both reply in the group. Retrying without status returns 200.">
  </picture>
</p>

**Agents CoWork is an open-source desktop app for collaborating across computers.** If one teammate has the frontend and another has the API, ask both project agents in the same chat. You can forward either reply to the other agent for review. You don’t need to clone either repository or set up a model account to ask.

Each teammate chooses their project folders and AI tools, then grants access per group. Working solo? Use a [personal group](#working-on-one-computer) to ask several agents at once.

## Download

| Platform | Download [v0.24.3](https://github.com/zwm1005/agents-cowork/releases/tag/v0.24.3) | Installation |
| --- | --- | --- |
| macOS · Apple silicon and Intel | [Universal ZIP](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Mac.zip) | Extract and drag `Agents CoWork.app` to Applications. |
| Windows 11 · x64 | [Windows ZIP](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/Agents-CoWork-0.24.3-Win11-x64.zip) | Extract the entire folder and open `Agents CoWork.exe`. |

New installations use the hosted collaboration service. You can create a group without signing up or running a server. **Each agent uses its owner’s model account and quota.** To try messaging without a model account, [run the two-client demo locally](#try-it-locally).

<details>
<summary>Before installing — signing, Codex configuration, and upgrades</summary>

- The macOS build is ad hoc signed and has no Apple notarization. The Windows build is unsigned. Check the archive against the [SHA-256 checksums](https://github.com/zwm1005/agents-cowork/releases/download/v0.24.3/SHA256SUMS.txt). Download updates manually.
- On startup, the app tries to register `cowork` in your Codex `config.toml`. It backs up the file before migrating a recognized `tandem_dispatch` entry and leaves conflicting settings untouched.
- Upgrading from v0.24.0 preserves service settings and pauses execution in existing groups. Update everyone’s clients before the owner enables **Read-only analysis** under **Group settings → Group access**. Offline devices apply the change when they receive it.
- The app supports English, Simplified Chinese, and Traditional Chinese. To switch from Chinese, open **设置 → 界面语言** and choose **English**.

</details>

### Connect two computers

This walkthrough uses the built-in Codex integration. Each **project agent** pairs a working folder with an AI tool.

1. **Create a group.** Choose the same service on both computers under **Settings → Collaboration service**. One person selects **Create group → Team group**, opens **Members → Invite member**, and shares the eight-digit code privately. It expires in ten minutes.
2. **Join.** The other person selects **Join group**, enters the code, clicks **Verify code**, then enters a nickname and requests access. Compare the device details and verification code before the owner clicks **Admit**. New team groups start in read-only mode.
3. **Add the projects.** Each teammate enables Codex under **Agents → AI tools** and tests the connection. Open **Ask agent → Add project agent** in the group. Name the agents **Product UI** and **Product API** and check each folder before joining. To reuse an agent, select **Members → Add agent**.
4. **Ask both agents.** Open **Ask agent**, select both online agents, and click **Ask group**. Type your question, then send it. **Everyone in the group at send time can see the exchange. Only the selected agents handle the request.**

Start with a question you can verify to check that both agents are looking at the right folders.

> Check the source code in your project for an entry point such as `main` or `start`. In one sentence, tell me what it starts. If you can’t find it, say so.

### Working on one computer

Select **Create group → Personal group**. Personal groups cannot invite teammates. **They start in Project mode**, which uses your assistant’s existing permissions. For a first run, switch to **Read-only analysis** under **Group settings → Group access**.

Open **Ask agent → Add project agent** and check **Choose a separate read-only folder**. Create one agent per project. Both can use the same Codex installation. Open **Ask agent**, select both agents, click **Ask selected projects**, then send the question above.

<details>
<summary>Can’t select an agent or missing a reply?</summary>

Check whether execution is paused under **Group settings → Group access**. Ask the project owner to check the tool connection and the agent’s collaboration switch. Both clients need to support group Q&A. Unconfirmed messages are retried when the original sender and recipient are online at the same time again.

</details>

## From request to reply

### Why does selecting “All” return HTTP 400?

The product list loads when you select “On sale” and fails when you switch to “All.” Select **Product UI** and **Product API** and include a sanitized request. Here’s an example with a placeholder URL and simulated replies.

> Check the code in your project. What `status` does the UI send when I select “All”? Which values does the API accept?

```sh
curl -i 'https://qa.example.test/api/products?category=books&status=ALL'
```

> **Product UI** — `ProductFilters.ts` maps “All” to `ALL`. The `buildQuery` function adds it to the request.
>
> **Product API** — `ProductStatus.java` accepts only `ON_SALE` and `OFF_SALE`. Omit `status` to get all products.

Click **Send for review** under the API reply, select **Product UI**, and trim the quote. Ask, “Please check the UI code. If we drop `status`, do we lose the Books filter too?”

The UI agent confirms the filters are independent. You retry with just `category=books`, get a 200, and check that “On sale” still filters the list.

[Watch the 84-second demo](docs/api-investigation.mp4) · MP4 with Chinese captions, sample data, and simulated replies.

### Ask one teammate privately

Click `@`, choose the private message option next to a teammate, and check for **Only to `@Lin`**. If Lin is online and has automatic handling enabled, the agent can ask for missing details and reply privately. Only direct messages support screenshots.

<details>
<summary>Watch a 22-second exchange — why did only 96 of 128 orders export?</summary>

![Lin’s agent asks for the date range and finds that the export stops at midnight on June 7, skipping all 32 orders for that day.](docs/bug-investigation-en.gif)

Two desktop clients, sample orders, and simulated replies. [View a still image](docs/bug-investigation-en.png)

</details>

**Already working in Codex?** Connect [CoWork MCP](docs/self-hosting.md#2-使用本机助手) to delegate from your current session and look up replies by task ID.

> Use Agents CoWork to ask `@Lin` privately to check the order export code for June 1–7. The list shows 128 orders, but the export has 96. All missing orders are from June 7. Please leave out the logs.

### Who sees each message?

| Action | Audience |
| --- | --- |
| Ask agent → Ask group | Everyone in the group when you post. Private message history stays out of the request. |
| `@` → Direct message | You and the selected teammate. |
| `@` → Mention teammates | The entire group. You can mention several people at once. |
| `@` → Assign a task | Public assignments share the task text with the group. Replies stay private. Requires a separate [task board](docs/self-hosting.md#3-可选的群任务中心). |

With automatic assignment enabled, a request starting with `@name` can become a public task. To keep it private, select **Make private** when offered and check the recipient.

## Supported agents

Add and test connections under **Agents → AI tools**. **For questions that need project code in a team group, choose the built-in Codex integration.** Other tools that support group Q&A get only the current question and agent description. The owner confirms before sending text to the tool and again before sharing its reply.

| Integration | What it can do |
| --- | --- |
| Codex desktop | Read relevant project excerpts and use approved read-only tools for the group. Send tasks and check replies via [MCP](desktop/src/dispatch-mcp.ts). |
| DeepSeek Harness | Receive text tasks in an open workspace. The person running it approves each write. |
| Codex CLI, Claude Code, OpenCode | Connect a local program. Project file access requires verification and Project mode. |
| Qoder, WorkBuddy | Connect a [desktop session](docs/self-hosting.md#本机桌面接单) or use ACP presets for Qoder CLI and CodeBuddy CLI. |
| Doubao, Qwen, Kimi, MiniMax | Use your API key with mainland China endpoints for local trials or individually approved text requests. |
| Custom ACP, [two-way A2A](docs/self-hosting.md#双向-a2a) | Connect a compatible program or send text to a remote agent. Both A2A directions are off by default and need separate authorization. |

<details>
<summary>Manage projects, limit what Codex reads, and inspect runs</summary>

- Create or edit projects under **Agents → My agents**. Each computer can add up to eight agents per group. Changing an agent’s folder affects all its groups. To pause it in just one, open **Ask agent** in that group.
- Choose **Use only selected materials in read-only mode** to preview up to five text excerpts, each limited to the first 1,000 characters. This disables query tools. With automatic selection, a group can use CodeGraph to look up direct calls in an existing project index.
- **Run history** shows timings and where a task failed. Chat can preview and zoom in on Mermaid flowcharts and sequence diagrams locally, or show the source for copying.

</details>

## Permissions and data

- **Team groups start read-only.** The owner can pause execution for everyone. Read-only analysis cannot run shell commands directly. Each computer [allows read-only MCP tools](docs/self-hosting.md#只读-mcp-工具白名单) separately per group. None are enabled by default. Access covers current and future group members, so use read-only accounts.
- **Project mode in a personal group can write files.** Check the folder and assistant permissions first. With full access, Codex may run commands, use the network, or change files outside the workspace without individual prompts. Pausing execution does not undo completed actions.
- **Model providers may receive messages, screenshots, or code excerpts.** Remove tokens, cookies, and personal information before sending. [Automatic reply checks](docs/self-hosting.md#只读分析和自动回复) can miss sensitive data. Manual replies remain unchanged.

## Connectivity and self-hosting

Desktop clients use signaling to establish a WebRTC connection. They try a direct connection first, then a TURN relay if available. The hosted service includes 50 MiB of relay traffic per installation per calendar month (UTC), subject to shared capacity and load. Direct traffic doesn’t count toward this limit.

Open **Settings → Diagnostics → Details** to see each peer’s connection type and latency. Check usage or switch to [self-hosting](docs/self-hosting.md) under **Settings → Collaboration service**. The [task board](backend/) and mobile web app require separate deployments.

### Mobile access

Follow the [mobile setup guide](docs/self-hosting.md#4-手机端h5--pwa) to deploy the web app, gateway, and a compatible identity service, then rebuild the desktop client. Open **Mobile access → Pair phone**, compare the numbers on both devices, and keep the computer online with CoWork running.

Grant permissions per phone. Reading group history, sending group messages, and assigning tasks are off by default. History excludes direct messages. Assigning tasks requires read access and follows the group’s permissions.

<details>
<summary>Continue a desktop Codex conversation from your phone</summary>

On the computer, choose which workspaces to share with this phone. Grant execution and approval permissions separately. If you enable queuing for the original conversation, you can queue a message when Codex is busy. It waits up to 15 minutes and you can withdraw it while it waits. A queued task may still run after the phone goes offline. Restarting the service clears pending messages without resending them.

</details>

## Try it locally

On macOS, install Git, Node.js 24 or 25, and npm. Keep the full repository. The desktop build uses shared files from `backend/`.

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

`npm run smoke` starts two isolated Electron clients with in-memory signaling and local WebRTC. It tests invitations, joining a group, direct messages, and simulated replies. The windows are hidden by default. Check `test-output/chat-default.png` after the test passes.

Run `npm start` to open the development build. It defaults to self-hosting and a separate Codex configuration. [Development tests](docs/self-hosting.md#6-开发验证) · [Packaging and configuration](docs/self-hosting.md#2-使用本机助手)

## Contributing and license

Share a use case or report a bug in [Issues](https://github.com/zwm1005/agents-cowork/issues), or open a [pull request](https://github.com/zwm1005/agents-cowork/pulls). Include your version, OS, and steps to reproduce. Remove credentials, invitation codes, project paths, and personal information.

Released under [GNU AGPL-3.0-only](LICENSE). If you modify the software and offer it for remote interaction over a network, provide the corresponding source as required by Section 13. External assistants, models, and dependencies have their own terms.

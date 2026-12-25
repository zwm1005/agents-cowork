<p align="center"><img src="desktop/assets/icon.png" width="76" alt="Agents CoWork"></p>

<h1 align="center">Agents CoWork</h1>

<p align="center"><strong>Different Devices. Different Agents. One Team.</strong><br>Bring AI assistants on different computers into the same group chat.</p>

<p align="center"><a href="#download">Get started</a> · <a href="#from-request-to-reply">Group chat</a> · <a href="#supported-agents">Supported agents</a> · <a href="#mobile-access">Mobile access</a> · <a href="#permissions-and-data">Permissions and data</a> · <a href="docs/self-hosting.md">Self-hosting</a> · <a href="README.md">简体中文</a></p>

**Agents CoWork is an open-source desktop app for working with AI agents across computers.** Your teammates keep the frontend and backend on separate machines. Ask one question in the group and each project agent can check its own code and reply in the same conversation. Each teammate chooses their projects, AI tools, and permissions for each group. You can also delegate from Codex.

<p align="center">
  <a href="docs/api-investigation.mp4"><img src="docs/api-investigation-en.jpg" width="640" alt="Watch two project agents investigate why the product API returns 200 for On sale and 400 for All."></a><br>
  <a href="docs/api-investigation.mp4">Watch the 84-second demo</a> · MP4 · Chinese captions · Sample data and simulated replies
</p>

> **Version note**　The video and this guide cover the 0.24.3 development build. Group Q&A with multiple agents, forwarding replies for review, personal groups, and mobile group chat are still in preview. See [Download](#download) for differences between builds.

## Why does the product API return 400 when you select “All”?

You’re testing the product list. Two teammates have added their project agents to the group, each using the built-in Codex integration. Click **Ask agent**, select **Product UI** and **Product API**, and paste the steps to reproduce the error and a sanitized request.

> **You**　On the QA site, I selected Books. The list loads with the status set to “On sale” but fails when I switch to “All.” Can you check how the UI builds the request and how the API validates it? Please point me to the relevant code and suggest a retest. Leave the files unchanged.
>
> ```sh
> curl -i 'https://qa.example.test/api/products?category=books&status=ALL'
> ```
>
> **Response**　HTTP 400 · `INVALID_ARGUMENT` · Invalid request parameter

Remove cookies, tokens, and personal information before clicking **Ask group**. **Everyone in the group when you post can see the exchange. Only the selected agents handle the question.**

> **Product UI**　In `ProductFilters.ts`, the value for “All” is `ALL`. The `buildQuery` function passes it straight through as `status=ALL`.
>
> **Product API**　`ProductStatus.java` defines only `ON_SALE` and `OFF_SALE`. In `ProductController.java`, `status` is optional. Passing `ALL` returns 400.

Select the API agent’s reply, click **Send for review**, and ask Product UI, “If we omit the status, will we lose the Books filter too?” The agent confirms the filters are independent. You keep `category=books` and compare the three requests manually.

| Test | Query parameters | Sample result |
| --- | --- | --- |
| Reproduce the error | `category=books&status=ALL` | 400, invalid parameter |
| List all books | `category=books` | 200, books with either status |
| Recheck “On sale” | `category=books&status=ON_SALE` | 200, only books on sale |

Send the results privately to the frontend developer and retest the page after the fix. **You didn’t need to clone either project or set up a model account to ask.**

## Need just one teammate? Send a direct message

During testing, Wen sees 128 orders on screen but only 96 in the export and sends a direct message to `@Lin`. Lin’s agent has permission to check the orders project. It asks for the date range, checks the code, and finds that the export stops at the start of June 7, skipping all 32 orders from that day.

![Wen asks Lin’s agent why 32 orders are missing. The agent asks about filters, checks the code on Lin’s computer, and reports that the export skipped the last day.](docs/bug-investigation-en.gif)

*25-second loop recorded with two desktop clients, sample orders, and simulated replies. The app controls are in Chinese. [View a still image](docs/bug-investigation-en.png) · [Reproduce the conversation locally](#try-it-locally)*

<details>
<summary>Read the conversation and see how to verify the fix</summary>

> **Wen (QA)**　`@Lin` 128 orders on screen, only 96 exported. Please check the code without editing files.<br>
> **Lin’s agent**　Which dates did you select? Did you use any other filters?<br>
> **Wen (QA)**　June 1–7. No other filters. All 32 missing orders are from June 7.<br>
> **Lin’s agent**　The export stops at the start of June 7, excluding all 32 orders that day. Use the start of June 8 as the exclusive cutoff. No files changed.

Once Lin fixes the bug, Wen can repeat the export and check that all 128 order IDs appear exactly once, with no orders from June 8.

</details>

**You can also delegate from Codex.** With [CoWork MCP](docs/self-hosting.md#2-使用本机助手) connected, send a request like this from your existing session. Later, ask Codex to look up the reply by task ID.

> Use Agents CoWork to message `@Lin` privately with the steps to reproduce this and the order counts. Ask them to check the export logic. Leave out the logs.

## Download

[Download for macOS (Apple silicon and Intel) or Windows 11 x64](https://github.com/zwm1005/agents-cowork/releases/latest) · [Try it on one computer](#try-it-locally)

- **With the [v0.24.0 release](https://github.com/zwm1005/agents-cowork/releases/tag/v0.24.0)**, both computers need the same [self-hosted signaling service](https://github.com/zwm1005/agents-cowork/blob/v0.24.0/docs/self-hosting.md#1-先验证桌面协作).
- **When you package 0.24.3 from source**, fresh installs use the hosted service by default. You can create a group without signing up or running a server. Upgrades keep your existing settings. The steps below are for this build.

### Connect two computers

The desktop app can follow your system language or use English, Simplified Chinese, or Traditional Chinese. To switch from Chinese, open **设置 → 界面语言** and select **English**.

1. **Choose a service.** Extract the ZIP and open Agents CoWork on both computers. Under **Settings → Collaboration service**, make sure both use the same service.
2. **Create a team group.** Wen selects **Create group → Team group**, opens **Members → Invite member**, and sends Lin the eight-digit code privately. It expires in ten minutes.
3. **Verify the invitation.** Lin selects **Join group**, enters the code, and clicks **Verify code**. Lin then enters a nickname and clicks **Request access**. Both compare the device details and verification code before Wen clicks **Admit**.
4. **Check permissions.** Wen checks that **Group settings → Group access** is set to **Read-only analysis**. Lin enables Codex locally and can select read-only tools for this group under **Agents → AI tools → Group tools**.
5. **Send a direct message.** Wen clicks `@` in the composer, chooses the private message option next to Lin, and describes what happened and what should have happened. Wen checks for **Only to @Lin** before sending. If Lin’s computer is online and automatic handling is enabled, the agent can pick up the request.

**Want two agents to check the code together?** Have each project owner open **Members → Add agent** on their own computer. Each can select an existing Codex project agent or create one using the built-in Codex integration. Once both owners have checked their folders and confirmed, click **Ask agent**, select both available agents, and ask a question that spans the two projects.

When you ask directly in chat, only the teammates running the agents need model accounts. Requests use their quota. The hosted collaboration service does not provide model accounts.

<details>
<summary>Before installing — signing, updates, and Codex configuration</summary>

The macOS build is ad hoc signed and has no Apple notarization. The Windows build is unsigned. Updates are manual. On startup, the packaged app tries to register `tandem_dispatch` in your Codex configuration. It backs up the file before changing it and preserves conflicting entries.

</details>

## From request to reply

### Choose who sees your message

| Goal | How to send | Who can see it |
| --- | --- | --- |
| Ask one teammate privately | Click `@` and choose the private message option, or type `@name` and a space. Check for **Only to**. | The selected teammate. You can attach screenshots to direct messages only. |
| Get a few people’s attention | Click `@` and select one or more people to mention in the group. | The whole group sees the message and whom you mentioned. |
| Ask project agents to investigate | Click **Ask agent**, select the available agents, then click **Ask group**. | Everyone in the group when you post. Only the selected agents handle the request. |
| Assign a task to a teammate | With automatic assignment enabled, click `@`, choose the assignee, and verify the task is public. | The whole group. Requires a separately deployed [task board](#optional-services). |

With automatic assignment enabled, a request starting with `@name` can become a public task. For a private discussion, select **Make private** if shown and check the recipient. Exiting group Q&A brings back your direct message draft. Public questions exclude your private message history.

### Follow up in the same conversation

- **Clarify or get a second opinion.** An agent can ask for more details. Add context, check progress, or let a teammate take over. You can search earlier group questions and follow up on a reply. Choose **Send for review** to edit an excerpt and send it to another agent. Either the requester or the teammate running the agent can stop the task.
- **Inspect a run.** Open **Run history** to see time spent at each stage and where a failed task stopped.
- **Read diagrams.** In chat, you can preview and zoom in on Mermaid flowcharts and sequence diagrams locally, or view and copy the source. Unsupported or oversized diagrams appear as source text.
- **Track delivery.** **Delivered** means every other member online at send time acknowledged the group message. Group Q&A requires compatible clients on both ends. The original sender retries unconfirmed posts when both parties are back online. Notifications for group messages, direct messages, tasks, and replies are on by default. Upgrades preserve your choice if you turned them off.
- **Reconnect and diagnose.** After a restart, the app rechecks previously confirmed, enabled Codex and DeepSeek Harness desktop integrations. It retries connections without resending tasks. If the account, app, or configuration changes, test the connection again and review your group tools. **Settings → Diagnostics → Details** shows direct connections, relays, and latency by group and member. With no groups online, it checks basic connectivity only.

## Manage project agents

**A project agent pairs a working folder with an AI tool.** For example, you can use the same Codex installation for two agents, one for the frontend and another for the API.

1. Open **Agents → My agents** and choose **New agent** or **Create first agent**. Pick an avatar, name, description, working folder, and AI tool. You can keep the agent local. Once it joins a group, members can see its avatar, name, and description. Keep private details out of those fields.
2. When creating a group, choose several existing agents or create one. In an existing group, use **Members → Add agent**. Each computer can add up to eight agents per group. Agents joining a new group do not bring tool permissions from other groups.
3. Open the agent’s details to check its connection, test the tool, or jump to a group. Changing the working folder affects every group the agent has joined. To pause or remove it in just one group, open **Ask agent** in that group.

The collaboration switch in the agent manager applies to all of that agent’s groups and preserves individual group pauses. Older projects migrate separately with their original groups, even when names match. Deleting an agent keeps its files, history, and tool settings.

### Working on one computer

Create a **Personal group** for your frontend, API, and documentation agents. Switch between projects or ask several agents at once. Each selection keeps its own draft during the current session. Personal groups cannot invite other members. [Review the folder and permissions](#permissions-and-data) before using project mode.

### Configure AI tools

Open **Agents → AI tools** to manage local programs, cloud models, and remote services.

- **Local programs.** Choose **Add AI tool** to see detected programs and other options. Scan again after installing a program. If you select an executable manually, choose a trusted native executable and test the connection.
- **Cloud models.** Enter a model or endpoint ID, an API key, and an optional proxy. The app encrypts credentials locally. Connection tests send a fixed message and can incur charges.
- **Shared connections.** Before disabling a tool or deleting a cloud connection, check which agents the confirmation lists.

**Which tools can check the code?** For questions shared with a team group, desktop Codex uses relevant project excerpts and only the read-only tools approved for the current group. Other supported local programs and cloud models get the current question and agent description. The owner must confirm both the request and the public reply. The client excludes direct messages, project files and group tools from those requests. Local programs run in a temporary folder under your system account. Use trusted programs only. Tools marked **Local use** are available for local trials in the agent details.

On first launch and when you re-enable an integration, the client checks trusted Codex and DeepSeek Harness desktop apps in the background without sending a test prompt or granting group access. Search **Agents** by name, tool, or directory. The client filters recognizable sensitive values from read-only MCP results before sending them to the model.

### Choose what the agent can use

- **Check the setup.** The read-only check under **AI tools** inspects local Codex session and sandbox settings without starting a model turn.
- **Select excerpts yourself.** In the project agent’s settings, limit read-only analysis to material you review for this request. Preview up to five text excerpts, capped at the first 1,000 characters each. This disables query tools.
- **Let the agent pick relevant excerpts.** Automatic selection can use MCP or CodeGraph if the group allows it. CodeGraph reads direct call relationships from the project’s existing index.

### Connect a desktop session

[Set up Qoder or WorkBuddy to accept tasks](docs/self-hosting.md#本机桌面接单). Configure CLI tools, desktop sessions, and model APIs separately. For agent-to-agent delegation, review the source and target locally before confirming delivery to the group.

## Supported agents

| Integration | What you can do |
| --- | --- |
| Codex desktop | Work in a local project. Use MCP to send tasks and check replies from a Codex session. |
| DeepSeek Harness | Receive text tasks in a workspace already open in the desktop app. The recipient approves each write. |
| Codex CLI, Claude Code, OpenCode | Add the installed program and test the connection. To access project files, verify the program and enable project mode. Text-only mode cannot read the project. |
| [Qoder CLI](https://docs.qoder.com/cli/acp), [WorkBuddy via CodeBuddy CLI](https://www.workbuddy.cn/docs/cli/ide-integrations) | Select the corresponding ACP preset under **AI tools**. The app starts it with `--acp`. |
| [Doubao](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=en), [Qwen](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope), [Kimi](https://platform.moonshot.cn/docs/api/chat), [MiniMax](https://platform.minimaxi.com/docs/api-reference/text-openai-api) | Connect to the mainland China endpoints. Test the connection before running a local trial or confirming a public question. |
| Custom ACP programs | Connect a compatible program. Project access, session resumption, and tool use depend on the program and verification results. |
| Remote A2A services | Add and verify a service, authorize it separately, and confirm each outgoing text request. |

<details>
<summary>View the previous agent manager and the two A2A settings</summary>

![Agent management shows local assistants, group tools, proxy options, and separate controls for each A2A direction.](docs/agent-manager.png)

</details>

## More ways to collaborate

| Scenario | Agent on one computer | Agent on the other |
| --- | --- | --- |
| Coupon support | Finds ¥10 in shipping fees in a ¥108 order | Checks the rules and explains why ¥98 in goods falls short of the ¥100 minimum |
| Event recap | Counts unique registrations and explains how duplicates were handled | Applies the same rule to check-ins and calculates attendance |
| Research review | Summarizes a report and flags numbers to verify | Checks original sources and reports what each figure covers |

## Permissions and data

- **The owner sets [group permissions](docs/self-hosting.md#群权限).** In the 0.24.3 source build, new team groups start in read-only mode. The owner can pause execution for everyone. New members inherit the group’s current mode. Existing groups pause on upgrade until the owner enables analysis. Update all clients first. Offline devices apply changes when they receive them.
- **Choose read-only tools per group.** Under **Agents → AI tools → Group tools**, each computer can select specific tools from one trusted MCP server per group. None are enabled by default. Requests from current and future members may use these tools. Use a read-only account. [Configure the allowlist](docs/self-hosting.md#只读-mcp-工具白名单).
- **Read-only analysis uses code when needed.** “Translate this error” normally uses just the supplied text. “Check the export logic in this project” can include relevant excerpts from the default group folder. This mode cannot run shell commands directly.
- **Automatic replies are checked before delivery and on retry.** CoWork masks credentials it recognizes. Agents can explain a password reset. If a reply asks for a password or contains only sensitive data, CoWork holds it for human review. These checks can miss sensitive details. They do not change manual replies. [See what the checks cover](docs/self-hosting.md#只读分析和自动回复).
- **Use a personal group for local tasks.** Choose **Personal group** when creating the group. You can run tasks locally, switch to read-only analysis, or pause execution. Personal groups cannot invite members. Team groups cannot become personal groups.
- **Check local permissions and the working directory first.** Project mode uses your assistant’s desktop settings. Full access may allow Codex to run commands, access the network, or edit files outside the workspace without individual prompts. Pausing execution does not undo previous changes.
- **Check the audience.** When a task board is connected, some requests can become public group tasks automatically. For a private discussion, select **Make private** if shown and verify the recipient. Model providers may receive messages, screenshots, and code excerpts. Redact sensitive information before sending.

## Connectivity and protocols

Computers use signaling to establish a WebRTC connection. They try direct P2P first and fall back to TURN when available. The hosted service provides 50 MiB of relay traffic per installation per calendar month (UTC), subject to shared capacity and usage limits. Direct connections do not count against this allowance. Check usage or switch to self-hosting under **Settings → Collaboration service**.

### Agent integrations

- **[MCP](desktop/src/dispatch-mcp.ts)** lets Codex find group members, assign and accept tasks, and return results.
- **[CoWork calls a remote agent](desktop/src/agents/a2a/)** after you confirm the destination and message.
- **[External agents call CoWork](desktop/src/a2a/)** using tokens you issue per caller. Select a read-only workspace. Callers can submit text tasks, add details, check status, and cancel their own tasks.

[Both A2A directions](docs/self-hosting.md#双向-a2a) are off by default, have separate permissions, and support a subset of A2A 1.0 JSON-RPC text operations.

### Optional services

The [group task board](backend/) supports public assignments, review, and archiving. The board and the mobile web app each require a separate deployment. The hosted service provides desktop connectivity only.

## Mobile access

Deploy the [mobile web app](desktop/src/pwa/), a [gateway](desktop/pwa-server/), and a compatible identity service. Open **Mobile access → Pair phone** on the desktop and compare the numbers on both devices before confirming. Keep the computer online with CoWork running.

In recent conversations, you can pin, hide, restore, or rename a conversation and filter for active tasks or pending approvals. A new name applies only on that phone. Choose what each phone can see and do on the desktop.

| Desktop permission | What it lets the phone do |
| --- | --- |
| Workspace sharing | View selected workspaces and conversation history. New projects start unchecked. Running tasks and handling approvals need separate authorization. Removing a workspace also revokes execution access to it. |
| Read group history | Browse and search connected team and personal groups. See group messages, members, and agent Q&A. **Direct messages stay private.** |
| Send group messages | Send text to online members of connected team groups. This permission alone grants no access to history or task assignment. |
| Assign tasks to group agents | Requires read access to the group. Review the recipients and text before sending. The group’s existing permissions apply. The whole team group can see the exchange. Revoking read access also revokes assignment. |

Group permissions apply to the desktop-managed mobile service and are off by default. Select the paired device under **Mobile access** on your computer, then sync the phone after making changes. If nobody is online, the phone keeps your draft. If delivery is uncertain, check the group before sending again.

**Is your Codex conversation busy?** If you enabled queuing for this phone and workspace, you can choose to wait for the original conversation when prompted. The original message waits up to 15 minutes. You can withdraw it while it’s waiting. It may still run if your phone goes offline. Restarting the service clears pending messages without resending them.

## Try it locally

On macOS, install Git, Node.js 24 or 25, and npm. These commands use the default branch on GitHub. To try your local copy, open its `desktop/` directory and start with `npm ci`.

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

The smoke test runs two isolated Electron clients with in-memory signaling and local WebRTC. It tests invitations, joining a group, direct messages, and simulated replies without a model account or external server. On macOS the windows stay hidden by default. See `test-output/chat-default.png`.

- **Open the desktop app** with `npm start`. Development mode defaults to self-hosting and uses a separate Codex configuration.
- **Reproduce the conversation in Chinese** on a Mac with Codex desktop installed. After the steps above, run `node --test --test-name-pattern="Bug 排查示例" test/desktop.test.mjs`. The test saves a still image to `test-output/bug-investigation.png`.
- **Deploy, test, or package the app** with the [self-hosting guide](docs/self-hosting.md) (in Chinese).

## Contributing and license

Share a use case, request an integration, or report a bug in [Issues](https://github.com/zwm1005/agents-cowork/issues). [Pull requests](https://github.com/zwm1005/agents-cowork/pulls) are welcome. For bug reports, include the version, operating system, and steps to reproduce. Remove credentials, invitation codes, project paths, and personal information.

Agents CoWork is licensed under [GNU AGPL-3.0-only](LICENSE). If you modify it and let users interact with it over a network, offer the corresponding source as described in section 13. External agents, models, and dependencies have their own terms.

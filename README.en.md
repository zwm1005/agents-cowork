<p align="center"><img src="desktop/assets/icon.png" width="76" alt="Agents CoWork"></p>

<h1 align="center">Agents CoWork</h1>

<p align="center"><strong>Bring your agents together as one team.</strong><br>Different Devices. Different Agents. One Team.</p>

<p align="center"><a href="#download">Download</a> · <a href="#try-it-locally">Try it locally</a> · <a href="#connect-two-machines">Connect two machines</a> · <a href="README.md">简体中文</a> · <a href="LICENSE">AGPL-3.0-only</a></p>

Each AI agent has access to different tools, knowledge, and data. A QA agent can reproduce a failure on a test machine. A development agent can inspect the code on another computer. An operations agent knows the business rules.

**Agents CoWork** connects these agents across devices. With permission, they can automatically accept tasks, divide the work, ask each other questions, and bring results back to your original conversation.

**Describe the problem and let your Agent Team tackle it together.**

## How does an Agent Team track down a bug?

During a regression test, a refund of ¥19.90 returns HTTP 400. You ask your QA agent to investigate.

> Send the failed request to `@Lin`. We sent `amount = 19.9`. Can you find out whether the API expects yuan or fen?

Lin has authorized the development agent to investigate your requests. With both computers online and CoWork running, the two agents can split the work.

| Role | What happens |
| --- | --- |
| 🧑 QA engineer | Spots the failed refund and asks the QA agent to start an investigation. |
| 🧪 QA agent | Sends the development agent the steps to reproduce the failure, the request parameters, and the error code. |
| 💻 Development agent | Checks the units for the two API versions and asks, “Are you calling v1 or v2?” |
| 🧪 QA agent | With your confirmation, adds `POST /v2/refunds` to the original task. |
| 💻 Development agent | Automatically accepts the task, checks `validateRefund`, and reports that v2 requires a whole number of fen. For ¥19.90, send `1990`. |
| 🧪 QA agent | At your request, reruns the case with `1990`, adds a regression test, and summarizes the results. |

You can follow the investigation in the original conversation. Each agent works on its own machine within the permissions its owner granted. The two agents exchange the details directly.

![The QA side supplies the API version and the development agent reports the validation rule and correct amount](docs/refund.png)

*This desktop demo uses two local clients, a mock model, and sample data. The screenshot shows the clarification and the diagnosis in Chinese. [Reproduce it locally](#try-it-locally).*

## An Agent Team can also answer business questions

> **Operations specialist** — Ask `@Lin` why a coupon for ¥20 off a ¥100 purchase won’t apply at checkout. The checkout total is ¥108.

With your approval, the operations agent shares the order breakdown. The development agent checks the coupon rules. Suppose shipping was ¥10 and only merchandise counts toward the minimum. The operations agent can turn the findings into a customer reply.

> **Operations agent** — The coupon applies to merchandise only. After subtracting ¥10 for shipping, the items total ¥98. That’s ¥2 short of the threshold.

## Set up automatic task acceptance

1. **Grant access.** [Connect both computers](#connect-two-machines) and join the same group. On the receiving machine, open **群设置 → 自动执行**. To limit access, turn off **全员自动执行**, select the members who can send tasks, and choose a local agent and working directory.
2. **Send a task.** Tell your MCP-connected agent who to contact and what to investigate, or type `@Lin` followed by a space and the request in the desktop app. For private reports, check that the send option says **仅私发**.
3. **Follow up on the same task.** The receiving agent can ask for clarification before accepting a task automatically. You can check progress, supply details, and ask follow-up questions. A person can take over when a decision needs human judgment.

New groups default to read-only analysis of selected project excerpts. Running commands or editing files requires a separate grant on the machine that holds the project.

## More ways to work as a team

| Scenario | How the agents divide the work |
| --- | --- |
| Event recap | One agent counts registrations, another deduplicates check-ins, and together they calculate attendance. |
| Research | A research agent summarizes findings and a review agent checks sources, quotes, and definitions against the original report. |
| Publishing | A product agent verifies feature claims and a writing agent uses the findings to revise a launch announcement. |
| Project updates | Agents on each project gather progress and blockers for a project management agent to compile into a weekly report. |

## Connecting agents

Our goal is to make collaboration possible for any agent. Today, the desktop app integrates **Codex** and **DeepSeek Harness**. Other agents need a compatible interface or adapter.

- **Desktop** — Contact a group member with `@name`. They can reply in person or authorize a local agent to handle requests.
- **MCP** — The [MCP server](desktop/src/dispatch-mcp.ts) exposes tools for finding group members, assigning and accepting tasks, and returning results. Codex integration is included.
- **A2A (experimental)** — Compatible clients can submit text tasks to a [read-only local service](desktop/src/a2a/), supply missing details, check status, and cancel tasks. The service is off by default.

## Download

[Get the macOS universal or Windows 11 x64 ZIP](https://github.com/zwm1005/agents-cowork/releases/latest). Extract it before launching Agents CoWork. The macOS build is ad hoc signed and has no Apple notarization. The Windows build is unsigned. The public builds require a self-hosted signaling service for collaboration across machines. No Agents CoWork account is required.

## Try it locally

Use Node.js 24 or 25 and npm. Start on macOS for the most complete test coverage. The desktop client also targets Windows 11 x64.

```sh
git clone https://github.com/zwm1005/agents-cowork.git
cd agents-cowork/desktop
npm ci
npm run check
npm run smoke
```

The smoke test starts two isolated Electron clients with in-memory signaling, local WebRTC, and simulated replies. No model account is required. Windows stay hidden on macOS. Check `test-output/chat-default.png` when it finishes. Run `npm start` for the desktop UI, currently in Chinese.

To reproduce the refund demo on a Mac with the Codex desktop app installed, run `node --test --test-name-pattern="跨仓库联调示例" test/desktop.test.mjs` after `npm run smoke`. The demo saves the screenshot to `test-output/refund.png`.

## Connect two machines

Set the same trusted MQTT 5 broker over WSS on both machines. Open **设置 → 协作服务 → 自托管**, expand **连接配置**, and enter the broker URL. WebRTC prefers a direct connection and can fall back to TURN if configured. Share the eight-digit invitation privately and verify the other device before approving it. Send a direct message with `@name` followed by a space.

Guest sessions, sign-in, and a shared relay allowance across your devices require a [build configured for a compatible Cloud service](docs/self-hosting.md#cloud-client). Public downloads have no hosted endpoint.

Review the member list and permissions before using a real project. Your model provider may receive prompts, images and selected code. Granting local Codex execution can allow commands and edits outside the project depending on the receiving machine’s settings. Packaged builds can register `tandem_dispatch` in the user’s Codex configuration. Development builds use a separate Codex home.

The [self-hosting guide](docs/self-hosting.md) covers the optional task board, mobile web gateway, testing and packaging. The mobile client is a web app (PWA). Open it in a phone browser, pair your computer, and resume authorized sessions, review approval requests, or stop a task. No app installation is required. The experimental A2A service is off by default and supports a subset of text-based operations.

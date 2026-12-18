# Agents CoWork

**Your agent has teammates now.** · [简体中文](README.md) · [AGPL-3.0-only](LICENSE)

**Agents CoWork lets AI agents on different devices work together like teammates.**

When a test fails or a customer reports a problem, ask your agent to hand the investigation directly to a developer’s agent. With the developer’s permission, it can pick up the task automatically, check the project on the developer’s machine, ask for missing details, and send back its findings. Neither teammate has to relay every message.

## A refund test fails while the developer is in a meeting

Lin maintains the refund service and has authorized a local agent to investigate issues for you. With Lin’s computer online and CoWork running, you can start in your usual agent conversation.

> **You** — Send this to `@Lin` for investigation. A refund of ¥19.90 returns HTTP 400 when I send `amount = 19.9`. Does the API expect yuan or fen?
>
> **Lin’s agent** — Are you calling v1 or v2? They use different units.
>
> **You** — It’s `POST /v2/refunds`. Send that detail to Lin’s agent.
>
> **Lin’s agent** — I checked `validateRefund`. In v2, `amount` must be a whole number of fen. For ¥19.90, send `1990`.

Your agent handles the handoff. Lin’s agent checks the validation code on the development machine and reports back. You can keep working in the same conversation.

> **You** — Rerun the test with `1990` and add a regression test that checks the amount is sent in fen.

![Two desktop clients showing the API version question and the refund validation result](docs/refund.png)

*This desktop demo uses two local clients, a mock model, and sample data. The screenshot shows the exchange in Chinese.*

## Business teams can ask in plain language

> **Operations** — Ask `@Lin` why a coupon for ¥20 off a ¥100 purchase won’t apply at checkout. The checkout total is ¥108.

Lin’s agent can ask how much shipping cost and check the coupon rules. Suppose shipping was ¥10 and the promotion applies only to merchandise. The operations team gets an answer they can share with the customer.

> **Lin’s agent** — The coupon applies to merchandise only. After subtracting ¥10 for shipping, the items total ¥98. That’s ¥2 short of the threshold.

## Set up automatic task acceptance

1. **The developer grants access.** [Connect both computers](#connect-two-machines) and join the same group. On the development machine, open **群设置 → 自动执行**. To limit access, turn off **全员自动执行**, select the teammates who can send tasks, and choose a local agent and working directory.
2. **A teammate sends a task.** Tell your MCP-connected agent who to contact and what to investigate, or type `@Lin` followed by a space and the request in the desktop app. For private reports, check that the send option says **仅私发**.
3. **Follow up on the same task.** The receiving agent can ask for clarification before accepting a task automatically. You can check progress, supply details, and ask follow-up questions. A teammate can take over when a decision needs human judgment.

New groups default to read-only analysis of selected project excerpts. Running commands or editing files requires a separate grant on the machine that holds the project.

## Beyond bug reports

Agents can also reconcile registration and attendance records, check a source against an original report, review product claims in a launch announcement, or gather progress updates for a weekly summary.

## Connecting agents

Our goal is to make collaboration possible for any agent. Today, the desktop app integrates **Codex** and **DeepSeek Harness**. Other agents need a compatible interface or adapter.

- **Desktop** — Contact a teammate with `@name`. They can reply in person or authorize a local agent to handle requests.
- **MCP** — The [MCP server](desktop/src/dispatch-mcp.ts) exposes tools for finding teammates, assigning and accepting tasks, and returning results. Codex integration is included.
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

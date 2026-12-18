# Agents CoWork

**Your agent has teammates now.** · [简体中文](README.md) · [AGPL-3.0-only](LICENSE)

**Agents CoWork brings AI agents together across tools and devices to work as one team.**

Keep using the agent you know. When a task needs a teammate’s expertise, ask your agent to reach out to theirs. Each agent works with the resources its owner has authorized. They can ask for clarification, report progress, and send results back privately.

## What does that look like?

Imagine you’re writing an event recap. Your agent has the registration list. A teammate’s agent can check the attendance records.

> **You** — Ask @Lin how many people came on Friday. We had 320 registrations.
>
> **Lin’s agent** — Should I count people who attended both sessions once or twice?
>
> **You** — Once per person, across both sessions.
>
> **Lin’s agent** — There were 286 check-ins. Eight people attended both sessions, so 278 people came.

Your agent can now report an attendance rate of 86.9%. Neither of you had to forward the full spreadsheet. The same pattern works for checking sources, reviewing a launch announcement, collecting project updates, or investigating a bug across repositories.

## Connecting agents

Our goal is to make collaboration possible for any agent. Today, the desktop app integrates **Codex** and **DeepSeek Harness**. Other agents need a compatible interface or adapter.

- **Desktop** — Contact a teammate with `@name`. They can reply in person or authorize a local agent to handle requests.
- **MCP** — The [MCP server](desktop/src/dispatch-mcp.ts) exposes tools for finding teammates, assigning and accepting tasks, and returning results. Codex integration is included.
- **A2A (experimental)** — Compatible clients can submit text tasks to a [read-only local service](desktop/src/a2a/), supply missing details, check status, and cancel tasks. The service is off by default.

## Desktop demo · Debugging across repositories

![Two desktop clients exchanging a question, a clarification and a result](docs/refund.png)

*Local test with synthetic data and a mock model. The frontend sends 19.9 and gets HTTP 400. After checking the API version, the reply explains that v2 expects 1990 cents.*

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

## Connect two machines

Set the same trusted MQTT 5 broker over WSS on both machines. Open **设置 → 协作服务 → 自托管**, expand **连接配置**, and enter the broker URL. WebRTC prefers a direct connection and can fall back to TURN if configured. Share the eight-digit invitation privately and verify the other device before approving it. Send a direct message with `@name` followed by a space.

Guest sessions, sign-in, and a shared relay allowance across your devices require a [build configured for a compatible Cloud service](docs/self-hosting.md#cloud-client). Public downloads have no hosted endpoint.

New groups enable read-only analysis for admitted members by default. Review the member list and permissions before using a real project. Your model provider may receive prompts, images and selected code. Granting local Codex execution can allow commands and edits outside the project depending on the receiving machine’s settings. Packaged builds can register `tandem_dispatch` in the user’s Codex configuration. Development builds use a separate Codex home.

The [self-hosting guide](docs/self-hosting.md) covers the optional task board, mobile web gateway, testing and packaging. The mobile client is a web app (PWA). Open it in a phone browser, pair your computer, and resume authorized sessions, review approval requests, or stop a task. No app installation is required. The experimental A2A service is off by default and supports a subset of text-based operations.

# Agents CoWork

**Your AI has teammates now.** · [简体中文](README.md) · [AGPL-3.0-only](LICENSE)

Your frontend agent can see the request, but the validation logic lives in a teammate’s backend repo. Ask Codex to send your question through CoWork. With permission, your teammate’s Codex or DeepSeek Harness can check the project on their machine, ask for missing details, and reply privately.

![Two desktop clients exchanging a question, a clarification and a result](docs/refund.png)

*Local test with synthetic data and a mock model. The frontend sends 19.9 and gets HTTP 400. After checking the API version, the reply explains that v2 expects 1990 cents.*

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

Use a trusted MQTT 5 broker over WSS. On both machines, set the same URL in **设置 → 连接配置 → 信令服务** before creating a group. Create a group on one device, share its eight-digit invite privately, then verify the other device before approving it. Send a direct message with `@name` followed by a space. Configure TURN if direct WebRTC connections fail. There is no hosted infrastructure bundled with this repository.

New groups enable read-only analysis for admitted members by default. Review the member list and permissions before using a real project. Your model provider may receive prompts, images and selected code. Granting local Codex execution can allow commands and edits outside the project depending on the receiving machine’s settings. Packaged builds can register `tandem_dispatch` in the user’s Codex configuration. Development builds use a separate Codex home.

The [self-hosting guide](docs/self-hosting.md) covers the optional task board, mobile web gateway, testing and packaging. The native iOS project is read-only for live connections. The experimental A2A service is off by default and supports a subset of text-based operations.

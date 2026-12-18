# 自托管 Agents CoWork

两台桌面电脑协作只需要双方都能访问的 MQTT 信令服务和可用的 WebRTC 网络。任务中心、手机网页和 A2A 可以分别启用。公开仓库不包含托管账号或任何云服务凭据。

[下载桌面端](https://github.com/zwm1005/agents-cowork/releases/latest)后，可以直接从第一节的设置表开始。当前公开版使用自托管服务，无需注册 Agents CoWork 账号。

## 1. 先验证桌面协作

在仓库根目录执行以下命令。完整桌面回归以 macOS 为主，验证环境使用 Node.js 25 和 Python 3.12。

```sh
cd desktop
npm ci
npm run check
npm run smoke
npm start
```

`npm run smoke` 用两个进程模拟不同电脑。真实跨机使用前，请准备一个受信任的 MQTT 5 服务，例如在团队私网部署 EMQX，开启 WebSocket 监听并使用受信任的 TLS 证书。也可以在反向代理终止 TLS，将 `/mqtt` 的 WebSocket 升级请求转发给内网 MQTT WebSocket 监听器。

| 设置 | 要求 |
| --- | --- |
| 信令 | 填写完整的 `wss://` 地址，例如 `wss://signal.example.org/mqtt`。默认 `wss://localhost:8084/mqtt` 仅指向本机，不会自动启动服务器。 |
| MQTT | 客户端使用 MQTT 5、临时客户端 ID 和 `tandem/v1/<摘要>/host`、`tandem/v1/<摘要>/join` 主题。允许这些主题的发布与订阅，支持 QoS 1。 |
| 访问控制 | 自托管模式不发送 MQTT 用户名和密码。请通过私网、VPN 或网络访问控制限制可用设备，不要对公网开放匿名 Broker。 |
| STUN / TURN | 默认值指向本机。跨网时按需配置你自己的服务，例如 `stun:rtc.example.org:3478` 和 `turn:rtc.example.org:3478`。中继账号、密码在各台电脑上填写，和 MQTT 登录相互独立。 |

1. 在两台电脑的「设置 → 协作服务」中选择「自托管」，展开「连接配置」，填写相同的信令地址并保存。如果已进入群，先暂离再改信令地址。用「一键诊断」查看连接。
2. 甲创建群聊，点击「成员 → 邀请新成员」，私下交给乙八位群码。乙填入昵称和群码，双方核对设备标识和核对码后由甲允许入群。
3. 确认成员状态已连通，先用 `@小林 你好` 测试私信。群码十分钟内有效，每群最多八人。
4. 在「群设置 → 自动执行」核对接收端的成员、助手和目录。新群默认只读分析，群的基础目录是应用创建的独立目录。需要查真实仓库时，由接收方给指定成员配置本机 Codex 或 DeepSeek Harness，并选择项目。
5. 先用只含示例文件的目录验证。模型调用消耗接收方额度。关闭授权可以停止后续自动处理，已完成的文件改动不会回滚。

## 2. 使用本机助手

`npm start` 采用独立的 `test-codex` 配置目录。要使用桌面端已有的 Codex 账号和配置，可以从 `desktop/` 自行打包安装。

```sh
# 在 macOS 构建通用应用，需要 Xcode 命令行工具、zip 和 unzip
npm run mac

# 构建 Windows 11 x64 目录及压缩包，归档脚本需要 zip 和 unzip
npm run win
```

输出在 `desktop/release/`。打包命令不会读取团队中继配置或下载令牌。macOS 归档仅做本地临时签名，Windows 未配置代码签名。请自行处理面向最终用户的签名和公证。

打包的应用会尝试修改 `$CODEX_HOME/config.toml`，默认在用户主目录的 `.codex` 下。MCP 服务仍叫 `tandem_dispatch`，保留已有工具名。首次配置后可新开 Codex 会话试用。

> 用 Agents CoWork 查看当前群的在线成员，先不要发消息。

> 用 Agents CoWork 给 @小林 发私信，请核对 README 里的启动步骤，不改文件。

可以用 `tandem_task` 按编号查询回执。能核对来源会话时，客户端会尝试提醒发起请求的 Codex 会话。收到的回复只作为外部数据使用。

## 3. 可选的群任务中心

后台由 Python 3.12 标准库和 SQLite 实现。一个实例对应一个群和一台群主设备。保留整个 [backend](../backend/) 目录，包括网页和规则文件。

1. 在群主客户端查看左下角的八位设备编号。悬停在左侧群名上可看到群 ID 前八位。按小写十六进制填写群前缀。新群的默认协议项目标识为 `orders-demo`，和电脑上的仓库目录相互独立。
2. 用安全随机数生成 32 字节群主令牌，转为 64 位小写十六进制字符串。群主设备保存字符串原文，后台的 `TANDEM_DIGEST` 保存该字符串的 UTF-8 字节的 SHA-256 十六进制摘要。不要把令牌提交到仓库。
3. 设置以下环境变量，以可写且独占的目录作为 `STATE_DIRECTORY`。启动 `python3 backend/server.py`，只监听 `127.0.0.1:9466`。参考 [systemd](../backend/tandem-admin.service)、[Nginx 限流](../backend/tandem-limits.conf)和[路由配置](../backend/tandem-location.conf)提供 HTTPS 入口。

| 变量 | 示例或说明 |
| --- | --- |
| `TANDEM_ORIGIN` | `https://tasks.example.org`，不带路径 |
| `TANDEM_OWNER` | 群主设备编号，八位大写十六进制 |
| `TANDEM_ROOM` | 群 ID 前缀或完整 ID，8 到 32 位小写十六进制 |
| `TANDEM_PROJECT` | `orders-demo` |
| `TANDEM_DIGEST` | 群主令牌的 SHA-256 摘要 |
| `STATE_DIRECTORY` | 存放数据库的私有目录，systemd 示例会自动创建 |

4. 群主在应用用户数据目录中创建 `tandem-admin.json`，仅允许当前用户读写（Unix 文件权限 0600）。将下面的示例值替换为本群配置。此文件由主进程读取，不能放入网站静态目录。
5. 为成员客户端把 [services.ts](../desktop/src/services.ts) 的 `tasks` 改为同一 HTTPS 基址（保留末尾的 `/tandem/`）并重新构建。留空时不会连接默认的任务服务器。群主重新启动客户端，成员同步后即可在任务中心查看公开任务。

```json
{
  "base": "https://tasks.example.org/tandem/",
  "token": "<群主令牌原文>",
  "owner": "<群主设备编号>",
  "project": "orders-demo",
  "room": "<小写群 ID 前缀>"
}
```

群管理可同步群消息正文、成员和部分私信状态。公开派单会单独提交任务正文和负责人。仅私发的正文、截图和回复不会自动归档到群管理后台。

## 4. 手机端（H5 / PWA）

用户直接在手机浏览器中访问站点，也可以把网页添加到主屏幕。无需安装手机 App。此功能需要自己部署网关和兼容的 OAuth 身份服务。仓库包含网关代码，不包含身份提供方。手机授权与群任务、桌面助手执行权限分开。

- 在 [services.ts](../desktop/src/services.ts) 把 `mobile` 设为 `https://mobile.example.org/cowork/`，重新构建桌面应用。默认保留域名会禁用连接。桌面端出站连接同一站点的 `/cowork/tunnel`。
- 在 `desktop/` 运行 `npm run pwa:build`。网页图标随 [PWA 源码](../desktop/src/pwa/icons/) 提供，静态站点输出到仓库根目录的 `.build/pwa/web/cowork/`。
- Python 3.12 环境安装 [网关依赖](../desktop/pwa-server/requirements-wss.txt)。设置 `COWORK_ORIGIN=https://mobile.example.org`，并在 `CREDENTIALS_DIRECTORY` 指向的受限目录中提供 `gateway.json`，字段为 `clientId` 和 `clientSecret`。前者必须为 `agents-cowork-h5`，后者由身份服务生成。
- 运行 `python3 desktop/pwa-server/gateway.py`。按 [Nginx 示例](../desktop/pwa-server/nginx-cowork.conf) 配置同源 HTTPS、静态文件和 WebSocket。将身份服务的 `/oauth2/` 路径发布到相同来源。HTTP 和 WebSocket 后端只监听本机的 8119 和 8120 端口。
- OAuth 服务需要授权码和 PKCE、刷新、内省、撤销以及 JWKS。回调为 `/cowork/callback`。网关校验 RS256、同源签发者、受众 `agents-cowork-api`、应用 `agents-cowork`、客户端 ID、数字用户 ID 以及 `cowork.read` 和 `cowork.execute`。对接前核对 [gateway.py 的 verify 函数](../desktop/pwa-server/gateway.py)。
- 保持电脑唤醒并运行应用。手机配对时核对两端短码，再按设备与工作区授权。先在无敏感内容的测试工作区验证。

<a id="cloud-client"></a>

## 5. 接入托管服务的客户端构建

仅在已有兼容的 Agents CoWork Cloud 服务时使用。打包前将 `ACW_CLOUD_ORIGIN` 设置为服务的 HTTPS 根地址，再执行第二节的打包命令。地址不能包含路径、账号、查询参数或尾部斜杠。开发模式可以用 `ACW_CLOUD` 指定测试服务，该变量不会写入安装包。

预设了服务地址的新安装在建群或入群时自动申请访客会话，优先使用 WebRTC 直连。服务端可用且有可用额度时，直连失败会自动尝试 TURN 中继。登录同一账号可以共享中继额度，换设备后仍需分别确认入群和本机执行权限。已有自托管配置不会自动切换。

公开安装包未预设托管地址。普通 MQTT 服务请按第一节配置。

## 6. 开发验证

```sh
# 从仓库根目录运行
python3 -m unittest discover -s backend
python3 -m pip install -r desktop/pwa-server/requirements-wss.txt
python3 -m unittest discover -s desktop/pwa-server

cd desktop
npm test
npm run pwa:test
```

完整回归包含 Electron、Google Chrome、Codex CLI 和部分平台专用测试。建议在安装了 Google Chrome、Codex 和 DeepSeek Harness 的 Mac 上运行。真实 MQTT、TURN 用例需要单独配置，普通测试不会启用。可用 `npm run smoke` 先验证基本通信。

如部署修改版，请为远程使用者提供与部署版本匹配的相应源码。更新 [桌面和手机的源码链接](../desktop/src/services.ts)、[后台网页链接](../backend/web/index.html)以及[打包说明](../desktop/scripts/build.mjs)，并保留 [AGPL 许可文本](../LICENSE)。

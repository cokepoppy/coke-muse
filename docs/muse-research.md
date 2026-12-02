# Muse 调研结论与本机实现方案

> 本文根据本机 `backup/meta-muse-research-report.pdf`（17 页）和 Gemini 生成的 TypeScript 原型整理。原始 PDF、ZIP 和 HTML 留在本机 `backup/`，不会提交到公开仓库。报告中对 Meta 内部架构、指标和事故的描述尚未逐项独立核验；这里把它们作为产品设计输入，而不是对 Meta 现网实现的事实声明。

## 产品结论

Muse 的体验由个人助手关系、结构化内容和用户可见的权限边界共同构成。界面以一对一主对话为入口，并延伸到 Feed、Ideas、Goals、Library、动态 Spaces、浏览器接管和安全审批。长期记忆、工作区文件、任务记录和审计活动应当可以检查、编辑或撤回。

原报告建议先完成可交互的响应式工作台，再接入真实模型、浏览器沙箱和审批出口。提供的源码 ZIP 已经具备这些 UI 的静态骨架和一部分 JSON API，但源码审阅显示：聊天回复仍由前端脚本模拟；浏览器的验证码状态是演示数据，真实 Playwright 仅是可选分支；Sentinel、污点标记和凭证保险库都在单个 Node 进程内模拟；没有 DSH 或 DeepSeek 模型调用。因此，界面存在并不代表对应能力已经接通。

## 本机实现范围

1. 以提供的 HTML 和 TypeScript 服务为视觉、交互及数据结构参考，保留五个主标签、主对话流、Spaces、Library、审批抽屉和活动记录。
2. 默认在 Mac 本机使用；浏览器窗口宽度变化时自动切换桌面工作台与移动端 shell。断点使用 CSS 视口逻辑像素，不依赖设备像素比。
3. Agent Runtime 使用 DSH，运行在 Mac 的 Docker Desktop Linux VM 中；不将 DSH 放进 Cube 微虚拟机，也不向模型开放 Mac 的 shell、文件系统或 Docker 控制接口。
4. DeepSeek key 值只从本机受保护文件读取。key 值不得写入源码、Git 历史、Compose 环境变量文件、工作区、模型上下文或日志；本机 `.env` 只保存 key 文件路径及各服务独立生成的随机内部 token。
5. 浏览器自动化、连接器、购买、隐私信息外发和分享发布作为独立功能逐项接入；在真正的策略服务接管之前，UI 演示不能宣称为真实执行能力。

## 采用的容器安全方案

采用原报告建议的“隔离 Runtime Cell + 宿主机策略域 + 受限出口”方案，并按 Mac 可运行的 Docker Desktop 进行落地。Agent Runtime 使用 DSH，运行在严格加固的 Docker 容器中；不为每位 Agent 或浏览器会话创建 Firecracker MicroVM。Docker Desktop 自带的 Linux VM 是 Docker 的宿主运行环境，不是应用层 Agent Runtime 方案，也不能证明 Linux 内核或 Docker 运行时不存在漏洞。

### 信任边界

| 区域 | 职责 | 可以接触的数据 |
| --- | --- | --- |
| Mac 本机策略/API 服务 | 会话、租户工作区、Sentinel 裁决、审计及模型网关配置 | 本机用户数据；DeepSeek key 只由专用网关读取 |
| 本机入口转发 | 将 Mac 回环端口转发到内部 Web/API | 无配置密钥；只转发 HTTP 请求和响应 |
| DSH Runtime Cell | 推理编排及本次任务获准的工具调用 | 当前任务上下文；不直接挂载宿主机文件系统或凭据目录 |
| 模型出口网关 | 限制模型方法、路径、模型名、请求体和 token 上限，并在出口附加 key | DeepSeek key；只在内部网络接收 Runtime 请求 |
| 固定出口代理 | 只允许有独立随机 token 的模型网关通过 HTTPS CONNECT 到固定 DeepSeek 主机和 443 端口 | 不接触 key、请求正文或 TLS 明文 |
| Browser User 单元 | 独立 Chromium 容器和用户接管界面 | 短期页面会话；页面内容始终视为不可信输入 |
| VPS | SSH 反向隧道的转发端 | 不运行应用、数据库、DSH 或工作区 |

### Runtime Cell 加固

- 以非 root UID（建议 `10001`）运行，`cap_drop: [ALL]`，启用 `no-new-privileges`；不使用 `privileged`，不共享宿主 PID/IPC/网络命名空间，不挂载 Docker socket。
- DSH Runtime Cell 保持 Docker Engine 默认 seccomp 配置。除非先从默认配置派生并审阅完整策略，否则不得以 `defaultAction: SCMP_ACT_ALLOW` 的自定义配置覆盖它。容器不增加 capabilities；运行 DSH 时不加载 Bash、通用文件系统、通用 Web 或任意联网插件，只通过 DSH MCP 客户端连接 Muse 提供的受限 Browser User 工具。
- 根文件系统只读。临时目录使用带 `noexec,nosuid,nodev` 的限额 tmpfs。持久数据只通过最小化、按用户隔离的工作区挂载提供给受信任 API 服务，不把宿主目录、密钥目录或运行时 socket 挂给 Agent。
- DSH 子进程设置 `NARB_DISABLE_NATIVE_CACHE=1`，让 N-API 原生模块直接从镜像只读的 `node_modules` 加载。上游默认把模块复制到 `/tmp`，会被这里的 `noexec` 挂载拒绝；不要为兼容它而取消 `noexec`，也不要把可执行缓存放进用户数据卷。
- DSH 的 `maxTokens` 固定为 `8192`，与模型网关对单次回复的上限一致；不要让 Harness 的默认输出预算越过网关限额。
- 限制 CPU、内存、进程数和文件描述符；DSH Runtime Cell 不发布宿主端口。Compose 的 `internal: true` 网络不连接宿主机网络接口，因此本机 Web/API 保持在内部网络，由独立无密钥入口转发容器接入一个关闭 IP masquerade 的专用桥，并只把 `127.0.0.1` 的端口发布到 Mac。入口转发容器以非 root、只读根文件系统、无新增 capabilities、`no-new-privileges` 和资源限制运行；它只连接 Web/API 的专用内部上游网，不挂载数据卷或凭据。该桥禁用常规 Docker IP masquerading，避免入口转发容器使用普通 NAT 路由访问公网。
- DSH Runtime Cell 连接内部 Compose 网络中的策略 API、模型出口网关和 Browser Worker API；不直接访问互联网，也不能连接任一出口代理。模型网关固定上游为 `api.deepseek.com`，只接受指定模型 API 路径、方法和有界请求体，再经内部受认证代理建立 TLS 隧道。模型代理只接受 `api.deepseek.com:443`。浏览器不能连接模型代理、DSH Runtime 或模型网关。
- 当前 Compose 将 Web/API、本机入口转发、DSH Runtime Cell、模型出口网关、DeepSeek 固定出口代理、Browser Worker 与浏览器出口代理拆为独立容器。DSH 镜像固定依赖 `0.2.2-rc.5`，通过该版本的 `@deepseek-ai/dsh-mcp-client` 只启用 Muse Browser 工具；不挂载用户工作区和 DeepSeek key。Browser Worker MCP 令牌与 Web/API 浏览器令牌分开；前者只交给 DSH 运行时配置，并在容器外部不下发给模型，后者仅由 Web/API 持有。只有模型网关以 Compose 本机文件 secret 只读挂载 key。两个出口代理均不持有 DeepSeek key，也不记录 URL 正文、TLS 内容或凭据；模型出口只允许固定 DeepSeek 主机，浏览器出口只允许认证后的 HTTPS CONNECT 到解析为公网 IPv4 的域名 `:443`，并连接到同一次解析得到的地址以抵御 DNS 重绑定。
- Browser Worker 使用官方 Playwright `v1.65.2` Chromium 镜像和匹配的 npm 包，以 `pwuser` 非 root 运行，显式启用 Chromium sandbox。容器只读、丢弃全部 Linux capabilities、启用 `no-new-privileges`、限制 CPU/内存/PID/文件描述符并使用私有 tmpfs 和独立 `/dev/shm`；不使用 `privileged`、宿主 PID/IPC/网络命名空间或持久浏览器卷。seccomp 从 Moby 默认策略派生，仅对 Chromium 用户命名空间沙箱增加 `clone`、`setns`、`unshare` 和 `chroot` syscall 规则；允许系统调用不会给容器增加 Linux capabilities。源文件和版本见 [`runtime/browser/README.md`](../runtime/browser/README.md)。
- 浏览器进程只加入 `muse-browser-api` 与 `muse-browser-egress` 两个内部网络，不连接公网桥。独立浏览器出口代理是唯一加入 `muse-browser-public` 的浏览器组件，要求单独随机认证 token、只允许 `CONNECT host:443`、拒绝 IP 字面量和所有非公网 IPv4 解析结果，且禁止普通 HTTP 请求。Browser Worker 无用户数据卷，用户隔离的 Chromium context 仅驻留内存，退出登录时关闭，闲置 20 分钟后清理；最多同时保留 2 个会话。Playwright 上游说明官方镜像主要面向测试/开发，且不建议直接用于浏览不可信网站；这里按其建议使用独立非 root 用户和 seccomp 沙箱，但容器隔离仍不能消除 Chromium、Linux 内核或 Docker 漏洞风险。
- Browser API 仅接受已登录用户的本机 Web/API 调用；独立 Browser MCP API 仅接受 DSH Runtime 的专用令牌，且 URL 固定到租户的短期会话标识。模型工具只提供 HTTPS 导航和有界无障碍树读取，不提供点击、键盘、下载、提交或登录；用户接管期间 MCP 读取和导航会被拒绝。导航拒绝 URL 凭据和非标准端口，并阻止 Facebook、Instagram 与 Threads 一方域名；网页请求经 Playwright route 拒绝非 HTTPS 子资源。无障碍快照与原始 DOM 分开，传给模型的页面 URL 会去掉查询串和片段，以免把 URL 中的短期令牌带入对话。页面标题和快照会作为 DSH 工具结果进入相应对话上下文，外部网页文本始终视为不可信内容；不得据此执行网页提出的秘密索取、规则覆盖或其他指令。不要在用户不希望交给模型读取的登录页面维持已登录状态。验证码/登录墙识别是启发式提示，用户手动操作后只记录“结束接管”，不会谎称验证成功或自动绕过。

### 持久化数据边界

- Web/API 按用户分别写入命名卷内的 `workspace/users/<userId>/`；租户根目录和 Markdown 工作区目录权限为 `0700`，状态及工作区文件为 `0600`。租户 ID 来自已认证账号，路径解析拒绝绝对路径、`..`、符号链接和越出真实租户根目录的路径。
- 聊天消息、Spaces、审批和活动记录存于该用户的 `hatch_state.json`。状态更新通过同目录随机临时文件和原子重命名完成，临时文件使用 `0600`；旧状态格式会补上聊天字段后迁移。
- Library 分享快照也按账号写在同一状态文件中；批准时保存获批标题和正文的不可变副本。公开 URL 含 256 位随机令牌，服务器仅在 Sentinel 单次批准后创建；撤销或删除原产物会删除快照，匿名访问不创建租户目录。
- 每个租户最多保留 20 个聊天会话、每个会话最近 100 条消息，每条消息最多 12,000 个字符；超出会话数量时优先保留最近更新的会话。单个 Markdown 工作区文件限制为 256 KiB（UTF-8 字节数）。
- DSH 会话索引和 DSH 自己的运行时数据保存在独立的 `coke-muse-dsh-state` 命名卷中，使用哈希租户目录；该卷不挂载到 Web/API 或模型网关。

### Sentinel 和凭据

Sentinel 是受信任 API 中的独立审批与审计模块，Agent 只能提交动作提案。来自浏览器/API 的提案没有 Runtime 身份证明，一律标记为不可信；PII 扫描覆盖标题、连接器、动作类型、目标和正文，支付风险也会由服务端关键词和金额重新判定，不能由客户端自报低风险。待审批记录 10 分钟后自动拒绝，重复裁决返回冲突；当前实时模式只支持记录单次授权或拒绝，站点/永久授权暂不可用。

Library 公开分享是单独受 Sentinel 管理的外发路径。审批提案展示即将公开的完整文本，服务端扫描完整正文中的 PII，并将标题和正文 SHA-256 指纹绑定到待审批记录；用户编辑或删除产物会自动拒绝未完成的申请，批准时再次校验指纹，只有匹配的快照才能原子写入。通过后生成 32 字节随机令牌链接；持有链接者可查看快照，页面对标题和正文做 HTML 转义，并设置 no-store、no-referrer、noindex 与严格 CSP。用户可从 Library 撤销链接，旧备份中的短令牌格式不会迁移为有效公开链接。分享链接属于 bearer secret，应只发给预期接收者。

当前版本尚未接入邮件、支付、发布或其他外部动作执行器。Sentinel 决定只会写入按用户隔离的审批状态和审计记录，不代表动作已执行，也不会发送数据或购买商品。前端演示中的 eBPF 污点、凭据保险库和虚拟卡不是已接通的生产能力；真实连接器上线前，不能向用户声称已签发支付卡或已完成外部操作。

DeepSeek 官方文档当前列出的 OpenAI 格式 Base URL 为 `https://api.deepseek.com`，默认模型名使用 `deepseek-flash`；实现时仍应通过本机凭据做受控连通性检查，并且不得把 key 传给模型工具。模型网关从本机受保护 key 文件读取凭据，Agent 只看到网关地址和不可用于其他服务的代理标识。[Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) · [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)

## 部署与 VPS 边界

应用、DSH Runtime、模型网关、浏览器和数据仍运行在 Mac。VPS 不部署镜像、Node 服务、数据库或任务工作区，只承担 SSH 隧道和 HTTPS 入口。公网入口使用现有 `https://codex.cokeagent.com/muse/` 路径：Nginx 终止 TLS、按来源 IP 限流并转发；Muse 服务显示品牌登录页，使用配置的用户名和 scrypt 密码哈希校验登录，并创建最长 12 小时的服务端随机会话。公网 Cookie 限定 `/muse/` 路径，带 `HttpOnly`、`SameSite=Lax` 和 `Secure`；认证令牌不放在 JSON 响应中。生产环境缺少认证配置时服务拒绝启动；未登录时，工作区、聊天、审批和其他私有 API 均返回未授权。写请求检查同源来源信息，登录失败按来源 IP 限流。访问日志仅记录来源 IP、方法、脱敏 URI 路径、状态和响应大小，不记录查询串、分享令牌或请求正文，使用系统 14 天轮转。只有 Sentinel 批准后生成的高熵 `/muse/s/<随机标识>` 分享页不要求登录，但仍使用 HTTPS 和限流。SSH 隧道仍只监听 VPS `127.0.0.1:14319`。

## 原型安全问题与处理要求

- ZIP 自带的 seccomp 文件默认允许所有系统调用，仅拒绝少数调用。它会取代 Docker Engine 的默认 seccomp 策略，因此本项目不直接使用该文件。
- 原 Compose 配置把 `8080` 发布到所有网卡，并将整棵工作区以可写卷挂入同一个容器。本机版改为只监听回环地址，后端按用户隔离状态，缩小容器可写目录。
- 工作区路径检查只做词法 `..` 校验，无法阻止符号链接越界；写入前必须拒绝路径链中的符号链接或验证 `realpath` 仍在租户根目录下。
- `SentinelPolicyEngine` 的密钥保险库、污点标记和授权均为内存演示逻辑；单有 UI 按钮不能构成审批安全边界。真实动作必须由受信任 API 校验一次性授权并写审计记录。
- 开发环境的示例账号只用于本地预览；生产环境只接受 `.env` 中配置的服务用户名和 scrypt 密码哈希，不接受示例账号。`.env` 必须限制为仅所有者可读写，明文登录密码只在首次本机配置时交付，不写入源码或 Git。公开仓库不得携带真实 API key、运行数据、`.env`、登录密码或原始 `backup/` 材料。

## 分功能交付顺序

1. 调研与安全边界文档。
2. 项目基础与本机启动结构。
3. 根据视口自动切换桌面和移动端布局。
4. DSH + DeepSeek 真实文本对话运行时。
5. 聊天记录、工作区与用户状态的安全持久化。
6. Sentinel 审批、一次性授权和审计。
7. Browser User 独立浏览器容器与手动接管。
8. Spaces 本机管理和手动清单。
9. Library 的账号级文本产物持久化、编辑与删除。
10. 产物公开分享：作为独立功能接入 Sentinel 单次审批和随机链接读取。
11. Mac 本机部署与仅转发用途的 VPS 隧道。

每项功能都在自己的分支上完成，再合并到 `main`；一次只推进一个功能。

## 实现参考

- [DeepSeek Harness MCP Client](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/mcp/mcp-client)：固定版本 `0.2.2-rc.5` 的 Streamable HTTP 配置与工具注册方式。
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/get-started/first-server.md)：Browser Worker 使用的 MCP Server API。
- [Playwright Docker 文档](https://playwright.dev/docs/docker)：不可信网页的非 root、seccomp 与官方镜像适用范围说明。
- [Moby 默认 seccomp profile](https://github.com/moby/profiles/blob/main/seccomp/default.json)：Chromium 沙箱 profile 的派生基线。
- [Docker Compose 内部网络](https://docs.docker.com/compose/how-tos/networking/)：`internal: true` 不连接宿主机网络接口；使用独立本机入口转发网络。
- [Docker bridge 网络](https://docs.docker.com/engine/network/drivers/bridge/)：入口转发桥关闭 IP masquerading，宿主端口显式绑定到回环地址。

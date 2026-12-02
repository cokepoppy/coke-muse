# Muse 调研结论与本机实现方案

> 本文根据本机 `backup/meta-muse-research-report.pdf`（17 页）和 Gemini 生成的 TypeScript 原型整理。原始 PDF、ZIP 和 HTML 留在本机 `backup/`，不会提交到公开仓库。报告中对 Meta 内部架构、指标和事故的描述尚未逐项独立核验；这里把它们作为产品设计输入，而不是对 Meta 现网实现的事实声明。

## 产品结论

Muse 的体验由个人助手关系、结构化内容和用户可见的权限边界共同构成。界面以一对一主对话为入口，并延伸到 Feed、Ideas、Goals、Library、动态 Spaces、浏览器接管和安全审批。长期记忆、工作区文件、任务记录和审计活动应当可以检查、编辑或撤回。

原报告建议先完成可交互的响应式工作台，再接入真实模型、浏览器沙箱和审批出口。提供的源码 ZIP 已经具备这些 UI 的静态骨架和一部分 JSON API，但源码审阅显示：聊天回复仍由前端脚本模拟；浏览器的验证码状态是演示数据，真实 Playwright 仅是可选分支；Sentinel、污点标记和凭证保险库都在单个 Node 进程内模拟；没有 DSH 或 DeepSeek 模型调用。因此，界面存在并不代表对应能力已经接通。

## 本机实现范围

1. 以提供的 HTML 和 TypeScript 服务为视觉、交互及数据结构参考，保留五个主标签、主对话流、Spaces、Library、审批抽屉和活动记录。
2. 默认在 Mac 本机使用；浏览器窗口宽度变化时自动切换桌面工作台与移动端 shell。断点使用 CSS 视口逻辑像素，不依赖设备像素比。
3. Agent Runtime 使用 DSH，运行在 Mac 的 Docker Desktop Linux VM 中；不将 DSH 放进 Cube 微虚拟机，也不向模型开放 Mac 的 shell、文件系统或 Docker 控制接口。
4. DeepSeek key 值只从本机受保护文件读取。key 值不得写入源码、Git 历史、Compose 环境变量文件、工作区、模型上下文或日志；本机 `.env` 只保存 key 文件路径及三个随机内部服务 token。
5. 浏览器自动化、连接器、购买、隐私信息外发和分享发布作为独立功能逐项接入；在真正的策略服务接管之前，UI 演示不能宣称为真实执行能力。

## 采用的容器安全方案

采用原报告建议的“隔离 Runtime Cell + 宿主机策略域 + 受限出口”方案，并按 Mac 可运行的 Docker Desktop 进行落地。Docker Desktop 自带的 Linux VM 是额外隔离边界；它不能证明 Linux 内核或 Docker 运行时不存在漏洞。

### 信任边界

| 区域 | 职责 | 可以接触的数据 |
| --- | --- | --- |
| Mac 本机策略/API 服务 | 会话、租户工作区、Sentinel 裁决、审计及模型网关配置 | 本机用户数据；DeepSeek key 只由专用网关读取 |
| DSH Runtime Cell | 推理编排及本次任务获准的工具调用 | 当前任务上下文；不直接挂载宿主机文件系统或凭据目录 |
| 模型出口网关 | 限制模型方法、路径、模型名、请求体和 token 上限，并在出口附加 key | DeepSeek key；只在内部网络接收 Runtime 请求 |
| 固定出口代理 | 只允许有独立随机 token 的模型网关通过 HTTPS CONNECT 到固定 DeepSeek 主机和 443 端口 | 不接触 key、请求正文或 TLS 明文 |
| 浏览器执行单元 | 后续接入的 Chromium 与用户接管 | 单任务浏览器会话；页面内容始终视为不可信输入 |
| VPS | SSH 反向隧道的转发端 | 不运行应用、数据库、DSH 或工作区 |

### Runtime Cell 加固

- 以非 root UID（建议 `10001`）运行，`cap_drop: [ALL]`，启用 `no-new-privileges`；不使用 `privileged`，不共享宿主 PID/IPC/网络命名空间，不挂载 Docker socket。
- 保持 Docker Engine 的默认 seccomp 配置；除非先从默认配置派生并验证完整策略，否则不得用 `defaultAction: SCMP_ACT_ALLOW` 的自定义配置覆盖它。容器不增加 capabilities；运行 DSH 时也不向 Agent 加载 Bash、通用文件系统或任意联网插件。
- 根文件系统只读。临时目录使用带 `noexec,nosuid,nodev` 的限额 tmpfs。持久数据只通过最小化、按用户隔离的工作区挂载提供给受信任 API 服务，不把宿主目录、密钥目录或运行时 socket 挂给 Agent。
- 限制 CPU、内存、进程数和文件描述符；运行时容器不发布宿主端口。唯一面向本机浏览器的 Web/API 端口绑定到 `127.0.0.1`。
- DSH Runtime Cell 只连接内部 Compose 网络中的策略 API 和模型出口网关；不直接访问互联网，也不能连接出口代理。模型网关固定上游为 `api.deepseek.com`，只接受指定模型 API 路径、方法和有界请求体，再经内部受认证代理建立 TLS 隧道。代理只接受 `api.deepseek.com:443`，DNS 解析后拒绝非公网 IPv4 地址；出口代理容器是唯一连接公网桥接网络的服务。
- 当前实现把 Web/API、DSH Runtime Cell、模型出口网关和固定出口代理拆为独立容器。Runtime 镜像固定 DSH 依赖版本 `0.2.2-rc.5`；该版本只接通文本对话，不挂载用户工作区和 DeepSeek key。只有模型网关使用 Compose 本机文件 secret 只读挂载 key；出口代理没有 API key，服务日志也不记录请求正文、上游响应正文或凭据。
- 任何未来浏览器或连接器出网都必须单独经过域名、解析 IP、方法与路径策略；禁止回环、私网、链路本地和云元数据地址，避免 DNS 重绑定。页面只向 Agent 暴露精简的 Accessibility Tree，不执行页面提供的任意 JavaScript。

### 持久化数据边界

- Web/API 按用户分别写入命名卷内的 `workspace/users/<userId>/`；租户根目录和 Markdown 工作区目录权限为 `0700`，状态及工作区文件为 `0600`。租户 ID 来自已认证账号，路径解析拒绝绝对路径、`..`、符号链接和越出真实租户根目录的路径。
- 聊天消息、Spaces、审批和活动记录存于该用户的 `hatch_state.json`。状态更新通过同目录随机临时文件和原子重命名完成，临时文件使用 `0600`；旧状态格式会补上聊天字段后迁移。
- 每个租户最多保留 20 个聊天会话、每个会话最近 100 条消息，每条消息最多 12,000 个字符；超出会话数量时优先保留最近更新的会话。单个 Markdown 工作区文件限制为 256 KiB（UTF-8 字节数）。
- DSH 会话索引和 DSH 自己的运行时数据保存在独立的 `coke-muse-dsh-state` 命名卷中，使用哈希租户目录；该卷不挂载到 Web/API 或模型网关。

### Sentinel 和凭据

Sentinel 是受信任 API 中的独立审批与审计模块，Agent 只能提交动作提案。来自浏览器/API 的提案没有 Runtime 身份证明，一律标记为不可信；PII 扫描覆盖标题、连接器、动作类型、目标和正文，支付风险也会由服务端关键词和金额重新判定，不能由客户端自报低风险。待审批记录 10 分钟后自动拒绝，重复裁决返回冲突；当前实时模式只支持记录单次授权或拒绝，站点/永久授权暂不可用。

当前版本尚未接入邮件、支付、发布或其他外部动作执行器。Sentinel 决定只会写入按用户隔离的审批状态和审计记录，不代表动作已执行，也不会发送数据或购买商品。前端演示中的 eBPF 污点、凭据保险库和虚拟卡不是已接通的生产能力；真实连接器上线前，不能向用户声称已签发支付卡或已完成外部操作。

DeepSeek 官方文档当前列出的 OpenAI 格式 Base URL 为 `https://api.deepseek.com`，默认模型名使用 `deepseek-flash`；实现时仍应通过本机凭据做受控连通性检查，并且不得把 key 传给模型工具。模型网关从本机受保护 key 文件读取凭据，Agent 只看到网关地址和不可用于其他服务的代理标识。[Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) · [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)

## 部署与 VPS 边界

应用与数据运行在 Mac。VPS 只保留 SSH 隧道监听端，不部署镜像、Node 服务、数据库或任务工作区。初始隧道绑定 VPS 的 `127.0.0.1`，不开放给公网；若以后需要公网入口，必须先加上明确的访问认证、速率限制和日志策略，不能直接暴露内置演示账号。

## 原型安全问题与处理要求

- ZIP 自带的 seccomp 文件默认允许所有系统调用，仅拒绝少数调用。它会取代 Docker Engine 的默认 seccomp 策略，因此本项目不直接使用该文件。
- 原 Compose 配置把 `8080` 发布到所有网卡，并将整棵工作区以可写卷挂入同一个容器。本机版改为只监听回环地址，后端按用户隔离状态，缩小容器可写目录。
- 工作区路径检查只做词法 `..` 校验，无法阻止符号链接越界；写入前必须拒绝路径链中的符号链接或验证 `realpath` 仍在租户根目录下。
- `SentinelPolicyEngine` 的密钥保险库、污点标记和授权均为内存演示逻辑；单有 UI 按钮不能构成审批安全边界。真实动作必须由受信任 API 校验一次性授权并写审计记录。
- 示例账号和页面内预填密码只适用于本机演示，不作为公开部署认证。公开仓库不得携带真实 API key、运行数据、`.env` 或原始 `backup/` 材料。

## 分功能交付顺序

1. 调研与安全边界文档。
2. 项目基础与本机启动结构。
3. 根据视口自动切换桌面和移动端布局。
4. DSH + DeepSeek 真实文本对话运行时。
5. 聊天记录、工作区与用户状态的安全持久化。
6. Sentinel 审批、一次性授权和审计。
7. Browser User 接管、Spaces、Library 和产物发布等独立能力。
8. Mac 本机部署与仅转发用途的 VPS 隧道。

每项功能都在自己的分支上完成，再合并到 `main`；一次只推进一个功能。

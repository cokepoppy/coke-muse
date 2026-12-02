# Coke Muse

基于 `backup/` 中的调研报告、TypeScript 原型和交互稿，在 Mac 上逐项实现的 Muse 风格个人智能体工作台。

项目采用本机优先部署：Web/API 服务只监听 Mac 本机回环地址；Agent Runtime 放在加固的 Docker 容器中；DeepSeek 凭据只从本机受保护文件读取。VPS 只用于 SSH 隧道转发，不承载应用、数据库或运行时。

调研结论、实现边界和容器安全方案见 [`docs/muse-research.md`](docs/muse-research.md)。

## 本机运行

首次启动前，用本机受保护的 DeepSeek key 文件配置 `.env`。脚本只检查文件权限并记录文件路径，不读取或复制 key 值；`.env` 以当前用户可读写的权限创建，并由 Git 与 Docker build context 排除：

```sh
npm run configure:local -- "/absolute/path/to/protected/deepseek-key"
```

Docker Desktop 启动后，在项目根目录运行：

```sh
docker compose up --build -d
```

然后打开 <http://127.0.0.1:8080/>。Web/API 端口只发布到 Mac 本机回环地址。DSH Runtime Cell、模型出口网关和固定出口代理分别运行在加固容器中：Runtime 没有宿主目录、密钥文件、Docker socket 或直接互联网出口，通用终端、文件、网页和子 Agent 工具均关闭；模型网关只代理 DeepSeek 的 `/models` 与 `/chat/completions` 并读取 key；专用出口代理只允许模型网关隧道连接 `api.deepseek.com:443`。只有出口代理连接公网桥接网，各容器使用非 root 用户、只读根文件系统、Docker 默认 seccomp、无新增 capabilities、无特权提升和资源限制。

应用工作区、按用户隔离的聊天与账户状态，以及 DSH 对话会话分别保存在命名卷 `coke-muse-workspace` 与 `coke-muse-dsh-state`；聊天历史有条数上限，工作区拒绝符号链接路径，执行 `docker compose down` 不会删除这些卷。

本仓库不包含 `backup/` 原始材料、运行时工作区、API key 或其他本机凭据。

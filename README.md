# Coke Muse

基于 `backup/` 中的调研报告、TypeScript 原型和交互稿，在 Mac 上逐项实现的 Muse 风格个人智能体工作台。

项目采用本机优先部署：Web/API 服务只监听 Mac 本机回环地址；Agent Runtime 放在加固的 Docker 容器中；DeepSeek 凭据只从本机受保护文件读取。VPS 只用于 SSH 隧道转发，不承载应用、数据库或运行时。

调研结论、实现边界和容器安全方案见 [`docs/muse-research.md`](docs/muse-research.md)。

## 本机运行

首次启动前，用本机受保护的 DeepSeek key 文件配置 `.env`。脚本只检查文件权限并记录文件路径，不读取或复制 key 值；`.env` 以当前用户可读写的权限创建，并由 Git 与 Docker build context 排除：

```sh
npm run configure:local -- "/absolute/path/to/protected/deepseek-key"
```

首次配置还会生成 Muse 登录用户名 `muse` 和随机密码，并只在终端显示一次；请保存密码，通过站内登录页使用。`.env` 只保存 scrypt 密码哈希，后续重复运行不会覆盖已有配置。

Docker Desktop 启动后，在项目根目录运行：

```sh
docker compose up --build -d
```

本机地址为 `http://127.0.0.1:<MUSE_PORT>/`（默认端口 8080）。如果 Mac 的 8080 端口已被占用，可在私有 `.env` 中设置 `MUSE_PORT=18081`。Web/API 保持在内部网络；独立的无密钥入口转发容器只将本机回环连接转给 Web/API。DSH Agent Runtime、模型出口网关、DeepSeek 固定出口代理、Browser Worker 和浏览器出口代理分别运行在隔离容器中；DSH 通过专用 MCP 客户端获得只读 Browser User 工具，不具备通用终端、文件系统、任意网页或子 Agent 工具。模型网关只代理 DeepSeek 的 `/models` 与 `/chat/completions` 并读取 key；模型出口只允许 `api.deepseek.com:443`。Browser User 使用非 root Chromium sandbox 容器，通过另一条带 token 的出口代理连接 HTTPS 公网站点，支持用户手动接管。模型只可导航和读取页面无障碍树，不能点击、输入、下载或提交；网页内容会进入相应对话上下文并视为不可信输入。浏览器、DSH 与模型网关位于互相隔离的内部网络；只有两个专用出口代理连接公网桥。容器使用只读根文件系统、无新增 capabilities、无特权提升与资源限制；Chromium 使用从 Docker 默认 seccomp 派生并按 Playwright 文档增加的沙箱 syscall 规则，不使用 MicroVM。

应用工作区、按用户隔离的聊天与账户状态，以及 DSH 对话会话分别保存在命名卷 `coke-muse-workspace` 与 `coke-muse-dsh-state`；聊天历史有条数上限，工作区拒绝符号链接路径，执行 `docker compose down` 不会删除这些卷。

本仓库不包含 `backup/` 原始材料、运行时工作区、API key 或其他本机凭据。

Mac 启动与 VPS 隧道边界见 [`docs/mac-deployment.md`](docs/mac-deployment.md)。

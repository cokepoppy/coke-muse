# Coke Muse

基于 `backup/` 中的调研报告、TypeScript 原型和交互稿，在 Mac 上逐项实现的 Muse 风格个人智能体工作台。

项目采用本机优先部署：Web/API 服务只监听 Mac 本机回环地址；Agent Runtime 放在加固的 Docker 容器中；DeepSeek 凭据只从本机受保护文件读取。VPS 只用于 SSH 隧道转发，不承载应用、数据库或运行时。

调研结论、实现边界和容器安全方案见 [`docs/muse-research.md`](docs/muse-research.md)。

## 本机运行

Docker Desktop 启动后，在项目根目录运行：

```sh
docker compose up --build -d
```

然后打开 <http://127.0.0.1:8080/>。Web/API 端口只发布到 Mac 本机回环地址；运行时使用非 root 用户、只读根文件系统、Docker 默认 seccomp、无新增 capabilities 和无特权提升。工作区保存在 Docker 命名卷 `coke-muse-workspace` 中，执行 `docker compose down` 不会删除该卷。

本仓库不包含 `backup/` 原始材料、运行时工作区、API key 或其他本机凭据。

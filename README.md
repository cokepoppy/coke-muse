# Coke Muse

基于 `backup/` 中的调研报告、TypeScript 原型和交互稿，在 Mac 上逐项实现的 Muse 风格个人智能体工作台。

项目采用本机优先部署：Web/API 服务只监听 Mac 本机回环地址；Agent Runtime 放在加固的 Docker 容器中；DeepSeek 凭据只从本机受保护文件读取。VPS 只用于 SSH 隧道转发，不承载应用、数据库或运行时。

调研结论、实现边界和容器安全方案见 [`docs/muse-research.md`](docs/muse-research.md)。

本仓库不包含 `backup/` 原始材料、运行时工作区、API key 或其他本机凭据。

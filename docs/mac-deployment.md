# Mac 本机部署与 VPS 隧道

## Mac 服务

应用、DSH、Browser Worker、模型网关及全部数据卷都运行在 Mac 的 Docker Desktop 中。当前 Mac 的 8080 端口由其他本机服务占用，因此本机 `.env` 使用 `MUSE_PORT=18081`；端口只绑定到 `127.0.0.1`。Web/API 仍只加入内部网络，`muse-local-ingress` 是没有凭据的最小 HTTP 转发容器，加入专用 Web 上游内部网和关闭 IP masquerade 的本机入口桥。

```sh
docker compose -f docker-compose.yml config -q
docker compose -f docker-compose.yml up --build -d
curl --fail http://127.0.0.1:18081/api/health
```

持久数据位于 `coke-muse-workspace` 和 `coke-muse-dsh-state` 命名卷。停止服务时使用 `docker compose down`，不要加 `-v`。

DeepSeek key 通过 `DEEPSEEK_KEY_FILE` 指向本机仅所有者可读的文件，并只读挂载到模型网关容器。不要把 key 值复制到 `.env`、Compose、日志、模型上下文或 Git。

## VPS 转发边界

VPS 不运行 Muse 应用、Node、Docker、数据库或工作区。计划使用 SSH 反向转发 `VPS 127.0.0.1:14319 -> Mac 127.0.0.1:18081`；启动隧道前需确认 VPS 的 14319 空闲。Muse 隧道应使用独立 SSH 身份，并由 VPS 端限制到这个回环监听端口；不得复用 Coke Dots 的 `14317` 监听或其应用专用身份。

公网 HTTPS 域名、TLS 入口或 Nginx 路由需要单独指定域名/子路径后再配置；未指定前，保持本机访问和 VPS 回环隧道，不把 Muse 端口暴露到公网。

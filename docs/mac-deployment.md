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

VPS 不运行 Muse 应用、Node、Docker、数据库或工作区。使用 SSH 反向转发 `VPS 127.0.0.1:14319 -> Mac 127.0.0.1:18081`；启动隧道前需确认 VPS 的 14319 空闲。Muse 使用独立的 `muse-tunnel` VPS 账号，并由 VPS 限制到这个回环监听端口；不得复用 Coke Dots 的 `14317` 监听或其应用专用身份。

本次部署复用用户指定的、已经可登录该 VPS 的本机 SSH 身份，不生成新身份，也不改动它在 `ubuntu` 账号上的现有授权。由于 macOS LaunchAgent 无法读取 `Documents` 下的原始密钥（`Operation not permitted`），安装脚本会把同一密钥复制到 `~/Library/Application Support/Coke Muse/`，并设为仅所有者可读写；原文件不变，私钥不会上传或提交。

运行以下命令时，把 `MUSE_SSH_KEY` 指向现有的本机 VPS 密钥。第一条只创建没有交互 shell 的 `muse-tunnel` 系统账号，并为该账号安装受限公钥；不改动 `ubuntu` 的 `authorized_keys`。第二条安装并启动本机 LaunchAgent：

```sh
export MUSE_SSH_KEY="/path/to/existing-vps-key.pem"
scripts/configure-vps-tunnel-user.sh
MUSE_SSH_KEY="$MUSE_SSH_KEY" scripts/install-mac-tunnel-agent.sh
curl --fail http://127.0.0.1:14319/api/health
```

VPS 上的授权行使用以下限制：

```text
command="/usr/bin/false",restrict,port-forwarding,permitlisten="127.0.0.1:14319",permitopen="none.invalid:1"
```

本次使用的原密钥在 VPS `ubuntu` 账号上的既有授权目前没有同等限制；为避免影响使用该账号的现有服务，部署不会修改它。Muse LaunchAgent 只使用 `muse-tunnel` 账号、`ssh -N -T` 和 `127.0.0.1:14319`。因此 Muse 转发账号本身无 shell、无 PTY，且只能请求这个回环监听；原密钥在 `ubuntu` 上的既有权限仍保持不变。

停止时使用 `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.coke.muse.tunnel.plist`。这个回环转发本身不创建公网域名、TLS 入口或 Nginx 路由。

公网 HTTPS 域名、TLS 入口或 Nginx 路由需要单独指定域名/子路径后再配置；未指定前，保持本机访问和 VPS 回环隧道，不把 Muse 端口暴露到公网。

# Mac 本机部署与 VPS 隧道

## Mac 服务

应用、DSH、Browser Worker、模型网关及全部数据卷都运行在 Mac 的 Docker Desktop 中。当前 Mac 的 8080 端口由其他本机服务占用，因此本机 `.env` 使用 `MUSE_PORT=18081`；端口只绑定到 `127.0.0.1`。Web/API 仍只加入内部网络，`muse-local-ingress` 是没有凭据的最小 HTTP 转发容器，加入专用 Web 上游内部网和关闭 IP masquerade 的本机入口桥。

```sh
docker compose -f docker-compose.yml config -q
docker compose -f docker-compose.yml up --build -d
curl --fail http://127.0.0.1:18081/api/health
```

首次运行 `configure:local` 会一次性显示登录用户名 `muse` 和随机密码；请保存密码供 Muse 登录页使用。`.env` 只保存密码哈希，重复运行会保留已有文件。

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

停止时使用 `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.coke.muse.tunnel.plist`。

## 公网 HTTPS 入口

公网访问地址为 `https://codex.cokeagent.com/muse/`，复用已有域名与 TLS 证书。登录由 Mac 上的 Muse 服务完成；VPS Nginx 只终止 TLS、按来源 IP 限流并转发请求，不再弹出浏览器原生 Basic Auth 对话框。登录用户名和 scrypt 密码哈希保存在权限为 `0600` 的 Mac `.env` 中，由 `muse-web` 容器读取；明文密码只在 `configure:local` 初次创建 `.env` 时显示一次，不写入仓库。生产服务缺少或无法解析登录配置时拒绝启动。

登录成功后，Mac 服务创建最长 12 小时的随机服务端会话，并设置 `HttpOnly`、`SameSite=Lax`、公网 `Secure`、路径限定为 `/muse/` 的 Cookie。认证令牌不放在 JSON 响应或浏览器脚本中；写请求校验请求来源，失败登录按来源地址限流。未登录用户只能读取登录页、健康状态和高熵公开分享页；工作区、聊天、审批和其他 API 都要求有效会话。

`/muse/s/<随机标识>` 是 Sentinel 批准后产生的随机分享页面，允许不登录直接读取；这一路径仅开放 GET，仍受每 IP 每秒 10 个请求、突发 40 个请求的限制。专用访问日志记录来源 IP、方法、脱敏 URI 路径、状态和响应字节数，不记录查询串、分享令牌或请求正文；沿用系统 Nginx 日志每日压缩并保留 14 天。

Mac 上的应用端口保持 `127.0.0.1:18081`；VPS Nginx 只连接 SSH 隧道的 `127.0.0.1:14319`。公网 HTTP 请求由现有站点重定向到 HTTPS，不开放应用端口。部署 Nginx 配置时先备份当前生效的 `/etc/nginx/sites-enabled/coke-openrouter`，确认 `sudo nginx -t` 成功后才 reload Nginx。

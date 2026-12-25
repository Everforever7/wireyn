# Wireyn VPS Docker 部署说明

本目录提供将 `wireyn-server` 与一体化 Web 界面（`apps/web`）部署到自有 Linux VPS 的 Docker 模板。单个容器同时提供 API 与静态界面，端口只发布到宿主机回环地址，由 Nginx 或 Caddy 提供 HTTPS 反向代理。

> **模型分层提醒**：这里的 `WIREYN_LLM_*` 只供 VPS 上的主助手对话、调度、摘要和汇报使用。各电脑上的 `wireyn-node` 调用本机 CLI（如 Codex）时，仍使用各自电脑的登录态和模型配置。

## 安全边界

- `WIREYN_ADMIN_TOKEN` 是所有者管理凭据，只能保存在 VPS 本机，禁止输入网页、手机或远端桌面客户端。
- Web 登录只使用一次性配对码，或兑换后可单独撤销的客户端令牌。客户端令牌不是所有者令牌。
- 管理配对码通过 VPS 本机的 `127.0.0.1` 端口签发。反向代理对外提供 HTTPS，仅向本机回环地址转发 HTTP。
- 容器以非 root 用户运行，根文件系统只读，删除全部 Linux capabilities，数据库仅写入专用命名卷。
- `.env`、数据库和备份都应限制为当前部署用户可读。

## 1. 准备环境变量

在 VPS 仓库根目录执行：

```bash
cp deploy/vps/.env.example deploy/vps/.env
chmod 600 deploy/vps/.env
```

模板中的 `WIREYN_ADMIN_TOKEN` 默认为空。Compose 会拒绝空值，服务端再检查长度和示例占位值。请使用以下命令生成随机令牌：

```bash
openssl rand -hex 32
```

只把生成的值写入 VPS 本机 `deploy/vps/.env`，不要放进聊天记录、工单、浏览器或公开仓库。

`WIREYN_LLM_*` 在 `.env` 中均为可选项，可以直接留空启动。登录 Web 界面后，拥有 `clients:manage` 权限的客户端可在「设置 → 模型服务」里直接填写 Base URL、API Key（只写不回显）并拉取模型列表，保存即生效并持久化到 SQLite，无需重启容器。

如果仍希望通过 `.env` 预置默认配置，`WIREYN_LLM_DEFAULT_MODEL` 和 `WIREYN_LLM_MODELS` 都填写兼容接口接受的模型 ID。多个模型使用逗号分隔：

```dotenv
WIREYN_LLM_DEFAULT_MODEL=model-id
WIREYN_LLM_MODELS=model-id,another-model-id
```

服务端把普通字符串列表中的每个逗号分隔项都当作模型 ID，不支持 `id=显示名称`。如果需要显示名称或关闭工具与流式能力，请使用服务端支持的结构化 JSON 配置。

Compose 固定把服务发布到宿主机 `127.0.0.1`。`WIREYN_HOST_PORT` 默认是 `8787`，可通过以下命令读取：

```bash
WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"
printf '%s\n' "${WIREYN_HOST_PORT}"
```

所有 Compose 命令都应显式传入同一个环境文件。端口变量由 Compose 在解析配置时读取，不能只依赖容器内的 `env_file`。

## 2. 构建并启动服务

```bash
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  up -d --build

docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  ps

WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"
curl -fsS "http://127.0.0.1:${WIREYN_HOST_PORT}/healthz"
```

期望返回 `{"status":"ok"}`。如果容器反复退出，先查看日志：

```bash
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  logs --tail=200 wireyn-server
```

## 3. 配置 Nginx HTTPS 反代

安装 `gettext-base`（提供 `envsubst`）和 Nginx 后，渲染站点模板：

```bash
WIREYN_DOMAIN=wireyn.example.com
WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"

sudo env \
  WIREYN_DOMAIN="${WIREYN_DOMAIN}" \
  WIREYN_HOST_PORT="${WIREYN_HOST_PORT}" \
  sh -c 'envsubst '"'"'${WIREYN_DOMAIN} ${WIREYN_HOST_PORT}'"'"' \
    < deploy/vps/nginx.conf.example \
    > /etc/nginx/sites-available/wireyn'

sudo ln -sfn /etc/nginx/sites-available/wireyn /etc/nginx/sites-enabled/wireyn
sudo nginx -t
sudo systemctl reload nginx
```

模板已包含 HSTS、CSP、禁止嵌入、配对接口限流、敏感备份文件拦截，以及 SSE 无缓冲转发。域名与证书完成后打开：

```text
https://<你的域名>
```

## 4. 签发管理客户端并登录 Web

Web 管理端也使用可撤销客户端令牌。首次使用时，通过 VPS 本机回环端口调用管理接口，签发一个有效期 300 秒的管理客户端配对码：

```bash
ADMIN_TOKEN="$(sed -n 's/^WIREYN_ADMIN_TOKEN=//p' deploy/vps/.env)"
WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"

curl -fsS -X POST \
  "http://127.0.0.1:${WIREYN_HOST_PORT}/v1/clients/pairing" \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"scopes":["chat","activity","approve","devices:read","devices:manage","clients:manage"]}'
```

在 Web 打开后选择「配对码连接」，输入返回的 `code`。以后应在已登录的管理客户端中签发其他设备配对码，并按需要撤销客户端或节点。所有者令牌不需要再次出现在任何浏览器页面。

也可从 VPS 本机签发电脑节点配对码：

```bash
curl -fsS -X POST \
  "http://127.0.0.1:${WIREYN_HOST_PORT}/v1/pairing" \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"
```

电脑节点将 `WIREYN_SERVER` 设为 `https://<你的域名>`（不加 `/v1`），再填入配对返回的节点令牌。手机端同样输入服务地址和客户端配对码完成绑定。

Web 默认只在页面内存中保留客户端令牌。勾选记住后，带有客户端或节点管理权限的令牌只保留在当前标签页，其余令牌可保存在本机浏览器中。旧版浏览器存储的登录信息会被清除，请使用客户端令牌重新登录或重新配对。客户端令牌丢失或设备不再可信时，应立即从管理端撤销对应客户端或节点。轮换 `WIREYN_ADMIN_TOKEN` 后需要重建容器，已有客户端令牌和节点令牌仍由数据库单独管理。

## 5. 一致性备份

SQLite 数据库在运行期间可能同时发生事务、WAL 写入和检查点。必须在服务停止后导出命名卷：

```bash
set -eu
umask 077

backup_dir=/secure/backups/wireyn
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup="$backup_dir/server-$timestamp.tar.gz"
mkdir -p "$backup_dir"
test ! -e "$backup"

docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  stop wireyn-server

docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  run --rm --no-deps -T --entrypoint tar wireyn-server \
  -czf - -C /data . >"$backup"

gzip -t "$backup"
tar -tzf "$backup" ./server.sqlite >/dev/null
(cd "$backup_dir" && sha256sum "$(basename "$backup")") >"$backup.sha256"
install -m 600 deploy/vps/.env "$backup_dir/env-$timestamp"
```

导出完成后重新启动服务：

```bash
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  up -d --no-build
```

数据归档默认对应卷 `vps_wireyn-data`。`env-*` 独立保存模型配置和管理令牌，必须与数据归档使用同样的访问限制和加密存储。至少在外置介质保留一份副本，并定期验证 `gzip -t` 与 SHA-256。

## 6. 恢复到新卷

先创建一个新卷并导入备份，原卷保持不动：

```bash
set -eu

backup=/secure/backups/wireyn/server-YYYYMMDDTHHMMSSZ.tar.gz
next_volume=vps_wireyn-data-restore-$(date -u +%Y%m%dT%H%M%SZ)

(cd "$(dirname "$backup")" && sha256sum -c "$(basename "$backup").sha256")
docker volume create "$next_volume"
docker run --rm -i \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --user 10001:10001 \
  --mount "type=volume,source=${next_volume},target=/data" \
  --entrypoint tar \
  wireyn-server:local \
  -xzf - -C /data <"$backup"
```

在切换前用新卷启动一次性验证容器：

```bash
docker run --rm \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --user 10001:10001 \
  --mount "type=volume,source=${next_volume},target=/data" \
  --entrypoint sh \
  wireyn-server:local \
  -eu -c 'test -r /data/server.sqlite && test -w /data'
```

确认文件可读且目录可写后，停止旧服务，临时用新卷启动：

```bash
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  stop wireyn-server

WIREYN_DATA_VOLUME="$next_volume" \
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  up -d --no-build --force-recreate

WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"
curl -fsS "http://127.0.0.1:${WIREYN_HOST_PORT}/healthz"
```

健康检查通过后，将以下配置写入 `deploy/vps/.env`，后续 Compose 命令才会持续使用新卷：

```dotenv
WIREYN_DATA_VOLUME=vps_wireyn-data-restore-YYYYMMDDTHHMMSSZ
```

如果验证失败，恢复原来的 `WIREYN_DATA_VOLUME` 配置（原来未指定则移除该行）并重新执行 `up -d --force-recreate` 即回到原卷。不要删除原卷，直到新实例经过完整验证并另有可恢复备份。

## 7. 升级

推荐直接拉取 GitHub Actions 构建好的 GHCR 预构建镜像（秒级切换，无需在 VPS 上编译 Rust）：

```bash
docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  pull

docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  up -d --no-build

WIREYN_HOST_PORT="$(sed -n 's/^WIREYN_HOST_PORT=//p' deploy/vps/.env)"
curl -fsS "http://127.0.0.1:${WIREYN_HOST_PORT}/healthz"
```

如需在 VPS 本地从源码构建，仍可使用：

```bash
git pull

docker compose \
  --env-file deploy/vps/.env \
  -f deploy/vps/docker-compose.yml \
  up -d --build
```

升级前先核对现有数据卷并执行一致性备份。未设置 `WIREYN_DATA_VOLUME` 时使用原默认卷 `vps_wireyn-data`。如果此前使用过自定义 Compose 项目名，请在升级前将实际卷名填入该变量，以免启动空库。

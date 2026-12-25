# Phase 1 · 受管 Codex

本文说明受管 Codex 链路的配置与接口。Node 主动同步，使用 `WIREYN_ROOT` 或 `WIREYN_ROOTS` 限定现有执行器可访问的目录。新建线程和恢复历史线程分开处理。这些目录参数属于执行器约束，无需在产品中再建立工作空间。目标架构见[设备与权限](architecture/devices.md)。

## 目录

| 路径 | 职责 |
| --- | --- |
| [crates/protocol](../crates/protocol/src/lib.rs) | 节点协议 v1、事件和动作 |
| [crates/server](../crates/server/src/main.rs) | HTTP、配对、任务调度和 SQLite 历史 |
| [crates/node](../crates/node/src/main.rs) | 单实例、心跳、离线事件队列、撤销 |
| [crates/codex](../crates/codex/src/lib.rs) | stdio JSON-RPC 和受管子进程 |
| [packages/client](../packages/client/src/index.ts) | 所有者 API 的 TypeScript 类型与请求方法 |

## 本机配置示例

以下 PowerShell 命令供部署时参考，未在本轮执行。使用支持 edition 2024 的稳定版 Rust、C/C++ 编译工具和已完成登录的 Codex 可执行文件。Windows 需确保 PATH 可以直接运行 codex.exe。两个终端都从仓库根目录开始。请用单独的受信任工作目录，避免让 Codex 修改 Wireyn 的数据库、凭据或自身程序。

第一个终端启动服务。先在凭据管理器生成至少 32 个字符的随机 ASCII 令牌。第二个终端需要使用同一个值，实际部署时建议从同一凭据管理器分别注入。重新生成会让旧所有者令牌失效。

```powershell
$env:WIREYN_ADMIN_TOKEN = Read-Host '所有者令牌' -MaskInput
cargo run --locked -p wireyn-server
```

第二个终端先通过安全渠道取得所有者凭据，再发起配对。示例中的 Read-Host 适用于 PowerShell 7。不要把真实令牌写入源码或命令历史。

```powershell
$base = 'http://127.0.0.1:8787/v1'
$admin = Read-Host '所有者令牌' -MaskInput
$headers = @{ Authorization = "Bearer $admin" }
$code = Invoke-RestMethod "$base/pairing" -Method Post -Headers $headers
$body = @{code=$code.code; name='My PC'} | ConvertTo-Json
$pair = Invoke-RestMethod "$base/pair" -Method Post -ContentType application/json -Body $body
$env:WIREYN_NODE_TOKEN = $pair.token
$env:WIREYN_ROOT = 'S:\Projects\your-project'
cargo run --locked -p wireyn-node
```

只在受信任的管理端申请配对码，远程节点只需获得一次性码。配对码有效期 300 秒，节点令牌只返回一次。将令牌保存在系统凭据库，重启复用原令牌和数据库。更换设备身份时使用新的节点数据库。服务只保存配对码、客户端令牌和节点令牌的摘要，任务、事件和审批内容则以明文存储在本机 SQLite，请限制文件访问权限。

| 配置 | 默认或要求 |
| --- | --- |
| WIREYN_ADMIN_TOKEN | 服务必填，至少 32 个 ASCII 字节，使用随机值 |
| WIREYN_BIND | 127.0.0.1，默认仅本机；Docker 容器内设为 `0.0.0.0` 并仅映射至宿主机回环口 |
| WIREYN_PORT | 8787 |
| WIREYN_WEB_DIR | 可选，静态 Web 前端目录（需含 `index.html`）；Docker 镜像默认指向 `/srv/wireyn-web` |
| WIREYN_SERVER_DB | data/server.sqlite |
| WIREYN_NODE_TOKEN | 节点必填，配对返回 |
| WIREYN_ROOT | 节点授权项目目录（单目录；与 `WIREYN_ROOTS` 二选一） |
| WIREYN_ROOTS | 可选，多项目授权目录列表（Windows 用 `;` 分隔，POSIX 用 `:` 分隔），优先于 `WIREYN_ROOT` |
| WIREYN_NODE_DB | data/node.sqlite，一个数据库只允许一个节点进程 |
| WIREYN_SERVER | http://127.0.0.1:8787，跨机时使用 HTTPS，地址不要附加 /v1 |
| WIREYN_CODEX_BIN | 可选，显式指定 `codex.exe` 路径；未设置时 Windows 自动查找 `PATH` 中的 `codex.exe` 或 npm 全局安装的原生 `codex.exe` |

远程部署需另行配置 HTTPS 反向代理或安全隧道，不要公开数据库、控制套接字或原始 App Server。VPS Docker 部署模板见 [VPS Docker 部署说明](../deploy/vps/README.md)。`WIREYN_ADMIN_TOKEN` 只允许保留在服务端本机，Web、手机和远端桌面客户端使用一次性配对码兑换的可撤销客户端令牌。客户端权限由服务端按 scope 独立检查。

## HTTP v1

节点和客户端凭一次性配对码兑换令牌，节点同步使用节点令牌。其余受保护接口按用途接受所有者或客户端 Bearer 令牌。客户端权限由服务端按 scope 独立检查。请求体为 JSON。时间使用 Unix 秒，事件序号按执行实例从 1 开始。

| 方法和路径 | 说明 |
| --- | --- |
| POST /v1/pairing | 生成一次性 code |
| POST /v1/pair | 提交 code、name，返回 device_id、token |
| POST /v1/clients/pairing | 管理端签发一次性客户端配对码 |
| POST /v1/clients/pair | 兑换客户端配对码，返回可撤销的客户端令牌 |
| GET /v1/clients/me | 查询当前客户端的 ID、名称与实际权限。仅接受有效客户端令牌，所有者令牌返回 403 |
| GET /v1/clients | 查看客户端与 scope |
| DELETE /v1/clients/{id} | 撤销客户端令牌 |
| GET /v1/devices | 查看设备、在线状态与能力 |
| DELETE /v1/devices/{id} | 撤销节点并取消未派发任务 |
| POST /v1/tasks | 提交 device_id、request_id、prompt 和 workspace（目标设备的绝对路径），返回 task_id |
| GET /v1/tasks | 最近 100 个任务 |
| GET /v1/tasks/{id}?after=0 | 任务状态、最多 100 条后续事件及当前待审批 ID |
| DELETE /v1/tasks/{id} | 仅取消排队任务 |
| POST /v1/tasks/{id}/actions | 提交 request_id 和 command，详见 [Command](../packages/client/src/index.ts) |
| POST /v1/sync | 节点 Bearer 令牌，上传事件并接收游标、任务或动作 |

直接提交新任务的旧调用方需补充 `workspace`。缺失或空白时服务返回 400。节点在执行前检查绝对路径和授权边界，包含旧队列中的任务。历史查询仅使用内部启动目录，续聊从已确认的线程取得路径。

客户端为每次新操作生成独立请求 ID。网络重试复用相同 ID 和参数。相同 ID 对应不同参数时返回 409。操作被接受只表示已记录，不能据此断言工具已执行或中断成功。审批需展示原始 approval 事件中的参数，核对 pending 和到期时间后再操作。服务端与节点均检查有效期。

VPS 部署时先停止服务，再通过 `docker compose run --rm --no-deps -T --entrypoint tar` 将 SQLite 数据卷导出到宿主机，不要直接打包运行中的数据库卷。恢复时先导入新卷并验证，再切换 `WIREYN_DATA_VOLUME`，原卷始终保留用于回滚。安装、端口、反向代理和安全限制见 [VPS Docker 部署说明](../deploy/vps/README.md)。

## 断线与恢复

- 节点空闲时约每 500 毫秒同步一次，失败后指数退避到 30 秒。超过 20 秒无心跳显示离线，活跃任务显示 unknown。新进程可能需要等旧实例心跳过期。
- 节点先存事件再上传。服务端只确认连续序号。客户端每页持久化后调用 nextCursor，不能直接跳到任务的最新 cursor。Gap 表示上游内容缺失，序号连续也无法恢复缺失正文。
- 为避免重复执行，任务和控制动作在服务端派发时即消费。响应丢失可能导致操作没有执行。节点下次报告空闲时，之前未确认的任务显示 unknown。控制动作没有单独的送达回执，需核对实际事件。
- 节点重启时会补发缺口和未知终态，不会重新启动旧任务。撤销会拒绝后续同步，节点收到拒绝后终止托管进程。断网期间不能保证立即终止，已发生的副作用也不会回滚。
- 命令和文件审批只支持本次允许或拒绝，最长等待 300 秒。其他服务端请求拒绝处理。单条超过 8 MiB 的事件以缺口或未知终态代替，超大审批不会被截短后展示。

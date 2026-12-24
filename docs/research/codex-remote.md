# Codex · 手机接入已有会话

沿用[第一轮](codex.md)的 openai/codex 提交 c38deaad741577294d6fc4769532ec6c3d07dc79。以下为静态证据，未连接本机服务。该版本的 daemon 和远控生命周期仍属实验功能。

## 先找持有任务的服务

| 电脑上的任务 | Wireyn 节点的选择 | 手机能承诺什么 |
| --- | --- | --- |
| 节点自己启动的 App Server | 维持原连接，手机只连接 Wireyn | 首版目标为查看、追加、中断和有条件审批 |
| 已知使用同一共享 daemon 的客户端 | 评估通过本机控制套接字加入 | 先核对实例、线程及当前轮次。写入协调待验证 |
| 独立 Desktop，服务归属未知 | 仅展示能读到的历史记录 | 标记实时状态未知，不自动恢复或新开任务 |

### 本机共享路径

[守护进程文档](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-daemon/README.md#L1-L24)明确提到桌面、移动客户端管理远程机器上的服务。这不能证明本地 Desktop 默认使用该服务。Windows 支持 daemon，但启动受终端权限和子进程限制，自动连接时规范化套接字地址须在 108 字节内（含终止符），超限可能退回内嵌服务。共享客户端还会继承 daemon 启动时的环境。

1. 从[生命周期命令的 JSON](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-daemon/README.md#L30-L46)区分 CLI 与运行服务的版本、后端和套接字路径。同一路径可被新进程复用，重连后应重新核对运行状态。
2. [codex app-server proxy](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/cli/src/main.rs#L1632-L1641) 连接已有控制套接字。[代理实现](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/cli/src/app_server_proxy.rs#L12-L47)只转发双向字节。[官方客户端](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-daemon/src/client.rs#L45-L74)在本机流上做 WebSocket 握手，再发送 JSON-RPC initialize 和 initialized。使用代理时也要处理 WebSocket 帧，不能直接复用逐行 JSON 编解码器。
3. 先用 [thread/loaded/list](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L3375-L3392) 查目标是否加载，再查当前轮次。已加载不等于正在执行。[thread/resume](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L4294-L4321) 找不到正在运行的线程时仍可能继续恢复历史。列表与恢复之间还有竞态，不能拿 resume 当只读探测。加入还受[账户、隔离和路径](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L5060-L5099)限制。

[恢复请求的并发控制](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor/resume_permit.rs#L1-L33)按规范线程 ID 排序，路径和不确定来源走独占流程。这里保护的是恢复操作，不能据此推断某个客户端获得后续轮次的独占写入权。

[控制套接字](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/unix_socket.rs#L193-L237)也能处理托管服务的关闭请求。节点应在本机终止该连接，只向手机提供经授权的任务操作，避免透传整个管理接口。

### 官方远控路径

[认证代码](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/remote_control/auth.rs#L154-L203)要求 ChatGPT 认证和账户标识，拒绝仅用 API Key。[配对入口](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/remote_control/mod.rs#L436-L463)检查策略和启用状态，再查找或注册服务。[撤销](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/remote_control/clients.rs#L121-L159)关联环境和客户端。仓库能证明主机端如何管理配对，尚未确认 Wireyn 手机端可用的第三方注册、授权和连接契约。

[生命周期说明](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-daemon/README.md#L168-L193)指出 daemon 的 enable-remote-control 和 disable-remote-control 会重启已运行的托管服务，remote-control --no-daemon 则会另起前台服务。发现已有任务时不自动切换配置、启动或重启服务。

## 断线与冲突处理建议

- 手机掉线时保留节点连接。手机回来后先同步待处理请求，再开放按钮。官方传输层也有[重连和等待认证变更](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/remote_control/websocket.rs#L824-L875)逻辑，连接恢复本身不能确认上一条写入是否成功。
- [人工命令审批](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/README.md#L9-L20)要求声明相应实验能力。发起时没有合格连接会拒绝命令。[回调处理](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/outgoing_message.rs#L809-L837)检查人工审批接收资格，取走回调后不能再次消费。另一端先响应时，手机应撤下旧提示，不能把重复点击显示为审批成功。
- 节点重启后先观察。上游存在[守护进程恢复分支](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L4321-L4332)，可能自行继续任务。旧请求结果不明时不重发。即使轮次匹配也不能保证外部客户端没有同时操作。

**Phase 1 决策建议**　先实现节点托管。将共享 daemon 作为独立的可选连接方式，复用上层请求和事件模型，独立处理传输和能力协商。只有能确认目标实例、当前轮次及写入协调方式后，才开放外部线程控制。

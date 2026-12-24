# Codex · 历史恢复与活跃会话

静态审阅 [openai/codex · c38deaad](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/LICENSE)（Apache-2.0）。结论仅适用于此提交。没有连接本机 Desktop 或启动服务。

## 首版选择

让 wireyn-node 在授权工作目录内托管 Codex App Server，手机经 Wireyn 服务访问节点。手机断线时保持节点与 Codex 的连接。按 [传输实现](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-transport/src/transport/mod.rs#L103-L164)，默认支持 stdio，也有 WebSocket 等监听方式。首选本地 stdio，不向公网转发原始 RPC。

## 能力矩阵

| 操作 | 证据与限制 |
| --- | --- |
| 创建与发送 | [thread/start](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L607-L619) 建线程，[turn/start](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L1201-L1226) 发起新一轮。分别保存 threadId、turnId。 |
| 查找历史 | [thread/list](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L854) 和 [thread/read](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L958-L969) 可枚举和读快照。读取路径可选择已加载对象或持久化记录，见 [read 实现](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L3465-L3485)。可见范围取决于账户和存储。 |
| 判断是否已加载 | [thread/loaded/list](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L3375-L3392) 从本服务的 thread_manager 枚举。已加载可能空闲，未列出也不能证明其他进程没有运行它。 |
| 恢复或加入 | [resume_running_thread](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/thread_processor.rs#L5008-L5098) 在本服务查找已有线程，另有账户、显式隔离、路径等检查。查不到会返回 NotRunning，不能据此认定接管了另一个进程。 |
| 重连时的输出 | [协议说明](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/README.md#L61-L69) 明确成功 resume 后可补发未完成项，命令输出只带最近 20,000 个字符，且尽力而为。节点应自行保存已收到的事件。 |
| 运行中补充指令 | [turn/steer](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/turn_processor.rs#L1329-L1383) 要求 expectedTurnId。轮次变化后重新读状态，不自动改发 turn/start。 |
| 审批 | [命令和文件请求](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L2024-L2037) 由服务端发出。[接收资格](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/outgoing_message.rs#L535-L575)、[重放和响应](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/outgoing_message.rs#L643-L738) 均涉及连接状态。能查看线程不保证有审批资格。 |
| 中断 | [turn/interrupt](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/turn_processor.rs#L1757-L1797) 核对目标轮次。首版只允许对已确认的非空 turnId 请求中断，收到终态后再显示结果。 |

## Desktop 的边界

后续见[共享 daemon、官方远控与审批冲突](codex-remote.md)。

同一个服务可支持符合条件的客户端重新加入。另起 stdio 子进程只能证明 Wireyn 连接了自己启动的服务。即使两边看到同一份历史，也不能证明两边共享运行对象、实时事件和审批权。

源码有 [实验性 remoteControl 接口](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server-protocol/src/protocol/common.rs#L1335-L1377) 和 [配对、撤销处理](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/src/request_processors/remote_control_processor.rs#L118-L169)。尚未证实目标 Desktop 版本向独立第三方提供受支持的接入路径。若以后取得该路径，按订阅、追加消息、审批、中断分别开放。当前对归属未知的线程只展示可读取记录，明确标注实时状态未知。

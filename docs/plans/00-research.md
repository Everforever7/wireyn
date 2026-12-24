# Phase 0 · 技术调研

[静态调研汇总](../research/README.md) · [已有会话接入](../research/codex-remote.md)

首版可以按节点托管路径推进。共享 daemon 有本机连接入口，独立 Desktop 是否使用同一实例仍待确认。

## 先查协议

- [x] 对照 [Codex App Server 文档](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/app-server/README.md) 和 [源码](https://github.com/openai/codex)，记录版本、入口、请求与事件类型。
- [x] 分别核对以下能力，填写证据位置和适用版本。文档或源码不足时标为未知。
- [x] 从公开源码核对设备端身份、进程生命周期、重连、审批归属和并发写入限制。
- [x] 给出首版适配器最小接口及不支持时的客户端行为。

| 能力 | 当前证据 | 无法支持时的选择 |
| --- | --- | --- |
| 新建会话并发送消息 | 受管服务支持 thread/start 和 turn/start | 评估受管 CLI 执行 |
| 枚举和恢复历史会话 | 支持 list、read 和有条件 resume | 仅展示 Wireyn 管理的记录 |
| 订阅桌面端正在运行的任务 | 共享 daemon 有本机代理入口，独立 Desktop 未证实 | 明示只能读取已保存进度 |
| 接管活跃会话并继续发言 | 受管轮次可 steer，跨进程控制权未知 | 提示返回原客户端，或由用户选择新建任务 |
| 审批、中断与结果确认 | 受连接资格和目标轮次约束 | 逐项禁用不可用操作，保留原端处理入口 |

## 再查可复用设计

- [x] Happy、OpenCode：远程会话、事件同步和设备配对。
- [x] OpenClaw、ZeroClaw、IronClaw：常驻运行、工具边界和扩展机制。
- [ ] Letta、AIRI：记忆来源、召回和人格连续性，可延后至 Phase 4 前。
- [ ] 对准备引入的代码核对许可证、依赖和维护状态。记录采用或放弃的理由。

优先使用官方文档和静态源码分析。首版协议边界明确后即可进入 Phase 1，其他候选项目按相关阶段继续研究。

# Wireyn 文档

当前进入 [P2 设计](plans/02-personal-assistant.md)。P1 参见[服务和节点配置](phase-1.md)与[调研结论](research/README.md)。初版已落地，尚无真实设备联调结果。

| 文档 | 主要问题 |
| --- | --- |
| [移动端交互](architecture/mobile.md) | 用户在哪里聊天、查看进展或处理审批？ |
| [会话与目标](architecture/conversation.md) | 同一目标如何持续推进并按需汇报？ |
| [系统架构](architecture/README.md) | 主控、客户端、设备节点和外部 Agent 怎样协作？ |
| [记忆与上下文](architecture/context.md) | 如何跨场景回忆、保护隐私、维持稳定人格？ |
| [任务与会话](architecture/execution.md) | 如何分配控制权、处理审批、断线恢复？ |
| [分阶段计划](plans/README.md) | 各阶段交付什么，如何判断完成？ |
| [首个里程碑](plans/01-remote-codex.md) | 从移动端发送任务到收到结果需要哪些能力？ |

架构文档中的“已确定”记录产品共识，“建议”记录可调整的实现。计划中的复选框表示尚待完成的工作。实例配置、真实对话和访问凭据请保存在仓库外。

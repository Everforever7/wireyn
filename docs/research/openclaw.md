# OpenClaw · 记忆、事件与设备网关

静态审阅 [openclaw/openclaw · 084e5ce8](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/LICENSE)（MIT）。以下结论仅限该固定提交；未运行 Gateway、节点或客户端，也没有验证部署行为。

## 核心证据

| 主题 | 固定提交证据 | 可复用设计 |
| --- | --- | --- |
| 记忆分层与信任 | [Memory architecture](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/docs/concepts/memory-architecture.md#L24-L75) 把指令、精选核心、情景记录和未来触发分开，并给每段记忆标注 `owner`、`agent`、`untrusted`、`system` 来源。正文不能改写来源；工具访问网络后，本轮后续写入都按不可信内容处理。 | Wireyn 应保存记忆来源、时间和作用域，并区分原始经历、当前偏好与派生摘要。召回内容不能仅凭正文自称就提升为可信。 |
| 事实源与派生索引 | [Builtin memory engine](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/docs/concepts/memory-builtin.md#L106-L154) 以 Markdown 和会话记录为输入，在 SQLite 中建立分块、关键词和向量索引；文件变更延迟可检索，重建失败时继续使用旧索引，嵌入服务失败时退回关键词搜索。 | 把可读、可备份的事实源与可重建索引分开。索引过期或服务不可用只应降低召回质量，不能让对话整体失败。 |
| 事件与快照同步 | [Session bootstrap](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/docs/gateway/protocol/rpc-bootstrap-and-events.md#L14-L25) 要求先监听变更，再请求列表快照；快照期间到达的事件需要与响应合并。重连后重新订阅并加载快照。 | 采用“订阅 → 快照 → 对账”的恢复流程。事件可驱动增量更新，快照负责恢复基线；断线不能直接解释为状态未变化或任务结束。 |
| Gateway 与节点边界 | [Nodes](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/docs/nodes/index.md#L13-L17) 中，节点是以 `role: "node"` 连接 Gateway 的伴生设备，提供相机、通知、系统等命令；渠道消息进入 Gateway，节点不运行 Gateway。 | 让 Wireyn 服务承担统一入口、会话与路由，把设备节点限制为能力执行端。节点离线或换版不应改变服务端会话身份。 |
| 节点授权与离线工作 | [Device and node RPCs](https://github.com/openclaw/openclaw/blob/084e5ce80117b6428db8733fdc9be13529d1e157/docs/gateway/protocol/rpc-devices-nodes-and-approvals.md#L51-L68) 把节点配对、能力审批、调用结果、节点事件和待办队列分开；支持为离线节点入队及 `pull`/`ack`。只有确认命令尚未启动的 `NODE_NOT_READY` 会自动重试，其他失败不重试。 | 设备身份授权与能力授权分别建模；调用使用稳定请求 ID 和明确回执。仅对“确定未执行”的操作自动重试，结果未知时先对账，避免重复执行。 |

## 采用范围

1. 记忆优先采用可读文件或数据库中的原始记录，索引由主题、项目、来源和时间派生。用户偏好变化时保留旧记录，但另行标记当前有效版本。
2. 事件层保留会话、设备、订阅和请求的稳定标识，恢复时先补快照再应用后续事件。实时事件不替代持久历史。
3. 节点连接声明角色、能力、版本和命令集合。配对设备不等于开放全部能力，离线下发只允许明确可重放的工作。
4. 节点回执要区分“未开始”“可能已执行”“明确成功”和“明确失败”。只有第一种适合按幂等键自动重试。

## 局限

- 所选证据没有证明事件可持久重放，也没有给出跨连接的统一全局顺序。Wireyn 若要求手机断网后逐事件补齐，需要自行增加持久事件日志和连续游标。
- 文档展示了节点离线队列，但本报告未确认其完整过期、重复投递和冲突处理策略。
- 工作区记忆可被有写权限的人修改，且记忆本身不能替代审批、沙箱或权限控制。`MEMORY.md` 也可能因注入预算被截短显示。
- 这是对公开文档的静态阅读，不是安全审计或兼容性结论；其他提交、发行版和第三方插件可能不同。

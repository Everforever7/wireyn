# OpenCode · 服务端适配器

静态审阅 [anomalyco/opencode · 07c65373](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/LICENSE)（MIT）。以下路径来自该提交的 packages/protocol，不能假定其他发行版本或旧版 SDK 也使用同一路径。

| 能力 | 协议证据 | 对 Wireyn 的意义 |
| --- | --- | --- |
| 列表与创建 | [GET / POST /api/session](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/session.ts#L147-L203) | 先绑定目标服务和会话，保留工作目录信息 |
| 发消息 | [session.prompt](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/session.ts#L384-L415) | 请求成功表示已排队，需另外等待执行结果和读取回复 |
| 实时事件 | [GET /api/event](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/event.ts#L69-L80) 与 [SSE 实现](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/server/src/handlers/event.ts#L11-L37) | 断线会漏事件，心跳只能说明连接仍在 |
| 历史与追踪 | [实验性 session.log](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/session.ts#L826-L848) | after 为排他序号，follow 可衔接实时流。不可用时重新查快照并标识历史缺口 |
| 审批 | [session.permission.reply](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/permission.ts#L146-L161) 与 [服务端处理](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/server/src/handlers/permission.ts#L70-L100) | 查询待处理列表后按会话和请求 ID 回复 |
| 中断 | [session.interrupt](https://github.com/anomalyco/opencode/blob/07c65373387cd49fcc98ae19e943a03c277510d5/packages/protocol/src/groups/session.ts#L850-L870) | 只影响当前进程持有的执行。返回 interrupted=false 时不能显示已取消 |

## 建议

第二个适配器优先连接经授权的现有 OpenCode 服务。节点负责 HTTP 和 SSE，手机统一使用 Wireyn 的事件格式。按版本声明是否支持持久化日志，分开记录上游游标与 Wireyn 本地事件序号。禁止将断流解释为任务完成。

本轮未核实本机安装版本、实际认证配置和各客户端是否共享同一服务。

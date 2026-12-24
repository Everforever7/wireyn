# ZeroClaw · 常驻守护与故障恢复

静态审阅 [zeroclaw-labs/zeroclaw · 30559b11](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/LICENSE)（Apache-2.0）。结论只适用于此提交；只读公开源码和文档，未启动、测试或回归 ZeroClaw。上游代码未引入 Wireyn。

ZeroClaw 把恢复分成三层：外部服务管理器拉起进程，守护进程排空旧代次，持久化数据在宿主持锁后由新代次核对。它不会把“保存了状态”误当成“可以透明续跑”。

## 五组证据

| 机制 | 固定提交证据 | 可复用设计与限制 |
| --- | --- | --- |
| 外部拉起 | [systemd、launchd、Windows 模板](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-service/src/lib.rs#L2675-L2752)；[平台差异说明](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/docs/book/src/ops/service.md#L26-L52) | systemd 为 `Restart=always`、间隔 3 秒，停止排空预算 600 秒；launchd 为 `KeepAlive`；Windows 仅 `ONLOGON`，没有失败自动重启。进程监管应放在应用外，同时增加启动期错误分类、指数退避和崩溃循环上限，不能照搬无限重启。 |
| 代次切换 | [信号与重载](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-runtime/src/daemon/mod.rs#L468-L537)；[关闭准入并排空](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-runtime/src/daemon/mod.rs#L1464-L1507)；[排空失败则拒绝热重载](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-runtime/src/daemon/mod.rs#L1786-L1810) | 热重载沿用 PID，但先冻结新准入，等待已接收的 RPC、通道和写入退出；无法证明旧代次结束时降级为整进程重启。Wireyn 应为实例分配单调 generation，所有任务/事件绑定 generation，并用租约与排空截止时间防止新旧代次重叠。 |
| 独占与崩溃收敛 | [获取数据根独占锁](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-kernel/src/live_config_authority.rs#L79-L82)；[跨进程锁与持锁修复](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-kernel/src/live_config_authority.rs#L849-L923)；[启动收敛 running 会话](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-infra/src/session_sqlite.rs#L464-L512) | 一个数据根只允许一个活跃守护进程；仅在新进程取得独占锁后，把遗留 `running` 轮次原子改为 `error`，保留 turn id 与消息，不自动重跑。Wireyn 可复用“先取得所有权，再修复不确定状态”的顺序；锁文件本身不是完整 HA，也不提供跨机故障转移。 |
| 后台任务归属 | [启动恢复所有者](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-kernel/src/control_plane/boot.rs#L36-L76)；[启动及周期回收](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-kernel/src/control_plane/reaper.rs#L223-L291) | 任务记录携带 owner PID、进程 boot identity 与心跳；新 boot 只回收前一 boot 的遗留任务，同 boot 任务还须使用旧心跳做条件更新，避免误杀活任务。Goal 被刻意排除在通用回收之外。Wireyn 应把外部副作用记为“结果未知”，要求先核对回执再决定重试。 |
| 重试与补跑 | [通道监听器退避](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-channels/src/orchestrator/mod.rs#L9026-L9133)；[启动清锁与补跑/跳过](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-runtime/src/cron/scheduler.rs#L567-L605)；[过期任务补跑](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/crates/zeroclaw-runtime/src/cron/scheduler.rs#L926-L1017) | 通道区分可重试与配置/认证类不可重试错误，前者有界指数退避，后者等待配置变化或关闭。调度器启动时清理失主锁，并明确选择补跑全部过期任务或跳过。Wireyn 也应按错误类别和业务幂等性决定重试，不能统一重放。 |

## 对 Wireyn 的最小方案

1. `wireyn-node` 由外部 supervisor 守护，应用负责信号处理、冻结准入、排空与 generation 交接。启动失败要区分永久配置错误和瞬时资源冲突。
2. 每个节点数据根使用独占锁。写入设备、实例、任务、轮次、generation、owner boot identity、心跳、终态和外部操作回执；取得锁后才修复遗留 `running` 状态。
3. 重启后先核对上游。仍在运行则重新订阅，已有终态则展示，明确未开始则允许重派，曾执行但结果未知则标为 `interrupted/unknown`，先对账外部状态。不得自动重放工具或发送请求。
4. 通道与上游适配器分别声明可重试错误、最大退避和补取窗口。定时任务明确 `catch_up` 或 `skip_missed` 策略，并用条件更新阻止旧进程继续写入。

## 局限

- [运行时状态说明](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/docs/book/src/architecture/runtime-state-and-persistence.md#L89-L110) 明确整进程重启会清空 RPC 活会话、健康快照、队列等进程态；被中断轮次只收敛为错误，不会恢复执行。
- 硬退出仍会丢正在进行的工作。文档承认网关 WebSocket 轮次可能连起始提示一起丢失；通道恢复也只追加中断记录，不证明工具副作用失败，见 [停止与崩溃说明](https://github.com/zeroclaw-labs/zeroclaw/blob/30559b1166203b440a79ceebcfc8010397b56bd6/docs/book/src/ops/service.md#L55-L86)。
- 该设计面向单机、单数据根和 SQLite 单写者，不是多节点高可用；Windows 缺自动重启，macOS 外层只有短停等预算，systemd 的永久重启又会放大坏配置。
- 本轮没有核对依赖许可证、安全属性、真实崩溃窗口或平台行为。Wireyn 落地前仍需另行定义锁语义、事务边界和外部副作用对账协议。

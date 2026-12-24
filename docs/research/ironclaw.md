# IronClaw · 工具权限与隔离

静态审阅 [nearai/ironclaw · b0b999d9](https://github.com/nearai/ironclaw/tree/b0b999d96781516ee05e6ba961d6f3ead900da96)（MIT OR Apache-2.0）。结论仅适用于该提交。只读公开源码和文档，未运行项目，也未验证实际隔离效果。

## 结论

IronClaw 分四层检查工具权限。部署与运行时预设限定可用边界，能力授权检查主体和副作用，执行规划拒绝与策略不兼容的调用，最终由 WASM、容器或主机运行时落实文件、网络、密钥和进程限制。工具已注册不等于已有执行权限。

## 关键证据

| 设计 | 固定提交证据 | 要点 |
| --- | --- | --- |
| 部署边界先于工具权限 | [运行时策略](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/crates/contracts/ironclaw_host_api/src/runtime_policy.rs#L57-L185)、[策略解析](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/crates/kernel/ironclaw_runtime_policy/src/resolver.rs#L276-L407) | 本机、多租户和专用企业部署对应不同文件、进程、网络、密钥与审批模式。例如 `SecureDefault` 禁用进程、使用代理网络与密钥句柄，多租户模式只使用租户工作区和用户沙箱。 |
| 策略不匹配时拒绝执行 | [执行规划](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/crates/kernel/ironclaw_runtime_policy/src/planner.rs#L38-L175) | 工具需要进程、网络或密钥而策略分别禁用这些能力时，直接拒绝生成执行计划。文件写入则由更细粒度的挂载授权约束，不能在规划期只看作一个总开关。 |
| 注册不等于授权 | [能力访问契约](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/docs/internal/reborn/contracts/capability-access.md#L24-L56) | 默认拒绝。授权必须同时匹配能力 ID、被授权主体和声明的副作用，缺少授权或副作用范围不足都会被拒绝。创建后台进程还要求额外的 `SpawnProcess` 许可。 |
| 审批绑定精确调用 | [审批租约](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/docs/internal/reborn/contracts/approvals.md#L80-L164)、[当前边界](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/docs/internal/reborn/contracts/approvals.md#L268-L293) | 审批根据规范化输入、能力、作用域和资源估算生成 SHA-256 指纹。租约还带作用域、到期时间、最大调用次数和仅允许一个请求领取的状态，恢复时必须比较指纹并领取租约。持久审批可跨线程复用，默认只对清单中 `allow` 的能力开放。 |
| WASM 工具按能力取权 | [WASM 工具文档](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/docs/capabilities/sandboxed-tools.mdx#L74-L125)、[安全边界](https://github.com/nearai/ironclaw/blob/b0b999d96781516ee05e6ba961d6f3ead900da96/docs/capabilities/sandboxed-tools.mdx#L184-L200) | `capabilities.json` 显式声明网络、文件、凭据和速率限制。WASM 默认不能访问主机文件系统、子进程或任意网络，HTTP 经代理校验后才建立连接，凭据由代理注入而不进入模块内存。燃料、内存和速率限制约束异常工具。 |

## 可复用设计

1. **先定运行时边界，再裁剪工具目录。** Wireyn 应以节点部署类型和用户策略生成有效能力，手机端只能看到裁剪后的工具与动作，不能自行选择更高权限的运行模式。
2. **授权记录绑定主体、能力、副作用和期限。** 建议至少保存设备、节点、用户、Agent、线程、轮次、调用 ID、能力 ID、副作用摘要、参数指纹、到期时间和调用次数。缺少任一项时不进入执行层。
3. **审批针对完整调用，避免只批准工具名。** 参数使用稳定的规范化序列化后计算摘要，恢复执行前重新比较。一次性租约用原子领取和消费，旧卡片不能在新进程中直接兑现。
4. **隔离按工具类型选择。** 第三方扩展优先 WASM，Shell 与代码执行放入独立容器或用户沙箱，内置高风险能力仍需单独授权。网络默认拒绝，按域名放行并由节点侧代理注入凭据。
5. **执行入口消费不可伪造的授权结果。** 调度器只接收已经完成规划、资源预留和授权检查的执行凭据，并把该次执行使用的策略快照带入审计记录。

## 局限

- `LocalYolo` 会扩大到主机 Home、直连网络和继承环境变量，`LocalHost` 也保留本机 Shell 与记录型直连网络。这类模式不适合直接搬到远程节点或多租户部署。
- IronClaw 将部分文件写权限交给挂载层而非规划器。实现 Wireyn 时应确认每个后端都执行同一套挂载检查，避免只采信上层策略。
- 持久审批的作用域不包含线程，WebUI 或 Slack 中授予的“始终允许”可作用于同一用户的多个线程。Wireyn 若要求跨渠道隔离，应把渠道或线程纳入授权策略，不能照搬该默认。
- 本轮只证明代码和契约表达了这些约束，未证明当前发行版、宿主机内核、代理配置和所有工具后端都能一致落实。端到端隔离、错误路径和绕过方式均未测试。

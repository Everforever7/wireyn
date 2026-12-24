# Happy · 受管会话与手机同步

静态审阅 [slopus/happy · 44da0584](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/LICENSE)（MIT）。范围是 [Original Happy CLI](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/README.md#L49-L68) 的 Codex 路线，桌面应用使用的 Happy Harness 另行维护。以下结论不外推到所有客户端。

## 接管边界

[runCodex](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/codex/runCodex.ts#L556) 创建 App Server 客户端。[启动代码](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/codex/codexAppServerClient.ts#L609-L653) 运行 codex app-server --listen stdio:// 并建立管道。[会话请求](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/codex/codexAppServerClient.ts#L812-L854) 区分 start 和 resume。[恢复逻辑](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/codex/resumeExistingThread.ts#L33-L57) 将返回的 codexThreadId 记录在会话元数据中。

这条路径适合手机延续由 CLI 托管的任务。它没有展示如何连接一个独立 Desktop 已经运行的进程。Wireyn 应分开保存自己的会话 ID、设备 ID、运行实例 ID、外部线程 ID 与轮次 ID。

## 值得借鉴的细节

- **配对**。CLI [生成临时密钥对](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/ui/auth.ts#L28-L30)，[二维码携带公钥](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/ui/auth.ts#L96-L104)，[解包响应](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/ui/auth.ts#L170-L203)。另见 [会话消息解密](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/api/apiSession.ts#L335-L369)。这仅是流程证据，未审计端到端安全性。Wireyn 需明确主控能读哪些内容，不能同时假定主控对密文不可见又能自动总结全部对话。
- **游标**。双方共用序号。[源码注释](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/api/apiSession.ts#L235-L244) 记录了一个漏消息场景。手机消息 1 尚未到达，节点先收到自己写入消息 2 的确认，此时把接收游标推进到 2 会漏掉 1。建议只推进连续收到并持久化的序号。
- **补取**。[after_seq 分页](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/api/apiSession.ts#L604-L649) 与 [写入回执](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/api/apiSession.ts#L687-L696) 分离。历史展示与触发新任务也应分离，避免重连时再次发送旧指令。
- **审批**。[权限处理器](https://github.com/slopus/happy/blob/44da05849b5255e7ba362d6cef5b3b7fd1ca2e92/packages/happy-cli/src/codex/utils/permissionHandler.ts#L101-L114) 以 toolCallId 登记待处理回调并更新状态。Wireyn 重启后应重新核对外部请求是否仍存在，不能仅凭数据库中的旧卡片恢复批准动作。

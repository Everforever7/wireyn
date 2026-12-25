import { deviceStatus } from "../logic/format.ts";
import React, { useEffect, useState } from "react";
import type { ClientScope } from "@wireyn/client";
import { QrCodeCard } from "../components/QrCodeCard.tsx";
import { formatRelativeTime } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import type { ThemeDensity, ThemeMode } from "../theme/tokens.ts";
import { useWireyn } from "../store/WireynProvider.tsx";

type SettingsViewProps = {
  onOpenMenu: () => void;
};

const ALL_CLIENT_SCOPES: { scope: ClientScope; label: string }[] = [
  { scope: "chat", label: "对话" },
  { scope: "activity", label: "活动" },
  { scope: "approve", label: "审批" },
  { scope: "devices:read", label: "查看设备" },
  { scope: "devices:manage", label: "管理设备节点" },
  { scope: "clients:manage", label: "管理客户端" },
];

export function SettingsView({ onOpenMenu }: SettingsViewProps) {
  const {
    connection,
    isDemo,
    identity,
    models,
    devices,
    devicesFresh,
    devicesSyncedAt,
    clients,
    lastSyncAt,
    hasScope,
    updateIdentity,
    setDefaultModel,
    refreshDevices,
    refreshClients,
    issueNodePairingCode,
    revokeNode,
    issueClientPairingCode,
    revokeClient,
    logout,
  } = useWireyn();

  const { mode, setMode, density, setDensity, packId, setPackId, packs } = useTheme();

  const [name, setName] = useState(identity?.name ?? "Wireyn");
  const [persona, setPersona] = useState(identity?.persona ?? "");
  const [savingIdentity, setSavingIdentity] = useState(false);

  const [nodeQr, setNodeQr] = useState<{ code: string; expiresAt: number } | null>(null);
  const [clientQr, setClientQr] = useState<{
    code: string;
    expiresAt: number;
    scopes: ClientScope[];
  } | null>(null);
  const [selectedScopes, setSelectedScopes] = useState<ClientScope[]>(() =>
    ALL_CLIENT_SCOPES.map(({ scope }) => scope).filter((scope) =>
      !scope.endsWith(":manage") && hasScope(scope)),
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (identity) {
      setName(identity.name);
      setPersona(identity.persona);
    }
  }, [identity?.name, identity?.persona]);

  const toggleScope = (scope: ClientScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const handleSaveIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingIdentity(true);
    setLocalError(null);
    try {
      await updateIdentity({ name: name.trim() || "Wireyn", persona });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingIdentity(false);
    }
  };

  const handleIssueNodeCode = async () => {
    setLocalError(null);
    try {
      const res = await issueNodePairingCode();
      setNodeQr({ code: res.code, expiresAt: Math.floor(Date.now() / 1000) + 300 });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleIssueClientCode = async () => {
    if (!selectedScopes.length) {
      setLocalError("请至少选择一项客户端权限");
      return;
    }
    setLocalError(null);
    try {
      const res = await issueClientPairingCode(selectedScopes);
      setClientQr({ code: res.code, expiresAt: res.expires_at, scopes: res.scopes });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            aria-label="打开侧栏"
            onClick={onOpenMenu}
          >
            ☰
          </button>
          <span className="topbar-title">设置</span>
        </div>
      </header>

      <div className="settings-scroll">
        <div className="settings-container">
          {localError ? (
            <div className="banner banner-error" style={{ borderRadius: "var(--wireyn-radius-md)" }}>
              <span>{localError}</span>
              <button type="button" className="btn btn-sm" onClick={() => setLocalError(null)}>
                关闭
              </button>
            </div>
          ) : null}

          {hasScope("chat") && (
          <section className="card">
            <h2 className="card-title">助手设定</h2>
            <p className="card-subtitle">一个实例只有一个持续身份，更换模型或客户端均沿用。</p>
            <form
              onSubmit={handleSaveIdentity}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div className="field">
                <label htmlFor="identity-name">助手名称</label>
                <input
                  id="identity-name"
                  type="text"
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="identity-persona">基础人格</label>
                <textarea
                  id="identity-persona"
                  className="textarea"
                  placeholder="描述你希望助手保持的交流风格与背景…"
                  value={persona}
                  onChange={(e) => setPersona(e.target.value)}
                />
              </div>
              <div className="row">
                <button type="submit" className="btn btn-primary btn-sm" disabled={savingIdentity}>
                  {savingIdentity ? "保存中…" : "保存设定"}
                </button>
              </div>
            </form>
          </section>
          )}

          <section className="card">
            <h2 className="card-title">外观与主题</h2>
            <p className="card-subtitle">
              界面配色、字体、圆角、阴影与密度均通过 `--wireyn-*` 变量驱动，已为后续主题包预留扩展位。
            </p>
            <div className="row-between">
              <span style={{ fontSize: "var(--wireyn-text-caption)" }}>明暗模式</span>
              <div className="segmented" role="group" aria-label="明暗模式">
                {(
                  [
                    ["light", "浅色"],
                    ["dark", "深色"],
                    ["system", "跟随系统"],
                  ] as [ThemeMode, string][]
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={mode === val ? "active" : ""}
                    onClick={() => setMode(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row-between">
              <span style={{ fontSize: "var(--wireyn-text-caption)" }}>信息密度</span>
              <div className="segmented" role="group" aria-label="信息密度">
                {(
                  [
                    ["comfortable", "舒适"],
                    ["compact", "紧凑"],
                  ] as [ThemeDensity, string][]
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={density === val ? "active" : ""}
                    onClick={() => setDensity(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row-between">
              <span style={{ fontSize: "var(--wireyn-text-caption)" }}>主题包</span>
              <select
                className="select"
                style={{ width: "auto", minWidth: 180 }}
                value={packId}
                onChange={(e) => setPackId(e.target.value)}
                aria-label="选择主题包"
              >
                {packs.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </section>

          {hasScope("chat") && (
          <section className="card">
            <h2 className="card-title">模型服务</h2>
            <p className="card-subtitle">
              此处配置仅用于服务端主助手对话、调度与摘要；各设备的本机 CLI 沿用各自独立配置。密钥保存在服务端，不在浏览器展示。
            </p>
            {!models || !models.configured ? (
              <div className="muted">服务端尚未配置可用模型服务。</div>
            ) : (
              <div>
                {models.models.map((m) => {
                  const isDefault = models.default_model === m.id;
                  return (
                    <div key={m.id} className="list-item">
                      <div>
                        <strong style={{ fontSize: "var(--wireyn-text-caption)" }}>
                          {m.label}
                        </strong>
                        <div className="muted">
                          {m.id} · {m.available ? "可用" : "不可用"}
                        </div>
                      </div>
                      {isDefault ? (
                        <span className="pill pill-success">默认</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!m.available}
                          onClick={() => void setDefaultModel(m.id)}
                        >
                          设为默认
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          )}

          {hasScope("devices:read") || hasScope("devices:manage") ? (
            <section className="card">
              <div className="row-between">
                <h2 className="card-title">设备节点</h2>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!hasScope("devices:read")}
                    onClick={() => void refreshDevices()}
                  >
                    刷新
                  </button>
                  {hasScope("devices:manage") ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void handleIssueNodeCode()}
                    >
                      生成节点配对码
                    </button>
                  ) : null}
                </div>
              </div>
              {!isDemo && hasScope("devices:read") ? (
                <div className="muted">
                  设备同步 · {devicesSyncedAt ? new Date(devicesSyncedAt).toLocaleString() : "尚未同步"}
                  {!devicesFresh ? " · 状态待确认，请刷新" : ""}
                </div>
              ) : null}
              {nodeQr ? (
                <QrCodeCard
                  title="设备节点一次性配对码"
                  code={nodeQr.code}
                  payload={JSON.stringify({
                    server: connection?.baseUrl ?? "",
                    code: nodeQr.code,
                    type: "node",
                  })}
                  expiresAt={nodeQr.expiresAt}
                  hint="在目标设备上用此码兑换节点令牌，再启动 wireyn-node。"
                  onClose={() => setNodeQr(null)}
                />
              ) : null}
              {!hasScope("devices:read") ? null : devices.length === 0 && devicesFresh ? (
                <div className="muted">暂无已配对设备节点</div>
              ) : (
                devices.map((d) => (
                  <div key={d.device_id} className="list-item">
                    <div>
                      <div className="row">
                        <strong style={{ fontSize: "var(--wireyn-text-caption)" }}>
                          {d.name}
                        </strong>
                        <span className={`pill ${d.revoked ? "pill-danger" : devicesFresh && d.online ? "pill-success" : "pill-muted"}`}>
                          {deviceStatus(d, devicesFresh)}
                        </span>
                      </div>
                      <div className="muted">
                        上次心跳：{formatRelativeTime(d.last_seen)} · 能力：
                        {d.capabilities.join(", ") || "无"}
                      </div>
                      {d.workspaces && d.workspaces.length > 0 ? (
                        <div className="muted">
                          Codex 执行范围：{d.workspaces.map((w) => w.name).join("、")}
                        </div>
                      ) : null}
                    </div>
                    {hasScope("devices:manage") && !d.revoked ? (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => {
                          if (window.confirm(`确认撤销节点「${d.name}」？`)) {
                            void revokeNode(d.device_id);
                          }
                        }}
                      >
                        撤销
                      </button>
                    ) : null}
                  </div>
                ))
              )}
            </section>
          ) : null}

          {hasScope("clients:manage") ? (
            <section className="card">
              <div className="row-between">
                <h2 className="card-title">客户端凭据（手机 / 网页）</h2>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void refreshClients()}
                  >
                    刷新
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleIssueClientCode()}
                  >
                    生成客户端配对码
                  </button>
                </div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {ALL_CLIENT_SCOPES.filter(({ scope }) => hasScope(scope)).map(({ scope, label }) => {
                  const active = selectedScopes.includes(scope);
                  return (
                    <button
                      key={scope}
                      type="button"
                      className={`chip ${active ? "active" : ""}`}
                      onClick={() => toggleScope(scope)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              {clientQr ? (
                <QrCodeCard
                  title="客户端一次性配对码"
                  code={clientQr.code}
                  payload={JSON.stringify({
                    server: connection?.baseUrl ?? "",
                    code: clientQr.code,
                    type: "client",
                  })}
                  expiresAt={clientQr.expiresAt}
                  hint={`权限：${clientQr.scopes.join(", ")}。手机端填写服务地址和配对码，浏览器打开本服务网页后输入配对码。`}
                  onClose={() => setClientQr(null)}
                />
              ) : null}
              {clients.length === 0 ? (
                <div className="muted">暂无客户端记录</div>
              ) : (
                clients.map((c) => (
                  <div key={c.client_id} className="list-item">
                    <div>
                      <div className="row">
                        <strong style={{ fontSize: "var(--wireyn-text-caption)" }}>
                          {c.name}
                        </strong>
                        {c.revoked ? (
                          <span className="pill pill-danger">已撤销</span>
                        ) : (
                          <span className="pill pill-success">有效</span>
                        )}
                      </div>
                      <div className="muted">
                        权限：{c.scopes.join(", ")} · 最近活跃：
                        {formatRelativeTime(c.last_seen)}
                      </div>
                    </div>
                    {!c.revoked ? (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => {
                          if (window.confirm(`确认撤销客户端「${c.name}」？`)) {
                            void revokeClient(c.client_id);
                          }
                        }}
                      >
                        撤销
                      </button>
                    ) : null}
                  </div>
                ))
              )}
            </section>
          ) : null}

          <section className="card">
            <h2 className="card-title">当前连接</h2>
            <div className="muted">
              模式：{isDemo ? "本地演示模式" : "真实服务"} · 地址：{connection?.baseUrl}
            </div>
            <div className="muted">
              会话与活动最近同步：{lastSyncAt ? formatRelativeTime(lastSyncAt) : "尚未同步"}
            </div>
            <div className="muted">
              持有权限：{connection?.scopes.join(", ") || "无"}
            </div>
            <div className="row">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => {
                  if (window.confirm("确认退出当前登录并清除本地保存的凭据？")) {
                    logout();
                  }
                }}
              >
                退出登录
              </button>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

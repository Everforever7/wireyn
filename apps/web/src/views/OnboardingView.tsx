import React, { useState } from "react";
import { connectionUrl, getPlatformBridge } from "../platform/bridge.ts";
import { parseQrPairingPayload } from "../logic/format.ts";
import { useWireyn } from "../store/WireynProvider.tsx";

type TabKey = "pairing" | "token";

export function OnboardingView() {
  const {
    defaultServerUrl,
    connectWithPairing,
    connectWithToken,
    startDemoMode,
    authExpiredNotice,
  } = useWireyn();

  const bridge = getPlatformBridge();
  const [tab, setTab] = useState<TabKey>("pairing");
  const [baseUrl, setBaseUrl] = useState(() => defaultServerUrl());
  const [code, setCode] = useState("");
  const [token, setToken] = useState("");
  const [deviceName, setDeviceName] = useState("Web 浏览器");
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCodeChange = (raw: string) => {
    const parsed = parseQrPairingPayload(raw);
    setError(null);
    if (parsed.serverUrl !== undefined) {
      try {
        setBaseUrl(connectionUrl(bridge, parsed.serverUrl));
      } catch (err) {
        setCode("");
        setError(String(err instanceof Error ? err.message : err));
        return;
      }
    }
    setCode(parsed.code);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      if (tab === "pairing") {
        await connectWithPairing({ baseUrl, code, name: deviceName, remember });
      } else {
        await connectWithToken({ baseUrl, token, name: deviceName, remember });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="onboarding-page">
      <div className="onboarding-card">
        <div>
          <h1 style={{ margin: 0, fontSize: "24px", fontWeight: 600 }}>Wireyn</h1>
          <p className="card-subtitle" style={{ marginTop: 6 }}>
            连接你的自托管助手实例。浏览器仅持有可随时撤销的客户端凭据。
          </p>
        </div>

        {authExpiredNotice ? (
          <div className="banner banner-error" style={{ borderRadius: "var(--wireyn-radius-md)" }}>
            <span>{authExpiredNotice}</span>
          </div>
        ) : null}

        <div className="segmented" role="tablist" aria-label="连接方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "pairing"}
            className={tab === "pairing" ? "active" : ""}
            onClick={() => setTab("pairing")}
            style={{ flex: 1 }}
          >
            配对码连接
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "token"}
            className={tab === "token" ? "active" : ""}
            onClick={() => setTab("token")}
            style={{ flex: 1 }}
          >
            已有客户端令牌
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {bridge.kind === "web" ? (
            <div className="muted">当前服务 · {baseUrl}</div>
          ) : (
            <div className="field">
              <label htmlFor="wireyn-server-url">服务地址</label>
              <input id="wireyn-server-url" type="url" className="input"
                value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required />
            </div>
          )}

          {tab === "pairing" ? (
            <>
              <div className="field">
                <label htmlFor="wireyn-pair-code">一次性配对码（或粘贴二维码内容）</label>
                <input
                  id="wireyn-pair-code"
                  type="text"
                  className="input"
                  placeholder="有效期 300 秒"
                  value={code}
                  onChange={(e) => handleCodeChange(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="wireyn-device-name">设备名称</label>
                <input
                  id="wireyn-device-name"
                  type="text"
                  className="input"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                />
              </div>
            </>
          ) : (
            <div className="field">
              <label htmlFor="wireyn-client-token">客户端 Bearer 令牌</label>
              <input
                id="wireyn-client-token"
                type="password"
                className="input"
                placeholder="请勿在此填入服务端 WIREYN_ADMIN_TOKEN"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                required
              />
            </div>
          )}

          <label
            className="row"
            style={{ fontSize: "var(--wireyn-text-caption)", color: "var(--wireyn-text-secondary)" }}
          >
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>记住客户端令牌（默认只在页面内存中使用。勾选后普通令牌保存在此浏览器，管理令牌仅保留在当前标签页）</span>
          </label>

          {error ? (
            <div className="banner banner-error" style={{ borderRadius: "var(--wireyn-radius-md)" }}>
              <span>{error}</span>
            </div>
          ) : null}

          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "正在连接..." : "连接 Wireyn"}
          </button>
        </form>

        <div style={{ borderTop: "1px solid var(--wireyn-border)", paddingTop: 14 }}>
          <button
            type="button"
            className="btn"
            style={{ width: "100%" }}
            disabled={submitting}
            onClick={startDemoMode}
          >
            体验本地演示模式
          </button>
        </div>
      </div>
    </div>
  );
}

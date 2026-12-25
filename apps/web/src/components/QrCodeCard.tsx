import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { formatRemainingSeconds } from "../logic/format.ts";

type QrCodeCardProps = {
  title: string;
  code: string;
  payload: string;
  expiresAt: number;
  hint: string;
  onClose?: () => void;
};

export function QrCodeCard({ title, code, payload, expiresAt, hint, onClose }: QrCodeCardProps) {
  const [dataUrl, setDataUrl] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    let mounted = true;
    QRCode.toDataURL(payload, { margin: 1, width: 220 })
      .then((url) => {
        if (mounted) setDataUrl(url);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [payload]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const expired = expiresAt <= nowSec;

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback: ignore if clipboard API unavailable.
    }
  };

  return (
    <div className="qr-card">
      {dataUrl ? <img className="qr-image" src={dataUrl} alt={`${title} 二维码`} /> : null}
      <div style={{ flex: 1, minWidth: 220, display: "flex", flexDirection: "column", gap: 8 }}>
        <div className="row-between">
          <strong style={{ fontSize: "var(--wireyn-text-caption)" }}>{title}</strong>
          <span className={`pill ${expired ? "pill-danger" : "pill-attention"}`}>
            {formatRemainingSeconds(expiresAt, nowSec)}
          </span>
        </div>
        <code className="pre-json" style={{ userSelect: "all" }}>
          {code}
        </code>
        <p className="muted" style={{ margin: 0 }}>
          {hint}
        </p>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={copyCode}>
            {copied ? "已复制" : "复制配对码"}
          </button>
          {onClose ? (
            <button type="button" className="btn btn-sm" onClick={onClose}>
              收起
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

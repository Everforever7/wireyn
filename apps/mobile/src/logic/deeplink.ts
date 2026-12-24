export type DeepLinkTarget =
  | { kind: "activity"; id: string }
  | { kind: "session"; id: string };

export function parseDeepLink(url: string | null | undefined): DeepLinkTarget | null {
  if (!url) return null;
  const trimmed = url.trim();
  const match = /^wireyn:\/\/(activity|session)\/([^/?#]+)(?:[?#].*)?$/.exec(trimmed);
  if (!match) return null;
  const kind = match[1];
  const rawId = match[2];
  if (!rawId) return null;
  let id: string;
  try {
    id = decodeURIComponent(rawId).trim();
  } catch {
    return null;
  }
  if (!id || id === "." || id === ".." || /[\x00-\x1f\x7f]/.test(id)) return null;
  if (kind === "activity") return { kind: "activity", id };
  if (kind === "session") return { kind: "session", id };
  return null;
}

export function buildDeepLink(target: DeepLinkTarget): string {
  return `wireyn://${target.kind}/${encodeURIComponent(target.id)}`;
}

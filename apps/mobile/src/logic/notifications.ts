export type NotificationKind = "needs_attention" | "completed" | "failed" | "unknown";

export type PrivacySafeNotification = {
  title: string;
  body: string;
  data: {
    url: string;
    activityId: string;
  };
};

/**
 * Build lock-screen-safe notifications.
 * Never include source code, approval parameters, command lines, or temporary session text.
 */
export function buildPrivacySafeNotification(
  kind: NotificationKind,
  activityId: string,
): PrivacySafeNotification {
  const url = `wireyn://activity/${encodeURIComponent(activityId)}`;
  switch (kind) {
    case "needs_attention":
      return {
        title: "Wireyn",
        body: "有一项活动等待你确认，点击查看详情。",
        data: { url, activityId },
      };
    case "completed":
      return {
        title: "Wireyn",
        body: "有一项活动已完成，点击查看结果。",
        data: { url, activityId },
      };
    case "failed":
      return {
        title: "Wireyn",
        body: "有一项活动执行失败，点击查看详情。",
        data: { url, activityId },
      };
    case "unknown":
      return {
        title: "Wireyn",
        body: "有一项活动状态待确认，点击查看详情。",
        data: { url, activityId },
      };
  }
}

import { useEffect, type Dispatch, type SetStateAction } from "react";
import type { Message, WireynClient } from "@wireyn/client";

export function useMessageStream(
  connection: WireynClient | null,
  activeSessionId: string,
  streamingMessageId: string | null,
  receive: (id: string, messages: Message[]) => void,
  refreshMessages: (id: string) => Promise<void>,
  setMessagesBySession: Dispatch<SetStateAction<Record<string, Message[]>>>,
  setLastError: (message: string) => void,
) {
  // Reattach on launch and session switches. Leaving a chat cancels observation only.
  useEffect(() => {
    const client = connection;
    const mid = streamingMessageId;
    const id = activeSessionId;
    if (!client || !mid) return;
    const controller = new AbortController();
    const signal = controller.signal;
    async function subscribe(client: WireynClient, mid: string) {
      try {
        for await (const event of client.streamMessage(id, mid, { signal })) {
          if (signal.aborted) return;
          if (event.event === "snapshot" || event.event === "done") {
            receive(id, [event.message]);
          } else {
            setMessagesBySession(prev => ({
              ...prev,
              [id]: (prev[id] ?? []).map(m => {
                if (m.id !== mid || m.status !== "streaming") return m;
                if (event.event === "activity_linked") return {...m, activity_id: event.activity_id};
                if (event.version !== m.version + 1) return m;
                return {...m, version: event.version, text: m.text + event.delta};
              }),
            }));
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          setLastError(error instanceof Error ? error.message : "订阅回复失败");
          await refreshMessages(id).catch(() => {});
        }
      }
    }
    void subscribe(client, mid);
    return () => controller.abort();
  }, [activeSessionId, streamingMessageId, receive, refreshMessages, connection, setMessagesBySession, setLastError]);

}

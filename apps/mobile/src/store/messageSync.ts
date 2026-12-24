import { mergeByVersion, type Message, type WireynClient } from "@wireyn/client";

// Only the page iterator can certify that all preceding changes were consumed.
// A POST response or a single SSE snapshot may skip unrelated messages.
export class MessageSync {
  private slots = new Map<string, { cursor: number; pending?: Promise<void>; controller: AbortController }>();

  invalidate(id: string) {
    this.slots.get(id)?.controller.abort();
    this.slots.delete(id);
  }

  close() {
    for (const id of this.slots.keys()) this.invalidate(id);
  }

  pull(client: Pick<WireynClient, "messagePages">, id: string, receive: (messages: Message[]) => void) {
    const slot = this.slots.get(id) ?? { cursor: 0, controller: new AbortController(), pending: undefined };
    if (slot.pending) return slot.pending;
    this.slots.set(id, slot);
    slot.pending = (async () => {
      for await (const page of client.messagePages(id, slot.cursor, 100, slot.controller.signal)) {
        if (slot.controller.signal.aborted) return;
        if (page.messages.length) receive(page.messages);
        slot.cursor = page.next_cursor;
      }
    })().finally(() => { slot.pending = undefined; });
    return slot.pending;
  }
}

export function mergeMessages(current: Message[], incoming: Message[], cleared: number) {
  const fresh = incoming.filter(m => m.seq > cleared);
  if (!fresh.length) return current;
  return mergeByVersion(current, fresh).sort((a, b) => a.seq - b.seq);
}

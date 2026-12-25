import { randomRequestId } from "./format.ts";

// A lost response does not imply a failed write. Keep the original request ID
// until the result is known, without persisting private drafts in the browser.
export class Submissions {
  private pending = new Map<string, { id: string; key: string; busy: boolean }>();

  async run<T>(
    target: string,
    payload: unknown,
    submit: (id: string) => Promise<T>,
    proposedId?: string,
  ): Promise<T> {
    const previous = this.pending.get(target);
    if (previous?.busy) throw new Error("正在提交，请等待响应");
    const key = JSON.stringify(payload);
    const entry = previous?.key === key ? previous : {
      id: proposedId ?? randomRequestId("req"), key, busy: false,
    };
    entry.busy = true;
    this.pending.set(target, entry);
    try {
      const result = await submit(entry.id);
      if (this.pending.get(target) === entry) this.pending.delete(target);
      return result;
    } finally {
      entry.busy = false;
    }
  }

  forget(target: string) {
    this.pending.delete(target);
  }
}

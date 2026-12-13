/** Serializes intake with turn retirement; native submissions remain the sole durable queue. */
export class WorkbenchInputLine {
  private readonly lines = new Map<string, Promise<unknown>>();
  private readonly pending = new Map<string, Set<Promise<unknown>>>();
  private readonly active = new Set<string>();
  begin(conversationId: string): void {
    this.active.add(conversationId);
  }
  private async serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.lines.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.lines.set(id, next);
    try {
      return await next;
    } finally {
      if (this.lines.get(id) === next) this.lines.delete(id);
    }
  }
  intake<T>(
    id: string,
    action: () => Promise<{ result: T; settled: Promise<unknown> }>,
  ): Promise<T> {
    return this.serial(id, async () => {
      if (!this.active.has(id))
        throw new Error('workbench-message-completed-explicit-continuation-required');
      if ((this.pending.get(id)?.size ?? 0) >= 100)
        throw new Error('workbench-message-intake-capacity');
      const accepted = await action();
      const items = this.pending.get(id) ?? new Set<Promise<unknown>>();
      this.pending.set(id, items);
      items.add(accepted.settled);
      void accepted.settled
        .catch(() => {})
        .finally(() => {
          items.delete(accepted.settled);
          if (!items.size) this.pending.delete(id);
        });
      return accepted.result;
    });
  }
  /** No accepted intake can race the owner's cleanup. This waits only its existing native submissions. */
  async retire(id: string): Promise<void> {
    for (;;) {
      const pending = await this.serial(id, async () => {
        const snapshot = [...(this.pending.get(id) ?? [])];
        if (!snapshot.length) this.active.delete(id);
        return snapshot;
      });
      if (!pending.length) return;
      // A successor is still live. Do not hold the intake line while waiting for native settlement.
      await Promise.allSettled(pending);
    }
  }
}

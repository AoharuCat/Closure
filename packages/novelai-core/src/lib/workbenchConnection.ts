import type {
  CommandSession,
  CommandEvent,
  EditingTarget,
  InvokeCommand,
} from '../shared/commands';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Identity of one refused save of this connection's existing author buffer. */
export class WorkbenchSaveFailure extends Error {
  constructor(
    readonly bufferId: string,
    readonly base: CommandSession,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
// Reapply only the user's delta. Revision increments belong to the main process.
function rebase(remote: CommandSession, base: CommandSession, local: CommandSession) {
  const tabs = remote.tabs
    .filter((t) => !base.tabs.some((b) => b.id === t.id) || local.tabs.some((l) => l.id === t.id))
    .map((t) => ({ ...t }));
  for (const tab of local.tabs) {
    const old = base.tabs.find((t) => t.id === tab.id);
    const target = tabs.find((t) => t.id === tab.id);
    if (!target) {
      if (!old || !same(old.project, tab.project)) tabs.push({ ...tab });
      continue;
    }
    if (!old) continue;
    for (const field of [
      'project',
      'displayName',
      'source',
      'originalProject',
      'savedDraft',
      'error',
      'viewState',
      'identity',
    ] as const)
      if (!same(old[field], tab[field])) Object.assign(target, { [field]: tab[field] });
    if (!same(old.project, tab.project)) target.updatedAt = tab.updatedAt;
  }
  if (
    !same(
      base.tabs.map((t) => t.id),
      local.tabs.map((t) => t.id),
    )
  ) {
    const order = local.tabs.map((t) => t.id);
    tabs.sort(
      (a, b) =>
        (order.includes(a.id) ? order.indexOf(a.id) : Infinity) -
        (order.includes(b.id) ? order.indexOf(b.id) : Infinity),
    );
  }
  const selected = local.activeTabId !== base.activeTabId ? local.activeTabId : remote.activeTabId;
  return {
    ...remote,
    tabs,
    activeTabId: tabs.some((t) => t.id === selected) ? selected : tabs[0]?.id || '',
  };
}

export function workbenchErrorMessage(message: string) {
  return message.includes('重新读取') ? '工作台保存失败，输入仍保留在界面，请稍后再试' : message;
}

export class WorkbenchConnection {
  private confirmed: CommandSession = { version: 2, tabs: [], activeTabId: '' };
  current: CommandSession = this.confirmed;
  // Diagnostic lineage for this dirty buffer; never native/CAS authority.
  private bufferId = crypto.randomUUID();
  private failedSave: WorkbenchSaveFailure | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  ready = false;
  notify: (message: string) => void = () => {};
  private initialized: Promise<void>;
  private resolveInitialized!: () => void;
  constructor(
    private invoke: InvokeCommand,
    private publish: (session: CommandSession) => void,
    private error: (message: string, failure?: WorkbenchSaveFailure) => void,
    private settled: (failure: WorkbenchSaveFailure) => void = () => {},
  ) {
    this.initialized = new Promise((resolve) => {
      this.resolveInitialized = resolve;
    });
  }
  hydrate(session: CommandSession) {
    const early = this.current !== this.confirmed ? this.current : null;
    this.confirmed = session;
    this.current = session;
    this.ready = true;
    if (early) {
      const tabs = [...session.tabs];
      for (const tab of early.tabs)
        if (!tabs.some((saved) => saved.identity === tab.identity)) tabs.push(tab);
      const selected = early.tabs.find((tab) => tab.id === early.activeTabId);
      this.current = {
        ...session,
        tabs,
        activeTabId:
          tabs.find((tab) => tab.identity === selected?.identity)?.id || session.activeTabId,
      };
      this.timer = setTimeout(
        () =>
          void this.flush().catch((e) => {
            if (!(e instanceof WorkbenchSaveFailure)) this.reportFailure(e);
          }),
        0,
      );
    }
    this.publish(this.current);
    this.resolveInitialized();
  }
  update(action: CommandSession | ((previous: CommandSession) => CommandSession)) {
    const next = typeof action === 'function' ? action(this.current) : action;
    if (next === this.current) return;
    this.current = next;
    this.publish(next);
    if (!this.ready) return;
    clearTimeout(this.timer);
    // Editors keep their unsaved text locally. Direct typing is batched; drag
    // previews never call update, so one commit follows the drop.
    const typing =
      typeof document !== 'undefined' &&
      document.activeElement?.matches('input,textarea,[contenteditable=true]');
    this.timer = setTimeout(
      () =>
        void this.flush().catch((e) => {
          if (!(e instanceof WorkbenchSaveFailure)) this.reportFailure(e);
        }),
      typing ? 180 : 0,
    );
  }
  private reportFailure(error: unknown) {
    if (error instanceof WorkbenchSaveFailure) {
      // A deferred catch from an older attempt cannot replace a newer failure
      // or re-publish one already covered by a successful acknowledgement.
      if (this.failedSave === error) this.error(error.message, error);
    } else this.error(error instanceof Error ? error.message : String(error));
  }
  async flush(): Promise<void> {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('nps:flush-text'));
    clearTimeout(this.timer);
    if (this.running) {
      await this.running;
      return this.flush();
    }
    if (!this.ready || this.current === this.confirmed) return;
    const base = this.confirmed,
      next = this.current;
    const bufferId = this.bufferId;
    this.running = (async () => {
      try {
        const failed = this.failedSave;
        const result = await this.invoke('workbench.commit', { base, next, bufferId });
        // The opaque project must still be compared with the author's actual edit base.
        // A conflicting remote session is recovery information, never overwrite permission.
        if (!result.ok) throw Error(workbenchErrorMessage(result.error.message));
        this.confirmed = result.data;
        this.bufferId = crypto.randomUUID();
        if (this.current === next) this.current = this.confirmed;
        else this.current = rebase(this.confirmed, next, this.current);
        if (failed && this.failedSave === failed && failed.bufferId === bufferId) {
          this.failedSave = undefined;
          this.settled(failed);
        }
        // No React state update on acknowledgement: only revision bookkeeping.
      } catch (cause) {
        const failure = new WorkbenchSaveFailure(bufferId, base, cause);
        this.failedSave = failure;
        this.reportFailure(failure);
        throw failure;
      }
    })();
    try {
      await this.running;
    } finally {
      this.running = undefined;
    }
    if (this.current !== this.confirmed) await this.flush();
  }
  receive(event: CommandEvent) {
    if (event.type !== 'workbench') return;
    const remote = event.session;
    const pending = this.current !== this.confirmed;
    if (!pending) {
      this.current = remote;
      this.confirmed = remote;
      this.publish(remote);
      return;
    }
    const local = this.current,
      before = this.confirmed;
    this.current = rebase(remote, before, local);
    // Retain the true base only for pending fields, including deleted tabs.
    // A simultaneous project edit must still be rejected on the first commit.
    this.confirmed = {
      ...remote,
      activeTabId:
        local.activeTabId !== before.activeTabId ? before.activeTabId : remote.activeTabId,
      tabs: remote.tabs
        .filter(
          (t) => before.tabs.some((b) => b.id === t.id) || !local.tabs.some((l) => l.id === t.id),
        )
        .map((tab) => {
          const old = before.tabs.find((t) => t.id === tab.id);
          const edited = local.tabs.find((t) => t.id === tab.id);
          if (!old) return tab;
          if (!edited) return old;
          const baseline = { ...tab };
          for (const field of [
            'project',
            'displayName',
            'source',
            'originalProject',
            'savedDraft',
            'error',
            'viewState',
            'identity',
          ] as const)
            if (!same(old[field], edited[field])) Object.assign(baseline, { [field]: old[field] });
          return baseline;
        }),
    };
    for (const old of before.tabs) {
      const edited = local.tabs.find((t) => t.id === old.id);
      if (!remote.tabs.some((t) => t.id === old.id) && edited && !same(old.project, edited.project))
        this.confirmed.tabs.push(old);
    }
    if (
      !same(
        before.tabs.map((t) => t.id),
        local.tabs.map((t) => t.id),
      )
    ) {
      const order = before.tabs.map((t) => t.id);
      this.confirmed.tabs.sort(
        (a, b) =>
          (order.includes(a.id) ? order.indexOf(a.id) : Infinity) -
          (order.includes(b.id) ? order.indexOf(b.id) : Infinity),
      );
    }
    this.publish(this.current);
  }
  async prepare() {
    await this.initialized;
    await this.flush();
    const result = await this.invoke('workbench.editing', {
      targets: editingTargets(this.current.activeTabId),
    });
    if (!result.ok) throw Error(result.error.message);
    // The editing acknowledgement can arrive after another local recipe edit.
    // Reuse the same CAS flush, then refuse any still-pending work at return.
    await this.flush();
    if (this.current !== this.confirmed || this.running) throw Error('Studio edits remain pending');
  }
  dispose() {
    clearTimeout(this.timer);
  }
  /** External-host lifetime handoff of this very upstream draft, never a second prompt store. */
  handoff(): { base: CommandSession; next: CommandSession } | null {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('nps:flush-text'));
    return this.ready && this.current !== this.confirmed
      ? structuredClone({ base: this.confirmed, next: this.current })
      : null;
  }
}

export function editingTargets(tabId: string): EditingTarget[] {
  if (!tabId) return [];
  const targets: EditingTarget[] = [];
  // 正在编辑的地方：按文本编辑的输入框、正在改的段落、Tag 的编辑浮层、正在加的 Tag、正在改的角色名
  for (const node of document.querySelectorAll<HTMLElement>(
    '.tx-wrap:has(textarea:focus),.blk.on[data-block],.tag-pop [data-command-scope],.tag.input:has(input),.char-name:has(input)',
  )) {
    if (!node.checkVisibility()) continue;
    const scope =
      node.dataset.commandScope || node.closest<HTMLElement>('[data-wb-scope]')?.dataset.wbScope;
    const block =
      node.dataset.commandBlock ??
      node.closest<HTMLElement>('[data-block]')?.dataset.block?.split(':')[1];
    targets.push({
      tabId,
      ...(scope ? { scope } : {}),
      ...(block !== undefined ? { block: Number(block) } : {}),
    });
  }
  return targets;
}

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Json, PiAuthorityBinding } from '@closure/shared-contracts';
import type { GitRestoreInput } from '@closure/shared-contracts';
import type { SourceWorkIdentity } from '@closure/shared-contracts/contracts/source-lifecycle';
import type { L3CapturedNativeProjectAuthorization as CapturedNativeProjectAuthorization } from '@closure/shell-core/core/l3RuntimePorts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

export type NativeRestoreResourceKind =
  | 'project'
  | 'agent'
  | 'native'
  | 'materials'
  | 'backup'
  | 'transcripts'
  | 'watchers'
  | 'legacy-durable';
export interface NativeRestoreResourceHold {
  drain(): Promise<void>;
  /** Strict close after every accepted producer's actual settlement has joined. */
  finishDrain?(): Promise<void>;
  assertSealed(): void;
  release(): void | Promise<void>;
}
const required: NativeRestoreResourceKind[] = [
  'project',
  'agent',
  'native',
  'materials',
  'backup',
  'transcripts',
  'watchers',
];
class RestoreOwner {
  readonly projectPath: string;
  readonly latchReason: string;
  readonly request: GitRestoreInput;
  readonly work: Extract<SourceWorkIdentity, { namespace: 'project' }>;
  readonly #holds: Partial<Record<NativeRestoreResourceKind, NativeRestoreResourceHold>> = {};
  #state: 'sealed' | 'draining' | 'drained' | 'finalizing' | 'closed' = 'sealed';
  #armed:
    | {
        artifactHash: string;
        authorityHash: string;
        actor: string;
        conversationId: string;
        requestId: string;
      }
    | undefined;
  constructor(
    request: GitRestoreInput,
    readonly capture: CapturedNativeProjectAuthorization,
    work: SourceWorkIdentity,
  ) {
    capture.assertCurrent();
    if (
      work.namespace !== 'project' ||
      path.resolve(request.projectPath) !== path.resolve(capture.projectPath)
    )
      throw new Error('restore-owner-project-mismatch');
    this.projectPath = path.resolve(capture.projectPath);
    this.request = Object.freeze({ ...request, projectPath: this.projectPath });
    this.work = Object.freeze({ ...work });
    this.latchReason = `git-restore:${createHash('sha256').update(request.actionId).digest('hex')}`;
  }
  attach(kind: NativeRestoreResourceKind, hold: NativeRestoreResourceHold): void {
    if (this.#state !== 'sealed' || this.#holds[kind])
      throw new Error('restore-owner-resource-conflict');
    hold.assertSealed();
    this.#holds[kind] = hold;
  }
  assertSealed(): void {
    if (this.#state === 'closed') throw new Error('restore-owner-closed');
    for (const hold of Object.values(this.#holds)) hold!.assertSealed();
  }
  async drain(): Promise<void> {
    this.assertSealed();
    if (this.#state !== 'sealed' || required.some((kind) => !this.#holds[kind]))
      throw new Error('restore-owner-resource-unqualified');
    this.#state = 'draining';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const results = await Promise.race([
      Promise.allSettled(required.map((kind) => this.#holds[kind]!.drain())),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('restore-drain-timeout')), 30_000);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    const failed = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed.length)
      throw new AggregateError(
        failed.map((result) => result.reason),
        'restore-drain-failed',
      );
    this.assertSealed();
    for (const hold of Object.values(this.#holds)) await hold?.finishDrain?.();
    this.assertSealed();
    this.#state = 'drained';
  }
  assertResourceDrained(kind: NativeRestoreResourceKind): void {
    this.assertDrained();
    if (!this.#holds[kind]) throw new Error('restore-resource-not-qualified');
    this.#holds[kind]!.assertSealed();
  }
  arm(
    artifact: Json,
    authority: PiAuthorityBinding,
    conversationId: string,
    requestId: string,
  ): void {
    this.assertDrained();
    if (this.#armed) throw new Error('restore-original-already-armed');
    this.#armed = {
      artifactHash: nativeSourceHash(artifact),
      authorityHash: nativeSourceHash(authority),
      actor: authority.actor,
      conversationId,
      requestId,
    };
  }
  assertDrained(): void {
    this.assertSealed();
    if (this.#state !== 'drained') throw new Error('restore-owner-not-drained');
  }
  qualify(tx: BetterSqliteTransactionContext, input: NativeRestoreWriteQualification): void {
    this.assertDrained();
    this.capture.assertCurrent();
    const armed = this.#armed;
    const artifact = input.artifact as { packet?: Record<string, unknown> };
    const packet = artifact?.packet;
    if (
      !armed ||
      input.projectPath !== this.projectPath ||
      input.actor !== armed.actor ||
      input.conversationId !== armed.conversationId ||
      input.requestId !== armed.requestId ||
      nativeSourceHash(input.artifact) !== armed.artifactHash ||
      nativeSourceHash(input.expectedAuthority) !== armed.authorityHash ||
      !packet ||
      packet.purpose !== 'git-restore' ||
      packet.projectPath !== this.projectPath ||
      packet.actionId !== this.request.actionId ||
      packet.targetOid !== this.request.targetOid ||
      packet.budget !== null ||
      nativeSourceHash(packet.work) !== nativeSourceHash(this.work)
    )
      throw new Error('restore-original-owner-mismatch');
    const latch = tx.getSync<{ latched: number; reason: string }>(
      'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
    );
    if (latch?.latched !== 1 || latch.reason !== this.latchReason)
      throw new Error('restore-original-latch-mismatch');
    const authority = input.expectedAuthority;
    if (
      authority.scope !== 'conversation' ||
      authority.scopeId !== input.conversationId ||
      authority.role !== 'git-restore' ||
      nativeSourceHash(authority.permissions) !== nativeSourceHash(['readonly']) ||
      authority.revisions['closure.git-restore-action'] !== armed.artifactHash
    )
      throw new Error('restore-original-authority-mismatch');
  }
  /** After source aftermath, keep the original project fence while releasing producers. */
  async beginRelease(): Promise<void> {
    this.assertDrained();
    this.#state = 'finalizing';
    for (const kind of (Object.keys(this.#holds) as NativeRestoreResourceKind[]).reverse())
      if (kind !== 'project') await this.#holds[kind]?.release();
  }
  /** Phase facts remain writable under the held project fence, never another author original. */
  assertPhaseCurrent(): void {
    if (this.#state === 'drained') this.assertDrained();
    else if (this.#state === 'finalizing') this.#holds.project!.assertSealed();
    else throw new Error('restore-phase-owner-unqualified');
  }
  get finalizing(): boolean {
    return this.#state === 'finalizing';
  }
  completeRelease(): void {
    if (this.#state !== 'finalizing') throw new Error('restore-release-not-prepared');
    this.#holds.project!.release();
    this.#state = 'closed';
  }
  async release(): Promise<void> {
    await this.beginRelease();
    this.completeRelease();
  }
}
/** Opaque in-process maintenance ownership. It is never accepted from renderer data. */
export type NativeRestoreWriteOwner = RestoreOwner;
export interface NativeRestoreWriteQualification {
  projectPath: string;
  actor: string;
  conversationId: string;
  requestId: string;
  artifact: Json;
  expectedAuthority: PiAuthorityBinding;
}
export function createNativeRestoreWriteOwner(
  request: GitRestoreInput,
  capture: CapturedNativeProjectAuthorization,
  work: SourceWorkIdentity,
): NativeRestoreWriteOwner {
  return new RestoreOwner(request, capture, work);
}
export function qualifyNativeRestoreWriteOwnerInTx(
  tx: BetterSqliteTransactionContext,
  token: NativeRestoreWriteOwner,
  input: NativeRestoreWriteQualification,
): void {
  if (!(token instanceof RestoreOwner)) throw new Error('restore-owner-unqualified');
  token.qualify(tx, input);
}

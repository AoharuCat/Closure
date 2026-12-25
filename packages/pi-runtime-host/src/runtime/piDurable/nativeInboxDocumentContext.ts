import { AsyncLocalStorage } from 'node:async_hooks';
import type { NativeOriginalRequestBookend } from './nativeOriginalRequestBookend';

export interface NativeInboxDocumentContext {
  readonly kind: 'native-inbox';
  readonly projectPath: string;
  readonly work: Readonly<{ namespace: 'project'; workId: string; registryId: string }>;
  readonly original: NativeOriginalRequestBookend['original'];
  readonly assertCurrent: () => void;
}
export interface NativeInboxDocumentDelivery {
  assertCurrent(): void;
  release(): void;
}
interface DocumentReadScope {
  context: NativeInboxDocumentContext;
  active: boolean;
  retained: boolean;
  assertReadCurrent?: () => void;
}
const scopes = new AsyncLocalStorage<DocumentReadScope>();

/** Main-only actual native tool intake; not a transported ToolContext field. */
export async function withNativeInboxDocumentContext<T>(
  context: NativeInboxDocumentContext,
  execute: () => Promise<T>,
): Promise<{ result: T; delivery: NativeInboxDocumentDelivery }> {
  context.assertCurrent();
  const scope: DocumentReadScope = { context, active: true, retained: true };
  scope.context = Object.freeze({
    ...context,
    assertCurrent() {
      if (!scope.retained) throw new Error('native-inbox-context-expired');
      context.assertCurrent();
    },
  });
  return scopes.run(scope, async () => {
    try {
      const result = await execute();
      const delivery = Object.freeze({
        assertCurrent() {
          scope.context.assertCurrent();
          scope.assertReadCurrent?.();
        },
        release() {
          scope.retained = false;
        },
      });
      delivery.assertCurrent();
      return { result, delivery };
    } catch (error) {
      scope.retained = false;
      throw error;
    } finally {
      scope.active = false;
    }
  });
}

/** Main adapter binds the actual Task10 binary/artifact receipt through the
 * outer caller's last await. This is a transient read guard, not a write grant. */
export function bindNativeInboxDocumentRead(assertCurrent: () => void): void {
  const scope = scopes.getStore();
  if (!scope?.active) throw new Error('native-inbox-context-expired');
  scope.context.assertCurrent();
  assertCurrent();
  scope.assertReadCurrent = assertCurrent;
}
export function currentNativeInboxDocumentContext(): NativeInboxDocumentContext | undefined {
  const scope = scopes.getStore();
  if (!scope) return undefined;
  if (!scope.active) throw new Error('native-inbox-context-expired');
  scope.context.assertCurrent();
  return scope.context;
}

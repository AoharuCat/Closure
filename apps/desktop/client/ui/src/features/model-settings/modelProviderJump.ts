export type Step2ProviderJumpTarget = 'antigravity' | 'claude' | 'chatGPT' | 'google' | 'api';

type JumpListener = (target: Step2ProviderJumpTarget) => void;

let pendingJumpTarget: Step2ProviderJumpTarget | null = null;
const listeners = new Set<JumpListener>();

export function requestModelProviderJump(target: Step2ProviderJumpTarget): void {
  pendingJumpTarget = target;
  for (const listener of listeners) {
    listener(target);
  }
}

export function consumeModelProviderJump(): Step2ProviderJumpTarget | null {
  const target = pendingJumpTarget;
  pendingJumpTarget = null;
  return target;
}

export function subscribeModelProviderJump(listener: JumpListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

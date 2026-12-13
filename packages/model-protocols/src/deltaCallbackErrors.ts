import type { GenerationDelta } from './types';

const deltaCallbackErrors = new WeakSet<object>();

export function invokeOnDelta(onDelta: (d: GenerationDelta) => void, d: GenerationDelta): void {
  try {
    onDelta(d);
  } catch (err) {
    console.error(
      '[model-protocols] onDelta callback threw (program error; rethrowing as-is)',
      err,
    );
    if (err instanceof Object) deltaCallbackErrors.add(err);
    throw err;
  }
}

export function isDeltaCallbackError(err: unknown): boolean {
  return err instanceof Object && deltaCallbackErrors.has(err);
}

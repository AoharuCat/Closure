/** Read-side author display only; never persisted or included in model context. */
export type AgentMessageNativeOutcome =
  | { readonly status: 'failed' | 'aborted'; readonly errorMessage?: string }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'history-unavailable'
        | 'witness-mismatch'
        | 'entry-missing'
        | 'entry-invalid'
        | 'window-exhausted';
    };

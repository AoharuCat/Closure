import { useToastStore, type ToastLevel } from '../../store/toastStore';

export type AppToastAction = {
  label: string;
  onClick: () => void;
};

export interface ShowAppToastOptions {
  message: string;
  level?: ToastLevel;
  duration?: number;
  action?: AppToastAction;
  secondaryAction?: AppToastAction;
}

/**
 * Imperative toast trigger forwarding directly into the single `toastStore` queue
 * (presented by the mounted Fluent `<Toast />` shell in `shared/components/Toast.tsx`).
 * Preserved as a thin facade for `features/cocreation/**` and other callers.
 */
export function showAppToast(options: ShowAppToastOptions): void {
  useToastStore
    .getState()
    .showToast(
      options.message,
      options.level ?? 'info',
      options.duration,
      options.action,
      options.secondaryAction,
    );
}

export function dismissAppToast(id: string): void {
  useToastStore.getState().dismissToast(id);
}

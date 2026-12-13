import { create } from 'zustand';
import { rememberConfirmInvokingFocus, restoreConfirmInvokingFocus } from './confirmFocus';

export type ConfirmChoiceOption = {
  value: string;
  label: string;
};

export type ConfirmChoiceConfig = {
  label: string;
  options: readonly ConfirmChoiceOption[];
  defaultValue: string;
};

export type ConfirmOptions = {
  title: string;
  message: string;
  preserveLineBreaks?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'default';
  choice?: ConfirmChoiceConfig;
};

export type ConfirmWithChoiceResult = {
  confirmed: boolean;
  choice?: string;
};

type ConfirmState = {
  confirmOpen: boolean;
  confirmOptions: ConfirmOptions | null;
  confirmResolve: ((value: boolean) => void) | null;
  confirmChoiceResolve: ((value: ConfirmWithChoiceResult) => void) | null;
  requestConfirm: (options: ConfirmOptions) => Promise<boolean>;
  requestConfirmWithChoice: (options: ConfirmOptions) => Promise<ConfirmWithChoiceResult>;
  resolveConfirm: (value: boolean, choice?: string) => void;
};

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  confirmOpen: false,
  confirmOptions: null,
  confirmResolve: null,
  confirmChoiceResolve: null,
  requestConfirm: (options) =>
    new Promise<boolean>((resolve) => {
      rememberConfirmInvokingFocus();
      set({
        confirmOpen: true,
        confirmOptions: options,
        confirmResolve: resolve,
        confirmChoiceResolve: null,
      });
    }),
  requestConfirmWithChoice: (options) =>
    new Promise<ConfirmWithChoiceResult>((resolve) => {
      rememberConfirmInvokingFocus();
      set({
        confirmOpen: true,
        confirmOptions: options,
        confirmResolve: (confirmed) =>
          resolve({ confirmed, choice: confirmed ? options.choice?.defaultValue : undefined }),
        confirmChoiceResolve: resolve,
      });
    }),
  resolveConfirm: (value, choice) => {
    restoreConfirmInvokingFocus();
    const { confirmResolve, confirmChoiceResolve, confirmOptions } = get();
    const resolvedChoice = value ? (choice ?? confirmOptions?.choice?.defaultValue) : undefined;
    if (confirmChoiceResolve) {
      confirmChoiceResolve({ confirmed: value, choice: resolvedChoice });
    } else if (confirmResolve) {
      confirmResolve(value);
    }
    set({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
  },
}));

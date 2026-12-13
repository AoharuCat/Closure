import type {
  ClosureDesktopApi,
  ElectronCreditNoticeItem,
  ElectronCreditNoticeResponse,
  ImportFileBufferEntry,
  PickedImportFile,
} from '@closure/shared-contracts';

export type {
  ElectronCreditNoticeItem,
  ElectronCreditNoticeResponse,
  ImportFileBufferEntry,
  PickedImportFile,
};

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

export {};

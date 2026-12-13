import { parse as load } from 'yaml';
import { appHelpDocumentSchema, lookupAppHelp } from '@closure/shared-contracts';
import en from '../../../ui/src/shared/i18n/en-US/guide.yaml?raw';
import zh from '../../../ui/src/shared/i18n/zh-CN/guide.yaml?raw';

function document(raw: string) {
  const root = load(raw) as { guide?: unknown };
  return appHelpDocumentSchema.parse(root.guide);
}

// Vite bundles these exact UI catalogues as strings: no runtime path lookup, user file, or network.
const documents = [
  {
    locale: 'en-US',
    source: 'apps/desktop/client/ui/src/shared/i18n/en-US/guide.yaml',
    document: document(en),
  },
  {
    locale: 'zh-CN',
    source: 'apps/desktop/client/ui/src/shared/i18n/zh-CN/guide.yaml',
    document: document(zh),
  },
];

export function queryAppHelp(input: unknown) {
  return lookupAppHelp(documents, input);
}

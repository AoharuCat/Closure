import { Button, FluentIcon, Input } from '../../shared/components/fluent';
import type { KeyDraftHeader } from './utils';

// Keep row keys bound to object identity so deleting an upper header preserves lower input focus.
const headerRowKeyMap = new WeakMap<object, string>();
let headerRowSeq = 0;

function headerRowKey(header: KeyDraftHeader): string {
  let key = headerRowKeyMap.get(header);
  if (key === undefined) {
    headerRowSeq += 1;
    key = `header-row-${headerRowSeq}`;
    headerRowKeyMap.set(header, key);
  }
  return key;
}

interface CustomHeadersEditorProps {
  headers: KeyDraftHeader[];
  onUpdate: (index: number, values: Partial<KeyDraftHeader>) => void;
  onRemove: (index: number) => void;
  onAdd: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Inline HTTP custom-header editor for custom/compatible API provider connections. */
export function CustomHeadersEditor({
  headers,
  onUpdate,
  onRemove,
  onAdd,
  t,
}: CustomHeadersEditorProps) {
  return (
    <div className="provider-headers">
      <span className="provider-headers__title">{t('settings.customHeadersSection')}</span>
      {headers.length === 0 ? (
        <span className="provider-headers__hint">{t('settings.customHeadersEmpty')}</span>
      ) : (
        headers.map((header, index) => (
          <div key={headerRowKey(header)} className="headers-editor-row provider-headers__row">
            <Input
              value={header.name}
              placeholder="X-Route-Tag"
              aria-label={t('settings.customHeaderName')}
              onChange={(e) => onUpdate(index, { name: e.target.value })}
            />
            <Input
              value={header.value}
              placeholder="closure"
              aria-label={t('settings.customHeaderValue')}
              onChange={(e) => onUpdate(index, { value: e.target.value })}
            />
            <Button
              type="button"
              appearance="subtle"
              icon={<FluentIcon name="delete" />}
              onClick={() => onRemove(index)}
              aria-label={t('settings.customHeaderRemove')}
              title={t('settings.customHeaderRemove')}
            />
          </div>
        ))
      )}
      <div className="provider-headers__actions">
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={<FluentIcon name="add" />}
          onClick={onAdd}
        >
          {t('settings.customHeaderAdd')}
        </Button>
      </div>
      <span className="provider-headers__hint">{t('settings.customHeadersHint')}</span>
    </div>
  );
}

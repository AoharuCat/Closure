import { useRef, useState, type DragEvent } from 'react';
import type { DeepReadingDocCandidate, DeepReadingDocSource } from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import { DeepCreativeTrackField } from './DeepCreativeTrackField';
import { Button, Field, FluentIcon, Textarea } from '../../../shared/components/fluent';
import { FieldError } from '../../../shared/components/feedback';
import { MATERIALS_PROJECT_IMPORT_ACCEPT } from '../../../shared/api/materials';

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

const SOURCE_LABEL_KEYS: Record<DeepReadingDocSource, string> = {
  project_material: 'deepCreative.v2.readWorkspace.sourceProjectMaterial',
  global_material: 'deepCreative.v2.readWorkspace.sourceGlobalMaterial',
  inbox: 'deepCreative.v2.readWorkspace.sourceInbox',
  research: 'deepCreative.v2.readWorkspace.sourceResearch',
  reference: 'deepCreative.v2.readWorkspace.sourceReference',
  mineru: 'deepCreative.v2.readWorkspace.sourceMineru',
};

function resolveSourceTone(source: DeepReadingDocSource): 'neutral' | 'inbox' | 'derived' {
  if (source === 'inbox') return 'inbox';
  if (source === 'project_material' || source === 'global_material') return 'neutral';
  return 'derived';
}

export interface DeepReadLauncherCardProps {
  t: TranslateFn;
  docs: DeepReadingDocCandidate[];
  docsLoading: boolean;
  selectedDocIds: string[];
  focusPrompt: string;
  onFocusPromptChange: (value: string) => void;
  isDualTrack: boolean;
  requestedTrack: SessionTrackScope;
  onRequestedTrackChange: (track: SessionTrackScope) => void;
  importing: boolean;
  importError: string | null;
  diReadingStartingCount: number;
  onToggleDoc: (docId: string) => void;
  onPickFiles: () => Promise<boolean>;
  onDropFiles: (files: readonly File[]) => Promise<void>;
  onStartSession: () => void | Promise<void>;
}

export function DeepReadLauncherCard({
  t,
  docs,
  docsLoading,
  selectedDocIds,
  focusPrompt,
  onFocusPromptChange,
  isDualTrack,
  requestedTrack,
  onRequestedTrackChange,
  importing,
  importError,
  diReadingStartingCount,
  onToggleDoc,
  onPickFiles,
  onDropFiles,
  onStartSession,
}: DeepReadLauncherCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length > 0) void onDropFiles(files);
  };

  const handlePickClick = async () => {
    const handled = await onPickFiles();
    if (!handled) fileInputRef.current?.click();
  };

  const isCompactDropzone = docs.length > 0 && !dragActive;

  return (
    <section className="di-read-start-card" data-testid="di-read-launcher-card">
      <h3 className="di-section-title">{t('deepCreative.v2.readWorkspace.newSessionTitle')}</h3>

      <div
        className={`di-read-dropzone${isCompactDropzone ? ' is-compact' : ''}${dragActive ? ' is-drag-over' : ''}${importing ? ' is-busy' : ''}`}
        data-testid="di-read-dropzone"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept={MATERIALS_PROJECT_IMPORT_ACCEPT}
          data-testid="di-read-file-input"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = '';
            if (files.length > 0) void onDropFiles(files);
          }}
        />
        <FluentIcon name="upload" className="di-read-dropzone__icon" />
        <div className="di-read-dropzone__copy">
          <span className="di-read-dropzone__title">
            {dragActive
              ? t('deepCreative.v2.readWorkspace.dropzoneActive')
              : importing
                ? t('deepCreative.v2.readWorkspace.importingFiles')
                : isCompactDropzone
                  ? t('deepCreative.v2.readWorkspace.dropzoneCompactTitle')
                  : t('deepCreative.v2.readWorkspace.dropzoneTitle')}
          </span>
          {!isCompactDropzone && (
            <span className="di-read-dropzone__hint">
              {t('deepCreative.v2.readWorkspace.dropzoneHint')}
            </span>
          )}
        </div>
        <Button
          size="small"
          appearance="secondary"
          className="di-read-dropzone__btn"
          icon={<FluentIcon name="folder" />}
          disabled={importing}
          data-testid="di-read-pick-files-btn"
          onClick={() => void handlePickClick()}
        >
          {importing
            ? t('deepCreative.v2.readWorkspace.importingFiles')
            : t('deepCreative.v2.readWorkspace.pickFilesBtn')}
        </Button>
      </div>

      {importError && (
        <FieldError className="di-read-import-error" data-testid="di-read-import-error">
          {importError}
        </FieldError>
      )}

      <div className="di-materials-picker">
        <span className="di-field-label">{t('deepCreative.v2.readWorkspace.selectDocsLabel')}</span>
        {docs.length > 0 ? (
          <div className="di-read-doc-list" data-testid="di-read-doc-list">
            {docs.map((doc) => {
              const picked = selectedDocIds.includes(doc.docId);
              const tone = resolveSourceTone(doc.source);
              return (
                <Button
                  key={doc.docId}
                  type="button"
                  size="small"
                  appearance={picked ? 'secondary' : 'transparent'}
                  className={`di-read-doc-row${picked ? ' is-active' : ''}`}
                  aria-pressed={picked}
                  data-doc-id={doc.docId}
                  data-doc-source={doc.source}
                  onClick={() => onToggleDoc(doc.docId)}
                >
                  <span
                    className={`di-read-doc-row__checkbox${picked ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {picked ? <FluentIcon name="check" filled width={11} height={11} /> : null}
                  </span>
                  <span className="di-read-doc-row__body">
                    <span className="di-read-doc-row__title" title={doc.relPath || doc.title}>
                      {doc.title}
                    </span>
                    <span className="di-read-doc-row__meta">
                      <span className="di-read-source-pill" data-source-tone={tone}>
                        {t(SOURCE_LABEL_KEYS[doc.source])}
                      </span>
                      {doc.pageCount > 0 && (
                        <span className="di-read-doc-row__pages">
                          {t('deepCreative.v2.readWorkspace.pageCountLabel', {
                            count: doc.pageCount,
                          })}
                        </span>
                      )}
                    </span>
                  </span>
                </Button>
              );
            })}
          </div>
        ) : !docsLoading ? (
          <p className="di-read-empty-docs" data-testid="di-read-empty-docs">
            {t('deepCreative.v2.readWorkspace.emptyDocsHint')}
          </p>
        ) : null}
      </div>

      <Field label={t('deepCreative.v2.readWorkspace.focusPromptLabel')}>
        <Textarea
          rows={2}
          value={focusPrompt}
          onChange={(_, d) => onFocusPromptChange(d.value)}
          placeholder={t('deepCreative.v2.readWorkspace.focusPromptPlaceholder')}
          data-testid="di-read-focus-prompt"
        />
      </Field>

      <DeepCreativeTrackField
        visible={isDualTrack}
        value={requestedTrack}
        onChange={onRequestedTrackChange}
        testIdPrefix="di-read-track"
        t={t}
      />

      <div className="di-read-start-actions">
        <div className="di-launcher__actions di-read-start-actions__row">
          <Button
            appearance="primary"
            className="di-read-start-btn"
            icon={<FluentIcon name="book" />}
            disabled={selectedDocIds.length === 0 || importing}
            data-testid="di-start-reading-btn"
            onClick={() => void onStartSession()}
          >
            {t('deepCreative.v2.readWorkspace.startReadingBtn')}
          </Button>
          {diReadingStartingCount > 0 && (
            <span className="di-read-starting-banner" data-testid="di-reading-starting-hint">
              {`${t('deepCreative.v2.readWorkspace.startingReadingBtn')} (${diReadingStartingCount})`}
            </span>
          )}
        </div>
        <p className="di-read-auto-sync-hint" data-testid="di-read-auto-sync-hint">
          {t('deepCreative.v2.readWorkspace.autoSyncHint')}
        </p>
      </div>
    </section>
  );
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  AtlasFilePreview,
  AtlasFileSaveResult,
  AtlasManagedImageAdoptionRequest,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import {
  isBaseImagePlacement,
  remapAtlasImageControlPoints,
  retainNormalizedAtlasImagePlacement,
  type AtlasImageControlPoint,
  type MapDocument,
} from '@closure/shared-contracts/atlas';
import {
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Spinner,
  makeStyles,
} from '../../shared/components/fluent';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import type { AtlasMessages } from './messages';
import type { AtlasFilePort } from './ports';

const useAtlasFilesMenuStyles = makeStyles({
  popoverSurface: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: '196px',
    padding: 'var(--space-2xs)',
  },
});

function isEscapeDismissBlocked(event?: { defaultPrevented?: boolean }): boolean {
  return (
    Boolean(event?.defaultPrevented) ||
    useModalStackStore.getState().hasAnyModal() ||
    useConfirmStore.getState().confirmOpen ||
    hasActiveBlockingModal()
  );
}

type PointInput = { pixelX: string; pixelY: string; planeX: string; planeY: string };
const emptyPoints = (): [PointInput, PointInput, PointInput] => [
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
];

export interface AtlasFilesProps {
  port: AtlasFilePort;
  enabled: boolean;
  canExport: boolean;
  scopeKey: string;
  messages: AtlasMessages;
  adoption?: { map: MapDocument; revision: number };
  onAdopt?(
    input: Omit<AtlasManagedImageAdoptionRequest, 'operationId'>,
    complete: () => void,
  ): Promise<void>;
  archiveReview?(previewId: string, complete: () => void, unavailable: boolean): ReactNode;
  capturePng(signal: AbortSignal): Promise<{ mapId: string; revision: number; bytes: Uint8Array }>;
}

/** Preview handles never become asset paths, editing authority or an implicit import. */
export function useAtlasFilesController({
  port,
  enabled,
  canExport,
  scopeKey,
  capturePng,
  messages: m,
  adoption,
  onAdopt,
  archiveReview,
}: AtlasFilesProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [save, setSave] = useState<AtlasFileSaveResult>();
  const [preview, setPreview] = useState<AtlasFilePreview>();
  const [image, setImage] = useState<Blob>();
  const [imageUrl, setImageUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const [unknown, setUnknown] = useState(false);
  const [mapping, setMapping] = useState<'' | 'retain-normalized' | 'control-points'>('');
  const [points, setPoints] = useState(emptyPoints);
  const [invalidMapping, setInvalidMapping] = useState(false);
  const active = useRef(false);
  const pending = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const pendingSave = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      abortRef.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (pendingSave.current) setUnknown(true);
    abortRef.current?.abort();
    abortRef.current = undefined;
    pending.current = false;
    pendingSave.current = false;
    setBusy(false);
    if (!enabled) setMenuOpen(false);
  }, [enabled]);
  useEffect(() => {
    if (pendingSave.current) setUnknown(true);
    abortRef.current?.abort();
    abortRef.current = undefined;
    pending.current = false;
    setBusy(false);
    setPreview(undefined);
    setImage(undefined);
    pendingSave.current = false;
    setMapping('');
    setPoints(emptyPoints());
    setInvalidMapping(false);
  }, [scopeKey, port]);
  useEffect(() => {
    if (!image) {
      setImageUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(image);
    setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  const run = async (job: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (!enabled || (abortRef.current && !abortRef.current.signal.aborted)) return;
    setMenuOpen(false);
    const abort = new AbortController();
    abortRef.current = abort;
    pendingSave.current = false;
    setBusy(true);
    setError(undefined);
    setSave(undefined);
    const current = () => active.current && abortRef.current === abort && !abort.signal.aborted;
    try {
      await job(abort.signal, current);
    } catch (failure) {
      if (active.current && abortRef.current === abort) {
        if (pendingSave.current) setUnknown(true);
        if (!abort.signal.aborted)
          setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (active.current && abortRef.current === abort) {
        abortRef.current = undefined;
        pendingSave.current = false;
        setBusy(false);
      }
    }
  };
  const write = (png: boolean) =>
    run(async (signal, current) => {
      const captured = png ? await capturePng(signal) : undefined;
      signal.throwIfAborted();
      pendingSave.current = true;
      const result = captured
        ? await port.savePng(captured, signal)
        : await port.saveArchive(signal);
      if (current()) {
        setSave(result);
        if (result.status === 'rejected' && result.writeCompleted) setUnknown(true);
      }
    });
  const choose = (kind: 'archive' | 'base-image') =>
    run(async (signal, current) => {
      setPreview(undefined);
      setImage(undefined);
      setMapping('');
      setPoints(emptyPoints());
      setInvalidMapping(false);
      const next =
        kind === 'archive' ? await port.openArchive(signal) : await port.chooseBaseImage(signal);
      if (!current()) return;
      setPreview(next);
      if (next.status === 'ready' && next.kind === 'base-image') {
        const data = await port.readPreviewImage(next.previewId, signal);
        if (current()) setImage(new Blob([Uint8Array.from(data.bytes)], { type: data.mediaType }));
      }
    });
  const discard = () =>
    run(async (signal, current) => {
      if (!preview || !('previewId' in preview)) return;
      await port.discardPreview(preview.previewId, signal);
      if (current()) {
        setPreview(undefined);
        setImage(undefined);
      }
    });
  const diagnostics = preview && 'diagnostics' in preview ? preview.diagnostics : undefined;
  const mapped = adoption?.map.baseImagePlacement;
  const canRetain = Boolean(
    adoption &&
      isBaseImagePlacement(mapped) &&
      mapped.frameId === adoption.map.frameId &&
      mapped.floorId === adoption.map.floorId,
  );
  const adopt = async () => {
    if (
      !enabled ||
      busy ||
      unknown ||
      !image ||
      !adoption?.map.frameId ||
      !onAdopt ||
      preview?.status !== 'ready' ||
      preview.kind !== 'base-image'
    )
      return;
    let choice: AtlasManagedImageAdoptionRequest['mapping'];
    try {
      if (mapping === 'retain-normalized' && canRetain && isBaseImagePlacement(mapped)) {
        retainNormalizedAtlasImagePlacement(mapped);
        choice = { kind: 'retain-normalized' };
      } else if (mapping === 'control-points') {
        const number = (text: string) => {
          const value = Number(text);
          if (!text.trim() || !Number.isFinite(value))
            throw new Error('Invalid image control point');
          return value;
        };
        const point = (input: PointInput): AtlasImageControlPoint => ({
          pixel: { x: number(input.pixelX), y: number(input.pixelY) },
          plane: { x: number(input.planeX), y: number(input.planeY) },
        });
        const selected: [AtlasImageControlPoint, AtlasImageControlPoint, AtlasImageControlPoint] = [
          point(points[0]),
          point(points[1]),
          point(points[2]),
        ];
        remapAtlasImageControlPoints(
          {
            frameId: adoption.map.frameId,
            ...(adoption.map.floorId ? { floorId: adoption.map.floorId } : {}),
          },
          { width: preview.width, height: preview.height },
          selected,
        );
        choice = { kind: 'control-points', points: selected };
      } else {
        setInvalidMapping(true);
        return;
      }
    } catch {
      setInvalidMapping(true);
      return;
    }
    setInvalidMapping(false);
    const previewId = preview.previewId;
    await onAdopt(
      {
        previewId,
        mapId: adoption.map.mapId,
        baseRevision: adoption.revision,
        mapVersion: adoption.map.version,
        mapping: choice,
      },
      () => {
        if (!active.current) return;
        setPreview((old) =>
          old && 'previewId' in old && old.previewId === previewId ? undefined : old,
        );
        setImage(undefined);
      },
    );
  };
  const completeArchiveReview = (previewId: string) => {
    if (active.current)
      setPreview((old) =>
        old && 'previewId' in old && old.previewId === previewId ? undefined : old,
      );
  };
  return {
    messages: m,
    enabled,
    canExport,
    menuOpen,
    setMenuOpen,
    busy,
    save,
    preview,
    image,
    imageUrl,
    error,
    unknown,
    setUnknown,
    mapping,
    setMapping,
    points,
    setPoints,
    invalidMapping,
    setInvalidMapping,
    diagnostics,
    canRetain,
    adoption,
    onAdopt,
    archiveReview,
    completeArchiveReview,
    write,
    choose,
    discard,
    adopt,
  };
}

export type AtlasFilesController = ReturnType<typeof useAtlasFilesController>;

export function AtlasFilesMenu({ controller }: { controller: AtlasFilesController }) {
  const {
    messages: m,
    enabled,
    canExport,
    menuOpen,
    setMenuOpen,
    busy,
    unknown,
    write,
    choose,
  } = controller;
  const f = m.files;
  const styles = useAtlasFilesMenuStyles();

  const handleOpenChange = useCallback(
    (event: { type?: string; defaultPrevented?: boolean } | undefined, data: { open: boolean }) => {
      if (!data.open && event?.type === 'keydown' && isEscapeDismissBlocked(event)) {
        return;
      }
      setMenuOpen(data.open);
    },
    [setMenuOpen],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isEscapeDismissBlocked(event)) return;
      setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, setMenuOpen]);

  return (
    <div className="atlas-files-menu-wrap">
      <Popover
        open={menuOpen}
        onOpenChange={handleOpenChange}
        positioning={{ position: 'below', align: 'end' }}
      >
        <PopoverTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="folder" />}
            aria-expanded={menuOpen}
          >
            {f.title}
          </Button>
        </PopoverTrigger>
        <PopoverSurface className={styles.popoverSurface} role="toolbar" aria-label={f.title}>
          <Button
            size="small"
            appearance="subtle"
            className="atlas-files-menu-item"
            icon={<FluentIcon name="download" />}
            disabled={!enabled || busy || unknown}
            onClick={() => void write(false)}
          >
            {f.saveArchive}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            className="atlas-files-menu-item"
            icon={<FluentIcon name="openFolder" />}
            disabled={!enabled || busy}
            onClick={() => void choose('archive')}
          >
            {f.openArchive}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            className="atlas-files-menu-item"
            icon={<FluentIcon name="image" />}
            disabled={!enabled || busy}
            onClick={() => void choose('base-image')}
          >
            {f.chooseImage}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            className="atlas-files-menu-item"
            icon={<FluentIcon name="save" />}
            title={f.viewportHint}
            disabled={!enabled || busy || unknown || !canExport}
            onClick={() => void write(true)}
          >
            {f.savePng}
          </Button>
          <p className="atlas-viewport-hint">{f.viewportHint}</p>
        </PopoverSurface>
      </Popover>
      {busy && (
        <span className="atlas-files-busy" role="status">
          <Spinner size="tiny" />
          {f.pending}
        </span>
      )}
    </div>
  );
}

export function AtlasFilesFeedback({ controller }: { controller: AtlasFilesController }) {
  const {
    messages: m,
    enabled,
    busy,
    save,
    preview,
    image,
    imageUrl,
    error,
    unknown,
    setUnknown,
    mapping,
    setMapping,
    points,
    setPoints,
    invalidMapping,
    setInvalidMapping,
    diagnostics,
    canRetain,
    adoption,
    onAdopt,
    archiveReview,
    completeArchiveReview,
    discard,
    adopt,
  } = controller;
  const f = m.files;
  const hasFeedback = Boolean(
    save || preview || unknown || error || (enabled && diagnostics && diagnostics.length > 0),
  );
  if (!hasFeedback) return null;
  return (
    <section className="atlas-files-section" aria-label={f.title}>
      {save?.status === 'saved' && (
        <p role="status">{m.fileSavedLabel(save.revision, save.byteSize)}</p>
      )}
      {(save?.status === 'cancelled' || preview?.status === 'cancelled') && (
        <p role="status">{f.cancelled}</p>
      )}
      {save?.status === 'rejected' && (
        <MessageBar intent="warning">
          <MessageBarBody>
            {save.writeCompleted ? f.writeCompleted : f.rejected}
            <p>{save.message}</p>
          </MessageBarBody>
        </MessageBar>
      )}
      {preview?.status === 'rejected' && (
        <MessageBar intent="warning">
          <MessageBarBody>
            {f.rejected}
            <p>{preview.message}</p>
          </MessageBarBody>
        </MessageBar>
      )}
      {unknown && (
        <MessageBar intent="warning">
          <MessageBarBody>
            <p>{f.unknown}</p>
            <Button size="small" disabled={busy} onClick={() => setUnknown(false)}>
              {f.checkedDestination}
            </Button>
          </MessageBarBody>
        </MessageBar>
      )}
      {error && (
        <MessageBar intent="error">
          <MessageBarBody>{error}</MessageBarBody>
        </MessageBar>
      )}
      {enabled && preview && 'previewId' in preview && (
        <div className="atlas-preview-card" role="region" aria-label={f.preview}>
          {preview.status === 'needs-mapping' ? (
            <p>{f.needsMapping}</p>
          ) : preview.kind === 'archive' ? (
            <p>
              {m.archivePreviewLabel(
                preview.projectId,
                preview.revision,
                preview.mapCount,
                preview.assetCount,
              )}
            </p>
          ) : (
            <>
              <p>{m.imagePreviewLabel(preview.width, preview.height, preview.byteSize)}</p>
              <p>{m.linkLabel(f.digest, preview.contentDigest)}</p>
              {imageUrl && (
                <img
                  src={imageUrl}
                  alt={f.imageAlt}
                  loading="lazy"
                  decoding="async"
                  style={{ maxWidth: '100%', maxHeight: 280, objectFit: 'contain' }}
                />
              )}
            </>
          )}
          <p>{preview.kind === 'archive' ? f.archiveNotApplied : f.imageNotApplied}</p>
          {preview.status === 'ready' && preview.kind === 'base-image' && onAdopt && adoption && (
            <fieldset
              className="atlas-section-card"
              disabled={!enabled || busy || unknown}
              aria-label={f.adoptionTitle}
            >
              <legend>{f.adoptionTitle}</legend>
              <p>{f.replacement}</p>
              <Field label={m.baseImage.mode}>
                <Select
                  value={mapping}
                  onChange={(_, data) => {
                    const value = data.value;
                    if (value === '' || value === 'retain-normalized' || value === 'control-points')
                      setMapping(value);
                    setInvalidMapping(false);
                  }}
                >
                  <option value="">{m.baseImage.chooseMode}</option>
                  <option value="retain-normalized" disabled={!canRetain}>
                    {m.baseImage.keep}
                  </option>
                  <option value="control-points">{m.baseImage.remap}</option>
                </Select>
              </Field>
              {mapping === 'control-points' &&
                points.map((point, index) => (
                  <fieldset key={index} className="atlas-section-card">
                    <legend>{m.baseImagePointLabel(index + 1)}</legend>
                    <div className="atlas-fields">
                      {(['pixelX', 'pixelY', 'planeX', 'planeY'] as const).map((field) => (
                        <Field key={field} label={m.baseImage[field]}>
                          <Input
                            type="number"
                            value={point[field]}
                            onChange={(_, data) => {
                              setPoints((old) => {
                                const next: [PointInput, PointInput, PointInput] = [...old];
                                next[index] = { ...next[index]!, [field]: data.value };
                                return next;
                              });
                              setInvalidMapping(false);
                            }}
                          />
                        </Field>
                      ))}
                    </div>
                  </fieldset>
                ))}
              {invalidMapping && <p role="alert">{m.baseImage.invalid}</p>}
              <div className="atlas-actions">
                <Button
                  appearance="primary"
                  icon={<FluentIcon name="check" />}
                  disabled={
                    !enabled ||
                    busy ||
                    unknown ||
                    !image ||
                    !mapping ||
                    !adoption.map.frameId ||
                    (mapping === 'retain-normalized' && !canRetain)
                  }
                  onClick={() => void adopt()}
                >
                  {f.adoptImage}
                </Button>
              </div>
            </fieldset>
          )}
          <div className="atlas-actions">
            <Button
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              disabled={busy}
              onClick={() => void discard()}
            >
              {f.discardPreview}
            </Button>
          </div>
        </div>
      )}
      {enabled && diagnostics && diagnostics.length > 0 && (
        <ul aria-label={m.query.diagnostics}>
          {diagnostics.map((item, index) => (
            <li key={`${item.code}:${index}`}>{m.linkLabel(item.code, item.message)}</li>
          ))}
        </ul>
      )}
      {preview &&
        'previewId' in preview &&
        preview.kind === 'archive' &&
        archiveReview?.(
          preview.previewId,
          () => completeArchiveReview(preview.previewId),
          busy || unknown,
        )}
    </section>
  );
}

export function AtlasFilesPanel(props: AtlasFilesProps) {
  const controller = useAtlasFilesController(props);
  return (
    <>
      <AtlasFilesMenu controller={controller} />
      <AtlasFilesFeedback controller={controller} />
    </>
  );
}

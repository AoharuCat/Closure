import type { IpcMainInvokeEvent } from 'electron';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  manuscriptExportRequestSchema,
  manuscriptExportSnapshotSchema,
  manuscriptExportVisualOptionsSchema,
  type ExportManuscriptPdfPayload,
  type ExportManuscriptPdfResult,
} from '@closure/shared-contracts';
import { MANUSCRIPT_EXPORT_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  captureManuscriptExportSnapshot,
  assertManuscriptExportSnapshotCurrent,
  ManuscriptExportSnapshotError,
} from '@closure/media-research/fs/manuscriptExportSnapshot';
import {
  buildPrintableHtmlWithVisuals,
  filterAndSanitizeExportChapters,
  resolveManuscriptVisualBundle,
  type ManuscriptExportScope,
  type VisualExportProjectBindings,
} from '@closure/media-research/fs/manuscriptExportVisuals';
import {
  enforceAuthoritativeExportVisualBindings,
  resolveAuthoritativeManuscriptExportContext,
} from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import {
  buildAllowedOffscreenFileUrls,
  isAllowedOffscreenRenderRequestUrl,
  resolveCanonicalTempDir,
} from '../imageStudio/visualCoverAndPosterRenderer';
import { resolveDialogOwnerWindow, showSaveDialogForEvent } from '../platform/macosDialog';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { createDomainActionRegistrar } from '../security/domainAction';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import {
  allowRevealableFile,
  assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath,
  assertWithinProject,
  assertWritableSafePath,
  isSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  resolveSenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  enforceRawPdfExportHtmlForTrack,
  mapSnapshotChaptersForExport,
} from './dualTrackShellHelpers';
import { getLogger } from '@closure/shell-core/logger';

const PDF_EXPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";
const SAFE_LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const PROTECTED_GIT_SEGMENT_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/i;

function normalizeHtmlLang(rawLocale?: string): string {
  const trimmed = typeof rawLocale === 'string' ? rawLocale.trim() : '';
  return trimmed && SAFE_LOCALE_TAG_RE.test(trimmed) ? trimmed : 'zh-CN';
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildSafePrintableHtml(title: string, rawHtml: string, locale?: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${PDF_EXPORT_CSP}">`;
  const langTag = normalizeHtmlLang(locale);
  const trimmed = rawHtml.trim();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    let htmlWithLang = trimmed;
    if (locale && /<html(?:\s[^>]*)?>/i.test(htmlWithLang)) {
      htmlWithLang = htmlWithLang.replace(/<html(\s[^>]*)?>/i, (match, attrs = '') => {
        if (/\blang\s*=/i.test(attrs)) {
          return match.replace(/\blang\s*=\s*["'][^"']*["']/i, `lang="${escapeHtmlText(langTag)}"`);
        }
        return `<html${attrs} lang="${escapeHtmlText(langTag)}">`;
      });
    }
    if (/<head[\s>]/i.test(htmlWithLang)) {
      return htmlWithLang.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${cspMeta}`);
    }
    return htmlWithLang.replace(
      /<html(\s[^>]*)?>/i,
      (match) => `${match}<head><meta charset="utf-8">${cspMeta}</head>`,
    );
  }
  const safeTitle = escapeHtmlText(title || 'Manuscript');
  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeHtmlText(langTag)}">`,
    '<head>',
    '<meta charset="utf-8">',
    cspMeta,
    `<title>${safeTitle}</title>`,
    '<style>',
    '@page { size: A4; margin: 20mm 18mm; }',
    'html, body { background: #ffffff; color: #18181b; margin: 0; padding: 0; }',
    'body { font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", "PingFang SC", "Hiragino Sans GB", "SimSun", "Noto Serif CJK SC", "WenQuanYi Zen Hei", "Noto Sans CJK SC", "WenQuanYi Micro Hei", Georgia, serif; font-size: 11.5pt; line-height: 1.85; word-break: break-word; }',
    'code, pre { font-family: "SF Mono", Menlo, Consolas, monospace; }',
    'h1, h2, h3 { color: #09090b; page-break-after: avoid; break-after: avoid; }',
    'h1 { font-size: 20pt; margin: 0 0 1em; text-align: center; }',
    'h2 { font-size: 15pt; margin: 1.6em 0 0.8em; }',
    'p { margin: 0 0 0.85em; text-indent: 2em; }',
    'hr { border: 0; border-top: 1px solid #d4d4d8; margin: 1.8em 0; }',
    '.book-cover-page, .volume-cover-page { text-align: center; page-break-after: always; break-after: page; padding: 10mm 0; }',
    '.book-cover-page img, .volume-cover-page img { max-width: 100%; max-height: 210mm; height: auto; display: block; margin: 0 auto 8mm; }',
    '.book-author { text-indent: 0; text-align: center; color: #52525b; font-size: 11pt; }',
    'figure.illustration { margin: 1.2em auto; text-align: center; page-break-inside: avoid; break-inside: avoid; }',
    'figure.illustration img { max-width: 100%; max-height: 180mm; height: auto; display: block; margin: 0 auto; border-radius: 3px; }',
    'figure.illustration.mono-sketch-plate img { filter: grayscale(100%) contrast(1.06); border: 1px solid #d4d4d8; padding: 3mm; background: #fafaf9; }',
    'figcaption { font-size: 9.5pt; color: #52525b; margin-top: 0.45em; text-indent: 0; }',
    '.gallery-grid { display: block; }',
    '.gallery-item, .atlas-insert { margin: 1.2em 0; page-break-inside: avoid; break-inside: avoid; }',
    '</style>',
    '</head>',
    `<body>${rawHtml}</body>`,
    '</html>',
  ].join('\n');
}

function rethrowFrameError(error: unknown): never {
  throw error instanceof Error && error.message === 'native IPC: untrusted-frame'
    ? new Error('manuscript-export:untrusted-frame')
    : error;
}

function captureAuthorization(event: IpcMainInvokeEvent, projectPath: string) {
  try {
    const captured = captureAuthorizedNativeProject(event, projectPath);
    return {
      assertCurrent(): void {
        try {
          captured.assertCurrent();
        } catch (error) {
          rethrowFrameError(error);
        }
      },
    };
  } catch (error) {
    rethrowFrameError(error);
  }
}

function buildSuggestedPdfFilename(suggested?: string, title?: string): string {
  const raw = (suggested?.trim() || title?.trim() || 'manuscript')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .trim();
  const base = raw || 'manuscript';
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

/** Read-only registration; neither route registers a work or starts a native/model task. */
export function registerManuscriptExportIpc(): void {
  const ports = { readProjectRegistration: getProject };
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ManuscriptExportSnapshotError)
        throw new Error(`manuscript-export:${error.code}`);
      throw error;
    }
  };
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'optional-project-bound' });
  reg.action({
    channel: MANUSCRIPT_EXPORT_CHANNELS.capture,
    sandboxWrite: 'allow',
    handler: async ({ event }, raw: unknown) => {
      const input = manuscriptExportRequestSchema.parse(raw);
      const auth = captureAuthorization(event, input.projectPath);
      const snapshot = await read(() => captureManuscriptExportSnapshot(input, ports));
      auth.assertCurrent();
      return snapshot;
    },
  });
  reg.action({
    channel: MANUSCRIPT_EXPORT_CHANNELS.assertCurrent,
    sandboxWrite: 'allow',
    handler: async ({ event }, raw: unknown) => {
      const snapshot = manuscriptExportSnapshotSchema.parse(raw);
      const auth = captureAuthorization(event, snapshot.projectPath);
      await read(() => assertManuscriptExportSnapshotCurrent(snapshot, ports));
      auth.assertCurrent();
      return;
    },
  });
  reg.action({
    channel: MANUSCRIPT_EXPORT_CHANNELS.pdf,
    sandboxWrite: 'allow',
    handler: async ({ event }, raw: unknown): Promise<ExportManuscriptPdfResult> => {
      if (!raw || typeof raw !== 'object') {
        return { ok: false, error: 'Invalid PDF export payload' };
      }
      const payload = raw as Partial<ExportManuscriptPdfPayload> & {
        snapshot?: unknown;
        visualOptions?: unknown;
        visualBindings?: VisualExportProjectBindings;
        exportScope?: ManuscriptExportScope;
        author?: string;
        useSaveDialog?: boolean;
      };
      const locale =
        typeof payload.locale === 'string' && payload.locale.trim()
          ? payload.locale.trim()
          : undefined;
      let title = typeof payload.title === 'string' ? payload.title : '';
      let html = typeof payload.html === 'string' ? payload.html : '';
      let snapshotProjectPath: string | null = null;
      if (payload.snapshot !== undefined) {
        const parsedSnap = manuscriptExportSnapshotSchema.safeParse(payload.snapshot);
        if (!parsedSnap.success) {
          return { ok: false, error: 'manuscript-export:snapshot-invalid' };
        }
        captureAuthorization(event, parsedSnap.data.projectPath);
        const snap = parsedSnap.data;
        snapshotProjectPath = path.resolve(snap.projectPath);
        title = title || snap.project.name;
        const rawVisRec =
          payload.visualOptions &&
          typeof payload.visualOptions === 'object' &&
          !Array.isArray(payload.visualOptions)
            ? (payload.visualOptions as Record<string, unknown>)
            : undefined;
        const parsedVisualOptions =
          payload.visualOptions !== undefined
            ? {
                ...manuscriptExportVisualOptionsSchema.parse(payload.visualOptions),
                ...(rawVisRec &&
                !Object.prototype.hasOwnProperty.call(rawVisRec, 'publicOnlyRedaction')
                  ? { publicOnlyRedaction: undefined }
                  : {}),
              }
            : snap.visualBundle?.options;
        const chapters = mapSnapshotChaptersForExport(snap.chapters);
        const resolvedProjectPath = path.resolve(snap.projectPath);
        const requestedExportScope =
          payload.exportScope === 'full_archive' || payload.exportScope === 'public_only'
            ? payload.exportScope
            : undefined;
        const exportCtx = resolveAuthoritativeManuscriptExportContext({
          event,
          projectId: snap.work.registryId,
          projectPath: resolvedProjectPath,
          requestedExportScope,
        });
        const enforcedInput = enforceAuthoritativeExportVisualBindings({
          projectId: exportCtx.projectId,
          allowAdult: exportCtx.allowAdult,
          bookDistributionProfile: exportCtx.bookDistributionProfile,
          exportInput: {
            projectPath: resolvedProjectPath,
            visualOptions: parsedVisualOptions,
            bindings: payload.visualBindings,
            chapters,
            exportScope: exportCtx.exportScope,
            bookDistributionProfile: exportCtx.bookDistributionProfile,
          },
        });
        const effectiveChapters = filterAndSanitizeExportChapters(chapters, {
          projectPath: resolvedProjectPath,
          exportScope: enforcedInput.exportScope,
          bookDistributionProfile: enforcedInput.bookDistributionProfile,
          publicOnlyRedaction: enforcedInput.visualOptions?.publicOnlyRedaction,
        });
        const resolved = resolveManuscriptVisualBundle(enforcedInput);
        html = buildPrintableHtmlWithVisuals({
          projectPath: resolvedProjectPath,
          title,
          author: typeof payload.author === 'string' ? payload.author : undefined,
          locale,
          chapters: effectiveChapters,
          resolved,
          exportScope: enforcedInput.exportScope,
          bookDistributionProfile: enforcedInput.bookDistributionProfile,
        }).html;
      } else if (html.trim()) {
        const activeScope = resolveSenderActiveProjectScope(event);
        const reqScope =
          payload.exportScope === 'full_archive' || payload.exportScope === 'public_only'
            ? payload.exportScope
            : undefined;
        const allowAdult = activeScope?.watchedDir
          ? resolveAuthoritativeManuscriptExportContext({
              event,
              projectPath: activeScope.watchedDir,
              requestedExportScope: reqScope,
            }).allowAdult
          : false;
        const guarded = enforceRawPdfExportHtmlForTrack(html, allowAdult);
        if (!guarded.ok) return { ok: false, error: guarded.error };
        html = guarded.html;
      }
      if (!html.trim()) {
        return { ok: false, error: 'Manuscript HTML content is empty' };
      }

      const electronMod = await import('electron');
      let rawOutputPath = typeof payload.outputPath === 'string' ? payload.outputPath.trim() : '';
      let chosenViaSaveDialog = false;

      if (!rawOutputPath || payload.useSaveDialog === true) {
        const dialogMod = electronMod.dialog;
        if (!dialogMod || typeof dialogMod.showSaveDialog !== 'function') {
          return { ok: false, error: 'Output path is required' };
        }
        const defaultName = buildSuggestedPdfFilename(
          typeof payload.suggestedFileName === 'string' ? payload.suggestedFileName : undefined,
          title,
        );
        const dialogOpts: Electron.SaveDialogOptions = {
          defaultPath: defaultName,
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
          properties: ['showOverwriteConfirmation'],
        };
        const choice = await showSaveDialogForEvent(event, dialogOpts, {
          dialogApi: dialogMod,
          resolveOwner: (ev) =>
            resolveDialogOwnerWindow(ev, undefined, {
              fromWebContents:
                typeof electronMod.BrowserWindow?.fromWebContents === 'function'
                  ? (wc) => electronMod.BrowserWindow.fromWebContents(wc)
                  : undefined,
              getFocusedWindow:
                typeof electronMod.BrowserWindow?.getFocusedWindow === 'function'
                  ? () => electronMod.BrowserWindow.getFocusedWindow()
                  : undefined,
            }),
        });
        if (choice.canceled || !choice.filePath) {
          return { ok: false, cancelled: true };
        }
        rawOutputPath = /\.pdf$/i.test(choice.filePath)
          ? choice.filePath
          : `${choice.filePath}.pdf`;
        chosenViaSaveDialog = true;
      }

      if (path.extname(rawOutputPath).toLowerCase() !== '.pdf') {
        return { ok: false, error: 'Output path must end with .pdf' };
      }

      let resolvedOut = path.resolve(rawOutputPath);
      if (PROTECTED_GIT_SEGMENT_RE.test(resolvedOut)) {
        return { ok: false, error: 'manuscript-export:protected-git-path' };
      }

      try {
        if (chosenViaSaveDialog) {
          // Validate external OS Save Dialog path (symlinks, .git, metadata, 00000 write block, .pdf).
          resolvedOut = assertExternalSaveDialogPath(rawOutputPath, {
            allowedExtensions: ['.pdf'],
          });
          assertNotInternalProjectMetadataPath(resolvedOut);
          assertNotShowcaseSandboxWrite(resolvedOut);
        } else {
          // Direct outputPath: block 00000 writes and isolate to sender's bound project.
          resolvedOut = assertExternalSaveDialogPath(rawOutputPath, {
            allowedExtensions: ['.pdf'],
          });
          assertNotInternalProjectMetadataPath(resolvedOut);
          assertNotShowcaseSandboxWrite({ filePath: resolvedOut, event });
          assertWritableSafePath(resolvedOut);
          if (snapshotProjectPath) {
            assertSenderBoundToProject(event, {
              projectDir: snapshotProjectPath,
              channel: MANUSCRIPT_EXPORT_CHANNELS.pdf,
            });
            assertWithinProject(snapshotProjectPath, resolvedOut);
          } else {
            const activeScope = resolveSenderActiveProjectScope(event);
            if (activeScope) {
              if (!isSafePath(activeScope.watchedDir, resolvedOut)) {
                assertSenderBoundToProject(event, {
                  projectDir: resolvedOut,
                  channel: MANUSCRIPT_EXPORT_CHANNELS.pdf,
                });
              }
              assertSenderBoundToProject(event, {
                projectDir: activeScope.watchedDir,
                channel: MANUSCRIPT_EXPORT_CHANNELS.pdf,
              });
              assertWithinProject(activeScope.watchedDir, resolvedOut);
            }
          }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      let tempDir: string | null = null;
      let win: import('electron').BrowserWindow | null = null;
      try {
        const BrowserWindowCtor = electronMod.BrowserWindow;
        if (typeof BrowserWindowCtor !== 'function') {
          return { ok: false, error: 'BrowserWindow unavailable for PDF rendering' };
        }
        const printableHtml = buildSafePrintableHtml(title, html, locale);
        const rawTempDir = mkdtempSync(path.join(os.tmpdir(), 'closure-export-pdf-'));
        tempDir = resolveCanonicalTempDir(rawTempDir);
        const rawTempHtmlPath = path.join(rawTempDir, 'manuscript.html');
        const tempHtmlPath = path.join(tempDir, 'manuscript.html');
        writeFileSync(tempHtmlPath, printableHtml, 'utf8');
        const allowedFileUrls = buildAllowedOffscreenFileUrls(rawTempHtmlPath, tempHtmlPath);

        win = new BrowserWindowCtor({
          show: false,
          width: 794,
          height: 1123,
          paintWhenInitiallyHidden: true,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            javascript: false,
            webSecurity: true,
            partition: `closure-export-pdf-${path.basename(tempDir)}`,
          },
        });

        const ses = win.webContents?.session;
        ses?.setPermissionRequestHandler?.((_wc, _perm, cb) => cb(false));
        ses?.setPermissionCheckHandler?.(() => false);
        ses?.webRequest?.onBeforeRequest?.((details, callback) => {
          const url = typeof details?.url === 'string' ? details.url : '';
          callback({ cancel: !isAllowedOffscreenRenderRequestUrl(url, allowedFileUrls) });
        });
        win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
        win.webContents.on?.('will-navigate', (navEvent) => {
          navEvent.preventDefault();
        });
        win.webContents.on?.('will-attach-webview', (attachEvent) => {
          attachEvent.preventDefault();
        });

        if (typeof win.loadFile === 'function') {
          await win.loadFile(tempHtmlPath);
        } else {
          await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printableHtml)}`);
        }

        const pdfBytes = await win.webContents.printToPDF({
          printBackground: true,
          pageSize: 'A4',
        });

        mkdirSync(path.dirname(resolvedOut), { recursive: true });
        atomicWriteFileSync(resolvedOut, Buffer.from(pdfBytes));
        if (chosenViaSaveDialog) {
          allowRevealableFile(resolvedOut);
        }
        return { ok: true, outputPath: resolvedOut };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          getLogger().warn(
            { outputPath: resolvedOut, err: message },
            'manuscript-export:pdf failed',
          );
        } catch {
          // ignore logger absence in isolated unit tests
        }
        return { ok: false, error: message };
      } finally {
        if (win) {
          try {
            win.webContents?.session?.webRequest?.onBeforeRequest?.(null);
          } catch {
            // ignore onBeforeRequest detach errors
          }
          try {
            if (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) {
              win.destroy();
            }
          } catch {
            // ignore destroy errors
          }
        }
        if (tempDir) {
          try {
            rmSync(tempDir, { recursive: true, force: true });
          } catch {
            // ignore temp cleanup errors
          }
        }
      }
    },
  });
}

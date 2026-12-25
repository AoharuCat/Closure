import path from 'node:path';
import YAML from 'yaml';
import {
  detectConservativeRatingScope,
  type BranchDryRunMergeReport,
} from '@closure/shared-contracts';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp3',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
  '.sqlite',
  '.db',
]);

const ADULT_RESTRICTED_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

const BENIGN_NEGATIVE_ADULT_FLAG_RE =
  /(?:\\?["'])?\b(?:r-?18g?|nsfw|adult_only|adultOnly|explicit_adult|explicitAdult|allow_adult|allowAdult)\b(?:\\?["'])?\s*[:=]\s*(?:false\b|(?:\\?["'])false(?:\\?["']))/gi;

const EXPLICIT_ALLOW_ADULT_TRUE_RE =
  /(?:\\?["'])?\b(?:allow_adult|allowAdult)\b(?:\\?["'])?\s*[:=]\s*(?:true\b|(?:\\?["'])true(?:\\?["']))/i;

const ADULT_FLAG_KEY_RE =
  /^(?:r-?18g?|nsfw|adult_only|adultOnly|explicit_adult|explicitAdult|allow_adult|allowAdult)$/i;

const MAX_STRUCTURED_SCAN_DEPTH = 16;

function isBinarySample(filePath: string, bytes: Uint8Array): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return true;
  for (let i = 0, lim = Math.min(bytes.byteLength, 8192); i < lim; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

const decodeUtf8 = (bytes: Uint8Array | undefined): string =>
  bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8') : '';

/**
 * Replaces benign negative YAML/JSON schema flags (e.g. `r18: false`, `"r18": false`) with a single space
 * (never `''`) so adjacent tokens can never fuse and erase `\b` word boundaries.
 */
export function stripBenignNegativeAdultSchemaFlags(text: string): string {
  return text.replace(BENIGN_NEGATIVE_ADULT_FLAG_RE, ' ');
}

function hasBranchAdultRestrictedRawText(text: string): boolean {
  if (!text || !text.trim()) return false;
  if (hasRestrictedFrontmatterDocument(text, ADULT_RESTRICTED_OPTS)) return true;
  if (EXPLICIT_ALLOW_ADULT_TRUE_RE.test(text)) return true;
  const sanitized = stripBenignNegativeAdultSchemaFlags(text);
  if (!sanitized.trim()) return false;
  if (hasAdultRestrictedTextContent(sanitized)) return true;
  return detectConservativeRatingScope({ text: sanitized }) === 'adult_only';
}

export function hasBranchAdultRestrictedText(text: string): boolean {
  if (!text || !text.trim()) return false;
  if (hasRestrictedFrontmatterDocument(text, ADULT_RESTRICTED_OPTS)) return true;
  if (EXPLICIT_ALLOW_ADULT_TRUE_RE.test(text)) return true;
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      if (hasBranchAdultRestrictedValue(JSON.parse(trimmed))) return true;
    } catch {
      // Not valid JSON; continue with sanitized text checks below.
    }
  }
  return hasBranchAdultRestrictedRawText(text);
}

function hasRestrictedStringOrSlug(value: string | undefined, allowJsonParse = true): boolean {
  if (!value || !value.trim()) return false;
  if (allowJsonParse ? hasBranchAdultRestrictedText(value) : hasBranchAdultRestrictedRawText(value))
    return true;
  const normalized = stripBenignNegativeAdultSchemaFlags(value).replace(/[_-]+/g, ' ');
  return hasBranchAdultRestrictedRawText(normalized);
}

/**
 * Recursive Fail-Closed dual-track detector for structured YAML/JSON payloads & IPC inputs.
 * - Allows benign negative boolean flags (`r18: false`, `allow_adult: false`, etc.).
 * - Rejects truthy adult flags (including `allow_adult`/`allowAdult`), adult object keys
 *   (including underscore/hyphenated slugs & restricted paths), and adult string values.
 * - Fails closed at `depth > 16` via non-recursive serialized text scanning (returning `true` on error).
 */
export function hasBranchAdultRestrictedValue(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined) return false;
  if (depth > MAX_STRUCTURED_SCAN_DEPTH) {
    try {
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      return serialized ? hasRestrictedStringOrSlug(serialized, false) : false;
    } catch {
      return true;
    }
  }
  if (typeof value === 'string') return hasBranchAdultRestrictedText(value);
  if (Array.isArray(value))
    return value.some((item) => hasBranchAdultRestrictedValue(item, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, ADULT_RESTRICTED_OPTS)) return true;
    for (const [k, v] of Object.entries(rec)) {
      if (ADULT_FLAG_KEY_RE.test(k)) {
        const isBenignFalse =
          v === false ||
          v === 0 ||
          v === null ||
          v === undefined ||
          v === '' ||
          (typeof v === 'string' && v.trim().toLowerCase() === 'false');
        if (!isBenignFalse) return true;
      } else if (
        hasBranchAdultRestrictedText(k) ||
        hasBranchAdultRestrictedText(k.replace(/[_-]+/g, ' ')) ||
        isRestrictedAdultRelativePath(k)
      ) {
        return true;
      }
      if (hasBranchAdultRestrictedValue(v, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Uncapped O(N) added-line check used when `mainParsed` already contains pre-existing adult markers
 * (e.g. `dual_track_hybrid` under `dual_track_public`) so newly added adult lines past the 60-line
 * `previewUnifiedDiff` cap cannot slip through.
 */
function hasRestrictedAddedLines(mainText: string, nextText: string): boolean {
  const mainCounts = new Map<string, number>();
  for (const line of mainText.replace(/\r\n/g, '\n').split('\n')) {
    mainCounts.set(line, (mainCounts.get(line) ?? 0) + 1);
  }
  const addedLines: string[] = [];
  for (const line of nextText.replace(/\r\n/g, '\n').split('\n')) {
    const remaining = mainCounts.get(line) ?? 0;
    if (remaining > 0) {
      mainCounts.set(line, remaining - 1);
    } else {
      addedLines.push(line);
    }
  }
  if (addedLines.length === 0) return false;
  return hasRestrictedStringOrSlug(addedLines.join('\n'));
}

function collectRestrictedReportTargets(
  report: BranchDryRunMergeReport,
  flagged: Set<string>,
): void {
  for (const c of report.conflicts) {
    const mw = c.minimalWindow;
    if (
      isRestrictedAdultRelativePath(c.filePath) ||
      hasRestrictedStringOrSlug(c.branchSummary) ||
      hasRestrictedStringOrSlug(c.mainSummary) ||
      hasRestrictedStringOrSlug(c.baseSummary) ||
      hasRestrictedStringOrSlug(c.entityId) ||
      hasRestrictedStringOrSlug(c.fieldPath) ||
      (mw !== undefined &&
        (hasRestrictedStringOrSlug(mw.prefixContext) ||
          hasRestrictedStringOrSlug(mw.suffixContext) ||
          hasRestrictedStringOrSlug(mw.baseExcerpt) ||
          hasRestrictedStringOrSlug(mw.mainExcerpt) ||
          hasRestrictedStringOrSlug(mw.branchExcerpt)))
    ) {
      flagged.add(c.filePath);
    }
  }
  for (const f of report.changedFiles) {
    if (
      isRestrictedAdultRelativePath(f.filePath) ||
      (f.previewUnifiedDiff && hasBranchAdultRestrictedText(f.previewUnifiedDiff))
    ) {
      flagged.add(f.filePath);
    }
  }
  for (const d of report.domainChanges) {
    if (
      hasRestrictedStringOrSlug(d.domain) ||
      (d.entityIds && d.entityIds.some((id) => hasRestrictedStringOrSlug(id)))
    ) {
      flagged.add(`domain:${d.domain}`);
    }
  }
  for (const op of report.journalOpsSummary) {
    if (hasRestrictedStringOrSlug(op.summary) || hasBranchAdultRestrictedValue(op)) {
      flagged.add(`journal:${op.opId}`);
    }
  }
}

export function hasAdultRestrictedBranchReportContent(report: BranchDryRunMergeReport): boolean {
  const flagged = new Set<string>();
  collectRestrictedReportTargets(report, flagged);
  return flagged.size > 0;
}

export function redactBranchReportForDualTrack(
  r: BranchDryRunMergeReport,
): BranchDryRunMergeReport {
  return {
    runId: r.runId,
    branchName: r.branchName,
    baseCommitOid: r.baseCommitOid,
    mainHeadOid: r.mainHeadOid,
    branchHeadOid: r.branchHeadOid,
    status: 'empty',
    canDirectMerge: false,
    changedFiles: [],
    domainChanges: [],
    journalOpCount: 0,
    journalOpsSummary: [],
    conflicts: [],
    lockedConflictCount: 0,
    generatedAt: r.generatedAt,
  };
}

function checkFileMapAdultRestricted(
  files: ReadonlyMap<string, Uint8Array | null>,
  mainWorkingFiles: ReadonlyMap<string, Uint8Array>,
  flagged: Set<string>,
): void {
  for (const [filePath, bytes] of files.entries()) {
    if (flagged.has(filePath) || bytes === null) continue;
    if (isRestrictedAdultRelativePath(filePath)) {
      flagged.add(filePath);
      continue;
    }
    if (isBinarySample(filePath, bytes)) continue;
    const text = decodeUtf8(bytes);
    if (
      hasRestrictedFrontmatterDocument(text, ADULT_RESTRICTED_OPTS) ||
      hasAdultRestrictedTextContent(stripBenignNegativeAdultSchemaFlags(text))
    ) {
      flagged.add(filePath);
      continue;
    }
    if (filePath === 'project.yaml' || filePath === 'maps/atlas.json') {
      try {
        const mergedParsed = filePath === 'project.yaml' ? YAML.parse(text) : JSON.parse(text);
        if (hasBranchAdultRestrictedValue(mergedParsed)) {
          const mainText = decodeUtf8(mainWorkingFiles.get(filePath));
          const mainParsed = mainText
            ? filePath === 'project.yaml'
              ? YAML.parse(mainText)
              : JSON.parse(mainText)
            : null;
          if (
            !hasBranchAdultRestrictedValue(mainParsed) ||
            hasRestrictedAddedLines(mainText, text)
          ) {
            flagged.add(filePath);
          }
        }
      } catch {
        if (hasBranchAdultRestrictedText(text)) flagged.add(filePath);
      }
      continue;
    }
    if (hasBranchAdultRestrictedText(text)) flagged.add(filePath);
  }
}

export function findDualTrackRestrictedMergedFiles(
  mergedFiles: ReadonlyMap<string, Uint8Array | null>,
  mainWorkingFiles: ReadonlyMap<string, Uint8Array>,
  branchTouchedFiles?: ReadonlyMap<string, Uint8Array | null>,
  report?: BranchDryRunMergeReport,
): string[] {
  const flagged = new Set<string>();
  checkFileMapAdultRestricted(mergedFiles, mainWorkingFiles, flagged);
  if (branchTouchedFiles)
    checkFileMapAdultRestricted(branchTouchedFiles, mainWorkingFiles, flagged);
  if (report) collectRestrictedReportTargets(report, flagged);
  return [...flagged];
}

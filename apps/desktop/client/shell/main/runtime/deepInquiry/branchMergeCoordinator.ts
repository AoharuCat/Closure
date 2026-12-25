import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import {
  BRANCH_JOURNAL_FILENAME,
  DEEP_INQUIRY_BRANCH_PREFIX,
  doesEffectiveRatingTrackAllowAdult,
  type BranchDomainChangeSummary,
  type BranchDryRunMergeReport,
  type BranchFileDiffSummary,
  type BranchJournalFile,
  type BranchMergeResolutionEntry,
  type BranchMergeSelection,
  type DeepInquiryBranchMetadata,
  type EffectiveRatingTrack,
  type StructuredMergeConflict,
} from '@closure/shared-contracts';
import {
  invalidateProjectSqliteDerivedTables,
  resolveAuthoritativeProjectId,
} from '@closure/storage-engine/db/projectDatabase';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getGitRoot } from '@closure/storage-engine/fs/gitOperations';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { sendWorldChanged } from '@closure/shell-core/core/worldNotify';
import {
  CANON_SHARD_FILES,
  CANON_SHARD_NAMES,
  invalidateCanonShardSerializationCache,
  invalidateParsedProjectDocumentCache,
} from '../../sync';
import {
  findDualTrackRestrictedMergedFiles,
  hasAdultRestrictedBranchReportContent,
  hasBranchAdultRestrictedText,
  hasBranchAdultRestrictedValue,
  redactBranchReportForDualTrack,
  stripBenignNegativeAdultSchemaFlags,
} from '@closure/creative-domains/runtime/deepInquiry/branchDualTrackGuard';
import { assertDualTrackBranchMergeBoundary } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import {
  createMainMergeCommitFromFiles,
  discardProjectBranchRef,
  normalizeLocalBranchName,
  readCommitFileMap,
  readWorkingTreeTrackedFileMap,
} from '@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing';
import {
  parseBranchJournalContent,
  replayBranchJournal,
  summarizeBranchJournalOps,
  type BranchJournalReplayResult,
  type GlobalProposalSurfaceNote,
} from './branchJournalReplay';
import {
  cleanupShadowBranchWorkspace,
  listActiveShadowWorkspacesForProject,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import {
  buildFileDiffSummary,
  buildMergeConflictId,
  inferFileDomain,
  isCanonShardPath,
  mergeAtlasJsonThreeWay,
  mergeProjectYamlThreeWay,
  mergeShardedProjectThreeWay,
  mergeTextThreeWay,
} from '@closure/creative-domains/runtime/deepInquiry/branchStructuredMerge';
import {
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
  withExistingDeepInquiryStoreReadonly,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

// ── Types ──

export interface DryRunDeepInquiryBranchMergeInput {
  mainProjectPath: string;
  runId: string;
  branchName?: string;
  baseCommitOid?: string;
  branchHeadOid?: string;
  selection?: BranchMergeSelection;
}

export interface ExecuteDeepInquiryBranchMergeInput extends DryRunDeepInquiryBranchMergeInput {
  effectiveRatingTrack: EffectiveRatingTrack;
  shadowWorkspacePath?: string;
  requireCleanDirectMerge?: boolean;
  commitMessage?: string;
  deleteBranchAfter?: boolean;
  projectIdOverride?: string;
}

export interface ExecuteDeepInquiryBranchMergeResult {
  ok: boolean;
  reason?:
    | 'unresolved_conflicts'
    | 'not_clean_for_direct_merge'
    | 'empty_merge'
    | 'missing_branch_metadata'
    | 'dual_track_adult_rejected'
    | 'journal_replay_failed';
  report: BranchDryRunMergeReport;
  mergeCommitOid?: string;
  preMergeSnapshotOid?: string;
  writtenPaths?: string[];
  deletedPaths?: string[];
  journalReplay?: BranchJournalReplayResult;
  globalProposalsToSurface?: GlobalProposalSurfaceNote[];
  error?: string;
}

export interface DiscardDeepInquiryBranchInput {
  mainProjectPath: string;
  runId: string;
  branchName?: string;
  shadowWorkspacePath?: string;
  projectIdOverride?: string;
}

export interface DiscardDeepInquiryBranchResult {
  ok: boolean;
  branchName: string;
  refDeleted: boolean;
}

// ── Helpers ──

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

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isBinaryFile(filePath: string, ...samples: Array<Uint8Array | undefined>): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return true;
  for (const buf of samples) {
    if (!buf) continue;
    for (let i = 0, lim = Math.min(buf.byteLength, 8192); i < lim; i++)
      if (buf[i] === 0) return true;
  }
  return false;
}

const decodeUtf8 = (bytes: Uint8Array | undefined): string =>
  bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8') : '';

const encodeUtf8 = (text: string): Uint8Array => {
  const buf = Buffer.from(text, 'utf8');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

function isFileSelected(filePath: string, selection?: BranchMergeSelection): boolean {
  if (!selection) return true;
  const norm = filePath.replace(/\\/g, '/');
  if (selection.includeFiles?.length && !selection.includeFiles.includes(norm)) return false;
  if (selection.excludeFiles?.includes(norm)) return false;
  return true;
}

function isDomainIncluded(domain: string, selection?: BranchMergeSelection): boolean {
  if (!selection) return true;
  if (selection.includeDomains?.length && !selection.includeDomains.includes(domain)) return false;
  if (selection.excludeDomains?.includes(domain)) return false;
  return true;
}

const findResolution = (
  selection: BranchMergeSelection | undefined,
  conflictId: string,
): BranchMergeResolutionEntry | undefined =>
  selection?.resolutions?.find((r) => r.conflictId === conflictId);

function mergeDomainChangeLists(
  target: DomainAccMap,
  incoming: readonly BranchDomainChangeSummary[],
): void {
  for (const item of incoming) {
    let acc = target.get(item.domain);
    if (!acc) {
      acc = { added: 0, modified: 0, deleted: 0, entityIds: new Set() };
      target.set(item.domain, acc);
    }
    acc.added += item.added;
    acc.modified += item.modified;
    acc.deleted += item.deleted;
    for (const id of item.entityIds ?? []) acc.entityIds.add(id);
  }
}

function recordFileDomainChange(
  target: DomainAccMap,
  domain: string,
  status: 'added' | 'modified' | 'deleted',
): void {
  mergeDomainChangeLists(target, [
    {
      domain,
      added: status === 'added' ? 1 : 0,
      modified: status === 'modified' ? 1 : 0,
      deleted: status === 'deleted' ? 1 : 0,
    },
  ]);
}

function readStoredBranchMetadataReadonly(
  mainProjectPath: string,
  runId: string,
): DeepInquiryBranchMetadata | undefined {
  try {
    return withExistingDeepInquiryStoreReadonly(
      mainProjectPath,
      (s) => s.getRunBranchMetadata(runId),
      undefined,
    );
  } catch {
    return undefined;
  }
}

function updateStoredBranchMetadataIfPresent(
  mainProjectPath: string,
  runId: string,
  patch: Parameters<ReturnType<typeof getDeepInquiryStore>['updateRunBranchMetadata']>[1],
): void {
  if (!isDeepInquiryStoreOpen(mainProjectPath) && !hasInquiryDbOnDisk(mainProjectPath)) return;
  try {
    getDeepInquiryStore(mainProjectPath).updateRunBranchMetadata(runId, patch);
  } catch {
    /* isolated test without run row */
  }
}

async function resolveBranchCoords(
  input: DryRunDeepInquiryBranchMergeInput & { shadowWorkspacePath?: string },
): Promise<{
  gitRoot: string;
  branchName: string;
  baseCommitOid: string;
  branchHeadOid: string;
  mainHeadOid: string;
  shadowWorkspacePath?: string;
}> {
  const gitRoot = await getGitRoot(input.mainProjectPath);
  const gitdir = path.join(gitRoot, '.git');
  const stored = readStoredBranchMetadataReadonly(input.mainProjectPath, input.runId);
  const activeReg = listActiveShadowWorkspacesForProject(input.mainProjectPath).find(
    (r) => r.runId === input.runId,
  );

  const rawBranchName =
    input.branchName ??
    stored?.branchName ??
    activeReg?.branchName ??
    `${DEEP_INQUIRY_BRANCH_PREFIX}${input.runId}`;
  const branchName = normalizeLocalBranchName(rawBranchName);

  const baseCommitOid =
    input.baseCommitOid ?? stored?.baseCommitOid ?? activeReg?.baseCommitOid ?? '';
  if (!baseCommitOid) {
    throw new Error(`Missing baseCommitOid for DeepInquiry branch run ${input.runId}`);
  }

  let branchHeadOid =
    input.branchHeadOid ?? stored?.headCommitOid ?? activeReg?.headCommitOid ?? '';
  if (!branchHeadOid) {
    branchHeadOid = await git.resolveRef({ fs, gitdir, ref: `refs/heads/${branchName}` });
  }

  let mainHeadOid = baseCommitOid;
  try {
    mainHeadOid = await git.resolveRef({ fs, dir: gitRoot, ref: 'HEAD' });
  } catch {
    // Fallback to baseCommitOid if HEAD cannot be resolved
  }

  return {
    gitRoot,
    branchName,
    baseCommitOid,
    branchHeadOid,
    mainHeadOid,
    shadowWorkspacePath:
      input.shadowWorkspacePath ?? stored?.shadowWorkspacePath ?? activeReg?.shadowWorkspacePath,
  };
}

// ── Core Pure 3-Way Hybrid Merge Computation (ZERO disk writes!) ──

interface ComputedHybridMerge {
  report: BranchDryRunMergeReport;
  mergedFiles: Map<string, Uint8Array | null>;
  branchTouchedFiles: Map<string, Uint8Array | null>;
  mainWorkingFiles: Map<string, Uint8Array>;
  journal: BranchJournalFile | null;
  branchName: string;
  baseCommitOid: string;
  branchHeadOid: string;
  mainHeadOid: string;
  shadowWorkspacePath?: string;
}

function isMaterialsPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  return norm === 'materials' || norm.startsWith('materials/');
}

export {
  findDualTrackRestrictedMergedFiles,
  hasAdultRestrictedBranchReportContent,
  hasBranchAdultRestrictedText,
  hasBranchAdultRestrictedValue,
  redactBranchReportForDualTrack,
  stripBenignNegativeAdultSchemaFlags,
};

type DomainAccMap = Map<
  string,
  { added: number; modified: number; deleted: number; entityIds: Set<string> }
>;

function applyFileConflictResolution(params: {
  filePath: string;
  domain: string;
  fieldPath: string;
  reason: 'deleted_vs_modified' | 'binary_conflict';
  baseSummary: string;
  mainSummary: string;
  branchSummary: string;
  mainBytes: Uint8Array | undefined;
  branchBytes: Uint8Array | undefined;
  isBinary?: boolean;
  selection?: BranchMergeSelection;
  mergedFiles: Map<string, Uint8Array | null>;
  changedFiles: BranchFileDiffSummary[];
  conflicts: StructuredMergeConflict[];
  domainMap: DomainAccMap;
}): void {
  const id = buildMergeConflictId(params.filePath, params.domain, undefined, params.fieldPath);
  const conflict: StructuredMergeConflict = {
    id,
    filePath: params.filePath,
    domain: params.domain,
    fieldPath: params.fieldPath,
    reason: params.reason,
    baseSummary: params.baseSummary,
    mainSummary: params.mainSummary,
    branchSummary: params.branchSummary,
    recommendedResolution: 'keep_main',
  };
  const res = findResolution(params.selection, id);
  if (!res) {
    params.conflicts.push(conflict);
    return;
  }
  if (res.action === 'keep_main') return;
  const nextBytes =
    res.action === 'take_branch'
      ? (params.branchBytes ?? null)
      : encodeUtf8(
          typeof res.customValue === 'string' ? res.customValue : String(res.customValue ?? ''),
        );
  params.mergedFiles.set(params.filePath, nextBytes);
  const status: BranchFileDiffSummary['status'] =
    params.mainBytes === undefined ? 'added' : nextBytes === null ? 'deleted' : 'modified';
  if (params.isBinary) {
    params.changedFiles.push({
      filePath: params.filePath,
      status,
      domain: params.domain,
      addedLines: 0,
      removedLines: 0,
    });
  } else {
    params.changedFiles.push(
      buildFileDiffSummary({
        filePath: params.filePath,
        beforeText: params.mainBytes ? decodeUtf8(params.mainBytes) : null,
        afterText: nextBytes ? decodeUtf8(nextBytes) : null,
        domain: params.domain,
      }),
    );
  }
  recordFileDomainChange(params.domainMap, params.domain, status);
}

async function computeHybridBranchMergeInternal(
  input: DryRunDeepInquiryBranchMergeInput & { shadowWorkspacePath?: string },
): Promise<ComputedHybridMerge> {
  const { gitRoot, branchName, baseCommitOid, branchHeadOid, mainHeadOid, shadowWorkspacePath } =
    await resolveBranchCoords(input);

  const [baseFiles, branchFiles, mainWorkingFiles] = await Promise.all([
    readCommitFileMap({ mainProjectPath: gitRoot, commitOid: baseCommitOid }),
    readCommitFileMap({ mainProjectPath: gitRoot, commitOid: branchHeadOid }),
    readWorkingTreeTrackedFileMap(gitRoot, { allowBranchJournal: false }),
  ]);

  const journalBytes = branchFiles.get(BRANCH_JOURNAL_FILENAME);
  const journal = journalBytes ? parseBranchJournalContent(decodeUtf8(journalBytes)) : null;
  const sortedPaths = [
    ...new Set([...baseFiles.keys(), ...mainWorkingFiles.keys(), ...branchFiles.keys()]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const mergedFiles = new Map<string, Uint8Array | null>();
  const branchTouchedFiles = new Map<string, Uint8Array | null>();
  const changedFiles: BranchFileDiffSummary[] = [];
  const conflicts: StructuredMergeConflict[] = [];
  const domainMap: DomainAccMap = new Map();

  const canonPaths = ['project.yaml', ...CANON_SHARD_NAMES.map((n) => CANON_SHARD_FILES[n])];
  const hasAnyShardFile = CANON_SHARD_NAMES.some((n) => {
    const fp = CANON_SHARD_FILES[n];
    return baseFiles.has(fp) || mainWorkingFiles.has(fp) || branchFiles.has(fp);
  });
  const hasShardedRootMarker = [baseFiles, mainWorkingFiles, branchFiles].some((m) =>
    decodeUtf8(m.get('project.yaml')).includes('canon_layout_version'),
  );
  const shardedProjectContext = hasAnyShardFile || hasShardedRootMarker;

  if (shardedProjectContext && !input.selection?.excludeDomains?.includes('project')) {
    const selectedCanonPaths = canonPaths.filter((fp) => isFileSelected(fp, input.selection));
    const anyCanonTouched = selectedCanonPaths.some((fp) => {
      const b = baseFiles.get(fp),
        m = mainWorkingFiles.get(fp),
        br = branchFiles.get(fp);
      return !bytesEqual(b, br) && !bytesEqual(m, br);
    });
    if (anyCanonTouched) {
      for (const fp of selectedCanonPaths) {
        const b = baseFiles.get(fp),
          m = mainWorkingFiles.get(fp),
          br = branchFiles.get(fp);
        if (!bytesEqual(b, br) && !bytesEqual(m, br)) branchTouchedFiles.set(fp, br ?? null);
      }
      const rootSelected = selectedCanonPaths.includes('project.yaml');
      const branchRootBytes = branchFiles.get('project.yaml');
      if (rootSelected && baseFiles.has('project.yaml') && branchRootBytes === undefined) {
        const mainRootBytes = mainWorkingFiles.get('project.yaml');
        applyFileConflictResolution({
          filePath: 'project.yaml',
          domain: 'project',
          fieldPath: 'file',
          reason: 'deleted_vs_modified',
          baseSummary: 'project.yaml',
          mainSummary: mainRootBytes ? 'project.yaml (present)' : '(absent)',
          branchSummary: '(deleted)',
          mainBytes: mainRootBytes,
          branchBytes: branchRootBytes,
          selection: input.selection,
          mergedFiles,
          changedFiles,
          conflicts,
          domainMap,
        });
      } else {
        const pickYamlMap = (src: Map<string, Uint8Array>): Record<string, string | undefined> => {
          const out: Record<string, string | undefined> = {};
          for (const fp of canonPaths) {
            const bytes =
              fp === 'project.yaml' || selectedCanonPaths.includes(fp)
                ? src.get(fp)
                : mainWorkingFiles.get(fp);
            if (bytes !== undefined) out[fp] = decodeUtf8(bytes);
          }
          return out;
        };
        const shardRes = mergeShardedProjectThreeWay({
          baseFiles: pickYamlMap(baseFiles),
          mainFiles: pickYamlMap(mainWorkingFiles),
          branchFiles: pickYamlMap(branchFiles),
          selection: input.selection,
        });
        conflicts.push(...shardRes.conflicts);
        mergeDomainChangeLists(domainMap, shardRes.domainChanges);
        for (const fp of shardRes.changedFiles) {
          if (!selectedCanonPaths.includes(fp) && fp !== 'project.yaml') continue;
          const afterText = shardRes.files[fp]!;
          const mainBytes = mainWorkingFiles.get(fp);
          mergedFiles.set(fp, encodeUtf8(afterText));
          changedFiles.push(
            buildFileDiffSummary({
              filePath: fp,
              beforeText: mainBytes ? decodeUtf8(mainBytes) : null,
              afterText,
              domain: inferFileDomain(fp),
            }),
          );
        }
      }
    }
  }

  for (const filePath of sortedPaths) {
    // Defense-in-depth P0-1: NEVER mutate or delete `<mainProjectPath>/materials/*` from a branch merge!
    if (
      filePath === BRANCH_JOURNAL_FILENAME ||
      isMaterialsPath(filePath) ||
      !isFileSelected(filePath, input.selection)
    ) {
      continue;
    }
    if (shardedProjectContext && (filePath === 'project.yaml' || isCanonShardPath(filePath))) {
      continue;
    }

    const baseBytes = baseFiles.get(filePath);
    const mainBytes = mainWorkingFiles.get(filePath);
    const branchBytes = branchFiles.get(filePath);
    if (bytesEqual(baseBytes, branchBytes) || bytesEqual(mainBytes, branchBytes)) continue;
    branchTouchedFiles.set(filePath, branchBytes ?? null);

    const domain = inferFileDomain(filePath);

    // 1. Structured `project.yaml` 3-way merge
    if (filePath === 'project.yaml') {
      if (input.selection?.excludeDomains?.includes('project')) continue;
      if (branchBytes === undefined) {
        applyFileConflictResolution({
          filePath,
          domain: 'project',
          fieldPath: 'file',
          reason: 'deleted_vs_modified',
          baseSummary: 'project.yaml',
          mainSummary: mainBytes ? 'project.yaml (present)' : '(absent)',
          branchSummary: '(deleted)',
          mainBytes,
          branchBytes,
          selection: input.selection,
          mergedFiles,
          changedFiles,
          conflicts,
          domainMap,
        });
        continue;
      }
      const yamlRes = mergeProjectYamlThreeWay({
        baseYaml: decodeUtf8(baseBytes),
        mainYaml: decodeUtf8(mainBytes),
        branchYaml: decodeUtf8(branchBytes),
        selection: input.selection,
      });
      conflicts.push(...yamlRes.conflicts);
      mergeDomainChangeLists(domainMap, yamlRes.domainChanges);
      if (yamlRes.changed) {
        mergedFiles.set(filePath, encodeUtf8(yamlRes.mergedYaml));
        changedFiles.push(
          buildFileDiffSummary({
            filePath,
            beforeText: mainBytes ? decodeUtf8(mainBytes) : null,
            afterText: yamlRes.mergedYaml,
            domain: 'project',
          }),
        );
      }
      continue;
    }

    if (!isDomainIncluded(domain, input.selection)) continue;

    // 2. Structured `maps/atlas.json` 3-way merge
    if (filePath === 'maps/atlas.json' && branchBytes !== undefined) {
      const atlasRes = mergeAtlasJsonThreeWay({
        baseJson: decodeUtf8(baseBytes),
        mainJson: decodeUtf8(mainBytes),
        branchJson: decodeUtf8(branchBytes),
        selection: input.selection,
      });
      conflicts.push(...atlasRes.conflicts);
      mergeDomainChangeLists(domainMap, atlasRes.domainChanges);
      if (atlasRes.changed) {
        mergedFiles.set(filePath, encodeUtf8(atlasRes.mergedJson));
        changedFiles.push(
          buildFileDiffSummary({
            filePath,
            beforeText: mainBytes ? decodeUtf8(mainBytes) : null,
            afterText: atlasRes.mergedJson,
            domain: 'atlas',
          }),
        );
      }
      continue;
    }

    // 3. Binary file 3-way handling
    if (isBinaryFile(filePath, baseBytes, mainBytes, branchBytes)) {
      if (bytesEqual(baseBytes, mainBytes)) {
        mergedFiles.set(filePath, branchBytes ?? null);
        const status: BranchFileDiffSummary['status'] =
          mainBytes === undefined ? 'added' : branchBytes === undefined ? 'deleted' : 'modified';
        changedFiles.push({ filePath, status, domain, addedLines: 0, removedLines: 0 });
        recordFileDomainChange(domainMap, domain, status);
      } else {
        applyFileConflictResolution({
          filePath,
          domain,
          fieldPath: 'binary',
          reason: 'binary_conflict',
          isBinary: true,
          baseSummary: baseBytes ? `${baseBytes.byteLength} bytes` : '(absent)',
          mainSummary: mainBytes ? `${mainBytes.byteLength} bytes` : '(absent)',
          branchSummary: branchBytes ? `${branchBytes.byteLength} bytes` : '(absent)',
          mainBytes,
          branchBytes,
          selection: input.selection,
          mergedFiles,
          changedFiles,
          conflicts,
          domainMap,
        });
      }
      continue;
    }

    // 4. Text / Markdown / JSON add / delete / 3-way line merge
    if (baseBytes === undefined && mainBytes === undefined && branchBytes !== undefined) {
      mergedFiles.set(filePath, branchBytes);
      changedFiles.push(
        buildFileDiffSummary({
          filePath,
          beforeText: null,
          afterText: decodeUtf8(branchBytes),
          domain,
        }),
      );
      recordFileDomainChange(domainMap, domain, 'added');
      continue;
    }

    if (baseBytes !== undefined && branchBytes === undefined) {
      if (mainBytes === undefined) continue;
      if (bytesEqual(baseBytes, mainBytes)) {
        mergedFiles.set(filePath, null);
        changedFiles.push(
          buildFileDiffSummary({
            filePath,
            beforeText: decodeUtf8(mainBytes),
            afterText: null,
            domain,
          }),
        );
        recordFileDomainChange(domainMap, domain, 'deleted');
      } else {
        applyFileConflictResolution({
          filePath,
          domain,
          fieldPath: 'file',
          reason: 'deleted_vs_modified',
          baseSummary: `${decodeUtf8(baseBytes).length} chars`,
          mainSummary: `modified (${decodeUtf8(mainBytes).length} chars)`,
          branchSummary: '(deleted)',
          mainBytes,
          branchBytes,
          selection: input.selection,
          mergedFiles,
          changedFiles,
          conflicts,
          domainMap,
        });
      }
      continue;
    }

    if (baseBytes !== undefined && mainBytes === undefined && branchBytes !== undefined) {
      applyFileConflictResolution({
        filePath,
        domain,
        fieldPath: 'file',
        reason: 'deleted_vs_modified',
        baseSummary: `${decodeUtf8(baseBytes).length} chars`,
        mainSummary: '(deleted)',
        branchSummary: `modified (${decodeUtf8(branchBytes).length} chars)`,
        mainBytes,
        branchBytes,
        selection: input.selection,
        mergedFiles,
        changedFiles,
        conflicts,
        domainMap,
      });
      continue;
    }

    const mainText = decodeUtf8(mainBytes);
    const textRes = mergeTextThreeWay({
      baseText: decodeUtf8(baseBytes),
      mainText,
      branchText: decodeUtf8(branchBytes),
      filePath,
      domain,
      selection: input.selection,
    });
    conflicts.push(...textRes.conflicts);
    if (textRes.changed) {
      mergedFiles.set(filePath, encodeUtf8(textRes.mergedText));
      changedFiles.push(
        buildFileDiffSummary({
          filePath,
          beforeText: mainBytes ? mainText : null,
          afterText: textRes.mergedText,
          domain,
        }),
      );
      recordFileDomainChange(domainMap, domain, mainBytes ? 'modified' : 'added');
    }
  }

  const journalOpsSummary =
    input.selection?.includeJournalOps === false ? [] : summarizeBranchJournalOps(journal);
  const journalOpCount = journalOpsSummary.length;
  const lockedConflictCount = conflicts.filter(
    (c) => c.locked === true || c.reason === 'locked_field_protected',
  ).length;
  const status: BranchDryRunMergeReport['status'] =
    conflicts.length > 0
      ? 'conflict'
      : changedFiles.length > 0 || journalOpCount > 0
        ? 'clean'
        : 'empty';
  const report: BranchDryRunMergeReport = {
    runId: input.runId,
    branchName,
    baseCommitOid,
    mainHeadOid,
    branchHeadOid,
    status,
    canDirectMerge: status === 'clean' && conflicts.length === 0 && lockedConflictCount === 0,
    changedFiles,
    domainChanges: [...domainMap.entries()].map(([domain, s]) => ({
      domain,
      added: s.added,
      modified: s.modified,
      deleted: s.deleted,
      ...(s.entityIds.size > 0 ? { entityIds: [...s.entityIds] } : {}),
    })),
    journalOpCount,
    journalOpsSummary,
    conflicts,
    lockedConflictCount,
    generatedAt: new Date().toISOString(),
  };

  return {
    report,
    mergedFiles,
    branchTouchedFiles,
    mainWorkingFiles,
    journal,
    branchName,
    baseCommitOid,
    branchHeadOid,
    mainHeadOid,
    shadowWorkspacePath,
  };
}

export async function dryRunDeepInquiryBranchMerge(
  input: DryRunDeepInquiryBranchMergeInput,
): Promise<BranchDryRunMergeReport> {
  return (await computeHybridBranchMergeInternal(input)).report;
}

export async function dryRunDeepInquiryBranchMergeForTrack(
  input: DryRunDeepInquiryBranchMergeInput & { effectiveRatingTrack: EffectiveRatingTrack },
): Promise<{ report: BranchDryRunMergeReport; restrictedFiles: string[] }> {
  const computed = await computeHybridBranchMergeInternal(input);
  if (!doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack)) {
    const restrictedFiles = findDualTrackRestrictedMergedFiles(
      computed.mergedFiles,
      computed.mainWorkingFiles,
      computed.branchTouchedFiles,
      computed.report,
    );
    if (restrictedFiles.length > 0 || hasAdultRestrictedBranchReportContent(computed.report)) {
      return {
        report: redactBranchReportForDualTrack(computed.report),
        restrictedFiles: restrictedFiles.length > 0 ? restrictedFiles : ['report'],
      };
    }
  } else {
    const b = assertDualTrackBranchMergeBoundary({
      ...computed,
      effectiveRatingTrack: input.effectiveRatingTrack,
    });
    if (!b.ok) return { report: computed.report, restrictedFiles: b.blockedTargets };
  }
  return { report: computed.report, restrictedFiles: [] };
}

function emitPostMergeUiNotifications(
  mainProjectPath: string,
  writtenPaths: readonly string[],
  deletedPaths: readonly string[],
  hindsightChanged: boolean,
): void {
  const allTouched = [...writtenPaths, ...deletedPaths];
  if (allTouched.some((p) => p === 'project.yaml' || isCanonShardPath(p)))
    notifyUI({ type: 'outline:changed', projectPath: mainProjectPath });
  const chapterIds = new Set<string>();
  for (const rel of allTouched) {
    const m = /^chapters\/([^/]+)\.md$/i.exec(rel);
    if (m?.[1]) chapterIds.add(m[1]);
  }
  for (const chapterId of chapterIds)
    notifyUI({ type: 'chapter:changed', projectPath: mainProjectPath, chapterId });
  if (allTouched.length > 0)
    notifyUI({
      type: 'file:changed',
      projectPath: mainProjectPath,
      path: allTouched[0]!,
      paths: allTouched,
    });
  if (hindsightChanged) notifyUI({ type: 'hindsight:changed', projectPath: mainProjectPath });
  notifyUI({ type: 'git:changed', projectPath: mainProjectPath });
}

/** Serialized, conflict-checked hybrid merge of a DeepInquiry shadow branch back into `mainProjectPath`. */
export async function executeDeepInquiryBranchMerge(
  input: ExecuteDeepInquiryBranchMergeInput,
): Promise<ExecuteDeepInquiryBranchMergeResult> {
  const projectId = resolveAuthoritativeProjectId(input.mainProjectPath, input.projectIdOverride);
  assertNotShowcaseSandboxWrite({ projectDir: input.mainProjectPath, projectId });

  return await withProjectLock(input.mainProjectPath, async () => {
    const computed = await computeHybridBranchMergeInternal(input);
    const {
      report,
      mergedFiles,
      branchTouchedFiles,
      mainWorkingFiles,
      journal,
      branchName,
      branchHeadOid,
      shadowWorkspacePath,
    } = computed;

    if (!doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack)) {
      const restricted = findDualTrackRestrictedMergedFiles(
        mergedFiles,
        mainWorkingFiles,
        branchTouchedFiles,
        report,
      );
      if (restricted.length > 0 || hasAdultRestrictedBranchReportContent(report)) {
        return {
          ok: false,
          reason: 'dual_track_adult_rejected',
          report: redactBranchReportForDualTrack(report),
          error: `Blocked merging adult-restricted branch content onto ${input.effectiveRatingTrack} project`,
        };
      }
    } else {
      const b = assertDualTrackBranchMergeBoundary({
        ...computed,
        effectiveRatingTrack: input.effectiveRatingTrack,
      });
      if (!b.ok) return { ok: false, reason: 'dual_track_adult_rejected', report, error: b.error };
    }

    if (report.conflicts.length > 0 || report.lockedConflictCount > 0) {
      updateStoredBranchMetadataIfPresent(input.mainProjectPath, input.runId, {
        mergeStatus: 'ready_conflict',
        lastDryRunAt: report.generatedAt,
        mergeReport: report,
      });
      return { ok: false, reason: 'unresolved_conflicts', report };
    }
    if (input.requireCleanDirectMerge && !report.canDirectMerge) {
      return {
        ok: false,
        reason: report.status === 'empty' ? 'empty_merge' : 'not_clean_for_direct_merge',
        report,
      };
    }
    if (report.status === 'empty') return { ok: false, reason: 'empty_merge', report };
    const commitMessage = input.commitMessage?.trim() || `[DeepInquiry] Merge branch ${branchName}`;
    const gitRes = await createMainMergeCommitFromFiles({
      mainProjectPath: input.mainProjectPath,
      branchName,
      branchHeadOid,
      mergedFiles,
      commitMessage,
      deleteBranchAfter: false,
      alreadyLocked: true,
    });

    if (
      gitRes.writtenPaths.some((p) => p === 'project.yaml' || isCanonShardPath(p)) ||
      gitRes.deletedPaths.some((p) => p === 'project.yaml' || isCanonShardPath(p))
    ) {
      try {
        invalidateParsedProjectDocumentCache(
          path.join(path.resolve(input.mainProjectPath), 'project.yaml'),
        );
        invalidateCanonShardSerializationCache(input.mainProjectPath);
      } catch {
        // Non-fatal cache invalidation
      }
    }

    try {
      const { cancelAndDrainProject } = await import('../../db/derivedIndexBus');
      await cancelAndDrainProject(input.mainProjectPath);
    } catch {
      // Best-effort drain before invalidating derived SQLite tables
    }

    invalidateProjectSqliteDerivedTables(input.mainProjectPath);

    let journalReplay: BranchJournalReplayResult | undefined;
    if (input.selection?.includeJournalOps !== false && journal && journal.ops.length > 0) {
      journalReplay = replayBranchJournal({
        mainProjectPath: input.mainProjectPath,
        journal,
        effectiveRatingTrack: input.effectiveRatingTrack,
        projectIdOverride: projectId,
      });
    }

    emitPostMergeUiNotifications(
      input.mainProjectPath,
      gitRes.writtenPaths,
      gitRes.deletedPaths,
      journalReplay?.hindsightChanged === true,
    );
    if (journalReplay?.worldChanged) sendWorldChanged({ projectId, kind: 'backfill' });

    // If any journal op failed, keep branch ref & shadow workspace intact so payload is never lost!
    if (journalReplay && !journalReplay.ok) {
      updateStoredBranchMetadataIfPresent(input.mainProjectPath, input.runId, {
        mergeStatus: 'failed',
        mergeCommitOid: gitRes.mergeCommitOid,
        preMergeSnapshotOid: gitRes.preMergeSnapshotOid,
        lastDryRunAt: report.generatedAt,
        mergeReport: report,
      });
      return {
        ok: false,
        reason: 'journal_replay_failed',
        report,
        mergeCommitOid: gitRes.mergeCommitOid,
        preMergeSnapshotOid: gitRes.preMergeSnapshotOid,
        writtenPaths: gitRes.writtenPaths,
        deletedPaths: gitRes.deletedPaths,
        journalReplay,
        globalProposalsToSurface: journalReplay.globalProposalsToSurface,
        error: journalReplay.failedOps.map((f) => `${f.opId}(${f.kind}): ${f.error}`).join('; '),
      };
    }

    if (input.deleteBranchAfter !== false) {
      await discardProjectBranchRef({ mainProjectPath: input.mainProjectPath, branchName });
    }
    updateStoredBranchMetadataIfPresent(input.mainProjectPath, input.runId, {
      mergeStatus: 'merged',
      mergeCommitOid: gitRes.mergeCommitOid,
      preMergeSnapshotOid: gitRes.preMergeSnapshotOid,
      lastDryRunAt: report.generatedAt,
      mergeReport: report,
      shadowWorkspacePath: null,
    });
    await cleanupShadowBranchWorkspace({
      mainProjectPath: input.mainProjectPath,
      runId: input.runId,
      shadowWorkspacePath,
    });
    return {
      ok: true,
      report,
      mergeCommitOid: gitRes.mergeCommitOid,
      preMergeSnapshotOid: gitRes.preMergeSnapshotOid,
      writtenPaths: gitRes.writtenPaths,
      deletedPaths: gitRes.deletedPaths,
      journalReplay,
      globalProposalsToSurface: journalReplay?.globalProposalsToSurface ?? [],
    };
  });
}

/** Discards a DeepInquiry shadow branch ref and removes its isolated shadow directory without touching `main`. */
export async function discardDeepInquiryBranch(
  input: DiscardDeepInquiryBranchInput,
): Promise<DiscardDeepInquiryBranchResult> {
  const projectId = resolveAuthoritativeProjectId(input.mainProjectPath, input.projectIdOverride);
  assertNotShowcaseSandboxWrite({ projectDir: input.mainProjectPath, projectId });
  return await withProjectLock(input.mainProjectPath, async () => {
    const stored = readStoredBranchMetadataReadonly(input.mainProjectPath, input.runId);
    const activeReg = listActiveShadowWorkspacesForProject(input.mainProjectPath).find(
      (r) => r.runId === input.runId,
    );
    const branchName = normalizeLocalBranchName(
      input.branchName ??
        stored?.branchName ??
        activeReg?.branchName ??
        `${DEEP_INQUIRY_BRANCH_PREFIX}${input.runId}`,
    );
    const shadowWorkspacePath =
      input.shadowWorkspacePath ?? stored?.shadowWorkspacePath ?? activeReg?.shadowWorkspacePath;
    const { deleted } = await discardProjectBranchRef({
      mainProjectPath: input.mainProjectPath,
      branchName,
    });
    await cleanupShadowBranchWorkspace({
      mainProjectPath: input.mainProjectPath,
      runId: input.runId,
      shadowWorkspacePath,
    });
    updateStoredBranchMetadataIfPresent(input.mainProjectPath, input.runId, {
      mergeStatus: 'discarded',
      shadowWorkspacePath: null,
    });
    notifyUI({ type: 'git:changed', projectPath: input.mainProjectPath });
    return { ok: true, branchName, refDeleted: deleted };
  });
}

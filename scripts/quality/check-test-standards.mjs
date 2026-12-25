#!/usr/bin/env node
/**
 * Closure 0.5.0+ — Test Hygiene & Ratchet Guard (`scripts/quality/check-test-standards.mjs`)
 *   T1 (`no-non-guardrail-source-regex-lock`) — blocks non-allowlisted repo-source `readFileSync`
 *       locks (`.css`, `.tsx`, `.ts`, `.mjs`, `.cjs`, `.json`, `prompts/*.yaml`, `SKILL.md`, `src/prompt/`, `shared/i18n/*.yaml`).
 *   T2 (`no-per-page-i18n-test`) — zero-debt hard block against non-allowlisted `*i18n*.test.ts(x)`.
 *   T3 (`no-wave-fragment-test-name`) — blocks new `wave*`/`round*`/`polish*`/`p[0-3]*`/`w[0-9]+[a-z]?*`/`cr[0-9]+*` test filenames.
 *   T4 (`max-vi-mock-per-test-file`) — caps `vi.mock(...) <= 3` per test file (ratcheted per-file `maxCount`).
 *   T5 (`no-mock-call-mirror-test`) — blocks new test files with `vi.mock >= 3 && toHaveBeenCalled* >= 15`.
 *   T6 (`max-test-file-lines`) — caps new test files at `<= 600` lines (ratcheted per-file `maxLines`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(__filename), '../..');
const DEFAULT_BASELINE_PATH = path.resolve(
  path.dirname(__filename),
  'test-standards-baseline.json',
);

export const BASELINE_SCHEMA = 'closure.test-standards-baseline.v1';
export const RULES = {
  T1: 'no-non-guardrail-source-regex-lock',
  T2: 'no-per-page-i18n-test',
  T3: 'no-wave-fragment-test-name',
  T4: 'max-vi-mock-per-test-file',
  T5: 'no-mock-call-mirror-test',
  T6: 'max-test-file-lines',
};

export const MAX_VI_MOCKS_PER_FILE = 3;
export const MOCK_MIRROR_VI_MOCK_THRESHOLD = 3;
export const MOCK_MIRROR_CALLED_THRESHOLD = 15;
export const MAX_TEST_FILE_LINES = 600;

const SCAN_ROOTS = ['apps', 'packages'];
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'release',
  '.git',
  '.turbo',
  '.wrangler',
  'coverage',
  '__pycache__',
]);
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const I18N_TEST_NAME_RE = /i18n/i;
const WAVE_FRAGMENT_NAME_RE = /^(?:wave|round|polish|p[0-3]|w[0-9]+[a-z]?|cr[0-9]+)/i;

/** Official guardrail allowlist (canonical repo-relative paths). */
export const OFFICIAL_T1_ALLOWLIST = new Set([
  'apps/desktop/client/ui/test/designSystemGuards.test.ts',
  'apps/desktop/client/ui/test/toastLayerLock.test.ts',
  'apps/desktop/client/ui/test/fieldSpec.schemaCrossCheck.test.ts',
  'apps/desktop/client/ui/test/i18nEngine.test.ts',
  'apps/desktop/client/ui/test/p1c1NonChineseUiI18n.test.tsx',
  'apps/desktop/client/ui/test/themePresets.behavior.test.ts',
  'apps/desktop/client/ui/test/settingsCards.test.tsx',
  'apps/desktop/client/ui/test/consoleRing.test.ts',
  'apps/desktop/client/shell/test/securitySurface.test.ts',
  'apps/desktop/client/shell/test/preload-sandbox-imports.test.ts',
  'apps/desktop/client/shell/test/macPackagingConfig.test.ts',
  'apps/desktop/client/shell/test/wave3MemoryAndDevBrandGuardrails.test.ts',
  'apps/desktop/client/shell/test/memoryAndDevBrandGuardrails.test.ts',
  'apps/desktop/client/shell/test/appVersion.test.ts',
  'apps/desktop/client/shell/test/codeMode/packagedResources.test.ts',
  'apps/desktop/client/shell/test/packagedResourceInclusion.test.ts',
  'apps/desktop/client/shell/test/localEmbeddingRuntimeCatalogV2.test.ts',
  'apps/desktop/client/shell/test/showcaseSandbox.behavior.test.ts',
  'apps/desktop/client/shell/test/tavernCompat/storageAndIpc.test.ts',
  'apps/desktop/client/shell/test/settingMdLockGuard.test.ts',
  'apps/desktop/agent/test/bundledSkillsIntegrity.test.ts',
  'apps/desktop/agent/test/creationLoopContract.test.ts',
  'apps/desktop/agent/test/postWriteParityGuard.test.ts',
  'apps/desktop/agent/test/dualTrackAntiFragmentationGuard.test.ts',
  'apps/desktop/agent/test/promptYamlContract.test.ts',
  'apps/desktop/agent/test/promptContractLint.test.ts',
  'apps/desktop/agent/test/searchBoostAssets.test.ts',
  'apps/desktop/agent/test/env.test.ts',
  'apps/desktop/agent/test/lintVendorInvariants.test.ts',
  'apps/desktop/agent/test/toolEffectCompleteness.test.ts',
  'apps/desktop/agent/test/visualToolsReachabilityContract.test.ts',
  'packages/model-protocols/test/nativeTextCutover.test.ts',
  'packages/shared-contracts/test/tavernCompat.test.ts',
  'packages/shared-contracts/tests/decision-routing-and-openrouter.test.ts',
  'packages/shared-contracts/tests/deepInquiry.contract.test.ts',
  'packages/shared-contracts/tests/focusedStateRepairContract.test.ts',
  'packages/shared-contracts/tests/leader-persona.test.ts',
  'packages/shared-contracts/tests/pure-helpers.test.ts',
  'packages/shared-contracts/tests/reviewPatchesP1.test.ts',
  'packages/shared-contracts/tests/sessionTrackScopeAndWave2Contracts.test.ts',
  'packages/shared-contracts/tests/settingGateRules.test.ts',
  'packages/shared-contracts/tests/style-exemplars.test.ts',
  'packages/shared-contracts/tests/tavernTrackIsolation.test.ts',
]);

export const OFFICIAL_T2_ALLOWLIST = new Set([
  'apps/desktop/client/ui/test/i18nEngine.test.ts',
  'apps/desktop/client/ui/test/p1c1NonChineseUiI18n.test.tsx',
]);

const REPO_SOURCE_TARGET_RE =
  /(?:\.(?:css|tsx|ts|mjs|cjs|json)\b|prompts\/[^'"`\s)]+\.ya?ml\b|SKILL\.md\b|src\/prompt\/|shared\/i18n\/[^'"`\s)]*\.ya?ml\b|shared\/i18n['"`/])/i;
const DATA_TARGET_EXT_RE = /\.(?:json|ya?ml)$/i;
const EXPLICIT_REPO_DATA_PATH_RE =
  /(?:^|[/\\])(?:apps|packages|prompts)\/|shared\/i18n\/|package\.json$/i;
const TEST_FIXTURES_PATH_RE = /(?:^|[/\\])test\/fixtures\//i;
const VI_MOCK_CALL_RE = /\bvi\.(?:mock|doMock)\s*\(/g;
const TO_HAVE_BEEN_CALLED_RE = /\btoHaveBeenCalled\w*\s*\(/g;
const REPO_ROOT_HINT_RE =
  /\b(?:__dirname|import\.meta\.dirname|import\.meta\.url|REPO_ROOT|repoRoot|SRC_DIR|srcDir|UI_ROOT|uiRoot|AGENT_ROOT|agentRoot|SHELL_ROOT|shellRoot|I18N_DIR|i18nDir|PROMPTS_DIR|promptsDir|PROMPT_DIR|promptDir|readSrc|readSource|readCss|readRepoFile|readUiFile)\b|\.\.\/(?:src|main|test|shared|prompts|styles|features|components)|(?:apps|packages)\/[a-z0-9-]+\//i;
const TMP_PATH_HINT_RE =
  /\b(?:tmp|tmpdir|temp|tempDir|tmpDir|tmpRoot|mkdtemp|mkdtempSync|projectDir|projectPath|fixtureDir|outDir|sandboxDir|workDir|scratchDir)\b/i;
const STRING_LITERAL_RE = /(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
const READ_FILE_SYNC_RE = /\b(?:readFileSync|readFile)\s*\(/g;

const toPosix = (p) => p.replace(/\\/g, '/');
const isTmpOnlyExpr = (expr) => TMP_PATH_HINT_RE.test(expr) && !REPO_ROOT_HINT_RE.test(expr);
const entryKey = (e) => `${e.rule}::${e.file}`;

function countLinesFast(text) {
  if (text.length === 0) return 0;
  let count = 1;
  let idx = -1;
  while ((idx = text.indexOf('\n', idx + 1)) !== -1) count += 1;
  return count;
}

function countRegexMatches(text, re) {
  re.lastIndex = 0;
  let count = 0;
  while (re.exec(text) !== null) count += 1;
  return count;
}

function stripComments(source) {
  let out = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      out += ch;
      while (++i < source.length) {
        out += source[i];
        if (source[i] === '\\' && i + 1 < source.length) out += source[++i];
        else if (source[i] === ch) break;
      }
    } else out += ch;
  }
  return out;
}

function extractBalancedArgs(text, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      while (++i < text.length) {
        if (text[i] === '\\') i += 1;
        else if (text[i] === ch) break;
      }
    } else if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return text.slice(openParenIndex + 1, i);
  }
  return text.slice(openParenIndex + 1, openParenIndex + 240);
}

function extractLiterals(text) {
  const results = [];
  STRING_LITERAL_RE.lastIndex = 0;
  let m;
  while ((m = STRING_LITERAL_RE.exec(text)) !== null) results.push(toPosix(m[2]));
  return results;
}

function isRepoSourceTargetHit(lit, expr) {
  if (!REPO_SOURCE_TARGET_RE.test(lit)) return false;
  if (TEST_FIXTURES_PATH_RE.test(lit) || TEST_FIXTURES_PATH_RE.test(expr)) return false;
  if (DATA_TARGET_EXT_RE.test(lit)) {
    return REPO_ROOT_HINT_RE.test(expr) || EXPLICIT_REPO_DATA_PATH_RE.test(lit);
  }
  return true;
}

function matchTarget(args, repoVars) {
  if (isTmpOnlyExpr(args)) return null;
  const direct = extractLiterals(args).find((lit) => isRepoSourceTargetHit(lit, args));
  if (direct) return direct;
  for (const [name, target] of repoVars.entries()) {
    if (new RegExp(`\\b${name}\\b`).test(args)) return target;
  }
  return null;
}

function findRepoSourceReadTarget(code) {
  if (!code.includes('readFileSync') && !code.includes('readFile')) return null;
  const repoVars = new Map();
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;]{1,420})/g;
  let m;
  while ((m = declRe.exec(code)) !== null) {
    if (isTmpOnlyExpr(m[2])) continue;
    const hit = extractLiterals(m[2]).find((lit) => isRepoSourceTargetHit(lit, m[2]));
    if (hit) repoVars.set(m[1], hit);
  }
  READ_FILE_SYNC_RE.lastIndex = 0;
  while ((m = READ_FILE_SYNC_RE.exec(code)) !== null) {
    const args = extractBalancedArgs(code, m.index + m[0].length - 1);
    const hit = matchTarget(args, repoVars);
    if (hit) return hit;
    if (/\b(?:shared\/i18n|src\/prompt|prompts)\b/.test(args) && !isTmpOnlyExpr(args)) {
      return args.slice(0, 80).trim();
    }
  }
  const wrapperRe =
    /(?:function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)(?:\s*:\s*[^={\n]+)?\s*\{[^}]{0,320}\b(?:readFileSync|readFile)\s*\(|(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\([^)]*\)(?:\s*:\s*[^=>{\n]+)?\s*=>\s*(?:\{[^}]{0,320})?\b(?:readFileSync|readFile)\s*\()/g;
  const wrapperFns = new Set();
  while ((m = wrapperRe.exec(code)) !== null) wrapperFns.add(m[1] || m[2]);
  for (const fnName of wrapperFns) {
    const callRe = new RegExp(`\\b${fnName}\\s*\\(`, 'g');
    while ((m = callRe.exec(code)) !== null) {
      const hit = matchTarget(extractBalancedArgs(code, m.index + m[0].length - 1), repoVars);
      if (hit) return hit;
    }
  }
  return null;
}

export function analyzeTestFile(relPath, sourceText) {
  const normalized = toPosix(relPath).replace(/^\.\//, '');
  const baseName = path.posix.basename(normalized);
  if (!TEST_FILE_RE.test(baseName)) return [];
  const findings = [];
  if (I18N_TEST_NAME_RE.test(baseName) && !OFFICIAL_T2_ALLOWLIST.has(normalized)) {
    findings.push({
      rule: RULES.T2,
      file: normalized,
      reason: `non-allowlisted i18n test "${baseName}"`,
    });
  }
  if (WAVE_FRAGMENT_NAME_RE.test(baseName)) {
    findings.push({
      rule: RULES.T3,
      file: normalized,
      reason: `wave/round/polish/p/w/cr fragment "${baseName}"`,
    });
  }
  const stripped =
    sourceText.includes('readFileSync') ||
    sourceText.includes('readFile') ||
    sourceText.includes('vi.mock') ||
    sourceText.includes('vi.doMock') ||
    sourceText.includes('toHaveBeenCalled')
      ? stripComments(sourceText)
      : '';
  if (
    !OFFICIAL_T1_ALLOWLIST.has(normalized) &&
    (sourceText.includes('readFileSync') || sourceText.includes('readFile'))
  ) {
    const target = findRepoSourceReadTarget(stripped);
    if (target)
      findings.push({ rule: RULES.T1, file: normalized, reason: `readFileSync lock (${target})` });
  }
  const viMockCount = stripped ? countRegexMatches(stripped, VI_MOCK_CALL_RE) : 0;
  const calledCount = stripped ? countRegexMatches(stripped, TO_HAVE_BEEN_CALLED_RE) : 0;
  if (viMockCount > MAX_VI_MOCKS_PER_FILE) {
    findings.push({
      rule: RULES.T4,
      file: normalized,
      reason: `vi.mock count ${viMockCount} > ${MAX_VI_MOCKS_PER_FILE}`,
      maxCount: viMockCount,
    });
  }
  if (viMockCount >= MOCK_MIRROR_VI_MOCK_THRESHOLD && calledCount >= MOCK_MIRROR_CALLED_THRESHOLD) {
    findings.push({
      rule: RULES.T5,
      file: normalized,
      reason: `mock-call mirror (vi.mock=${viMockCount}, toHaveBeenCalled*=${calledCount})`,
    });
  }
  const lineCount = countLinesFast(sourceText);
  if (lineCount > MAX_TEST_FILE_LINES) {
    findings.push({
      rule: RULES.T6,
      file: normalized,
      reason: `test file lines ${lineCount} > ${MAX_TEST_FILE_LINES}`,
      maxLines: lineCount,
    });
  }
  return findings;
}

export const sortEntries = (entries) =>
  [...entries]
    .map((e) => {
      const out = { rule: e.rule, file: toPosix(e.file) };
      if (typeof e.maxCount === 'number') out.maxCount = e.maxCount;
      if (typeof e.maxLines === 'number') out.maxLines = e.maxLines;
      return out;
    })
    .sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file));

export function compareAgainstBaseline(currentEntries, baselineEntries) {
  const cur = sortEntries(currentEntries);
  const base = sortEntries(baselineEntries);
  const curMap = new Map(cur.map((e) => [entryKey(e), e]));
  const baseMap = new Map(base.map((e) => [entryKey(e), e]));
  const added = [];
  const removed = [];
  const unchanged = [];
  for (const e of cur) {
    const b = baseMap.get(entryKey(e));
    if (!b) {
      added.push(e);
    } else if (typeof e.maxCount === 'number' && typeof b.maxCount === 'number') {
      if (e.maxCount > b.maxCount) added.push(e);
      else if (e.maxCount < b.maxCount) removed.push(b);
      else unchanged.push(e);
    } else if (typeof e.maxLines === 'number' && typeof b.maxLines === 'number') {
      if (e.maxLines > b.maxLines) added.push(e);
      else if (e.maxLines < b.maxLines) removed.push(b);
      else unchanged.push(e);
    } else {
      unchanged.push(e);
    }
  }
  for (const b of base) {
    if (!curMap.has(entryKey(b))) removed.push(b);
  }
  return { added, removed, unchanged };
}

function collectTestFilesUnder(rootDir) {
  const out = [];
  const walk = (absDir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && !IGNORED_DIRS.has(ent.name)) walk(path.join(absDir, ent.name));
      else if (ent.isFile() && TEST_FILE_RE.test(ent.name)) {
        out.push(toPosix(path.relative(rootDir, path.join(absDir, ent.name))));
      }
    }
  };
  for (const sub of SCAN_ROOTS) {
    const abs = path.join(rootDir, sub);
    if (fs.existsSync(abs)) walk(abs);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function scanTestFiles(rootDir = DEFAULT_ROOT, { files } = {}) {
  const relFiles = Array.isArray(files)
    ? files
        .map((f) =>
          toPosix(path.relative(rootDir, path.isAbsolute(f) ? f : path.resolve(rootDir, f))),
        )
        .filter(
          (rel) =>
            !rel.startsWith('..') &&
            SCAN_ROOTS.some((root) => rel.startsWith(`${root}/`)) &&
            TEST_FILE_RE.test(path.posix.basename(rel)),
        )
    : collectTestFilesUnder(rootDir);
  const findings = [];
  for (const rel of relFiles) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) findings.push(...analyzeTestFile(rel, fs.readFileSync(abs, 'utf8')));
  }
  return { filesScanned: relFiles.length, findings };
}

function countByRule(findings) {
  const counts = {
    [RULES.T1]: 0,
    [RULES.T2]: 0,
    [RULES.T3]: 0,
    [RULES.T4]: 0,
    [RULES.T5]: 0,
    [RULES.T6]: 0,
  };
  for (const f of findings) counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  return counts;
}

const loadBaseline = (p) => {
  if (!fs.existsSync(p)) return { schema: BASELINE_SCHEMA, entries: [] };
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  return { schema: parsed.schema ?? BASELINE_SCHEMA, entries: parsed.entries ?? [] };
};

const writeBaseline = (p, entries) =>
  fs.writeFileSync(
    p,
    `${JSON.stringify({ schema: BASELINE_SCHEMA, entries: sortEntries(entries) }, null, 2)}\n`,
    'utf8',
  );

export function runSelfTest() {
  const checks = [
    [
      'T1 catches CSS readFileSync',
      analyzeTestFile(
        'apps/ui/test/a.test.tsx',
        `readFileSync(resolve(__dirname, '../src/a.css'), 'utf8')`,
      ).some((f) => f.rule === RULES.T1),
    ],
    [
      'T1 ignores tmpDir .css read',
      analyzeTestFile(
        'apps/shell/test/a.test.ts',
        `const tmpDir = mkdtempSync('x'); readFileSync(join(tmpDir, 'a.css'), 'utf8')`,
      ).length === 0,
    ],
    [
      'T1 allowlist exempts designSystemGuards',
      analyzeTestFile(
        'apps/desktop/client/ui/test/designSystemGuards.test.ts',
        `readFileSync('../src/a.css')`,
      ).length === 0,
    ],
    [
      'T2 catches per-page i18n test',
      analyzeTestFile('apps/ui/test/settingsI18n.test.tsx', '').some((f) => f.rule === RULES.T2),
    ],
    [
      'T2 allowlist exempts i18nEngine',
      analyzeTestFile('apps/desktop/client/ui/test/i18nEngine.test.ts', '').length === 0,
    ],
    [
      'T1 catches .ts/.mjs/.cjs/.json readFileSync',
      analyzeTestFile(
        'apps/ui/test/a.test.ts',
        `readFileSync(resolve(__dirname, '../src/foo.ts'), 'utf8')`,
      ).some((f) => f.rule === RULES.T1) &&
        analyzeTestFile(
          'apps/ui/test/b.test.ts',
          `readFileSync(resolve(__dirname, '../src/bar.mjs'), 'utf8')`,
        ).some((f) => f.rule === RULES.T1) &&
        analyzeTestFile(
          'apps/ui/test/c.test.ts',
          `readFileSync(resolve(__dirname, '../src/baz.json'), 'utf8')`,
        ).some((f) => f.rule === RULES.T1),
    ],
    [
      'T3 catches wave/round/polish/p1/w4/cr fragment filenames',
      ['wave99Foo.test.tsx', 'p1Fix.test.ts', 'w4Guard.test.ts', 'cr12Hotfix.test.ts'].every((n) =>
        analyzeTestFile(`apps/ui/test/${n}`, '').some((f) => f.rule === RULES.T3),
      ),
    ],
    [
      'T4 caps vi.mock > 3 per file',
      analyzeTestFile('apps/ui/test/m.test.ts', `vi.mock('a'); vi.mock('b'); vi.mock('c');`).every(
        (f) => f.rule !== RULES.T4,
      ) &&
        analyzeTestFile(
          'apps/ui/test/m.test.ts',
          `vi.mock('a'); vi.mock('b'); vi.mock('c'); vi.mock('d');`,
        ).some((f) => f.rule === RULES.T4 && f.maxCount === 4),
    ],
    [
      'T5 catches vi.mock >= 3 && toHaveBeenCalled* >= 15',
      analyzeTestFile(
        'apps/ui/test/mirror.test.ts',
        `vi.mock('a'); vi.mock('b'); vi.mock('c');\n${'expect(fn).toHaveBeenCalledWith(1);\n'.repeat(15)}`,
      ).some((f) => f.rule === RULES.T5),
    ],
    [
      'T6 caps test file lines > 600',
      analyzeTestFile('apps/ui/test/len.test.ts', 'const a = 1;\n'.repeat(601)).some(
        (f) => f.rule === RULES.T6 && f.maxLines === 602,
      ),
    ],
    ['T3 allows domain filename', analyzeTestFile('apps/ui/test/editor.test.tsx', '').length === 0],
    [
      'ratchet reports added=1 removed=1',
      (() => {
        const c = compareAgainstBaseline(
          [
            { rule: RULES.T3, file: 'a.test.ts' },
            { rule: RULES.T3, file: 'n.test.ts' },
          ],
          [
            { rule: RULES.T3, file: 'a.test.ts' },
            { rule: RULES.T3, file: 'o.test.ts' },
          ],
        );
        return c.added.length === 1 && c.removed.length === 1;
      })(),
    ],
  ];
  for (const [name, ok] of checks)
    if (!ok) throw new Error(`[check-test-standards] self-test failed: ${name}`);
  return { passed: true, checks: checks.length };
}

function parseCliArgs(argv) {
  const opts = {
    strictRatchet: false,
    updateBaseline: false,
    captureBaseline: false,
    selfTest: false,
    json: false,
    files: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--strict-ratchet') opts.strictRatchet = true;
    else if (a === '--update-baseline') opts.updateBaseline = true;
    else if (a === '--capture-baseline') opts.captureBaseline = true;
    else if (a === '--self-test') opts.selfTest = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--files') {
      opts.files = [];
      for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j += 1) {
        opts.files.push(argv[j]);
        i = j;
      }
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.selfTest) return console.log(JSON.stringify(runSelfTest()));
  const startedAt = performance.now();
  const scan = scanTestFiles(DEFAULT_ROOT, { files: opts.files ?? undefined });
  const elapsedMs = Math.round(performance.now() - startedAt);
  const baseline = loadBaseline(DEFAULT_BASELINE_PATH);
  const isScoped = Array.isArray(opts.files);

  if (opts.captureBaseline) {
    if (isScoped) {
      console.error('[check-test-standards] --capture-baseline incompatible with --files');
      process.exit(1);
    }
    const t2 = scan.findings.filter((f) => f.rule === RULES.T2);
    if (t2.length > 0) {
      console.error(`[check-test-standards] REFUSED capture: T2=${t2.length}`);
      process.exit(1);
    }
    writeBaseline(DEFAULT_BASELINE_PATH, scan.findings);
    console.log(
      `[check-test-standards] captured baseline (${scan.findings.length} entries across ${scan.filesScanned} files in ${elapsedMs}ms): ${JSON.stringify(countByRule(scan.findings))}`,
    );
    return;
  }

  const fileSet = isScoped
    ? new Set(
        opts.files.map((f) =>
          toPosix(
            path.relative(DEFAULT_ROOT, path.isAbsolute(f) ? f : path.resolve(DEFAULT_ROOT, f)),
          ),
        ),
      )
    : null;
  const cmp = compareAgainstBaseline(
    scan.findings,
    fileSet ? baseline.entries.filter((e) => fileSet.has(toPosix(e.file))) : baseline.entries,
  );
  const t2Violations = scan.findings.filter((f) => f.rule === RULES.T2);
  const blocking = [...t2Violations, ...cmp.added.filter((a) => a.rule !== RULES.T2)];

  if (opts.updateBaseline) {
    if (isScoped || blocking.length > 0) {
      console.error(
        `[check-test-standards] REFUSED --update-baseline (scoped=${isScoped}, new=${blocking.length})`,
      );
      for (const b of blocking) console.error(`  + ${b.rule}: ${b.file}`);
      process.exit(1);
    }
    writeBaseline(DEFAULT_BASELINE_PATH, scan.findings);
    console.log(
      `[check-test-standards] tightened baseline: removed ${cmp.removed.length}, remaining ${scan.findings.length} (${elapsedMs}ms)`,
    );
    return;
  }

  const unprunedRemoved = opts.strictRatchet && !isScoped ? cmp.removed : [];
  const ok = blocking.length === 0 && unprunedRemoved.length === 0;

  if (opts.json) {
    console.log(
      JSON.stringify({
        filesScanned: scan.filesScanned,
        elapsedMs,
        counts: countByRule(scan.findings),
        added: cmp.added,
        removed: cmp.removed,
        ok,
      }),
    );
  } else {
    console.log(
      `[check-test-standards] scanned ${scan.filesScanned} test files in ${elapsedMs}ms | total=${scan.findings.length} ${JSON.stringify(countByRule(scan.findings))} | new=${cmp.added.length} removed=${cmp.removed.length}`,
    );
    for (const v of blocking) {
      const detail = scan.findings.find((f) => f.rule === v.rule && f.file === v.file);
      console.error(`  [FAIL] ${v.rule}: ${v.file}${detail ? ` (${detail.reason})` : ''}`);
    }
    if (unprunedRemoved.length > 0) {
      console.error(
        `  [FAIL] strict-ratchet: ${unprunedRemoved.length} resolved baseline entry/entries not pruned — run --update-baseline.`,
      );
    } else if (!isScoped && cmp.removed.length > 0) {
      console.log(
        `[check-test-standards] TIP: ${cmp.removed.length} resolved — run --update-baseline to tighten.`,
      );
    }
  }
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main();

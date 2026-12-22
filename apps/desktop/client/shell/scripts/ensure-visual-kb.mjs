import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(shellDir, '../../../..');
const db = path.join(shellDir, 'resources', 'visual-kb', 'visual-dictionary.sqlite');
const manifestPath = path.join(shellDir, 'resources', 'visual-kb', 'manifest.json');
const buildScript = path.join(repoRoot, 'scripts', 'build-visual-dictionary.mjs');
const sources = [
  buildScript,
  path.join(shellDir, 'main', 'imageStudio', 'studioDictionary.ts'),
  path.join(repoRoot, 'packages', 'novelai-core', 'src', 'lib', 'v5Controls.ts'),
  path.join(
    repoRoot,
    'packages',
    'novelai-core',
    'third_party',
    'DanbooruSearchOnline',
    'origin_database',
    'tags_enhanced.csv.br',
  ),
  path.join(
    repoRoot,
    'packages',
    'novelai-core',
    'third_party',
    'DanbooruSearchOnline',
    'origin_database',
    'tag_groups.json.br',
  ),
  path.join(
    repoRoot,
    'packages',
    'novelai-core',
    'third_party',
    'DanbooruSearchOnline',
    'dso-dictionary.json.br',
  ),
];

let needBuild = !fs.existsSync(db);
if (!needBuild) {
  const st = fs.statSync(db);
  if (!st.isFile() || st.size <= 0) {
    needBuild = true;
  } else {
    let isFullCodex = false;
    let hasFullOfflineDict = false;
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      isFullCodex = Boolean(
        (m?.sources?.n45GeneralDocxPresent || m?.sources?.n5GeneralDocxPresent) &&
          m?.dbSizeBytes === st.size,
      );
      hasFullOfflineDict = Boolean(
        m?.sources?.dsoCsvPresent &&
          m?.dbSizeBytes === st.size &&
          (m?.counts?.tagsTotal ?? 0) >= 50000,
      );
    } catch {
      // Corrupt or unreadable manifest falls through to rebuild.
    }
    if (!isFullCodex) {
      needBuild =
        !hasFullOfflineDict ||
        sources.some((src) => fs.existsSync(src) && fs.statSync(src).mtimeMs > st.mtimeMs);
    }
  }
}

if (needBuild) {
  execFileSync(process.execPath, [buildScript, '--offline-only'], {
    cwd: shellDir,
    stdio: 'inherit',
  });
}

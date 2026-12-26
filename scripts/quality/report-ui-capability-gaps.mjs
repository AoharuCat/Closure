#!/usr/bin/env node
/**
 * Closure — Non-blocking IPC-to-UI Capability Gap Radar (`report-ui-capability-gaps.mjs`)
 * Scans IPC manifests against `apps/desktop/client/ui/src/` (`shared/api/` vs UI callers).
 * Flags: --json. Always exits 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFESTS_DIR = path.join(ROOT, 'packages/shared-contracts/src/ipc/manifests');
const UI_SRC_DIR = path.join(ROOT, 'apps/desktop/client/ui/src');
const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const ENTRY_RE =
  /preloadPath:\s*'([^']+)'[^}]*?topLevelKey:\s*'([^']+)'[^}]*?channels:\s*Object\.freeze\(\[([^\]]*)\]\),\s*transport:\s*'([^']+)',\s*domain:\s*'([^']+)',\s*risk:\s*'([^']+)'/g;
const STR_RE = /'([^']+)'|"([^"]+)"/g;
const IDENT_RE = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
const MEMBER_RE = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
const BRIDGE_PAIR_RE =
  /\b(?:callDesktop(?:Optional|Fallback|Result)?|subscribeDesktopEvent|bindDesktop(?:Optional)?|bindKernel)\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
const BRIDGE_CHECK_RE = /\bhasDesktopMethod\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
const GET_NS_RE =
  /\bgetDesktopNamespace\(\s*['"]([^'"]+)['"]\s*\)\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
const DIRECT_RE =
  /\bclosureDesktop\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
const PROXY_RE =
  /\bexport\s+const\s+(\w+)(?:\s*:\s*[^=]+)?\s*=\s*createDesktopNamespaceProxy\(\s*['"]([^'"]+)['"]/g;
const LOCAL_BIND_RE =
  /\bconst\s+(\w+)\s*=\s*bindDesktop(?:Optional)?\(\s*['"](\w+)['"]\s*,\s*['"](\w+)['"]/g;
const EXPORT_RE = /^export\s+(?:const|async\s+function|function)\s+(\w+)\b/gm;
const EXPORT_WRAP_RE = /\bexport\s+const\s+(\w+)\s*=\s*bind\w*\(\s*['"](\w+)['"]\s*\)/g;
const OBJ_CALL_RE = /^\s*(\w+)\s*:\s*(?:\([^)]*\)|\w+)\s*=>\s*[^,\r\n]*?\.\s*(\w+)\b/gm;
const OBJ_ALIAS_RE = /^\s*(\w+)\s*:\s*(\w+)\s*,?\s*$/gm;
const NS_CALL_RE =
  /\b(?:getDesktopNamespace|createDesktopNamespaceProxy|callDesktop\w*|subscribeDesktopEvent|bindDesktop\w*|hasDesktopMethod|bindKernel|hasAll)\(\s*['"](\w+)['"]/g;
const DIRECT_NS_RE = /\bclosureDesktop\s*\??\.\s*(\w+)/g;
const HELPER_CALL_RE = /\b(?:call|bind|invoke)[A-Z]\w*\(\s*['"](\w+)['"]/g;
const GENERIC = new Set(
  'open read close query cancel execute save delete list clear update load get set run reset status command platform'.split(
    ' ',
  ),
);

const scan = (re, text, fn) => {
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)) !== null; ) fn(m);
};
const push = (map, k, v) => {
  if (!v) return;
  const arr = map.get(k);
  if (arr) arr.push(v);
  else map.set(k, [v]);
};

function collectFiles(absDir, relPrefix = '') {
  const out = [];
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const full = path.join(absDir, ent.name);
    if (ent.isDirectory() && ent.name !== '__tests__' && ent.name !== 'node_modules') {
      out.push(...collectFiles(full, rel));
    } else if (
      ent.isFile() &&
      /\.(ts|tsx)$/.test(ent.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(ent.name)
    ) {
      out.push({ rel, full });
    }
  }
  return out;
}

function loadEntries() {
  const entries = [];
  for (const f of fs
    .readdirSync(MANIFESTS_DIR)
    .filter((x) => x.endsWith('.manifest.ts'))
    .sort()) {
    scan(ENTRY_RE, fs.readFileSync(path.join(MANIFESTS_DIR, f), 'utf8'), (m) => {
      const channels = [];
      scan(STR_RE, m[3], (sm) => channels.push(sm[1] ?? sm[2]));
      entries.push({
        preloadPath: m[1],
        topLevelKey: m[2],
        method: m[1].slice(m[1].indexOf('.') + 1),
        channels,
        transport: m[4],
        domain: m[5],
        risk: m[6],
      });
    });
  }
  return entries;
}

function indexCorpus(apiFiles, uiFiles) {
  const ui = { idents: new Set(), members: new Set(), props: new Set(), pairs: new Set() };
  for (const { text } of uiFiles) {
    scan(IDENT_RE, text, (m) => ui.idents.add(m[0]));
    scan(MEMBER_RE, text, (m) => (ui.members.add(`${m[1]}.${m[2]}`), ui.props.add(m[2])));
    for (const re of [BRIDGE_PAIR_RE, BRIDGE_CHECK_RE, GET_NS_RE, DIRECT_RE]) {
      scan(re, text, (m) => ui.pairs.add(`${m[1]}.${m[2]}`));
    }
  }
  const api = { proxies: new Map(), nsIds: new Map(), aliases: new Map(), propAliases: new Map() };
  for (const { text } of apiFiles) {
    scan(PROXY_RE, text, (m) => push(api.proxies, m[2], m[1]));
    const nsInFile = new Set();
    scan(NS_CALL_RE, text, (m) => nsInFile.add(m[1]));
    scan(DIRECT_NS_RE, text, (m) => nsInFile.add(m[1]));
    const fileIds = new Set();
    scan(IDENT_RE, text, (m) => fileIds.add(m[0]));
    for (const ns of nsInFile) {
      let set = api.nsIds.get(ns);
      if (!set) api.nsIds.set(ns, (set = new Set()));
      for (const id of fileIds) set.add(id);
    }
    const localBinds = new Map();
    scan(LOCAL_BIND_RE, text, (m) => localBinds.set(m[1], `${m[2]}.${m[3]}`));
    const exports = [];
    scan(EXPORT_RE, text, (m) => exports.push({ name: m[1], idx: m.index }));
    for (let i = 0; i < exports.length; i += 1) {
      const chunk = text.slice(exports[i].idx, exports[i + 1]?.idx ?? text.length);
      for (const re of [BRIDGE_PAIR_RE, GET_NS_RE, DIRECT_RE]) {
        scan(re, chunk, (m) => push(api.aliases, `${m[1]}.${m[2]}`, exports[i].name));
      }
      scan(HELPER_CALL_RE, chunk, (m) => {
        for (const ns of nsInFile) push(api.aliases, `${ns}.${m[1]}`, exports[i].name);
      });
      scan(IDENT_RE, chunk, (m) => {
        const target = localBinds.get(m[0]);
        if (target && m[0] !== exports[i].name) push(api.aliases, target, exports[i].name);
      });
    }
    const localWraps = new Map();
    scan(EXPORT_WRAP_RE, text, (m) => localWraps.set(m[1], m[2]));
    scan(OBJ_CALL_RE, text, (m) => {
      for (const ns of nsInFile) push(api.propAliases, `${ns}.${m[2]}`, m[1]);
    });
    scan(OBJ_ALIAS_RE, text, (m) => {
      const method = localWraps.get(m[2]);
      if (method) for (const ns of nsInFile) push(api.propAliases, `${ns}.${method}`, m[1]);
    });
  }
  return { ui, api };
}

function classify(e, ui, api) {
  if (e.transport === 'local') return 'local';
  const key = `${e.topLevelKey}.${e.method}`;
  const proxies = api.proxies.get(e.topLevelKey) ?? [];
  const used =
    ui.pairs.has(key) ||
    proxies.some((p) => ui.members.has(`${p}.${e.method}`)) ||
    (api.aliases.get(key) ?? []).some((a) => ui.idents.has(a)) ||
    (api.propAliases.get(key) ?? []).some((p) => ui.props.has(p)) ||
    (!GENERIC.has(e.method) && e.method.length >= 6 && ui.idents.has(e.method));
  if (used) return 'consumed';
  return proxies.length > 0 || api.nsIds.get(e.topLevelKey)?.has(e.method) ? 'api-only' : 'zero-ui';
}

function main() {
  const startedAt = Date.now();
  const entries = loadEntries();
  const [apiFiles, uiFiles] = [[], []];
  for (const f of collectFiles(UI_SRC_DIR)) {
    const text = fs
      .readFileSync(f.full, 'utf8')
      .replace(COMMENT_OR_STR_RE, (m, s) => (s ? m : ' '));
    (f.rel.startsWith('shared/api/') ? apiFiles : uiFiles).push({ rel: f.rel, text });
  }
  const { ui, api } = indexCorpus(apiFiles, uiFiles);
  const byCh = new Map();
  let localEntries = 0;
  for (const e of entries) {
    const status = classify(e, ui, api);
    if (status === 'local') {
      localEntries += 1;
      continue;
    }
    for (const ch of e.channels) {
      const prev = byCh.get(ch);
      if (!prev)
        byCh.set(ch, {
          channel: ch,
          domain: e.domain,
          risk: e.risk,
          status,
          preloadPaths: [e.preloadPath],
        });
      else {
        prev.preloadPaths.push(e.preloadPath);
        if (status === 'consumed' || (status === 'api-only' && prev.status === 'zero-ui'))
          prev.status = status;
      }
    }
  }
  const all = [...byCh.values()].sort((a, b) => a.channel.localeCompare(b.channel));
  const zeroUi = all.filter((c) => c.status === 'zero-ui');
  const apiOnly = all.filter((c) => c.status === 'api-only');
  const report = {
    elapsedMs: Date.now() - startedAt,
    manifestEntries: entries.length,
    localEntries,
    totalChannels: all.length,
    consumedCount: all.length - zeroUi.length - apiOnly.length,
    apiOnlyCount: apiOnly.length,
    zeroUiCount: zeroUi.length,
    zeroUi,
    apiOnly,
  };
  if (process.argv.includes('--json')) return void console.log(JSON.stringify(report, null, 2));
  console.log(
    `[ui-capability-gaps] ${report.totalChannels} unique IPC channels (${report.manifestEntries} entries, ${report.localEntries} local) in ${report.elapsedMs}ms: ${report.consumedCount} consumed, ${report.apiOnlyCount} api-only, ${report.zeroUiCount} zero-ui.`,
  );
  for (const [title, list] of [
    ['Zero-UI channels', zeroUi],
    ['API-only (wrapped in shared/api/, 0 direct UI calls)', apiOnly],
  ]) {
    if (!list.length) continue;
    console.log(`${title} (${list.length}):`);
    for (const c of list)
      console.log(`  - ${c.channel} (${c.preloadPaths.join(', ')}) [${c.domain}/${c.risk}]`);
  }
}

main();

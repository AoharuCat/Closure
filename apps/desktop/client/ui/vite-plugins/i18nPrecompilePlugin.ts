import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';
import type { Plugin } from 'vite';

export const VIRTUAL_I18N_MANIFEST_ID = 'virtual:closure-i18n/manifest';
export const VIRTUAL_I18N_LOCALE_PREFIX = 'virtual:closure-i18n/locale/';

const RESOLVED_MANIFEST_ID = `\0${VIRTUAL_I18N_MANIFEST_ID}`;
const RESOLVED_LOCALE_PREFIX = `\0${VIRTUAL_I18N_LOCALE_PREFIX}`;
const SAFE_LOCALE_RE = /^[a-zA-Z0-9-]+$/;
const LOCALE_SHARD_RE = /^([a-zA-Z0-9-]+)-p([12])$/;
const UTF8_BOM = 0xfeff;

export type I18nMessageTree = Record<string, unknown>;

export interface I18nPrecompilePluginOptions {
  /** Absolute path to the `i18n/` directory containing `<locale>/*.yaml` folders. */
  i18nDir?: string;
}

export class I18nMergeCollisionError extends Error {
  readonly locale: string;
  readonly keyPath: string;
  readonly previousFile: string;
  readonly currentFile: string;

  constructor(params: {
    locale: string;
    keyPath: string;
    previousFile: string;
    currentFile: string;
    reason: string;
  }) {
    super(
      `[closure-i18n] Key collision in locale "${params.locale}" at "${params.keyPath}" ` +
        `(${params.reason}): already defined in "${params.previousFile}", redefined in "${params.currentFile}"`,
    );
    this.name = 'I18nMergeCollisionError';
    this.locale = params.locale;
    this.keyPath = params.keyPath;
    this.previousFile = params.previousFile;
    this.currentFile = params.currentFile;
  }
}

function isPlainObject(value: unknown): value is I18nMessageTree {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyOrCommentOnlyYaml(source: string): boolean {
  return source.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
}

function parseSingleYamlDocument(source: string, fileLabel: string): I18nMessageTree {
  const clean = source.charCodeAt(0) === UTF8_BOM ? source.slice(1) : source;
  if (isEmptyOrCommentOnlyYaml(clean)) return {};
  const documents = parseAllDocuments(clean);
  if (documents.length > 1) {
    throw new Error(`expected a single YAML document in ${fileLabel}`);
  }
  const first = documents[0];
  if (!first) {
    // Directive-only or malformed header streams (e.g. `%INVALID foo\n` or duplicate `%TAG`
    // without `---`) yield 0 documents in `parseAllDocuments`; delegate to strict `parse()`
    // so syntax errors are never silently treated as empty objects.
    parse(clean);
    throw new Error(`[closure-i18n] Invalid or directive-only YAML stream in "${fileLabel}"`);
  }
  if (first.errors.length > 0) throw first.errors[0];
  if (first.contents === null) return {};
  const doc = first.toJS();
  if (doc === undefined || doc === null) return {};
  if (!isPlainObject(doc)) {
    throw new Error(`[closure-i18n] Expected top-level mapping object in "${fileLabel}"`);
  }
  return doc;
}

/**
 * Recursively deep-merge `source` into `target` while tracking key provenance.
 * Throws `I18nMergeCollisionError` on any leaf key override or object/scalar
 * structural conflict across files in the same locale (M-P3-09).
 */
export function deepMergeI18nMessages(
  target: I18nMessageTree,
  source: I18nMessageTree,
  context: {
    locale: string;
    currentFile: string;
    keyOrigin: Map<string, string>;
    prefix?: string;
  },
): I18nMessageTree {
  const { locale, currentFile, keyOrigin, prefix = '' } = context;

  for (const [key, incoming] of Object.entries(source)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (Object.prototype.hasOwnProperty.call(target, key)) {
      const existing = target[key];
      if (isPlainObject(existing) && isPlainObject(incoming)) {
        deepMergeI18nMessages(existing, incoming, {
          locale,
          currentFile,
          keyOrigin,
          prefix: keyPath,
        });
      } else {
        const previousFile = keyOrigin.get(keyPath) ?? '<unknown>';
        const reason =
          isPlainObject(existing) || isPlainObject(incoming)
            ? 'object vs scalar/array structural conflict'
            : 'duplicate leaf key';
        throw new I18nMergeCollisionError({
          locale,
          keyPath,
          previousFile,
          currentFile,
          reason,
        });
      }
    } else if (isPlainObject(incoming)) {
      const branch: I18nMessageTree = {};
      target[key] = branch;
      keyOrigin.set(keyPath, currentFile);
      deepMergeI18nMessages(branch, incoming, {
        locale,
        currentFile,
        keyOrigin,
        prefix: keyPath,
      });
    } else {
      target[key] = incoming;
      keyOrigin.set(keyPath, currentFile);
    }
  }

  return target;
}

/** Discover all locale directories under `i18nDir` that contain at least one `.yaml` file. */
export function discoverLocaleDirs(i18nDir: string): string[] {
  if (!fs.existsSync(i18nDir)) return [];
  const entries = fs.readdirSync(i18nDir, { withFileTypes: true });
  const locales: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_LOCALE_RE.test(entry.name)) continue;
    const subDir = path.join(i18nDir, entry.name);
    const hasYaml = fs
      .readdirSync(subDir)
      .some((file) => file.endsWith('.yaml') && fs.statSync(path.join(subDir, file)).isFile());
    if (hasYaml) {
      locales.push(entry.name);
    }
  }
  return locales.sort((a, b) => a.localeCompare(b));
}

export interface CompiledLocaleResult {
  readonly locale: string;
  readonly messages: I18nMessageTree;
  readonly sourceFiles: readonly string[];
}

export interface CompiledLocaleShardsResult extends CompiledLocaleResult {
  readonly shards: readonly [I18nMessageTree, I18nMessageTree];
  readonly shardFiles: readonly [readonly string[], readonly string[]];
}

interface ParsedLocaleFile {
  readonly fileName: string;
  readonly absPath: string;
  readonly bytes: number;
  readonly doc: I18nMessageTree;
  readonly topKeys: readonly string[];
}

function readAndValidateLocaleFiles(
  localeDir: string,
  locale: string,
): { merged: I18nMessageTree; files: ParsedLocaleFile[] } {
  if (!fs.existsSync(localeDir)) {
    throw new Error(`[closure-i18n] Locale directory not found: ${localeDir}`);
  }
  const yamlFiles = fs
    .readdirSync(localeDir)
    .filter((f) => f.endsWith('.yaml'))
    .sort((a, b) => a.localeCompare(b));

  const merged: I18nMessageTree = {};
  const keyOrigin = new Map<string, string>();
  const files: ParsedLocaleFile[] = [];

  for (const fileName of yamlFiles) {
    const absPath = path.join(localeDir, fileName);
    if (!fs.statSync(absPath).isFile()) continue;
    const raw = fs.readFileSync(absPath, 'utf8');
    const doc = parseSingleYamlDocument(raw, `${locale}/${fileName}`);
    deepMergeI18nMessages(merged, doc, {
      locale,
      currentFile: `${locale}/${fileName}`,
      keyOrigin,
    });
    files.push({
      fileName,
      absPath,
      bytes: Buffer.byteLength(raw, 'utf8'),
      doc,
      topKeys: Object.keys(doc),
    });
  }

  return { merged, files };
}

/**
 * Compile all `*.yaml` files in `localeDir` into a single deep-merged JSON-ready object.
 * Rejects duplicate/colliding keys across files (`I18nMergeCollisionError`).
 */
export function compileLocaleDirectory(localeDir: string, locale: string): CompiledLocaleResult {
  const { merged, files } = readAndValidateLocaleFiles(localeDir, locale);
  return {
    locale,
    messages: merged,
    sourceFiles: files.map((f) => f.absPath),
  };
}

/**
 * Compile `localeDir` with full cross-file collision checks and partition its YAML files
 * into 2 byte-balanced shards whose top-level keys are strictly disjoint, so shallow merge
 * `{ ...p1, ...p2 }` reproduces `compileLocaleDirectory().messages` identically.
 */
export function compileLocaleDirectorySharded(
  localeDir: string,
  locale: string,
): CompiledLocaleShardsResult {
  const { merged, files } = readAndValidateLocaleFiles(localeDir, locale);

  // Union files that share any top-level key into one atomic group so shallow merge
  // across p1/p2 can never clobber a shared top-level namespace.
  const parent = files.map((_, idx) => idx);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const keyToFileIdx = new Map<string, number>();
  for (let i = 0; i < files.length; i += 1) {
    for (const key of files[i].topKeys) {
      const prev = keyToFileIdx.get(key);
      if (prev === undefined) {
        keyToFileIdx.set(key, i);
      } else {
        const ra = find(prev);
        const rb = find(i);
        if (ra !== rb) parent[rb] = ra;
      }
    }
  }

  const groupMap = new Map<
    number,
    { bytes: number; firstFile: string; items: ParsedLocaleFile[] }
  >();
  for (let i = 0; i < files.length; i += 1) {
    const root = find(i);
    const entry = groupMap.get(root);
    if (entry) {
      entry.bytes += files[i].bytes;
      entry.items.push(files[i]);
    } else {
      groupMap.set(root, {
        bytes: files[i].bytes,
        firstFile: files[i].fileName,
        items: [files[i]],
      });
    }
  }

  const groups = [...groupMap.values()].sort(
    (a, b) => b.bytes - a.bytes || a.firstFile.localeCompare(b.firstFile),
  );

  const shardTrees: [I18nMessageTree, I18nMessageTree] = [{}, {}];
  const shardFiles: [string[], string[]] = [[], []];
  const shardBytes: [number, number] = [0, 0];
  const shardOrigins: [Map<string, string>, Map<string, string>] = [new Map(), new Map()];

  for (const group of groups) {
    const targetIdx: 0 | 1 = shardBytes[0] <= shardBytes[1] ? 0 : 1;
    shardBytes[targetIdx] += group.bytes;
    for (const item of group.items) {
      shardFiles[targetIdx].push(item.fileName);
      deepMergeI18nMessages(shardTrees[targetIdx], item.doc, {
        locale,
        currentFile: `${locale}/${item.fileName}`,
        keyOrigin: shardOrigins[targetIdx],
      });
    }
  }

  shardFiles[0].sort((a, b) => a.localeCompare(b));
  shardFiles[1].sort((a, b) => a.localeCompare(b));

  return {
    locale,
    messages: merged,
    sourceFiles: files.map((f) => f.absPath),
    shards: shardTrees,
    shardFiles,
  };
}

function parseLocaleVirtualSpec(spec: string): { locale: string; shard: 1 | 2 | null } {
  const shardMatch = LOCALE_SHARD_RE.exec(spec);
  if (shardMatch) {
    return { locale: shardMatch[1], shard: Number(shardMatch[2]) as 1 | 2 };
  }
  if (!SAFE_LOCALE_RE.test(spec)) {
    throw new Error(`[closure-i18n] Invalid locale identifier: "${spec}"`);
  }
  return { locale: spec, shard: null };
}

function serializeAsJsonParseModule(data: I18nMessageTree): string {
  // Using JSON.parse("...") is faster for V8 to parse than large object literals
  // and completely avoids runtime js-yaml execution.
  const jsonText = JSON.stringify(data);
  const escapedLiteral = JSON.stringify(jsonText)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `export default JSON.parse(${escapedLiteral});\n`;
}

function resolveDefaultI18nDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, '../src/shared/i18n');
}

/**
 * Vite plugin that precompiles `apps/desktop/client/ui/src/shared/i18n/<locale>/*.yaml`
 * into per-locale lazy JSON modules at build/dev/test time.
 *
 * - Eliminates runtime synchronous `js-yaml` parsing on cold start.
 * - Deep-merges per-locale YAML files and fails fast on cross-file key collisions.
 * - Code-splits every locale into its own async Rollup chunk via `virtual:closure-i18n/manifest`.
 * - Supports dev HMR when any YAML file under `i18n/` is edited, added, or removed.
 */
export function i18nPrecompilePlugin(options?: I18nPrecompilePluginOptions): Plugin {
  const i18nDir = path.resolve(options?.i18nDir ?? resolveDefaultI18nDir());
  const shardedLocaleCache = new Map<string, CompiledLocaleShardsResult>();

  return {
    name: 'closure-i18n-precompile',
    enforce: 'pre',

    buildStart() {
      shardedLocaleCache.clear();
    },

    resolveId(id) {
      if (id === VIRTUAL_I18N_MANIFEST_ID) {
        return RESOLVED_MANIFEST_ID;
      }
      if (id.startsWith(VIRTUAL_I18N_LOCALE_PREFIX)) {
        const spec = id.slice(VIRTUAL_I18N_LOCALE_PREFIX.length);
        parseLocaleVirtualSpec(spec);
        return `${RESOLVED_LOCALE_PREFIX}${spec}`;
      }
      return null;
    },

    load(id) {
      if (id === RESOLVED_MANIFEST_ID) {
        const locales = discoverLocaleDirs(i18nDir);
        const loaderEntries = locales
          .map((locale) => {
            const p1 = JSON.stringify(`${VIRTUAL_I18N_LOCALE_PREFIX}${locale}-p1`);
            const p2 = JSON.stringify(`${VIRTUAL_I18N_LOCALE_PREFIX}${locale}-p2`);
            return (
              `  ${JSON.stringify(locale)}: () => ` +
              `Promise.all([import(${p1}), import(${p2})]).then(([a, b]) => ({ default: { ...a.default, ...b.default } })),`
            );
          })
          .join('\n');
        return [
          `export const availableLocales = Object.freeze(${JSON.stringify(locales)});`,
          `export const localeLoaders = Object.freeze({`,
          loaderEntries,
          `});`,
          '',
        ].join('\n');
      }

      if (id.startsWith(RESOLVED_LOCALE_PREFIX)) {
        const spec = id.slice(RESOLVED_LOCALE_PREFIX.length);
        const { locale, shard } = parseLocaleVirtualSpec(spec);
        const localeDir = path.join(i18nDir, locale);
        if (shard !== null) {
          let compiled = shardedLocaleCache.get(locale);
          if (!compiled) {
            compiled = compileLocaleDirectorySharded(localeDir, locale);
            shardedLocaleCache.set(locale, compiled);
          }
          for (const filePath of compiled.sourceFiles) {
            this.addWatchFile(filePath);
          }
          return serializeAsJsonParseModule(compiled.shards[shard - 1]);
        }
        const compiled = compileLocaleDirectory(localeDir, locale);
        for (const filePath of compiled.sourceFiles) {
          this.addWatchFile(filePath);
        }
        return serializeAsJsonParseModule(compiled.messages);
      }

      return null;
    },

    configureServer(server) {
      server.watcher.add(i18nDir);
      const handleYamlChange = (event: 'change' | 'add' | 'unlink', changedFile: string) => {
        const resolved = path.resolve(changedFile);
        const normalizedRoot = i18nDir + path.sep;
        const matches =
          process.platform === 'win32'
            ? resolved.toLowerCase().startsWith(normalizedRoot.toLowerCase())
            : resolved.startsWith(normalizedRoot);
        if (!matches || !resolved.endsWith('.yaml')) return;

        const rel = path.relative(i18nDir, resolved);
        const locale = rel.split(path.sep)[0];
        if (!locale || !SAFE_LOCALE_RE.test(locale)) return;

        const localeLower = locale.toLowerCase();
        for (const cachedKey of [...shardedLocaleCache.keys()]) {
          if (cachedKey === locale || cachedKey.toLowerCase() === localeLower) {
            shardedLocaleCache.delete(cachedKey);
          }
        }
        for (const suffix of ['', '-p1', '-p2']) {
          const localeMod = server.moduleGraph.getModuleById(
            `${RESOLVED_LOCALE_PREFIX}${locale}${suffix}`,
          );
          if (localeMod) {
            server.moduleGraph.invalidateModule(localeMod);
          }
        }
        if (event !== 'change') {
          const manifestMod = server.moduleGraph.getModuleById(RESOLVED_MANIFEST_ID);
          if (manifestMod) {
            server.moduleGraph.invalidateModule(manifestMod);
          }
        }
        server.ws.send({ type: 'full-reload' });
      };

      server.watcher.on('change', (file) => handleYamlChange('change', file));
      server.watcher.on('add', (file) => handleYamlChange('add', file));
      server.watcher.on('unlink', (file) => handleYamlChange('unlink', file));
    },
  };
}

export default i18nPrecompilePlugin;

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';
import type { Plugin } from 'vite';
import {
  CORE_HOISTED_KEY_PATHS,
  CORE_HOISTED_TOP_KEYS,
  I18N_CORE_DOMAIN_SET,
  I18N_FEATURE_DOMAINS,
  I18N_FEATURE_DOMAIN_SET,
  type I18nFeatureDomain,
} from '../src/shared/i18n/domains';

export const VIRTUAL_I18N_MANIFEST_ID = 'virtual:closure-i18n/manifest';
export const VIRTUAL_I18N_LOCALE_PREFIX = 'virtual:closure-i18n/locale/';

const RESOLVED_MANIFEST_ID = `\0${VIRTUAL_I18N_MANIFEST_ID}`;
const RESOLVED_LOCALE_PREFIX = `\0${VIRTUAL_I18N_LOCALE_PREFIX}`;
const SAFE_LOCALE_RE = /^[a-zA-Z0-9-]+$/;
const FEATURE_DOMAIN_ALTERNATION = I18N_FEATURE_DOMAINS.join('|');
const LOCALE_TARGET_RE = new RegExp(`^([a-zA-Z0-9-]+)-(core|${FEATURE_DOMAIN_ALTERNATION})$`);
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

function getAtPath(root: I18nMessageTree, keyPath: string): unknown {
  let cursor: unknown = root;
  for (const seg of keyPath.split('.')) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
      return undefined;
    }
    cursor = cursor[seg];
  }
  return cursor;
}

function setAtPath(root: I18nMessageTree, keyPath: string, value: unknown): void {
  const segments = keyPath.split('.');
  let cursor: I18nMessageTree = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const existing = cursor[seg];
    if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      const next: I18nMessageTree = {};
      cursor[seg] = next;
      cursor = next;
    }
  }
  const leaf = segments[segments.length - 1];
  cursor[leaf] = structuredClone(value);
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

export interface CompiledLocaleSplitResult extends CompiledLocaleResult {
  readonly core: I18nMessageTree;
  readonly domains: Readonly<Record<I18nFeatureDomain, I18nMessageTree>>;
  readonly topKeyToDomain: Readonly<Record<string, I18nFeatureDomain>>;
  readonly coreFiles: readonly string[];
}

interface ParsedLocaleFile {
  readonly fileName: string;
  readonly domainName: string;
  readonly absPath: string;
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
      domainName: fileName.slice(0, -'.yaml'.length),
      absPath,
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
 * Compile `localeDir` with full cross-file collision checks and split into:
 *   - `core`: the 4 eager Core domains + verbatim hoisted shell chrome leaf keys
 *   - `domains`: the 12 lazy Feature domains (keyed by `<domain>.yaml` basename)
 *   - `topKeyToDomain`: reverse map from every Feature top-level namespace key to its domain
 */
export function compileLocaleCoreAndDomains(
  localeDir: string,
  locale: string,
): CompiledLocaleSplitResult {
  const { merged, files } = readAndValidateLocaleFiles(localeDir, locale);

  const core: I18nMessageTree = {};
  const coreOrigins = new Map<string, string>();
  const coreFiles: string[] = [];
  const domains = {} as Record<I18nFeatureDomain, I18nMessageTree>;
  for (const domain of I18N_FEATURE_DOMAINS) {
    domains[domain] = {};
  }
  const topKeyToDomain: Record<string, I18nFeatureDomain> = {};

  for (const file of files) {
    if (I18N_CORE_DOMAIN_SET.has(file.domainName)) {
      coreFiles.push(file.absPath);
      deepMergeI18nMessages(core, file.doc, {
        locale,
        currentFile: `${locale}/${file.fileName}`,
        keyOrigin: coreOrigins,
      });
    } else if (I18N_FEATURE_DOMAIN_SET.has(file.domainName)) {
      const featureDomain = file.domainName as I18nFeatureDomain;
      domains[featureDomain] = file.doc;
      for (const topKey of file.topKeys) {
        topKeyToDomain[topKey] = featureDomain;
      }
    } else {
      // Unknown domain YAML (e.g. ad-hoc file) folds into core so no key is silently dropped.
      coreFiles.push(file.absPath);
      deepMergeI18nMessages(core, file.doc, {
        locale,
        currentFile: `${locale}/${file.fileName}`,
        keyOrigin: coreOrigins,
      });
    }
  }

  for (const keyPath of CORE_HOISTED_KEY_PATHS) {
    const value = getAtPath(merged, keyPath);
    if (value !== undefined && getAtPath(core, keyPath) === undefined) {
      setAtPath(core, keyPath, value);
    }
  }

  return {
    locale,
    messages: merged,
    core,
    domains,
    topKeyToDomain,
    sourceFiles: files.map((f) => f.absPath),
    coreFiles,
  };
}

function buildTopKeyToDomainManifest(
  i18nDir: string,
  locales: readonly string[],
): Record<string, I18nFeatureDomain> {
  const map: Record<string, I18nFeatureDomain> = {};
  const ordered = locales.includes('en-US')
    ? ['en-US', ...locales.filter((l) => l !== 'en-US')]
    : [...locales];

  for (const locale of ordered) {
    const localeDir = path.join(i18nDir, locale);
    for (const domain of I18N_FEATURE_DOMAINS) {
      const filePath = path.join(localeDir, `${domain}.yaml`);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const doc = parseSingleYamlDocument(raw, `${locale}/${domain}.yaml`);
      for (const topKey of Object.keys(doc)) {
        const existing = map[topKey];
        if (existing && existing !== domain) {
          throw new Error(
            `[closure-i18n] Top-level key "${topKey}" overlaps between feature domains "${existing}" and "${domain}" in "${locale}"`,
          );
        }
        map[topKey] = domain;
      }
    }
  }

  const sorted: Record<string, I18nFeatureDomain> = {};
  for (const key of Object.keys(map).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = map[key];
  }
  return sorted;
}

type LocaleVirtualTarget = 'core' | I18nFeatureDomain | null;

function parseLocaleVirtualSpec(spec: string): { locale: string; target: LocaleVirtualTarget } {
  const targetMatch = LOCALE_TARGET_RE.exec(spec);
  if (targetMatch) {
    return {
      locale: targetMatch[1],
      target: targetMatch[2] as 'core' | I18nFeatureDomain,
    };
  }
  if (!SAFE_LOCALE_RE.test(spec)) {
    throw new Error(`[closure-i18n] Invalid locale identifier: "${spec}"`);
  }
  return { locale: spec, target: null };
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
 * into 1 eager Core bundle (`<locale>-core-*.js`) + 12 lazy Feature domain bundles
 * (`<locale>-<domain>-*.js`) per locale at build/dev/test time.
 *
 * - Eliminates runtime synchronous `js-yaml` parsing on cold start.
 * - Deep-merges per-locale YAML files and fails fast on cross-file key collisions.
 * - Hoists the exact shell chrome leaf keys into `core` without mutating any YAML file.
 * - Code-splits every locale's core and feature domains into async Rollup chunks.
 * - Supports dev HMR when any YAML file under `i18n/` is edited, added, or removed.
 */
export function i18nPrecompilePlugin(options?: I18nPrecompilePluginOptions): Plugin {
  const i18nDir = path.resolve(options?.i18nDir ?? resolveDefaultI18nDir());
  const splitLocaleCache = new Map<string, CompiledLocaleSplitResult>();

  return {
    name: 'closure-i18n-precompile',
    enforce: 'pre',

    buildStart() {
      splitLocaleCache.clear();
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
        const topKeyToDomain = buildTopKeyToDomainManifest(i18nDir, locales);
        const coreLoaderEntries = locales
          .map((locale) => {
            const coreId = JSON.stringify(`${VIRTUAL_I18N_LOCALE_PREFIX}${locale}-core`);
            return `  ${JSON.stringify(locale)}: () => import(${coreId}),`;
          })
          .join('\n');
        const domainLoaderEntries = locales
          .map((locale) => {
            const inner = I18N_FEATURE_DOMAINS.map((domain) => {
              const modId = JSON.stringify(`${VIRTUAL_I18N_LOCALE_PREFIX}${locale}-${domain}`);
              return `    ${JSON.stringify(domain)}: () => import(${modId}),`;
            }).join('\n');
            return `  ${JSON.stringify(locale)}: Object.freeze({\n${inner}\n  }),`;
          })
          .join('\n');

        return [
          `export const availableLocales = Object.freeze(${JSON.stringify(locales)});`,
          `export const i18nFeatureDomains = Object.freeze(${JSON.stringify(I18N_FEATURE_DOMAINS)});`,
          `export const topKeyToDomain = Object.freeze(${JSON.stringify(topKeyToDomain)});`,
          `export const localeCoreLoaders = Object.freeze({`,
          coreLoaderEntries,
          `});`,
          `export const localeDomainLoaders = Object.freeze({`,
          domainLoaderEntries,
          `});`,
          '',
        ].join('\n');
      }

      if (id.startsWith(RESOLVED_LOCALE_PREFIX)) {
        const spec = id.slice(RESOLVED_LOCALE_PREFIX.length);
        const { locale, target } = parseLocaleVirtualSpec(spec);
        const localeDir = path.join(i18nDir, locale);
        if (target !== null) {
          let compiled = splitLocaleCache.get(locale);
          if (!compiled) {
            compiled = compileLocaleCoreAndDomains(localeDir, locale);
            splitLocaleCache.set(locale, compiled);
          }
          for (const filePath of compiled.sourceFiles) {
            this.addWatchFile(filePath);
          }
          if (target === 'core') {
            return serializeAsJsonParseModule(compiled.core);
          }
          return serializeAsJsonParseModule(compiled.domains[target] ?? {});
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
        const parts = rel.split(path.sep);
        const locale = parts[0];
        const fileName = parts[1];
        if (!locale || !SAFE_LOCALE_RE.test(locale)) return;

        const domainName = fileName ? fileName.slice(0, -'.yaml'.length) : '';
        const cachedBefore = splitLocaleCache.get(locale);
        const localeLower = locale.toLowerCase();
        for (const cachedKey of [...splitLocaleCache.keys()]) {
          if (cachedKey === locale || cachedKey.toLowerCase() === localeLower) {
            splitLocaleCache.delete(cachedKey);
          }
        }

        const targetsToInvalidate = new Set<string>(['']);
        if (I18N_FEATURE_DOMAIN_SET.has(domainName)) {
          targetsToInvalidate.add(`-${domainName}`);
          const domainDoc = cachedBefore?.domains[domainName as I18nFeatureDomain];
          const touchesHoisted =
            !domainDoc ||
            Object.keys(domainDoc).some((topKey) => CORE_HOISTED_TOP_KEYS.has(topKey));
          if (touchesHoisted) {
            targetsToInvalidate.add('-core');
          }
        } else {
          targetsToInvalidate.add('-core');
        }

        for (const suffix of targetsToInvalidate) {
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

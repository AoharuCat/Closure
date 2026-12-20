import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  asPlainRecord,
  crc32,
  isPlainRecord,
  normalizeComparePath,
  safeJsonParse,
  stripYamlQuotes,
  toPlainRecord,
  toPosixPath,
} from '../src';
import { normalizeComparePath as normalizeComparePathSubpath } from '../src/utils/pureHelpers';

describe('shared-contracts pureHelpers (M-P1-46)', () => {
  it('guards plain records and rejects null, arrays, and primitives', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('str')).toBe(false);
    expect(isPlainRecord(42)).toBe(false);

    const obj = { k: 'v' };
    expect(asPlainRecord(obj)).toBe(obj);
    expect(asPlainRecord([])).toBeUndefined();
    expect(toPlainRecord(obj)).toBe(obj);
    expect(toPlainRecord(null)).toEqual({});
  });

  it('normalizes POSIX and comparison paths with explicit semantics', () => {
    expect(toPosixPath('C:\\Workspace\\Demo\\books\\ch1.md')).toBe(
      'C:/Workspace/Demo/books/ch1.md',
    );
    expect(normalizeComparePath('  C:\\Workspace\\Demo\\Book\\  ')).toBe('c:/workspace/demo/book');
    expect(normalizeComparePath('C:\\Workspace\\Demo\\Book', { caseInsensitive: false })).toBe(
      'C:/Workspace/Demo/Book',
    );
    expect(normalizeComparePath('C:\\', { posix: true })).toBe('c:/');
    expect(normalizeComparePath('/', { posix: true })).toBe('/');
    expect(normalizeComparePath('\\\\server\\share\\dir\\')).toBe('//server/share/dir');
    expect(normalizeComparePath('C:\\Workspace\\Demo\\', { posix: false })).toBe(
      'c:\\workspace\\demo',
    );
    expect(normalizeComparePath('   ')).toBe('');

    // CR-wave-b-8 edge cases: bare slashes, POSIX triple-slash, UNC vs non-UNC, drive roots with repeated trailing slashes
    expect(normalizeComparePath('//')).toBe('/');
    expect(normalizeComparePath('///')).toBe('/');
    expect(normalizeComparePath('\\\\')).toBe('/');
    expect(normalizeComparePath('///foo')).toBe('/foo');
    expect(normalizeComparePath('///foo/')).toBe('/foo');
    expect(normalizeComparePath('///foo/', { trimTrailingSlash: false })).toBe('/foo/');
    expect(normalizeComparePath('\\\\\\foo')).toBe('/foo');
    expect(normalizeComparePath('//server/share/')).toBe('//server/share');
    expect(normalizeComparePath('//server///share///')).toBe('//server/share');
    expect(normalizeComparePath('\\\\server\\share\\', { posix: false })).toBe('\\\\server\\share');
    expect(normalizeComparePath('C:\\\\', { posix: false })).toBe('c:\\');
    expect(normalizeComparePath('C:\\\\', { posix: false, caseInsensitive: false })).toBe('C:\\');
    expect(normalizeComparePath('C://', { posix: false })).toBe('c:/');
    expect(normalizeComparePath('C:\\\\', { posix: true })).toBe('c:/');
    expect(normalizeComparePath('///', { posix: false })).toBe('/');
    expect(normalizeComparePath('\\\\', { posix: false })).toBe('\\');
    expect(normalizeComparePathSubpath).toBe(normalizeComparePath);
  });

  it('exports ./utils/pureHelpers subpath in package.json with zero node:* dependencies', () => {
    const pkgPath = path.resolve(import.meta.dirname, '../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      exports?: Record<string, { types?: string; import?: string; default?: string }>;
    };
    expect(pkg.exports?.['./utils/pureHelpers']).toEqual({
      types: './src/utils/pureHelpers.ts',
      import: './src/utils/pureHelpers.ts',
      default: './src/utils/pureHelpers.ts',
    });

    const srcPath = path.resolve(import.meta.dirname, '../src/utils/pureHelpers.ts');
    const src = readFileSync(srcPath, 'utf8');
    expect(src).not.toMatch(/\bfrom\s+['"]node:/);
    expect(src).not.toMatch(/\brequire\(\s*['"]node:/);
  });

  it('parses JSON safely with default null or custom fallback', () => {
    expect(safeJsonParse<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(safeJsonParse('')).toBeNull();
    expect(safeJsonParse('{bad')).toBeNull();
    expect(safeJsonParse('{bad', { fallback: true })).toEqual({ fallback: true });
    expect(safeJsonParse('null', { fallback: true })).toBeNull();
  });

  it('computes standard IEEE 802.3 CRC32 (123456789 check value 0xCBF43926)', () => {
    const bytes = new TextEncoder().encode('123456789');
    expect(crc32(bytes)).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
  });

  it('strips matching outer YAML quotes without stripping mismatched quotes', () => {
    expect(stripYamlQuotes('  "Chapter One"  ')).toBe('Chapter One');
    expect(stripYamlQuotes("  'Chapter One'  ")).toBe('Chapter One');
    expect(stripYamlQuotes('  "Mismatch\'  ')).toBe('"Mismatch\'');
    expect(stripYamlQuotes('plain')).toBe('plain');
  });
});

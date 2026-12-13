/** Single-document UI YAML & i18n precompile parser invariants (yaml v2). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { compileLocaleDirectory } from '../vite-plugins/i18nPrecompilePlugin';

describe('single-document UI YAML', () => {
  it.each(['', ' \n\t', '# optional overrides\n# none configured\n'])(
    'allows an empty stream %j',
    (source) => {
      expect(loadYamlDocument(source)).toBeUndefined();
    },
  );

  it('retains a populated document and an explicit null value', () => {
    expect(loadYamlDocument('title: "章节"\ncount: 2\n')).toEqual({ title: '章节', count: 2 });
    expect(loadYamlDocument('null\n')).toBeNull();
  });

  it('rejects multiple documents instead of silently taking the first', () => {
    expect(() => loadYamlDocument('title: first\n---\ntitle: second\n')).toThrow(
      /single YAML document/,
    );
  });

  it('keeps malformed YAML as an error', () => {
    expect(() => loadYamlDocument('title: [unterminated')).toThrow();
  });

  it.each(['%INVALID foo\n', '%TAG !a! tag:a\n%TAG !a! tag:b\n', '%YAML 1.2\n'])(
    'rejects invalid or directive-only YAML stream %j instead of silently returning empty',
    (source) => {
      expect(() => loadYamlDocument(source)).toThrow();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-i18n-bad-directive-'));
      try {
        fs.writeFileSync(path.join(tmpDir, 'bad.yaml'), source, 'utf8');
        expect(() => compileLocaleDirectory(tmpDir, 'en-US')).toThrow();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('allows empty or comment-only YAML files in compileLocaleDirectory', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-i18n-empty-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'empty.yaml'), '# comment only\n\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'ok.yaml'), 'hello: world\n', 'utf8');
      const compiled = compileLocaleDirectory(tmpDir, 'en-US');
      expect(compiled.messages).toEqual({ hello: 'world' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  batchCosineTopK,
  cauchySchwarzDedupIndices,
  chunkChapterNative,
  computeResidualQueryVector,
  fuseRrfRankings,
  normalizeVectorL2,
  scanAndHashDirectoryAsync,
  searchProjectContentAsync,
  sha256BufferNative,
  sha256FilesBatchAsync,
  splitDerivedChunksNative,
} from '../index.js';

function toF32Buffer(arr: number[]): Buffer {
  const f32 = new Float32Array(arr);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

describe('R4 fs_ops and R5 vector_ops (native Rust)', () => {
  it('R4: async content search, directory scan+hash, SHA-256, and semantic chunking', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-native-r4-'));
    try {
      mkdirSync(path.join(dir, 'chapters'), { recursive: true });
      mkdirSync(path.join(dir, '.closure', 'chapter-swipes'), { recursive: true });
      writeFileSync(
        path.join(dir, 'project.yaml'),
        "meta:\n  title: 测试项目\n  project_id: '00042'\n  author: 测试作者\n",
      );
      writeFileSync(
        path.join(dir, 'chapters', 'ch01.md'),
        [
          '第一行：星门开启。',
          '<!-- adult_only_start -->',
          '限制内容里的星门不可泄露',
          '<!-- adult_only_end -->',
          '第五行：星门关闭。',
        ].join('\n'),
      );
      writeFileSync(path.join(dir, 'chapters', 'denied.md'), '这里也有星门');
      writeFileSync(
        path.join(dir, 'chapters', 'binary.md'),
        Buffer.from([0x68, 0x69, 0x00, 0xe6, 0x98, 0x9f]),
      );
      writeFileSync(path.join(dir, '.closure', 'chapter-swipes', 'swipe1.md'), '候选分支');

      const search = await searchProjectContentAsync({
        rootDir: dir,
        query: '星门',
        isRegex: true,
        globPattern: '*.md',
        deniedRelPaths: ['chapters/denied.md'],
        stripAdultOnly: true,
      });
      expect(search.results).toHaveLength(2);
      expect(search.results[0]).toEqual({
        path: 'chapters/ch01.md',
        line: 1,
        text: '第一行：星门开启。',
      });
      expect(search.results[1]).toEqual({
        path: 'chapters/ch01.md',
        line: 5,
        text: '第五行：星门关闭。',
      });

      const scanned = await scanAndHashDirectoryAsync({
        rootDir: dir,
        excludeTopDirs: ['.closure'],
        extraIncludeSubdirs: ['.closure/chapter-swipes'],
        computeSha256: true,
        stripProjectYamlId: true,
      });
      const yamlEntry = scanned.find((e) => e.relPath === 'project.yaml');
      expect(yamlEntry).toBeDefined();
      const expectedYamlHash = createHash('sha256')
        .update('meta:\n  title: 测试项目\n  author: 测试作者\n')
        .digest('hex');
      expect(yamlEntry!.sha256).toBe(expectedYamlHash);
      expect(scanned.some((e) => e.relPath === '.closure/chapter-swipes/swipe1.md')).toBe(true);

      const buf = Buffer.from('closure native sha256 test');
      expect(sha256BufferNative(buf)).toBe(createHash('sha256').update(buf).digest('hex'));

      const batch = await sha256FilesBatchAsync([
        path.join(dir, 'chapters', 'ch01.md'),
        path.join(dir, 'chapters', 'nonexistent.md'),
      ]);
      expect(batch).toHaveLength(2);
      expect(batch[0]!.error).toBeUndefined();
      expect(batch[0]!.sha256).toHaveLength(64);
      expect(batch[1]!.error).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Semantic chapter chunking UTF-16 identity & dialogue non-splitting & degenerate flag
    const text = `🔥第一段：北境寒风呼啸。\n\n---\n\n「快看！」他说道。「别动！」她答道。\n\n${'甲'.repeat(650)}`;
    const chunks = chunkChapterNative(text);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const c of chunks) {
      expect(c.text).toBe(text.slice(c.charStart, c.charEnd));
    }
    expect(chunks.some((c) => c.degenerate === true)).toBe(true);

    const derived = splitDerivedChunksNative('🔥一行\r\n二行\r\n\r\n三段');
    expect(derived).toHaveLength(2);
    expect(derived[0]!.text).toBe('🔥一行\n二行');
    expect(derived[0]!.charStart).toBe(0);
    expect(derived[0]!.charEnd).toBe(7); // 2(🔥)+2+1(\n)+2
  });

  it('R5: SIMD batch cosine Top-K, residual vector, Cauchy-Schwarz dedup, and RRF fusion', () => {
    const norm = normalizeVectorL2(new Float32Array([3, 4]));
    expect(norm).not.toBeNull();
    expect(Math.abs(norm![0]! - 0.6)).toBeLessThan(1e-6);
    expect(Math.abs(norm![1]! - 0.8)).toBeLessThan(1e-6);
    expect(normalizeVectorL2(new Float32Array([0, 0]))).toBeNull();

    const dim = 64;
    const q = new Float32Array(dim);
    q[0] = 1;
    const blobs: Buffer[] = [];
    for (let i = 0; i < 600; i++) {
      const v = new Array<number>(dim).fill(0);
      v[0] = i === 123 ? 1.0 : i === 456 ? 0.9 : 0.1;
      v[1] = i === 123 ? 0.0 : i === 456 ? 0.4358899 : 0.99;
      blobs.push(toF32Buffer(v));
    }
    const top = batchCosineTopK(q, blobs, dim, 2, 0.5, false);
    expect(top).toHaveLength(2);
    expect(top[0]!.index).toBe(123);
    expect(Math.abs(top[0]!.cosine - 1.0)).toBeLessThan(1e-5);
    expect(top[1]!.index).toBe(456);
    expect(Math.abs(top[1]!.cosine - 0.9)).toBeLessThan(1e-4);

    const resVec = computeResidualQueryVector(
      new Float32Array([0.6, 0.8, 0, 0]),
      [toF32Buffer([1, 0, 0, 0])],
      1.0,
      0.1,
    );
    expect(resVec).not.toBeNull();
    expect(Math.abs(resVec![0]!)).toBeLessThan(1e-5);
    expect(Math.abs(resVec![1]! - 1.0)).toBeLessThan(1e-5);

    const vA = new Array<number>(dim).fill(0);
    vA[0] = 1;
    const vDup = new Array<number>(dim).fill(0);
    vDup[0] = 0.99;
    vDup[1] = 0.1;
    const vOrtho = new Array<number>(dim).fill(0);
    vOrtho[dim - 1] = 1;
    const dedup = cauchySchwarzDedupIndices(
      [toF32Buffer(vA), null, toF32Buffer(vDup), toF32Buffer(vOrtho), undefined],
      dim,
      0.92,
      16,
    );
    expect(dedup.keptIndices).toEqual([0, 1, 3, 4]);
    expect(dedup.prunedCount).toBe(1);
    expect(dedup.unvectorizedRetainedCount).toBe(2);
    expect(dedup.earlyExits).toBeGreaterThanOrEqual(1);

    const fused = fuseRrfRankings(
      [
        { weight: 1.0, keys: ['k1', 'k2'] },
        { weight: 0.65, keys: ['k2', 'k3'] },
      ],
      60,
      [{ key: 'k3', multiplier: 2.0 }],
    );
    expect(fused[0]!.key).toBe('k2');
    expect(fused).toHaveLength(3);
  });
});

import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { CliGenerationMessage } from '@closure/shared-contracts';
import { composeClaudeInput } from '../src/claudeCodeCli/transcript';
// fixture 便携化（2026-10-20 依赖现代化）：原实现 readFileSync 研究/验收目录里的历史
// fixture 文件（10-11-cli-bridge-core-agy …/fixture-history-8383999.png 与 10-11-cli-bridge-
// acceptance/evidence/vision-fixture.png），正常 checkout/CI 无这些未跟踪路径 → 导入即
// ENOENT。改为确定性合成：exactPng 按「精确字节长度 + 全法 PNG（CRC/像素/过滤行合法）」
// 构造，large(8383999) 与研究目录历史 receipt pin a2f38970…d80d2e2f 逐位一致（原件即本
// 生成器产物，见 test/fixtures/exactPng.mjs 头注 provenance）；small(4609) 保持同样尺寸
// 语义（large+small 恰为 8MiB 聚合上限），全部原断言不变。
import { exactPng } from './fixtures/exactPng.mjs';

const large = exactPng(8_383_999).toString('base64');
const small = exactPng(4_609).toString('base64');
const sha256 = (b64: string) =>
  createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
const image = (b64Json: string, mimeType = 'image/png') => ({
  type: 'image' as const,
  image: { b64Json, mimeType },
});
const current = (b64Json: string, mimeType = 'image/png'): CliGenerationMessage => ({
  role: 'user',
  content: [image(b64Json, mimeType)],
});

describe('Claude original input image boundary', () => {
  it('synthetic originals match pinned digests (large bit-identical to the historical fixture receipt)', () => {
    // 伪造/漂移负向：生成器或尺寸任何变动都会破坏 pin。large pin 来源：研究目录
    // fixture-history-8383999.json（历史 receipt，2026-10-16）；small pin 锁定本合成输入。
    expect(sha256(large)).toBe('a2f389709257a7e2861207d4e7aca8311d81c494e2c8bb474bd3e458d80d2e2f');
    expect(sha256(small)).toBe('c7216e66bf72fc36adf36b812aaeca3aec9e95a23ff971ae05b41b73516bda8b');
    expect(Buffer.from(large, 'base64').length + Buffer.from(small, 'base64').length).toBe(
      8 * 1024 * 1024,
    );
  });
  it.each(['current', 'historical-user', 'historical-tool'] as const)(
    'preserves original >5MiB bytes in %s at the exact8MiB aggregate',
    (position) => {
      const messages: CliGenerationMessage[] =
        position === 'current'
          ? [current(small), { role: 'assistant', content: 'Committed answer' }, current(large)]
          : position === 'historical-user'
            ? [current(large), { role: 'assistant', content: 'Committed answer' }, current(small)]
            : [
                {
                  role: 'assistant',
                  content: '',
                  toolCalls: [{ id: 'old', name: 'read_fixture', arguments: '{}' }],
                },
                {
                  role: 'tool',
                  toolCallId: 'old',
                  content: 'Committed image',
                  parts: [{ type: 'image', data: large, mimeType: 'image/png' }],
                },
                current(small),
              ];
      const blocks = composeClaudeInput(messages),
        images = blocks.filter((block) => block.type === 'image');
      expect(images.map((block) => block.source.data)).toEqual(
        position === 'current' ? [small, large] : [large, small],
      );
      expect(images.every((block) => block.source.media_type === 'image/png')).toBe(true);
      expect(
        images.reduce((n, block) => n + Buffer.from(block.source.data, 'base64').length, 0),
      ).toBe(8 * 1024 * 1024);
      expect(
        blocks.filter((block) => block.type === 'text').some((block) => block.text.includes(large)),
      ).toBe(false);
    },
  );
  it('retains at most eight original image occurrences', () => {
    expect(() =>
      composeClaudeInput([
        { role: 'user', content: Array.from({ length: 9 }, () => image(small)) },
      ]),
    ).toThrow('image-count-limit');
  });
  it('counts repeated current/history bytes rather than deduplicating the aggregate', () => {
    expect(() =>
      composeClaudeInput([
        current(large),
        { role: 'assistant', content: 'Committed' },
        { role: 'user', content: [image(small), image(small)] },
      ]),
    ).toThrow('image-bytes-limit');
  });
  it.each([
    { name: 'empty', data: '' },
    { name: 'alphabet', data: 'not base64' },
    { name: 'extra-padding', data: small + '=' },
    { name: 'truncated', data: small.slice(0, -1) },
    { name: 'noncanonical-bits', data: 'AB==' },
  ])('refuses $name base64', ({ data }) => {
    expect(() => composeClaudeInput([current(data)])).toThrow(/invalid-image|unsupported-image/);
  });
  it('refuses declared MIME disagreement and unsupported file signatures', () => {
    expect(() => composeClaudeInput([current(small, 'image/jpeg')])).toThrow('image-mime-mismatch');
    expect(() => composeClaudeInput([current(small, 'application/octet-stream')])).toThrow(
      'image-mime-mismatch',
    );
    expect(() =>
      composeClaudeInput([current(Buffer.from('not an image').toString('base64'))]),
    ).toThrow('unsupported-image');
  });
  it('bounds encoded input before decoding even with a valid image prefix', () => {
    const tooLarge = Buffer.alloc(8 * 1024 * 1024 + 1);
    Buffer.from(small, 'base64').copy(tooLarge);
    expect(() => composeClaudeInput([current(tooLarge.toString('base64'))])).toThrow(
      /image-bytes-limit|invalid-image/,
    );
  });
});

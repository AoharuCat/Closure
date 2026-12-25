import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  AGY_BRIDGE_CONSENT_DISCLOSURE,
  AGY_BRIDGE_DENY_CAPABILITY_RULES,
  AGY_GEMINI_COPY_SIZE_HINT_MB,
  agySettingsPath,
  bridgePreauthRule,
  createAgyBridgeConsentStore,
  defaultAgyBridgeConsentFilePath,
  detectPreauthConflicts,
  isCleanOwnedAgyConfig,
  isEquivalentOwnedAgySettings,
  mergeAgySettingsWithPreauth,
  parseAgySettings,
  readAgySettingsFromDisk,
  readAgyBridgeStatusView,
  resolveAgyBridgeConsentState,
  revokeAgyBridgeConsent,
} from '@closure/shell-core/ipc/agyBridgeConsent';

// ── 子4 W3：预授权逻辑面（副本合并写 / 三表冲突 / 状态机 / 同意存储 / 回收）──

const SERVER = 'novel-writing';
const RULE = 'mcp(novel-writing/*)';

const TMP_ROOTS: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TMP_ROOTS.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

describe('agyBridgeConsent：settings 解析（容错读）', () => {
  it('缺失/空白 → empty（副本基 {}）；坏 JSON / 顶层非对象 → corrupt（阻断不覆写）', () => {
    expect(parseAgySettings(undefined)).toEqual({ ok: false, kind: 'empty' });
    expect(parseAgySettings('')).toEqual({ ok: false, kind: 'empty' });
    expect(parseAgySettings('   \n ')).toEqual({ ok: false, kind: 'empty' });
    const corrupt = parseAgySettings('{ not json');
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) expect(corrupt.kind).toBe('corrupt');
    expect(parseAgySettings('[1,2]').ok).toBe(false);
    expect(parseAgySettings('null').ok).toBe(false);
    expect(parseAgySettings('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('readAgySettingsFromDisk：缺席 → empty；在盘 → 解析值；路径 = antigravity-cli 子树（研究定谳）', () => {
    const home = tempDir('agy-consent-home-');
    expect(readAgySettingsFromDisk(home)).toEqual({ ok: false, kind: 'empty' });
    expect(agySettingsPath(home)).toBe(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    );
    mkdirSync(path.dirname(agySettingsPath(home)), { recursive: true });
    writeFileSync(
      agySettingsPath(home),
      JSON.stringify({ permissions: { allow: ['read_file(*)'] } }),
      'utf8',
    );
    const read = readAgySettingsFromDisk(home);
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value.permissions).toEqual({ allow: ['read_file(*)'] });
  });
});

describe('agyBridgeConsent：副本合并写（保序 + 幂等；allow 预授权 + deny 能力表）', () => {
  it('permissions 既有（deny/allow 各缺条目）→ 缺条追加尾部重建；无关键序原样（theme 仍在 permissions 前）', () => {
    const merged = mergeAgySettingsWithPreauth(
      { theme: 'dark', permissions: { deny: ['run_command(*)'], allow: ['read_file(*)'] } },
      SERVER,
    );
    expect(merged).toEqual({
      theme: 'dark',
      permissions: {
        deny: ['run_command(*)', 'read_file(*)', 'command(*)'],
        allow: ['read_file(*)', RULE],
      },
    });
    // 键序保持：theme 仍在 permissions 前（JS 插入序——展开原对象）。
    expect(Object.keys(merged)).toEqual(['theme', 'permissions']);
    expect((merged.permissions as { allow: string[] }).allow.at(-1)).toBe(RULE);
  });

  it('幂等：allow 已含精确条目且 deny 已含全部能力条目 → 原对象 verbatim（引用相等，不重写）', () => {
    const settings = { permissions: { allow: [RULE], deny: ['read_file(*)', 'command(*)'] } };
    expect(mergeAgySettingsWithPreauth(settings, SERVER)).toBe(settings);
    expect(bridgePreauthRule(SERVER)).toBe(RULE);
  });

  it('部分幂等面：allow 已在场而 deny 缺条目 → 重建（非 verbatim），allow 内容不变', () => {
    const settings = { permissions: { allow: [RULE], deny: ['command(*)'] } };
    const merged = mergeAgySettingsWithPreauth(settings, SERVER);
    expect(merged).not.toBe(settings);
    expect(merged.permissions).toEqual({ allow: [RULE], deny: ['command(*)', 'read_file(*)'] });
  });

  it('garbage allow/deny（非数组/非字符串项）在副本内归一，不抛', () => {
    const merged = mergeAgySettingsWithPreauth(
      { permissions: { allow: ['ok', 42, null], deny: [7, 'read_file(*)'] } },
      SERVER,
    );
    expect(merged.permissions).toEqual({
      deny: ['read_file(*)', 'command(*)'],
      allow: ['ok', RULE],
    });
    const noPerms = mergeAgySettingsWithPreauth({}, SERVER);
    expect(noPerms.permissions).toEqual({ deny: ['read_file(*)', 'command(*)'], allow: [RULE] });
    const badPerms = mergeAgySettingsWithPreauth({ permissions: 'x' }, SERVER);
    expect(badPerms.permissions).toEqual({ deny: ['read_file(*)', 'command(*)'], allow: [RULE] });
  });
});

describe('agyBridgeConsent：Gate B deny 能力表（W2——确定性拒绝内置件、MCP 零沾染）', () => {
  it('红线防线：能力表条目恒不含 mcp 字样 / server 名（deny 压杀 MCP 派发 = 桥命脉死亡）', () => {
    expect([...AGY_BRIDGE_DENY_CAPABILITY_RULES]).toEqual(['read_file(*)', 'command(*)']);
    for (const rule of AGY_BRIDGE_DENY_CAPABILITY_RULES) {
      expect(rule).not.toMatch(/mcp/i);
      expect(rule).not.toContain(SERVER);
    }
    // 合并产物 deny 表 = 用户条目 ∪ 能力表条目，绝不注入任何 mcp 类条目。
    const merged = mergeAgySettingsWithPreauth(
      { permissions: { allow: [], deny: ['run_command(*)'] } },
      SERVER,
    );
    const deny = (merged.permissions as { deny: string[] }).deny;
    expect(deny.every((entry) => !entry.includes('mcp'))).toBe(true);
  });

  it('用户已有部分 deny 条目 → 去重合并 + 保序（用户条目在前，缺的追加尾部，无重复）', () => {
    const merged = mergeAgySettingsWithPreauth(
      { permissions: { allow: [], deny: ['run_command(*)', 'read_file(*)'] } },
      SERVER,
    );
    expect((merged.permissions as { deny: string[] }).deny).toEqual([
      'run_command(*)',
      'read_file(*)',
      'command(*)',
    ]);
    const deny = (merged.permissions as { deny: string[] }).deny;
    expect(deny.filter((entry) => entry === 'read_file(*)')).toHaveLength(1); // 与用户真实 deny 去重
  });

  it('能力级条目对 detectPreauthConflicts 零误报（不含 serverName / 非 mcp(*)——consent 状态机不受染）', () => {
    const merged = mergeAgySettingsWithPreauth({ permissions: { allow: [RULE] } }, SERVER);
    expect(detectPreauthConflicts(merged as Record<string, unknown>, SERVER)).toEqual([]);
  });
});

describe('agyBridgeConsent：三表冲突检测（宁误报不漏报）', () => {
  it('deny/ask 含 serverName 规则或 mcp(*) → 冲突；allow 表不参与', () => {
    const settings = {
      permissions: {
        allow: [RULE, 'read_file(*)'],
        deny: ['run_command(rm *)', 'mcp(*)'],
        ask: [`mcp(${SERVER}/*)`, `mcp(${SERVER}/write_chapter)`, `mcp(${SERVER}-backup/*)`],
      },
    };
    const conflicts = detectPreauthConflicts(settings, SERVER);
    expect(conflicts).toContain('mcp(*)');
    expect(conflicts).toContain(`mcp(${SERVER}/*)`);
    expect(conflicts).toContain(`mcp(${SERVER}/write_chapter)`);
    expect(conflicts).toContain(`mcp(${SERVER}-backup/*)`); // 前缀近似也列（宁误报）
    expect(conflicts).not.toContain('run_command(rm *)');
    // allow 表自身不参与：RULE 只在 allow 的 fixture → 零冲突。
    expect(detectPreauthConflicts({ permissions: { allow: [RULE] } }, SERVER)).toEqual([]);
    // 无冲突形态。
    expect(
      detectPreauthConflicts({ permissions: { deny: ['run_command(*)'], allow: [RULE] } }, SERVER),
    ).toEqual([]);
    expect(detectPreauthConflicts({}, SERVER)).toEqual([]);
  });
});

describe('agyBridgeConsent：运行前状态机（declined > conflict > ok 默认开启）', () => {
  it('状态机优先序：未手动拒绝且无冲突时默认解析为 ok', () => {
    const conflictSettings = { permissions: { deny: [`mcp(${SERVER}/*)`] } };
    expect(
      resolveAgyBridgeConsentState({
        consent: 'declined',
        settings: conflictSettings,
        serverName: SERVER,
      }),
    ).toBe('declined');
    expect(
      resolveAgyBridgeConsentState({
        consent: 'allowed',
        settings: conflictSettings,
        serverName: SERVER,
      }),
    ).toBe('conflict');
    expect(
      resolveAgyBridgeConsentState({
        consent: undefined,
        settings: conflictSettings,
        serverName: SERVER,
      }),
    ).toBe('conflict');
    expect(
      resolveAgyBridgeConsentState({ consent: undefined, settings: {}, serverName: SERVER }),
    ).toBe('ok');
    expect(
      resolveAgyBridgeConsentState({ consent: undefined, settings: undefined, serverName: SERVER }),
    ).toBe('ok');
    expect(
      resolveAgyBridgeConsentState({ consent: 'allowed', settings: undefined, serverName: SERVER }),
    ).toBe('ok');
  });
});

describe('agyBridgeConsent：同意存储（自包含状态文件）', () => {
  it('read/set/clear 落盘往返；坏文件容错读（视同未配置）；默认路径在 agy-bridge 树', () => {
    const dir = tempDir('agy-consent-store-');
    const file = path.join(dir, 'consent.json');
    const store = createAgyBridgeConsentStore({
      filePath: file,
      now: () => new Date('2026-09-12T00:00:00Z'),
    });
    expect(store.read()).toBeUndefined();
    store.set('allowed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      version: 1,
      consent: 'allowed',
      updatedAt: '2026-09-12T00:00:00.000Z',
    });
    expect(store.read()).toBe('allowed');
    store.clear();
    expect(store.read()).toBeUndefined(); // 翻转回未配置
    store.set('declined');
    expect(store.read()).toBe('declined');
    // 坏文件容错。
    writeFileSync(file, '{broken', 'utf8');
    expect(store.read()).toBeUndefined();
    expect(defaultAgyBridgeConsentFilePath('/home/u')).toBe(
      path.join(resolveClosureConfigDir({ homedir: '/home/u' }), 'agy-bridge', 'consent.json'),
    );
  });
});

describe('agyBridgeConsent：关闭回收（状态翻转 + 活动会话提示；无条目移除面）', () => {
  it('活动桥会话 → 阻断 active-sessions；无活动 → 持久化显式 declined 关闭态', () => {
    const dir = tempDir('agy-consent-revoke-');
    const store = createAgyBridgeConsentStore({ filePath: path.join(dir, 'consent.json') });
    store.set('allowed');
    const blocked = revokeAgyBridgeConsent({ store, activeSessionIds: () => ['session-a'] });
    expect(blocked).toEqual({ ok: false, error: 'active-sessions', activeSessions: ['session-a'] });
    expect(store.read()).toBe('allowed'); // 未翻转
    const okResult = revokeAgyBridgeConsent({ store, activeSessionIds: () => [] });
    expect(okResult).toEqual({ ok: true });
    expect(store.read()).toBe('declined');
  });
});

describe('agyBridgeConsent：状态面 + 披露文案', () => {
  it('readAgyBridgeStatusView 聚合（W6 UI 消费形状）', () => {
    const view = readAgyBridgeStatusView({
      consent: undefined,
      settings: { permissions: { ask: [`mcp(${SERVER}/*)`] } },
      serverName: SERVER,
      homeRoot: '/home/u/.orison/agy-bridge/home',
      consentFilePath: '/home/u/.orison/agy-bridge/consent.json',
    });
    expect(view.state).toBe('conflict');
    expect(view.conflicts).toEqual([`mcp(${SERVER}/*)`]);
    expect(view.homeRoot).toBe('/home/u/.orison/agy-bridge/home');
  });

  it('披露文案四件 + ToS 占位在位（终案归子5——占位不得静默丢失）', () => {
    // CR-18：MB 数走探测常量插值（不手抄字面量——常量单源注明来源）。
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.copies).toContain(`${AGY_GEMINI_COPY_SIZE_HINT_MB}MB`);
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.copies).toContain('登录凭据');
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.where.length).toBeGreaterThan(0);
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.lifecycle).toContain('清扫');
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.noGlobalWrite).toContain('零写入');
    expect(AGY_BRIDGE_CONSENT_DISCLOSURE.tosNote).toContain('占位');
  });
});

describe('isEquivalentOwnedAgySettings：Go omitempty 归一化等价与防篡改红线', () => {
  it('accepts Go omitempty re-serialization of useG1Credits:false / agentMode:"" / modelProvider:"" and whitespace normalization', () => {
    expect(
      isEquivalentOwnedAgySettings(Buffer.from('{"useG1Credits":false}'), Buffer.from('{}\n')),
    ).toBe(true);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"modelProvider":"","useG1Credits":false}'),
        Buffer.from('{}\n'),
      ),
    ).toBe(true);
    expect(
      isEquivalentOwnedAgySettings(Buffer.from('{"modelProvider":""}'), Buffer.from('{}\n')),
    ).toBe(true);
    expect(isEquivalentOwnedAgySettings(Buffer.from('{}'), Buffer.from('{}\n'))).toBe(true);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"modelProvider":"gemini","useG1Credits":false}'),
        Buffer.from('{\n  "modelProvider": "gemini"\n}\n'),
      ),
    ).toBe(true);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from(
          JSON.stringify(
            {
              modelProvider: '',
              useG1Credits: false,
              agentMode: '',
              permissions: { deny: ['read_file(*)', 'command(*)'], allow: [] },
            },
            null,
            2,
          ),
        ),
        Buffer.from('{"permissions":{"allow":[],"deny":["read_file(*)","command(*)"]}}\n'),
      ),
    ).toBe(true);
    expect(isEquivalentOwnedAgySettings(undefined, undefined)).toBe(true);
  });

  it('fails closed on non-default values, gateway.enabled:true, permission drift, extra keys, missing/corrupt JSON', () => {
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"useG1Credits":false}'),
        Buffer.from('{"useG1Credits":true}\n'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"agentMode":""}'),
        Buffer.from('{"agentMode":"auto"}\n'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(Buffer.from('{}'), Buffer.from('{"modelProvider":"gemini"}\n')),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"modelProvider":""}'),
        Buffer.from('{"modelProvider":"gemini"}\n'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"modelProvider":""}'),
        Buffer.from('{"gateway":{"enabled":true}}\n'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"gateway":{"enabled":true}}'),
        Buffer.from('{"gateway":{"enabled":true}}'),
      ),
    ).toBe(false);
    // Case-insensitive and Unicode-escaped gateway keys must also fail closed even on byte-equal inputs
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"Gateway":{"enabled":true}}'),
        Buffer.from('{"Gateway":{"enabled":true}}'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"GATEWAY":{"ENABLED":true}}'),
        Buffer.from('{"GATEWAY":{"ENABLED":true}}'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"\\u0067ateway":{"enabled":true}}'),
        Buffer.from('{"\\u0067ateway":{"enabled":true}}'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"useG1Credits":false}'),
        Buffer.from('{"hooks":["x"]}\n'),
      ),
    ).toBe(false);
    expect(
      isEquivalentOwnedAgySettings(
        Buffer.from('{"permissions":{"deny":["read_file(*)"],"allow":[]}}'),
        Buffer.from('{"permissions":{"deny":[],"allow":[]}}'),
      ),
    ).toBe(false);
    expect(isEquivalentOwnedAgySettings(Buffer.from('{}'), Buffer.from('{broken'))).toBe(false);
    expect(isEquivalentOwnedAgySettings(Buffer.from('{}'), undefined)).toBe(false);
    expect(isEquivalentOwnedAgySettings(undefined, Buffer.from('{}'))).toBe(false);
  });

  it('validates clean owned config/config.json and rejects gateway, models, or modelProvider overrides case-insensitively', () => {
    expect(isCleanOwnedAgyConfig(undefined)).toBe(true);
    expect(isCleanOwnedAgyConfig(Buffer.from('{}\n'))).toBe(true);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"gateway":{"enabled":true}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"gateway":{"enabled":false}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"Gateway":{"enabled":true}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"\\u0067ateway":{"enabled":true}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"models":{"default":"custom"}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"MODELS":{}}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"modelProvider":"gemini"}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"ModelProvider":"gemini"}'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{broken'))).toBe(false);
    expect(isCleanOwnedAgyConfig(Buffer.from('{"a":1,"a":2}'))).toBe(false);
  });

  it('rejects duplicate JSON object keys at top level and nested levels to block JS vs Go json.Unmarshal drift', () => {
    const cleanPermissions = Buffer.from(
      '{"permissions":{"allow":[],"deny":["read_file(*)","command(*)"]}}',
    );
    // Top-level duplicate `permissions` key (JS JSON.parse drops the first; Go json.Unmarshal merges both)
    const dupTopLevel = Buffer.from(
      '{"permissions":{"defaultMode":"bypassPermissions"},"permissions":{"allow":[],"deny":["read_file(*)","command(*)"]}}',
    );
    expect(isEquivalentOwnedAgySettings(cleanPermissions, dupTopLevel)).toBe(false);
    expect(isEquivalentOwnedAgySettings(dupTopLevel, cleanPermissions)).toBe(false);

    // Unicode-escaped duplicate key (`per\u006dissions` === `permissions`)
    const dupUnicodeEscaped = Buffer.from(
      '{"permissions":{"defaultMode":"bypassPermissions"},"per\\u006dissions":{"allow":[],"deny":["read_file(*)","command(*)"]}}',
    );
    expect(isEquivalentOwnedAgySettings(cleanPermissions, dupUnicodeEscaped)).toBe(false);

    // Nested object duplicate key inside `permissions`
    const dupNested = Buffer.from(
      '{"permissions":{"allow":["mcp(*)"],"allow":[],"deny":["read_file(*)","command(*)"]}}',
    );
    expect(isEquivalentOwnedAgySettings(cleanPermissions, dupNested)).toBe(false);

    // Nested duplicate key inside an object inside an array
    const cleanArrayObj = Buffer.from('{"hooks":[{"a":1,"b":"x\\"y\\\\z:{},"}]}');
    const dupArrayObj = Buffer.from('{"hooks":[{"a":999,"a":1,"b":"x\\"y\\\\z:{},"}]}');
    expect(isEquivalentOwnedAgySettings(cleanArrayObj, dupArrayObj)).toBe(false);

    // Valid separate objects in an array sharing the same key names + escaped strings still match
    const validReformatted = Buffer.from(
      '{\n  "useG1Credits": false,\n  "hooks": [\n    { "a": 1, "b": "x\\"y\\\\z:{}," },\n    { "a": 2 }\n  ]\n}\n',
    );
    const validExpected = Buffer.from('{"hooks":[{"a":1,"b":"x\\"y\\\\z:{},"},{"a":2}]}');
    expect(isEquivalentOwnedAgySettings(validExpected, validReformatted)).toBe(true);
  });
});

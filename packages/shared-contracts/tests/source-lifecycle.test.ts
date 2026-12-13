import { describe, expect, it } from 'vitest';
import type { SourceRef, SourceWorkIdentity } from '../src/contracts/source-lifecycle';
import {
  GLOBAL_SOURCE_DOMAINS,
  PRESERVED_NON_SOURCE_CLOCKS,
  RECOVERY_ASSET_CLASSES,
  RECOVERY_ASSET_COUNT_KEYS,
  RECOVERY_REBUILD_PATHWAYS,
  SOURCE_CLOCK_FAMILIES,
  SOURCE_CLOCK_FAMILY_MEANINGS,
  SOURCE_DOMAINS,
  SOURCE_DOMAIN_CLOCK_FAMILIES,
  SOURCE_DOMAIN_KINDS,
  SOURCE_DOMAIN_SOURCE_ID_MEANINGS,
  SOURCE_EVIDENCE_KINDS,
  SOURCE_EVIDENCE_KIND_KEYS,
  SOURCE_NAMESPACES,
  SOURCE_OBSERVATION_CHANNELS,
  SOURCE_OBSERVE_ERROR_KINDS,
  SOURCE_QUALIFICATION_REASONS,
  SOURCE_QUALIFICATION_REVISION_DIVERGENCE_REASONS,
  SOURCE_QUALIFICATION_STATUSES,
  SOURCE_VALIDATION_DRIFTS,
  canonicalSourceRefJson,
  derivedQualificationSchema,
  globalLaneSourceManifestSchema,
  sameSourceIdentity,
  sameSourceRevision,
  sameWorkIdentity,
  sourceEvidenceLocatorSchema,
  sourceObservationResultSchema,
  sourceObservationSchema,
  sourceProjectIdentitySchema,
  sourceQualificationSchema,
  sourceRecoveryInventorySchema,
  sourceRefSchema,
  sourceValidationResultSchema,
  workSourceManifestSchema,
} from '../src/contracts/source-lifecycle';

// 构造器带 overrides 展开（repo 测试惯例）：TS 类型断言只给正向用例收窄字面量；
// 负向用例的坏值由 zod parse 在运行时拒绝——那正是被断言的行为。
function sampleWork(overrides: Record<string, unknown> = {}): SourceWorkIdentity {
  return {
    namespace: 'project',
    workId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
    registryId: '00042',
    ...overrides,
  } as SourceWorkIdentity;
}

function sampleRef(overrides: Record<string, unknown> = {}): SourceRef {
  return {
    work: sampleWork(),
    domain: 'chapter-file',
    sourceId: 'ep-00012',
    clock: 'chapter-file-sha',
    revision: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    ...overrides,
  } as SourceRef;
}

function sampleQualification(overrides: Record<string, unknown> = {}) {
  return {
    status: 'current',
    expected: sampleRef(),
    observed: sampleRef(),
    checkedAtMs: 1,
    ...overrides,
  };
}

describe('source-lifecycle 命名空间与作品身份', () => {
  it('项目身份要求 workId + registryId 配对', () => {
    expect(sourceProjectIdentitySchema.parse(sampleWork())).toEqual(sampleWork());
    expect(() => sourceProjectIdentitySchema.parse(sampleWork({ workId: '' }))).toThrow();
    expect(() =>
      sourceProjectIdentitySchema.parse({ namespace: 'project', workId: 'w' }),
    ).toThrow();
    expect(() =>
      sourceProjectIdentitySchema.parse({ namespace: 'project', registryId: '00042' }),
    ).toThrow();
  });

  it('registryId 只收 5 位起纯数字——UUID/注册号互换直接 parse 失败', () => {
    expect(() => sourceProjectIdentitySchema.parse(sampleWork({ registryId: '42' }))).toThrow();
    expect(() =>
      sourceProjectIdentitySchema.parse(
        sampleWork({ registryId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' }),
      ),
    ).toThrow();
    expect(() => sourceProjectIdentitySchema.parse(sampleWork({ registryId: '0004x' }))).toThrow();
    expect(sourceProjectIdentitySchema.parse(sampleWork({ registryId: '100000' }))).toBeTruthy();
  });

  it('global 命名空间显式且不携带项目身份字段', () => {
    const parsed = sourceRefSchema.parse(
      sampleRef({
        work: { namespace: 'global' },
        domain: 'material',
        sourceId: 'mat-abcdef012345',
        clock: 'material-content-hash',
        revision: 'sha256:aa',
      }),
    );
    expect(parsed.work).toEqual({ namespace: 'global' });
    expect(() =>
      sourceRefSchema.parse(
        sampleRef({ work: { namespace: 'global', workId: 'w', registryId: '00042' } }),
      ),
    ).toThrow();
  });

  it('命名空间词表钉死', () => {
    expect(SOURCE_NAMESPACES).toEqual(['project', 'global']);
  });
});

describe('source-lifecycle 域与时钟族词表', () => {
  it('来源域词表钉死', () => {
    expect(SOURCE_DOMAINS).toEqual([
      'project-document',
      'creative-field',
      'chapter-file',
      'world-projection',
      'material',
      'craft',
      'research-source',
      'world-generation',
      'chapter-summary',
    ]);
  });

  it('时钟族词表钉死，含义表覆盖全部族', () => {
    expect(SOURCE_CLOCK_FAMILIES).toEqual([
      'chapter-file-sha',
      'project-document-version',
      'creative-field-version',
      'world-projection-sha',
      'material-content-hash',
      'craft-content-hash',
      'research-source-rsha',
      'source-generation',
    ]);
    expect(Object.keys(SOURCE_CLOCK_FAMILY_MEANINGS).sort()).toEqual(
      [...SOURCE_CLOCK_FAMILIES].sort(),
    );
    for (const family of SOURCE_CLOCK_FAMILIES) {
      expect(SOURCE_CLOCK_FAMILY_MEANINGS[family].length).toBeGreaterThan(0);
    }
  });

  it('域性质/含义/配对表覆盖全部域，配对表只引用合法时钟族', () => {
    expect(Object.keys(SOURCE_DOMAIN_KINDS).sort()).toEqual([...SOURCE_DOMAINS].sort());
    expect(Object.keys(SOURCE_DOMAIN_SOURCE_ID_MEANINGS).sort()).toEqual(
      [...SOURCE_DOMAINS].sort(),
    );
    expect(Object.keys(SOURCE_DOMAIN_CLOCK_FAMILIES).sort()).toEqual([...SOURCE_DOMAINS].sort());
    for (const domain of SOURCE_DOMAINS) {
      for (const family of SOURCE_DOMAIN_CLOCK_FAMILIES[domain]) {
        expect(SOURCE_CLOCK_FAMILIES).toContain(family);
      }
    }
  });

  it('global 命名空间只允许 material/craft 域', () => {
    expect(GLOBAL_SOURCE_DOMAINS).toEqual(['material', 'craft']);
    expect(() => sourceRefSchema.parse(sampleRef({ work: { namespace: 'global' } }))).toThrow(
      /global-namespace-domain/,
    );
    expect(() =>
      sourceRefSchema.parse(
        sampleRef({
          work: { namespace: 'global' },
          domain: 'craft',
          sourceId: 'craft-1',
          clock: 'craft-content-hash',
          revision: 'h1',
        }),
      ),
    ).toBeTruthy();
  });

  it('非源内容时钟保留清单钉死（不进 SourceRef）', () => {
    expect(Object.keys(PRESERVED_NON_SOURCE_CLOCKS).sort()).toEqual([
      'native-input-revision',
      'native-source-basis',
      'receipt-manifest-revision',
      'research-manifest-generation',
    ]);
  });
});

describe('source-lifecycle SourceRef', () => {
  it('合法最小 ref（身份三元组）通过', () => {
    const ref = sourceRefSchema.parse({
      work: sampleWork(),
      domain: 'material',
      sourceId: 'mat-abcdef012345',
    });
    expect(ref.clock).toBeUndefined();
    expect(ref.revision).toBeUndefined();
  });

  it('revision 与 clock 必须成对', () => {
    expect(() => sourceRefSchema.parse(sampleRef({ revision: undefined }))).toThrow(
      /clock-revision-pair/,
    );
    expect(() => sourceRefSchema.parse(sampleRef({ clock: undefined }))).toThrow(
      /clock-revision-pair/,
    );
  });

  it('域↔时钟族配对强制：跨域时钟被拒', () => {
    expect(() =>
      sourceRefSchema.parse(sampleRef({ clock: 'material-content-hash', revision: 'sha256:aa' })),
    ).toThrow(/clock-not-valid-for-domain/);
    expect(() =>
      sourceRefSchema.parse(
        sampleRef({
          domain: 'research-source',
          sourceId: 'material:main-notes',
          clock: 'research-source-rsha',
          revision: 'r42-abc12345',
        }),
      ),
    ).toBeTruthy();
  });

  it('引用不授写权：strict 对象拒绝注入 grant/permission/scope 键', () => {
    for (const extra of [
      { grant: 'write' },
      { permission: 'all' },
      { scope: 'execution' },
      { allowed: true },
    ]) {
      expect(() => sourceRefSchema.parse(sampleRef(extra))).toThrow();
    }
  });

  it('空串键被拒（可选字符串缺席即缺席，不落空串）', () => {
    expect(() => sourceRefSchema.parse(sampleRef({ contentHash: '' }))).toThrow();
    expect(() =>
      sourceRefSchema.parse(sampleRef({ locator: { kind: 'chapter-file', key: '' } })),
    ).toThrow();
  });

  it('locator：key 不透明且保留冒号——结构化字段，禁止切分', () => {
    const key = 'chapters:weird:name:with:colons.md';
    const locator = sourceEvidenceLocatorSchema.parse({ kind: 'chapter-file', key });
    expect(locator.key).toBe(key);
    expect(() => sourceEvidenceLocatorSchema.parse({ kind: 'unknown-kind', key: 'x' })).toThrow();
  });

  it('证据 kind 词表与 key 语义表钉死', () => {
    expect(SOURCE_EVIDENCE_KINDS).toEqual([
      'chapter-file',
      'project-document',
      'creative-field',
      'world-projection',
      'world-generation',
      'material',
      'craft',
      'research-snapshot',
      'research-manifest',
      'native-occurrence',
      'source-observation',
    ]);
    expect(Object.keys(SOURCE_EVIDENCE_KIND_KEYS).sort()).toEqual(
      [...SOURCE_EVIDENCE_KINDS].sort(),
    );
  });
});

describe('source-lifecycle 观察', () => {
  it('合法在场观察通过；渠道词表钉死', () => {
    const observation = sourceObservationSchema.parse({
      ref: sampleRef(),
      channel: 'managed-save',
      present: true,
      observedAtMs: 5,
    });
    expect(observation.present).toBe(true);
    expect(SOURCE_OBSERVATION_CHANNELS).toEqual([
      'managed-save',
      'tool-write',
      'external-change',
      'reopen-reconcile',
      'import',
      'git-restore',
      'delete',
      'rename',
      'reorder',
    ]);
  });

  it('观察必须携带版本绑定 ref', () => {
    expect(() =>
      sourceObservationSchema.parse({
        ref: sampleRef({ clock: undefined, revision: undefined }),
        channel: 'managed-save',
        present: true,
        observedAtMs: 5,
      }),
    ).toThrow(/revision-required/);
  });

  it('删除观察显式 present:false；其余渠道不允许 present:false（失败/未知不得折叠）', () => {
    expect(() =>
      sourceObservationSchema.parse({
        ref: sampleRef(),
        channel: 'delete',
        present: true,
        observedAtMs: 5,
      }),
    ).toThrow(/present-channel/);
    expect(() =>
      sourceObservationSchema.parse({
        ref: sampleRef(),
        channel: 'managed-save',
        present: false,
        observedAtMs: 5,
      }),
    ).toThrow(/present-channel/);
    expect(
      sourceObservationSchema.parse({
        ref: sampleRef(),
        channel: 'delete',
        present: false,
        observedAtMs: 5,
      }),
    ).toBeTruthy();
  });
});

describe('source-lifecycle 资格', () => {
  it('状态/原因词表钉死', () => {
    expect(SOURCE_QUALIFICATION_STATUSES).toEqual([
      'current',
      'stale',
      'unverified',
      'unavailable',
    ]);
    expect(SOURCE_QUALIFICATION_REASONS).toEqual([
      'source-changed',
      'source-deleted',
      'source-restored-older',
      'source-renamed',
      'source-reordered',
      'recipe-changed',
      'dependency-not-current',
      'dependency-unverified',
      'generation-superseded',
      'generation-cancelled',
      'observation-failed',
      'no-qualified-observation',
    ]);
  });

  it('current 需要 expected+observed 且修订同族相等', () => {
    expect(sourceQualificationSchema.parse(sampleQualification())).toBeTruthy();
    expect(() =>
      sourceQualificationSchema.parse(sampleQualification({ observed: undefined })),
    ).toThrow(/current-requires-both-refs/);
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({ observed: sampleRef({ revision: 'different' }) }),
      ),
    ).toThrow(/current-requires-equal-revision/);
    // 同 revision 字符串但不同域/时钟族：不同来源身份——身份闸先于修订比较触发
    // （同身份 ⇒ 同域 ⇒ 配对表内同族，跨族同值在 current 形状下被身份闸结构性排除）
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({
          expected: sampleRef({
            domain: 'material',
            sourceId: 'm',
            clock: 'material-content-hash',
            revision: 'same',
          }),
          observed: sampleRef({
            domain: 'craft',
            sourceId: 'c',
            clock: 'craft-content-hash',
            revision: 'same',
          }),
        }),
      ),
    ).toThrow(/current-requires-same-source/);
  });

  it('stale 需要两 ref 且修订分叉', () => {
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'source-changed', observed: undefined }),
      ),
    ).toThrow(/stale-requires-both-refs/);
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'source-changed' }),
      ),
    ).toThrow(/stale-requires-diverged-revision/);
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({
          status: 'stale',
          reason: 'source-changed',
          observed: sampleRef({ revision: 'newer' }),
        }),
      ),
    ).toBeTruthy();
  });

  it('修订分叉原因词表钉死，且是原因词表的子集', () => {
    expect(SOURCE_QUALIFICATION_REVISION_DIVERGENCE_REASONS).toEqual([
      'source-changed',
      'generation-superseded',
    ]);
    for (const reason of SOURCE_QUALIFICATION_REVISION_DIVERGENCE_REASONS) {
      expect(SOURCE_QUALIFICATION_REASONS).toContain(reason);
    }
  });

  it('current 身份闸：异作品同哈希不得 current（root 集成发现 1）', () => {
    const foreignWork = sampleRef({
      work: sampleWork({ workId: 'ffffffff-ffff-ffff-ffff-ffffffffffff', registryId: '00043' }),
    });
    expect(() =>
      sourceQualificationSchema.parse(sampleQualification({ observed: foreignWork })),
    ).toThrow(/current-requires-same-source/);
  });

  it('current 身份闸：同作品异源（不同 sourceId/域）同哈希不得 current', () => {
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({ observed: sampleRef({ sourceId: 'ep-09999' }) }),
      ),
    ).toThrow(/current-requires-same-source/);
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({
          observed: sampleRef({
            domain: 'creative-field',
            sourceId: 'ep-00012',
            clock: 'creative-field-version',
          }),
        }),
      ),
    ).toThrow(/current-requires-same-source/);
  });

  it('同字节 stale 合法：非内容原因允许修订同值（root 集成发现 2）', () => {
    // 配方/依赖闭包变化但源字节未变——如实 stale，不伪造内容变化
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'recipe-changed' }),
      ),
    ).toBeTruthy();
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'dependency-not-current' }),
      ),
    ).toBeTruthy();
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'source-reordered' }),
      ),
    ).toBeTruthy();
    // 改名场景：身份允许不同（旧 ID → 新 ID），修订同值如实保留
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({
          status: 'stale',
          reason: 'source-renamed',
          observed: sampleRef({ sourceId: 'ep-00012-renamed' }),
        }),
      ),
    ).toBeTruthy();
    // 修订分叉原因不允许同字节 stale：source-changed 断言内容确实变了
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({ status: 'stale', reason: 'source-changed' }),
      ),
    ).toThrow(/stale-requires-diverged-revision/);
    // 修订分叉原因的 stale 也不得跨身份比较（异作品观察不属于本源的分叉证据）
    expect(() =>
      sourceQualificationSchema.parse(
        sampleQualification({
          status: 'stale',
          reason: 'source-changed',
          observed: sampleRef({
            work: sampleWork({
              workId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
              registryId: '00043',
            }),
            revision: 'newer',
          }),
        }),
      ),
    ).toThrow(/stale-requires-same-source/);
  });

  it('非 current 必须带原因；unverified/unavailable 不强制两 ref', () => {
    expect(() =>
      sourceQualificationSchema.parse(sampleQualification({ status: 'unverified' })),
    ).toThrow(/reason-required/);
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({
          status: 'unverified',
          reason: 'no-qualified-observation',
          expected: undefined,
          observed: undefined,
        }),
      ),
    ).toBeTruthy();
    expect(
      sourceQualificationSchema.parse(
        sampleQualification({
          status: 'unavailable',
          reason: 'source-deleted',
          expected: undefined,
          observed: undefined,
        }),
      ),
    ).toBeTruthy();
  });
});

describe('source-lifecycle 派生产物资格', () => {
  function sampleDerived(overrides: Record<string, unknown> = {}) {
    return {
      product: {
        work: sampleWork(),
        domain: 'world-generation',
        sourceId: 'ep-00012',
        clock: 'source-generation',
        revision: 'gen-7',
      },
      status: 'unverified',
      reason: 'dependency-not-current',
      checkedAtMs: 9,
      dependencies: [
        {
          ref: sampleRef(),
          qualification: sampleQualification(),
        },
      ],
      ...overrides,
    };
  }

  it('derived 域产物 + 显式依赖闭包通过', () => {
    const parsed = derivedQualificationSchema.parse(sampleDerived());
    expect(parsed.dependencies).toHaveLength(1);
  });

  it('product 必须是 derived 域', () => {
    expect(() => derivedQualificationSchema.parse(sampleDerived({ product: sampleRef() }))).toThrow(
      /derived-domain-required/,
    );
  });

  it('依赖数组有界（>256 拒收）', () => {
    const dependencies = Array.from({ length: 257 }, () => ({
      ref: sampleRef({ sourceId: `ep-${String(Math.random()).slice(2, 8)}` }),
      qualification: sampleQualification(),
    }));
    expect(() => derivedQualificationSchema.parse(sampleDerived({ dependencies }))).toThrow();
  });

  it('资格形状规则与单源资格共用（stale 分叉等）', () => {
    expect(() =>
      derivedQualificationSchema.parse(
        sampleDerived({ status: 'stale', reason: 'generation-superseded' }),
      ),
    ).toThrow(/stale-requires-both-refs/);
  });

  it('current 闭包闸：current 产物不得携带非 current 依赖（root 集成发现 2）', () => {
    const productRef = {
      work: sampleWork(),
      domain: 'world-generation',
      sourceId: 'ep-00012',
      clock: 'source-generation',
      revision: 'gen-7',
    };
    const currentDerived = {
      product: productRef,
      status: 'current',
      expected: productRef,
      observed: productRef,
      checkedAtMs: 9,
    };
    expect(derivedQualificationSchema.parse({ ...currentDerived, dependencies: [] })).toBeTruthy();
    // 依赖 stale → 产物不能宣称 current
    expect(() =>
      derivedQualificationSchema.parse({
        ...currentDerived,
        dependencies: [
          {
            ref: sampleRef(),
            qualification: sampleQualification({
              status: 'stale',
              reason: 'source-changed',
              observed: sampleRef({ revision: 'newer' }),
            }),
          },
        ],
      }),
    ).toThrow(/current-requires-current-closure/);
    // 依赖 unverified（缺观察背书）同样阻断 current
    expect(() =>
      derivedQualificationSchema.parse({
        ...currentDerived,
        dependencies: [
          {
            ref: sampleRef(),
            qualification: sampleQualification({
              status: 'unverified',
              reason: 'no-qualified-observation',
              expected: undefined,
              observed: undefined,
            }),
          },
        ],
      }),
    ).toThrow(/current-requires-current-closure/);
    // 同字节 stale 依赖（依赖闭包过时）也阻断——闭包闸按状态判，不看字节
    expect(() =>
      derivedQualificationSchema.parse({
        ...currentDerived,
        dependencies: [
          {
            ref: sampleRef(),
            qualification: sampleQualification({
              status: 'stale',
              reason: 'dependency-not-current',
            }),
          },
        ],
      }),
    ).toThrow(/current-requires-current-closure/);
  });

  it('产物身份绑定：expected/observed 必须与 product 同身份（root 集成发现 2）', () => {
    const foreignProduct = {
      work: sampleWork(),
      domain: 'world-generation',
      sourceId: 'ep-09999',
      clock: 'source-generation',
      revision: 'gen-1',
    };
    expect(() =>
      derivedQualificationSchema.parse(
        sampleDerived({
          status: 'unverified',
          reason: 'no-qualified-observation',
          dependencies: [],
          expected: foreignProduct,
        }),
      ),
    ).toThrow(/ref-identity-matches-product/);
    expect(() =>
      derivedQualificationSchema.parse(
        sampleDerived({
          status: 'unverified',
          reason: 'no-qualified-observation',
          dependencies: [],
          observed: foreignProduct,
        }),
      ),
    ).toThrow(/ref-identity-matches-product/);
    // 同身份（episodeId 相同）合法
    expect(() =>
      derivedQualificationSchema.parse(
        sampleDerived({
          status: 'unverified',
          reason: 'no-qualified-observation',
          dependencies: [],
          expected: {
            work: sampleWork(),
            domain: 'world-generation',
            sourceId: 'ep-00012',
            clock: 'source-generation',
            revision: 'gen-3',
          },
        }),
      ),
    ).toBeTruthy();
  });
});

describe('source-lifecycle port 结果类型', () => {
  it('observeSource 结果两态解析', () => {
    expect(
      sourceObservationResultSchema.parse({
        ok: true,
        observation: {
          ref: sampleRef(),
          channel: 'reopen-reconcile',
          present: true,
          observedAtMs: 3,
        },
      }),
    ).toBeTruthy();
    const failed = sourceObservationResultSchema.parse({
      ok: false,
      errorKind: 'source-not-found',
      message: 'chapter file absent',
    });
    expect(failed.ok).toBe(false);
    expect(SOURCE_OBSERVE_ERROR_KINDS).toEqual([
      'source-not-found',
      'work-unregistered',
      'identity-mismatch',
      'read-failed',
    ]);
  });

  it('validateExpectedSources 漂移类型解析', () => {
    const drift = sourceValidationResultSchema.parse({
      ok: false,
      drift: 'revision-changed',
      expected: sampleRef(),
      observed: sampleRef({ revision: 'newer' }),
      message: 'basis drifted',
    });
    expect(drift.ok).toBe(false);
    expect(
      sourceValidationResultSchema.parse({
        ok: true,
        observed: { ref: sampleRef(), channel: 'git-restore', present: true, observedAtMs: 4 },
      }),
    ).toBeTruthy();
    expect(SOURCE_VALIDATION_DRIFTS).toEqual([
      'revision-changed',
      'source-missing',
      'identity-mismatch',
    ]);
  });
});

describe('source-lifecycle 纯比较 helper', () => {
  const workA = sampleWork();
  const workB = sampleWork({ workId: 'ffffffff-ffff-ffff-ffff-ffffffffffff', registryId: '00043' });

  it('sameWorkIdentity：配对字段全等才相等', () => {
    expect(sameWorkIdentity(workA, sampleWork())).toBe(true);
    expect(sameWorkIdentity(workA, workB)).toBe(false);
    expect(sameWorkIdentity(workA, sampleWork({ registryId: '00043' }))).toBe(false);
    expect(sameWorkIdentity({ namespace: 'global' }, { namespace: 'global' })).toBe(true);
    expect(sameWorkIdentity(workA, { namespace: 'global' })).toBe(false);
  });

  it('sameSourceIdentity：同 ID 跨作品/跨域不相等（身份隔离）', () => {
    const a = sampleRef();
    expect(sameSourceIdentity(a, sampleRef())).toBe(true);
    expect(sameSourceIdentity(a, sampleRef({ work: workB }))).toBe(false);
    expect(
      sameSourceIdentity(
        sampleRef(),
        sampleRef({
          domain: 'world-generation',
          sourceId: 'ep-00012',
          clock: 'source-generation',
          revision: 'g1',
        }),
      ),
    ).toBe(false);
  });

  it('sameSourceRevision：同族等值才真；跨族永不相等；缺修订不相等', () => {
    expect(sameSourceRevision(sampleRef(), sampleRef())).toBe(true);
    expect(sameSourceRevision(sampleRef(), sampleRef({ revision: 'other' }))).toBe(false);
    expect(
      sameSourceRevision(
        sampleRef(),
        sampleRef({
          domain: 'creative-field',
          sourceId: 'outline',
          clock: 'creative-field-version',
          revision: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
        }),
      ),
    ).toBe(false);
    expect(
      sameSourceRevision(sampleRef(), sampleRef({ clock: undefined, revision: undefined })),
    ).toBe(false);
  });

  it('sameSourceRevision：contentHash 内容证明——任一侧携带即要求相等；version-only 历史 ref 不再判相等（root finding 2026-10-21）', () => {
    const bare = sampleRef();
    const proven = sampleRef({ contentHash: 'a'.repeat(64) });
    expect(sameSourceRevision(proven, sampleRef({ contentHash: 'a'.repeat(64) }))).toBe(true);
    expect(sameSourceRevision(proven, sampleRef({ contentHash: 'b'.repeat(64) }))).toBe(false);
    // 同 clock:revision 但一侧无 proof（历史 version-only 引用）→ 不相等：版本相等 ≠ 内容未变的证明。
    expect(sameSourceRevision(proven, bare)).toBe(false);
    expect(sameSourceRevision(bare, proven)).toBe(false);
    // 两侧均无 proof → 既有语义不变（未发 proof 的域不受影响）。
    expect(sameSourceRevision(bare, sampleRef())).toBe(true);
  });

  it('canonicalSourceRefJson：实际 SourceRef 形状 + schema 恒等回读（root 集成发现 3）', () => {
    const refA = sampleRef();
    const refB = sampleRef({ locator: { kind: 'chapter-file', key: 'chapters:with:colons.md' } });
    // 键稳定：同 ref 字段插入序无关
    expect(canonicalSourceRefJson(refA)).toBe(canonicalSourceRefJson(sampleRef()));
    const reordered = {
      locator: refB.locator,
      sourceId: refB.sourceId,
      revision: refB.revision,
      clock: refB.clock,
      domain: refB.domain,
      work: refB.work,
    };
    expect(canonicalSourceRefJson(reordered as SourceRef)).toBe(canonicalSourceRefJson(refB));
    // 规范形 = 实际 SourceRef 嵌套形状；经 sourceRefSchema.parse 恒等回读（含冒号的 locator.key 原样）
    const canonical = sourceRefSchema.parse(JSON.parse(canonicalSourceRefJson(refB)));
    expect(canonical).toEqual(refB);
    expect((JSON.parse(canonicalSourceRefJson(refB)) as { work: unknown }).work).toEqual(refB.work);
    // 全量字段（contentHash）同样回读恒等
    const full = sourceRefSchema.parse(
      sampleRef({
        contentHash: 'sha256:cafe',
        locator: { kind: 'chapter-file', key: 'chapters/x.md' },
      }),
    );
    expect(sourceRefSchema.parse(JSON.parse(canonicalSourceRefJson(full)))).toEqual(full);
    // global 命名空间 work 不携带项目字段
    const globalRef = sourceRefSchema.parse(
      sampleRef({
        work: { namespace: 'global' },
        domain: 'material',
        sourceId: 'm',
        clock: 'material-content-hash',
        revision: 'h',
      }),
    );
    const globalCanonical = JSON.parse(canonicalSourceRefJson(globalRef)) as {
      work: { workId?: unknown };
    };
    expect(globalCanonical.work.workId).toBeUndefined();
    expect(sourceRefSchema.parse(JSON.parse(canonicalSourceRefJson(globalRef)))).toEqual(globalRef);
  });
});

describe('source-lifecycle §11/§12（S8/S9：恢复清单 + 固定来源清单）', () => {
  const recoveryAsset = (overrides: Record<string, unknown> = {}) =>
    ({
      assetClass: 'manual-curation',
      present: true,
      counts: { materialRegistryRows: 2, deletePendingRows: 0, amendmentPatches: 1 },
      rebuildPathway: 'not-rebuildable',
      note: '机器 DB 人工策展行必须随一致 projects.db 快照迁移。',
      ...overrides,
    }) as never;

  const recoveryInventory = (overrides: Record<string, unknown> = {}) =>
    ({
      inspectedAtMs: 1,
      work: sampleWork(),
      projectPath: 'C:/works/novel-a',
      assets: [recoveryAsset()],
      scenarioNotes: [
        '跨文件/SQLite/Git 无原子事务：一致快照须含项目文件 + projects.db + .orison/。',
      ],
      ...overrides,
    }) as never;

  const manifestRef = sampleRef();

  it('RECOVERY_ASSET_CLASSES / RECOVERY_REBUILD_PATHWAYS：封闭枚举与计数键 checked map 完整', () => {
    expect(RECOVERY_ASSET_CLASSES).toEqual([
      'project-files-git',
      'manual-curation',
      'native-runtime',
      'drafts-sessions',
      'rebuildable-derived',
    ]);
    expect(RECOVERY_REBUILD_PATHWAYS).toEqual([
      'world-backfill',
      'material-reindex',
      'chapter-chunk-reindex',
      'mention-rebuild',
      'observation-reconcile',
      'not-rebuildable',
    ]);
    // checked map：每类计数键集固定（消费方不猜键）。
    expect(RECOVERY_ASSET_COUNT_KEYS['manual-curation']).toEqual([
      'materialRegistryRows',
      'deletePendingRows',
      'amendmentPatches',
    ]);
    expect(RECOVERY_ASSET_COUNT_KEYS['rebuildable-derived']).toEqual([
      'worldSlices',
      'worldGenerationsPublished',
      'worldGenerationsFailed',
      'chapterSummaries',
      'materialChunks',
      'chapterChunks',
      'mentions',
      'observations',
    ]);
  });

  it('sourceRecoveryInventorySchema：合法清单 parse 通过；strictObject 多余键拒收；空 assets 拒收；负计数拒收；空 note 拒收', () => {
    expect(sourceRecoveryInventorySchema.parse(recoveryInventory())).toBeTruthy();
    expect(() => sourceRecoveryInventorySchema.parse(recoveryInventory({ extra: 1 }))).toThrow();
    expect(() => sourceRecoveryInventorySchema.parse(recoveryInventory({ assets: [] }))).toThrow();
    expect(() =>
      sourceRecoveryInventorySchema.parse(
        recoveryInventory({ assets: [recoveryAsset({ counts: { rows: -1 } })] }),
      ),
    ).toThrow();
    expect(() =>
      sourceRecoveryInventorySchema.parse(
        recoveryInventory({ assets: [recoveryAsset({ note: '' })] }),
      ),
    ).toThrow();
    expect(() =>
      sourceRecoveryInventorySchema.parse(
        recoveryInventory({ assets: [recoveryAsset({ rebuildPathway: 'magic' })] }),
      ),
    ).toThrow();
  });

  it('workSourceManifestSchema：合法捕获 parse 通过；strictObject 多余键拒收；refs 继承 clock/revision 成对规则', () => {
    const manifest = {
      capturedAtMs: 1,
      work: sampleWork(),
      projectPath: 'C:/works/novel-a',
      projectDocument: sampleRef({
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '3',
      }),
      chapters: [manifestRef],
      creativeFields: [],
      materials: [],
      worldGenerations: [],
    };
    expect(workSourceManifestSchema.parse(manifest)).toBeTruthy();
    expect(() => workSourceManifestSchema.parse({ ...manifest, extra: true })).toThrow();
    // clock 无 revision（不成对）→ 拒收（manifest refs 与单 ref 同一约束）。
    const loneClock = sampleRef();
    delete loneClock.revision;
    expect(() => workSourceManifestSchema.parse({ ...manifest, chapters: [loneClock] })).toThrow();
  });

  it('globalLaneSourceManifestSchema：bare craft ref（无 clock/revision 对）合法；craft 域错配时钟族拒收', () => {
    const globalMaterial = sampleRef({
      work: { namespace: 'global' },
      domain: 'material',
      sourceId: 'mat-global-00001',
      clock: 'material-content-hash',
      revision: 'h1',
    });
    const hashedCraft = sampleRef({
      work: { namespace: 'global' },
      domain: 'craft',
      sourceId: 'craft-hashed0001',
      clock: 'craft-content-hash',
      revision: 'h2',
    });
    const bareCraft = sampleRef({
      work: { namespace: 'global' },
      domain: 'craft',
      sourceId: 'craft-bare000001',
      clock: undefined,
      revision: undefined,
    });
    const manifest = {
      capturedAtMs: 1,
      materials: [globalMaterial],
      crafts: [hashedCraft, bareCraft],
    };
    expect(globalLaneSourceManifestSchema.parse(manifest)).toBeTruthy();
    expect(() =>
      globalLaneSourceManifestSchema.parse({
        ...manifest,
        crafts: [
          sampleRef({
            work: { namespace: 'global' },
            domain: 'craft',
            sourceId: 'x',
            clock: 'material-content-hash',
            revision: 'h',
          }),
        ],
      }),
    ).toThrow();
  });
});

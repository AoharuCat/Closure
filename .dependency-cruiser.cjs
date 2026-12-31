// dependency-cruiser — enforces cross-layer / cross-package direction rules
// from docs/architecture/core/module-boundaries.md. Run via `pnpm lint`.
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-shared-to-features',
      comment:
        'shared/* 不得依赖 features/*（层级倒置）。UI 分层：app→pages→widgets→features→shared，只能高依赖低。',
      severity: 'warn', // 存量 37 例（ui/src/shared -> features），清零后升 error
      from: { path: 'apps/desktop/client/ui/src/shared' },
      to: { path: 'apps/desktop/client/ui/src/features' },
    },
    {
      name: 'renderer-no-electron-node-fs',
      comment: 'renderer 不得直接依赖 electron / node fs；必须走 preload IPC。',
      severity: 'error',
      from: {
        path: 'apps/desktop/client/ui/src',
        pathNot: 'apps/desktop/client/ui/src/shared/themes/buildThemes\\.ts$', // build-time CLI
      },
      to: { path: '^(electron|fs|node:fs|node:path)$' },
    },
    {
      name: 'renderer-no-shell-main',
      comment:
        'renderer 不得直接 import shell/main 或 L1-L5 服务端物理包（写入必须走 preload→shell）。',
      severity: 'error',
      from: { path: 'apps/desktop/client/ui/src' },
      to: {
        path: '(apps/desktop/client/shell/main|packages/(shell-core|storage-engine|pi-runtime-host|media-research|creative-domains|native-core))',
      },
    },
    // agent-no-legacy-engine-nodes 已删（08-28 release prep）：OrisonSpace 时代的规则，
    // 前提是「engine/nodes 为弃用死代码」。Closure 的写章链节点（nodes/chapter-chain、
    // world-state-query 等）与 craft 消费者（engine/craftGuide）都活在这些目录里被
    // tool/runtime 正常 import——首推公仓 CI 全平台红即其伪前提暴露（13 条假违规边）。
    {
      name: 'no-circular',
      comment: '禁止模块循环依赖（type-only imports 不计入）。',
      severity: 'warn', // 存量 2615 条（shell=1928, agent=409, ui=30），清零后升 error
      from: {},
      to: { circular: true, dependencyTypesNot: ['type-only'] },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(node_modules|dist|\\.d\\.ts$|\\.test\\.|\\.spec\\.)' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    },
  },
};

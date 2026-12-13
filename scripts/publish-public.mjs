#!/usr/bin/env node
// publish-public.mjs — 双仓出仓同步（M2：私仓 dev → 公仓 main，快照 commit 形态）。
//
// 用法：
//   node scripts/publish-public.mjs                    # 交互模式（push 前人肉过目变更清单）
//   node scripts/publish-public.mjs --yes              # 跳过确认（CI/熟练后用）
//   node scripts/publish-public.mjs --dry-run          # 只打印同步集，不动任何东西
//   node scripts/publish-public.mjs --check-sanitized  # 扫描当前工作树白名单跟踪文件，验证零敏感信息泄漏
//
// 流程（design.md §1，含 CR-08-29 二轮加固 + 公仓机械防泄漏扫描门禁）：
//   0. 前置守门：工作树净 / public remote 已配置 / 交互确认可读（TTY）
//   1. 残留自检（上次异常中止的 worktree/分支自动清理）
//   2. 公仓领先守门：public/main 有 dev 不含的 commit → die（先人工 merge 外部贡献）
//   3. fetch public → 公栖清单（scripts/publish-paths.json）展开两树 → 机械防泄漏静态扫描
//      → blob 哈希对比 → copy 集 + delete 集；空集 = 已最新 exit 0（幂等）
//   4. worktree（public/main 起 publish-sync 分支）→ 文件级 blob 应用（gitBlob 字节
//      直拷，只认 HEAD 已提交内容）→ 变更清单人肉过目（delete 集单独警示——外部
//      贡献文件被删的最大风险面）→ commit sync 快照 → push
//   5. push 后回注 merge（外部贡献以 sync commit 为共同祖先）；冲突 = abort + 明确
//      中止指示（绝不吞成功信号）
//   6. 推后复验（用 push 已更新的本地跟踪引用，不 refetch——防 GitHub 引用传播竞态）

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_REMOTE = 'public';
const PUBLIC_REF = `${PUBLIC_REMOTE}/main`;
const BRANCH = 'publish-sync';

// core.quotepath=false：中文路径（docs/guides/时间线指南.md）在默认配置的新克隆上会被
// 八进制转义，后续 rev-parse/show 直接崩（CR-08-29-007）。所有 git 调用统一带此配置。
const GIT_COMMON = ['-c', 'core.quotepath=false'];

const ALLOWED_LOCAL_CONFIG_REF_FILES = new Set([
  '.gitignore',
  'apps/desktop/client/shell/electron.vite.config.ts',
  'scripts/publish-public.mjs',
  'scripts/release-preflight.mjs',
]);

const FORBIDDEN_PATH_PATTERNS = [
  {
    label: '私密观测配置文件 (.observability.local.json)',
    re: /(?:^|\/)\.?observability\.local\.json$/i,
  },
  {
    label: '本地 Wrangler 配置文件 (wrangler.local.jsonc)',
    re: /(?:^|\/)wrangler\.local\.jsonc$/i,
  },
  { label: '本地 .wrangler 目录产物', re: /(?:^|\/)\.wrangler(?:\/|$)/i },
];

const FORBIDDEN_CONTENT_PATTERNS = [
  { label: 'Cloudflare Workers 真实子域', re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i },
  {
    label: 'Cloudflare D1 真实 database_id UUID',
    re: /(?:["']database_id["']\s*:\s*["']|\bdatabase_id\s*=\s*["'])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}["']/i,
  },
  {
    label: 'Cloudflare 真实 account_id',
    re: /(?:["']account_id["']\s*:\s*["']|\baccount_id\s*=\s*["'])[0-9a-f]{32}["']/i,
  },
  {
    label: '硬编码 ingestKey 密钥字面量',
    re: /["']ingestKey["']\s*:\s*["'][a-f0-9]{32,}["']/i,
  },
];

function gitIn(repoRoot, ...gitArgs) {
  return execFileSync('git', [...GIT_COMMON, ...gitArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/**
 * 通过单次 `git cat-file --batch` 流式落盘全部 copySet blob（按 devBlobs SHA 拉取，规避中文路径转义与逐文件 spawn）。
 */
export async function materializeBlobsBatch(repoRoot, targetDir, files, blobsByPath) {
  if (files.length === 0) return;
  const entries = files.map((file) => {
    const sha = blobsByPath.get(file);
    if (!sha) throw new Error(`找不到 HEAD blob SHA: ${file}`);
    return { file, sha };
  });

  await new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_COMMON, 'cat-file', '--batch'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const ensuredDirs = new Set();
    const stderrChunks = [];
    let settled = false;
    let state = 'header'; // 'header' | 'body' | 'trailing_nl'
    let headerAcc = Buffer.alloc(0);
    let expectedSize = 0;
    let bodyChunks = [];
    let bodyReceived = 0;
    let fileIndex = 0;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const flushFile = (content) => {
      const { file } = entries[fileIndex];
      const target = path.join(targetDir, file);
      const dir = path.dirname(target);
      if (!ensuredDirs.has(dir)) {
        mkdirSync(dir, { recursive: true });
        ensuredDirs.add(dir);
      }
      writeFileSync(target, content);
      fileIndex += 1;
      if (fileIndex % 2000 === 0 || fileIndex === entries.length) {
        console.log(`· 已写入 ${fileIndex}/${entries.length} 个文件 …`);
      }
    };

    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.stdin.on('error', (err) => {
      if (err?.code !== 'EPIPE') fail(err);
    });
    child.on('error', fail);

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      try {
        let offset = 0;
        while (offset < chunk.length) {
          if (state === 'header') {
            const nl = chunk.indexOf(10, offset);
            if (nl === -1) {
              headerAcc = headerAcc.length
                ? Buffer.concat([headerAcc, chunk.subarray(offset)])
                : chunk.subarray(offset);
              break;
            }
            const lineBuf = headerAcc.length
              ? Buffer.concat([headerAcc, chunk.subarray(offset, nl)])
              : chunk.subarray(offset, nl);
            headerAcc = Buffer.alloc(0);
            offset = nl + 1;
            if (fileIndex >= entries.length) {
              throw new Error(`git cat-file --batch 输出超出预期记录数 (${entries.length})`);
            }
            const line = lineBuf.toString('utf8');
            const parts = line.split(' ');
            const expected = entries[fileIndex];
            const size = Number.parseInt(parts[2] ?? '', 10);
            if (
              parts.length !== 3 ||
              parts[0] !== expected.sha ||
              parts[1] !== 'blob' ||
              !Number.isSafeInteger(size) ||
              size < 0
            ) {
              throw new Error(`git cat-file --batch 异常记录 (${expected.file}): ${line}`);
            }
            expectedSize = size;
            bodyChunks = [];
            bodyReceived = 0;
            if (expectedSize === 0) {
              flushFile(Buffer.alloc(0));
              state = 'trailing_nl';
            } else {
              state = 'body';
            }
          } else if (state === 'body') {
            const take = Math.min(expectedSize - bodyReceived, chunk.length - offset);
            bodyChunks.push(chunk.subarray(offset, offset + take));
            bodyReceived += take;
            offset += take;
            if (bodyReceived === expectedSize) {
              const content =
                bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks, expectedSize);
              flushFile(content);
              bodyChunks = [];
              bodyReceived = 0;
              state = 'trailing_nl';
            }
          } else {
            if (chunk[offset] !== 10) {
              throw new Error(`git cat-file --batch 缺少换行分隔符 (index=${fileIndex})`);
            }
            offset += 1;
            state = 'header';
          }
        }
      } catch (err) {
        fail(err);
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        fail(
          new Error(`git cat-file --batch 退出码 ${code}${stderrText ? `: ${stderrText}` : ''}`),
        );
        return;
      }
      if (state !== 'header' || headerAcc.length !== 0 || fileIndex !== entries.length) {
        fail(
          new Error(
            `git cat-file --batch 记录不完整 (written=${fileIndex}/${entries.length}, state=${state})`,
          ),
        );
        return;
      }
      settled = true;
      resolve();
    });

    // 分块写入全部 SHA 到 stdin，避免大管道阻塞
    let writeIdx = 0;
    const pumpStdin = () => {
      if (settled) return;
      while (writeIdx < entries.length) {
        const end = Math.min(writeIdx + 1024, entries.length);
        let payload = '';
        for (let i = writeIdx; i < end; i++) payload += `${entries[i].sha}\n`;
        writeIdx = end;
        if (!child.stdin.write(payload)) {
          child.stdin.once('drain', pumpStdin);
          return;
        }
      }
      child.stdin.end();
    };
    pumpStdin();
  });
}

export function parseLsTreeBlobs(output, nulDelimited = false) {
  const blobs = new Map();
  const entries = nulDelimited ? output.split('\0') : output.split(/\r?\n/);
  for (const entry of entries) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const parts = entry.slice(0, tabIdx).split(' ');
    const hash = parts[2];
    const file = entry.slice(tabIdx + 1);
    if (hash && file) blobs.set(file, hash);
  }
  return blobs;
}

export function listTreeBlobsIn(repoRoot, ref, wlPaths) {
  const raw = execFileSync('git', [...GIT_COMMON, 'ls-tree', '-r', '-z', ref, '--', ...wlPaths], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return parseLsTreeBlobs(raw, true);
}

export function loadPublicWhitelistPaths(repoRoot = REPO_ROOT) {
  const manifestPath = path.join(repoRoot, 'scripts', 'publish-paths.json');
  if (!existsSync(manifestPath)) throw new Error('scripts/publish-paths.json 不存在');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const wlPaths = [...(manifest.dirs ?? []), ...(manifest.files ?? [])];
  if (wlPaths.length === 0) throw new Error('公栖清单为空');
  return wlPaths;
}

/**
 * 对一组 { file, readBytes: () => Buffer | null } 执行公仓防泄漏静态扫描。
 * 任何命中返回具体问题列表（空数组表示全部通过）。
 */
export function scanWhitelistEntries(entries) {
  const findings = [];
  for (const { file, readBytes } of entries) {
    const normalized = file.replace(/\\/g, '/');
    for (const rule of FORBIDDEN_PATH_PATTERNS) {
      if (rule.re.test(normalized)) {
        findings.push(`${normalized}: 禁止导出受保护路径 — ${rule.label}`);
      }
    }
    const raw = readBytes();
    if (!raw || raw.includes(0)) continue; // 跳过已删除或二进制文件
    const text = raw.toString('utf8');
    for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
      if (rule.re.test(text)) {
        findings.push(`${normalized}: 命中敏感标识 — ${rule.label}`);
      }
    }
    if (
      !ALLOWED_LOCAL_CONFIG_REF_FILES.has(normalized) &&
      /observability\.local\.json/i.test(text)
    ) {
      findings.push(`${normalized}: 命中非授权 observability.local.json 引用`);
    }
  }
  return findings;
}

/**
 * 扫描当前工作树中落入 scripts/publish-paths.json 白名单的全部 Git 跟踪文件。
 */
export function scanPublicWorktreeWhitelist(repoRoot = REPO_ROOT) {
  const wlPaths = loadPublicWhitelistPaths(repoRoot);
  const trackedAndUnignored = [
    ...new Set(
      gitIn(repoRoot, 'ls-files', '--cached', '--others', '--exclude-standard', '--', ...wlPaths)
        .split('\n')
        .filter(Boolean),
    ),
  ];
  const findings = scanWhitelistEntries(
    trackedAndUnignored.map((file) => ({
      file,
      readBytes: () => {
        const abs = path.join(repoRoot, file);
        return existsSync(abs) ? readFileSync(abs) : null;
      },
    })),
  );
  return { fileCount: trackedAndUnignored.length, findings };
}

/**
 * 扫描指定 Git ref（如 HEAD）中落入 scripts/publish-paths.json 白名单的全部跟踪 blob（单次 cat-file --batch 批处理）。
 */
export function scanPublicRefWhitelist(repoRoot = REPO_ROOT, ref = 'HEAD') {
  const wlPaths = loadPublicWhitelistPaths(repoRoot);
  const treeOut = execFileSync(
    'git',
    [...GIT_COMMON, 'ls-tree', '-r', '-z', ref, '--', ...wlPaths],
    {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const records = treeOut.toString('utf8').split('\0').filter(Boolean);
  const blobs = [];
  for (const rec of records) {
    const tabIdx = rec.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const file = rec.slice(tabIdx + 1);
    if (meta[1] === 'blob' && meta[2]) {
      blobs.push({ sha: meta[2], file });
    }
  }
  if (blobs.length === 0) return { fileCount: 0, findings: [] };

  const batchBuf = execFileSync('git', [...GIT_COMMON, 'cat-file', '--batch'], {
    cwd: repoRoot,
    input: `${blobs.map((b) => b.sha).join('\n')}\n`,
    maxBuffer: 512 * 1024 * 1024,
  });
  let offset = 0;
  const blobContents = new Map();
  for (const { sha } of blobs) {
    const nl = batchBuf.indexOf(10, offset);
    if (nl === -1) break;
    const header = batchBuf.subarray(offset, nl).toString('utf8');
    const parts = header.trim().split(' ');
    const size = Number(parts[2] ?? 0);
    const start = nl + 1;
    const end = start + size;
    blobContents.set(sha, batchBuf.subarray(start, end));
    offset = end + 1;
  }

  const findings = scanWhitelistEntries(
    blobs.map(({ sha, file }) => ({
      file,
      readBytes: () => blobContents.get(sha) ?? null,
    })),
  );
  return { fileCount: blobs.length, findings };
}

async function runCli() {
  const args = process.argv.slice(2);
  const yes = args.includes('--yes');
  const dryRun = args.includes('--dry-run');
  const checkSanitized = args.includes('--check-sanitized');

  const git = (...gitArgs) => gitIn(REPO_ROOT, ...gitArgs);
  const die = (msg) => {
    console.error(`✗ ${msg}`);
    process.exit(1);
  };

  let wlPaths;
  try {
    wlPaths = loadPublicWhitelistPaths(REPO_ROOT);
  } catch (err) {
    die(err instanceof Error ? err.message : String(err));
  }

  if (checkSanitized) {
    const { fileCount, findings } = scanPublicWorktreeWhitelist(REPO_ROOT);
    if (findings.length > 0) {
      console.error(`✗ 公仓白名单脱敏扫描失败（共 ${findings.length} 处违规）：`);
      for (const item of findings) console.error(`  - ${item}`);
      process.exit(1);
    }
    console.log(`✓ 公仓白名单脱敏扫描通过（已扫描 ${fileCount} 个跟踪文件，0 处敏感标识残留）`);
    process.exit(0);
  }

  // 工作树必须干净（同步只认 HEAD；脏树状态下人容易误判「已同步」）
  if (git('status', '--porcelain') !== '') die('工作树不干净——先 commit 或 stash（同步只认 HEAD）');

  // 0b. 导出前先对 HEAD 白名单树跑机械防泄漏门禁，任何敏感域名/database_id/密钥残留直接阻断
  {
    const { fileCount, findings } = scanPublicRefWhitelist(REPO_ROOT, 'HEAD');
    if (findings.length > 0) {
      console.error(`✗ 公仓导出防泄漏门禁拦截（HEAD 共 ${findings.length} 处违规）：`);
      for (const item of findings) console.error(`  - ${item}`);
      process.exit(1);
    }
    console.log(`✓ 公仓导出防泄漏扫描通过（HEAD ${fileCount} 个白名单文件零敏感标识）`);
  }

  // public remote 已配置（CR-08-29-005：未配置时给可操作指引而非裸堆栈）
  if (
    !git('remote')
      .split('\n')
      .map((r) => r.trim())
      .includes(PUBLIC_REMOTE)
  ) {
    die(
      `remote "${PUBLIC_REMOTE}" 未配置——先 git remote add ${PUBLIC_REMOTE} https://github.com/AoharuCat/Closure.git`,
    );
  }

  // 交互确认可读（CR-08-29-005：非 TTY 无 --yes 会挂在 readFileSync(0)）
  if (!yes && !dryRun && !process.stdin.isTTY)
    die('非交互环境（stdin 非 TTY）——确认门需要 TTY；无人值守请加 --yes');

  // ── 1. 残留自检（CR-08-29-004：上次异常中止可能留下 worktree/分支，直接撞裸崩）──
  git('worktree', 'prune');
  if (git('branch', '--list', BRANCH) !== '') {
    console.warn(`⚠ 清理上次运行残留的 ${BRANCH} 分支`);
    git('branch', '-D', BRANCH);
  }

  console.log('· fetch public …');
  git('fetch', PUBLIC_REMOTE, 'main');

  // ── 2. 公仓领先守门（CR-08-29-002：外部 PR 合入 public 后未 merge 进 dev 时，
  //      其新文件会落入 delete 集被本脚本静默抹除——这是双仓模型最危险通路）──
  const ahead = git('rev-list', '--count', `HEAD..${PUBLIC_REF}`);
  if (Number(ahead) > 0) {
    die(
      `public/main 有 ${ahead} 个 dev 不含的 commit（外部贡献未吸收）——先人工：git merge ${PUBLIC_REF} 处理后再同步；跳过此门同步会删掉外部贡献的新文件`,
    );
  }

  // ── 3. 两树文件集与 blob 哈希对比（单次 git ls-tree -r -z 批量提取，避免逐文件 spawn rev-parse）──
  const devBlobs = listTreeBlobsIn(REPO_ROOT, 'HEAD', wlPaths);
  const pubBlobs = listTreeBlobsIn(REPO_ROOT, PUBLIC_REF, wlPaths);

  const copySet = [];
  const deleteSet = [];
  for (const [f, devBlob] of devBlobs) {
    if (devBlob !== pubBlobs.get(f)) copySet.push(f);
  }
  for (const f of pubBlobs.keys()) if (!devBlobs.has(f)) deleteSet.push(f);

  if (copySet.length === 0 && deleteSet.length === 0) {
    console.log('✓ 已是最新（公栖路径零差异）——无需同步');
    process.exit(0);
  }

  copySet.sort();
  deleteSet.sort();
  console.log(`\n同步集：copy ${copySet.length} / delete ${deleteSet.length}`);
  if (deleteSet.length > 0) {
    console.log(`\n⚠️ delete 集（公仓将删除——逐条确认非外部贡献文件）：`);
    for (const f of deleteSet) console.log(`  - ${f}`);
  }
  const sample = copySet.slice(0, 40);
  if (copySet.length > 0) {
    console.log('\ncopy 集（截前 40）：');
    for (const f of sample) console.log(`  + ${f}`);
    if (copySet.length > sample.length) console.log(`  …另 ${copySet.length - sample.length} 项`);
  }

  if (dryRun) {
    console.log('\n（dry-run：未做任何改动）');
    process.exit(0);
  }

  // ── 4. worktree 应用 + 确认门 + 快照 commit + push ───────────────────────────
  const wt = path.join(os.tmpdir(), `closure-publish-${process.pid}`);
  rmSync(wt, { recursive: true, force: true });
  console.log(`\n· worktree ${wt} …`);
  git('worktree', 'add', '-b', BRANCH, wt, PUBLIC_REF);
  let aborted = false;
  try {
    // 4a. copy 集：单次 git cat-file --batch 流式按 HEAD blob SHA 落盘（文件级，无目录拷贝）
    await materializeBlobsBatch(REPO_ROOT, wt, copySet, devBlobs);
    // 4b. delete 集：只删清单算出的路径
    for (const f of deleteSet) {
      rmSync(path.join(wt, f), { force: true });
    }
    // 4c. 暂存并核对
    git('-C', wt, 'add', '-A');
    const staged = git('-C', wt, 'diff', '--cached', '--name-status', '-M');
    console.log('\n· 暂存变更：');
    console.log(staged);

    // 4d. 人肉过目门（中止走 flag，finally 统一清理后再 die——CR-08-29-004）
    if (!yes) {
      process.stdout.write('\n推上公仓 main？[y/N] ');
      const answer = readFileSync(0, 'utf8').trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') aborted = true;
    }

    if (!aborted) {
      const devHash = git('rev-parse', '--short', 'HEAD');
      // 临时 worktree 无 node_modules 且仅镜像已校验的 HEAD blob，跳过 .githooks/pre-commit 防缺包崩溃
      git('-C', wt, 'commit', '--no-verify', '-m', `sync: dev@${devHash}`);
      console.log(`\n· push ${PUBLIC_REMOTE} HEAD:main …`);
      git('-C', wt, 'push', PUBLIC_REMOTE, 'HEAD:main');

      // 4e. push 后把同步点 merge 回注 dev：外部贡献再进来时以 sync commit 为共同
      //     祖先做 3-way（根除 add/add 假冲突，嫁接演练实录）。冲突 = abort + 明确
      //     中止指示，绝不吞成功信号（CR-08-29-003）。
      try {
        git(
          'merge',
          PUBLIC_REF,
          '--no-edit',
          '-m',
          `merge: publish sync 回注（dev@${devHash} 已上公仓）`,
        );
        console.log('· sync commit 已回注 dev（后续外部 PR merge 将以它为共同祖先）');
      } catch {
        try {
          git('merge', '--abort');
        } catch {
          /* 无 mid-merge 态则忽略 */
        }
        die(
          `公仓同步已成功，但回注 merge 冲突已 abort（dev 未变）。请人工处理：git merge ${PUBLIC_REF}`,
        );
      }
    }
  } finally {
    // 清理失败不掩盖成功结果（CR-08-29-006）
    try {
      git('worktree', 'remove', '--force', wt);
      git('branch', '-D', BRANCH, '--quiet');
    } catch (e) {
      console.warn(
        `⚠ worktree/分支清理失败（不影响同步结果，下次运行会自检清理）：${String(e).slice(0, 200)}`,
      );
    }
  }
  if (aborted) die('已中止（worktree 与分支已清理）');

  // ── 5. 推后复验（不 refetch：push 已原地更新跟踪引用；refetch 会撞 GitHub 引用
  //      传播延迟吃到旧 main——首跑实录明明推成功却报残留）────────────────────────
  {
    const devBlobs2 = listTreeBlobsIn(REPO_ROOT, 'HEAD', wlPaths);
    const pubBlobs2 = listTreeBlobsIn(REPO_ROOT, PUBLIC_REF, wlPaths);
    let residue = 0;
    for (const [f, devBlob] of devBlobs2) {
      if (devBlob !== pubBlobs2.get(f)) residue++;
    }
    for (const f of pubBlobs2.keys()) if (!devBlobs2.has(f)) residue++;
    if (residue > 0) die(`推后复验仍有 ${residue} 项差异——人工检查 public/main 与清单`);
    console.log('✓ 同步完成且推后复验归零（幂等达成）');
  }
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isMainModule) {
  runCli().catch((err) => {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

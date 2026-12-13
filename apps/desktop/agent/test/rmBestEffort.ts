// 测试共享 helper：fs.rmSync best-effort 清理（R5 收敛，单源定义）。
// mirror 于 apps/desktop/client/shell/test/rmBestEffort.ts（两包孪生，改动两处同步）。
//
// 语义定谳（CR-001，08-29）：best-effort 全吞——Windows 句柄竞争下 CI 实录
// 重试 3 次仍不够，吞是实证语义（PRD R5 已按此定谳 08-29；非「带一次重试」）。
// force:true 已容忍路径不存在（existsSync 守卫冗余）。注意：清理目标若在仓库
// 工作树内（test-tmp-*），残留会污染 git status——此类目标与合法裸 rmSync 残留
// 的登记见 .trellis/tasks/08-29-ci-stopgap-proper-fixes/research/rm-residue-registry.md。
//
// Electron 44 junction 残留（2026-10-20 依赖现代化实测）：Electron 捆绑 node 的
// `rmSync(dir, {recursive:true})` 对目录内的 junction/目录符号链接**静默跳过**
// （不报错、留链接本身；Node 24 同形删净）——后续运行 symlinkSync 同名链接即
// EEXIST。故清理由内而外先以 rmdir 非跟随摘除全部链接项（仅删链接本身，目标
// 内容不动——比 rmSync-recursive 的跟随-删除目标语义更安全），再整树 rmSync。
//
// 形态说明：显式 import（非 setupFiles 全局 patch fs.rmSync——ESM 命名空间
// 绑定 patch 已被证明不可靠，该方案已废弃删除）。确需「失败必须红」的删除
// 语义时直接裸用 rmSync，不走本 helper。
import { lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';

function sweepLinks(target: string): void {
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch {
    return; // 不存在/读不动：交给最终 rmSync（force 容忍不存在）
  }
  for (const name of entries) {
    const child = path.join(target, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(child);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        if (process.platform === 'win32')
          rmdirSync(child); // junction/目录符号链接：只删链接本身
        else rmSync(child, { force: true });
      } catch {
        /* best-effort：句柄竞态；残余由最终 rmSync 兜底 */
      }
    } else if (st.isDirectory()) {
      sweepLinks(child);
    }
  }
}

export function rmBestEffort(dir: string): void {
  try {
    sweepLinks(dir);
  } catch {
    /* best-effort：预扫失败不阻断最终清理 */
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort：Windows 句柄竞态 EPERM，tmpdir 残留无害 */
  }
}

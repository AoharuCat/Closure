// 测试共享 helper：fs.rmSync best-effort 清理（单源定义）。
// mirror 于 apps/desktop/client/shell/test/rmBestEffort.ts（两包孪生，改动两处同步）。
//
// 语义：best-effort 吞错——Windows 句柄竞争下临时目录残留无害，不阻断测试收尾。
//
// Electron Windows junction 防穿透：Electron 捆绑 Node 的 `rmSync(dir, {recursive:true})`
// 在 Windows 上可能穿透未摘除的 NTFS junction/目录符号链接并删除目标目录内容。
// 故清理由内而外先以 rmdirSync/unlinkSync 非跟随摘除全部链接项（仅删链接本身，目标
// 内容不动）；若任一链接未能摘除则直接返回，绝不放行裸递归 rmSync。
//
// 形态说明：显式 import。确需「失败必须红」的删除语义时直接裸用 rmSync，不走本 helper。
import { lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';

function isEnoent(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT',
  );
}

function detachLink(linkPath: string): boolean {
  if (process.platform === 'win32') {
    try {
      rmdirSync(linkPath); // junction/目录符号链接：只删链接本身
      return true;
    } catch (err) {
      if (isEnoent(err)) return true;
    }
  }
  try {
    unlinkSync(linkPath);
    return true;
  } catch (err) {
    return isEnoent(err);
  }
}

function sweepLinks(target: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch (err) {
    return isEnoent(err); // 读不动时拒绝放行递归 rmSync，防止误穿透未摘除的 junction
  }
  let allDetached = true;
  for (const name of entries) {
    const child = path.join(target, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(child);
    } catch (err) {
      if (!isEnoent(err)) allDetached = false;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (!detachLink(child)) allDetached = false;
    } else if (st.isDirectory()) {
      if (!sweepLinks(child)) allDetached = false;
    }
  }
  return allDetached;
}

export function rmBestEffort(dir: string): void {
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(dir);
  } catch {
    return; // 不存在或不可读：不放行裸递归 rmSync
  }
  if (rootSt.isSymbolicLink()) {
    detachLink(dir);
    return;
  }
  if (rootSt.isDirectory() && !sweepLinks(dir)) {
    return; // 存在未摘除的 junction/symlink（如句柄占用）：宁可留 tmp 也不触发 Electron 45 穿透删目标
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort：Windows 句柄竞态 EPERM，tmpdir 残留无害 */
  }
}

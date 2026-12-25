import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * task2 S5（2026-10-21）：research-source 域观察适配器（qualified source-reader）。
 *
 * research lane 的 r<counter>-<sha8> 修订是 **activity 域内状态**（closure_research_domain_version_refs
 * 按 activity 分区，per-run 计数器——跨 activity 的 counter 不可比），因此本域的 sourceId 采用
 * `${activityId}/${sourceKey}` 编码（首个 `/` 切分；sourceKey 自身可含 `:`——契约 locator 语义，
 * 禁止对其再切分）。契约 SOURCE_DOMAIN_SOURCE_ID_MEANINGS 已同步窄注。
 *
 * 读法 = **detached 只读 SQLite 连接**（readonly + fileMustExist，不经 openClosurePiStorage——那是
 * OwnerFence 单写租约路径，属 native workbench_backend；只读打开不取租约、不 ensureHost、不 replay）。
 * 打开对象：优先 `<project>/.closure/runtime/pi-durable.sqlite`（仅当其缺席且历史 `runs.sqlite` 存在时只读回落）。
 *
 * 语义（诚实优先，mirror observeSourceLive 各域）：
 *  - activity 行不存在 → source-not-found（activity 未知）；
 *  - activity.project_path ≠ 本项目目录 → identity-mismatch（外来 work——research 活动不归本项目）；
 *  - 该 (activity, sourceKey) 无 version-ref 行 → source-not-found（从未 pin 过该源）；
 *  - 修订取 counter 最大的 r<counter>-<sha8>（同 activity 内 counter 单调——最大 = 最新签发；
 *    多 consumer_key 重复记录同源时同修订自然幂等）；
 *  - 行存在但全部不可解析 → read-failed（损坏账，不猜测）；
 *  - runs.sqlite / 表不存在 → read-failed（research 存储未建——诚实挂起，不伪造修订）。
 *
 * activity 的失败/取消**不**使已签发修订失效（r 修订是不可变签发事实，mirror world-generation 的
 * attempt-history 哲学：资格层呈现事实，完成态由消费侧按 product 域语义另行判定）。
 *
 * 范式判据（ADR-3）：纯 db 查询 + 机械 counter 比较，零语义判断。
 */
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '../db';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

/** research r 修订词法（researchLane 签发格式；解析仅取 counter，sha 段不解读）。 */
const RESEARCH_REVISION_PATTERN = /^r(\d+)-[0-9a-f]{8}$/;

export type ResearchSourceObservationResult =
  | { ok: true; revision: string }
  | {
      ok: false;
      errorKind: 'work-unregistered' | 'identity-mismatch' | 'read-failed' | 'source-not-found';
      message: string;
    };

/**
 * 活读一个 research 源的当前签发修订（activity 域内最新 r<counter>-<sha8>）。
 *
 * @param projectDir 项目目录（定位 `<project>/.closure/runtime/pi-durable.sqlite` + 外来 work 校验基准）。
 * @param sourceId  `${activityId}/${sourceKey}`（首个 `/` 切分；裸 sourceKey 跨 activity 不可比 →
 *                  identity-mismatch，按契约 sourceId 语义必须携带 activity 域）。
 */
export function observeResearchSourceRevision(
  projectDir: string,
  sourceId: string,
): ResearchSourceObservationResult {
  // 存储可读性先行（sourceObserver 挂起域语义：host 存储缺席 = read-failed，先于 per-source 身份
  // 判定——存储都没有本就无从验身份，且无存储环境下任意 sourceId 统一 read-failed 可分诊）。
  const runtimeDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime');
  const piDurablePath = path.join(runtimeDir, 'pi-durable.sqlite');
  const legacyRunsPath = path.join(runtimeDir, 'runs.sqlite');
  const dbPath = existsSync(piDurablePath)
    ? piDurablePath
    : existsSync(legacyRunsPath)
      ? legacyRunsPath
      : null;
  if (dbPath === null) {
    return {
      ok: false,
      errorKind: 'read-failed',
      message: `research durable store absent: ${piDurablePath}`,
    };
  }

  const separator = sourceId.indexOf('/');
  if (separator <= 0 || separator >= sourceId.length - 1) {
    return {
      ok: false,
      errorKind: 'identity-mismatch',
      message: `research-source sourceId must be '${'{activityId}'}/${'{sourceKey}'}' (activity-scoped version refs; bare sourceKey is ambiguous across activities): ${sourceId}`,
    };
  }
  const activityId = sourceId.slice(0, separator);
  const sourceKey = sourceId.slice(separator + 1);

  let db: Database.Database;
  try {
    db = openManagedSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    return {
      ok: false,
      errorKind: 'read-failed',
      message: `research runs store unopenable: ${String(error)}`,
    };
  }
  try {
    // CR-32（S5 review）：查询全程 catch → typed read-failed（本域契约 = 失败以 errorKind 呈现，
    // 不抛——detached 只读连接遇 SQLITE_BUSY（host 写租约并发）/ 损坏 / IO 错不得逃逸为裸
    // SqliteError 击穿 observeSourceLive 的「typed observation, never throws」冻结契约）。
    try {
      const table = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'closure_research_domain_version_refs'",
        )
        .get() as { name: string } | undefined;
      if (table === undefined) {
        return {
          ok: false,
          errorKind: 'read-failed',
          message: 'research version-refs table absent (research store not initialized)',
        };
      }
      const activity = db
        .prepare('SELECT project_path FROM closure_research_activities WHERE activity_id = ?')
        .get(activityId) as { project_path: string | null } | undefined;
      if (activity === undefined) {
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `research activity not recorded: ${activityId}`,
        };
      }
      // 外来 work 防线：activity 登记的 project_path 必须与被观察项目目录同源。CR-33（S5 review）：
      // 两侧都 resolve + win32 大小写不敏感（文件系统语义）+ 尾分隔符归一——单侧 resolve 的裸
      // 字符串等值会把本项目自己的 activity（大小写/分隔符变体）误诊为外来 work。
      if (normalizeFsPath(activity.project_path ?? '') !== normalizeFsPath(projectDir)) {
        return {
          ok: false,
          errorKind: 'identity-mismatch',
          message: `research activity ${activityId} belongs to another project lane (${activity.project_path ?? 'null'} vs ${path.resolve(projectDir)})`,
        };
      }
      const rows = db
        .prepare(
          "SELECT ref_revision FROM closure_research_domain_version_refs WHERE activity_id = ? AND ref_kind = 'source' AND ref_key = ?",
        )
        .all(activityId, sourceKey) as Array<{ ref_revision: string }>;
      if (rows.length === 0) {
        return {
          ok: false,
          errorKind: 'source-not-found',
          message: `research source never pinned in activity ${activityId}: ${sourceKey}`,
        };
      }
      let bestCounter = -1;
      let bestRevision = '';
      let parseable = 0;
      for (const row of rows) {
        const match = RESEARCH_REVISION_PATTERN.exec(row.ref_revision);
        if (match === null) continue;
        parseable += 1;
        const counter = Number.parseInt(match[1]!, 10);
        // CR-34（S5 review）：同 counter 平手（多写者/坏账残行）按 ref_revision 字典序决胜——
        // 读序无关的确定性选择，否则「最新修订」随任意行序漂移。
        if (counter > bestCounter || (counter === bestCounter && row.ref_revision > bestRevision)) {
          bestCounter = counter;
          bestRevision = row.ref_revision;
        }
      }
      if (parseable === 0) {
        return {
          ok: false,
          errorKind: 'read-failed',
          message: `recorded research revisions not parseable as r<counter>-<sha8> (corrupted ledger): ${sourceKey}`,
        };
      }
      return { ok: true, revision: bestRevision };
    } catch (error) {
      return {
        ok: false,
        errorKind: 'read-failed',
        message: `research runs store query failed: ${String(error)}`,
      };
    }
  } finally {
    db.close();
  }
}

/** CR-33：路径同源判定基准——两侧 resolve + realpath（存在时消 symlink/junction 别名，读取失败回退
 *  resolve 结果——路径可能在观测间隙被移动/删除，同源判定不该因此整体失败）+ win32 大小写归一
 *  （POSIX 保持大小写敏感）。 */
function normalizeFsPath(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // 目标当前不可达：以 resolve 结果为准（两侧同规则，判定仍对称）。
  }
  return foldPathForDenyOrKey(resolved);
}

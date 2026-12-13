import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  closeAllDbs,
  closeDb,
  getSessionIndexHealth,
  listSessions,
  loadSessionMeta,
  persistSession,
} from '../src/agent/persistence';
import {
  createSession,
  evictSession,
  getSessionCapabilityMode,
  loadSession,
  sessionExistsOnDisk,
  updateSessionBehaviorMode,
} from '../src/agent/session';
import type { SessionState } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const Database = req('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function makeSession(
  projectPath: string,
  id: string,
  titleText: string,
  updatedAt = Date.now(),
): SessionState {
  return {
    id,
    agentName: 'writer',
    projectPath,
    status: 'idle',
    children: [],
    createdAt: updatedAt - 1000,
    updatedAt,
    messages: [
      {
        id: `m-${id}`,
        role: 'user',
        content: titleText,
        timestamp: updatedAt,
      },
    ],
  };
}

describe.skipIf(!sqliteUsable)(
  'agent/persistence — per-project SessionIndexHandle isolation (M-P0-08)',
  () => {
    let tmpRoot = '';
    let corruptProj = '';
    let healthyProj = '';

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-agent-persist-iso-'));
      corruptProj = path.join(tmpRoot, 'proj-corrupt');
      healthyProj = path.join(tmpRoot, 'proj-healthy');
      mkdirSync(path.join(corruptProj, WORKSPACE_DIRECTORY_NAME, 'sessions'), { recursive: true });
      mkdirSync(path.join(healthyProj, WORKSPACE_DIRECTORY_NAME, 'sessions'), { recursive: true });
    });

    afterEach(() => {
      closeAllDbs();
      rmBestEffort(tmpRoot);
    });

    it('isolates a corrupt project index.db without poisoning sibling projects and falls back to JSONL/meta in listSessions', () => {
      // 1. Seed a corrupt SQLite file + valid .meta.json/.jsonl in corruptProj
      writeFileSync(
        path.join(corruptProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db'),
        Buffer.from('NOT-A-VALID-SQLITE-HEADER-CORRUPT-BYTES'),
      );
      const corruptSession = makeSession(
        corruptProj,
        'sess-corrupt-1',
        '保留在 JSONL 中的老对话',
        2000,
      );
      writeFileSync(
        path.join(corruptProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'sess-corrupt-1.meta.json'),
        JSON.stringify({
          id: corruptSession.id,
          agentName: corruptSession.agentName,
          projectPath: corruptProj,
          status: 'idle',
          children: [],
          createdAt: 1000,
          updatedAt: 2000,
        }),
        'utf8',
      );
      writeFileSync(
        path.join(corruptProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'sess-corrupt-1.jsonl'),
        `${JSON.stringify(corruptSession.messages[0])}\n`,
        'utf8',
      );

      // 2. Listing corruptProj degrades ONLY corruptProj to corrupt/JSONL fallback — NEVER returns empty []!
      const fallbackList = listSessions(corruptProj);
      expect(fallbackList).toHaveLength(1);
      expect(fallbackList[0]?.id).toBe('sess-corrupt-1');
      expect(fallbackList[0]?.updatedAt).toBe(2000);
      expect(getSessionIndexHealth(corruptProj).health).toBe('corrupt');

      // 3. Sibling project MUST remain 100% healthy on SQLite (global Database ctor was NEVER nulled!)
      const healthySession = makeSession(
        healthyProj,
        'sess-healthy-1',
        '正常项目的 SQLite 会话',
        3000,
      );
      persistSession(healthySession, '正常项目标题');

      expect(getSessionIndexHealth(healthyProj).health).toBe('healthy');
      expect(
        existsSync(path.join(healthyProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db')),
      ).toBe(true);

      const healthyList = listSessions(healthyProj);
      expect(healthyList).toHaveLength(1);
      expect(healthyList[0]?.id).toBe('sess-healthy-1');
      expect(healthyList[0]?.title).toBe('正常项目标题');
    });

    it('falls back to JSONL/meta when an already-open SQLite query fails and checkpoints WAL on closeAllDbs', async () => {
      const s1 = makeSession(healthyProj, 'sess-qfail-1', '第一条对话', 5000);
      persistSession(s1, '第一条对话');
      expect(listSessions(healthyProj).map((s) => s.id)).toEqual(['sess-qfail-1']);

      // Drop the sessions table behind the scenes on a separate connection to force a query error
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);
      const Database = req('better-sqlite3');
      const dbPath = path.join(healthyProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db');
      const saboteur = new Database(dbPath);
      saboteur.exec('DROP TABLE sessions');
      saboteur.close();

      // listSessions MUST fall back to .meta.json/.jsonl instead of returning []
      const recovered = listSessions(healthyProj);
      expect(recovered.map((s) => s.id)).toEqual(['sess-qfail-1']);
      expect(getSessionIndexHealth(healthyProj).health).toBe('degraded-jsonl');

      // closeDb / closeAllDbs succeed cleanly with WAL truncate
      closeDb(healthyProj);
      expect(() => closeAllDbs()).not.toThrow();
    });

    it('CR-wave-b-7：不同斜杠/大小写拼写共享唯一 sessionHandles 规范键，无法绕过熔断开双句柄', () => {
      writeFileSync(
        path.join(corruptProj, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db'),
        Buffer.from('NOT-A-VALID-SQLITE-HEADER-CORRUPT-BYTES'),
      );
      const s = makeSession(corruptProj, 'sess-win-norm', '规范键测试', 4000);
      persistSession(s, '规范键测试');
      expect(getSessionIndexHealth(corruptProj).health).toBe('corrupt');
      const attemptsAfterFirst = getSessionIndexHealth(corruptProj).failedAttempts;
      expect(attemptsAfterFirst).toBeGreaterThanOrEqual(1);

      const slashVariant = corruptProj.replace(/\\/g, '/');
      const caseVariant =
        process.platform === 'win32'
          ? slashVariant
              .replace(
                /^([a-zA-Z]):/,
                (_, d: string) => `${d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()}:`,
              )
              .toUpperCase()
          : slashVariant;

      expect(getSessionIndexHealth(slashVariant).health).toBe('corrupt');
      expect(getSessionIndexHealth(caseVariant).health).toBe('corrupt');

      // 通过异构拼写再次读/写必须命中同一已熔断 handle，不得递增失败次数或重开第二句柄
      const listed = listSessions(caseVariant);
      expect(listed.map((item) => item.id)).toContain('sess-win-norm');
      expect(getSessionIndexHealth(corruptProj).failedAttempts).toBe(attemptsAfterFirst);
      expect(getSessionIndexHealth(caseVariant).failedAttempts).toBe(attemptsAfterFirst);

      closeDb(caseVariant);
      expect(getSessionIndexHealth(corruptProj).failedAttempts).toBe(0);
    });

    it('CR-wave-b-4：loadSession 内存缓存命中执行跨项目隔离校验，且 readonly capabilityMode 跨淘汰/重载单调不升权', () => {
      const sessId = 'sess-cr-b4-readonly';
      const created = createSession({
        id: sessId,
        agentName: 'writer',
        projectPath: healthyProj,
        permissionMode: 'readonly',
        behaviorMode: 'normal',
      });
      expect(created.permissionMode).toBe('discussion');
      expect(created.behaviorMode).toBe('discuss');
      expect(created.capabilityMode).toBe('readonly');
      expect(getSessionCapabilityMode(sessId)).toBe('readonly');

      // 1. 内存缓存命中路径：跨项目读取必须被拒（不得返回 healthyProj 的活跃会话）
      expect(loadSession(sessId, corruptProj)).toBeUndefined();
      expect(sessionExistsOnDisk(corruptProj, sessId)).toBe(false);
      expect(loadSession(sessId, healthyProj)?.id).toBe(sessId);

      // 2. .meta.json 必须持久化 capabilityMode: 'readonly'
      const meta = loadSessionMeta(healthyProj, sessId);
      expect(meta?.capabilityMode).toBe('readonly');

      // 3. 模拟 LRU 淘汰 / 应用重启：驱逐内存缓存后从盘恢复，只读态绝不退化为 'discuss'
      evictSession(sessId);
      const reloaded = loadSession(sessId, healthyProj);
      expect(reloaded).toBeDefined();
      expect(reloaded?.capabilityMode).toBe('readonly');
      expect(getSessionCapabilityMode(sessId)).toBe('readonly');

      // 4. 尝试切换 behaviorMode='normal' 绝不可升权为 'interactive'
      updateSessionBehaviorMode(sessId, 'normal');
      expect(reloaded?.behaviorMode).toBe('discuss');
      expect(reloaded?.capabilityMode).toBe('readonly');
      expect(getSessionCapabilityMode(sessId)).toBe('readonly');
      expect(loadSessionMeta(healthyProj, sessId)?.capabilityMode).toBe('readonly');

      evictSession(sessId);
    });
  },
);

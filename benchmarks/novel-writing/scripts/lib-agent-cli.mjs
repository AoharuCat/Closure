/**
 * Process execution, Windows tree-kill timeout handling, and stream-json
 * token/metadata extraction helpers for run-coding-agent.mjs.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

function readNum(usage, ...keys) {
  for (const k of keys) {
    if (usage[k] !== undefined && usage[k] !== null && Number.isFinite(Number(usage[k]))) {
      return Number(usage[k]);
    }
  }
  return null;
}

const addNullable = (a, b) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

export function extractStreamMeta(rawLines) {
  let conversationId = null;
  let resultUsage = null;
  const stepUsages = [];
  const textParts = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const cid =
      obj.conversationId ||
      obj.conversation_id ||
      obj.sessionId ||
      obj.session_id ||
      obj.metadata?.conversationId ||
      obj.metadata?.sessionId;
    if (typeof cid === 'string' && cid.length > 0) conversationId = cid;

    const usage = obj.usage || obj.stats?.usage || obj.message?.usage;
    if (usage && typeof usage === 'object') {
      const entry = {
        input: readNum(usage, 'inputTokens', 'input_tokens', 'prompt_tokens'),
        output: readNum(usage, 'outputTokens', 'output_tokens', 'completion_tokens'),
        cacheRead: readNum(
          usage,
          'cacheReadTokens',
          'cachedTokens',
          'cached_tokens',
          'cache_read_input_tokens',
        ),
        cacheWrite: readNum(usage, 'cacheWriteTokens', 'cache_creation_input_tokens'),
      };
      if (obj.type === 'result' || obj.stats?.usage) resultUsage = entry;
      else stepUsages.push(entry);
    }
    const txt = obj.text || obj.delta?.text || obj.result || obj.message?.text;
    if (typeof txt === 'string' && txt.length > 0) textParts.push(txt);
  }

  let tokens = {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    cacheStatus: 'unavailable',
  };
  if (resultUsage) {
    tokens = {
      ...resultUsage,
      cacheStatus:
        resultUsage.cacheRead !== null || resultUsage.cacheWrite !== null
          ? 'reported'
          : 'unavailable',
    };
  } else if (stepUsages.length > 0) {
    const sum = stepUsages.reduce(
      (acc, u) => ({
        input: addNullable(acc.input, u.input),
        output: addNullable(acc.output, u.output),
        cacheRead: addNullable(acc.cacheRead, u.cacheRead),
        cacheWrite: addNullable(acc.cacheWrite, u.cacheWrite),
      }),
      { input: null, output: null, cacheRead: null, cacheWrite: null },
    );
    tokens = {
      ...sum,
      cacheStatus: sum.cacheRead !== null || sum.cacheWrite !== null ? 'reported' : 'unavailable',
    };
  }
  const combined = textParts.join('').replace(/\s+/g, ' ').trim();
  return {
    conversationId,
    tokens,
    llmCalls: stepUsages.length > 0 ? stepUsages.length : 1,
    responseSummary: combined.length <= 240 ? combined : `${combined.slice(0, 237)}...`,
  };
}

export function mergeTokenTotals(prev, next) {
  const add = (a, b) => (a === null || b === null ? (a ?? b) : a + b);
  return {
    input: add(prev.input, next.input),
    output: add(prev.output, next.output),
    cacheRead: add(prev.cacheRead, next.cacheRead),
    cacheWrite: add(prev.cacheWrite, next.cacheWrite),
    cacheStatus:
      prev.cacheStatus === 'reported' || next.cacheStatus === 'reported'
        ? 'reported'
        : 'unavailable',
  };
}

export function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      try {
        child.kill();
      } catch {
        /* noop */
      }
    });
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* noop */
  }
}

export function runAgyTurn({ argv, cwd, rawCliPath, timeoutMs }) {
  const bin = process.env.AGY_BIN || 'agy';
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const rawLines = [];
    let stderrBuf = '';
    let settled = false;
    const outStream = fs.createWriteStream(rawCliPath, { flags: 'a', encoding: 'utf8' });
    outStream.on('error', () => {});
    const child = spawn(bin, argv, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.stdout?.removeAllListeners('data');
      killProcessTree(child);
      outStream.end(() => reject(new Error(`agy turn timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    let lineRemainder = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled || outStream.writableEnded) return;
      outStream.write(chunk);
      lineRemainder += chunk;
      const parts = lineRemainder.split(/\r?\n/);
      lineRemainder = parts.pop() ?? '';
      for (const line of parts) rawLines.push(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      child.stdout?.removeAllListeners('data');
      outStream.end(() => {
        reject(new Error(`Failed to spawn ${bin}: ${err.message}`));
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (lineRemainder.trim()) rawLines.push(lineRemainder);
      outStream.end(() => {
        if (code !== 0) {
          reject(new Error(`agy exited with code ${code}: ${stderrBuf.trim().slice(0, 400)}`));
          return;
        }
        resolve({ durationMs: Date.now() - started, rawLines });
      });
    });
  });
}

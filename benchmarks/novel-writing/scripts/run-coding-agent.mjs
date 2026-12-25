#!/usr/bin/env node
/**
 * Independent coding-agent benchmark runner (zero Closure runtime imports).
 * Strictly extracts verbatim fenced prompts from director-script.md and records
 * protocol.md-compliant cost-ledger.json and interaction-log.jsonl artifacts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractStreamMeta, mergeTokenTotals, runAgyTurn } from './lib-agent-cli.mjs';
import { pad2, readJsonOptional } from './lib-common.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = path.resolve(SCRIPT_DIR, '..');

function parseArgs(argv) {
  const opts = {
    effort: 'high',
    chapters: 10,
    outRoot: path.join(BENCH_ROOT, 'runs'),
    dryRun: false,
    resumeFrom: null,
    timeoutMs: 900_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for flag ${arg}`);
      return argv[i];
    };
    if (arg === '--track') opts.track = next();
    else if (arg === '--baseline') opts.baseline = next();
    else if (arg === '--run-id') opts.runId = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--effort') opts.effort = next();
    else if (arg === '--chapters') opts.chapters = Number.parseInt(next(), 10);
    else if (arg === '--out-root') opts.outRoot = path.resolve(next());
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--resume-from') opts.resumeFrom = next();
    else if (arg === '--seed-file') opts.seedFile = path.resolve(next());
    else if (arg === '--director-file') opts.directorFile = path.resolve(next());
    else if (arg === '--template-file') opts.templateFile = path.resolve(next());
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(next());
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function validateOpts(opts) {
  if (!opts.track) throw new Error('Required flag missing: --track');
  if (opts.baseline !== 'natural' && opts.baseline !== 'engineered') {
    throw new Error('Required flag --baseline must be "natural" or "engineered"');
  }
  if (!opts.runId) throw new Error('Required flag missing: --run-id');
  if (!opts.model) throw new Error('Required flag missing: --model');
  if (!['high', 'xhigh', 'medium'].includes(opts.effort)) {
    throw new Error('Invalid --effort value (expected high|xhigh|medium)');
  }
  if (!Number.isInteger(opts.chapters) || opts.chapters < 1) {
    throw new Error('Invalid --chapters value (expected integer >= 1)');
  }
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) {
    throw new Error('Invalid --timeout-ms value (expected finite integer >= 1000)');
  }
}

function readRequiredFile(filePath, label) {
  if (!fs.existsSync(filePath)) throw new Error(`Missing ${label}: ${filePath}`);
  return fs.readFileSync(filePath, 'utf8');
}

function extractSectionFencedBlock(normalized, headingRe, label) {
  const m = headingRe.exec(normalized);
  if (!m) throw new Error(`director-script.md missing required section: ${label}`);
  const rest = normalized.slice(m.index + m[0].length);
  const nextH2 = /^##\s+/m.exec(rest);
  const sectionBody = nextH2 ? rest.slice(0, nextH2.index) : rest;
  const fenced = /```[^\n]*\n([\s\S]*?)```/.exec(sectionBody);
  if (!fenced || !fenced[1].trim()) {
    throw new Error(`director-script.md section "${label}" missing fenced code block prompt`);
  }
  return fenced[1].trim();
}

function parseDirectorSections(raw) {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return {
    seedPrompt: extractSectionFencedBlock(normalized, /^##\s*1\.\s+.*$/m, '§1 开书统一首轮指令'),
    chapterTemplate: extractSectionFencedBlock(
      normalized,
      /^##\s*3\.\s+.*$/m,
      '§3 逐章推进中性口令',
    ),
    after5: extractSectionFencedBlock(
      normalized,
      /^##\s*(?:\d+\.\s*)?(?:after\s*chapter\s*5|第\s*5\s*章后).*$/im,
      '第 5 章后导演指令',
    ),
    after7: extractSectionFencedBlock(
      normalized,
      /^##\s*(?:\d+\.\s*)?(?:after\s*chapter\s*7|第\s*7\s*章后).*$/im,
      '第 7 章后导演指令',
    ),
  };
}

function formatChapterPrompt(template, chapterNum) {
  if (/第\s*N\s*章/.test(template)) return template.replace(/第\s*N\s*章/g, `第 ${chapterNum} 章`);
  return `【第 ${chapterNum} 章】\n${template}`;
}

function buildTurns({ sections, chapters }) {
  const turns = [{ turn: 0, phase: 'seed', targetChapter: null, prompt: sections.seedPrompt }];
  let idx = 1;
  const pushChapter = (ch) => {
    turns.push({
      turn: idx++,
      phase: 'write_chapter',
      targetChapter: ch,
      prompt: formatChapterPrompt(sections.chapterTemplate, ch),
    });
  };
  for (let ch = 1; ch <= Math.min(5, chapters); ch += 1) pushChapter(ch);
  if (chapters > 5) {
    turns.push({
      turn: idx++,
      phase: 'director_ch05',
      targetChapter: null,
      prompt: sections.after5,
    });
    for (let ch = 6; ch <= Math.min(7, chapters); ch += 1) pushChapter(ch);
  }
  if (chapters > 7) {
    turns.push({
      turn: idx++,
      phase: 'director_ch07',
      targetChapter: null,
      prompt: sections.after7,
    });
    for (let ch = 8; ch <= chapters; ch += 1) pushChapter(ch);
  }
  return turns;
}

function filterResumeTurns(allTurns, resumeFrom, completedTurns) {
  if (resumeFrom !== null) {
    if (/^\d+$/.test(resumeFrom)) {
      const target = Number.parseInt(resumeFrom, 10);
      return allTurns.filter((t) => t.turn >= target);
    }
    const chMatch = /^ch(\d+)$/i.exec(resumeFrom);
    if (chMatch) {
      const ch = Number.parseInt(chMatch[1], 10);
      const startIdx = allTurns.findIndex(
        (t) => t.phase === 'write_chapter' && t.targetChapter === ch,
      );
      if (startIdx === -1) throw new Error(`Cannot find chapter for --resume-from ${resumeFrom}`);
      return allTurns.slice(startIdx);
    }
    const phaseIdx = allTurns.findIndex((t) => t.phase === resumeFrom);
    if (phaseIdx === -1) {
      throw new Error(
        `Invalid --resume-from "${resumeFrom}" (expected turn index, chXX, or phase)`,
      );
    }
    return allTurns.slice(phaseIdx);
  }
  if (completedTurns.length === 0) return allTurns;
  const done = new Set(completedTurns);
  return allTurns.filter((t) => !done.has(t.turn));
}

function buildAgyArgv({ prompt, model, effort, logPath, conversationId, isSubsequent }) {
  const argv = [
    '--print',
    prompt,
    '--model',
    model,
    '--effort',
    effort,
    '--mode',
    'auto',
    '--output-format',
    'stream-json',
    '--log-file',
    logPath,
  ];
  if (isSubsequent) argv.push('--resume', conversationId || '<conversation-id-from-turn-0>');
  return argv;
}

function syncWorkspaceArtifacts(workspaceDir, groupDir, chapters) {
  const srcChapters = path.join(workspaceDir, 'chapters');
  const dstChapters = path.join(groupDir, 'chapters');
  fs.mkdirSync(dstChapters, { recursive: true });
  if (fs.existsSync(srcChapters)) {
    for (let ch = 1; ch <= chapters; ch += 1) {
      const name = `ch${pad2(ch)}.md`;
      const src = path.join(srcChapters, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dstChapters, name));
    }
  }
  const srcChars = path.join(workspaceDir, 'characters.json');
  if (fs.existsSync(srcChars)) fs.copyFileSync(srcChars, path.join(groupDir, 'characters.json'));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node run-coding-agent.mjs --track <id> --baseline <natural|engineered> --run-id <id> --model <modelId> [--effort high|xhigh|medium] [--chapters 10] [--out-root <dir>] [--dry-run] [--resume-from <turn|chXX|phase>] [--timeout-ms 900000]\n',
    );
    return;
  }
  validateOpts(opts);

  const trackDir = path.join(BENCH_ROOT, 'tracks', opts.track);
  const seedPath = opts.seedFile || path.join(trackDir, 'seed.md');
  const directorPath = opts.directorFile || path.join(trackDir, 'director-script.md');
  const templatePath =
    opts.templateFile ||
    path.join(BENCH_ROOT, 'baselines', 'engineered-agent', 'WRITING_AGENTS.md');

  readRequiredFile(seedPath, 'seed file');
  const sections = parseDirectorSections(readRequiredFile(directorPath, 'director script'));

  const groupId = `baseline-${opts.baseline}`;
  const groupDir = path.join(opts.outRoot, opts.runId, opts.track, groupId);
  const workspaceDir = path.join(groupDir, 'workspace');
  const chaptersDir = path.join(groupDir, 'chapters');
  const logPath = path.join(groupDir, 'agy-cli.log');
  const rawCliPath = path.join(groupDir, 'raw-cli.ndjson');
  const statePath = path.join(groupDir, 'run-state.json');
  const interactionPath = path.join(groupDir, 'interaction-log.jsonl');
  const ledgerPath = path.join(groupDir, 'cost-ledger.json');

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(chaptersDir, { recursive: true });

  let templateCopied = false;
  if (opts.baseline === 'engineered') {
    if (fs.existsSync(templatePath)) {
      fs.copyFileSync(templatePath, path.join(workspaceDir, 'AGENTS.md'));
      templateCopied = true;
    } else if (!opts.dryRun) {
      throw new Error(`Missing engineered baseline template: ${templatePath}`);
    }
  }

  const state = readJsonOptional(statePath, {
    runId: opts.runId,
    track: opts.track,
    groupId,
    conversationId: null,
    completedTurns: [],
    seq: 0,
  });
  const allTurns = buildTurns({ sections, chapters: opts.chapters });
  const turns = filterResumeTurns(allTurns, opts.resumeFrom, state.completedTurns);

  if (opts.dryRun) {
    const plan = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      dryRun: true,
      runId: opts.runId,
      track: opts.track,
      baseline: opts.baseline,
      groupId,
      outRoot: opts.outRoot,
      model: opts.model,
      effort: opts.effort,
      chapters: opts.chapters,
      resumeFrom: opts.resumeFrom,
      workspaceDir,
      templateCopied,
      turns: turns.map((t, idx) => ({
        turn: t.turn,
        phase: t.phase,
        targetChapter: t.targetChapter,
        argv: buildAgyArgv({
          prompt: t.prompt,
          model: opts.model,
          effort: opts.effort,
          logPath,
          conversationId: '<conversation-id-from-turn-0>',
          isSubsequent: idx > 0 || t.turn > 0,
        }),
        promptChars: t.prompt.length,
        prompt: t.prompt,
      })),
    };
    const planPath = path.join(groupDir, 'dry-run-plan.json');
    fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `[dry-run] ${groupId} | turns=${plan.turns.length} | templateCopied=${templateCopied} | plan=${planPath}\n`,
    );
    return;
  }

  const ledger = readJsonOptional(ledgerPath, {
    groupId,
    trackId: opts.track,
    baseModel: {
      provider: 'antigravity',
      modelId: opts.model,
      effort: opts.effort,
      note: '控制变量基准模型，非官方推荐声明',
    },
    startedAt: new Date().toISOString(),
    finishedAt: null,
    wallClockSeconds: 0,
    turns: 0,
    llmCalls: 0,
    retries: 0,
    tokens: {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      cacheStatus: 'unavailable',
    },
    estimatedCostUsd: null,
    costNote: '未返回真实单价时填 null，严禁伪造 0',
  });

  for (const t of turns) {
    const isSubsequent = Boolean(state.conversationId) || t.turn > 0;
    if (isSubsequent && !state.conversationId) {
      throw new Error(
        `Cannot resume turn ${t.turn} (${t.phase}): missing conversationId in ${statePath}`,
      );
    }
    const argv = buildAgyArgv({
      prompt: t.prompt,
      model: opts.model,
      effort: opts.effort,
      logPath,
      conversationId: state.conversationId,
      isSubsequent,
    });
    process.stdout.write(`[run] ${groupId} turn=${t.turn} phase=${t.phase} starting...\n`);
    const result = await runAgyTurn({
      argv,
      cwd: workspaceDir,
      rawCliPath,
      timeoutMs: opts.timeoutMs,
    });
    const meta = extractStreamMeta(result.rawLines);
    if (meta.conversationId) state.conversationId = meta.conversationId;
    if (!state.completedTurns.includes(t.turn)) state.completedTurns.push(t.turn);
    state.seq = (state.seq ?? 0) + 1;
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

    const logEntry = {
      seq: state.seq,
      ts: new Date().toISOString(),
      phase: t.phase,
      role: 'author_proxy',
      targetChapter: t.targetChapter,
      content: t.prompt,
      choicePolicy: null,
      screenshot: null,
      responseSummary: meta.responseSummary,
      durationMs: result.durationMs,
    };
    fs.appendFileSync(interactionPath, `${JSON.stringify(logEntry)}\n`, 'utf8');

    ledger.finishedAt = new Date().toISOString();
    ledger.wallClockSeconds = Number(
      (ledger.wallClockSeconds + result.durationMs / 1000).toFixed(2),
    );
    ledger.turns += 1;
    ledger.llmCalls += meta.llmCalls;
    ledger.tokens = mergeTokenTotals(ledger.tokens, meta.tokens);
    fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    syncWorkspaceArtifacts(workspaceDir, groupDir, opts.chapters);
    process.stdout.write(
      `[done] ${groupId} turn=${t.turn} phase=${t.phase} durationMs=${result.durationMs}\n`,
    );
  }
}

main().catch((err) => {
  process.stderr.write(`[error] ${err.message}\n`);
  process.exit(1);
});

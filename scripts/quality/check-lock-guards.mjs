#!/usr/bin/env node
/**
 * Static AST & single-source lock integrity guardrails:
 * 1. `lock-explicit-actor-required`: every `prepareAuthorDomainField(...)` call (including
 *    local import/variable aliases) must pass an explicit 4th object-literal argument containing
 *    an `actor` property.
 * 2. `no-unregistered-project-edit-lock-code`: every `project-edit/*lock*` error code emitted
 *    by production source (including cross-interpolation templates and `requireDomain` ternary
 *    branches) must be registered in `PROJECT_EDIT_LOCK_ERROR_CODES`.
 * 3. `no-new-parallel-lock-mechanism`: blocks new parallel lock / mutex / semaphore / lease
 *    mechanisms (top-level/exported AST declarations, lock-queue Maps, and standalone lock files)
 *    outside `CANONICAL_LOCK_ANCHORS`, tracked via shrink-only `lock-guards-baseline.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);

export const LOCK_ERROR_REGISTRY_REL =
  'packages/shared-contracts/src/contracts/creativeFields/projectEditLockErrors.ts';
export const DEFAULT_LOCK_BASELINE_REL = 'scripts/quality/lock-guards-baseline.json';
const LOCK_BASELINE_SCHEMA = 'closure.lock-guards-baseline.v1';
export const PARALLEL_LOCK_RULE = 'no-new-parallel-lock-mechanism';
export const PARALLEL_LOCK_REMEDIATION =
  'Reuse canonical lock mechanism instead of stacking a parallel lock; consolidate or remove old lock first.';

/** Single-source authoritative lock anchors exempted from Rule 3. */
const CANONICAL_LOCK_ANCHORS = new Set([
  'packages/storage-engine/src/fs/projectWriteLock.ts',
  'packages/shell-core/src/core/writeLockHooks.ts',
  'apps/desktop/client/shell/main/ipc/agentIpc/runLeaseRegistry.ts',
  LOCK_ERROR_REGISTRY_REL,
  'packages/shared-contracts/src/contracts/creativeFields/assetCardLockGuard.ts',
  'packages/shared-contracts/src/contracts/setting-md-section-lock.ts',
]);

const CANONICAL_PROJECT_LOCK_EXPORTS = new Set([
  'withProjectLock',
  'runWithinProjectLock',
  'withRestoreProjectLock',
  'assertProjectLockHeld',
  'isProjectLockHeld',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'coverage',
  '.turbo',
  '.git',
  'tmp-profiles',
]);

const PROJECT_EDIT_LOCK_CODE_RE = /project-edit\/([a-z0-9_-]*lock[a-z0-9_-]*)/gi;
const LOCK_WORD_SET = new Set([
  'lock',
  'locks',
  'mutex',
  'mutexes',
  'semaphore',
  'semaphores',
  'lease',
  'leases',
]);
const LOCK_MECH_SYMBOL_RE =
  /^(?:create|acquire|with|make|new|reclaim|tryReclaim|write|verifyOrRenew|runUnder|runWith)?[A-Za-z0-9_]*(?:Lock|Locks|Mutex|Mutexes|Semaphore|Semaphores|Lease|Leases)(?:Manager|Registry|Guard|Coordinator|Chains?|Queues?|Map|Table|Tails?)?$/;
const LOWER_LOCK_MAP_RE =
  /^(?:lock|locks|mutex|mutexes|semaphore|semaphores|lease|leases)(?:Manager|Registry|Guard|Coordinator|Chains?|Queues?|Maps?|Table|Tails?|Pool|Slots?|Set|ByKey)?$/;
const LOWER_LOCK_FN_RE =
  /^(?:lock|mutex|semaphore|lease)(?:Manager|Registry|Guard|Coordinator|Chains?|Queues?|Pool|Project|File|Doc|Document|Chapter|Session|Store|Db|Dir|Path|Resource|Slot|Run|Mirror|Entry|Item|Record|Target|Key|ByKey|Async|Acquire)?$/;
const LOCK_IGNORE_PREFIX_RE =
  /^(?:is|has|format|parse|read|resolve|can|get|set|clear|delete|remove|list|find|check|assert|validate|normalize|serialize|deserialize|render|build|apply|toggle|update|describe|compute|count|filter|map|use|release|inspect|install|LOCK_)/;
const LOCK_IGNORE_SUFFIX_RE =
  /(?:Props|Error|Errors|Options|Config|Result|State|Banner|Card|Bar|Toolbar|Control|Hook|Panel|Modal|Drawer|Button|Dialog|Icon|Popover|Strip|Badge|UnderLock)$/;
const LOWER_LOCK_IGNORE_SUFFIX_RE =
  /(?:Seq|Count|Status|Label|Text|Hint|Reason|Scope|Mode|Version|Ms|At|Timer|Flag|Key|Keys|Id|Ids)$/;
const LOCK_UI_FILE_SUFFIX_RE =
  /(?:Banner|Toolbar|Card|Bar|Control|Panel|Modal|Drawer|Button|Dialog|Icon|Popover|Strip|Badge)$/;
const LOCK_QUEUE_MAP_CTORS = new Set(['Map', 'WeakMap', 'Set']);

function isTestPath(relPath) {
  return (
    /(?:^|\/)(?:test|tests|__tests__)\//.test(relPath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath)
  );
}

function getPropertyNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(expr) {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function splitIdentifierWords(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function containsLockWord(name) {
  return splitIdentifierWords(name).some((w) => LOCK_WORD_SET.has(w));
}

function isStandaloneLockBasename(baseName) {
  const stem = baseName.replace(/\.[cm]?tsx?$/, '');
  if (LOCK_UI_FILE_SUFFIX_RE.test(stem)) return false;
  return containsLockWord(stem);
}

function lockFingerprint(rule, relPath, symbol) {
  return `${rule}::${relPath.replace(/\\/g, '/')}::${symbol}`;
}

/**
 * Parse `PROJECT_EDIT_LOCK_ERROR_CODES` from the single-source registry file via TS AST.
 */
export function loadRegisteredProjectEditLockCodes(rootDir) {
  const abs = path.join(rootDir, LOCK_ERROR_REGISTRY_REL);
  if (!fs.existsSync(abs)) {
    throw new Error(`Missing lock error registry: ${LOCK_ERROR_REGISTRY_REL}`);
  }
  const text = fs.readFileSync(abs, 'utf8');
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const codes = new Set();

  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'PROJECT_EDIT_LOCK_ERROR_CODES' &&
      node.initializer
    ) {
      const expr = unwrapExpr(node.initializer);
      if (ts.isArrayLiteralExpression(expr)) {
        for (const el of expr.elements) {
          if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
            codes.add(el.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return codes;
}

/** Collect all local identifier aliases bound to `prepareAuthorDomainField`. */
function collectPrepareDomainAliases(sf) {
  const aliases = new Set(['prepareAuthorDomainField']);
  const assignments = [];

  function scan(node) {
    if (ts.isImportSpecifier(node)) {
      const importedName = node.propertyName ? node.propertyName.text : node.name.text;
      if (importedName === 'prepareAuthorDomainField') {
        aliases.add(node.name.text);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (ts.isIdentifier(node.name)) {
        if (ts.isIdentifier(init)) {
          assignments.push({ target: node.name.text, source: init.text });
        } else if (
          ts.isPropertyAccessExpression(init) &&
          init.name.text === 'prepareAuthorDomainField'
        ) {
          aliases.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const propName = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (propName === 'prepareAuthorDomainField' && ts.isIdentifier(el.name)) {
            aliases.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, scan);
  }
  scan(sf);

  let changed = true;
  while (changed) {
    changed = false;
    for (const { target, source } of assignments) {
      if (aliases.has(source) && !aliases.has(target)) {
        aliases.add(target);
        changed = true;
      }
    }
  }
  return aliases;
}

function isCanonicalProjectLockSpecifier(spec) {
  return (
    spec === '@closure/storage-engine/fs/projectWriteLock' ||
    /(?:^|\/)projectWriteLock(?:\.[cm]?js)?$/.test(spec)
  );
}

/** Collect local names imported from the canonical `projectWriteLock` module. */
function collectCanonicalLockImports(sf) {
  const localNames = new Set();
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      isCanonicalProjectLockSpecifier(stmt.moduleSpecifier.text) &&
      stmt.importClause &&
      !stmt.importClause.isTypeOnly &&
      stmt.importClause.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        const imported = el.propertyName ? el.propertyName.text : el.name.text;
        if (CANONICAL_PROJECT_LOCK_EXPORTS.has(imported)) {
          localNames.add(el.name.text);
        }
      }
    }
  }
  return localNames;
}

/** True when a function/method body only delegates to imported canonical lock helpers without owning a queue. */
function delegatesOnlyToCanonicalLock(
  bodyNode,
  canonicalImports,
  localQueueNames,
  classQueueNames = new Set(),
) {
  if (!bodyNode || canonicalImports.size === 0) return false;
  let callsCanonical = false;
  let createsOwnQueue = false;

  function walk(node) {
    if (createsOwnQueue) return;
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      LOCK_QUEUE_MAP_CTORS.has(node.expression.text)
    ) {
      createsOwnQueue = true;
      return;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      classQueueNames.has(node.name.text)
    ) {
      createsOwnQueue = true;
      return;
    }
    if (ts.isIdentifier(node) && localQueueNames.has(node.text)) {
      createsOwnQueue = true;
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (ts.isIdentifier(callee) && canonicalImports.has(callee.text)) {
        callsCanonical = true;
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(bodyNode);
  return callsCanonical && !createsOwnQueue;
}

function isLockMechanismCandidateName(name, kind = 'function') {
  if (!name || !containsLockWord(name)) return false;
  if (LOCK_IGNORE_PREFIX_RE.test(name)) return false;
  if (LOCK_IGNORE_SUFFIX_RE.test(name)) return false;
  if (LOCK_MECH_SYMBOL_RE.test(name)) return true;
  if (kind === 'map') return LOWER_LOCK_MAP_RE.test(name);
  if (kind === 'function' || kind === 'method') {
    return LOWER_LOCK_FN_RE.test(name) && !LOWER_LOCK_IGNORE_SUFFIX_RE.test(name);
  }
  return false;
}

function isQueueMapInit(init) {
  const expr = unwrapExpr(init);
  return (
    ts.isNewExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    LOCK_QUEUE_MAP_CTORS.has(expr.expression.text)
  );
}

/**
 * Analyze a single production TS/TSX file via TS AST for Rule 3 (`no-new-parallel-lock-mechanism`).
 */
export function analyzeParallelLockText(relPath, sourceText) {
  const normalizedRel = relPath.replace(/\\/g, '/');
  if (isTestPath(normalizedRel) || CANONICAL_LOCK_ANCHORS.has(normalizedRel)) return [];

  const findings = [];
  const baseName = path.posix.basename(normalizedRel);
  if (isStandaloneLockBasename(baseName)) {
    findings.push({
      rule: PARALLEL_LOCK_RULE,
      file: normalizedRel,
      line: 1,
      symbol: '<file>',
      kind: 'file',
      fingerprint: lockFingerprint(PARALLEL_LOCK_RULE, normalizedRel, '<file>'),
      message: PARALLEL_LOCK_REMEDIATION,
    });
  }

  if (!/(?:Lock|Mutex|Semaphore|Lease|lock|mutex|semaphore|lease)/.test(sourceText)) {
    return findings;
  }

  const scriptKind = normalizedRel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    normalizedRel,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const canonicalImports = collectCanonicalLockImports(sf);
  const localQueueNames = new Set();

  // First pass: record top-level lock-queue Map/WeakMap/Set declarations.
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (isQueueMapInit(decl.initializer) && isLockMechanismCandidateName(decl.name.text, 'map')) {
        localQueueNames.add(decl.name.text);
      }
    }
  }

  const pushFinding = (node, symbol, kind) => {
    findings.push({
      rule: PARALLEL_LOCK_RULE,
      file: normalizedRel,
      line: lineOf(sf, node),
      symbol,
      kind,
      fingerprint: lockFingerprint(PARALLEL_LOCK_RULE, normalizedRel, symbol),
      message: PARALLEL_LOCK_REMEDIATION,
    });
  };

  const inspectClassMembers = (classNode, ownerName) => {
    const classQueueNames = new Set();
    for (const member of classNode.members) {
      if (!ts.isPropertyDeclaration(member) || !member.name || !member.initializer) continue;
      const memberName = getPropertyNameText(member.name);
      if (!memberName) continue;
      if (isQueueMapInit(member.initializer) && isLockMechanismCandidateName(memberName, 'map')) {
        classQueueNames.add(memberName);
        pushFinding(member, `${ownerName}.${memberName}`, 'map');
      }
    }
    for (const member of classNode.members) {
      if (!ts.isMethodDeclaration(member) || !member.name) continue;
      const memberName = getPropertyNameText(member.name);
      if (!memberName || !isLockMechanismCandidateName(memberName, 'method')) continue;
      if (
        delegatesOnlyToCanonicalLock(
          member.body,
          canonicalImports,
          localQueueNames,
          classQueueNames,
        )
      ) {
        continue;
      }
      pushFinding(member, `${ownerName}.${memberName}`, 'method');
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      if (!isLockMechanismCandidateName(name, 'function')) continue;
      if (delegatesOnlyToCanonicalLock(stmt.body, canonicalImports, localQueueNames)) continue;
      pushFinding(stmt, name, 'function');
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      if (isLockMechanismCandidateName(name, 'class')) {
        pushFinding(stmt, name, 'class');
      }
      inspectClassMembers(stmt, name);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        const init = unwrapExpr(decl.initializer);
        if (ts.isClassExpression(init)) {
          if (isLockMechanismCandidateName(name, 'class')) {
            pushFinding(decl, name, 'class');
          }
          inspectClassMembers(init, name);
          continue;
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          if (!isLockMechanismCandidateName(name, 'function')) continue;
          if (delegatesOnlyToCanonicalLock(init.body, canonicalImports, localQueueNames)) continue;
          pushFinding(decl, name, 'function');
        } else if (isQueueMapInit(init)) {
          if (!isLockMechanismCandidateName(name, 'map')) continue;
          pushFinding(decl, name, 'map');
        }
      }
    }
  }

  return findings;
}

/**
 * Analyze a single file's source text for lock integrity rules 1 & 2.
 */
export function analyzeLockGuardsText(relPath, sourceText, registeredCodes) {
  const normalizedRel = relPath.replace(/\\/g, '/');
  const isRegistryFile = normalizedRel === LOCK_ERROR_REGISTRY_REL;
  const isTest = isTestPath(normalizedRel);

  const checkActor = sourceText.includes('prepareAuthorDomainField');
  const checkCodes =
    !isRegistryFile &&
    !isTest &&
    (sourceText.includes('project-edit/') || sourceText.includes('requireDomain'));

  if (!checkActor && !checkCodes) return [];

  const kind = normalizedRel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(normalizedRel, sourceText, ts.ScriptTarget.Latest, true, kind);
  const findings = [];
  const prepareAliases = checkActor ? collectPrepareDomainAliases(sf) : new Set();

  const reportUnregisteredCode = (code, node, message) => {
    findings.push({
      rule: 'no-unregistered-project-edit-lock-code',
      file: normalizedRel,
      line: lineOf(sf, node),
      symbol: code,
      message,
    });
  };

  const checkLiteralForUnregisteredCodes = (text, node) => {
    PROJECT_EDIT_LOCK_CODE_RE.lastIndex = 0;
    let match;
    while ((match = PROJECT_EDIT_LOCK_CODE_RE.exec(text)) !== null) {
      const code = `project-edit/${match[1].toLowerCase()}`;
      if (!registeredCodes.has(code)) {
        reportUnregisteredCode(
          code,
          node,
          `Unregistered lock error code "${code}" must be added to PROJECT_EDIT_LOCK_ERROR_CODES`,
        );
      }
    }
  };

  const checkTemplateExpression = (node) => {
    if (node.head.text.includes('project-edit/')) {
      checkLiteralForUnregisteredCodes(node.head.text, node);
    }
    for (const span of node.templateSpans) {
      if (span.literal.text.includes('project-edit/')) {
        checkLiteralForUnregisteredCodes(span.literal.text, span.literal);
      }
    }
    const headIdx = node.head.text.lastIndexOf('project-edit/');
    if (headIdx !== -1) {
      const headAfterPrefix = node.head.text.slice(headIdx + 'project-edit/'.length);
      if (/^[a-z0-9_-]*$/i.test(headAfterPrefix)) {
        let tokenChain = headAfterPrefix;
        let pattern = `project-edit/${headAfterPrefix}`;
        for (const span of node.templateSpans) {
          const contMatch = /^[a-z0-9_-]*/i.exec(span.literal.text);
          const cont = contMatch ? contMatch[0] : '';
          tokenChain += cont;
          pattern += `\${...}${cont}`;
          if (cont.length < span.literal.text.length) break;
        }
        if (/lock/i.test(tokenChain)) {
          reportUnregisteredCode(
            pattern,
            node,
            `Dynamic cross-interpolation lock code "${pattern}" must use explicit registered codes from PROJECT_EDIT_LOCK_ERROR_CODES`,
          );
        }
      }
    }
  };

  const checkRequireDomainReasonExpr = (rawExpr) => {
    const expr = unwrapExpr(rawExpr);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      if (/lock/i.test(expr.text)) {
        const code = `project-edit/${expr.text.toLowerCase()}`;
        if (!registeredCodes.has(code)) {
          reportUnregisteredCode(
            code,
            expr,
            `Unregistered requireDomain lock code "${code}" must be added to PROJECT_EDIT_LOCK_ERROR_CODES`,
          );
        }
      }
    } else if (ts.isConditionalExpression(expr)) {
      checkRequireDomainReasonExpr(expr.whenTrue);
      checkRequireDomainReasonExpr(expr.whenFalse);
    } else if (ts.isTemplateExpression(expr)) {
      const hasLockPart =
        /lock/i.test(expr.head.text) ||
        expr.templateSpans.some((span) => /lock/i.test(span.literal.text));
      if (hasLockPart) {
        const pattern =
          `project-edit/${expr.head.text}` +
          expr.templateSpans.map((span) => `\${...}${span.literal.text}`).join('');
        reportUnregisteredCode(
          pattern,
          expr,
          `Dynamic requireDomain lock code "${pattern}" must use explicit registered codes from PROJECT_EDIT_LOCK_ERROR_CODES`,
        );
      }
    }
  };

  function visit(node) {
    if (checkActor && ts.isCallExpression(node)) {
      const expr = unwrapExpr(node.expression);
      const isTarget =
        (ts.isIdentifier(expr) && prepareAliases.has(expr.text)) ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'prepareAuthorDomainField');
      if (isTarget) {
        const arg3 = node.arguments[3];
        let hasExplicitActor = false;
        if (arg3 && ts.isObjectLiteralExpression(arg3)) {
          for (const prop of arg3.properties) {
            if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'actor') {
              hasExplicitActor = true;
              break;
            }
            if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === 'actor') {
              hasExplicitActor = true;
              break;
            }
          }
        }
        if (!hasExplicitActor) {
          findings.push({
            rule: 'lock-explicit-actor-required',
            file: normalizedRel,
            line: lineOf(sf, node),
            symbol: ts.isIdentifier(expr) ? expr.text : 'prepareAuthorDomainField',
            message:
              'prepareAuthorDomainField(...) must explicitly pass a 4th object-literal argument with an `actor` property',
          });
        }
      }
    }

    if (checkCodes) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (node.text.includes('project-edit/')) {
          checkLiteralForUnregisteredCodes(node.text, node);
        }
      } else if (ts.isTemplateExpression(node)) {
        checkTemplateExpression(node);
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'requireDomain' &&
        node.arguments.length >= 2
      ) {
        checkRequireDomainReasonExpr(node.arguments[1]);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return findings;
}

function loadLockBaseline(baselinePath) {
  if (!fs.existsSync(baselinePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (parsed?.schema !== LOCK_BASELINE_SCHEMA || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid lock baseline schema in ${baselinePath}`);
  }
  return parsed.entries;
}

export function writeLockBaseline(baselinePath, findings) {
  const entries = findings
    .map((f) => ({
      fingerprint: f.fingerprint ?? lockFingerprint(f.rule, f.file, f.symbol),
      rule: f.rule,
      file: f.file.replace(/\\/g, '/'),
      symbol: f.symbol,
      kind: f.kind ?? 'symbol',
    }))
    .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  const unique = [];
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.fingerprint)) continue;
    seen.add(entry.fingerprint);
    unique.push(entry);
  }
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({ schema: LOCK_BASELINE_SCHEMA, entries: unique }, null, 2)}\n`,
    'utf8',
  );
  return unique;
}

function compareParallelLockBaseline(actualFindings, baselineEntries) {
  const actualByFp = new Map();
  for (const f of actualFindings) {
    const fp = f.fingerprint ?? lockFingerprint(f.rule, f.file, f.symbol);
    if (!actualByFp.has(fp)) actualByFp.set(fp, { ...f, fingerprint: fp });
  }
  const baselineByFp = new Map();
  for (const b of baselineEntries) {
    const fp = b.fingerprint ?? lockFingerprint(b.rule, b.file, b.symbol);
    baselineByFp.set(fp, b);
  }
  const regressions = [];
  for (const [fp, actual] of actualByFp) {
    if (!baselineByFp.has(fp)) regressions.push(actual);
  }
  const resolved = [];
  for (const [fp, baseline] of baselineByFp) {
    if (!actualByFp.has(fp)) resolved.push(baseline);
  }
  regressions.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  resolved.sort((a, b) =>
    (a.fingerprint ?? lockFingerprint(a.rule, a.file, a.symbol)).localeCompare(
      b.fingerprint ?? lockFingerprint(b.rule, b.file, b.symbol),
    ),
  );
  return { regressions, resolved };
}

function collectTsFiles(rootDir, subDirs) {
  const files = [];
  function walk(dirAbs) {
    if (!fs.existsSync(dirAbs)) return;
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (
        entry.isFile() &&
        /\.[cm]?tsx?$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
      ) {
        files.push(abs);
      }
    }
  }
  for (const sub of subDirs) {
    walk(path.join(rootDir, sub));
  }
  return files;
}

/**
 * Run lock integrity static guards (Rules 1, 2, and 3) across `apps/` and `packages/`.
 * Backwards-compatible signature: `checkLockIntegrityGuards(rootDir)`.
 */
export function checkLockIntegrityGuards(rootDir, options = {}) {
  const issues = [];
  let registeredCodes;
  try {
    registeredCodes = loadRegisteredProjectEditLockCodes(rootDir);
  } catch (err) {
    issues.push(err instanceof Error ? err.message : String(err));
    return { issues, registeredCount: 0, scannedFiles: 0, parallelLockFindings: [], resolved: [] };
  }
  if (registeredCodes.size === 0) {
    issues.push(`${LOCK_ERROR_REGISTRY_REL}: PROJECT_EDIT_LOCK_ERROR_CODES is empty`);
    return { issues, registeredCount: 0, scannedFiles: 0, parallelLockFindings: [], resolved: [] };
  }

  const baselinePath = options.baselinePath ?? path.join(rootDir, DEFAULT_LOCK_BASELINE_REL);
  let baselineEntries = options.baselineEntries;
  if (baselineEntries === undefined) {
    try {
      const loaded = loadLockBaseline(baselinePath);
      if (loaded === null) {
        if (options.requireBaseline) {
          issues.push(
            `Missing lock baseline: ${path.relative(rootDir, baselinePath).replace(/\\/g, '/')}`,
          );
          return {
            issues,
            registeredCount: registeredCodes.size,
            scannedFiles: 0,
            parallelLockFindings: [],
            resolved: [],
          };
        }
        baselineEntries = [];
      } else {
        baselineEntries = loaded;
      }
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
      return {
        issues,
        registeredCount: registeredCodes.size,
        scannedFiles: 0,
        parallelLockFindings: [],
        resolved: [],
      };
    }
  }

  const files = collectTsFiles(rootDir, ['apps', 'packages']);
  const parallelLockFindings = [];

  for (const abs of files) {
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    const text = fs.readFileSync(abs, 'utf8');
    const findings = analyzeLockGuardsText(rel, text, registeredCodes);
    for (const f of findings) {
      issues.push(`[${f.rule}] ${f.file}:${f.line} (${f.symbol}): ${f.message}`);
    }
    parallelLockFindings.push(...analyzeParallelLockText(rel, text));
  }

  const cmp = compareParallelLockBaseline(parallelLockFindings, baselineEntries);
  for (const r of cmp.regressions) {
    issues.push(`[${r.rule}] ${r.file}:${r.line} (${r.symbol}): ${r.message}`);
  }
  if (options.strictRatchet) {
    for (const stale of cmp.resolved) {
      const fp = stale.fingerprint ?? lockFingerprint(stale.rule, stale.file, stale.symbol);
      issues.push(
        `[strict-ratchet] ${fp}: stale baseline entry was removed — run --update-baseline to shrink.`,
      );
    }
  }

  return {
    issues,
    registeredCount: registeredCodes.size,
    scannedFiles: files.length,
    baselineCount: baselineEntries.length,
    lockMechanismCount: parallelLockFindings.length,
    parallelLockFindings,
    resolved: cmp.resolved,
  };
}

function main(argv) {
  const args = new Set(argv);
  const rootDir = path.resolve(path.dirname(__filename), '..', '..');
  const baselinePath = path.join(rootDir, DEFAULT_LOCK_BASELINE_REL);
  const strictRatchet = args.has('--strict-ratchet');
  const updateBaseline = args.has('--update-baseline');
  const isJson = args.has('--json');

  if (updateBaseline) {
    const existing = loadLockBaseline(baselinePath);
    const res = checkLockIntegrityGuards(rootDir, {
      baselinePath,
      baselineEntries: existing ?? [],
    });
    const rule12Issues = res.issues.filter((msg) => !msg.startsWith(`[${PARALLEL_LOCK_RULE}]`));
    if (rule12Issues.length > 0) {
      for (const msg of rule12Issues) console.error(msg);
      return 1;
    }
    if (existing !== null) {
      const cmp = compareParallelLockBaseline(res.parallelLockFindings, existing);
      if (cmp.regressions.length > 0) {
        console.error(
          `[lock-guards] REFUSED --update-baseline: ${cmp.regressions.length} new parallel lock mechanism(s) detected (shrink-only ratchet).`,
        );
        for (const r of cmp.regressions) {
          console.error(`  + ${r.fingerprint} (${r.file}:${r.line})`);
        }
        return 1;
      }
      const written = writeLockBaseline(baselinePath, res.parallelLockFindings);
      console.log(
        `[lock-guards] tightened baseline: removed ${cmp.resolved.length}, remaining ${written.length} (${res.scannedFiles} files scanned).`,
      );
      return 0;
    }
    const written = writeLockBaseline(baselinePath, res.parallelLockFindings);
    console.log(
      `[lock-guards] initialized baseline: ${written.length} legacy lock mechanism entries (${res.scannedFiles} files scanned).`,
    );
    return 0;
  }

  const res = checkLockIntegrityGuards(rootDir, {
    baselinePath,
    strictRatchet,
    requireBaseline: true,
  });
  const passed = res.issues.length === 0;
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          check: 'lock-integrity-guards',
          passed,
          registeredCodes: res.registeredCount,
          scannedFiles: res.scannedFiles,
          lockMechanismCount: res.lockMechanismCount,
          baselineCount: res.baselineCount,
          resolvedCount: res.resolved.length,
          issues: res.issues,
        },
        null,
        2,
      ),
    );
  } else if (passed) {
    console.log(
      `[lock-guards] PASS | codes=${res.registeredCount} | files=${res.scannedFiles} | parallel-locks=${res.lockMechanismCount}/${res.baselineCount} baseline` +
        (res.resolved.length > 0
          ? ` (${res.resolved.length} shrinkable via --update-baseline)`
          : ''),
    );
  } else {
    console.error(`[lock-guards] FAIL (${res.issues.length} issue(s)):`);
    for (const msg of res.issues) console.error(`  - ${msg}`);
  }
  return passed ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  process.exitCode = main(process.argv.slice(2));
}

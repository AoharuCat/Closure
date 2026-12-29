#!/usr/bin/env node
/**
 * Static AST & single-source lock integrity guardrails:
 * 1. `lock-explicit-actor-required`: every `prepareAuthorDomainField(...)` call (including
 *    local import/variable aliases) must pass an explicit 4th object-literal argument containing
 *    an `actor` property.
 * 2. `no-unregistered-project-edit-lock-code`: every `project-edit/*lock*` error code emitted
 *    by production source (including cross-interpolation templates and `requireDomain` ternary
 *    branches) must be registered in `PROJECT_EDIT_LOCK_ERROR_CODES`.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const LOCK_ERROR_REGISTRY_REL =
  'packages/shared-contracts/src/contracts/creativeFields/projectEditLockErrors.ts';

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

/**
 * Analyze a single file's source text for both lock integrity rules.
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
    // Catch cross-interpolation lock codes where `project-edit/<token>` continues across `${...}`
    // without being closed by a non-code delimiter (e.g. `project-edit/${kind}-locked`), while
    // ignoring prose after an already-terminated code (e.g. `project-edit/field-locked:${field} (... locked)`).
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
 * Run both lock integrity static guards across `apps/` and `packages/`.
 */
export function checkLockIntegrityGuards(rootDir) {
  const issues = [];
  let registeredCodes;
  try {
    registeredCodes = loadRegisteredProjectEditLockCodes(rootDir);
  } catch (err) {
    issues.push(err instanceof Error ? err.message : String(err));
    return { issues, registeredCount: 0, scannedFiles: 0 };
  }
  if (registeredCodes.size === 0) {
    issues.push(`${LOCK_ERROR_REGISTRY_REL}: PROJECT_EDIT_LOCK_ERROR_CODES is empty`);
    return { issues, registeredCount: 0, scannedFiles: 0 };
  }

  const files = collectTsFiles(rootDir, ['apps', 'packages']);
  for (const abs of files) {
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    const text = fs.readFileSync(abs, 'utf8');
    const findings = analyzeLockGuardsText(rel, text, registeredCodes);
    for (const f of findings) {
      issues.push(`[${f.rule}] ${f.file}:${f.line} (${f.symbol}): ${f.message}`);
    }
  }
  return { issues, registeredCount: registeredCodes.size, scannedFiles: files.length };
}

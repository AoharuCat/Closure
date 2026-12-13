import ts from 'typescript';
import path from 'node:path';

let compilationOptions: ts.CompilerOptions | undefined;
function currentOptions(): ts.CompilerOptions {
  if (compilationOptions) return compilationOptions;
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.resolve('tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  if (!parsed || parsed.errors.length)
    throw new Error('first-release-compilation-options-unavailable');
  compilationOptions = parsed.options;
  return compilationOptions;
}

const ALLOWED_BETWEEN_BOOTSTRAP_IMPORTS = new Set([
  '@closure/shared-contracts/contracts/namespace-env',
  './db/vectorIntegration',
]);

/** Parse actual top-level statements, including side-effect and multiline imports. */
export function assertFirstReleaseImportOrder(source: string): void {
  const parsed = ts.createSourceFile(
    'main.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const checkStatementOrder = (statements: ts.NodeArray<ts.Statement>, checkTypeOnly: boolean) => {
    const first = statements[0];
    if (
      !first ||
      !ts.isImportDeclaration(first) ||
      !ts.isStringLiteral(first.moduleSpecifier) ||
      first.moduleSpecifier.text !== './bootstrap/privateProfile' ||
      (checkTypeOnly && first.importClause?.isTypeOnly)
    ) {
      throw new Error('first-release-import-order');
    }
    let idx = 1;
    while (idx < statements.length) {
      const stmt = statements[idx];
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        ALLOWED_BETWEEN_BOOTSTRAP_IMPORTS.has(stmt.moduleSpecifier.text)
      ) {
        idx++;
        continue;
      }
      break;
    }
    const second = statements[idx];
    if (
      !second ||
      !ts.isImportDeclaration(second) ||
      !ts.isStringLiteral(second.moduleSpecifier) ||
      second.moduleSpecifier.text !== './bootstrap/ordinaryGlobalMaterialStartup' ||
      (checkTypeOnly && second.importClause?.isTypeOnly)
    ) {
      throw new Error('first-release-import-order');
    }
    if (checkTypeOnly) {
      for (const stmt of [first, second]) {
        const clause = stmt.importClause;
        if (
          !clause?.name &&
          clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((binding) => binding.isTypeOnly)
        ) {
          throw new Error('first-release-import-order');
        }
      }
    }
  };
  checkStatementOrder(parsed.statements, true);
  // Check the actual selected compiler options, including import elision.
  // A declaration in the TS syntax tree alone does not establish an effect.
  const emitted = ts.transpileModule(source, {
    compilerOptions: currentOptions(),
    reportDiagnostics: true,
  });
  if (
    emitted.diagnostics?.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
  )
    throw new Error('first-release-compilation-failed');
  const javascript = ts.createSourceFile(
    'main.js',
    emitted.outputText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  checkStatementOrder(javascript.statements, false);
}

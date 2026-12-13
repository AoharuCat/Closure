/** Old launch configuration is read-only compatibility; producers use CLOSURE_. */
export function readNamespaceEnvironment(
  suffix: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const current = environment[`CLOSURE_${suffix}`];
  const legacy = environment[`ORISON_${suffix}`];
  if (current !== undefined && legacy !== undefined && current !== legacy) {
    throw new Error(`closure-environment-conflict:${suffix}`);
  }
  return current ?? legacy;
}

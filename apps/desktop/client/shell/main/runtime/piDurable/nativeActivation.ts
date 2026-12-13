/** Native is the installed runtime for every current project. Historical selectors are ignored. */
export async function isProjectNativeActive(_projectPath: string): Promise<boolean> {
  return true;
}

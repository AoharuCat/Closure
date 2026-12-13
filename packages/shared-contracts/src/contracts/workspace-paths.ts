/** Normal reads and writes use this name in both the project and user domains. */
export const WORKSPACE_DIRECTORY_NAME = '.closure';

/** Migration identification only. Never a fallback read or a second write root. */
export const LEGACY_WORKSPACE_DIRECTORY_NAME = '.orison';

export type WorkspaceDomain = 'project' | 'user';

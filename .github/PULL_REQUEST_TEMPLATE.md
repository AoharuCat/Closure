<!-- Thanks for contributing to Closure! Please read CONTRIBUTING.md first.
     CI runs pnpm typecheck, pnpm lint, pnpm test, desktop shell build, and Electron startup smoke on Linux, Windows, and macOS. -->

## Summary

<!-- What does this PR change and why? / 简要说明本次改动的目标与背景 -->

## Changes

<!-- Bullet the key changes. / 列出核心变更点 -->
- 

## Quality Gates & Verification (0.5.0)

<!-- Run these locally before opening or updating the PR. -->
- [ ] `pnpm typecheck` passes
- [ ] `pnpm lint` passes (ESLint + `dependency-cruiser` boundary/security gates)
- [ ] `pnpm test` passes (isolated synthetic profile via `scripts/run-tests.mjs`)
- [ ] `pnpm credits:check` passes (open-source license & attribution metadata synced)
- [ ] `node scripts/publish-public.mjs --check-sanitized` passes (zero sensitive strings or private paths)
- [ ] `pnpm deadcode` checked (when adding/removing modules, exports, or dependencies)
- [ ] Verified in `pnpm dev` or `pnpm test:e2e` (for UI / Electron shell changes)

## Public Repo & Documentation Sync

- [ ] `CHANGELOG.md` updated symmetrically in Chinese & English (or not needed for internal-only refactor/test)
- [ ] If adding new files under `LICENSES/` or updating public docs, verified `NOTICE` and `scripts/publish-paths.json` are aligned with zero links to private-only paths

## Related Issues

<!-- e.g. Closes #123 -->

## Notes for Reviewers

<!-- Anything reviewers should pay special attention to, platform boundaries, or known limitations. -->

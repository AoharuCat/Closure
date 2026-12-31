# Closure Pi 1.11.0 managed baseline

Official monorepo tag `v1.11.0`, commit `968e93846beaa5c881d32ed95dd8b7be072e323f`.
All six directly consumed packages are 1.11.0: pi-ai, pi-durable, pi-codemode,
chord, pi-telemetry and pi-schema (plus transitive zero-dependency MIT package
`@earendil-works/pi-images@0.1.1`). Exact npm stock integrity, artifact hashes
and modified file lists are in `artifacts.json`. Official sources are
https://github.com/earendil-works/pi/releases/tag/v1.11.0 and the npm registry
records for `@earendil-works/<name>/1.11.0`.

Pi AI and Durable retain Closure's D-PORT-01/02/03/05 dist patches. D-PORT-04
still belongs to the host's same-transaction provenance and LCM layer. The
accepted 1.8.0 delta was rebased onto official 1.11.0, preserving its SQLite
Schema v3 plain-text indexed strings, `LiveDoc` v4 retry `from` timestamps,
`onRunEnd` / `RunEnd` hooks (with Closure's `domainBoundary` `endRun` calls
aligned to the async 5-argument signature and `plainAnswer` / `terminate`
reason shapes), single-entry `planSystemEntry`, `Conversation.abort()`
`withdrawn` return payload, Anthropic `claudeCodeToolNames` &
`schema_enforcement_failed` strict-tool fallback, Google Interactions API,
`@earendil-works/pi-schema` engine, and native Google `HttpOptions.fetch`
wiring (`@google/genai@3.6.1`). Chord, CodeMode, telemetry and pi-schema are
pristine official tarballs. CodeMode's exact `quickjs-wasi` 3.6.2 edge is
retained separately from shell's 3.10.0 dependency.

Pi Durable 1.11.0 additionally includes Closure's `selectCut` fixes in
`dist/harness/compaction.js` (plus companion types/validation in
`dist/harness/compaction.d.ts`, `dist/harness/agent.js`, and
`dist/harness/types.d.ts`):
- `role === "system"` messages (such as `pi.system` baselines carrying
  `instructions` + `toolsAdded`, ~41K tokens) are excluded from the backward
  `keepRecentTokens` / `keepRecentBytes` accumulation and pre-cut non-empty
  check so oversized system baselines neither prematurely halt cut selection nor
  trigger no-op/wipeout compactions.
- An optional `keepRecentBytes` UTF-8 byte cap (plus optional harness
  `settings.compaction.resolveKeepRecentBytes`) is intersected with
  `keepRecentTokens` when provided (omitted preserves 100% stock token-only
  selection), and forwarded in `generation.js` (`thresholdCompaction` and
  overflow `classify`), preventing CJK-heavy AGY ACP conversations from starting
  post-compaction cold rebuilds right against AGY's 180 KB prompt ceiling while
  preserving legal user/assistant cut boundaries, tool-call/tool-result pairing,
  and D-PORT-04 same-transaction provenance.
- Optional `resolveThresholdBytes` (`backgroundBytes`/`blockingBytes`) in
  `generation.js` (`thresholdCompaction`) and `maxSummaryPromptBytes` /
  `resolveMaxSummaryPromptBytes` in `compaction.js` enable UTF-8 watermark
  pre-compaction and durable multi-chunk rolling summarization (stripping
  `<session_state>` / `[session state note ...]` blocks and tightening oversized
  tool payloads) so AGY ACP summaries never collide with the 180 KB ceiling.

Pi AI additionally implements the explicitly authorized additive ChatGPT
desktop OAuth interface v1. Public login/refresh/toAuth remain provider-owned.
It exposes request-local fetch, ephemeral strict loopback, awaited host hooks,
issued-registration reuse and raw ID token preservation. Main owns signed
identity verification, encrypted persistence, selection generation and refresh
CAS. This patch neither selects accounts nor grants model/budget authority.

The two modified tarballs include the upstream MIT license (`Copyright (c) 2026
Earendil Inc.`) and `CLOSURE-MODIFICATIONS.json`. The distribution copy is
`LICENSES/pi-runtime-1.11.0-MIT.txt`; NOTICE identifies all six packages,
`@earendil-works/pi-images@0.1.1`, and the modifications. Local patch files use
package-root paths (`a/dist/...`), including new license/modification records,
and require exact context without fuzzy merge.

Reproduction uses only Python's standard library:

```
<approved-python> -I -S -B -X utf8 patches/pi-runtime/reproduce.py <new-owned-output-directory>
```

It verifies official stock SHA-512, patch SHA-256 and rebuilt tarball byte
equality. Archives use sorted files, normalized uid/gid/mode/mtime, GNU tar and
gzip mtime0. No install/lifecycle scripts, dependency tree writes or package
execution occur.

The former `@google/genai@2.21.0` Closure transport patch tarball and override
remain retired at Pi 1.11.0: upstream `@google/genai@3.6.1` natively preserves
per-instance `HttpOptions.fetch` and `retryOptions` across all ESM/CJS/web
bundles and `.d.ts` entries (`patchHttpOptions` preserves
`baseHttpOptions.fetch`, `apiCall` invokes `fetchFunc = fetchFn ?? fetch`, and
`includeExtraHttpOptionsToRequestInit` skips the default undici dispatcher when
custom `fetch` is supplied). Pi AI 1.11.0's Google and Vertex adapters natively
forward `options?.fetch` while Closure's patch retains `responseMode: "json"`,
`maxRetries === 0` single-attempt `retryOptions`, signed-to-unsigned part
boundaries, and Vertex `accessToken`.

Any Pi version/source bump invalidates this baseline's patch and runtime
evidence. Revalidate hard admission before physical requests, full-payload
request identity, host boundaries, same-commit compaction/LCM provenance, true
JSON transport, storage scans/errors/closure, schema migration backup/restore,
native cancellation and recovery, OAuth public-facade behavior and distribution
notices. Module checks do not qualify normal App/account/billing, other
platforms or packaged asar.

# Official MCP binding — accepted M2 contract

## 1. Scope / Trigger

`main/mcp/` binds official client/core 2.2.0 to the actual Durable registry,
gateway and host connection lifecycle. Acceptance is recorded in
`../../research/archive/2026-10/10-02-mr-official-mcp-sdk/legacy/review/main-m2-binding-stage-acceptance-2026-10-05.md`.
Existing project config, native selection and approval/IPC entry binding are
accepted in the bounded MR3 follow-up. Real settings UI, OAuth loopback,
mid-session config reload, legacy-stack net deletion, installed Electron/asar
acceptance and shipping remain subsequent gates.

## 2. Signatures

```ts
executeMcpToolCall(deps: McpDurableBindingDeps, input: McpBindingExecution): Promise<McpBoundOutcome>
buildMcpToolExtension(options: McpExtensionOptions): Extension
recordMcpApproval(authority: ClosurePiAuthority, input: McpApprovalInput): {
  decisionId: string; payloadHash: string;
}
extensionOccurrenceKey(sessionId: string, hostId: string, callId: string): string
```

`McpBindingExecution` carries `sessionId`, `occurrenceKey`, actual catalog
`entry`, canonical `args` and an owner-guarded `call()` returning `McpCallOutcome`.
The actual extension occurrence encoding is
`mcp|${sessionId}|${hostId}|${callId}`; do not infer it from a report abbreviation.

## 3. Contracts

- Catalog revision maps to `cat-${revision}`. Register host manifests before
  approval; confirmation defaults true. Approval uses canonical args and the
  issuance-time authority/manifest basis. Each begin and dispatch rechecks the
  current host authority before I/O; qualification precedes dedupe.
- Extension name is `closure.mcp.<serverId>`, registered on the one native
  registry. Tools are `replay: 'unsafe'`. Replacement by extension name is in
  place; consumers must control name collisions and explicit tool selection.
- Native-turn `tools: []` explicitly exposes no tools. Installing an extension
  alone does not expose it to model wire; actual consumers must select permitted
  tools. Registry/harness end-to-end dispatch and lane selection are separate
  recorded assertions.
- Dispatch intent commits before owner-guarded I/O. Persist the complete raw
  envelope, then validate/project bounded data. Remote `_meta`, prose and
  `structuredContent` do not supply host permission, terminal or domain success.
- Reused confirmed occurrences return existing facts with zero new I/O.
  Confirmed here means host-validated MCP call outcome, not canon publication or
  proof of an arbitrary remote business mutation.
- Pre-send rejection is zero dispatch. Every unproven post-send outcome,
  including remote tool error, invalid output, abort and timeout, is unknown;
  retain claims and do not replay or infer zero charge/effect.
- `signal.aborted` takes precedence over the SDK timeout error wrapping.
  Timeout detection uses its wire value `REQUEST_TIMEOUT`.
- Session cancel is permanent across permission re-seeding. Disconnect/reconnect
  revoke old decisions/permissions and replace stale connection generations.
- `McpConnectionOwner` (`main/mcp/owner.ts`) enforces monotonic `connectGen` +
  `unclosedConnections` + idempotent `closePromises` + `shutdownPromise`:
  `invalidate()` retains unclosed handles for `shutdown()` instead of dropping
  them, concurrent `shutdown()` calls serialize via `shutdownPromise` /
  `runShutdownPass` (chaining if late handles arrive), and any in-flight
  `connect()` that loses `connectGen`/state during factory, handshake or timeout
  immediately closes the handle and never resurrects `invalidated` / `closed`
  back to `idle`. `McpProjectService` (`main/mcp/service.ts`) removes
  replaced/disconnected servers from `this.servers` first, invalidates/revokes,
  and tracks `shutdownOwner` + `sweepStdioTree` in `retiringCleanups` so
  `close()` awaits complete teardown of hot-reloaded or concurrently
  disconnecting servers.
- SDK zod4 and workspace zod3 remain package-local, communicating by JSON
  Schema/DTO; preserve parent-scoped dependency overrides and exact client pin.
- Windows process cleanup verifies ownership and creation identity for the tree;
  reused PIDs are never killed as old workers.

## 4. Validation / Error Matrix

| Condition | Behavior |
| --- | --- |
| Missing authority/mandatory decision, cancel or stale approval | Typed refusal before external dispatch |
| Same occurrence with conflicting canonical args | Typed conflict; no new I/O |
| Compile/owner/abort refusal before send | `failed-no-effect`, dispatched false |
| Valid host-checked received outcome | `confirmed` with raw source/evidence retained |
| Error/invalid/unknown after send | `unknown` + claim, unsafe replay |
| SDK timeout wrapping after caller abort | Abort classification based on signal, not message text |
| Stale generation or disconnect | Revoke old authority/decisions, drain and reclaim owned resources |

## 5. Good / Base / Bad Cases

- Good: select an installed permitted tool, obtain host approval for its actual
  args and manifest, then record its true outcome through the same gateway.
- Base: empty tool selection produces an empty model tool wire.
- Bad: call raw transport after granting the outer script once, automatically
  replay unknown or use MCP output fields as host control.

## 6. Required Evidence

49/49 binding tests in a complete private ABI136 program containing the actual
MR3 overlay, including registry/harness-to-real-stdio dispatch, approval drift,
unknown/cancel, raw schema projection, loopback OAuth and process lifecycle.
Final-source two-file check13/13, lane seam3/3, private and real shell typecheck
and scoped lint exit0 are recorded. No independent subagents were dispatched in
that worker; zero leaves remain. Reuse results, do not claim all repository tests
or app/remote issuer/packaging passed. Original AC and E01..15 pending clauses
remain in delivery/validation and later gate obligations.

## 7. Wrong / Correct

```ts
// Wrong: outer permission or a transport Promise substitutes for leaf authority.
await rawClient.callTool({ name, arguments: args });

// Correct: current host begin/dispatch/settlement around owner-guarded I/O.
await executeMcpToolCall({ services, authority }, {
  sessionId, occurrenceKey, entry, args, call: ownerGuardedCall,
});
```

## Scenario: Existing native MCP entries and project path admission

### 1. Scope / Trigger

`ORISON_PI_DIALOGUE=native` enables the six `mcp:*` invoke channels and the
native dialogue lane. Both reuse the same lazy per-project host. Existing
`<project>/.orison/mcp.json` loads config at host open; loading does not connect
servers or expose tools. The accepted source/entry ticket is
`../../research/archive/2026-10/10-02-mr-pi-agent-runtime/legacy/review/main-mcp-entry-stage-acceptance-2026-10-05.md`.

### 2. Signatures

```ts
ensureDialogueHost(projectPath: string): Promise<ClosureDialogueHost>
assertSafePath(targetPath: string): void
assertWithinProject(projectDir: string, targetPath: string): void
```

Invoke channels: `mcp:servers`, `mcp:entries`, `mcp:connect`, `mcp:disconnect`,
`mcp:oauth-diagnostics`, `mcp:approve-tool-call`. The approval request carries
the native `sessionId`, `hostId`, canonical `params` and optional expiry;
the host issues the actual decision against current authority and manifest.

### 3. Contracts

- `dialogueHostRegistry.ensureHost` guards the project before the host-map
  lookup and before SQLite/config/server work. The allowed roots are host
  managed; a renderer-selected base cannot authorize itself.
- The same guard real-resolves `<project>/.orison/mcp.json` within the admitted
  project. A junction at `.orison` or a file symlink escaping the project is
  rejected. Nonexistent config resolves via the deepest existing ancestor.
- Rejection is a rejected Promise. Guard-before-cache lookup prevents a
  revoked project from receiving a cached host. Project close remains
  reachable after revocation and does not reopen a host.
- Explicit `input.tools` selection alone controls model exposure.
  `ensureTools` excludes connected MCP names from the ordinary agent-tools
  extension so it cannot shadow the official extension. `tools: []` stays
  empty, even with connected servers.
- Approval is a host-produced decision, not a renderer permission flag.
  A business session string does not substitute for seeded native authority.
- OAuth without the host loopback URL remains `oauth-unconfigured`; the
  redirect hook is inert. Project/recipient-scoped redirect delivery and
  actual UI acceptance must precede future OAuth activation.

### 4. Validation / Error Matrix

| Input/state | Result |
| --- | --- |
| Project outside host-managed allowed roots | `Path outside allowed scope`, before host creation/config read |
| Admitted project with escaping config junction/symlink | `Path escapes project directory`, before reading target |
| Revoked project with a cached host | Reject before cache lookup; close still works |
| Missing config file | No config loaded; host usable |
| No seeded native authority / unknown tool | `authority-missing` / `tool-unregistered` |
| Explicit empty selection | No tools on model wire |
| Unconfigured OAuth redirect | Typed `oauth-unconfigured`, no anonymous fallback |

### 5. Good / Base / Bad Cases

Good: the real project-open flow allows the directory, the config resolves
inside it, and an explicitly selected approved tool dispatches via the official
extension. Base: default non-native mode registers no new invoke handlers.
Bad: trusting renderer `projectPath` or allowing agent-tools synthesis to shadow
a connected MCP provider name.

### 6. Required Evidence

The original entry8/8 and affected binding49/49/runtime208+1 environment skip
remain recorded. The guard round10/10 includes never-allowed root, admitted
junction escape and actual file-symlink escape, plus legitimate entry continuity;
typecheck/scoped ESLint exit0. Zero-I/O assertions include no denied-project
`.orison`, no escaped-target runtime DB and no escaped-server lifecycle log.
Root does not rerun those passed checks or infer real settings UI/installed app
acceptance from them.

### 7. Wrong / Correct

```ts
// Wrong: the renderer supplies its own permitted base.
assertWithinProject(projectPath, projectPath);
return openClosureDialogueHost({ projectPath });

// Correct: the existing host-owned roots and realpath containment are checked
// before both cached-host lookup and first host construction.
assertSafePath(projectPath);
assertWithinProject(projectPath, join(projectPath, '.orison', 'mcp.json'));
```

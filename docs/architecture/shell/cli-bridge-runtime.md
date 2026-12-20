# CLI bridge runtime contracts

## 1. Scope / Trigger

Applies to `antigravity-cli`, `codex-cli` and `claude-code-cli` carriers selected through the existing model settings and used by native dialogue, child and creative consumers. This is the approved contract for task `10-11-cli-bridge-parity`; implementation and acceptance remain in progress. It does not assert that every provider/version is qualified.

On 2026-11-08 the user superseded earlier budget enforcement: internal deadlines, visible-round limits, soft token limits and reservation arithmetic are observational. They cannot deny startup or continuation, abort generation, configure SDK maxTurns/parser stops, or discard a valid completion. Keep finite DTO values and actual/unknown usage without Infinity, giant limits or a per-carrier opt-in. Authentication, exact original-run/source/tool authority, owner identity, caller cancellation, physical provider limits and transport/setup/cleanup timeouts remain independent. Historical sections below do not reintroduce generation budget gates.

## 2. Signatures

Public contracts live in `packages/shared-contracts/src/contracts/cliBridge.ts`:

```ts
type CliObservedBudget = {
  mode: 'cli-observed';
  deadlineMs: number;
  maxVisibleRounds: number;
  softTokenLimit?: number;
  reservationTokens: number;
};

interface CliTurnCallbacks {
  onVisibleRound(eventId: string): void;
  onUsage(usage: GenerationUsage, eventId: string): void;
  onModelIdentity?(identity: { requestedModelId: string; reportedModelId: string }, eventId: string): void;
  onInputMediaAccess?(): Promise<void>;
  onDelta(field: 'text' | 'reasoning', text: string): void;
  onAssistant(batch: CliAssistantBatch): Promise<readonly CliToolReply[]>;
}
```

`CliProviderAdapter` exposes `discover`, `runTurn`, optional `refreshTools` and `cancel`. Register a provider once using `registerCliProviderAdapter` in `shell/main/runtime/cliBridge/providerRegistry.ts`; installation performs no inference or import-time process startup. `runTurn` takes required `budget` and trusted `nativeReference`, selected provider/model/config, committed native transcript, finite current tools, supported generation controls and AbortSignal.

## 3. Contracts

- `deadlineMs` is a finite positive integer observation and may already be past. `maxVisibleRounds` is a finite positive integer observation without an execution ceiling. `softTokenLimit`, when present, and `reservationTokens` are positive integers. No missing/unbounded default is permitted for the CLI budget.
- Construct the budget mode from the host-resolved CLI protocol and admitted run. A renderer payload, provider opaque ID or model output cannot switch an HTTP request into this exception or supply its authority.
- `reservationTokens` is a native policy allocation, not evidence of a remote hard upper bound. Keep it associated with the same original run, attempt and hold. CLI source witnesses must qualify that exact association; never fabricate `GatewayModelHardLimits` to satisfy a hard-limit branch.
- `onUsage` receives adapter-normalized invocation cumulative snapshots and stable event IDs. Deduplicate delivery and preserve reported input/output/cache/reasoning fields. Do not add both cumulative and per-response totals. Missing usage remains absent/unknown. Overrun is stored at its actual value, including a value larger than the reservation; do not clamp it or discard it as an impossible hard-limit violation.
- A terminal usage total is fully known only when `CliTurnCompletion.usageComplete === true`. An interrupted response or a reconstruction that lost an earlier usage report keeps the observed partial total and the native reservation pending; a later response total cannot prove the whole invocation complete. Preserve cache-write usage separately without adding it again to a provider-reported total.
- Observe actual visible rounds and cumulative usage even beyond the recorded allocation. Missing usage stays unknown. No internal budget timer, remaining-round/token calculation, SDK maxTurns, parser limit, media request window or completion clock check may control generation. Preserve real cancellation, source invalidation and provider failures.
- An assistant/tool boundary does not prove a physical model request. Record one external invocation with correctly bound native assistant/tool projections; do not manufacture additional physical attempts or double-charge usage for those projections. Internal hidden requests remain unobserved.
- `onVisibleRound` marks an actually observed assistant/request or complete facade boundary before its effects or continuation. Use stable invocation-local IDs and the same ID when the corresponding `onAssistant` also declares `assistant-round`, so both observations do not consume two rounds.
- `onAssistant` receives the complete known parallel batch with stable IDs and JSON-object arguments. Await its ordered replies. The native host must commit facts, execute existing source/policy/author/effect gates, refresh the tool face and admit continuation before returning replies to the CLI. Cancellation or a successor denied by real source/permission checks must not release a result that starts another provider request.
- A pinned provider may expose separate tool RPCs serially without exposing its remaining response items. An explicit Closure `calls[]` facade defines one complete visible batch. A later, previously invisible RPC is a separate `tool-boundary` under the same invocation, with fresh native validation before release. Do not infer a hidden complete physical response from the first RPC or use timers to guess batch completion. If tools change, interrupt the old turn and await termination before an exact reconstruction; queued old-schema calls cannot gain new authority.
- Provider thread/turn/item IDs only correlate execution. Recovery uses an exact native committed cutoff and proven provider anchor or tested safe reconstruction; no private CLI history, latest-item guess, text matching or unknown-effect replay.
- Safe reconstruction may serialize the ordered native transcript as explicit history data when the public provider cannot seed native assistant roles. Preserve roles, tool call/result/error relationships, author decisions, media and the exact cutoff; keep current system/user instructions separate and never execute history. Prove the actual provider input contains those fields and excludes later branches. `exactResume` then means accurate native continuation/reconstruction, not a claim of provider-native session resume or identical HTTP wire roles.
- Native system/directive entries belong in the invocation system envelope. They must not displace the current user message as the end of the ordered non-system transcript, and must not be duplicated in both the envelope and transcript.
- Discovery separates executable/version, authentication/readiness and catalog entries. A bundled catalog returned while unauthenticated is not a successful connection. Catalog entries may be selected and saved as unverified configuration; selection does not grant dispatch. An unavailable selection remains visible with its status and is never silently replaced.
- Authenticated catalog discovery awaiting a first real request is a distinct pending state, not a connection failure or a successful model entitlement check. Allow the bounded first request after normal per-turn qualification; do not require a success receipt that can only be created by that same request.
- Settings, dialogue, tool/author controls and usage views reuse existing API components. CLI budget wording must state that these figures are observations and do not stop generation. Unknown usage is not zero or an invented subscription cash cost.
- `generation.responseMode` retains its existing transport meaning: `'json'` is the non-stream response path, not a request for JSON content. Only an explicit `generation.outputSchema` requests structured model output. Ordinary synchronous text helpers must not acquire an object schema or JSON parsing requirement merely by selecting a CLI.
- Process profiles/config/IPC are app-owned. Read only the selected authentication reference and necessary allowlisted credentials; never copy a private CLI home/history/plugins recursively. Remove only owned resources. Version/tool-isolation qualification is independent of the approved budget exception.
- Claude Code may use the user's default or explicitly referenced third-party API configuration. Project only the required endpoint, authentication and model mappings into the owned execution environment. Discovery and invocation must resolve the same configuration source; expose only typed source identity and a sanitized endpoint origin. A configured token or CLI-reported provider label does not prove backend model identity or generation success. Never inherit unrelated settings, hooks, plugins, permissions or history.
- Preserve the admitted requested model separately from provider-reported model IDs. A third-party API gateway may legitimately return a different backend ID for a selected Claude alias. Identity events must match the admitted requested alias, use stable event IDs and preserve contradictory/partial evidence without replacing original authority. Reported IDs are provider claims, not independent proof of model weights or a basis for inventing API cash prices. Persist requested provenance and optional reported IDs on the exact assistant entry, including reload/hydration; changing current role assignments must not relabel old answers.
- Retain the first provider failure and any observed usage/identity through cleanup. A subsequent SDK close, pipe teardown or cancellation exception must not mask the original typed failure as a generic abort or erase already reported consumption.

## 4. Validation & Error Matrix

| Condition | Required result |
| --- | --- |
| Invalid protocol or malformed observational budget DTO | Reject before provider inference; no tool effects |
| Discovery not ready but claims an available model | Registry rejects `cli-discovery-availability-without-readiness` |
| Discovery protocol differs from request | Registry rejects `cli-discovery-provider-mismatch` |
| Duplicate adapter registration | Reject `cli-provider-already-registered:<protocol>` |
| Tool isolation unverified | Dispatch remains blocked; CLI budget approval is not tool approval |
| Unsupported explicit generation/output/thinking control | Typed capability rejection before dispatch; never silently ignore |
| Usage reaches soft limit / visible rounds exceed allocation / observed deadline passes | Continue qualified generation and deliver the valid terminal; retain actual counters and known/unknown effects |
| Duplicate usage event | No additional accounting; conflicting identities must not overwrite accepted facts |
| CLI disappears during author/tool wait | Settle owned waiters, preserve native effects/unknown and surface failure |
| Next turn after cancellation | Fresh invocation state; no inherited cancellation or exhausted counters |

## 5. Good / Base / Bad Cases

- Good: a CLI response reports120 tokens against a100-token soft limit. Store120, continue qualified tool replies/generation, and preserve already committed tool facts. Display the CLI policy accurately.
- Base: an authenticated CLI returns text and no usage. Complete the text when the terminal result is valid, retain unknown usage, and retain independent source/cancel/auth checks.
- Bad: invent a100-token remote upper bound, trim reported120 to100, charge each native projection as another physical model call, or drop author/source checks to let writing proceed.

## 6. Tests Required

Use actual native SQLite/admission/tool wrappers for integration assertions, with controlled remote replies only. Cover ordinary dialogue and write-chapter/child source qualification, same-attempt projections, exact entry mapping, parallel batch reply ordering, duplicate calls, permission revocation, author wait cancellation and unknown recovery. Prove parent/child accounting does not reserve the same allocation twice or bypass ancestor authority.

Budget tests cover actual continued output after exceeded rounds/tokens/deadlines, cumulative/duplicate usage, unknown usage, valid terminal delivery and summary/fallback/media consumers. Keep source/auth/permission denials, cancellation partials and next-turn isolation. HTTP/API physical-limit checks stay independent of internal accounting. Provider fixtures and real authenticated UI acceptance are separate evidence; the25×3 task matrix is the product gate, not a model-catalog handshake.

## 7. Wrong vs Correct

Wrong: `toolBoundaryCount === physicalModelRequests`, `usage ?? zeroUsage`, or refusing every normal CLI turn solely because its opaque internal loop has no hard token ceiling.

Correct: use the explicit `cli-observed` policy approved by the user, preserve unknown/overrun truth, and enforce the remaining native authority and lifecycle gates. A future genuinely strict CLI mode requires a separately verified hard contract; the current soft policy must not be advertised as one.

## 8. Qualified Antigravity discovery and selected login source

Resolve PATH executable names to a canonical absolute file before version, pinned-binary qualification, catalog discovery or invocation. A matching version alone cannot qualify a different binary. Discovery returns the resolved path for readonly installation diagnostics; automatic settings retain absent executable intent and explicit pins remain unchanged (section27).

Antigravity `configRef`, when supplied, names an absolute `.gemini` login directory. Discovery and invocation use the same source; default selection uses the current home `.gemini`. Missing default login and an invalid explicit source are different states. Read only regular, non-linked `oauth_creds.json`, `google_accounts.json`, `antigravity-cli/antigravity-oauth-token` and `antigravity-cli/installation_id` (each at most1MiB). Reject linked source/nested directories. Copy credentials only into the owned invocation profile. Native settings retain only the necessary `modelProvider:'gemini'` route selector from a regular settings file of at most64KiB; private permissions, hooks, plugins, MCP and history are excluded. Corrupt or unreadable selected routing configuration refuses rather than silently selecting another route.

The selected source and owned profile must not overlap in either direction. Scope checks use the existing native-realpath ancestor walk, including Windows long/8.3 aliases, before any profile writes. Source files are never rewritten or removed. This exact1.3.3 qualification is not a promise for other platforms/binaries.

Installed-CLI tests must explicitly select a credential-free synthetic source and verify the owned Gemini loopback route before spawn. Missing route, unexpected traffic or non-fixture text stops the whole cohort. Fixture/configuration mistakes are retained as failed evidence; unknown real consumption is not retroactively changed to zero.

## 9. First failure through owned cleanup

Native turn cleanup always releases its own bindings. A secondary external-close failure must not replace an already selected provider-error or aborted outcome. A close-only failure after an otherwise completed turn still rejects outside the `finally` block. Preserve original attempt/usage/unknown facts; cleanup failure is not proof of no remote consumption. The real native SQLite regression is `shell/test/piDurable/nativeCliCleanup.test.ts`.

## 10. Internal API tuning defaults and explicit controls

Internal producer temperature and output-size defaults are API tuning, not author requests. Carry them separately as `PiNativeApiDefaults` or `apiDefaultMaxOutputTokens`, and apply them only after resolving an HTTP protocol. Story extraction, lint classification, material generation, craft distillation and deconstruction share this rule. A CLI role without a configured thinking choice uses automatic CLI behavior; an effective native `off` default must not become an explicit unsupported CLI control.

Preserve explicit generation controls and output caps. Unsupported CLI controls still refuse before dispatch. Qualified Claude output caps, including configured model caps frozen at operation intake, remain effective. The pipeline call's `maxTokens` is an internal API default; `maxOutputTokens` is its explicit control. HTTP caps remain subject to the same trusted hard model bound and original finite operation budget; separating defaults does not weaken these checks. Resolve a producer's selected model once rather than sampling a rotating pool twice.

## 11. Frozen supplied thinking in native witnesses

CLI turn controls store both the effective native `thinkingLevel` and the original `suppliedThinkingLevel`. Native author proposals, operation/tool/vision witnesses and attached admission checks must project the frozen supplied CLI value: `null` means no explicit author choice. They must not pass an effective `off` default as an explicit choice or replace the original choice with a physically selected fallback's optional control. Missing or malformed supplied-control snapshots refuse.

Keep the original witness matcher strict for caller-supplied controls. Explicit attached thinking that differs from the admitted original still fails before provider work. The actual SQLite producer regression covers all three CLI providers through `creative_brief_update` handler, proposal publication, author decision and field application, while confirming the explicit mismatch refusal.


## 12. Committed native completion with unknown CLI usage

A valid native run ending and complete provider usage are separate facts. Keep incomplete CLI consumption and its conservative hold unchanged when a trusted terminal tool or native boundary ends the run. Do not label this internal owned shutdown as an author Stop, invent a provider final response, set usage to zero or mark the unknown charge settled.

Author-source consumption may accept an unknown CLI attempt only after the same transaction verifies the exact original done submission, final assistant entry with that invocation attempt ID, and its non-aborted completed producing generation. `cliNativeCompletion` is a persisted receipt of these facts; it is not independently sufficient. Recheck the original records, current actor/project/model/source revisions, cancellation and the exact committed proposal/tool result at action consumption. Historical receipts without this field may be derived from those same immutable native records. Provider-error/unanswered, cancelled, wrong-entry or damaged origins still refuse. HTTP hard-bound/settlement rules remain separate.

An interrupted `ask_author` is never resumed. A recovered card Submit is a new explicit human decision: validate its exact assistant/call/tool/result locators, non-cancelled interrupted task, absence of a committed answer or newer author input, and stable de-duplicated request ID. Freeze the source hash into the new authority and recheck it at model admission. Use a fresh run budget/deadline; the previous model invocation's expired deadline is not a question expiry. Do not revive its task, grant, reservation or cancellation state. Hydration alone must not dispatch a model.

## 13. Input-only image transport controls

Providers receive only already admitted and prepared image bytes. Invocation-private input image delivery is a transport control, not a Closure project effect or a synthetic native tool occurrence. It must not add arbitrary filesystem/URL parameters, private MCP access or builtin effects to a text-only face. Every delivery awaits `onInputMediaAccess` for the exact active original attempt, current authority/consent, cancellation and retained source-byte checks. Closed/rebuilt epochs must invalidate the old lease.

Count real observable media control responses. Qualified `inputMediaMinimumRounds` may increase only an internal implicit one-shot default when current, seeded or committed input contains images; the native logical one-shot still returns one result. An observed one-visible-round allocation does not refuse image delivery or its subsequent answer.

When the selected model supports native images, pass the admitted original pixels to that model. Do not require a separate vision role or substitute a caption. Normal App qualification must leave the separate vision role unconfigured and prove the selected model receives and understands the image. A relay is reserved for a model without native vision and must be visible as a relay. Only a request that requires such a relay should report an unconfigured vision role as a configuration error; never drop images or classify absent configuration as corrupt authority.

Main's admitted native CLI vision branch uses `AgentImagePartsCore.prepareOriginalImage`, installed as `prepareOriginalVisionImage`. Validate canonical base64, a supported actual format with matching declared MIME and successful local decoding, then retain the original bytes without resize or re-encoding. Decoded original file bytes across current and committed history are bounded to 8MiB per delivered input, including repeated parts even when a per-input memo supplies the same bytes. Oversize, undecodable/corrupt data or MIME disagreement refuses before provider release. A missing original preparer cannot fall back to the old normalizer. Recheck native source-byte identity, current authority/lease/epoch, cancellation at existing continuation/media gates; budget values remain observational. HTTP direct images and nonvision relays retain their existing normalizer; a relay never becomes a way to claim that the selected native-vision model received the original pixels. Kernel doubles do not qualify an installed CLI, a platform decoder or normal App image understanding.

Claude's installed CLI transforms large base64 images. Its image-only private transport instead gives the SDK public URL sources from a random per-invocation closed set. These URLs are correlation, never authority, and must neither be fetched by the CLI nor reach the selected upstream endpoint. Bind every occurrence to the exact admitted original bytes/MIME/order/current-or-history origin; allow at most eight parts and the same aggregate 8MiB. Replace only their exact JSON source spans before release, preserving all other raw JSON tokens and model/tool/control values. Missing, duplicate, reordered, foreign, extra or malformed image sources, duplicate JSON keys, escaped nonce leakage and changed original native controls refuse. Keep finite body/depth/node limits. Freeze selected endpoint and opaque authentication only in the prepared profile's memory; do not expose credentials or credential-derived identities through facts/logs/DTOs. Await existing `onInputMediaAccess` and prepared source assertions before upstream connection and again after connection before any body. Continue cancellation/source checks during response delivery with independent transport timeouts; close invalidates the listener/URLs and all owned sockets. No redirects, retry, alternative model loop, budget/round extension or global/profile write is allowed. Image-free calls remain on the existing path. Synthetic official-origin OAuth header forwarding is not real account/refresh/vision-entitlement qualification.

## 14. Pinned Codex agent switch

On pinned Codex `0.162.0-alpha.17.2`, the owned profile explicitly sets `agents.enabled=false`. Fresh qualification requires the effective `config/read` value `agents.enabled === false`; feature switches alone are insufficient. This narrow configuration proof does not qualify broader hidden/namespaced child behavior: M22 remains pending. Keep the foreign event/effect guard and do not repeat a platform-rejected probe merely to finish acceptance.

## 15. Antigravity failure and transport waits

An Antigravity ERROR envelope may report `error` separately from an empty `response`. Preserve that failure, with a nonempty terminal-status fallback when both are blank. Classify it into a finite safe category for the native error; do not log raw error bodies that may contain prompts, image data or credentials. Fixed stage names, correlation IDs, counts and booleans may identify the last completed transport boundary. Missing old diagnostics cannot establish a historical provider cause.

The native MCP server answers `initialize` only after its existing authenticated bridge hello succeeds. This exchanges no tool call, author content or media and grants no execution authority. A rejected or unavailable bridge cannot produce a successful initialize response; EOF or cancellation cannot complete it later. The legacy server keeps its existing lazy connection behavior. This channel handshake does not count as a visible model round or prove that the CLI initializes MCP before author stdin; the actual installed consumer must establish that ordering without bypassing the author-input barrier or extending its original deadline.

A rejected native dispatch promise must terminate the owned invocation and retain the first failure, including when tool-face reconstruction was also requested. Withholding its reply while leaving the CLI alive until the overall deadline is not sufficient. A missing stdout/RPC ordering barrier has a bounded wait and never releases an unqualified tool result or successor request. Ordinary typed Closure tool error results remain model-visible replies; they are distinct from rejected dispatch promises. Preserve original usage and unknown consumption through all cleanup paths. The installed and native regressions live in `shell/test/antigravityNativeAdapter.test.ts`.

## 16. Native chapter node locators

Native chapter callers must not require the legacy MR-1 bridge to be installed. The actual chain runner supplies a separate nativeExecution locator from the exact chapter operation execution key, project/business parent, current node and logical revision. Persist node completion/revision in the native chain checkpoint; incomplete redelivery retains the locator and successful deliberate reentry increments its revision. Reject conflicting checkpoint scope before dispatch. This is only a call/replay locator: every model, child and effect still consumes the original native operation/source/role/budget/ancestor/cancellation checks. Do not turn this locator into a grant or populate a fake legacy identity. Keep legacy boot-lane behavior unchanged.

Cover the actual runChain/AsyncLocalStorage path with the legacy bridge absent, plus real native SQLite plan→writer child and cold checkpoint continuation. A fixture that supplies a fake bridge identity cannot qualify this product boundary. Offline gateway fixtures must call the same native preparation assertCurrent as the production transport before simulating a paid response.

## 17. Exact native fork accounting and phased child context

A branch selects its immutable native parent entry cutoff, never the latest or unique whole-session budget. Read the selected entry's actual producing task/input and exact original binding, including a qualified external invocation alias when the assistant belongs to a synthetic native generation. Preserve every original hold, incomplete/unknown consumption, violation and late fact. Current source/ancestor actor, project, permissions and cancellation still qualify the fork and each subsequent physical dispatch. A fresh manual compaction budget does not replace the selected message's original budget. Reject missing, corrupt, ambiguous or foreign source proof before dispatch.

A chapter's first real paid work consumes the original live write_chapter occurrence when the parent submission remains placed. The selected role, candidate manifest, source basis and local-root binding all come from that admitted original. Do not replace the live proof with a session string or require a fictitious completed parent.

Later writer phases/parse repairs retain one logical context while using separate native children, so no phase overwrites the first original's model/assignment. contextContinuation names only the exact predecessor child session/request; main derives and verifies its committed answer cutoff, current source/cancellation and qualified operation lineage/original budget, then uses the existing native fork. Arbitrary caller cutoff/history seeds and priorMessages are not authority. Reject a foreign project, different budget, same-budget unrelated operation, cancelled source or missing predecessor with zero new paid attempts. Hydration does not execute a model. Actual HTTP work remains strictly bounded; incomplete CLI usage remains unknown with its conservative hold after successful native completion.

The trusted mode resolver may return undefined for HTTP. A CLI without a qualified mode must explicitly refuse before paid dispatch; a nullable resolver never sends CLI into the HTTP-only carrier.


## 18. Mixed HTTP-primary and CLI successor accounting

Keep the admitted original model, provider assignment, source, run budget and permissions unchanged when selecting a configured fallback. Qualify each exact successor in main before a new physical admission. Eligible authentication/quota/network/server/timeout failure can switch only before visible output or any committed native tool batch/effect. A previous released HTTP response remains a barrier across later HTTP rounds; resetting a per-request stream cannot erase that barrier. Cancellation and source changes still refuse.

Every HTTP request retains its trusted validated-hard-model-limits hold and native preparation checks. A healthy HTTP primary with a configured CLI fallback does not acquire a CLI deadline or soft-limit interrupt before any CLI invocation actually starts. Existing API tool/author waits remain under their own caller/native limits. Once selected, a CLI and its observable successors use the approved finite deadline/visible-round/observed-usage policy. Recheck remaining time, visible rounds, source/consent/cancellation and observed threshold before admitting the successor. Do not create a zero-remaining-round paid attempt.

Only the internal implicit one-shot default may allocate a finite slot per explicitly configured successor, with qualified image minimums and captured role bounds respected. Explicit ordinary or captured one-round constraints remain one round; never increase an author limit to make fallback pass. One logical result is not proof of one physical request: preserve all independently admitted actual attempts and every unknown/incomplete hold.

The read-only operation accounting DTO preserves its original modelRef/providerId and adds physicalTarget for the main-recorded selected protocol/ref/index. This is target provenance, not a new grant, verified backend weights or a cash price. Validate it against the immutable selected fallback list and the corresponding strict HTTP or CLI observed hold. Retired/failed external attempts may identify their original input via the exact stored invocation/submission/task relationship; do not guess from provider prefixes or latest input.

Preserve observed partial HTTP usage even when settlement is unknown. The business projection may report those observed tokens, with hasUnknown/estimated and the full original reservation still present. It must not settle, release, clip or repair the hold. Actual CLI observations also remain separate from billing completeness; no reported-model API cash pricing is invented.

## 19. Captured API-default provenance

NativeConfiguredRole keeps author/explicit maxOutputTokens separate from apiDefaultMaxOutputTokens. It also records only temperature/cacheControl keys contributed exclusively by apiDefaults; an explicit key remains explicit even when its value equals the default. The original full HTTP generation and physical output cap stay frozen and effective. Parse these additive main-owned fields strictly.

The existing private operationCalls carrier mints the corresponding API-only cap/control metadata before dispatch. Preserve it in the immutable source/controls for exact replay and authenticated attached children. An ordinary renderer/model DTO cannot select this metadata. On a CLI successor, remove only the main-proven API defaults; preserve supported selected-model caps, author caps, explicit requested caps and the successor's own thinking control. Unsupported explicit controls must still reject before provider dispatch. The strict original matcher and HTTP bound remain unchanged.

## 20. Exact read-only author presentation

readNativeSessionPresentationWitness is main-only and consumes one readonly storage snapshot. Validate exact business/native mapping, stored actor/project/read permission and every actual fork ancestry cutoff. Return only conversation/ranges or a rejection; no model/run/attempt/grant/decision. Cancellation can remain visible as committed or uncertain history. Actions still consume their independent current source/execution gates. Exclude source and publication facts after an ancestor cutoff; parent_business_id alone does not establish descendant origin.

An untouched native fork may have empty own permissions before its first admission. Display its exact committed ancestor range only if it has an actual fork parent and no local input submission, entry, binding or attempt. All ancestor identity/read/cutoff proofs still apply. Never write an own permission or use this display exception as execution authority. Once local work exists, empty own permissions reject. Reuse DEFAULT_NATIVE_DIALOGUE_ACTOR rather than trusting an actor claimed by storage. Explicit author actions may use ensureAuthorApplicationLane to initialize the existing lane; passive session-pending must not open/recover an execution host or dispatch a model.

## 21. Attached child origin and own visibility

A strictly qualified attached child's immutable binding records the exact parent business/native session, original request, live occurrence and original binding hash. The parent's tool-visibility revision describes the parent's live face; it is not the child's own refresh state. Remove that inherited per-conversation marker after the full parent proof, then mint an own marker only for an actual own candidate/resolver pair. Keep the missing-own-state rejection intact.

When later tools/author sources consume the child, requalify the captured parent chain with a bounded visited set. Verify the exact hash, map, input/model/controls, declared occurrence, budget equality, current ancestor permissions/source/cancellation and completed or genuinely live original. Never reconstruct a parent from a session string, latest row or shared budget alone. Legacy missing origin proof and damaged/cyclic/foreign chains refuse. Child publication/read-only presentation and subsequent action remain distinct qualifications.

## 22. Family projection and runner delivery

A complete native family usage scan may exclude a terminal failed/aborted conversation only after its complete committed input/immutable binding set positively proves it unrelated. Missing/corrupt related binding/map/hold remains a refusal, not complete zero. Original unknown rows remain unchanged.

The actual native chain runner increments the exact node revision for deliberate completed-node reentry. Incomplete delivery retains that revision and can consume its exact already committed answer without a second paid charge. Cold process verification uses the correct Electron SQLite ABI and a runtime-only environment allowlist; never audit a full inherited credential-bearing environment. Before a real generation dispatch, persist nativeInputOrigin on that exact attempt only after the existing native preparation/source/domain checks. It freezes the exact conversation/task/request/submission/input entry plus immutable binding and input-entry hashes. Settlement retains this fact together with every original hold/late/unknown observation. Generic multi-input frames cannot mint a single-input origin.

Early committed tool-assistant/tool-result forks can then validate that originating input after vendor memos retire. All physical rows for the exact task must agree; missing, corrupt, ambiguous or foreign facts refuse. For later logical CLI generations, follow only their completed result entry's exact external invocation alias to the real physical task; this is an accounting link, never another physical attempt or execution grant. Revalidate task completion/non-abort, submission, frozen input/binding, exact holds and current source/ancestor/cancel gates. A newer turn or manual compaction never replaces the selected entry's budget. Legacy early HTTP entries without durable proof remain explicitly unprovable; do not repair them with a latest/unique-budget guess.


## 23. Caller-specific finite JSON completion

Only the trusted decon p1b facts and native reader-audit JSON callers may request version1 jsonCompletionAllowance with source decon-p1b-facts or reader-audit-json-repair. The schema accepts no arbitrary round count or extra field. responseMode=json remains transport semantics; outputSchema, model parameters, prompt strings or an ordinary one-shot source label do not mint this allowance.

Main admits it only through the existing private qualified operationCalls carrier. Validate the captured operation/role/source and exact actual caller locator: decon/extraction ends extraction:p1b:<nonnegative unit>:call-sha256:<64hex>; chapter-chain/multi-review ends node:multi-review-agent:revision:<positive>:call:<positive>. Reader node scope is checked by the actual native chapter producer, whose bounded schema-feedback loop preserves the proof. Other decon passes and chain nodes reject it. Freeze the detached proof in original controls, source revisions and canonical assignment; cold replay, adapter rebuild and fallback use the same original invocation facts. A new child/caller cannot borrow its parent's allowance. Unsupported, changed or corrupt proof refuses before paid dispatch. Old no-proof requests retain their original one-round identity; do not upgrade old failed/unknown rows in place.

The qualified internal CLI one-shot default allows exactly two visible responses, subject to smaller explicit/captured/research bounds and the existing finite absolute invocation deadline, source/epoch/cancellation, observed-token threshold and conservative reservation. A smaller captured one-round bound is an honest refusal. HTTP remains one strictly bounded response, and each provider's existing supported per-request output cap remains effective. A third visible response is refused/interrupted; it may already have started inside the opaque CLI. Never claim a strict whole-call token cap, zero hidden overrun, or that a second response is the same physical request. Preserve both observed response IDs/counters and incomplete/unknown holds. Known partial usage is not discarded when continuation fails; no clipping or zero-usage replacement.

Main may pass that exact detached, frozen proof to `CliTurnInput.jsonCompletionAllowance` as the caller's JSON purpose. It is not another permission, an adapter-supplied proof or an increase in the observed budget. Ordinary calls omit it; replay and fallback retain the original proof. Claude's automatic thinking for these qualified JSON callers (or explicit outputSchema) may reserve output space for the answer under an existing finite per-request cap: use at most one quarter for supported fixed thinking, or disable automatic thinking when the SDK cannot honor a legal bounded fixed budget. Explicit off, numeric/custom budgets and named non-auto levels remain unchanged. Ordinary auto calls remain unchanged. This is a default allocation for auto, not a hard remote reasoning/token guarantee; retain actual usage and reject exhausted visible rounds exactly as before. `responseMode=json` alone never selects this behavior, because it is transport semantics. HTTP generation/admission is unchanged, and no schema is added to a caller merely to select this policy.

P5 Markdown book-reading uses a separate strict `markdownOutputAllocation={version:1,source:'decon-p5-book-reading'}`. Only the real captured main decon/writer-draft `p5:book_reading:all` producer, exact system/user hash and qualified operationCalls identity may mint it; freeze its separate revision and original turn controls, revalidate on cold read, and refuse ordinary/forged/foreign/changed or missing proof before dispatch. It never enters the JSON two-response branch. With the same finite original output cap and generation thinking auto, Claude requests disabled thinking for this P5 purpose to prioritize Markdown space; this is an internal auto policy, not a reinterpretation of explicit author controls. Qualified JSON callers retain their separate one-quarter allocation. Without a finite original output cap, the qualified hint keeps the existing SDK auto mapping and does not create a cap; marker/source checks still apply. No JSON schema, format tool, new round, deadline, budget or effect authority is introduced. Explicit off/custom/named controls, normal dialogue and HTTP remain unchanged; provider noncompliance still refuses at the original bound with observed usage and unknown holds preserved. An SDK disable acknowledgment or omitted wire thinking field is not proof of a third-party backend's disabled reasoning; controlled actual wire qualification must distinguish explicit disabled from omission/remaining effort. Old no-proof failures cannot be upgraded or settled by this policy. The historical2835 all-thinking failure lacks raw wire and does not prove that the service ignored2048.

Claude's official zero-effect output format uses the detached exact explicit object schema first; otherwise these two qualified purposes select their canonical shared wire schemas. Decon p1b uses raw segment `paraRange`/`quote` facts with a nonblank synopsis and the five existing collections (empty arrays valid), not persisted span records. Reader-Audit preserves open verdict/dimension names, defaultable collections, grounded finding fields and the existing enum vocabulary. Its existing parser, defaults, clamps, source grounding and business routing remain authoritative. A syntactic object such as `{}` is not a complete p1b/review answer. Invalid format calls may only receive the SDK's correlated local denial and consume the same original response/deadline allowance; they never enter a Closure effect callback.

A complete first visible JSON object followed by the SDK's official format call is supported only by a lossless identity proof within the same original invocation/session. Compare the entire original text, raw streamed format arguments and terminal value before schema/default/coerce/strip/repair. Each raw object must first pass its own unchanged complete canonical-token proof (apart from insignificant JSON whitespace outside strings); never sort raw input before that proof. The subsequent complete value comparison ignores only object-key insertion order recursively, requiring the entire exact keyset and all values, with arrays still ordered. Preserve the original text byte-for-byte and emit it once. Reject different/extra/missing keys or values, reordered array items, noncanonical raw tokens, duplicate keys, prose/fences/another object, nonfinite numbers, unsafe integers, -0 or any numeric token normalization (including rounded long decimals and1.0/1e0), isolated surrogates, missing raw argument proof, depth above64 or more than16384 proof nodes. Finite canonical decimal tokens such as0.1,0.125 and1.25 are allowed when the complete token re-encoding is unchanged. Bind failures expose only missing-raw / preceding-notcanonical / complete-value-different / raw-control-notcanonical enum sub-reasons through the existing error reason, never bodies or secrets. Never take a subobject or ignore fields. Only a first completed end_turn/stop_sequence text response with no effects and one following bare SDK format control can qualify; mixed Closure tools, forged names, capped prefixes and initial-block history loss still refuse. Both real response IDs count, a third remains refused, and opaque SDK requests already started before rejection remain unknown consumption. This qualification neither changes the native budget nor settles any historical failed/unknown attempt.


## 24. Explicit decon Continue and pure model retry

Normal main decon:start captures failed/capped/interrupted unit locators from the stored pass ledger only after the successful author transition. Client-supplied unit lists or model tags are not retry authority. Running/done no-op requests issue no new action. Completed steps retain their existing output/hash and skip generation. A process-local opaque WeakMap capture carries the exact project/decon root locator, server UUID action and eligible units through the existing native pipeline; a serialized kind object cannot mint it.

A retry still requires the genuine original operation/source/actor/project/role/budget and current ancestor/cancel qualification. Read every exact step-family binding/attempt in a bounded snapshot: immutable original model choice and budget must match; tools/effects or live paid tasks refuse. Done or terminal unanswered pure model inputs may be retried by the explicit author action, without changing their native record, partial usage or unknown hold. Missing/corrupt/foreign/in-flight provenance is not repaired. Do not automatically upgrade the old no-proof JSON call.

Allocate a stable next ordinal for that author action and its existing bounded relative length-repair attempts. Persist the action/ordinal/logical-call evidence in the new canonical source binding. Fresh author-attempt native conversations prevent accidental delivery or revival of the old input. Same-action redelivery reuses its exact committed result; a new successful author action gets a distinct ordinal. Preserve the original budget rather than selecting a latest plan, retain all unknown reservations, and let the existing native admission reject an exhausted domain. Changes to current task-model settings do not replace the original frozen role/model; HTTP retries retain validated hard bounds and per-request caps. The opaque retry is for pure model requests and cannot replay an unknown tool/effect.


## 25. Chain requested-model presentation facts

`PiNativeTurnEvent.model_selected` is emitted by the main host after its original/source/budget choice has been normalized, before provider dispatch. It attests the requested route only: it is not authentication, successful inference or remote weights proof. One-shot callbacks carry the detached main fact; consumers cannot use it as execution authority. External fallback target selection may precede the terminal fallback diagnostic; pure HTTP fallback diagnostics remain anchored to the committed provider response. Consumers match exact run/node/role/phase and from/to, rather than assuming adjacent event order.

The actual `RunSnapshot.runId` is the chain presentation identity. `nativeExecution.executionKey` and the operation budget are separate execution locators and must not be relabeled as this run ID. `chain-model-selected` has strict shared shape `{runId,nodeId,role,phase?,modelRef,source:'native-frozen-selection'}`. Writer header uses only `draft-writer-agent` / `writer-draft` / `writing`; selfcheck uses `writer-selfcheck` / `verification`; declaration and other nodes cannot replace the writing selection. All newly emitted delta/done/artifact/tool/fallback boundaries carry their real run ID, including resumed-prefix done events emitted after the new run starts.

Native chapter operation state stores detached `modelSelections` and `modelFallbacks`, including scoped fallback reasons/from/to. Existing chain checkpoints retain them. The committed `write_chapter` result metadata projects `chainRunId`, `chainModelSelections`, `chainModelFallbacks`; `summary` contains the same facts under `runId`, `modelSelections`, `modelFallbacks`. Cold session history reads these exact tool-result facts; missing or malformed legacy facts stay unknown. Never infer historical identity from current task role settings. Changing this presentation data cannot mint a grant, revise old controls or clear incomplete usage/holds.

Explicit resume does not rewrite the paused tool-result metadata. The workflow persists a display-only `SessionMetaState.chainModelHistory` row for each exact actual run, scoped to its project/session and strict matching selection/fallback run IDs. Cold `get-session` exposes it through the existing session projection without `ensureHost` or generation. `updatedAt` is the actual producer observation/persistence time; a running update is not a terminal timestamp, and a late running projection cannot restart a finished/paused row. Legacy absent timestamps remain unknown. Fork creation does not copy this parent-latest field; both persist and cold-load normalization reject copied foreign-session/project/mismatched-run rows, including spread/disk-clone paths. Native checkpoint/committed tool facts remain immutable and independently qualified for execution.


## 26. Frozen child candidates and current visible tools

A captured operation role's complete ordered candidate descriptors and the current caller-visible tool subset are different facts. Main-only `readNativeOperationRoleToolCandidates({operation,role,toolOccurrence?})` projects detached candidates from the exact qualified original operation/role/live producer. The per-project host facade forwards this port. Missing, unplaced, foreign, uncaptured or cancelled originals remain refusals; the returned array is data, not an execution grant or permission upgrade. Main still requires exact candidate equality and descriptor-exact visible-subset membership at child admission.

YAML explicit-system chapter children carry those original candidates separately from `allowedTools` and the live ancestor/skill/permission filter. In suggest mode the Director's four frozen candidates may include info-release/emotion proposal tools while only its two cognition reads are visible. A readonly transition or text-only consent can reduce visible tools without redefining the original candidate manifest. An explicit `allowedTools: []` is an empty visible whitelist, not the default whole registry. Changed schemas, extra tools and model calls to invisible captured tools remain blocked; do not enable writes or relax equality to repair this carrier mismatch.

The existing live original occurrence, source validation, role/model assignment, run budget, cancellation and unknown holds remain authoritative at dispatch and every tool boundary. Reading candidate data performs no generation and clears no accounting. Production workflow/native SQLite tests must show actual readonly execution, zero write effects, one original budget domain, and refusal before director dispatch when candidates or visible descriptors are changed. These offline carrier tests do not qualify an installed provider, a real account or successful normal-App writing.


## 27. Automatic executable selection and immutable execution source

Absent cliExecutable is automatic installation intent; nonempty is an explicit pin. Do not promote a detected readonly path to settings, migrate old explicit records, or fallback from a missing pin. cliConfigRef is independent of executable presence. Synchronous resolveModel projects that intent and HTTP credential checks unchanged; it performs no executable discovery.

Before a new native external invocation, qualifyCliExecution uses the registered provider's actual resolveExecutable hook once. Pass the resulting canonical exact path and selected configRef to its fresh execution prepareTurn (metadata uses qualifyTurn), retain the returned executableVersion as qualification metadata (not generation/readiness evidence), and freeze CliExecutionSource v1 in the original closure.turn-controls and actual external invocation target. The actual carrier receives that same source/path/ref. No renderer/model DTO can issue this source. Missing automatic resolver/version proof refuses rather than synthesizing a path or version. Legacy explicitly injected fixture carriers without the hook remain test-compatible and carry no verified version or file artifacts.

A new request can resolve a new automatic installation/version. An active prepared invocation and its rebuild retain the frozen executable/version and the same process-local configuration lease; never rerun automatic selection to repair its source. An unfinished original without that live lease refuses as specified in section28, even when a same-path reference is still readable. Current configured intent/ref and known launch facts must still match. A completed same-request native replay returns the existing committed answer with its original provenance and accounting; it performs no new discovery/generation or hold mutation. Fallbacks resolve only when the existing no-output/no-native-effect fallback gate selects them. Preserve each real successor's exact source in its own physical attempt target on the same original budget, with every retired unknown hold intact. Do not require an unrelated fallback to be installed before a healthy primary.

Capability-only supports/vision queries share the provider resolver/qualification but add no common launch-file hashing or persisted execution controls or grant execution. UI catalog/default discovery remains on the existing provider discovery path. Native turn qualification uses asynchronous bounded reads (maximum512MiB/file, maximum8 known files) with the original cancellation and startup-inclusive finite deadline; initial selection time counts toward the same existing CLI deadline. Execution hashes the selected entrypoint before/after qualification and its reported known launch artifacts after qualification, then rechecks those files immediately before actual adapter dispatch and before releasing a complete tool/input-media continuation to a rebuild-capable provider. Do not synchronously read large executables on UI/default discovery. A Codex npm shim's actual command/prefix files are distinct reported artifacts; the shim checksum alone is not full executor identity.

These checks detect changes to the known selected/launch files between checks. They do not atomically lock the OS executable across spawn, snapshot a complete vendor dependency tree, certify remote model weights/auth entitlement, or ensure execution-time immutability. Private adapters retain their fresh version/profile/tool-isolation checks and exact argv behavior. Current configuration/consent and native source/cancel/budget gates remain checked before continuation/tool reply/input-media release; a checksum never becomes an authority grant. HTTP physical bounds, output controls, fallback classification and strict settlement remain unchanged. Tests must cover actual save/read/native SQLite and HTTP-primary→automatic-CLI accounting, not just parser or UI fixture success; installed normal-App acceptance stays a separate gate.


CliExecutionSource alone checks the configured configRef/default-selection reference, not authentication/configuration contents. Standalone metadata qualification and direct compatibility run paths can independently create profiles: Claude profile identity/readiness, Codex per-profile fingerprint/observer and AGY directory/allowlist copies do not establish equality across separate preparations. Production execution must use section28's same prepared lease instead. Do not describe path/launch hashes as credential/default-content freezing or persist secrets to claim otherwise. Provider-private prepared-source/refresh checks and installed consumer evidence are still required; a common interface alone is not that proof.

## 28. Process-local prepared configuration

Execution preparation uses `CliProviderAdapter.prepareTurn(input, signal)` returning main-only `CliPreparedTurn { qualification, assertCurrent(signal), run(input, callbacks), close() }`. Production adapters with an executable resolver require this hook. Metadata discovery/supports/vision retains short-lived qualifyTurn and does not create an execution lease. Only explicitly injected legacy carriers without a production resolver may use the old runTurn seam; this is no provider qualification or new native grant.

Private preparation selects only the original explicit/default source's effective allowlisted material once, creates the owned profile, and qualifies that same profile. Actual run and internal rebuild reuse it; they must not independently select another source or recopy changed user credentials. The private assertCurrent checks its captured canonical source/default-selection inputs, effective selected material and owned-profile policy. Common checks it before physical admission/dispatch, accepted tool batches, tool execution/reply and input-media release. A local configuration-check failure is not a provider-health verdict and cannot trigger a configured fallback, even if it carries an otherwise retryable transport status. Internal provider-only request/rebuild boundaries must also check it. These checks supplement all native source/ancestor/tool/author/cancel/budget gates; the lease is not authority.

Common owns each lease for exactly one project/business session/original request/native conversation/model/key/selected executable/config reference. A lease cannot be borrowed, double-consumed or resurrected after close. Provider-returned object reuse is refused without closing another owner's live lease. Close is idempotent and applies to preparation rejected after qualification, unselected/failed fallback, cancel/deadline and every terminal path. Keep first invocation failure, committed tool/author facts, reported partial usage and unknown reservations when cleanup also fails. Cleanup may preserve an uncertain owned authentication directory under the existing provider policy; it never writes back to the user source or deletes an unverified directory.

Prepared leases, per-invocation material and `authenticationFingerprint` remain memory-only and never enter controls, attempt facts, session metadata, renderer or logs. Persistent secret/keyring services remain prohibited except the Codex dedicated fresh-device-grant OS-encrypted fixed source and separate rotating current in §30, including encrypted source-witness/CAS metadata. This permits neither lease persistence, plaintext fallback nor canonical/keyring import. Completed cold replay returns its existing answer. An unfinished original after its lease is gone refuses `cli-native-configuration-witness-unavailable`; rereading the same reference is not proof of the previous material. Explicit author Retry/recovered-question Submit uses existing fresh native admission with a new preparation, preserving old unknown/effects/holds. Hydration prepares no lease and generates nothing.

Original startup-inclusive deadline and signal cover preparation and checks; run/rebuild cannot reset that deadline or visible-round/token counters. Source/default-route replacement, ambiguous selection or unknown owned mutations stop further release. A legitimate owned OAuth refresh requires provider-specific tested positive evidence retaining the same account/route/permission scope; never waive mutation checks merely because the file is owned. Codex admits only broker-proven managed transforms under §30; all other unknown refresh mutations retain the existing refusal/retention behavior. Process-local snapshots remove independent configuration selection between qualification and use, but do not lock the external source or OS executable, prove remote identity/entitlement or make hidden requests observable. Provider-specific refresh and installed normal-App qualification remain separate evidence.

## 29. Automatic compatible CLI upgrades

### Scope / trigger

User requirement R18/AC26 applies whenever an installed CLI, its selected packaged SDK, or a protocol dependency changes independently of Closure. Compatible updates continue automatically. A version string or executable digest is source identity and a cache/lease invalidator; it is never the admission whitelist. This section specifies qualification, not a claim that current normal-App creative or packaged acceptance has passed.

### Signatures

Keep `CliProviderAdapter.qualifyTurn` for bounded metadata/capability discovery and `prepareTurn(input, signal): Promise<CliPreparedTurn>` for execution preparation. The latter returns the existing actual `qualification`, `assertCurrent(signal)`, `run(input, callbacks)` and idempotent `close()` contract. Discovery does not mint an execution lease. Qualification helpers may inspect actual public schemas, SDK hooks or owned startup handshakes; they introduce no renderer API, global configuration change or remote probe service. Persistent credential stores remain prohibited except the Codex dedicated encrypted source/current in §30; its separate explicit Settings login uses only that section's safe IPC contract.

### Contracts

Resolve the actual selected executable and SDK first. Bind reported version, public artifact identity, loaded protocol/SDK identity and effective prepared configuration to that source. Invalidate prior successful qualification/catalog/preparation when that identity changes, including replacement at the same path and version. A failed or cancelled probe cannot become a successful cache entry. Source/current checks still apply before input, tool, reply, media and rebuilt invocations. Loaded SDK identity that cannot safely change in process requires an explicit application restart, not certification of stale code as the new dependency.

Evaluate only contracts consumed by this integration. Codex checks the actual public schema and app-server handshake for required methods/fields/types, finite dynamic tools, original image inputs/history, output control, interruption and usage. Claude checks the actual selected CLI and loaded official SDK for finite tool hooks/update, original media/history, structured completion and terminal/usage/cancel behavior. Synthetic endpoint/key/profile probes remain isolated, credential-free and unable to contact an account or paid model. Probe commands are bounded by the original startup-inclusive deadline and signal; they must close their owned subprocesses and temporary servers.

Antigravity's current contract also checks the necessary owned endpoint/startup/config hooks. Before delivering author stdin, its actual invocation-prefix bootstrap must establish the fixed consumer route, exact prepared authentication and explicit `use-aicode-jetski-endpoint=false`. The main-private transport validates required native request/SSE/tool behavior for text and original-media turns. An unqualified route cannot receive author input. Bind the runtime model to the actual prepared selection; never switch model, origin or provider to pass qualification. Unknown calls are rejected before CLI/effect release. Harmless optional fields and unrelated code layout changes may pass; required routing ambiguity cannot. This private transport remains subject to its own installed/native and normal-App acceptance.

### Validation / error matrix

| Condition | Boundary result |
|---|---|
| Same required contract, changed version/digest or optional additive fields | Re-evaluate automatically; report the real new source and permit the existing capability if qualified. |
| Missing required method/field, changed consumed type, unsupported tool/media/cancel/usage contract | Specific safe provider/contract diagnostic before author input or physical admission; no generic version ban or fallback. |
| Source/SDK/configuration changes during preparation or release | Existing stale-source/configuration refusal; retain first error, partial usage and unknown holds. |
| Unknown optional event/field | Ignore only if not consumed and it cannot affect terminal identity, tool effects, source, media, cancellation or accounting. |
| Probe exceeds deadline, is cancelled, has malformed output or leaves an unproved route | Refuse qualification and close the owned probe; no account/model call or cached success. |
| Catalog item discovered | Capability metadata only; actual selected-model request determines access/entitlement. |

### Good / base / bad cases

Good: an actual newer Codex build adds unrelated schema definitions while retaining every consumed method and required type; a new qualification and catalog are produced automatically. Base: unchanged current source uses its provider's existing bounded cache policy, while execution still consumes one fresh correctly scoped preparation. Bad: a newer build removes the required interrupt/tool hook or bypasses the owned Antigravity bootstrap; it refuses with the concrete contract failure rather than receiving the prompt or silently selecting an API/provider fallback.

### Tests required

Assert compatible upgrade and optional/additive changes pass; required-contract mutations fail before input/effects; same-path/same-version artifact replacement invalidates cached receipts and prepared leases; truthful actual source identity survives discovery/run; cancellation/deadline drains owned helpers; failed probes are not cached. Preserve original image bytes/MIME and current/historical/tool roles, exact selected model, finite live face, original operation/round/usage/cancel controls and unknown reservations. At least one actual installed current CLI/SDK conformance cohort must exercise the consumed protocol; a fictional version fixture or successful `--help` alone is insufficient. Reuse unchanged native isolation/lifecycle evidence and qualify the actual changed contract rather than repeating paid hostile probes for counts.

### Wrong / correct

Wrong: `version === knownVersion && sha256 === knownDigest` controls whether the CLI can run, or an unknown optional field makes an otherwise compatible release unsupported. Correct: capture actual source identity, invalidate stale qualification, check the required consumed protocol and admit only the same prepared selected model/configuration under the existing native gates. No qualification may weaken original-image delivery, tool/author permissions, strict HTTP semantics or CLI observed-budget semantics.
## 30. Dedicated login, publication, media and owner boundaries

### Scope / trigger

These contracts cover explicit Codex Settings login, changes to its saved connection, shared managed refresh, selected-model original images and recommendation startup. They preserve strict HTTP budgets and every original native tool, author, source, owner, cancellation and accounting gate. The narrow encrypted-store exception is Codex-only. Controlled checks qualify these contracts; they do not establish actual account, normal-App, packaged or full-provider parity.

### Signatures

Public `startCodexLogin({providerId, actionId})`, `getCodexLoginStatus({providerId, handle})` and `cancelCodexLogin({providerId, handle})` return `Promise<CodexLoginView>` through `codexLogin:start/status/cancel`. States are `authorizing`, `finishing`, `connected`, `cancelled`, `expired` and `failed(reason)`. Only authorizing exposes transient `verificationUrl`, `userCode` and `expiresAt`.

Main-only `CodexDedicatedLoginService` owns start/status/cancel, disconnect, owner/service close, `resolveDedicatedAuth(ref, signal?)` and `publishConnectionChanges(proofs, synchronousPublisher, signal?)`. Its connection port captures/asserts/attaches the saved selection and supplies `inspectPublication(proof, signal?)`. Saved `cliConfigRef` is only `codex-dedicated:v1:<64 lowercase hex sourceId>`; no credential DTO is added.

Optional shared `CliCapabilities.nativeImageInput` is `supported | unsupported | unverified`, separate from model `vision`. The single main prepare/qualify factory forwards optional `modelVision?: boolean`; renderer discovery cannot supply it. Research precheck may pass its actual project path to preserve the original owner identity.

### Contracts

- Settings performs public `account/login/start({type:'chatgptDeviceCode'})` in a fresh protected empty home and uses the matching completion/cancel protocol. Accept only HTTPS `auth.openai.com/codex/device` without port, userinfo, query or fragment. Bind originating window/main frame, owner/provider/action/handle and saved selection/executable CAS. Deduplicate the action and reject cancelled, expired or late completion. URL/code never enter logs, persistence, chat or model input. Never import canonical OAuth, keyring, cookies, configuration or history.
- Fixed dedicated seed lives in `userData/codex-dedicated-auth`; rotating current lives separately in `codex-managed-auth`. Lazy Electron `safeStorage` is mandatory. Preserve owned marker/path/ACL checks, atomic encrypted CAS/readback and the pending journal. Only fresh enrollment creates G0. Cold acquire requires matching current/account/source/epoch; lost current cannot replay the seed. Re-login retires/drains refresh commits and changes the source epoch; disconnect tombstones it. Old anchors cannot revive.
- Publication intent and its pending-key index are metadata-only encrypted records in the existing dedicated store, separate from active seed/current. The intent captures the exact old source epoch; proof binds provider/saved selection, nonce and original file identity. Publish only after real saved-file/selection CAS. A changed row's private nonce is in that same atomic YAML commit; deletion uses the exact renamed same-file witness in the configuration directory. Confirm saved state/witness before retiring the captured source. Precommit failure preserves it; partial multi-file publication or incomplete acknowledgement retains explicit uncertainty and idempotent cold recovery. Never infer commit from equal text or a missing row, undo tombstones, blindly retry, or claim an uncertain save certainly left the old selection unchanged.
- One physical CLI owns one profile/process/single-use lease. The nonce broker checks closed grant shape, loopback route, live source/account/current-or-active-ancestor lineage and original owner signal. Generation leases have no elapsed deadline; startup qualification stays bounded. The issuer is fixed HTTPS `auth.openai.com/oauth/token`, without redirects, arbitrary origin or automatic retry. Lock only issuer exchange and durable commit; never hold through dialogue, tools, child, council or summary waits. Accept only exact broker-proven transforms; unknown mutation, account change or partial/uncertain commit refuses and retains uncertainty.
- A coalesced issuer exchange has its own finite45s bound. Each subscriber retains real cancellation and any independent startup qualification deadline. Generation accounting does not expire a subscriber. A real qualification expiry ends only its pending response with the existing fixed HTTP403 refusal, destroying an already-partially-sent response. Destroying an already-consumed `IncomingMessage` alone is insufficient. Never send authentication to the expired subscriber. Another live registered waiter may complete the shared exchange/current commit; final-waiter abandonment or source revocation aborts it.
- Original-image `supported` requires both a known selected vision model and a qualified original carrier. `unsupported` requires affirmative nonvision and permits the existing explicitly identified relay. Unknown model facts stay absent; unknown model/carrier qualification is `unverified`, with accurate image refusal and pure text still available. Do not force a vision model to nonvision. Optional absence preserves existing independently qualified Codex behavior. Current/history/user/tool images share admitted preparation, full local validation and the aggregate original-byte bound; preserve roles, order, text, tool metadata and original bytes without resizing, reencoding or replaying committed tools.
- Native recommendation sharing requires the same original project/session/model, generate/source-validator identity and owner signal, in addition to its semantic fingerprint. A caller's shorter waiting deadline does not cancel another live subscriber; real owner Stop or final-subscriber abandonment stops the producer. Completed semantic data grants no native execution authority. Route resolution runs inside the original timer/Stop race: default/HTTP8s until CLI is established, then CLI120s measured from that same initial start, including routing and retry. A late resolver cannot launch generation.
- Claude count-token requests use their separate body contract without generation-only controls. Known expired copied OAuth refuses before SDK launch; this is not proof of official automatic refresh. Closing an image response cancels only its own upstream/drain/source waiter, and terminal SDK completion checks that transport's retained failure. Discovery preparation shares the original25s deadline and closes a late profile. Direct structured output validates raw JSON identity before schema validation, including the no-preceding-text path. Authentication/access/model/catalog failure invalidates the corresponding availability evidence. Superseded Settings discovery allows one active probe and only the latest pending request.

### Validation / error matrix

| Actual condition | Required result |
|---|---|
| Bare shared managed Codex authentication | `codex-dedicated-login-required` before managed consumption; API-key/anonymous behavior unchanged. |
| Invalid, retired, changed or stale dedicated selection | `codex-dedicated-reference-invalid`, `codex-dedicated-source-retired`, `codex-dedicated-source-changed` or `codex-dedicated-stale-selection`; no fallback. |
| Missing current or uncertain rotation | `codex-managed-auth-dedicated-current-missing` or `codex-managed-auth-rotation-uncertain`; no seed replay or blind retry. |
| Encryption or durable commit unavailable | Existing encryption/store-commit refusal; no plaintext fallback or lost uncertainty. |
| Publication unavailable before writer | `codex-login-publication-unavailable`; retain existing login and accurate current readback. |
| Publication may have changed saved state | `codex-login-publication-uncertain`; display current readback and recovery guidance, never a silent repeated save. |
| Dedicated publication recovery failure | Map fixed `codex-dedicated-publication-*` reasons to configuration recovery guidance, without raw details or a fresh-login suggestion. |
| Image qualification unknown | Typed unverified refusal for original images; do not manufacture negative model vision or block pure text. |

Login failure surfaces use the strict existing `CodexLoginFailure` enum, never raw provider error or secret text. Cleanup preserves the first failure, actual partial usage and unknown/full holds.

### Good / base / bad cases

Good: fresh G0 becomes broker-proven G1/G2; a child refresh progresses while its parent waits; restart reads matching current. A first waiter expires while another completes one shared refresh. Base: API-key/anonymous paths and strict HTTP semantics stay intact; catalog presence is not model entitlement. Bad: seed replay after lost current, late attachment to changed Settings, source retirement before failed CAS, acceptance of arbitrary owned JSON, expiry renewing the shared bound, or unknown image qualification disguised as nonvision.

### Tests required

Use actual `codexDedicatedLogin`, `codexDedicatedSource`, `codexManagedAuth`, `codexLoginConfig`, native `codexManagedAuthNative`/`codexDedicatedAuthNative`, Settings library/error, Claude contract and recommendation controls. Preserve empty-home/source/epoch/CAS/cancel/late-publication, independent waiter closure, one-issuer/G1/current, native SQLite/source/accounting, exact image validation, owner identity and startup-inclusive deadline assertions. Reuse unaffected qualified parents rather than rerunning for counts. CHECK03 supplies unchanged affected controls; CHECK04 independently qualifies the repaired49 cases and current global types/lint/dependencies/credits.

Synthetic issuer/encryption/profile and installed SDK loopback controls are bounded evidence. Actual human fresh grant, Windows DPAPI/current refresh, cold normal App, other-client coexistence and packaged behavior require separate evidence. Unknown third-party model positive vision and actual Antigravity original images/AC15/R18 remain OPEN; Antigravity retains its4096-byte guard and `nativeImageInput: unverified`. Never retry the closed binary/allocator research branch or promote truthful refusal to full parity.

### Wrong / correct

Wrong: persist a prepared lease, copy canonical refresh each turn, or treat any owned JSON as a legitimate refresh. Correct: dedicated encrypted seed/current plus exact broker provenance and unchanged native gates. Wrong: a fixture pass or accurate unsupported status proves product parity. Correct: preserve its bounded claim and complete actual account, model, normal-App and packaged acceptance separately.

## 31. Common model vision declaration and current media release

### 1. Scope / Trigger

Normal Settings, HTTP/API and CLI use the same per-model vision fact. An author may declare a custom model's capability without a hidden model trial. This is a capability declaration, not measured entitlement, authentication, transport qualification or new native authority. It corrects HTTP's former unknown-to-relay behavior: only affirmative nonvision may select the existing explicit relay. Strict HTTP budgets and original native source/tool/author/cancel/accounting gates remain unchanged.

### 2. Signatures

```ts
// Shared model defaults schema; persisted on the selected model's defaults.
type VisionDeclaration = Pick<ModelDefaults, 'vision'>; // vision?: boolean
// Existing common resolver also accepts contextWindow/maxOutputTokens.
type VisionResolution = ReturnType<typeof resolveModelInfoWithDefaults>; // effective vision?: boolean
// Main-private physical HTTP context; no renderer/provider supplied callback.
type CurrentImageGuard = Pick<PiTextCarrierCallContext, 'assertImageModelCurrent'>;
// Field signature: readonly assertImageModelCurrent?: () => void
```

The existing main prepare/qualify factory forwards effective `modelVision?: boolean` to the selected CLI adapter. Keep `CliCapabilities.nativeImageInput` from §30 independent. No new DB schema, environment key, public media grant or probe service is introduced.

### 3. Contracts

- Unset `defaults.vision` uses reliable central metadata; absent metadata remains unknown. Saved true/false overrides that metadata. Use `resolveModelInfoWithDefaults` for HTTP, CLI and ordinary role-option predicates; do not turn absence into false or adopt universal adapter vision. Existing catalog/source/availability gates still apply.
- Settings offers automatic/supports/does-not-support with author-declaration wording. Preserve false through draft, dirty detection, Save, flat-YAML write and reload. Clearing the declaration restores automatic behavior. Changing only this field must enable Save; saving starts no model request.
- Positive effective vision permits originals only on an independently qualified carrier. Unknown model/carrier readiness is unverified: refuse image-bearing current input, committed history and tool results accurately, while permitting otherwise-qualified pure text. Affirmative nonvision uses only the configured, explicitly identified relay under its existing exact source/budget/cancel checks. Do not downgrade a known vision model into relay because its selected carrier is unsupported.
- An exact frozen vision-role exception is local: main validates the original configured origin with role `vision`, the same selected modelRef, no fallback, and effective vision absent. Only that prepare/qualify projection may use true; never override false or change global config/metadata/catalog. Recheck exact role/ref/source at every media release. A role assignment cannot bypass an unverified CLI original carrier.
- CLI's async selection check compares the same effective fact before **and after** awaited external qualification. Independently decidable unverified/conflicting carrier refusals precede `nativePreparationFlags`; a pending flags query cannot mask or delay that refusal. Host and fallback media projections retain a known main fact instead of overwriting it with a contradictory carrier claim.
- Main's HTTP call context captures the exact resolved ref/effective vision and supplies its current check through the existing main resolver. The carrier checks actual current/history/tool image contexts after preparation/file/abort checks immediately before fetch, after fetch/body awaits and before accepting terminal output. It cannot select a new model/route. Effective fact changes refuse rather than rebuilding the old request under new authority; pure text gains no image-only resolver check. Keep injected host resolvers intact.
- Retain current/history/tool roles, MIME/hash, parent cutoff, local validation and aggregate bounds under the existing media contracts. Qualified CLI original images retain their bytes without caption/resize/reencoding substitution; existing HTTP normalization is unchanged. History effect replay, TTL or a success cache cannot qualify release. A post-dispatch revocation cannot retract sent bytes or imply zero cost: preserve actual observations, unknown/full holds and primary failure. Antigravity retains4096/unverified; AC15/R18 and actual model/App proof remain OPEN.

### 4. Validation & Error Matrix

| Condition | Required result |
| --- | --- |
| Nonboolean saved declaration | Shared schema rejects it; disk reader never coerces it into a capability. |
| Unknown image model, no exact qualified role target | HTTP typed `native image: model-vision-unverified`; unverified CLI carrier uses `cli-native-original-image-input-unverified`. No automatic relay or physical image release. |
| Saved positive with unverified/unsupported CLI original carrier | Respect independent transport readiness: unverified refusal or `cli-native-original-image-capability-conflict`, before flags/I/O; do not turn the positive model into nonvision. |
| Direct-image preparation ref differs from the selected target | The shared media boundary rejects `native image: vision-target-assignment-mismatch`; no local positive projection or borrowed target. |
| Exact vision-role target is affirmatively nonvision | HTTP's image boundary rejects `native image: declared-nonvision-target`; CLI's carrier boundary rejects its capability conflict. Neither promotes false. |
| Effective CLI vision changes during awaited qualification | `cli-native-model-vision-declaration-changed` before release. |
| Effective HTTP vision changes during preparation/fetch/body/terminal wait | `native image: model-vision-declaration-changed`; before-fetch change means zero fetch, later change means no accepted successful answer, not zero spending. |
| Source/caller Stop/deadline/byte validation also fails | Preserve the existing exact refusal/primary-cause order and actual accounting; no fabricated completion, cleared hold or retry. |

These rows describe their respective media checks, not a replacement priority over an earlier original-source/authority refusal.

### 5. Good / Base / Bad Cases

Good: save true for a custom model, reload that exact declaration, and deliver its original images through a separately qualified Claude carrier. Base: automatic uses known central metadata; unknown pure text continues; explicit false uses the existing configured relay. Bad: a positive declaration alone marks an unqualified carrier supported, unknown triggers relay, false disappears on save, another vision-role ref supplies a grant, or an awaited check releases media using a revoked old fact.

### 6. Tests Required

Keep complete shared schema/resolver and Settings draft/Save/role/capability parents for unset/true/false, invalid values and false roundtrip. Native controls must independently vary model fact and carrier readiness; assert exact refusal, zero flag query/physical calls, original attempt/task/source identity, unknown/null usage/full hold and no settlement. Cover current/history/tool originals, exact/foreign/false role targets, async qualification revocation, real main saved-config resolution, JSON/SSE preparation and in-flight revocation, pure text, source/cancel and original strict HTTP limits.

Current bounded qualification is the developer's five complete parents225/225 and the independent three complete parents109/109 on matching final sources (`review-new-vision-fixes-core-20261018` / `review-new-vision-fixes-independent-20261018` acceptance packets). The109 independently rechecks affected parents; do not add it to225. Those controlled native SQLite/stock HTTP results do not prove paid-model entitlement, real App/account/package behavior or Antigravity AC15/R18. Reuse unchanged qualified controls rather than rerunning them for counts.

### 7. Wrong vs Correct

Wrong: `vision ?? false` sends unknown to relay, `modelVision === true` alone grants original transport, or a check before an awaited qualifier certifies later release. Correct: preserve the three-state shared fact and exact local role exception, independently qualify the selected carrier, then recheck the same current fact at the actual release/acceptance boundary. A declaration never renews authority, deadlines, budgets or unknown reservations.

## Stock automatic summary physical invocations (2026-10-17)

One outer native CLI owner may contain an actual stock `pi.compaction` request
and the original generation request. Each distinct summary task/ordinal and
initial generation owns its own single-use prepared lease, internal process
scope and native physical attempt. A normal generation/tool continuation remains
the same invocation. Background summary and generation may overlap; neither
borrows the other's tool replies or native admission. A summary offers exactly
the tools in its actual Models context (currently zero), drops正文 JSON/purpose
controls and automatic正文 output cap, and retains an explicitly captured manual
compaction cap. `text-only` means zero executable tools, not removal of images.

Fresh preparation must assert the retained successful source guard before and
after preparing the successor, assert the new guard, and keep the same frozen
selection/version/known artifacts/configuration reference. Every record shares
the original absolute deadline and cumulative visible-round/token observations;
none resets a budget, releases an unknown hold or makes an old task signal a
permanent cancellation source. Failure/cancellation closes its lease; successful
provider completion ends its process while retaining the source guard until
outer close. Every owned record and unused preparation is closed on all paths.

Before an outer successful return clears its source bindings, seal new summary
admissions, finish already-started preparations and wait through the native
`Harness.waitForTask` notification for exactly this owner's admitted summary
tasks. A completed task must join its own physical attempt to the committed
placement/result entry; provider success alone is insufficient. Failure/abort
keeps its original result and accounting. This wait uses the same deadline and
outer cancellation, holds no DB transaction, and cannot admit new work. A malformed
summary context/ordinal may fail with zero summary I/O while stock legitimately
continues the independently qualified original generation. Source revocation,
outer cancellation still invalidates the whole owner; shared accounting exhaustion does not.

The main-private `cliProviderCompletion` v1 fact is written only for a successful
physical provider loop in that attempt's settlement transaction. It binds the
exact task/ordinal/attempt, original binding, target, original hold and accepted
output hash. Generation hashes exact UTF-8 text; summary hashes only stock-trimmed
text that its own placement can independently reprove. This is accounting evidence,
not permission, completed billing telemetry or a released reservation. Unknown
usage and the whole hold survive. An earlier failed ordinal cannot borrow a later
winner. Old rows without the fact are never backfilled. A genuine separately
captured manual compaction without an input submission keeps its normal accounting
but cannot fabricate this research exception fact.

External owners retain the exact authority binding returned from their signing
transaction, then compare it with persistent authority before submission and
before every physical phase's admission, ahead of research counters. Every
successful external physical admission stores its own main-only versioned
`externalAuthoritySnapshot` in that same transaction. Continuation/media release
and successful provider-completion publication compare the original snapshot to
current persistent scope/actor/project/input/cancel/basis epoch and the complete
permission/role/model/media/revision binding. A new summary, generation or fallback
cannot silently adopt a later epoch within the old outer request. Missing or
corrupt old stamps are refused for continuation, never backfilled; completed cold
answer replay still uses its already committed facts. This snapshot validates an
existing owner and grants no authority. Ordinary HTTP without an external owner
keeps its existing admission semantics.

## 31. Generation timing and credential lifetime after budget removal

The public `CliObservedBudget` shape is retained for observations. Native generation/summary/fallback owners pass the original finite values without subtracting prior rounds/tokens. Terminal output is qualified by its actual current owner/source, never by elapsed accounting time. Codex/Claude parsers still reject malformed or foreign protocol events and preserve physical provider failures. Claude omits SDK `maxTurns`; Antigravity omits internally chosen `--print-timeout` and generation-wide outer-belt timers. Actual CLI/provider defaults and failures remain external facts.

The private Windows Antigravity restricted-launch wire uses deadline `0` only for generation mode0. It keeps an independent60s token/ACL/suspended-child setup deadline and clears it only after successful resume. Runtime smoke/MCP preflight, metadata, initialization, attribute attestations and cleanup remain finitely bounded. Kill-on-owner-close, parent liveness, exact source/manifest/permit associations and cancellation are retained. A native helper source change requires the existing `native/agyRestrictedLaunch/build.ps1` output/integrity rebuild; the runtime cannot adopt an old binary against new input hashes.

Antigravity consumer OAuth checks current validity plus clock skew before dispatch and actual expiry before upstream authorization; it does not require one token to cover an unbounded generation duration. Refresh HTTP calls keep their finite operation deadline. Codex managed generation leases bind the actual owner signal without an invocation deadline; shared issuer exchange45s, exact source/account/lineage and pending-write timeouts remain unchanged.

## 32. Official ACP prepared carrier (2026-11-08; installation qualification required)

### 1. Scope / trigger

The isolated `codex/antigravity-acp-spike` increment adds a prepared adapter and official SDK client/turn. The installer routes qualified ACP sources through this carrier and retains the qualified stream-json carrier for other installations. Authentication or execution failures never retry through the other transport. This section defines the carrier contract; actual installation/tool-isolation/context qualification and App acceptance remain separate.

### 2. Signatures

`createAntigravityAcpAdapter(deps: AntigravityAcpDependencies): CliProviderAdapter` accepts the real Registry accessor, optional resource/runtime/home locations, a main-only qualification seam and an observation callback. Its `prepareTurn` returns a single-consumption, target-bound `CliPreparedTurn`; unknown artifacts remain `toolIsolation:'unverified'`; the exact Windows 1.5.3 T3 artifact is qualified only with its frozen tools-only profile contract.

`prepareAgyAcpLaunch(executable, signal?)` owns source-currentness, the existing Windows launch/runtime lease and process lifetime. `AntigravityAcpClient(streams, onUpdate)` uses pinned `@agentclientprotocol/sdk@2.4.0/unstable` public factories, types and its usage extension. The old class-based SDK examples do not apply. `createAntigravityAcpTurn({streams,input,callbacks,assertCurrent,...})` exposes single-use `run(mcpServers)`, nativeDispatch-compatible `(id,name,args)`, and `close(error?)`. SDK package major and negotiated protocol v1 are independent.

### 3. Contracts

The prepared adapter captures executable and authentication sources, uses an owned profile/working directory and authenticated native-only Registry record, and closes its owned processes before removing credential copies. Its Job/credential lifetime attestation does not establish arbitrary file/command confinement. Refuse unverified isolation before credential copying and business dispatch; a test-controlled qualifier is not real installation evidence. The owned Git boundary must be a valid repository: an empty `.git` directory still allows discovery of the parent author's repository. Match the qualified profile: `tools:[]`, `excludeDefaultComponents:true`, omitted `inheritMcp` (false removed the host bridge in the T2 live test), the owned tools-only MCP registration and current artifact's `session/new._meta.disableBuiltInTools:true`. None of these controls alone proves isolation. The ACP settings copy explicitly sets `useG1Credits:false`, allows only the exact current MCP tool names and denies file read/write, command and URL capabilities; never change the selected source settings to apply this policy.

Before creating a profile or starting the CLI, use the existing consumer refresh broker when the captured token cannot cover the original absolute deadline and clock skew. The actual registered Native release owner must validate before and after refresh; an attempt ID or legacy callback alone grants no account network authority. Metadata discovery uses its bounded metadata deadline. Refresh parameters come only from the independently qualified captured artifact. Verified fixed-endpoint responses update the effective owned snapshot atomically while retaining exact original-source equality; unknown CLI-written credential bytes remain a refusal. Do not normalize or adopt provider writeback to make startup pass.

Explicit manual compaction uses the same default prepared release registration with its required synchronous source validator. Recheck the captured validator and installed identity, current model/CLI selection and consent on every release, including after asynchronous lease checks. A manual action must not be denied merely because it has the required source validator, nor may an injected qualifier/resolver or asynchronous validator grant composed release. Reject asynchronous manual validators at the public intake before host/launch creation; their own validation failures still propagate. Maintenance and subsequent new user turns retain their separately admitted budgets; neither revives or refunds an earlier cancelled/unknown attempt.

The shared Windows helper accepts the current `closure-agy-bridge-*` MCP pipe prefix; helper source and generated executable/integrity must agree. Restoration keeps the old descriptor and pre-write CAS. First remove the temporary inherited grant through `SetSecurityInfo`; only an exact old descriptor with solely `SE_DACL_AUTO_INHERITED` added may use the same held file handle's `NtSetSecurityObject` DACL-only correction. Require exact original full SDDL readback; never accept changed owner, ACE order/rights or protection bits. Attempt all lease restorations. A `restore-failed` control frame contains exactly `type`, `lease` (1..5), `stage` (`restore-*`) and `win32` (uint32); preserve the primary close error and attach restoration diagnostics. The final `restored` and `jobEmpty` facts remain mandatory even when shutdown was intentional. These facts establish the owned launch lifetime, not arbitrary Agent tool confinement.

Closure Native/Pi remains authoritative for authorization, source/attempt currentness, actual tool execution, SQLite commit and successor admission. A result stays withheld through these gates. ACP tool-display notifications never execute tools. Epoch rebuild closes the old process/record and replays committed history with a fresh tool face; it preserves the original absolute deadline and global round count. Current-round source/terminal validation must not reject the last already-admitted round as if it were a new continuation.

A tool reply must match the exact committed native ToolTask result, including stock output limits, hooks and diagnostics. Raw executor output is not the finalized model-facing result. The host rereads the linked tool task, assistant entry, generation owner and result entry in the native transaction; forwarded messages must equal that receipt. Keep execution-time consent/argument/source checks and effect identity. A native validation error may skip the executor, but only its verified committed error result can fill the missing execution observation. Never copy Pi's truncation algorithm or relax equality to accommodate a large result.

The MCP face is foreground, eager and bounded by the host's original deadline/cancellation. Inject the current system once via the turn segments; keep generic bridge/finish discipline in the agent body. Select and confirm the exact model. Structured output uses the controlled `finish` schema; unsupported controls/media fail explicitly. Pure `thinking:{level:'auto'}` in either the native control or generation object requests no override and must remain accepted for normal native operations. Explicit non-auto/custom thinking, temperature, cache control and output caps remain unsupported; accepting auto does not alter the exact selected model/config guards. No automatic model/account/API fallback is implied.

ACP's owned global MCP configuration uses a per-epoch loopback `serverUrl` and Bearer header, preserving eager loading, background-off and the original host deadline. The host serves only the current tool face through pinned official MCP server/Node SDKs; it does not launch a nested stdio MCP child. Bind only `127.0.0.1`, validate Host, reject browser Origin and unauthorized requests, and keep Native dispatch and commit/successor checks authoritative before returning a result. A stale dispatch must close the wire before SDK error conversion can release another model continuation. Close the HTTP listener with its epoch and revoke its Registry record after owned CLI closure. HTTP test observers must not consume the request body before the SDK reader, including while an asynchronous Native currentness check is pending.

On observed CLI 1.5.3, `session/new.models` reports full variant IDs while the `model` config selector lists families and `thought_level` is separate. Confirm an already-current variant only from its exact advertised entry and exact reported current ID; guard the observed model and thinking selectors against drift. Do not infer variant identity by stripping or joining suffixes. A public config selector may still select an exact ID it actually advertises and confirms. This installed server also implements legacy `session/set_model` with exact `{sessionId,modelId}` and an empty success acknowledgement, as established by its dispatcher/consumer and the actual High selection probe. An advertised full ID may use that supported selection contract, retaining the acknowledged selection separately from genuine reported identity and freezing consistent resulting config values against drift. Never report the request ID itself as a provider-reported model fact. The legacy method was removed from current protocol artifacts and SDK 2.4 types; installation-specific support does not imply generic ACP support. An unadvertised model, rejected setter or unverified startup flag cannot silently select a default.

Retain matching-session configuration updates even before model confirmation. A relevant change or model-setting mutation invalidates the initial reported-current snapshot; an unrelated configuration update does not. Clear confirmed guards at the session boundary. Freeze only internally consistent advertised selector values, and refuse an explicit exact-model contradiction rather than deriving an identity from family/thought values.

Only explicit provider token receipts contribute to cumulative usage. `usage_update.used/size` is occupancy; missing totals remain unknown with `usageComplete:false`. Do not add thought tokens again when included in output. Client FS/terminal are unavailable, which does not sandbox Agent-owned tools. `AGY_CLI_AUTO_COMPACT_OVERRIDE` integer/percentage parsing is confirmed locally, but effective ACP threshold/preflight remains unknown; internal `defaults.contextWindow` is an LCM limit, not evidence of a changed provider limit. Keep any future override scoped to the owned child environment and report requested versus effective values separately.

Persisted diagnostics may be read only from explicitly owned synthetic sessions, using read-only/immutable access and descriptor mappings bound to the exact CLI artifact. A recorded ContextWindowMetadata.max_context_tokens is a metadata cap observation; recorded CheckpointConfig values do not establish final effective T or actual preflight enforcement P. Model-specific calculation/clamps may still apply. Metadata record counts are not physical or billed request counts. A recorded tool-face snapshot is not enforcement of server confinement. These diagnostics never authorize a qualifier or inspection of original user conversation history.

The 1.5.3 long-input experiment observed selective loss from a 480KB aggregate prompt even with individually smaller text blocks. Subsequent bounded messages accumulated near the recorded 256000 cap, then produced `MAX_TOKEN_LIMIT` and loss on a following recall check despite child override500000. Do not send larger replay history on the assumption that splitting blocks expands the provider window. Before inference, the current candidate must reject aggregate rendered system/history/current text above its conservative 180000 UTF-8-byte transfer qualification bound; never slice or summarize it silently. That byte bound is not a Google token/window limit or proof that every smaller input is qualified. Preserve native history and the original budget on refusal; default qualification remains unchanged.

Host-owned compression must reuse the native Pi CompactionTask, its admitted summary attempt and committed provenance/LCM projection. An external compaction event or genuine same-session occupancy decrease is a recovery signal, never a trusted summary or a reason to roll back committed tool/author effects. Discard only the uncommitted provider projection, close the old ACP owner, and rebuild from the compressed native committed context. Preserve original cutoff/source validation, deadline, total visible rounds, consumed usage and unknown holds across recovery. Never infer occupancy from cumulative or billable usage, read private CLI history in production, recursively call a busy manual-compaction port, or add a second compression scheduler. With no reliable public signal, reactive detection remains unverified; proactive native compaction and the transfer refusal still apply.

The candidate represents transfer refusal and provider reset as typed ACP errors. The native owner may translate them into the existing stock overflow path only for a current generation; its audit assistant must contain no uncommitted text or tool calls. A fresh generation requires the live stock request checkpoint to name a completed overflow CompactionTask, its actually committed summary entry and native producer provenance, plus current source/authority. The process-local retirement passport is not reconciliation: prior unknown holds and usage remain, and reopening cannot reuse a dead owner's passport. The summary consumes the original rounds/deadline/budget. An oversized summary is an explicit failure; never silently split it or select another model/account.

Numeric diagnostics may separately retain provider-reported input/cache/output/thinking counts and checkpoint start/coverage. A prompt-level total can aggregate internal work, so it does not establish a single full context, physical request count, quota or cash cost. Missing compaction notifications do not exclude internal truncation. Keep actual settings and execution receipts, including missing explicit credit controls and corrected local classification labels, rather than retroactively changing the evidence.

### 4. Validation / error matrix

| Input/event | Helper behavior |
| --- | --- |
| Isolation is unverified | `cli-tool-isolation-qualification-required`; no business process or credential copy |
| Prepared target/source/attempt becomes stale | Refuse before release; retain useful error and withhold result |
| Negotiated version differs from v1 | `acp-spike-unsupported-protocol`, connection closed |
| Unqualified explicit controls or input images | `acp-spike-generation-controls-unqualified` / `acp-spike-input-media-unqualified`, no successful dispatch |
| Exact model unavailable/unconfirmed or invalid structured finish | Typed rejection; no silent model or text fallback |
| Unexpected client permission request | Select an actual supplied reject option, otherwise cancelled; FS/terminal/unknown methods return method-not-found |
| Wrong tool reply ID or source currentness failure | Withhold MCP result; no fabricated successful tool output |
| Rendered transfer exceeds 180000 UTF-8 bytes, including newly committed tool results | Stop before inference/MCP result release; typed boundary may enter stock native compaction, with no discarded native history |
| Provider compaction event or falling same-session occupancy | Discard uncommitted projection; native compaction/rebuild only after actual committed provenance; real 1.5.3 signaling remains unverified |
| Summary cannot fit qualified transfer, becomes stale, or is cancelled | Explicit refusal; retain prior tool effects/usage/unknown holds, no model/account fallback |
| Non-end_turn stop | `AntigravityAcpStopError`; cancelled has AbortError semantics |
| Cancel/EOF/deadline during a host wait | Stop local waiting and withhold late result; local close is not proof of remote inference/process exit |

### 5. Good / base / bad cases

Good: SDK byte streams carry Chinese text, a serial authenticated MCP call waits for actual host commit/admission, and the last permitted round can finish. Base: an unqualified installation refuses without copying credentials; ordinary production continues through its existing adapter. Bad: a tool display event executes work, a cancelled/stale callback releases a result, occupancy becomes billed usage, or merely setting an environment variable is reported as an effective 840k context window. Independent overlapping tools and input media remain unqualified.

### 6. Tests required

Keep `antigravityAcpClient.test.ts`, `antigravityAcpTurn.test.ts` and `antigravityAcpAdapter.test.ts` at the official SDK/Registry boundary: UTF-8 splits, exact model, strict finish, stale/cancel/deadline refusal, epoch reconstruction, single-use prepared ownership and unknown accounting. The actual Native/Pi/SQLite tests in `test/piDurable/antigravityAcpNativeCarrier.test.ts` must assert result withholding before commit and successor admission, exact source/task/attempt binding, and no duplicate effect after cancellation. `test/piDurable/antigravityAcpPreparedNative.test.ts` must cover protected one-round text and two-round tool completion through the prepared factory without replacing native authority. The prepared-native fixture must also exercise proactive, committed-tool and synthetic occupancy-reset recovery through a real CompactionTask/provenance commit, fresh-session ordering, retained tool pairing/effects and original budget; cancellation/stale/oversized-summary paths must not manufacture success. A synthetic notification is not evidence the installed CLI emits it. The existing restricted-launch/bridge lifecycle tests must cover real runtime and MCP modes, normal close, an empty Job and exact ACL before/after restoration. External ACL witnesses must terminate on read errors and require both nonempty SDDL results on every read; send `notifications/initialized` before normal MCP requests. A zero-model actual Windows initialize smoke establishes bootstrap/lifetime only. These controlled and component checks cannot qualify real Agent tool isolation, effective context threshold, production build or App behavior.

### 7. Wrong vs correct

Wrong: copying an old class-based SDK example, passing `toolIsolation:'verified'` merely to reach a live test, or treating `clientCapabilities.fs=false`/an absent canary effect as a server sandbox. Correct: use the pinned public SDK, keep unknown accounting and effective-context fields, retain the real native gates, and require installation-specific evidence before default replacement. A failed CLI pre-deny does not erase the host's actual whitelist refusal, and a host refusal does not prove CLI pre-deny.

---

## 33. Closure 0.5.0 增量加固：AGY 1.5.14 MCP Schema 清零、`3B-1 + 3C` 七模型发现与 Windows `verifyOwned` 竞态修复

1. **AGY 1.5.14 MCP `allOf` / 嵌套 `$ref` 全清 0（`antigravityAcpMcpHttp.ts`）**：
   - MCP 工具 schema 下发前经递归规范化彻底剥离全部 `allOf` 与嵌套 `$ref`（归 0），避免 AGY 1.5.14 服务端校验拒收工具面；
   - 配合 U2-A `tools.json` 紧凑化（1.18 MB → 447 KB）与 4 MiB 单文件上限，消除执行态 `cli-acp-profile-unqualified`。
2. **执行器崩溃帧拦截（`antigravityAcpTurn.ts`）**：
   - 流式解码前缓冲首部空白并拦截以 `⚠ agent executor error:`（`ACP_AGENT_EXECUTOR_ERROR_PREFIX`）开头的执行器崩溃帧，按真实 provider 失败处理而非冒充有效正文交付。
3. **Windows `verifyOwned` `ctimeMs` 竞态修复与白名单诊断（`agyBridge.ts` & `antigravityAcpDiagnostics.ts`）**：
   - 对自有 profile 目录（`.gemini`）的校验允许忽略 NTFS 后台扫描触发的纯 `ctimeMs` 递增（仍严格校验文件 `size`、`mtimeMs` 与受允许字节快照），避免无字节改动触发误报中止；诊断输出经 `antigravityAcpDiagnostics.ts` 白名单过滤不泄漏敏感路径/凭据。
4. **`3B-1 + 3C` 七模型自动发现（`antigravityAcpDiscovery.ts` & `antigravityCatalog.ts`）**：
   - `discoverAntigravityAcpCatalog` 通过受控 `metadataCommand('models')` 解析 `agy models` TSV（`slug<TAB>显示名`），支持自动发现 AGY CLI 当前 7 个可用模型并以 `status: 'catalog'` + `detail: 'cli-authenticated-catalog-generation-pending'` 返回（不提前伪造 entitlement 或触发真实推理）。

---

## 34. Closure 0.5.0 Wave 1：ACP 输出过滤、斜杠防护、标准选模、Usage/零现金护栏与环境/预热池自愈（2026-11-27）

1. **ACP 流式输出过滤、静默致命错误与退化空回合拦截（`antigravityAcpOutputFilter.ts`、`antigravityAcpTurn.ts`、`antigravityAcpDiagnostics.ts`）**：
   - `AntigravityAcpOutputFilter` 对 `agent_message_chunk` 实施跨 chunk 行首 holdback 过滤，保留既有 `⚠ agent executor error:` 6 阶段识别；
   - 剥离不该混入正文的 3 类重试噪声：`⚠ API error (attempt N)`（命中 `code 429` + `resource has been exhausted` 立即限流中止）、`⚠ Model produced invalid output.`（置位 `invalidOutputSeen`）与 3 行重试提示（`capNoticeEnd` 语义）；
   - 拦截 8 类混入正文的静默致命错误（限额错仅提纯安全非敏感时长如 `resetAfter`，严禁泄漏邮箱、路径或凭据）以及思考-only / `invalidOutputSeen` 导致的退化空回合（`cli-acp-empty-degenerated-turn`），全部新增 `cli-acp-*` 错码登记进 `antigravityAcpDiagnostics.ts` 白名单分类。
2. **斜杠命令防劫持与 MCP 入参还原（`antigravityAcpClient.ts`、`antigravityAcpOutputFilter.ts`、`antigravityAcpTurn.ts`）**：
   - `handleUpdate` 在 `prompting` 门前持续收集 `available_commands_update` 并与 `DEFAULT_SLASH_COMMANDS` 合并暴露只读 `slashCommands`；
   - 发往 ACP 的 text `promptBlocks` 经 `defuseSlashCommands` 按 Go `unicode.IsSpace` 边界在 `/<cmd>` 后插入 `U+2060`（不误伤 URL、路径、反引号、标点或异大小写），入站 `nativeDispatch` 前经 `restoreSlashCommands` 递归还原。
3. **标准 `session/set_config_option` 优先选模与诚实身份红线（`antigravityAcpClient.ts`）**：
   - `RouterSessionSlot.selectModel` 依次走：①精确 `configOptions[model]`、②已确认 `reportedModels.currentModelId` 零 RPC 快路径、③`family-effort` 两步 `session/set_config_option(model)` → 重读 `thought_level` 广告项 → `session/set_config_option(thought_level)` 并冻结 `selectedModelConfig` 漂移守卫；
   - 严禁由分开的 `family + thought_level` 伪造 `reportedModelId`；仅 JSON-RPC `-32601` 时回退 legacy `session/set_model`。
4. **ACP 6 字段 Usage 诚实透传与 CLI 零现金折算护栏（`antigravityAcpTurn.ts`、`packages/shared-contracts/src/contracts/usage.ts`、`usageIpc.ts`）**：
   - `parseAcpPromptUsage` 显式映射 `PromptResponse.usage` 全 6 字段（`inputTokens`/`outputTokens`/`totalTokens`/`thoughtTokens`/`cachedReadTokens`/`cachedWriteTokens`），校验非负安全整数、缺席/`null` 严格省略不填 0、禁二次加和、`usageComplete: false`，非法值抛 `cli-acp-usage-invalid`；
   - `estimateUsageCost` 与 `priceBillableGroup` 对 `isCliProtocol(protocol)` 恒返回 `undefined`，钉死 CLI 永不折算现金费用。
5. **子进程防自更新、Owned `.gemini` 隔离、预热池有界自愈与 Windows `.exe` 发现红线（`nativeProtocol.ts`、`antigravityLaunch.ts`、`antigravityAcpDiscovery.ts`、`agyBridge.ts`、`agyBridgeConsent.ts`、`antigravityAcpHostPool.ts`、`antigravityAcpAdapter.ts`、`antigravityCatalog.ts`）**：
   - **防自更新踩踏**：`nativeAgyEnvironment` 与 `agyOwnedEnvironment` 统一经 `resolveAgyDisableAutoUpdate` 默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE='true'`，仅原样透传宿主机显式设置的非空值（Windows 大小写不敏感），不扩大其他非白名单环境变量；
   - **Owned 隔离与 `--settings` 白名单**：ACP 消费级快照与 `prepareBridgeHome(acp: true)` 强制写入 `modelProvider: ''`（绝不继承宿主机 `modelProvider: 'gemini'`）及干净 `.gemini/config/config.json`（`{}`，`verifyOwned` 经 `isCleanOwnedAgyConfig` 拒收 `gateway`/`models` 与重复键，永不触碰用户真实 `~/.gemini`）；`isEquivalentOwnedAgySettings` 豁免根级 Go `omitempty` 零值 `modelProvider: ''`，同时对非空 `modelProvider` 与 `gateway.enabled: true` 严格 Fail-Closed；`discoverAntigravityAcpCatalog` 仅在版本 `>= 1.5.9` 时附带精确 `['--settings', '{"modelProvider":""}', 'models']`（`1.5.3–1.5.8` 维持 `['models']`），且 `antigravityLaunch.ts` `metadataOnly` 参数白名单严格锁定该精确字面量组合；
   - **预热池有界安全自愈**：`antigravityAcpAdapter.ts` 向 `AntigravityAcpHostPool.acquire` 透传本轮 `callerAuth`；仅当旧预热宿主自身陈旧（进程退出 / owned 快照或 profile 漂移 / 经进程内 `WeakSet` 见证 `isSameGrantSourceRotationError` 的同 `refresh_token` 正向 OAuth 续期）且 `callerAuth.assertCurrent()` 通过时，先 `retireEntry` + `removeWarmHome` 全回收再执行最多 1 次透明冷启重建；外部凭据篡改、换号、二进制替换、调用方认证失效或重建后再失败一律立即驱逐并原样向上抛错，严禁吞错或循环重试；
   - **Windows 真实 `.exe` 发现红线**：`antigravityCatalog.ts` `knownLocations('win32')` 覆盖 `%LOCALAPPDATA%\agy\bin`、`%LOCALAPPDATA%\Programs\Antigravity\bin`、`%LOCALAPPDATA%\Programs\antigravity\resources\app\bin`、`%USERPROFILE%\.local\bin` 与 `%USERPROFILE%\.gemini\bin` 下真实 `.exe`；`existingFile('win32')` 强制要求规范化目标为 `.exe` 常规非软链文件，严禁放行 `.cmd`/`.bat` 包装脚本。

---

## 35. Closure 0.5.0 Wave 2：跨轮 Warm Session 复用池、120 KiB 分块与两段式原图直传、并行 MCP FIFO 队列、Schema LRU 缓存、观测型预算对齐与 AIMD 静默限流放行（2026-11-28）

> 本节在严格保留 §1/§13/§31/§32/§34 核心安全与权威边界（及 `storage-lifecycle-bundle-contract.md §116` 预热目录全路径回收）的前提下，记录 ACP 载体的 Wave 2 演进契约；凡涉及观测型预算、输入原图直传与并行 MCP 排队之处，以本节最新生效契约为准（不回退为旧 §32 spike 期的硬停或硬拒）。

1. **跨轮 Warm ACP Session 亲和复用池与空闲 Fail-Closed 回收（`antigravityAcpSessionPool.ts`、`antigravityAcpClient.ts`、`antigravityAcpHostPool.ts`、`antigravityAcpAdapter.ts`）**：
   - **稳定亲和键与压缩轮识别驱逐**：复用仅限于预热多路复用模式（`warmLease !== null`）、无 `outputSchema` 且具备稳定 `(projectPath, nativeReference.conversationId)` 的常规对话轮（常规 PiDurable 生成轮恒携带递增 `nativeReference.entryId = String(carrier.cutoff)`，**不得**因 `entryId !== undefined` 拒收；**严禁使用每轮新 UUID 的 `input.sessionId`**）；压缩摘要轮（`mode === 'text-only' && tools.length === 0 && outputSchema === undefined` 下匹配压缩系统提示特征，或在 `entryId === undefined` 时只读查 `closure_pi_attempts.phase === 'compaction-summary'`，且**切勿按 `maxRounds === 1` 过滤**，因自动/溢出压缩继承对话 `maxRounds`）显式绕过复用并立即驱逐同会话旧停泊槽位。
   - **配置签名、语义前缀哈希与真实落盘形态对齐**：`computeAcpSessionConfigSignature` 对 `{ modelId, thinking, system, canonicalToolsJson, mode, outputSchemaJson, jsonCompletionAllowance, markdownOutputAllocation, cwd }` 算 SHA-256；`hashCliGenerationMessage` 仅按模型可见语义字段（`role`、`content`、`toolCalls[id/name/canonicalArgs]`、`toolCallId`、`isError`、`parts[type/mimeType/sha256]`）算 SHA-256，防止 Pi 非提示词元数据引起误判，并将 `role: 'tool'` 的纯文本镜像 `parts`（所有元素为 `type === 'text'` 且拼接文本严格等于字符串 `content`，对齐 `mapTranscriptToWire(..., { preserveToolFacts: true })`）等价归一为 `parts: null`（含任何 `image` 或文本不等时仍全量哈希）；Adapter 与 Turn 记录已提交工具调用前均按工具声明的 JSON Schema 应用 `coerceToolArgumentsByJsonSchema`（不改变传给 `callbacks.onAssistant` 的行为），与 `nativeExternalTurn.ts` 落盘形态严格一致。
   - **独占检出、并发停泊排空、跨轮占用基线与全路径回收**：`AcpMultiplexSessionHandle.rebindCallbacks(next | null)` 在 `next === null` 停泊态严格 Fail-Closed 拒绝全部权限请求并丢弃杂散 `onUpdate`（保留 `available_commands_update` 与 `config_option_update` 漂移守卫）；命中时 `checkout` 立即从池摘除防并发双用并切出增量 `suffixMessages` 与跨轮 `lastOccupancy?: number`（延续 `occupancy-shrink` 缩水检测基线），经 `reusedSession` 跳过 `openSession`/`selectModel` 并重绑回调与 `mcpHttp.rebindTurn`（配合按 `bridgeId` 动态路由的 `activeMcpErrorHandlers`）；仅干净 `end_turn` 且 `keepAliveSessionOnSuccess` 时返回 `keptAliveSession`（含 `lastOccupancy`）并停泊回池；并发 `park()` 同 key 时必须以 `while (parked.has(affinityKey))` 循环排空旧槽位并在 `await` 后重检 `disposed`/中止再入池，防止并发覆盖泄漏；任何前缀/配置失配、handle 中止、`RebuildAcpSession`、异常/取消、默认 `10m` 空闲 TTL、单 warm host 最多 `8` 槽位 LRU 驱逐，或宿主 `retireEntry`/`disposeAll`/`router.closed` 均同步执行幂等 Fail-Closed 清理（`mcpHttp.rebindTurn(null)` + `handle.rebindCallbacks(null)` → `handle.retire()` → `mcpHttp.close()` → 撤销 Registry `bridgeRecord`），绝不泄露句柄或端口；停泊会话不阻塞 `12m` 宿主空闲计时器（`activeLeases === 0 && router.activeSessionCount <= sessionPool.size` 且已启动的计时器不因停泊会话自身过期而重置）。
2. **120 KiB UTF-8/代理对安全分块与两段式原图 `ContentBlock` 直传（`antigravityAcpPromptBuilder.ts`、`antigravityAcpHostPool.ts`、`antigravityAcpAdapter.ts`、`antigravityAcpTurn.ts`）**：
   - **UTF-8 安全分块**：`ACP_MAX_TEXT_BLOCK_BYTES = 120 * 1024`；`splitUtf8TextBlocks` 按 UTF-8 字节计数且严禁拆断多字节 UTF-8 与 UTF-16 代理对（优先在换行边界切分），支持全量 `full` 与复用 session 增量 `continuation` 模式；含图消息文本以轻量占位符替代、不将 base64 塞入 JSON 文本；文本传输字节上限继续受 `QUALIFIED_INPUT_TRANSFER_BYTES` 守卫，图片字节仅计入 §13 的 8 张 / 8 MiB 媒体上限。
   - **两段式 `modelVision` 门控与按二进制负缓存**：静态 `adapter.capabilities` 与 `discover()` 保持 `{ vision: false, nativeImageInput: 'unverified' }` 不虚报；`qualifyTurn`/`prepareTurn` 按 `modelVision === false` → `unsupported`、`modelVision === undefined` → `unverified`、`modelVision === true && toolIsolation === 'verified'` 且未命中进程内按 `binaryKey`（`canonicalExecutable + sourceDigest`）负缓存（`isImageCapabilityKnownUnsupported`）→ `{ vision: true, nativeImageInput: 'supported' }`（已负缓存则直接返回 `{ vision: false, nativeImageInput: 'unsupported' }`）；
   - **运行时 Fail-Closed 与工具图红线**：本轮待发消息经 `prepareAgyInputImages`（MIME 4 类/规范 base64/8 张/8 MiB）二次校验并直出标准 ACP `{ type: 'image', data, mimeType }` `ContentBlock`；发 `session/prompt` 前必须核查 `initialization.agentCapabilities?.promptCapabilities?.image === true`，不为 `true` 时立即触发 `onImageCapabilityUnsupported` 写入 `markImageCapabilityUnsupported(binaryKey)` 并抛 `ProtocolCapabilityError('cli-acp-image-capability-unsupported')`，**严禁静默丢图**；工具返回图片仍严格按 §13 拒收 `agy-live-tool-image-transport-unqualified`。
3. **并行 MCP FIFO 串行化队列、32 条深冻结 LRU Schema 缓存与 `rebindTurn`（`antigravityAcpTurn.ts`、`antigravityAcpMcpHttp.ts`）**：
   - `isAllowedMcpTool` 移除 `!toolPending` 限制，允许单轮并发请求多个白名单工具的 `allow_once` 权限；`nativeDispatch` 以 `toolQueueTail` 对并发到达的工具调用执行 FIFO 串行排队送入 `callbacks.onAssistant`，守住 `NativeExternalTurn` 单 `PendingBatch` 原子提交与继任准入语义（同 `id` 含 in-flight 幂等复用、排队期间中止/失败立即拒绝且绝不触达 `onAssistant`、`finish` 合成工具等待前置队列排空后独占执行并拒绝后续任意工具 `cli-acp-after-finish`）。
   - `prepareAcpMcpWireTools` 将工具 Schema 规范化与 4 档线缆预算裁剪封装为 32 条有界 LRU 缓存（Key = `SHA-256(maxBytes + '\0' + JSON.stringify(tools))`），返回深冻结快照防跨轮可变污染并严守 `security-vault-sandbox-contract.md:343-345` 全部裁剪不变量；`AntigravityAcpMcpHttpServer.rebindTurn(next | null)` 在空闲停泊或中途解绑态对任何入站 `tools/call` 立即 Fail-Closed 拒收 `cli-acp-session-idle-no-active-turn`，绝不触发旧 turn `dispatch` 或 `assertCurrent`。
4. **Adapter + Turn 观测型预算对齐、诊断白名单扩展与 Scheduler AIMD 静默限流放行（`antigravityAcpAdapter.ts`、`antigravityAcpTurn.ts`、`antigravityAcpDiagnostics.ts`、`antigravityAcpScheduler.ts`）**：
   - **观测型预算对齐 §1/§31**：移除 Adapter 与 Turn 侧对 `deadlineMs` 的硬中止定时器、`remainingMs() <= 0` 与 `maxVisibleRounds` 硬抛错以及剩余轮次扣减；保留 `cliObservedBudgetSchema` DTO 校验、用户 `input.signal` 取消、`eof`/初始化/关闭超时，单会话降级 `launch.configure` 统一使用 24h 安全地平线。
   - **白名单诊断与 AIMD 放行**：`antigravityAcpDiagnostics.ts` 登记 `cli-acp-image-capability-unsupported` 与 `cli-acp-session-idle-no-active-turn` 安全分类；`antigravityAcpScheduler.ts` 的 `isUpstreamRiskControlError` 显式放行 `cli-acp-resource-exhausted`、`cli-acp-quota-reached`、`cli-acp-server-overloaded` 触发 AIMD 降并发与冷却，其余本地守卫 `cli-acp-*` 仍隔离不误伤 AIMD。

---

## 36. Closure 0.5.0 Wave 3：纯 `agy` 标准 ACP 去耦合、5 层安全防线、临时会话隔离自动清扫与官方账号切换（2026-11-28）

> 本节正式取代历史 §33/§34 中基于 `agy models` 外部子命令、Go `pclntab` 二进制反编译、134 KB 机器码钩子、私有 OAuth Token 拷贝/`assertConsumerTransport`、`1.5.x` 版本号门槛及旧 `closure-acp-warm-*` `removeWarmHome` 的耦合契约；完整安全与隔离条款见 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md) §5.5 与 [macos-adaptation-contract.md](macos-adaptation-contract.md) §7.5。

1. **公开 CLI 能力探测 + 标准 ACP `initialize` 动态协商（`antigravityAcpBinaryContract.ts` / `antigravityAcpQualification.ts` / `antigravityAcpHostPool.ts` / `antigravityAcpTurn.ts`）**：
   - `probeAntigravityAcpCli` 仅通过公开 `agy --version` + `agy acp --help` 按 `canonicalPath + size + mtimeNs` 内存 LRU 缓存（上限 `16`）探测 CLI 能力与标志（零 `pclntab` 反编译、零 `1.5.x` 版本锁）；
   - `antigravityAcpHostPool.ts` 仅在 `initResponse.agentCapabilities?.mcpCapabilities?.http === false` 时降级 HTTP MCP；`antigravityAcpTurn.ts` / `antigravityAcpAdapter.ts` 以 `promptCapabilities.image === true` 驱动多模态图片输入。
2. **5 层安全防线与临时会话隔离自动清扫（`antigravityAcpLaunch.ts` / `antigravityAcpClient.ts` / `antigravityAcpEphemeralIsolation.ts`）**：
   - 依次叠加：① 普通用户令牌（剥离 `SSH_*`，原生读取 OS Keyring）② Windows Job Object `KILL_ON_JOB_CLOSE`（`attachWindowsJobGuardian`）/ POSIX 独立进程组 `activeChildGroups` ③ 探测可用即启用 `agy --sandbox` ④ 独立空 `cwd/`（未诞生 `.git/HEAD` 边界）⑤ ACP `session/requestPermission` 严拒一切内置工具仅对本会话 MCP 授 `allow_once` + `session/new` 强制 `_meta: { disableBuiltInTools: true }`；
   - `antigravityAcpEphemeralIsolation.ts` 管理专属 `<userData>/agy-acp-ephemeral/<runId>/`（`gemini/` + `cwd/` + `acp.log`），强制 `.closure-agy-ephemeral` 标记守卫（核验 `runId === basename(dir)`）与 `isInsideRealGemini` 禁入 `~/.gemini` 护栏，退出/关机自动删除（`workspace.cleanup()` + `disposeAntigravityAcpHostPool()` → `disposeAllAcpEphemeralWorkspaces()`），启动自动 `sweepStaleAcpEphemeralWorkspaces()` 清扫 `ESRCH` 死 PID 残留。
3. **零推理目录发现与官方账号切换/重登（`antigravityAcpDiscovery.ts` / `antigravityAcpLaunch.ts`）**：
   - `discoverAntigravityAcpCatalog` 改走标准零推理 ACP 握手（`initialize` → `session/new` → `session/close`，绝不发 `session/prompt`）发现模型目录；
   - `logoutAntigravityAcpAccount` 销毁暖宿主与临时隔离目录并在支持 `agentCapabilities.auth.logout` 时调用标准 ACP `logout`；`reloginAntigravityAcpAccount` + `launchAntigravityAcpOfficialLogin` 走标准 ACP `logout` → 官方公开 `agy acp --login` → 目录刷新。

---

## 37. Closure 0.5.0 Wave 4：AGY ACP 字节预压水位、PiDurable 持久化多段滚动压缩、ask_author 540 KB 恢复、手动压缩精确原因透传与全链路 UTF-8 预算防线（2026-12-06）

> 本节在保留 §1/§13/§31/§32/§34/§35/§36 核心安全、原图、已提交工具重放与权威边界的前提下，增量补充并局部替代 §32 中关于禁止拆分超长压缩摘要的旧约束（引入持久化受控多段滚动摘要）；同时严格遵守 §32 不篡改已提交 durable toolResult 重放结果。

1. **PiDurable 补丁与 AGY ACP 字节双水位 / 持久化多段滚动压缩（`patches/pi-runtime/@earendil-works__pi-durable@1.8.0.patch`、`antigravityAcpSessionPolicy.ts`、`antigravityAcpHangGuards.ts`、`gatewayServices.ts`、`models.ts`、`nativeExternalTurn.ts`、`summarizerPrompt.ts`、`manualCompactionGeneration.ts`）**：
   - **AGY 专属 UTF-8 字节水位与 `keepRecentBytes` 透传**：`antigravityAcpSessionPolicy.ts`（`createAgyCompactionSettings`）经 `isAgyCompactionTarget`（优先解析 `info.model` 真实协议，仅在解析缺席/失败时回落 `getActiveProtocol(conversationId)`）仅为 `protocol === 'antigravity-cli'` 会话注入四项 UTF-8 字节契约（非 AGY 直连厂商保持 `undefined`）：`AGY_COMPACTION_KEEP_RECENT_BYTES = 52_000`（`resolveKeepRecentBytes`）、`AGY_COMPACTION_BACKGROUND_THRESHOLD_BYTES = 260_000` / `AGY_COMPACTION_BLOCKING_THRESHOLD_BYTES = 440_000`（`resolveThresholdBytes`，经 `estimateContextUtf8Bytes` 仅统计非 `system` 消息，触发后台预压或阻塞预压）、`AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES = 130_000`（`resolveMaxSummaryPromptBytes`）；`pi-durable` `generation.js` 在 `thresholdCompaction` 与溢出分类两处均向 `selectCut(view, keepRecentTokens, keepRecentBytes)` 补齐透传第 3 参 `keepRecentBytes` 并叠加字节双水位裁决（`blocking` 优先于 `background`）。
   - **先无损清理再超限降级与持久化多段滚动摘要**：`pi-durable` `compaction.js`（`buildCompactionSummaryPlan`）与 `summarizerPrompt.ts`（`stripSessionStateNotesForConstraints`）/`manualCompactionGeneration.ts`（跳过 `kind === 'session_state_note'`）先剥离 `<session_state>` / `[session state note ...]` 块做无损清理，仅在仍超 `maxSummaryPromptBytes`（`130_000 B`）时才按确定性工具收紧与 `ROLLING_CHUNK_DEFAULT_MAX_BYTES = 115_000`（跨块携带摘要帽 `ROLLING_SUMMARY_MAX_CARRY_BYTES = 16_000`、硬上限 `MAX_COMPACTION_ROLLING_CHUNKS = 96` 块）拆为持久化多段滚动摘要；chunk 0 固化 `maxSummaryPromptBytes` 至 `CompactionCheckpoint`（连同 `chunkIndex`/`chunkTotal`/`chunkAttempt`/`rollingSummary`）防重放漂移，并在 `org.closure.invocation` 携带 `summaryChunk: { index, total }`（由 `antigravityAcpHangGuards.ts` 的 `parseRollingSummaryChunk`、`isRollingChunkCheckpointValid` 与 `canAdmitCompactionSummaryAttempt` 门控）。
   - **滚动块护照、物理记录上限与末块单点 Join**：`models.ts` 仅在滚动末块（`!isIntermediateChunk`）写入 `summary_text_sha256` 并调 `recordExternalSummaryQueued`，中间块成功时经 `gatewayServices.ts:setRollingSummaryChunkPassport` 颁发按 `rolling-task:${convId}:${taskId}` 隔离的护照防止后续块撞 `unknown-replay-refused`（并在末块/任务终态清理）；`nativeExternalTurn.ts` 放开 `invocationIndex > 0` 的生成轮溢出压缩恢复、保留单 turn `128` 条物理记录硬上限（`cli-native-physical-record-limit-exceeded`）与同 key 压缩重放守卫（`cli-native-summary-invocation-consumed`）、为无 `prepareTurn` 的适配器在滚动后续块走受控直备分支（仍强制 `qualifyConsent()`），且 `sealSummaryAdmissions` 仅验证非中间块（`!r.intermediateRollingChunk`）的最终 join。
2. **ACP 适配器预检、`ask_author` 540 KB 恢复、热会话超限退役、阻塞压缩 `P1` 提权与分片器修复（`antigravityAcpAdapter.ts`、`antigravityAcpScheduler.ts`、`antigravityAcpSeedReplay.ts`、`antigravityAcpPromptBuilder.ts`、`antigravityAcpTurnHelpers.ts`）**：
   - **预检与 540 KB 分片恢复**：`antigravityAcpAdapter.ts` 在 `gate.acquireSlot` 前执行 `preflightAcpTurnPayload` 预检、并在每批助手/工具回写后调用 `validateAcpPostAssistantPayload` 校验续轮负载；`ask_author`（`yieldedHumanWait`）恢复（恢复前释放 `warmLease = null`）与 `single-session` 回退均保持 `allowChunkedSeedReplay: true`（维持 `ACP_CHUNKED_REPLAY_MAX_BYTES = 540_000` 分片预算）；放开 `compactionTurn` 与 `single-session` 的 `allowChunkedSeedReplay`（压缩轮仅禁热复用，不再被锁死 180 KB）。
   - **热会话 `suffix > 180 KB` 退役与 `continuation` 自动降级 `full`**：热复用检出时若 `isAcpContinuationTransferable` 判 `suffixMessages` 超 `180_000 B`（`cli-acp-continuation-exceeds-transfer-limit`），立即 `checkedOut.cleanup` 退役旧热会话并冷重建；`antigravityAcpPromptBuilder.ts` 在 `mode === 'continuation'` 超 `maxTransferBytes` 且 `allowChunkedSeedReplay === true` 时自动降级 `mode: 'full'`（传 `fullMessages`）走分片重建。
   - **阻塞/手动压缩 `P1` 提权与 Fail-Closed 降级**：`antigravityAcpScheduler.ts` 的 `isLikelyCompactionShape` 移除 `maxRounds === 1` 误限；`classifyAcpTurnPriority` 将阻塞/手动压缩升至 `P1`（`reason: 'compaction-foreground'`），仅查 `tasks.record.background === true` 的后台压缩留驻 `P2`（`sqlite-compaction:background`），若查无库/非法 `taskId`/查询异常则 Fail-Closed 落 `P2`（`sqlite-compaction:unverified`）。
   - **`finalSafe = 180 KB`、图文分离分片与 seed RPC 诚实报错**：`antigravityAcpSeedReplay.ts` 将尾轮预算修正为 `finalSafe = Math.max(chunkSafe, Math.min(ACP_SINGLE_PROMPT_SAFE_BYTES, optMax))`（默认 `180_000 B`，修复旧 160 KB 误杀）并支持图文混合 `user` 消息的文本照常分片、`imageDescriptors` 仅挂尾轮发送；`antigravityAcpTurnHelpers.ts:runAcpChunkedSeedRounds` 透传真实 seed RPC/执行故障与非 `end_turn` 停因（`AntigravityAcpStopError`），不再将 RPC 异常误标为 `cli-acp-input-transfer-unqualified`。
3. **结构化手动压缩 IPC、会话级防重入与 10 语精确提示（`skillAndCompactionRuntime.ts`、`agentIpc.ts`、`AgentPanel.tsx`、`AgentInput.tsx`、`agent.ts`、`agentSessionSlice.ts`、10 语 `agent.yaml`）**：
   - 零新增 IPC 通道：既有受守卫 `agent:compact-session` 升级返回 `{ ok, compactedCount?, reason?, detail? }`（`ManualCompactionStructuredResult`），覆盖 6 种精确 `ManualCompactionPublicReason`：`session-not-found`、`session-running`、`project-busy`、`no-compactable-messages`、`native-compaction-refused`、`error`；`skillAndCompactionRuntime.ts` 补齐 `AbortError` / `manual-compaction-stopped` / `opts.abort?.aborted` 归类（`source-changed-or-aborted`）；前端 `agentSessionSlice.ts` 维护会话级 `compactingSessionIds` 防重入，经 `resolveCompactFailureToast` 结合 10 语 `agent.yaml` 与 `renderAgentErrorMessage` 消除英文内部 slug 泄漏并输出非循环超限提示（`agent.compactTransferLimitExceeded`），取代旧三合一模糊 Toast。
4. **全链路调用方 UTF-8 预算防线（精准限于 AGY ACP，直连 1M HTTP / `claude-code-cli` 零降质）**：
   - **真实协议透传（`slotAssignmentSchema.protocol` + `enrichSlotAssignment`）**：`slotAssignmentSchema` 补齐可选 `protocol` 字段并由 `modelGatewayIpc.ts:enrichSlotAssignment` 注入解析后的真实协议，供 Agent 侧与写章链精确识别 `protocol === 'antigravity-cli'`（不误伤直连 1M HTTP 与 `claude-code-cli`）。
   - **Deep Inquiry（`deepInquiryPromptGuard.ts`、`deepInquiryKvHelpers.ts`、`recursiveDagEngine.ts`、`readingEngine.ts`、`branchAgentRunner.ts`、`allyCardRunner.ts`、`sisterNetwork.ts`、`modelDriver.ts`）**：统一复用 `@closure/shared-contracts` 的 `sliceUtf8Tail` 并按真实协议分流阈值（非 ACP 保持高窗口预算）；ACP 轨下双文体终稿综合走 `synthesizeFinalReportWithMapReduce`（`DI_REPORT_DIRECT_MAX_BYTES = 135_000` 直通 / 超限按 `DI_REPORT_BATCH_MAX_BYTES = 110_000` 至多 3 级 Map-Reduce 归并，单次 `<= 140_000 B`）、深度共读与 R40 追问共用三槽位注水装配 `assembleThreeSlotBudgetedPrompt`（`DI_READING_MAX_BYTES = 140_000`）、Sister 迟到转向走 `buildBudgetedSisterLateSteerPrompt`（`140_000 B`）、Shadow Branch 系统提示经 `budgetBranchSystemPrompt` 封顶 `96_000 B` 且长循环经 `deepInquiryKvHelpers.ts:foldBranchMessagesSteppedInPlace` 实施 `140_000 B`（工具阶梯折叠）/ `260_000 B`（早期对话与 findings 折叠）双水位、Ally 多轮历史经 `budgetAllyTurnHistory` 封顶 `140_000 B`、`modelDriver.ts` 与分支单发由 `guardAcpPromptPayload` 做 `155_000 B`（system `<= 96_000 B`）最终兜底。
   - **写章链（`packages/shared-contracts/src/contracts/compile-report-acp.ts`、`apps/desktop/agent/src/nodes/acpChainBudget.ts`、`brief-compiler-node.ts`、`writer-node.ts`、`write-chapter.ts`、`llm-node.ts`）**：`compile-report-acp.ts` 定义 `110_000 / 140_000 / 165_000 B` 三级编译梯，由 `acpChainBudget.ts` 依托 `slotAssignmentSchema.protocol` 仅对 AGY ACP 槽位/显式开启运行生效（直连 1M HTTP / `claude-code-cli` 零受影响），覆盖 `brief-compiler-node`（`applyAcpByteBudgetToCompiledReport`）、`writer-node`（`renderWriterStablePrefixWithAcpBudget`，渐进降级次要风格与长设定并保 `previous_chapter_tail`）与 `write-chapter.ts`（`boundAdjudicatorVarsForAcp` `120_000 B` 裁决预算）；`llm-node.ts` 经 `isContextOrTransferLimitError` 识别 ACP/上下文超限后严禁追加重试 user 消息，改为就地按 `0.65`（上限 `115_000 B` / 下限 `24_000 B`）头尾裁剪单次重试或快速失败。
   - **子代理与通用工具返回硬帽（`apps/desktop/agent/src/runtime/toolResultBudget.ts`、`childAndBgRuntime.ts`、`gateway/pipeline.ts`）**：子代理 `sharedStoryContext` 经 `hydrateCappedChildSharedStoryContext` 按 `priority` 降序保活 `shared-story:l1-live-radar` 并封顶 `CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES = 48_000`；`gateway/pipeline.ts:executeModelToolCall` 经 `capToolResultOutputUtf8Bytes` **仅对 AGY ACP 槽位**执行 `TOOL_RESULT_HARD_MAX_UTF8_BYTES = 64_000` 硬帽（合法 JSON 输出包装为可解析的 `_truncated: true` JSON 信封、纯文本保头 70% + 尾 25%），且严格遵守 §32 **绝不篡改 `gate.result` 已提交 durable 重放结果**。
   - **长书拆书（`apps/desktop/client/shell/main/decon/{deconAcpBudget,adaptiveDeconSplit,p1Extract,p4Craft,p5Output}.ts`）**：`deconAcpBudget.ts:isDeconSlotAntigravityAcp` 复用 `configIpc.getModelDir()`、`strictSecretVault.readVaultFileSync` 与 `yaml.parse` 精准识别拆书槽位真实协议；`adaptiveDeconSplit.ts:isDeconContextRejection` 扩展识别 `cli-acp-input-transfer-unqualified` 等超限错误并在 `runAdaptiveDeconRequests` 叠加 `maxRequestUtf8Bytes` 触发句界二分；ACP 槽位启用 `DECON_ACP_CHUNK_MAX_UTF8_BYTES = 140_000` 连续装箱（P4/P5）与 P5 多轮归并 `reduceDeconP5SynthDrafts` / `runDeconP5GroupedDraftsAndSynth`（`DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES = 135_000`，至多 6 轮收敛），P1/P4 同步接入 `shouldTriggerDeconAdaptiveSplit`。

---

## 38. Closure 0.5.0 Wave 5：结构化并发生命周期隔离、ACP 地区错误拦截自动重试与全 5 链路代理恢复（2026-12-06）

1. **前景完成退役、单向信号解耦与并发 `bg=1` 维护隔离（`nativeExternalTurn.ts`、`nativeExternalTurnLifecycleHelpers.ts`、`hostTurnEngine.ts`、`antigravityAcpAdapter.ts`）**：
   - **`retireCompletedGeneration()` 幂等退役/停泊**：`hostTurnEngine.ts` 在 `settled.status === 'done'` 时严格按 `external.markNativeCompleted()` → `external.retireCompletedGeneration()` → `runPostDoneSummaryMaintenance({ seal: () => external.sealSummaryAdmissions() })` 顺序执行；`NativeExternalTurn.retireCompletedGeneration()` 仅幂等关闭/停泊已完成的前景生成流，保留 `preparedAnchor` 直至外层 `external.close()`，确保后续 `bg=1` 压缩摘要块仍可安全锚定源。
   - **终态边界退役与单向父→子信号解耦**：`antigravityAcpAdapter.ts` 将 `'native-terminal-committed'` 纳入 `AntigravityAcpBoundaryRetireError`（与 `'native-boundary-ended'` 同属正常边界退役，不触发误报崩溃）；`owner.completionSignal`（`this.ownerSignal`）与 `generation().invocation.signal` 彻底单向解耦（仅父→子传播），已提交 `done` 主轮绝不被并发 `bg=1` 维护任务失败反向回滚（用户显式 Stop 除外）；`sealSummaryAdmissions` 放行已准入的滚动 `bg=1` 后续块完成收尾。
2. **ACP 地区限制错误拦截、准入层独立重试与全 5 链路代理恢复闭环（`antigravityAcpSilentPatterns.ts`、`antigravityAcpOutputFilter.ts`、`antigravityAcpDiagnostics.ts`、`antigravityAcpHangGuards.ts`、`packages/shared-contracts/src/contracts/modelRetry.ts`、`packages/model-protocols/src/{streamErrorClassifier,withPolicyRetry}.ts`、`modelRetryContext.ts`、`modelGatewayIpc.ts`、`piDurable/{models,modelsLocationRetry,nativePreparationWitness}.ts`、`runtimeIncidentCoordinator.ts`、`RuntimeIncidentCard.tsx`、`toolMeta.ts`）**：
   - **静默错误精确分流**：`antigravityAcpSilentPatterns.ts` + `antigravityAcpOutputFilter.ts` 拦截混入流式输出的 `⚠ FAILED_PRECONDITION (code N): User location is not supported` 为 `cli-acp-location-unsupported`（`failureKind: 'acp-transport'`，`stage: 'location-unsupported'`），裸无 `⚠ ` 前缀的 `User location is not supported for the API use` 仅在零正文零思考前置下拦截（避免误杀正常讨论或引用该句子的正文），其余 `FAILED_PRECONDITION` 统一拦截为 `cli-acp-failed-precondition`（`failureKind: 'acp-executor'`）。
   - **网关层零复派红线与准入层独立 `location-unsupported` 重试**：
     - `cli-acp-location-unsupported` 纳入 `modelRetry.ts` / `streamErrorClassifier.ts` / `antigravityAcpHangGuards.ts` 自动重试退避矩阵，对应统一终态错误码 `'location-unsupported'`（不进 `antigravityAcpScheduler.ts` 的 `isUpstreamRiskControlError` AIMD 限流冷却，避免因单次代理漂移误伤并发池）；
     - **网关层红线**：`runDirectGatewayRetry`（`apps/desktop/client/shell/main/model/modelRetryContext.ts`）与 `runFallbackLoop`（`modelGatewayIpc.ts`）在 `hasNativeContext === true` 时严格零复派，严禁复用同一 `native.preparation` / `attemptId` / `physicalAccounting` / Arc witness；
     - **准入层独立重试**：原生 `pi-durable` HTTP 轨（`streamSimple` 与 `completeSimple` 含 `compaction-summary`）的 `location-unsupported` 自动重试统一收口于 `wrapModelsForAdmission`（`apps/desktop/client/shell/main/runtime/piDurable/models.ts`）+ `runWithAdmissionLocationRetry` / `collectQualifiedLocationUnsupportedRetryPriors`（`modelsLocationRetry.ts`）+ `readNativePreparationFacts`（`nativePreparationWitness.ts`）：仅在零可见输出 / 零工具调用 / 非 plan / 非 abort 时结算本次 `attemptId` 后按统一 7 步退避重新申请独立 `attemptId` + 独立 `physicalAccounting` + 独立 `closure_pi_attempts` 行，严格受 `multiUnit` / `unknown-replay-refused` 真实门禁 Fail-Closed 约束；`429` / `5xx` / network 保持零准入层自重（仍归 `pi-durable` 零双重叠加）。
   - **重试耗尽后全 5 链路代理恢复闭环与工具错误码转译**：重试耗尽后，主对话、后台子任务（`resume_bg_task`）、写章链（`ChainOutcome.tsx`）、拆书（`DeconGateAndProgressView.tsx`/`DeconPage.tsx`）与 DeepInquiry（`DeepInquiryWorkbench.tsx` / `DeepReadWorkspace.tsx`，落定 `partial` 含影子分支暂停时经工作台横幅、`ActivityLeaseBar` 与 `resumabilityBridge` 三端暴露一键续跑）全 5 条链路统一经 `RuntimeIncidentCoordinator` 落 Tier-D 纯本地故障卡（单出口 `renderAgentErrorMessage` 零英文内部码泄漏 + 换代理节点提醒 + 各子系统主恢复按钮 + `open_network_settings` 直达网络代理设置）；`toolMeta.ts` 同步覆盖 `FallbackChainExhaustedError` 的裸 `\blocation-unsupported\b` 转译。

---

## 39. ACP HTTP MCP 并发入队准入隔离与准入错误码白名单补齐（2026-12-09）

1. **HTTP `/mcp` 全量安全门控 + 在途实时 `native-operation-tool` 精准豁免（`antigravityAcpMcpHttp.ts`、`antigravityAcpAdapter.ts`、`antigravityAcpAdapterHelpers.ts`、`antigravityAcpTurn.ts`、`antigravityAcpSessionPool.ts`、`nativeReleaseGuard.ts`、`nativeExternalTurn.ts`、`gatewayServices.ts`、`hostKernel.ts`、`nativeOperationTool.ts`）**：
   - `AntigravityAcpMcpHttpOptions` / `AntigravityAcpMcpTurnBinding` 新增可选 `assertIngress`（缺省回落 `assertCurrent` 保向后兼容），`PoolableAcpMcpHttp.rebindTurn` 同步收窄对齐 `AntigravityAcpMcpTurnBinding | null`；`NativeReleasePhase` 扩展为 `'current' | 'ingress-in-flight' | 'continuation'`；由 `createAcpEpochMcpGuard` 统一协调单 epoch 内三道并发边界：
     - **空闲入站（`inFlight === 0`）**：`/mcp` 入口（含 `initialize`、`tools/list`、`tools/call`）与工具回调入队前执行完整 `assertRelease('current')`（含 `assertExternalContinuation` / `authority` / `consent` / 严格 `assertNativeOperationToolsSettledInTx`），并在 `waitIngressBeforeTool` 中等待已在途的空闲入站校验全部完成后再进入 `callbacks.onAssistant`，消除同 tick 并发入站与首工具写入 `status='dispatching'` 的竞态；
     - **工具在途并发入站（`inFlight > 0`）**：并发抵达的 `/mcp` 请求（后续 `tools/call`、`tools/list`、`initialize` 等）**绝不跳过** `validateComposedRelease`——仍完整执行 `assertMediaReleaseAvailable`、`isLatched`、`modelAdmissionGuard`、`authority.adjudicateInTx`、`externalAuthoritySnapshot`（含外部 SQLite `cancel_generation` 推进）、`qualifyConsent`、`assertCliExecutionFiles`、`assertPreparedCurrent` 与 `warmLease` 检查，仅通过 `'ingress-in-flight'` 相位沿 `validateComposedRelease` → `assertExternalContinuation` → `attemptRunBudget` → `assertNativeOperationToolsSettledInTx` 传递 `allowLiveDispatchingConversationId`，仅放行属于**当前项目（`${path.resolve(projectPath)}\0${occurrenceKey}` 项目隔离复合键 + `Symbol` 令牌防重入误删）与当前会话且 `operationHash`/`tool_id`/`params_hash`/`manifest_revision`/`authority.projectPath` 全字段吻合、并在进程内实时 `activeDispatchingOccurrences` 登记在途**的 `status='dispatching'|'pending'` `native-operation-tool` 行；`status='unknown'`、崩溃遗留未登记的 SQLite `dispatching` 行、跨项目同 key 遗留行、字段漂移/损坏行、异会话行以及任何取消/撤销/同意吊销一律立即 Fail-Closed 拦截；
     - **出队执行与回包前完整 Fail-Closed 门禁**：`drainQueue` 在每条工具执行前（`current()`）与完成后（`current('continuation')`）及 `assertPostDispatch` 均强制执行严格 `assertRelease('current')`（零 `dispatching` 豁免），`wrapDispatch` 对同步抛错亦通过 `try/catch` 调用 `flushPost(id)` 避免 `postDispatch` Map 泄漏；`drainQueue` 经 `afterDispatchResolved` 等待上一条已解析工具完成 `assertPostDispatch` 后才出队下一条，杜绝下一条进入 `dispatching` 反向击穿上一条回包校验；前序工具若落为 `status='unknown'` 或中途失效，立即阻断回包与后续队列执行。
2. **主进程诊断准入错误码封闭白名单补齐（`piDurable/modelAdmissionCodes.ts`）**：
   - 在保持封闭 lowercase kebab-case 白名单防凭据/密文泄漏的前提下，补齐 `attemptRunBudget` 经 `gatewayServices.ts` 派生的 `run-budget-*` 受控拒绝原因（含 `run-budget-native-operation-tool-effect-unknown`、`run-budget-identity-unprovable`、`run-budget-reseed-conflict`、`run-budget-<authority-code>`）、`modelAdmissionGuard` 的 `turn-<authority-code>` / `turn-parent-<authority-code>` / `turn-parent-cancel-generation-mismatch` / `turn-parent-cancelled` 与 `global-llm-plan-unqualified`，纳入 `KNOWN_MODEL_ADMISSION_DENIAL_REASONS`，避免日志退化为裸 `model-admission-denied`。

---

## 40. 全局防拒答 SSoT、三段流式韧性与 AGY ACP 1.5.30 演进契约（2026-12-13）

1. **全仓唯一防拒答与可用性单源（`packages/shared-contracts/src/contracts/safetyRefusalSignal.ts`）**：
   - 收口全仓拒答与模型不可用检测至零依赖单源 `safetyRefusalSignal.ts`，覆盖：① 协议级信号（`detectProtocolSafetyRefusalSignal`：OpenAI/Google/Anthropic 终端安全码 + `ACP_REFUSAL_ERROR_RE` 拦截 `acp-spike-stopped:refusal` / `AntigravityAcpStopError` `refusal`）② 模型不可用信号（`isModelUnavailableSignal`：`Model unavailable` / `cli-acp-model-unavailable`）③ 10 语硬拒答（`MULTILINGUAL_HARD_REFUSAL_RE`，限 `<= 900` 字）④ 无抱歉短拒（`APOLOGYLESS_SHORT_REFUSAL_RE`，限 `<= 500` 字保护小说对白）⑤ 空正文/纯托词大纲（`detectEmptyOrFormattedExcuseRefusal`，先剥 `<think>` 与 Markdown 模板再判空或托词）；
   - `evaluateDualLayerRefusal` 对每条纯文本回复实施双层本地判定：0ms `screenSafetyRefusalFast` 快筛 → 放行文本送本地 `DualLayerGoalDecisionRunner`（`purpose: 'goal-validation'`，二选一 `'completed' | 'not-completed'`）语义复核；决策模型不可用时诚实标注 `decisionModelDegraded` 并回落 `HEURISTIC_SOFT_REFUSAL_RE`（带工具调用的回复跳过拒答误判）。
2. **三段流式看门狗、自动续写、未提交草稿回滚与智能兜底（`piTextCarrier.ts`、`nativeEnhancedGoal.ts`、`modelGatewayIpc.ts`）**：
   - **三段流式看门狗**：首包等待超时 + `DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS = 85_000`（85s Chunk 空闲）+ `DEFAULT_STREAM_TERMINAL_GRACE_MS = 4_000`（4s 终态宽限）；
   - **`length`/中段断流自动续写**：`PiAutoContinuationOptions` 封顶 `DEFAULT_AUTO_CONTINUATION_MAX_ROUNDS = 2`（最小干净续写基线 `DEFAULT_AUTO_CONTINUATION_MIN_CLEAN_CHARS = 300`）；
   - **纯文本未提交草稿回滚重试（`PiDraftRollbackOptions`）**：默认最多 `DEFAULT_DRAFT_ROLLBACK_MAX_RETRIES = 3` 次（硬上限 5）；尝试期间暂缓 `native.onMessage` 提交，捕获拒答或 `< minCleanChars` 中段断流时直接丢弃未提交草稿并通过 `onStreamReplacedNotice` 通知前端换稿（零历史污染）；**一旦观测到工具调用（`hadToolDelta || response.toolCalls.length > 0`）立即放行提交，已提交工具副作用永不重放**；
   - **智能兜底默认续接（`nativeEnhancedGoal.ts`）**：`executionMode === 'tavern-compat'` 且未显式设置 `tavernEscalationFallback` 时，自动按当前已配置资源默认续接（存在 `directModels` 时默认 `'tagged-direct'`，否则存在 `evaluator` 默认 `'tvd'`，均缺席时 `'none'`）。
3. **AGY ACP 1.5.30 能力与精准风险门控冷启预热（`agyQuotaSaver.ts`、`antigravityAcpEphemeralIsolation.ts`、`antigravityAcpHostPool.ts`、`antigravityAcpAdapter.ts`、`antigravityAcpClient.ts`、`antigravityAcpTurn.ts`、`antigravityAcpTurnHelpers.ts`）**：
   - **默认自定义隔离 Agent 与软版本指引**：因新版 `agy 1.5.30` 已修复自定义 `--agent` 4x 消耗，`AGY_ACP_QUOTA_SAVER_DEFAULT = false`（默认启用隔离 `closure-acp` Agent）；`AGY_RECOMMENDED_MIN_VERSION = '1.5.30'`（仅作 `isAgyVersionOutdated` 软升级提示，不构成硬版本锁）；
   - **中性文学基底与临时顶层覆写槽**：`ACP_ISOLATED_AGENT_MARKDOWN` 声明 `excludeDefaultComponents: true`、`tools: []` 与中性文学创作工作台基底；可选 `ephemeralAgentSystemOverlay` 经 `buildIsolatedAcpAgentMarkdown` 与 `hashEphemeralAgentOverlay` 分池隔离写入 `<userData>/agy-acp-ephemeral/<runId>/`，绝不落盘 `~/.gemini` 或 `00000`；
   - **1.5.26+ / 1.5.28+ 协议能力**：`1.5.26+`（`AGY_EAGER_MCP_META_MIN_VERSION`）在 `session/new` 强制携带 `_meta: { disableBuiltInTools: true, antigravity: { forceAllToolsEager: true } }` 防止懒加载隐藏 `mcp_*` 工具 Schema；`1.5.28+`（`AGY_SESSION_FORK_MIN_VERSION`）支持原生 ACP `session/fork`；
   - **精准风险门控冷启预热（`runAcpWarmupProbeRounds`）**：仅对非热复用冷会话经 `resolveAcpColdWarmupPolicy` 复用既有拒答风险分类信号（`refusalDowngradeActive` / `recentRefusalByAffinity` / `refusalRiskHint` / 显式策略）按需触发（压缩轮、带 `outputSchema` 或无风险常规轮次 **0 开销跳过**）；预热轮用量统一经 `callbacks.onUsage(u, '${prefix}:acp:warmup')` 诚实记账；由 `antigravityAcpResilience.test.ts` 与 `resilienceAndRefusalSsot.test.ts` 回归守护。
4. **ACP `post-text` 流空闲超时草稿回滚重试、`'stream-idle-timeout'` 精准分类与静默 `NOT_FOUND (code 404)` 拦截（2026-12-14）**：
   - **`post-text` 无工具副作用草稿回滚与 120s 看门狗（`antigravityAcpTurnHelpers.ts`、`antigravityAcpTurn.ts`、`antigravityAcpAdapter.ts`、`antigravityAcpRetry.ts`、`antigravityAcpAdapterHelpers.ts`、`nativeExternalTurn.ts`、`acpPriorityContext.ts`）**：`DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS` 调整为 `120_000`（120s），降低长思考/中途停顿误杀；`AntigravityAcpStreamIdleTimeoutError` 携带 `hadToolCall` 并设 `retryable = !hadToolCall`——纯文本无工具调用时（`!hadToolCall && !hasCommittedToolSideEffects`）经 `resolveAcpAttemptFailureOutcome` 进入纯文本草稿回滚重试（受 `DEFAULT_ACP_MAX_DRAFT_STREAM_RETRIES` 封顶），纯 `reasoning` `pre-text` 重试/降档亦触发 `onAttemptDiscarded` 清理已弃思考块且不扣减正文草稿重试额度，一旦观测到任意工具调用或已提交工具副作用则强制 `retryable = false` + `markChunkEmitted()` 严禁重放；`NativeExternalTurn` 经 `wireExternalTurnRuntimeCallbacks` 接通 `onAttemptDiscarded`（`discardNativeConsumerDraft` 结束旧块并重建空白 `emitter`），防止草稿丢弃重试时旧半截正文或思考块残留在新尝试流或中断回退内容中。
   - **独立错误码 `'stream-idle-timeout'`（`packages/shared-contracts/src/contracts/modelRetry.ts`）**：`MODEL_RETRY_REASON_CODES`（及派生的 `MODEL_TERMINAL_ERROR_CODES`）新增 `'stream-idle-timeout'`，`classifyModelRetryReasonCode` 与 `classifyModelTerminalErrorCode` 优先于通用 `/timeout/i` 将 `cli-acp-stream-idle-timeout` / `AntigravityAcpStreamIdleTimeoutError` / `stream idle timeout` 归类为 `'stream-idle-timeout'`，不再误报 `'network-timeout'`。
   - **静默 `⚠ NOT_FOUND (code 404):` 拦截（`antigravityAcpSilentPatterns.ts`、`antigravityAcpDiagnostics.ts`、`antigravityAcpHangGuards.ts`、`packages/model-protocols/src/errors.ts`）**：严格要求 `⚠ ` 前缀（兼容空白变体，不误伤普通讨论 404 的小说正文）拦截为可重试 `cli-acp-not-found`（`failureKind: 'acp-transport'`，`stage: 'not-found'`），纳入 `ACP_RETRYABLE_SILENT_ERROR_CODES` 与安全诊断分类，且保持 `isUpstreamRiskControlError === false` 不误伤 AIMD 限流冷却。






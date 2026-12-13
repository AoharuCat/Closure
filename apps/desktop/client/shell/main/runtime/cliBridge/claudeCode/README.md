# Claude Code CLI carrier

The current shipped cohort uses official TypeScript Agent SDK **0.3.304** alongside
separately installed Claude Code **2.1.304+**. `installClaudeCodeCliAdapter()` registers it without startup I/O. SDK/legacy MCP/zod4 live behind the private
JavaScript workspace facade, loaded dynamically; the shell's zod3 remains
unchanged. No SDK CLI binary is installed or redistributed.

`resolveExecutable` only locates the selected installation and returns its exact
canonical launcher path, with the original cancellation checked before and after
resolution. It reads no authentication/configuration or profile and starts no
SDK, CLI or model process. Automatic selection uses the existing resolver;
an unavailable explicit pin fails without an automatic fallback. On Windows,
an official npm `.cmd`/`.ps1` shim is read as data and resolves to its adjacent
installed `node_modules/@anthropic-ai/claude-code/bin/claude.exe`; its shell source
is never executed. Direct executable selection returns its real path. Version
and capability qualification remain a separate fresh preflight.

`qualifyTurn` performs a bounded no-model executable/version/auth/policy/model
catalogue qualification before native admission. A catalogue permits selecting
a model; it is not entitlement proof. Only a successful invocation makes a
model `available` for that exact credential generation in this process.
Authenticated discovery initially reports `catalog`; it reports `ready` only
after an actual invocation succeeds for that executable/authentication identity.
Successful qualification also returns the freshly probed `executableVersion`
alongside the selected model's capabilities. It does not reuse an old catalogue
version. A version difference alone never decides compatibility.

Required-contract qualification runs automatically for a new executable/SDK
artifact identity. The official SDK drives the selected installed CLI against
an ephemeral IPv4 loopback peer in a separate credential-free owned profile.
It proves boolean hook acknowledgment, the closed MCP face and live removal/addition,
an exact PNG and committed role/tool-error/author-choice history with fresh system
input, original call/arguments and awaited host reply, two response IDs,
official StructuredOutput and terminal/usage agreement, and refusal of an unlisted
builtin without an effect. Optional response fields and unrelated code rebuilds
are allowed. The peer sends two positive responses and one negative response;
an already queued internal request after the unknown-tool stub receives an error,
never another model response. No user endpoint, credential or native effect is used.
This local conformance is not a real account/model/vision-entitlement test.

Successful contract evidence is cached in memory by actual CLI and SDK artifact
hashes plus file identity. Concurrent qualification shares one bounded probe.
Code changes invalidate that evidence and prior `available` status; fresh compatible
code qualifies without a version/hash whitelist. Actual executable version and known
SDK launch files remain provenance. A prepared lease checks those original file
identities before input, tool/media/rebuild release and response boundaries; an
update during a lease refuses, never silently substitutes the new source. Replacing
already loaded SDK code requires restarting the application before qualification,
so cached module code cannot be certified against a different disk artifact.
Specific `claude-cli-compatibility-*` errors identify required-contract failures.
The probe is limited to20 seconds under the existing25-second discovery deadline;
only owned CLI processes, local connections and scratch profiles are closed.

Production execution uses a main-only `prepareTurn` lease. It captures the
selected/default allowlisted auth, full endpoint and model mapping once into an
owned profile, and qualifies policy/version/auth/catalogue on that same profile.
Run consumes the lease once and reuses its profile; live tool refresh never
recreates configuration from the reference. The no-input catalogue process is
closed before returning the lease; run owns a new process using that same copy.
Qualification metadata contains capabilities/version and known code artifact paths. Source material and
credential-derived identity stay in private closures, never native history,
renderer DTOs or logs. Direct `runTurn` remains for legacy private fixtures;
the production registry requires preparation for the automatic-resolution path.

`assertCurrent` rereads only the existing narrow selector to compare against the
capture. It never applies that reread to the running profile. Canonical selected
file location/identity, effective API fields in fixed allowlist order, default
precedence and selected environment changes are checked. Same-path replacement,
credential/route/model changes, unexpected owned credentials or OAuth refresh
refuse; no credential is written back to its source. Unselected hooks/permissions
are ignored. The source check is bounded to5 seconds and remains under the
original abort/deadline. Managed policy is rechecked independently. Source is
checked before SDK input, at observed response boundaries, before native tools
and after the same awaited host reply, before MCP release and live refresh.
Opaque SDK internal HTTP continuations may already be started before observation;
this does not guarantee remote cancellation. Known usage remains observable,
and rejection retains incomplete/unknown accounting. Closing/cancelling a lease
is idempotent and never replaces an earlier operation failure. A closed/cold
lease is not reconstructed or promoted into a new grant by this adapter.

Default configuration reads the selected CLI config directory's `settings.json`
(`CLAUDE_CONFIG_DIR`, otherwise `~/.claude`). Only its endpoint, bearer token/API
key and model aliases/display metadata are selected. Allowed API environment
fields are fallback values; settings override them, and selected settings
credentials replace competing ambient credentials. With no API configuration,
authentication falls back to `CLAUDE_CODE_OAUTH_TOKEN`, then the minimal default
OAuth credential object. Discovery and invocation use the same selector.
An explicit `cliConfigRef` can name a settings file/config directory, an OAuth
credential file, `env:ANTHROPIC_AUTH_TOKEN`, `env:ANTHROPIC_API_KEY` or
`env:CLAUDE_CODE_OAUTH_TOKEN`. `isolated` selects no source. Settings references
select only that file/directory's allowed fields; API environment references
select that credential and related allowed environment fields. Missing API
credentials remain not authenticated; configured credentials initially remain
`catalog` until an actual invocation succeeds for that exact source identity.
API configuration is not a CLI account login. The SDK's model catalogue preserves
configured alias IDs and custom names; a vendor-shaped ID or CLI-reported
`firstParty` label does not establish the gateway's underlying backend. Discovery
exposes only configuration source/method and endpoint **origin**, never route
path/query or credentials. Upstream-supported fields are documented in
[Claude environment variables](https://code.claude.com/docs/en/env-vars) and
[model configuration](https://code.claude.com/docs/en/model-config).

The selected alias is preserved in SDK options and the request route stays fixed.
API gateways may return a different model ID, which is recorded separately via
`onModelIdentity` and completion.reportedModelIds as a **provider-reported fact**.
It is not substituted into model selection/native authority or treated as proof
of backend weights. The same response cannot change its reported identity.
CLI-login routes retain the known-model mismatch guard; omitted model metadata
remains unknown. Failed invocations retain observed usage and reported IDs in
ClaudeCliTurnError with usageComplete=false. All owned cleanup is attempted;
query/MCP/process/profile cleanup failures cannot replace the first operation
error or signal reason, and their static diagnostic codes are retained.
An SDK failure verdict is recorded before pending host/control waits are drained:
closing its control channel cannot replace a known provider error. Reported
terminal usage survives that rejection. A known-failed response never commits
unfinished tool blocks. Native terminal controls are host-owned outcomes;
ordinary dialogue does not acquire methodology-only ask_author merely because
the prompt names it. The private carrier's actual ask_author fixture proves a
host wait, explicit choice and one admitted successor; App author-card behavior
and terminal presentation remain common acceptance work.

Each child still receives an owned private HOME/config directory. Private
settings/history/hooks/plugins/permissions, API key helpers, OAuth from an API
settings file, proxy variables and unrelated environment fields are excluded.
A nonempty managed-policy tier is rejected before CLI auth helpers/model
dispatch. Scratch profiles are deleted after owned process exit.

Only the finite current Closure MCP face is exposed. A full response is assembled
through `message_stop` before the host receives its complete parallel tool batch.
The batch is registered before its host callback starts. The native host owns
all effects, approvals, source checks and successor admission. PreToolUse verifies
the complete batch/call and original arguments, then attaches a random single-use
invocation correlation token. It grants no native authority and performs no
effect. The MCP handler consumes that token once and awaits the same ordered host
reply before returning it. This keeps long native/author waits out of the hook
callback. Hook and MCP timeouts are explicitly bounded by the remaining native
deadline plus teardown grace; the owned native timer remains authoritative.
The host sees only the original arguments. Face replacement
must allow completion of the old committed batch, including late sequential
hooks, while denying new removed calls. Cancellation clears tokens and waiters.
Readable MCP results are bounded to 96 KiB with explicit character/token limits
and ordered Unicode-safe text segments. The installed CLI retained all 30,000
CJK characters in the loopback large-result case without enabling Read. Larger
replies fail explicitly; filesystem
Read is never enabled to follow a spill file.

`exactResume: true` means **native committed-history reconstruction**. Each
invocation uses a fresh private CLI profile with persistence disabled and the
exact host-supplied cutoff. Roles, order, tool arguments/results/errors, author
facts and metadata are explicit inert historical data. Historical image bytes
are carried in native image blocks with stable position references instead of
base64 prose. Current system instructions and current user input stay separate
from that data. No historical tool is executed. SDK resume/fork/session readers,
private JSONL reconstruction and latest/text matching are not used. The public
`shouldQuery:false` assistant-role seed candidate was rejected by the installed
CLI and is recorded as a negative fixture, not used in production.

Original images are bounded to eight parts and 8MiB of decoded bytes across
current and committed-history input, with canonical base64 and matching actual
MIME. The installed CLI otherwise recompresses the large PNG fixture to JPEG.
Image-bearing invocations therefore use public SDK URL image sources with
random, closed-set correlation URLs and an invocation-owned localhost transport.
The CLI neither fetches these URLs nor adds resized-coordinate instructions.
Before the captured endpoint receives a body, only the exact bound image source
spans are replaced with admitted original bytes/MIME; every other JSON token is
retained. Unknown, missing, repeated, foreign or reordered image URLs refuse.
The URLs are correlation only, never authority and never forwarded upstream.

The transport retains the prepared profile's captured endpoint/auth in memory,
checks original model/tool face/output cap/native identity, and awaits the real
media/source gates both before connecting and again before sending the body.
Source/cancel/deadline drift stops further release and response delivery. Epoch
close invalidates its listener and URLs; no redirects, fallback, retries or
independent model loop are added. Image-free calls retain their prior path.
Synthetic installed-SDK tests prove API-key/auth-token and OAuth-header forwarding
to the fixed official origin through a test-only network dial; they do not prove
real OAuth refresh, account entitlement or remote image understanding. Normal App
qualification remains the parent's acceptance work.

CLI budgets enforce deadlines, finite visible rounds and reported cumulative
usage; they may exceed a soft token threshold. SDK maxTurns and
CLAUDE_CODE_MAX_OUTPUT_TOKENS are additional controls. The latter was verified
in the actual model request, and is not a whole-invocation hard token limit.
The installed SDK can make another HTTP request after a `max_tokens` response
even with maxTurns=1. Every new response ID is counted; content-block frames
sharing that ID are not extra responses. Only the host's trusted caller-specific
JSON completion policy can admit two responses; old/ordinary one-shot inputs
still admit one, and a third is rejected. That HTTP request may already have
started before the visible boundary is observed. Its known input usage is
retained before rejection, while the remaining usage stays unknown.

The SDK terminal returns only the last text suffix after its capped continuation.
The carrier preserves the ordered prefix only for a proven no-tool chain:
completed max_tokens response, SDK `isSynthetic` user text, then the next response.
It neither relies on the instruction's wording nor joins unrelated answers or
tool rounds. Both response identities and all usage remain accounted. Explicit
schemas validate the complete reconstructed text; earlier prose is never dropped
to make JSON pass. Rejected invocations retain a bounded SDK checkpoint alongside
their first error and partial usage, without provider bodies or credentials.
`responseMode` selects response transport; synchronous `json` transport may
return ordinary text. Explicit `generation.outputSchema` constrains content:
the detached exact schema is included in the current system prompt and terminal
JSON is fully checked by the existing MCP client's bundled AJV8/formats validator.
An explicit object schema additionally selects official SDK `outputFormat`.
Without a supplied schema, the main-qualified `decon-p1b-facts` purpose selects
the shared readonly `DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA`: a nonblank synopsis,
the five existing arrays and raw paraRange/quote item shapes. Legitimately empty
arrays remain valid; persisted span shapes are not model wire input. The
`reader-audit-json-repair` purpose selects `READER_AUDIT_WIRE_JSON_SCHEMA`:
required verdict/summary, open dimension names and verdict strings, optional
defaultable collections, grounded finding fields and the existing enum values.
It accepts clean empty reviews. Agent parser defaults and business clamps remain
unchanged; format validation cannot substitute for those semantic checks.
Original business validators still own source anchoring and content quality.
Prompts and responseMode never mint this
purpose. Non-object schemas retain prompt plus full terminal validation;
no schema is wrapped, weakened or silently converted to an object.

The sole SDK-created bare `StructuredOutput` is an invocation-local, zero-effect
format control. Bind its complete response/call/session/arguments before its
PreToolUse hook, require the matching local tool-result carrier, and match both
terminal text and `structured_output` to its original validated value. It never
enters a native tool callback or creates an effect/author grant. One narrow
two-response sequence is qualified: a complete first end_turn/stop_sequence
JSON object, then its identical official format control and terminal. Before
schema validation, the original visible text, raw streamed control arguments
and terminal JSON text each prove their own complete canonical token encoding
(apart from external JSON whitespace). Only then may complete value comparison
ignore object-key insertion order recursively. The original text is returned
unchanged and emitted once.
Different/extra/missing keys or values, reordered arrays, duplicate keys,
alternate string escapes, nonfinite
numbers, unsafe integers, -0, isolated surrogates, missing raw proof, depth over64 or more
than16384 proof nodes refuse. This conservative qualification is not a generic
JSON repair algorithm. Object keys may arrive in a different insertion order;
no fields, array items, strings or numeric values are ignored. Binding failures
retain only missing-raw / preceding-notcanonical / complete-value-different /
raw-control-notcanonical enum suffixes, never bodies or secrets.
Finite canonical decimals such as0.1,0.125
and1.25 qualify when complete token re-encoding is unchanged; long rounded
decimals and normalized1.0/1e0 tokens refuse. Initial-block text still refuses because the
pinned CLI omits it from the follow-up's assistant history. Both real responses
consume the original bound; a third is never admitted. Mixed Closure effects,
other preceding/adjacent prose or text, private/custom same-name tools, conflicting
arguments/results/terminal, replay and genuine child frames refuse. SDK format
denials/schema repairs consume the same finite response IDs and original
deadline; a third visible response is refused. SDK num_turns can include a local
format step and is not substituted for observed model response IDs. A refusal
can race an opaque internally started request; retain unknown consumption.

Default/no-dialect and
explicit draft-07 schemas support composition, nested arrays/objects, enums,
formats and self-contained references without coercion, default insertion or
extra-field removal. Invalid/unknown keywords, unresolved external references,
async schemas, unsupported declared dialects and schemas over64KiB fail explicitly
before model input; they are not silently reduced to JSON.parse. Explicit temperature
and cache-control requests have typed refusals because this SDK provides no
qualified mapping. Thinking effort is qualified against the live model catalogue.
For an explicit output schema or the host-qualified p1b/reader JSON completion
proof, a finite per-request output cap and automatic thinking (absent or auto),
the carrier allocates at most one quarter of that cap to
fixed thinking. A share below the SDK's 1024-token minimum disables thinking.

On a catalogue-qualified adaptive model, the installed CLI converts a fixed
budget to adaptive thinking; the carrier therefore disables this automatic
structured default through the owned query before releasing its input. This is
a request configuration, not a guarantee that a third-party service obeys it.
Explicit off/custom/effort controls, ordinary automatic text, and requests
without a finite cap retain their existing mapping. The frozen JSON purpose is
not permission or another response allowance; every response ID still consumes
the admitted visible window. The carrier never derives this purpose from a
prompt, a reported model name, or the synchronous responseMode setting.

P5 book-reading Markdown has its own main-qualified `markdownOutputAllocation`
(`version:1, source:'decon-p5-book-reading'`). Only the captured decon/writer-draft
book_reading/all call with its exact system/user hash may carry it; ordinary
intake, altered source and missing/corrupt original proof refuse. Without a finite
original output cap, the qualified hint preserves the existing SDK auto mapping
and never invents a cap. With a finite original cap and generation thinking auto,
this separate P5 purpose requests disabled thinking to prioritize Markdown space;
the qualified JSON purposes retain their one-quarter automatic allocation.
This adds no JSON schema/outputFormat, effects, extra response, deadline or budget. Explicit
off/custom/named thinking and ordinary dialogue/HTTP remain unchanged. A backend
ignoring the control still fails at the original visible bound; partial usage
and the reservation's unknown remainder stay intact.
Result/modelUsage counters have a fresh-query baseline; block repeats and
cumulative snapshots are not summed twice. Missing usage remains missing;
cache read/write are subcounters already included in prompt/total tokens.
`usageComplete` is true only for a successful fresh query with complete main
and model aggregates that reconcile with observed tokens, and no observed
retry/aborted accounting gap. Other outcomes retain the host's unknown remainder.
SDK costs are estimates and are not emitted as subscription cash charges.

Run protocol qualification on SDK/CLI upgrades with
`CLOSURE_CLAUDE_LOOPBACK_TEST=1 pnpm --filter @closure/desktop-shell exec vitest run test/claudeCodeCliQualification.test.ts`.
It uses the actual installed CLI against an owned loopback API with fixture
credentials, proving isolation, full batches, hot face replacement, result
delivery, media/cutoff reconstruction, output control, cancellation, third-party
endpoint/auth/model alias selection and explicit schema validation. It
does not prove account entitlement, real model quality, normal App integration
or packaged App acceptance. Those remain the parent acceptance work. SDK
commercial distribution and local CLI OAuth applicability remain a release
decision; the upstream license is preserved in LICENSES and NOTICE.


Native terminal cancellation coalesces the input-abort callback and explicit host stop into one owned interrupt/cleanup. A committed native terminal may reject its held MCP reply before the SDK interrupt receipt arrives; the resulting exact Query-closed rejection is an expected shutdown race only for that trusted terminal reason and with no known provider failure. It does not certify remote queue cancellation or complete usage. The native result remains committed, reported partial usage remains unknown for settlement, and unexpected interrupt/cleanup failures still surface. No successor result is released to the CLI.

The pinned CLI emits a passive `tool_progress` heartbeat after30 seconds while
an MCP reply is held. Accept it only for a tool ID/name in this invocation's
already complete Closure batch, the same SDK session, and the exact monotonic
`<call-id>-heartbeat-<ordinal>` identifier with `heartbeat:true`. A heartbeat
does not execute a tool, deliver a reply, emit text/usage, or consume/admit a
model response. Genuine child assistant/stream frames, task/subagent status,
foreign/private tools, forged correlation and replay remain refusals. Native
cancellation is rechecked after the awaited host reply and before MCP output.

Nonempty `content_block_start.text` is emitted and retained exactly once.
Terminal text must match the exact last observed response (or the proven whole
capped continuation); the pinned SDK's known delta-only projection may be
replaced by that response's observed initial text plus deltas. An unrelated
terminal is refused with its usage retained. The native carrier preserves all
observed prefixes and never repairs malformed JSON. The pinned CLI's outgoing
continuation history can omit initial block text or replace a lone surrogate;
those capped responses now cause `claude-cli-continuation-history-unqualified`
and owned-query interruption, retaining observed text/usage and unknown remainder.
A successor HTTP request may already have started internally. Uncapped initial
text remains supported; no vendor history is guessed or patched.

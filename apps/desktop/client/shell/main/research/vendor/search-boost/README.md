# Vendored: search-boost (engine pools + fusion)

Upstream: https://github.com/Mr-remon219/search-boost
Version: **0.2.4 (stable)** — commit `a218d8a5002944f9fc73c24a330f2cb144573740`
License: MIT (see `upstream/LICENSE`, Copyright (c) 2026 Mr-remon219)

## Layout

- `upstream/` — **byte-identical** originals of the vendored import closure
  (verified by sha256 at vendor time; re-verify on re-vendor). Reference +
  provenance only — nothing in `main/` imports these files directly.
- Adapted TypeScript lives in `main/research/searchBoost*.ts`. Every adapted
  module carries a per-export provenance note naming its upstream file.

## Copied files (unchanged)

| File | Role |
|---|---|
| `upstream/fusion.js` | versioned evidence fusion + query preprocessing + TTL cache |
| `upstream/results.js` | shared result primitives (URL identity, dedup, diversity selection) |
| `upstream/scoring.js` | correlation-aware positive-evidence scoring (consensus-v2.1) |
| `upstream/routing.js` | engine pools, ranking presets, weight tables |
| `upstream/engines.js` | free + keyed provider layer (bing/ddg/yahoo/exa-free/tavily/brave/exa/anysearch) |
| `upstream/exa-free.js` | keyless Exa hosted-MCP client (initialize → initialized → tools/call) |
| `upstream/engine-endpoints.mjs` | API base URLs + search-path append + base normalization |
| `upstream/fetch.js` | fetch_page orchestration: focus/cache/window, direct-first + reader backup, terminal-error taxonomy (fetch child, added 2026-10-19) |
| `upstream/page-preprocess.js` | conservative page cleanup (code isolation, chrome strip, link/img/table/list/code transforms, HTML/Markdown formats, plain fallback) |
| `upstream/text.js` | CJK-aware countWords (fetch child) |
| `upstream/pdf.js` | byte/body DETECTION helpers only (looksLikePdf/binary checks) — its pdfjs parser is NOT adopted |
| `upstream/x/x-pipeline.js` | X normalization, verified filters and result merge |
| `upstream/x/community.js` | Web/X source aggregation |
| `upstream/x/xfallback.js` | Indexed candidates, oEmbed and guest GraphQL request/parse logic |
| `upstream/x/xsearch.js` | Hosted X prompts and Responses decoding |
| `upstream/x/xauth.js` | Reference for JWT expiry and refresh protocol; original home/config integration is never executed |

Not copied: the runtime orchestration (`lib/runtime.mjs`), other community/beta providers, executable CLI/agent
runtime integrations (parallel reference templates are documented below), `lib/keys.mjs` / `lib/ssrf.js` / `lib/ipv4-fetch.js` (the
upstream host boundary — replaced wholesale by the Closure boundary below).

## Adaptation ledger (adapted modules vs upstream)

Closure adaptation = upstream algorithms + protocols, Closure-owned host
boundary. The boundary is NOT a patch of these files — it is a fresh seam:

1. **Transport** (`searchBoostTransport.ts`): upstream `ipv4Fetch` +
   `readLimited(8MB)` + `AbortSignal.timeout` are replaced by
   `netFetch`/`netGuard` (research partition session, per-hop
   `assertPublicHttpUrl` guard, manual redirects) with a **2 MiB** body cap
   (stricter than upstream 8 MB), a 15 s per-HTTP deadline covering headers
   **and** body (upstream timers cover the request only), per-run bounds
   (physical concurrency 3, ≤24 HTTP calls counting handshakes/redirect hops,
   30 s fusion group deadline / 45 s when legacy preferred engines join), and
   cross-origin redirect rejection for credential-bearing requests. Upstream
   has no such budget/concurrency layer.
2. **Config/credentials** (`searchConfig.ts` + contracts): upstream
   `readKeys()` reads `~/.search-boost-keys.json` / env vars — replaced by the
   Closure `search-config.yaml` sidecar (safeStorage-encrypted). Keys are
   never read from home/env, never enter cache keys or logs. API engines
   (tavily/brave/exa/anysearch-keyed) run only when explicitly enabled in
   `enabledApiEngines` **and** keyed — storing a key alone never fans out to
   paid providers (upstream `enabledKeyed` semantics, applied by default).
3. **Engines** (`searchBoostEngines.ts`): upstream provider protocols (URL
   shapes, params, response envelopes, error rules — incl. Anysearch
   "never read HTTP error bodies"); parsers keep Closure's fixture-proven DOM
   parsers for bing/ddg (upstream regex parses are not evidenced better), add
   upstream's `u=a1…` base64 bing-redirect unwrap and `news_dt` published
   extraction, and port yahoo's regex parse verbatim (no Closure precedent).
4. **Fusion** (`searchBoostFusion.ts`): faithful port of
   preprocessQuery (site:/-site:/OR/quoted-phrase preservation), consensus
   scoring, normalized-URL dedup identity (separate from the display/citation
   URL), merge/rank/selectDiverse, fusedSearch orchestration with an injected
   `runOne` (no engine imports — registry supplied by the runner).
5. **Compat engines** (baidu / searxng(-local) / bocha): Closure-specific
   engines upstream does not have; they join the same registry and scoring.
   Bocha carries the SAME explicit paid opt-in gate as the upstream keyed
   APIs (key + enabledApiEngines, or a deliberate explicit engineOrder) and
   never joins the automatic/free pool on a stored key alone (root
   acceptance); baidu/searxng are keyless free-pool members.
   Weight-table extension: `baidu`, `searxng`, `searxng-local`, `bocha` get a
   **neutral 1.0** prior in every ranking preset (no calibrated prior exists;
   the tables' derivation needs upstream's native priors). Families:
   `bocha → bing` (Bing-compatible envelope, correlated results),
   `searxng-local → searxng` (same software, correlated aggregation),
   `baidu → baidu` (independent index). X/Twitter identity handling in
   `results.js` (x:post:* keys) is ported for forward compatibility with the
   X child task; this pools task emits web results only.
6. **Exa-free MCP client**: 3-request handshake ported; clientInfo identifies
   as `closure-research` (honest client identity, not upstream's
   `search-boost-mcp`).

## Fetch-child adaptation ledger (2026-10-19)

Adapted modules: `research/searchBoostPagePreprocess.ts` (port of
page-preprocess.js + pdf.js/fetch.js detection helpers + Closure's MoeSkin
pre-unpack moved from onlineMaterial.ts) and `research/searchBoostPageService.ts`
(orchestration port of fetch.js). Patches over the byte-identical originals:

- **text/markdown stays RAW** (returned verbatim like the previous web_fetch and promised by the tool description); the markdown-format cleanup runs only for READER-won bodies (format declared by the reader).
- **Format/code/MIME**: upstream treats every origin body as HTML — Closure
  keeps its text/markdown/json/xml raw dispatch and its PDF/image routes
  (upstream pdf.js text extraction NOT adopted; PDF still routes to
  parse_document). Language-hint patch: `<pre><code class="language-x">`
  fences keep the hint (upstream emits bare fences). Emphasis patch:
  `<strong>/<em>/<b>/<i>` keep `**`/`*` Markdown marks (upstream strips them
  like any tag). MoeSkin template pre-unpack runs before HTML cleanup
  (Closure-specific research-network boundary).
- **Cache/privacy** (root integration repair): upstream URL-only Map →
  Closure cache keys are `page:v2:<reader-policy>:<session/proxy context
  token>:<URL>` where the token = sha256 of the ACTUAL session-object
  identity (opaque in-process WeakMap label) AND the ACTUAL resolveProxy
  route for that URL (proxy/PAC changes AND a different Session instance
  miss; only the hash enters keys/logs; token unavailable = UNKNOWN = fail
  closed, no cache). Cache HITS re-run the guard and the cookie checks at
  BOTH the request URL and the record's locally validated final URL. Stores
  exclude: cookies at either URL; session-bound response headers (set-cookie
  / no-store / private / Vary outside the safe allowlist — `Accept-Encoding`
  only; `*` and every other field refuse); private/allowlisted-local hosts;
  credential-suspect query URLs. Reader responses are inspected with the
  SAME privacy rules (their own set-cookie/cache-control/Vary) and cached
  only under the `jina` scope. Aggregate FIFO/byte budget/alias accounting
  as before.
- **Transport** (2026-10-19 root integration repair): page GETs delegate to
  the pools child's bounded transport (searchBoostHttp) — ONE deadline
  covering headers AND the eager bounded body read, explicit stream release,
  finalUrl = last locally guarded hop, per-hop public guard. TLS/certificate/
  policy failures (cause-chain classification) are TERMINAL: no retry, no
  relay, certificate policy never weakened. The compatibility retry covers
  ONLY known transient connection failures (ECONNRESET/EPIPE/EAI_AGAIN/
  socket-hang-up class); UNKNOWN network failures fail closed (no retry, no
  relay). A 40 s whole-call watchdog backs the per-request deadlines.
- **Root supplement (2026-10-20) — refusal terminality + strict redirects**:
  SSRF guard refusals stay TERMINAL through the ACTUAL cause chain (netFetch
  wraps a guard SsrfBlockedError as reason='network' with `cause`; the
  service detects the instance in the chain → terminal 'blocked', one
  physical call, no reader). TLS classification strips URL text from error
  chains before marker matching (a host named `ssl.example.com` no longer
  turns an ECONNRESET terminal) and `ERR_CONNECTION_CLOSED` moved to the
  transient class. netFetch gained an opt-in `strictRedirect` option used by
  the page transport: opaque/status-0 answers to the manual redirect request
  are REFUSED before any automatic follow (unvalidated hop chains never run
  under page reads; legacy callers keep the follow fallback); a post-guard
  abort check stops a late guard (DNS) resolution from beginning another
  fetch. A guarded-redirect chain's every hop URL is exposed to the privacy
  gates (cookies at ANY hop make the body session-bound).
- **Jina reader eligibility**: private/loopback hosts (localhost, .local/.internal/.lan, RFC1918/loopback/link-local literals, fc00::/7) and allowlisted local endpoints (searxng/docParser origins) are NEVER forwarded to the reader even though the ORIGIN guard exempts them; plus http(s) only, no userinfo, no query params, no target cookies, origin not 401/403.
- **Reader anonymity** (root integration repair): reader requests forward
  `credentials:'omit'` through netFetch to the ACTUAL session.fetch
  (research-session cookies never ride the relay); no origin Cookie/
  Authorization/configured API key is ever sent to the relay. Reader-declared
  URLs are policy-checked against the PUBLIC guard with an EMPTY allowlist
  (never gaining configured-endpoint trust) and never replace the locally
  validated finalUrl or create cache aliases.
- **Jina reader**: default-off user setting (`jinaFallbackEnabled`,
  aggregate-save boolean, absent=false); eligibility is conservative —
  http(s) only, no userinfo, no query params, no cookies for the target,
  origin not 401/403. No credentials are ever forwarded; the reader receives
  only the target URL. `requestedUrl` / locally validated `finalUrl` /
  `readerEndpoint` / `readerReportedSourceUrl` stay separate; a
  reader-declared URL may become a link base only after passing the same
  public-URL policy and NEVER replaces finalUrl or creates cache aliases
  (upstream's alias-from-declaration bug not ported).

## Re-vendoring

Sync = re-copy the closure from the pinned tree (byte-identical), diff against
`upstream/`, update this ledger + the adapted modules, re-run the fusion
invariant tests. Upstream commit stays pinned per file in this README.

## X-child adaptation ledger (2026-10-20)

All five `upstream/x/*` files above are immutable byte-identical reference
originals verified by SHA-256 against stable 0.2.4 / commit
`a218d8a5002944f9fc73c24a330f2cb144573740`. The existing MIT attribution
applies; no new component was added. No original JS file is imported by
production; the host adaptation summary follows below.

- `searchBoostXPipeline.ts` ports x-pipeline/results normalization, query
  operators and merge/filter/limit. Closure patches require platform-backed
  author metadata; indexed URL handles and generated JSON cannot prove
  authorship. Modern cited/platform Snowflakes provide dates; other dates
  and metrics require platform evidence. `to_date` is UTC-exclusive. Display
  URLs remain separate from identity. Final 10/candidates 30/handle lists 20.
- `searchBoostXCommunity.ts` ports community aggregation, retaining provider
  ranks/provenance. Combined rows use the selected ranking priors and sort
  together; user-mode profile candidates also reach mixed output.
- `searchBoostXFallback.ts` ports guest activation, GraphQL/profile/timeline,
  rotating-query discovery (at most six public JS bundles), oEmbed and indexed
  fallback. Guest tokens are memory-only, scoped to the run HTTP function.
  At most two keyword/semantic candidates are upgraded via oEmbed. Timeline
  failure stays optional/unknown; anonymous thread is one post. Incorrect
  upstream `following = followers` is repaired. Home/disk caches, Undici and
  curl are not ported.
- `searchBoostXSearch.ts` ports prompt/JSON-salvage decoding over fixed
  api.x.ai or cli-chat-proxy.grok.com, with injected model/version/credentials.
  Requests explicitly set `store:false`, `max_turns:2`, and structured
  provider citations are read from Responses `citations` or `url_citation`
  annotations. Model-only URLs/metadata cannot become verified evidence.
  Generated text is labelled a summary. Unknown generation state stays unknown;
  any non-completed or unconfirmed state prevents cache success. Numeric usage
  remains provider-reported, never a cost estimate, even when decoding fails.
- `searchBoostXAuth.ts` adapts only expiry/refresh concepts from xauth; all
  credentials are explicitly imported, validated and safeStorage-encrypted.
  Encryption failure refuses persistence. Only reviewed auth.x.ai may receive
  refresh tokens; foreign issuers/endpoints are refused. Single-flight refresh
  isolates waiter cancellation, performs one rotation and compares the full
  stored generation before synchronous write-back. Concurrent clear/replace
  wins. There is no Grok-home/env/cookie scan or write-back.
- `searchBoostXRunner.ts` narrowly ports runtime.mjs's official ∥ anonymous
  orchestration/cache/flight behavior. Whole operation 45s, physical calls 24,
  concurrent HTTP 3, eager 2MiB bodies; hosted request once plus one auth retry.
  All nested discovery, probes, redirects and refreshes share counters and
  deadlines. Shared mixed runs bypass independent cache/flight coalescing.
  Caller cancellation precedes cache access; cached outcomes are cloned and
  incomplete/late aborted work is never cached. Fingerprints use full SHA256
  of the effective credentials and routing/model/filter identity.

Product consumers are the existing web_search, web_fetch and material import;
no tool ID, native authority, bridge execution or model gateway is added.
Anonymous evidence is marked as partial coverage; provider/account/live/App
acceptance is a separate pending gate. Reference-only upstream xfallback.js
retains its unused `guestCacheWritePath` warning so its bytes stay immutable.

## Reddit-child source and adaptation ledger (2026-10-20)

The stable core and X/page originals above remain pinned to 0.2.4. One additional
reference original is `upstream/reddit.mjs`, from npm `search-boost@0.3.0-beta2`,
`package/lib/community/providers/reddit.mjs`, repository commit
`db746603ce7064866fcca0077d03affe6d68cfda`. This single file is byte-identical:
SHA256 `b2c131f22e479fd0adf6f32eb138a47ac364351e974f9a0d841937b5de1b6571`.
The MIT license/copyright (2026 Mr-remon219) is retained in `upstream/LICENSE`;
existing SearchBoost NOTICE/credits attribution covers this same project.
Root owns the additional NOTICE/source-catalog pin note separately. Generated
runtime credits and shared build outputs were not regenerated in this child.
This is an additional collector source pin, not a whole-core beta upgrade.
The raw module is reference only, never imported or executed by production.
Its unavailable home/FS/config import closure is deliberately not copied.

Adapted production code:

- `searchBoostRedditModel.ts` adapts beta2 `validSubreddit` and post projection.
  Closure validates exact permalink hosts/ports/userinfo/path and typed IDs,
  keeps full bounded bodies rather than the upstream 8000-character excerpt,
  preserves unknown counters/timestamps, normalizes t1/more nodes, rejects
  cross-thread/invalid parents and cycles, and computes reply depth/missing parents.
  Publication, initial retrieval, `_meta.retrieved_2nd_on` (or known updated_on)
  and local fetchedAt remain separate. Deleted author and deleted body are distinct;
  later-deleted/removed text and identity are never restored from another cache.
- `searchBoostRedditArchive.ts` replaces communityJson/pause with the existing
  research Session/netFetch/bounded transport, credentials omit, fixed canonical
  HTTPS endpoints, public DNS guard, strict/refused redirects, eager 2MiB cap,
  and one process-global 1-request/second queue. Queue ownership covers the
  bounded response, followed by one second before the next admission; slow DNS
  guards therefore cannot bunch physical Session requests after admission.
  Reset remaining seconds and epoch
  seconds/milliseconds extend that same queue. 403/429 stop; arbitrary 422/5xx
  do not retry or switch proxy. Only an explicit unsupported-keyword 422 permits
  one bounded listing fallback.
- `searchBoostRedditRunner.ts` adapts bounded scope discovery (up to5), 30-day
  window, round-robin pagination (2 default/6 maximum total pages,100 rows/page),
  dedup and local title/body-token ranking. A full-page boundary is explicitly
  incomplete because the API has no stable secondary cursor. FS checkpoints,
  home locks and cross-caller flights are removed. Search/read caches are anonymous,
  16 entries each,10-minute TTL, at most524288 serialized UTF-16 code units per entry, deep-cloned,
  keyed by scope order/query/window/mode/bounds and actual Session/proxy identity.
  Private/Set-Cookie/Vary or unknown-context responses do not cache. A bounded
  deletion ledger invalidates caches and masks late/older observations.
  The default-off setting is re-read before cached evidence, queued dispatch,
  guard completion and output. Mixed output rechecks consent and deletion after
  its Web branch finishes; ordinary page/tool/material reads recheck deletion
  after awaiting the page service, so in-flight older bodies cannot reappear.
  Each operation has one real30s watchdog and
 10 physical-call envelope, including shared-bounds discovery. Tree/ID expansion
  is at most4 requests and50 default/200 maximum comments. Every result says
  partial/archive/unknown coverage; empty evidence never proves no discussion.

`reddit-research` a5ea3c04d489d56976df83e30bb6370b4ad3b48a and `arctic_shift`
1565f3456488a99c212166e5779dc0b87f622ad3 have no confirmed redistribution license
in the inspected trees. None of their code, prompts or assets is copied into
product source. Only independently implemented published API protocol and research
methodology are used. MIT code permission, hosted-service permission and data rights
are separate; this fixture-tested default-off capability does not establish service
or data permission for production distribution. App/live/service acceptance remains
pending. Tests never contact a real service/account or read private credentials.

### Independent-review repairs (2026-10-20)

The host adaptations additionally preserve cited exact-profile identity separately
from platform-only post authors; platform biography text (including empty) replaces
generated biography summaries. Verified constraints run before retaining at most
30 candidates. oEmbed reads only the blockquote's post paragraph, never attribution.
Known numeric-string platform view counts remain usable without invented zeroes.

Imported unique issuer::clientId maps supply the client ID and reject conflicts.
Complete rotated sessions round-trip through the import validator before storage.
The strict codec rejects Linux basic_text without altering the selected backend;
safeStorage access stays lazy. Authenticated calls opt into transport error-body
discard so a known401 can refresh without reading a private stalled/oversized body;
ordinary transport defaults and successful-body caps remain unchanged.

Nested discovery retains actual provider ranks, source provenance and successful,
partial, failed, budget-limited or canceled state. Malformed guest profiles permit
honest indexed fallback. Mixed fusion preserves publication dates/freshness and
reports weights only for retained contributors after the final filter/limit. Safe
hosted usage and generation state attach to actual attempts across output failure,
anonymous fallback and a later run timeout; incomplete/failed runs are not cached.
The per-finding fixes and regression assertions are covered by the corresponding
unit tests under `apps/desktop/client/shell/test/`.

## Reddit independent-review repairs (2026-10-20)

The Reddit host adaptation additionally applies the canonical CR5–18 repairs:

- Each Listing/array child is visited once. Traversal is limited to5000 visits
  and64 reply levels and carries explicit depth/visit cutoff reasons. Assembly
  is a memoized linear graph pass over at most6000 normalized comment rows before
  the final200 limit. Malformed, duplicate, cycle, missing-parent, discarded and
  unresolved collapsed evidence remain distinguishable. Exactly meeting the
  requested sample size alone is not truncation; archive completeness stays
  unknown. Expansion capacity and visited IDs use accepted comments; a rejected
  cyclic row can be corrected by one bounded exact-ID lookup.
- Every cached/normal/partial/error/deadline read exit rechecks current consent
  and deletion knowledge, as do the fetch/material publication boundaries.
  Terminal stopReason/timedOut/partial information survives these checks.
  The2048-entry deletion ledger and bounded affected-thread set never evict
  safety knowledge: saturation makes Reddit evidence unavailable for the rest
  of the process, including old index/page caches and in-flight responses.
  This is unknown availability, not an assertion that untracked content was
  deleted. Whole ordinary thread pages consult both post/comment relationships;
  valid independently retrieved archive comments retain their own body state.
- Mixed Web/Reddit results reuse the existing consensus scorer and final diverse
  selector before truncation. Archive weight1.0 is a neutral prior, not a source
  share/quota. Real provider ranks/provenance are retained; displayed archive
  details and contribution weights refer only to retained rows. Reddit-only
  samples use the existing single-site exemption. Old deleted index text is
  masked in provenance as well as displayed snippets.
- Provider comment permalinks must match subreddit plus post/comment IDs, or use
  the validated canonical fallback. Foreign t3 parents on collapsed nodes are
  rejected before expansion. Archive-off explicit Reddit Web fallback validates
  requested scopes and uses only known index dates inside the UTC window;
  unknown/conflicting/outside dates and scopes are omitted with honest reasons.
  General Web branches and existing X contracts remain unchanged.
- Reset headers are checked for finite representable Date values before global
  queue mutation or formatting. Invalid extremes cannot poison future callers;
  valid reset constraints and the fresh check's response-plus1s queue lifetime
  remain intact. No403/429 workaround or additional network stack is introduced.

The raw beta2 collector/core/license pins, default-off setting and source/service/
data permission boundaries above are unchanged. Exact repair assertions live in
the shell research unit tests under `apps/desktop/client/shell/test/`; real App,
live external-service and data-rights acceptance remain separate from fixture
verification.

## Fast/Complex native research adaptation (2026-10-20)

`upstream/parallel/` preserves eight byte-identical reference assets from stable
0.2.4/a218d8a: shared workflow, Searcher, Summarizer, parallel skill template,
skills README, Pi Fast/Complex templates and `lib/search/parallel-contract.mjs`.
`parallel-provenance.json` records each original path/hash and the host bindings.
The same MIT notice/license applies. Raw files are never imported by production;
their filesystem helpers, Pi/DSH process launchers, installers and retries are
not installed. The two actual product skills (`apps/desktop/client/shell/resources/skills/search-boost-fast/`
and `search-boost-complex/`) and bundled YAML role prompts are rendered from this fixed source.

- Product catalog names are `search-boost-fast` and `search-boost-complex` under
  shell `resources/skills`. Existing dev wiring and both builder resource lists
  already ship that directory and agent prompts. Research is not misclassified
  as a creative methodology; project/external overrides and package disable
  remain catalog policy. The existing `@skill`/`dispatch_researcher` route is used.
- `searchBoostParallel.ts` adapts the shared finite role/task/status/evidence
  contract. Fast has one wave (default2 Searchers), no independent Summarizer;
  Complex defaults3, at most3 waves, a tool-less assessment per useful wave and
  only concrete non-repeated gap proposals (initial2–4 tasks, followups1–4).
  Two Searchers execute concurrently.
  Whole deadlines180s/600s are not reset by queued leaves or new waves; each
  Searcher has120s/6 committed rounds, each assessment45s/1 round. Parent final
  synthesis is outside the tool's completed deadline.
- Actual `web_search`/`web_fetch` limits4/8 or12/24 are shared across siblings
  and waves; search and fetch caps are independent. Spending one class does
  not discard queued work using the other. Only invocation-local executable
  definitions are wrapped, after
  the normal policy/occurrence gateway and immediately before the existing
  remote proxy. Global registry and host admission/usage/held/unknown facts are
  unchanged. These are tool counts, not physical engine HTTP, token or cash caps.
- The explicit-system child uses existing genuine `allowedTools: []` for the
  Summarizer and only the two web tools for Searchers. The old researcher keeps
  its broader read-only tool list and default30 rounds. Optional finite rounds
  and once-only terminal observations preserve stopped/aborted/error, provider
  stopReason, committed round count and exact final host content (including
  silent replay). Old abort/error propagation remains. No private reasoning is
  joined into reports, no new runtime/authority/DB or financial family is made.
- At most16k characters per Searcher/96k total and12k per assessment are retained.
  Actual completed tool returns carry source/call/session locators; metadata
  distinguishes search snippets from fetched passages. Model-only URLs are
  removed from supplied reports/assessments. Failed/partial/empty reports remain
  inspectable but cannot contribute successful citation evidence. URL membership
  is provenance, not independent factual corroboration or durable acceptance.

### Parallel independent-review repairs (2026-10-20)

- Assessments are bounded JSON parsed before per-field URL filtering. Explicit
  `evidence_sufficient` is independent of `need_another_round`; blocked/no-more-work
  is not sufficient evidence. Invalid/failed assessments keep their actual stop
  cause even at a spent shared budget. Native-completed evidence-free/BLOCKED
  siblings remain unverified, and executor rejection overrides apparent success
  while preserving the native terminal observation. Search discovery links and
  empty selected/focus-miss page/X/Reddit windows cannot certify evidence.
- Original approved scope IDs and actual Searcher-reported gap IDs authorize
  only finite primary-source/counterevidence/decisive-passage refinements. The
  controller constructs each executable goal from the original approved task
  plus a fixed criterion; no Summarizer free-text replacement task/reason/goal
  is executed. Unbound proposals stop partial. Task identity consistently trims,
  collapses whitespace and folds case. No semantic-classifier/model call is added.
- Actual awaits race cancellation/deadlines, including noncooperative executors.
  The existing exact-child `cancelNativeRun` mapping is requested and business
  child cleanup can finish without waiting for remote settlement. Late callbacks,
  tool results and new physical tool admissions are ignored/refused; the first
  parent cancellation/whole deadline remains the cause. Unobserved settlement
  remains explicitly unknown, preserving native held/usage authority.
- Source citation URLs retain actual fragments separately from normalized
  grouping identity; only actual URL membership is allowed, with no base/fragment
  alias invented. JSON quote/newline escaping, Chinese punctuation/prose and
  balanced/encoded URL paths survive filtering. Branch and assessment output
  include bounded actual native/provider/error/deadline/truncation diagnostics.
- Both shipped skills stop when dependencies/tools are unavailable, denied or
  failed. There is no serial-parent fallback, hidden browsing or alternate runtime.
  The renderer reads only these eight immutable vendored originals, verifies
  independent approved pins and never rewrites them; asset tests enforce the
  complete commit/hash/MIT set without another task's research tree.

NOTICE/license inputs are root-owned; generated credits and shared build/dist
remain untouched. Offline native host/gateway, catalog, source-pin, type/lint
checks are engineering evidence. Full App/model/CLI waves, service/account
coverage and existing durable research-card author acceptance remain separately
pending; the ordinary research tool result does not impersonate a card receipt.

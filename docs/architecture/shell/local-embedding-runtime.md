# Local embedding runtime: accepted backend contracts (updated for Closure 0.5.0+)

> **Closure 0.5.0 架构更新提示**：全仓向量存储与相似度检索已彻底淘汰 `@lancedb` / `apache-arrow`，统一收敛至 **`sqlite-vec@2.1.1`**（见 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md) §3）；运行时打包升级为 **Plan A1 双引擎便携打包**（`llama-server b12676` + `onnxruntime-node@1.31.1` / `@huggingface/transformers@4.3.2`，清册外置至 `runtimeCatalog.json` + `runtimeCatalogCopyPlugin`，见 [bundled-resources.md](bundled-resources.md)）。下文前段保留早期 Task9 / S4 / Image / Global-Budget 既验边界作为历史与不变量基准（其中提及 Lance / Arrow / 旧版本数字的段落仅作历史记录，**严禁在 0.5.0+ 中回流 `@lancedb` / `apache-arrow`**），0.5.0 新增运行时内存治理、H2O 生命周期与 SDK-NWM 契约见文末 **Closure 0.5.0 章节**。

This specification records the bounded Task9 backend source accepted by Root. It does not declare packaged App, PDF parsing, other platforms, shipping or full Task9 acceptance. The separate Root Windows/Electron CPU minimum control below qualifies only its exact private runtime/model and functional scope. The original final01 fifteen leaves and runtime-owner02 twenty app/test leaves have separate immutable source gates. Two owner check configurations are private verification evidence rather than product source.

## Trusted owner boundary

Shell bootstrap supplies the actual App-ready `utilityProcess`, existing shared `LocalResources`, fixed worker/runtime/model paths, dimension and selection revision. Paths must be absolute and captured by the trusted shell; renderer input, bundle-relative guesses and caller-supplied hashes/importers cannot choose the release. Preserve the existing provider/query-session interface, twelve-file model verifier and logical resource scheduler. IPC carries bounded physical operation/session/epoch correlation; it creates no replacement logical request ledger, scheduler, permission or readiness store.

## Admission before import

Main and worker independently admit a closed target-specific inventory of ordinary files with exact membership, size, type/link checks, hashes and identity bookends. Module-private capability recognition binds the admitted bytes; version observations after import do not admit them. Derive native aggregate identity from verified bytes. Shipping directories remaining immutable during admission and use is an external requirement; bookends do not exclude malicious same-user replacement. A catalog marked unavailable must refuse before model import/construction and expose `observedRuntime:null`; the original unavailable catalog stays frozen, while the separately accepted Windows catalog binds the assembled42-package/3133-file private runtime.

## Physical ownership and cancellation

Initialization, imports, loading, disposal and shutdown use the existing load lane; inference uses execute. Logical cancellation can complete before physical work. Pending entries, bytes, capacity and drain remain held through actual settlement. Failed initialization closes admission. Failed disposal, malformed acknowledgement, IPC failure, crash or uncertain native construction requires retirement of the exact retained handle; clearing a map or returning from kill/send does not prove completion.

Retain monotonic residency epochs and bounded private message identifiers. Reject wrong, old or duplicate correlation. A frozen inspection facade reflects the current carrier; after exit, failure or stopped admission, prior ready observations are not current. Replacement constructs new runtime/backend/provider references and never resets the old runtime's process latch.

## Shutdown and replacement

Normal shutdown stops logical admission, settles owned work and disposes, receives the matching worker shutdown acknowledgement, sends the matching parent commit-exit and observes the actual clean exit of that exact created process. Only then may the shared owner seal/drain resources or publish a replacement residency. Retirement racing shutdown joins the captured generation and unload operation; both generation settlement and terminal carrier evidence must be retained.

For a process that started, only its actual positive exit is terminal evidence. A recognized OS creation error for the exact executable followed by that same never-spawned handle's close has separate `neverStarted` evidence and `exit:null`. Generic error/close or a missing PID does not establish unsuccessful creation. Do not retry entered uncertain native disposal; a component disposal may retry only after proven pre-dispatch resource contention while logical admission remains stopped.

Component tensor cleanup attempts every distinct owned tensor without double-disposing aliases and retains uncertainty if any cleanup fails. Reject float32 overflow before inference and nonfinite/wrong-shape output before publication. The Identity fixture is an exact admitted135-byte ordinary file; bounded reads and identity/size bookends precede native session allocation.

## Build and ordinary resources

Root integration must declare `embeddingUtilityEntry` as a real build entry and retain every emitted worker chunk with its entry. Inject actual paths from bootstrap. Assemble the full target-specific JS/native/model/tokenizer/config/Sharp/libvips sibling closure as ordinary resources outside asar, with genuine vendor LICENSE/NOTICE payloads. The private S4 composition implements this source/resource layout; actual current-source build, package and App receipts remain separate gates. A component-only ORT payload is not a shipping embedding closure.

For the current Windows x64 Lance integration, preserve the SDK's native CommonJS export shape. Externalize its native package and emit the admitted addon as `dist/main/lancedb.win32-x64-msvc.node`, where the SDK's existing first probe loads it directly. The bundler's default-only ESM asset namespace is not the native binding and cannot supply `Connection`. Qualify the actual unpacked ASAR sibling, ordinary worker copy and rebuilt App's Arrow/Lance write/read path. A foreign-platform optional probe is not evidence that the Windows package needs that platform's payload; classify its real guarded branch without discarding the original graph failure.

Arrow's `import` and `require` exports can contain distinct constructors at the same package version. At the Lance SDK schema boundary, use the official semantic `DataType.isFixedSizeList` predicate and preserve the exact vector dimension, nine-field names/order/type strings/count, binding digest, field/item nullability and physical row fence. The regression must exercise genuine Arrow CJS IPC decoding and the ESM type entry through the actual store schema guard; rebuilt App native write/read/dense acceptance remains a separate requirement.

## Verification and evidence limits

Capture emitted bundle hashes inside the successful admitted build and bind the captured manifest/log and exact bytes before checks. Combined reports require unique complete build/type/lint/test receipts plus evidence controls. Preserve failures and full raw EOF/owned-Job results. Historical equality extends only to fields actually captured at the time; future metadata baselines do not invent older byte pins.

Use explicit strict/noEmit/noEmitOnError/skipLibCheck false/listFiles, fallback0/unbound0, no global Node search, cache disabled, one concurrent fork and the original180s Job/10s test and hook limits. Implementation/check and independent Closure three-layer review/D4 remain required for new production deltas. Do not rerun unchanged accepted suites without a concrete integration concern.

Current owner02 evidence is82 focused cases in9 files,5 evidence controls,455 compiler endpoints,20 linted leaves and two real Node24.22.1/ORT1.30.0 Identity disposal/ack/commit/actual-exit/reopen cycles. Those owner02 results remain `embedding:false`. Separate Root-accepted Electron44.9 Windows x64 CPU q8 execution used the admitted full catalog and twelve real model artifacts: two distinct utility sessions/epochs each produced query, document, RGB-image and raster-page vectors (768 finite/nonzero normalized dimensions), followed by acknowledged disposal, actual clean exit and resource drain. This qualifies that minimum functional control only; it does not qualify PDF parsing/OCR, model quality/performance, full App wiring/package, other targets or shipping. Quality/performance comparisons and experiment campaigns are deferred by the human evaluation policy; they are not prerequisites for the current functional gate and must not be started automatically. Source gates confer no UI, global-library, native source or permission authority.

References: Task9 `research/parallel-session-20261028/runtime-owner02/{DELIVERY,D4-CHECK,OWNER-HANDOFF}.json`, `research/runtime-catalog-integration-20261030/DELIVERY.json` and `research/runtime-model-cpu-preparation-20261030/ROOT-WINDOWS-CPU-MINIMUM-ACCEPTANCE.root.json`; Root `10-17-dependency-vector-modernization/research/ROOT-TASK9-RUNTIME-OWNER02-SOURCE-ACCEPTANCE-20261029.json`. Preserve the failed program03 entry receipt; use only the accepted program04 explicit bootstrap, without replaying either run.

## S4 settings and vector integration

### Scope and trigger

These contracts apply when restoring the saved embedding selection, changing its backend, downloading or loading local artifacts, writing source projections, publishing a target generation, rebuilding an index, and quitting the App. They describe the private S4 implementation; source checks do not establish packaged App acceptance. The approved settings design remains UI4 v1A. Global-library embedding, PDF parsing/OCR, other platforms, quality/performance campaigns and shipping remain outside this functional scope.

### Signatures and transport

`EmbeddingSettingsDesktopApi` exposes `read()`, `command(input)` and `onChanged(listener)`. The strict command object contains `action: 'inspect' | 'download' | 'cancel-download' | 'load' | 'unload'`, `catalogId`, `selectionRevision`, and optional `operationId`. It accepts no path, URL, model file or renderer-selected importer. `EmbeddingSettingsResult` always carries the current status, with either `ok:true` or `ok:false` plus an error.

`registerEmbeddingSettingsIpc(service, getMainWindow, rendererDocumentUrl)` admits only the current Main window's main frame and exact trusted renderer document. `createProductionEmbeddingSettings()` derives dependencies and fixed paths in Main. Bootstrap registers the service once, restores it before the first indexing producer, then runs the existing non-forced reconciliation and material backfill.

`StoryRebuildResult` includes `verification-pending` when execution finishes without a whole-source publication witness. It must not be promoted to success from row counts or absence of gaps. `REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS` is the shared 30000ms remote-request deadline.

### Contracts

- An absent optional backend setting preserves the existing remote default. A backend choice changes only its intended setting; text, rerank and other capability references remain intact. The UI marks explicit backend intent at the selector, serializes persistence, confirms successful saves, and rolls back failure. Unrelated full-config saves preserve the last successful backend and do not retry a failed pending choice.
- A backend confirmation is nested inside Model Settings. Closing it must preserve the parent settings and explicit load control. Retain the actual invoking input, mark both radio inputs as official Fluent restore targets, and restore focus only after the child Surface has actually detached and the invoking input is enabled after save/status readback. A single frame spent focusing a disabled input does not establish restoration. Use those actual state transitions rather than a timer or retry loop. Cancel a pending local animation-frame restoration on reopen or unmount. Setting the child `open` state to false is not evidence that its exiting Surface has detached; immediately focusing a fixed Cloud input violates that lifetime boundary. Confirm, Cancel and Escape must preserve the invoking control across full and reduced motion, including delayed readback in the reverse switch; a subsequent Escape may still close the parent normally. The complete packaged parent-window behavior requires real App verification in addition to this focused contract.
- Desired selection, active provider, verified artifact possession, runtime residency, vector admission and per-scope index readiness are independent observations. Inspect/download/load do not select a backend. A desired remote selection does not hide unload for an active old local instance or current local target. No automatic download, fallback selection or cloud inference is implied.
- Capture startup epoch and selection revision before the first await. Stop, a newer selection, or an ABA change invalidates that startup attempt. A qualified saved provider may be installed without a previous resident even when persisted vector inventory is nonempty. Healthy reuse follows each stored binding, space, dimension and current source; a new residency label does not invalidate an older stored data generation.
- A resident-provider switch uses the actual target staging, CAS, readback, commit and old-owner retirement path. Admission or `provider-active` alone proves neither a generation publication receipt nor an index's readiness. A target may publish deletions only for its captured original-writer scope. Publish its `setting_link` relations and basis in the same verified transaction, preserving Mention and other producers. Recheck every surviving original source after the final await and before publishing its basis.
- Global material lexical publication carries qualified source proof while global embedding remains unreleased. A failed local runtime or a genuine remote model-resolution/configuration failure may leave vector work pending while qualified FTS updates continue. Source/author authority failures, stale targets, stopped admission, unknown internal failures and explicit numeric requests must still refuse. Keep their original error context.
- Claim deduplication compares document-role inference with stored/batch document vectors. Ordinary user retrieval uses query-role inference. No cross-role numeric equivalence is assumed.
- Retain previous acknowledged SQL bindings and Lance payloads through reconciliation. Nullable `rollback_json` records the actual stored binding and a bounded database image, with application/configuration/model/source/location context. An absent resident has `residentOwner:null`; a cold-restored resident's session ID is not the producer of historical rows. Record unobserved historical identity/location honestly. Restore requires explicit matching operator inputs and is never an automatic business-database replacement. No new expiry or garbage-collection policy is implied.
- Remote retrieval and the startup dimension probe each use one 30000ms deadline covering their own SDK retries, fetch and body settlement, combined with the original caller/owner cancellation. It is not a local-load, target-generation or provider-lifetime deadline. Artifact transfers use 60000ms connection/inactivity handling, reset by activity; a healthy large transfer may exceed 60 seconds. Release an owned transfer slot only after physical request/stream closure and joins. Preserve previously verified files and expose explicit retry after `artifact-timeout`.
- Hot retirement joins the exact owner without sealing the shared resource pool. Terminal quit first stops backend/Main admission, joins dialogue hosts and `prepareQuit()`, performs the existing native/vector close, then calls `finishQuit()` only after successful vector close. This also drains download-only use. Preserve the original single quit guard, 6000ms deadline and uncertain-native failure result.

### Validation and error matrix

| Input or state | Required result |
| --- | --- |
| Foreign frame/document, extra command fields, wrong catalog/revision/operation correlation | Refuse at IPC/service admission; do not dispatch physical work. |
| Missing, unverified or unsupported artifacts | Report their actual state; do not claim runtime/index readiness or silently download. |
| Startup selection changes across an await | Do not publish the obsolete provider or generation. |
| Genuine model unavailability with current source authority | Qualified lexical publication may proceed; vector work stays pending. |
| Source, author, target or explicit numeric qualification fails | Preserve refusal; do not convert it into lexical success. |
| Rebuild lacks a whole-source witness | Typed `verification-pending`, neutral UI feedback and refreshed status. |
| Nested backend confirmation finishes or is cancelled | Parent Model Settings remains usable; restore its invoking control after the child Surface exits. |
| Stalled remote response or artifact connection/body | Cancel at its request or inactivity deadline, respectively; retain physical settlement and useful error context. |
| Disposal/worker exit remains uncertain | Keep the exact owner and resource accounting; report failure rather than readiness. |

### Good, base and bad cases

Good: a cold start qualifies the saved provider and reuses current healthy stored rows despite a new residency ID; an ordinary query still performs legitimate query inference. Base: first use with missing files reports pending until the user explicitly obtains, verifies and loads the selected local model. Bad: source changes during a later await, so earlier staged output must not acquire a current basis. None of these outcomes is established by a settings label alone.

### Required tests

Reuse the focused settings startup/selection, production factory, trusted preload, configuration persistence, artifact settlement, settings component, typed rebuild, vector target-generation and global-material lexical suites. Cover Stop/new-selection/ABA before startup publication; queued unrelated saves and failed intent; active-old unload; remote probe/retrieval cancellation; healthy versus stalled artifact transfer; scoped deletions/relations and final-await source changes; actual resolver failures; document-role dedup; and retained payloads with resident, no-resident and cold-restored owners. Keep a real Fluent nested parent/child regression for Confirm/Cancel/Escape with full/reduced motion; record the boundary when jsdom cannot reproduce a native browser symptom. Use the existing real SQLite/Lance and controlled HTTP paths where those boundaries are the contract.

Run the affected joined shell/UI/shared strict graph and changed-leaf lint, followed by independent Closure review/D4. Then build and package the actual current source, qualify the ordinary worker/resource closure, and execute the bounded real App flow with original author data, native `query_story`, physical unload/quit and closed-copy SQL/Lance readback. A same-profile cold check must distinguish unchanged healthy payloads from a measured inference count. Inherit still-valid receipts instead of replaying whole old campaigns.

### Wrong versus correct

Wrong: treat `load` or a new `sessionGenerationId` as proof that all persisted rows were rebuilt, mark a count-only rebuild successful, or swallow a source-authority failure to keep FTS green.

Correct: qualify the saved provider and each stored binding/source independently, publish target changes only through its verified transaction, report `verification-pending` when full publication is unproved, and permit lexical pending only at the genuine model-availability boundary.

## Registered image assets and decoder leases

### Scope and trigger

The private image-producer integration connects registered asset originals to the existing local image provider, SQLite/Lance publication and dense retrieval. The worker operation, Main ownership interface and stored image identity cross layer boundaries. Their source contracts apply independently of actual Electron/model/App/reopen qualification. PDF parsing remains separate.

### Signatures and transport

```ts
interface DecodedImage {
  width: number;
  height: number;
  rgb: Uint8Array;
}
interface DecodedImageLease extends DecodedImage {
  assertCurrent(): void;
  release(): void;
}
// Existing EmbeddingResidency capability; context retains the original scope.
interface EmbeddingResidency {
  decodeImage(context: EmbeddingRequestContext, bytes: Uint8Array): Promise<DecodedImageLease>;
}
```

The existing worker wire is `decode-image(Uint8Array) -> {width,height,rgb}`; embedding remains the separate `infer` operation. Lease methods stay in Main. Preserve project/request/logical-query identity, generation, selection revision, priority, optional cancellation and original session/epoch/physical correlation. Renderer APIs and business asset IDs retain their existing interfaces.

### Contracts

- Read only the registered original through existing pathGuard and ordinary-file checks. Bind encoded SHA-256, the named/opened file identity and the relevant asset-row identity before publication. Preserve original file bytes and business rows.
- Encoded input is bounded to 26214400 bytes and source pixel count to 4194304 before raw rasterization. The fixed policy is `sharp:first-frame:limit2048x2048:auto-orient:srgb:flatten-white:rgb8:v1`: first frame, EXIF auto-orientation, sRGB, white alpha flatten and RGB8. PNG/JPEG/WebP/GIF and admitted SVG use the same bytes-only Sharp capability.
- Decode and inference share the existing 100663296-byte retained-input limit in both admission orders, before bulk copying. Decode reserves encoded bytes plus maximum RGB through physical acknowledgement, then retains actual delivered RGB until consumer release. Producer preparations reserve maximum RGB before decode under the same byte cap and count32. Logical cancellation retains physical accounting until acknowledgement or positively observed exact-owner exit.
- Call `assertCurrent()` before using a delivered image and after intervening awaits. Hold the lease through source/store/cache/inference/publication work and release it on consumer disposal, including failure. Cancellation cannot make a late result current or revoke another project's lease.
- Registered asset entries use `registeredAssetEntryId(projectId, assetId)`, producing `asset:${projectId}:${assetId}` for image and text. Setting and creative-card domains remain distinct. Legacy cleanup, relation migration and deletion require persisted proof of the original source owner; occupied foreign addresses are preserved. Exact public IDs take precedence over raw aliases even when ineligible.
- Image source evidence retains its genuine project-document refs and an `image-asset` original containing its ID, relative path and encoded-file identity. Do not invent another image SourceRef. Keep `sourceFingerprint`, `imageSourceRevision` and `originKey` distinct. `imageSourceRevision` hashes `{work, original}`; image `originKey` uses the existing work/policy/ref identity and `source.original.id` rule.
- Persisted image provenance binds `imageSourceRevision`, `imageOriginalSha256`, `imageRelativePath`, `imagePreprocessing`, `imageWidth`, `imageHeight` and `imageRgbSha256`. The image embedding hash binds `{kind:'image', sourceRevision, preprocessing, width, height, rgbSha256}` through the existing canonical digest. A filename/summary document hash cannot qualify image inference. Proof consumers must distinguish persisted fields from RGB8 properties derived from the fixed policy.
- A parsed persisted binding/payload that fails its existing schema cannot qualify readiness or cache reuse. Exclude that projection while preserving unrelated valid counts/results. Ordinary unchanged-source reindex may restore corrupt derived SQL metadata at the computed immutable key only after exact native readback and inside the original source CAS publication. Preserve the original file, asset row and good payloads.
- Recheck current owner hash after image hydration as well as source/payload freshness. Keep native/authority errors and original two-phase publication/recovery semantics. Missing provider/decoder and explicit remote text-only selection retain truthful pending/refusal; image work does not become text or cloud inference.

### Validation and error matrix

| Boundary or state | Required result |
| --- | --- |
| Missing/replaced/nonordinary/outside-project original, row or source drift | Refuse stale qualification/publication; preserve original data. |
| Invalid encoded input, excessive byte/pixel count or unsupported format | Explicit `invalid-input`. |
| Malformed worker RGB result | `fresh-process-required`; refuse publication and invalidate that worker. |
| Wrong selection/session/epoch, cancellation or owner exit | Refuse dispatch/delivery/use; retain physical or delivered-lease accounting until its proper settlement. |
| Fixed input/preparation capacity is exhausted | Preserve resource refusal and the original limits. |
| Parsed persisted binding/payload fails schema | That projection stays pending; ordinary verified reindex can repair it without losing valid-row counts. |
| Owner readiness/hash is revoked during hydration | Exclude the image at final qualification despite unchanged source/payload bytes. |
| An address belongs to another source | Preserve that entry and its relationships. |

### Good, base and bad cases

Good: original PNG bytes reach the real decoder, its RGB digest/dimensions and image input reach the provider, and current exact SQL/Lance payload contributes to the dense arm. Base: an unactivated local selection leaves vector work pending. Bad: a source replacement or owner cancellation during an await makes an earlier result ineligible even if the native promise later returns.

### Required tests

Reuse `imageAssetProducer`, `ownedImageProducer` and settings fixtures. Cover production factory/service wiring, exact PNG RGB and bounded SVG; byte/pixel/policy bounds; shared decode/inference admission in both orders; physical holds and consumer lease lifetime; source/row/owner changes; asset/setting coexistence and owned relation migration; exact-ID precedence; image/text transitions; and no-provider/remote-text behavior.

Retain the three null-provenance caller regressions beside a valid image: direct readiness returns false, ordinary reindex performs fresh image inference and restores readiness, and registered index-status preserves both assets while pending changes from one to zero. Normal suites use the retained image fixture and manifest-declared native closure without mandatory private fixture variables; missing resources fail explicitly. Controlled utility/numerical-provider tests are separate from real model/Electron/App evidence. Non-chapter `query_story` still requires genuine whole-book-author-plan/author reading authority; fixtures cannot grant it.

### Wrong versus correct

Wrong: release delivered RGB accounting at the worker acknowledgement while a consumer still awaits storage, hash the whole `source.original` object as the image origin ID, or use `ON CONFLICT DO NOTHING` as proof that corrupt derived metadata was repaired.

Correct: retain the Main lease through consumer disposal, use the actual canonical source/origin/pixel identities, and restore derived metadata only after exact native readback within source-qualified publication. Keep source, controlled-native and real App evidence scopes separate.

## Independent application-global material rebuild budget

### Scope and trigger

The human-approved global material rebuild policy is an application-owned per-rebuild token ceiling, separate from every work's author-run budget. The current Root source cohort implements it; source checks do not establish packaged App acceptance. Main owns `createGlobalMaterialRunBudget(userData, assertApplicationCurrent)` and supplies the same policy to rebuild admission and settings IPC.

### Signatures and transport

`EmbeddingSettingsDesktopApi.readGlobalBudget(): Promise<GlobalMaterialRunBudgetSnapshot>` and `updateGlobalBudget({ ceilingTokens, expectedRevision }): Promise<GlobalMaterialRunBudgetResult>` use only `embedding-settings:global-budget-read` and `embedding-settings:global-budget-update`. Renderer code calls `readGlobalMaterialBudget` / `updateGlobalMaterialBudget` through the existing shared API module.

### Contracts

The policy lives at `<userData>/settings/global-material-rebuild/.orison/run-budget-plans.json`. Snapshot fields are `scope: 'application-global-material-rebuild'`, `phase: 'unconfigured' | 'configured' | 'invalid'`, `ceilingTokens: number | null`, and `revision: string`. Revision is `missing` or the SHA-256 of actual policy bytes. Only a genuine explicitly authorized local GLOBAL rebuild invokes the existing ordinary native-run initializer, with its 8,000,000-token default and exclusive-create behavior. Startup, settings reads, project rebuilds and invalid/remote/stale requests do not initialize it. An existing invalid policy is refused, never reset. Updates preserve other plans and metadata; rebuilds retain policy/application/execution currentness across awaits and never borrow a work's budget.

### Validation and error matrix

The strict update schema requires a finite positive safe integer ceiling and nonempty expected revision. An unconfigured policy returns `budget-not-initialized`; invalid selected policy returns `run-budget-plan-unresolvable`; a revision conflict returns `budget-changed` with the current snapshot. Settings authorization and application lifetime remain mandatory. The UI keeps the user's draft on conflict and requires an explicit retry; it prevents duplicate pending writes and ignores results after unmount.

### Good, base and bad cases

Good: first valid explicit GLOBAL rebuild initializes the independent default; a later matching-revision settings update changes only the selected plan's ceiling. Base: inspecting an unconfigured installation returns `unconfigured` without creating files. Bad: missing or malformed existing selected policy refuses rebuild/update; a stale settings tab cannot overwrite a newer policy.

### Required tests

Use the retained global material budget, production factory, Main wiring, settings IPC/preload security and `globalMaterialBudgetSettings.behavior` tests. Assert no I/O on inspection/unconfigured update, first valid initialization, work/global isolation, invalid-policy preservation, unrelated metadata preservation, revision conflicts and policy/lifetime changes across actual awaits. UI cases cover unconfigured/configured/invalid/error states, exact integer validation, pending duplicate prevention, conflict draft preservation and late unmount. Real packaged settings/rebuild behavior remains a separate acceptance boundary.

### Wrong versus correct

Wrong: initialize while displaying settings, silently replace malformed policy, use a project's budget for GLOBAL work, or retry a conflicting write automatically. Correct: inspect without initialization, initialize only at genuine rebuild admission, retain the separate application policy and require a current explicit versioned update.

---

## Closure 0.5.0 本地双引擎运行时、内存治理与 SDK-NWM 契约

### 1. Plan A1 双引擎便携打包与 `sqlite-vec` 统一落盘（W1 基线）
- 安装包通过 `scripts/prepare-local-runtimes.mjs`（`--ensure-cache` / `--stage` / `--unstage`）内置 **`llama-server b12676`** 与 **`onnxruntime-node@1.31.1` + `@huggingface/transformers@4.3.2` + `sharp@0.35.4`** 轻量运行时闭包（2,972 文件；`owner/runtimeCatalog.ts` 已由 16,834 行瘦身至 145 行，外置为纯静态 `owner/runtimeCatalog.json` 并由 `runtimeCatalogCopyPlugin()` 复制到 `dist/main/runtimeCatalog.json`），不含多 GB 权重与 MinerU（详 [bundled-resources.md](bundled-resources.md) §2）；
- 全部向量存储与相似度检索统一落盘至 **`sqlite-vec`**（`@photostructure/sqlite-vec@2.1.1`，`db/sqliteVecVectorStore.ts`），严禁回流 `@lancedb/lancedb` / `apache-arrow` / `onnxruntime-web` 或桌面端冗余 `@huggingface/transformers`。

### 2. ONNX `EmbeddingGemma 2` 启动内存治理（实测直降 87.3%：4.33 GB → 504 MB）
- **运行期分配器分离（`main/model/localEmbedding/transformersBackend.ts`）**：
  - 将 `RUNTIME_SESSION_OPTIONS`（`enableCpuMemArena: false`、`enableMemPattern: false`）独立于 `EMBEDDING_POLICY.sessionOptions`（`intraOpNumThreads: 2, interOpNumThreads: 1`），在**不改变 `recipe.id` 与存量向量空间兼容性**的前提下，彻底阻止 ORT CPU BFCArena 与 mem-pattern 在单次长章/手艺卡 forward pass 后永久钉死 3–4+ GB 堆外原生内存；
- **长度感知微批分桶与显式张量释放**：
  - 文本推理启用长度感知分桶上限（`MAX_TEXT_MICRO_BATCH_PADDED_TOKENS = 1536`、`MAX_TEXT_MICRO_BATCH_SOLO_TOKENS = 768`、`MAX_TEXT_MICRO_BATCH_PADDING_RATIO = 2`、`MAX_IMAGE_MICRO_BATCH = 2`），防止 `[#body (3800 tok), #identity (30 tok)]` 异构批把短文本 pad 至数千 token 放大 $O(B \cdot L^2)$ 注意力峰值内存；
  - 推理完成即刻调用 `disposeTensors` 归还原生张量句柄；`EmbeddingSettings` 支持按需透明冷启，避免启动期无谓常驻峰值；
- **切语防抖（Locale Switch Debounce）**：
  - `configIpc.ts`、`craftKbWatcher.ts` 与 `closureCraftIndexer.ts` 对 10 语切换触发的 `craft-kb` 刷新执行防抖与串行合并，防止连续切语引发重复全量嵌入与内存毛刺。

### 3. B1 `H2O-Lightning-4B-Q4_K_M` 本地 `llama-server` 生命周期
- **冷待机 + 10 分钟空闲卸载**（`main/model/localLlama/h2oResourceService.ts` + `runtimeLease.ts` + `owner.ts`）：
  - 默认待机不常驻，调用期经 `ensureLoadedForCall` 透明冷启；
  - 空闲达到 **`DEFAULT_H2O_IDLE_UNLOAD_MS = 10 * 60 * 1000`（10 分钟）**自动卸载释放 RAM/VRAM。
- **Win32 Job Object 零孤儿回收**（`main/model/localLlama/windowsJobObject.ts`）：
  - Windows 下通过 `CreateJobObjectW` + `SetInformationJobObject(JobObjectExtendedLimitInformation)` + `AssignProcessToJobObject`（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` / 退出时 `TerminateJobObject`）强绑定 `llama-server.exe` 子进程；主进程正常退出或崩溃时由 OS 内核保证 0 残余进程。

### 4. SDK-NWM 冷启构建与检索通道可观测诊断（0.5.0 已落地：2026-11-24）
- **主动冷启建图与全编辑路径刷新**：首次打开项目或章节落盘（含编辑器手改 `project:write-file`、`chapter_write`、`rewrite_passage`、`AuditRescue`）均主动触发后台 best-effort SDK-NWM 构图/增量刷新（`scheduleBestEffortSdkNwmPostWriteRefresh`），不再仅依赖手动 IPC，且刷新失败须有可观测告警而非静默吞入 `debug` 日志；
- **通道命中可观测诊断**：工作台状态面与 `query_story` 诊断摘要显式标出本次查询实际命中的通道集合（`FTS5` / `sqlite-vec` / `SDK-NWM` / `ONNX Rerank`）及未就绪退化原因，消除静默退化为纯 FTS5 的黑盒体验。


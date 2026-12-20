# Research: Hybrid Retrieval & sqlite-vec for Closure's Doc-Model Index

- **Query**: How to build a hybrid retrieval/query INDEX over Closure's existing `project.yaml` document model (Electron + better-sqlite3 12.9.0 + offline-first + Chinese + million-word scale), and whether **sqlite-vec** is the right vector engine for that index.
- **Scope**: external (technical / library web research)
- **Date**: 2026-07-22
- **Method**: 7 serial anysearch queries + URL extraction. Companion to `kb-structure-design-research.md` (which already proposes the per-novel SQLite schema incl. a placeholder `entry_vec` table).
- **Project grounding (verified)**: `rebuild:native` = `electron-rebuild -f -w better-sqlite3 --module-dir apps/desktop/client/shell`; `pnpm.onlyBuiltDependencies` = `[@swc/core, bcrypt, better-sqlite3, electron, esbuild]`. No `sqlite-vec` / `vec0` / `loadExtension` references exist in code today → this is a greenfield addition. better-sqlite3 is the only creative-adjacent native dep; today it holds only a machine-level registry (no FTS5, no vector, no chunking yet).

---

> **🔔 2026-07-23 选型复核**：本报告（2026-07-22）下列事实已过时，以复核结论为准——
> - **ANN 已发 alpha**：upstream `asg017/sqlite-vec` 2026-03-31 发布 rescore/DiskANN/IVF alpha（PR#276/277；v0.1.9 latest stable 仍暴力）。本文「ANN 未发布 / 仅 tracking issue」表述已陈旧。
> - **PhotoStructure fork 活跃**：v1.2.0 (2026-07-07)，非 stale（本文 v1.1.1 印象）；但 v1.2.0 仅稳定性加固，未合并 upstream ANN。
> - **loadExtension 地基确认**：better-sqlite3 v12.10.0 内置 SQLite 3.53.1，issue #1065 确认 `db.loadExtension()` 默认可用（无需手编译）。
> - **license 红线**：`sqliteai/sqlite-vector`（Elastic License）污染 AGPL，禁用——本文 §2 对比表未含此库。
> - **裁决不变**：维持 sqlite-vec（更稳固），不换不等 ANN。本文正文保留作 2026-07-22 point-in-time 快照。

## TL;DR Recommendation

**Use sqlite-vec (the `@photostructure/sqlite-vec` production fork, v1.1.1) as the vector engine, loaded as a SQLite extension into the existing better-sqlite3 connection.** It is the only candidate that (a) lives in the **same SQLite DB file/transaction** as the structured tables and FTS5 — enabling true single-query hybrid JOINs, (b) adds **zero new Node-native-addon / electron-rebuild burden** (it is a `.dll/.dylib/.so` loadable extension, NOT a `.node` addon — it does not enter `onlyBuiltDependencies` or `rebuild:native`), and (c) is well within its performance envelope at our scale.

The dominant cost of sqlite-vec in Electron is **asar-unpacking + path resolution in packaged builds**, which is a solved, documented problem (the PhotoStructure fork resolves `app.asar.unpacked` automatically; upstream `asg017/sqlite-vec` still has open packaging bugs). **The one real limitation**: sqlite-vec is **exact brute-force KNN only** (no ANN index shipped as of mid-2026) — but our scale (low-thousands to ~50k vectors for a million-word novel) is 2–4× below the ~100k "impractical" ceiling, so brute force is a *feature* (100% recall, nothing to corrupt, set-and-forget).

**Safest fallback if sqlite-vec packaging proves unworkable**: keep vectors as BLOBs in a regular table + compute cosine in SQL via sqlite-vec's own `vec_distance_cosine()` scalar (still the same extension), or in JS — at our scale either is fast enough, and both preserve the single-DB hybrid JOIN. Falling back to a *separate* engine (hnswlib/LanceDB/vectra) is the last resort because it breaks the single-query hybrid and adds a second persistence substrate.

---

## 1. sqlite-vec — maturity, Electron, native-rebuild (the core question)

### Maturity / status
- **Original `asg017/sqlite-vec`** (Alex Garcia, Mozilla Builders, ~7–8k stars) is a pure-C, zero-dependency SQLite extension adding the `vec0` virtual table. On npm the JS "router" package was still **`0.1.x-alpha`** as of Mar 2026 and has documented packaging bugs (issue #272: wrong `process.platform`/`process.arch` mappings — "windows" vs "win32", "aarch64" vs "arm64" — and non-existent `exports`; partially fixed in `v0.1.8-alpha.1`). Source: https://github.com/asg017/sqlite-vec/issues/272
- **`@photostructure/sqlite-vec`** (PhotoStructure's production fork; formerly `@mceachen/sqlite-vec`) reached **1.0.0 on 2026-02-09**, then **1.1.0 (2026-02-27, MMR reranking)** and **1.1.1 (2026-02-28)**. PhotoStructure depends on it in production. It adds: prebuilt binaries for **Linux x64/ARM64/musl, macOS x64/ARM64, Windows x64/ARM64**, **Electron support**, **no post-install scripts**, memory-leak fixes (ASan/Valgrind/UBSan-verified error paths), `OPTIMIZE`, `ALTER TABLE RENAME`, distance constraints, GLOB/LIKE on metadata, partition keys, and MMR. Sources: https://github.com/photostructure/sqlite-vec , https://github.com/photostructure/sqlite-vec/blob/main/CHANGELOG.md

### CRITICAL — "native rebuild" is a category error for sqlite-vec
sqlite-vec is a **SQLite loadable extension** (a shared library `vec0.dll`/`vec0.dylib`/`vec0.so`), loaded at runtime by the already-rebuilt better-sqlite3 via `db.loadExtension(path)`. It is **NOT a Node native addon (`.node`)** and therefore:
- Does **not** depend on Node's `NODE_MODULE_VERSION` / Electron's ABI.
- Does **not** go through `node-gyp`, `@electron/rebuild`, or `electron-builder`'s native-module rebuild.
- Would **not** be added to `pnpm.onlyBuiltDependencies` (that list is for `.node` addons that must compile against Electron's BoringSSL/Node headers). Confirmed by Electron's own native-modules doc: the rebuild requirement exists because "Electron has a different application binary interface (ABI) from a given Node.js binary." sqlite-vec's ABI contract is **SQLite's**, not Node's — and better-sqlite3 statically bundles a compatible SQLite. Source: https://electronjs.org/docs/latest/tutorial/using-native-node-modules
- **The only packaging burden = make sure the binary is on disk and unpacked from asar.** PhotoStructure fork: "The native extension is automatically resolved from `app.asar.unpacked` when running inside a packaged Electron app… You need to configure your build tool to unpack the extension binaries" via `asarUnpack: ["node_modules/@photostructure/sqlite-vec/**/*.{so,dylib,dll}"]` (electron-builder) or `asar: { unpack: "*.{so,dylib,dll}" }` (electron-forge). Source: https://github.com/photostructure/sqlite-vec/tree/refs/heads/main

### Real-world Electron pain (flagged honestly)
sqlite-vec-in-Electron is **battle-tested but uneven** — the path-resolution bugs are real on upstream, solved on the fork:
- electron-builder #8824 (closed 2025-02-09): packaged macOS app tried to `dlopen vec0.dylib.dylib` (double extension) from inside `app.asar`; works in dev, fails packaged. https://github.com/electron-userland/electron-builder/issues/8824
- sqlite-vec #194 (open): `db.loadExtension(getLoadablePath())` fails in Electron because `getLoadablePath()` uses `__dirname` which resolves inside asar. https://github.com/asg017/sqlite-vec/issues/194
- sqlite-vec #174 (open): `ncc` single-file builds break `getLoadablePath()` for the same `__dirname` reason. https://github.com/asg017/sqlite-vec/issues/174
- **Working fix pattern** (ResearchClaw, 2026-03-11): bypass `getLoadablePath()` in packaged mode; build the path from `process.resourcesPath` + `app.asar.unpacked/node_modules/sqlite-vec-<platform>-<arch>/vec0.<ext>` using `process.platform` (`darwin`/`win32`/`linux`) and `process.arch` (`arm64`/`x64`); wrap in try/catch and fall back to `sqliteVec.load(db)` in dev. https://github.com/Noietch/ResearchClaw/commit/152e17a0c7a68f195d97b0e76362867a166259f0
- **Takeaway:** pin the **PhotoStructure fork** (auto-resolves `app.asar.unpacked`, correct platform/arch naming, Windows ARM64 + musl prebuilts, no post-install script) and ship the ResearchClaw-style `process.resourcesPath` resolver as the documented Electron loader. Evidence is *sufficient* to proceed but *concentrated in one production maintainer* (PhotoStructure) — see Flags.

### Insert / search ergonomics
- Vector types: `float[768]`, `int8[768]`, `bit[768]` (1-bit, max compression). `distance_metric=cosine` (default L2). Insert as JSON array or compact BLOB (`vec_f32()`, `vec_to_blob()`).
- KNN query: `SELECT … FROM vec_t WHERE emb MATCH :q AND k = 10 [AND <metadata predicates>] ORDER BY distance`.
- **Metadata columns** (v0.1.6+, Nov 2024): TEXT/INTEGER/FLOAT/BOOLEAN, appear in KNN `WHERE`. Operators limited to `= != > >= < <=` only (docs say no `IN`/`LIKE`/`IS NULL`/`REGEXP`; note the v0.1.6 release blog *shows* `news_desk in (...)` — treat `IN` as unverified, test before relying on it). Max 16 metadata columns. Source: https://alexgarcia.xyz/sqlite-vec/features/vec0.html , https://alexgarcia.xyz/blog/2024/sqlite-vec-metadata-release/index.html
- **Partition key**: internally shards the index; `=` restricts KNN to a shard. Good for `novel_id` / `entry_type`, but "should be +100s of vectors per partition value" or KNN slows (oversharding). 
- **Auxiliary columns** (`+col`): unindexed, fast lookup, eliminate an external JOIN, but cannot appear in `WHERE`.
- **Manual KNN** (no `vec0`): store BLOBs in a normal table, use scalar `vec_distance_L2()` / `vec_distance_L1()` / `vec_distance_cosine()` + `ORDER BY`. This is the pure-SQL fallback and still ships with the same extension. Sources: https://alexgarcia.xyz/sqlite-vec/features/knn.html , https://alexgarcia.xyz/sqlite-vec/features/vec0.html

### Hybrid query with FTS5 — YES, one SQL query (the killer feature)
Alex Garcia's canonical **Reciprocal Rank Fusion (RRF)** pattern: one `fts5` virtual table + one `vec0` virtual table sharing `rowid`, fused in a single CTE query. Endorsed/reshared by Simon Willison. This runs entirely inside SQLite — no app-level result merging.
```sql
WITH vec_matches AS (
  SELECT rowid, row_number() OVER (ORDER BY distance) AS rank_number, distance
  FROM vec_entries WHERE embedding MATCH :q_vec AND k = 20
),
fts_matches AS (
  SELECT rowid, row_number() OVER (ORDER BY rank) AS rank_number, rank AS score
  FROM entry_fts WHERE entry_fts MATCH :q_text LIMIT 20
),
final AS (
  SELECT
    coalesce(1.0/(:rrf_k + fts_matches.rank_number), 0) * :weight_fts +
    coalesce(1.0/(:rrf_k + vec_matches.rank_number), 0) * :weight_vec AS combined_rank,
    entry.*, vec_matches.distance, fts_matches.score
  FROM fts_matches
  FULL OUTER JOIN vec_matches ON vec_matches.rowid = fts_matches.rowid
  JOIN entry ON entry.id = coalesce(fts_matches.rowid, vec_matches.rowid)
  ORDER BY combined_rank DESC
)
SELECT * FROM final;
```
(`rrf_k = 60` is the industry standard — see §3.) Sources: https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html , https://simonwillison.net/2024/Oct/4/hybrid-full-text-search-and-vector-search-with-sqlite/ , https://github.com/asg017/sqlite-vec/issues/48 , working template https://media.patentllm.org/blog/database/hybrid-rag-200-lines

### Scale / performance
sqlite-vec = **exact brute-force KNN** (every query scans every vector). ANN (IVF/DiskANN) has been tracking issue **#25 since 2024 and has NOT shipped in a release as of mid-2026** — `-ivf`/`-diskann` source files exist but are "construction, not foundation." PhotoStructure's own `node-vector-bench` TL;DR: sqlite-vec is **"impractical above ~100k"** high-dim vectors, but offers **100% recall, set-and-forget, disk-backed (SQLite pager, low RSS), fast build (insert-only)**. Our scale estimate: a million-word (百万字) novel chunked at ~300–512 tokens ≈ **2k–5k text chunks**, plus a few hundred-to-thousands of structured `asset_card` entries → well under 10k, room to grow to tens of thousands. **Comfortably inside sqlite-vec's sweet spot.** Sources: https://github.com/photostructure/node-vector-bench , https://dreaming.press/posts/lancedb-vs-sqlite-vec-vs-duckdb.html

---

## 2. Alternatives comparison (embedded/local vector index under Node/Electron)

| Engine | Type | Algorithm | Native-rebuild burden under Electron | Hybrid-with-FTS5 ergonomics | Mutability / update | Scale ceiling (local) | Notes |
|---|---|---|---|---|---|---|---|
| **sqlite-vec** (PhotoStructure fork) | SQLite **loadable ext** | Brute-force exact KNN | **None** (not a `.node` addon; only asar-unpack). Same DB/txn as better-sqlite3 + FTS5. | **Best**: JOIN vec0+FTS5+structured tables in one query | SQL INSERT/DELETE; rescans on query (no graph to rebuild) | ~100k high-dim | Single-DB hybrid JOIN is unique. **Recommended.** |
| **Pure-SQL cosine** (BLOB + `vec_distance_cosine` or JS cosine) | none / same ext | Brute-force | **None** | Best (same DB) | trivial | ~tens-of-k (slower scan than vec0) | Fallback if vec0 packaging breaks; at our scale fine. |
| **hnswlib-node** | Node **native addon** (`.node`) | HNSW (ANN) | **High** — must electron-rebuild against Electron ABI; add to `onlyBuiltDependencies`. | App-level fusion only (separate index, can't JOIN FTS5 in one query) | graph rebuild on mutation; in-RAM | millions | Fastest query; but second substrate + new rebuild pain. |
| **usearch** (unum-cloud) | Node native binding | HNSW (ANN) | **High** — native binding, rebuild needed. Full index in RAM. | App-level fusion | slow graph construction | millions | Fast, but RAM-resident and separate from SQLite. |
| **LanceDB** | Rust core + Node bindings | IVF_FLAT / IVF_PQ / HNSW | Medium — prebuilt binaries, but **separate engine/file** from SQLite | App-level fusion (own columnar Lance format) | MVCC versioning, time-travel, larger-than-RAM | millions+ | Best if data exceeds RAM or churns heavily. Overkill + 2nd substrate for us. |
| **DuckDB VSS** | DuckDB ext | HNSW | N/A (we don't run DuckDB) | N/A (would replace, not extend SQLite) | experimental persistence, WAL caveats | small (OOM risk at scale) | OLAP-shaped; not a fit alongside better-sqlite3. |
| **vectra** (Stevenic) | Pure TS, file-backed | cosine (in-memory over local files) | **None** (pure JS); explicit Electron support in 0.14 | App-level fusion (own file format) | upsert + dirty sync | small ("sub-ms for small indexes") | Cleanest "no native" option, but **separate** from our SQLite engine + FTS5. |
| **MiniVectorDB** | WASM HNSW (AssemblyScript) + int8 + SIMD | ANN (HNSW-like) | **None** (WASM) | App-level fusion | soft delete + rebuild + oplog | ~200k capacity | Pure-JS/WASM HNSW if we ever need ANN without native. |
| **@tan-yong-sheng/sqlite-vec-wasm-node** | WASM (SQLite+sqlite-vec compiled) | Brute-force | **None** (single WASM binary) | Same-DB (but **replaces** better-sqlite3 with a WASM sqlite) | SQL | ~small | Avoid: loses better-sqlite3, tiny adoption (12 dl/wk). |
| **@dao-xyz/sqlite3-vec** | better-sqlite3 (Node) + auto-load sqlite-vec; WASM in browser | Brute-force | None on Node (uses our better-sqlite3) | Same-DB | SQL | ~same as sqlite-vec | Interesting unified browser/Node wrapper; adds a dependency layer over raw sqlite-vec. |
| **embedded-vector-db** (pguso) | hnswlib-node + BM25 + RRF | HNSW (ANN) | High (hnswlib-node native) | Built-in BM25+RRF, but own store | CRUD + compaction | medium | Batteries-included hybrid, but native + separate store. |

**Why sqlite-vec wins for Closure**: the hybrid JOIN in one query, the single persistence substrate (one SQLite file per novel, already the KB plan in `kb-structure-design-research.md`), and the **absence of any new electron-rebuild dependency**. Every ANN alternative either adds a `.node` rebuild target or a second storage engine — both are costs that only pay off past ~100k vectors, which we won't hit.

Sources: https://github.com/photostructure/node-vector-bench , https://dreaming.press/posts/lancedb-vs-sqlite-vec-vs-duckdb.html , https://github.com/Stevenic/vectra/ , https://github.com/1226085293/MiniVectorDB , https://github.com/pguso/embedded-vector-db/blob/main/README.md , https://www.npmjs.com/package/@tan-yong-sheng/sqlite-vec-wasm-node , https://registry.npmjs.org/@dao-xyz/sqlite3-vec

---

## 3. Recommended hybrid-retrieval pipeline (mapped to our doc model)

Pipeline: **chunk → index → query (structured pre-filter + FTS5 + vector + RRF rerank) → parent-doc return.** Stages 1–3 are gated by the Writer Agent's function-call pull (matches the project's "context compile on demand" principle).

### Stage 0 — Index tables (derived from `project.yaml`; companion to `kb-structure-design-research.md`)
The KB research already proposes the `entry` / `entry_fts` (FTS5) / `entry_vec(entry_id, chunk_id, embedding, model)` tables. Concretize `entry_vec` as:
```sql
CREATE VIRTUAL TABLE entry_vec USING vec0(
  entry_id     INTEGER partition key,   -- shard by entry (≈100s of chunks each → safe)
  chunk_id     INTEGER,                 -- metadata; maps back to parent entry/scene
  entry_type   TEXT,                    -- metadata: 'character'|'location'|... for pre-filter
  source_kind  TEXT,                    -- metadata: 'asset_card'|'chapter'|'scene'
  visibility   TEXT,                    -- metadata: 'known'|'rumored' (info-release facet)
  embedding    float[1024] distance_metric=cosine
);
```
Plus a regular `chunk` table (chunk_id → parent_entry_id, source_kind, char_span, text_hash, model, dim) so a hit returns the **parent document** (parent-doc retrieval — see Stage 3).

### Stage 1 — Chunking (narrative-aware)
- **Structured entries** (`asset_cards`, relationship/foreshadow metadata): one chunk = the AI-facing text of one entry (title + summary + AI-visible details + aliases). These are already small (<1k tokens), so chunk = entry.
- **Chapter / scene prose** (raw text files): chunk by **scene boundary first**, then sliding-window (~300–512 tokens, ~50–100 overlap) within a scene. Preserve `(chapter, scene, char_span)` on every chunk so retrieval can return the parent scene (small-to-big / parent-document retrieval). Avoid mid-dialogue cuts where possible.
- Industry framing (CallMissed 2026, dev.to): "small-to-big", "sentence window", "auto-merging", "semantic chunking", "late chunking" all improve over naive fixed-size cuts; chunk sizes 512/1024 with overlap are common defaults. For Chinese, prefer **trigram FTS5 tokenizer** for the keyword side (see §5) but keep semantic chunking on meaning, not bytes. Sources: https://www.callmissed.com/en/blog/rag-best-practices-2026 , https://dev.to/sreeni5018/choosing-the-right-rag-strategy-a-complete-decision-guide-to-chunking-agentic-rag-and-graphrag-386d , https://medium.com/@hieutrantrung.it/beyond-chunking-3-retrieval-strategies-that-immediately-improve-your-rag-system-e84d4c829cae

### Stage 2 — Index write (on save — see §5 sync)
Embed each chunk's text → `entry_vec`; mirror AI-visible text → `entry_fts`; denormalize hot filter fields (`entry_type`, `visibility`, `source_kind`) into `vec0` metadata columns so they can pre-filter inside the KNN.

### Stage 3 — Query: structured pre-filter → FTS5 + vector → RRF → cross-encoder/LLM rerank → parent-doc return
1. **Structured pre-filter** (SQL): resolve candidate `entry_id`s by `entry_type`, tags (`entry_tag` M2M), relations (recursive CTE over `relation`), visibility facet, story-time (`progression`). This is the project's "structured pre-filter then semantic rank" pattern. Two ways to apply it to the vector side:
   - **Inside vec0**: push the filter into metadata columns (`AND entry_type = 'character' AND visibility = 'known'`) — but only `= != > >= < <=` operators apply (no `IN`/tag-sets), so complex tag/relation filters can't live entirely inside vec0.
   - **Hybrid**: run the structured SQL filter first → candidate `entry_id` set → then run vec0 KNN **partitioned by `entry_id`** (one KNN per candidate entry's chunks) or fall back to **manual cosine** (`vec_distance_cosine`) over the candidate set. At our scale this is cheap.
2. **Dense + BM25**: compute vec0 KNN (top ~20) and FTS5 `bm25()` (top ~20) over the same candidate set / rowids.
3. **RRF fusion** (k=60, weights tunable per retrieval intent): `score(d) = Σ 1/(60 + rank_i(d))`. RRF ignores raw scores → no normalization needed; disjoint lists interleave; consensus beats outliers. "Industry-standard two-stage" = RRF for breadth **then** a cross-encoder for precision. Sources: https://glaforge.dev/posts/2026/02/10/advanced-rag-understanding-reciprocal-rank-fusion-in-hybrid-search (Cormack 2009 SIGIR), https://superlinked.com/blog/optimizing-rag-with-hybrid-search-reranking
4. **Rerank** (optional, second stage): a cross-encoder reranker (bge-reranker-v2-m3 / Qwen3-Reranker, see §4) **or** cheap-LLM-as-reranker (Closure already has a configurable LLM client — ask the cloud/Ollama LLM to score 5–10 candidates' relevance). Reranker is the biggest quality lever after chunking.
5. **Parent-doc return**: each surviving `chunk_id` → its parent entry/scene via the `chunk` table; return the parent (not the fragment) to the Writer. Optionally expand neighbors (sentence-window / auto-merge) for context continuity.

**Mapped to our fields**: `asset_cards` → chunks of `entry_type` ∈ {character, location, prop, organization, rule, visual_motif, lore}; `relationship_graph` → relation CTE + relation-aware expansion (pull related entries); `foreshadow_registry` → filter by lifecycle (pending/planted/resolved) via a `foreshadow_state` metadata column or tag facet; chapter text → `source_kind='chapter'` chunks.

---

## 4. Embedding choice space for Chinese + offline (NO single pick — present as tradeoff)

Per project policy (do **not** recommend one model), here is the choice space. All can run offline under Node/Electron via ONNX (transformers.js / onnxruntime-node) or GGUF (node-llama-cpp / llama.cpp bindings). "Bilingual quality" leans on C-MTEB / MMTEB retrieval scores.

| Model | Dim | Context | Size (quantized) | Chinese quality | Runtime | License | Notes |
|---|---|---|---|---|---|---|---|
| **bge-m3** (BAAI) | 1024 | 8192 | ~560MB Q8 / ~1.1GB F16 | Strong (multilingual, 100+ lang) | ONNX (transformers.js has `Xenova/bge-m3`) or GGUF | MIT | Dense **+ sparse + ColBERT** multi-vector; long context (good for scenes). "Production baseline" tier (CodeSOTA). |
| **bge-large-zh-v1.5** (BAAI) | 1024 | 512 | Q4_K_M 193MB / Q8_0 332MB / F16 620MB | Strong (Chinese-specialized, topped C-MTEB at release) | GGUF (CompendiumLabs/mradermacher) or ONNX | MIT | 0.3B BERT, small, fast on CPU; "30% CPU speedup, minimal accuracy loss" when quantized. Chinese-only (no EN). |
| **bge-small-zh / base-zh v1.5** | 512 / 768 | 512 | ~35MB / ~115MB (q8) | Good | ONNX (Xenova) | MIT | Smaller/faster; lower ceiling. |
| **multilingual-e5-large-instruct** (intfloat) | 1024 | 512 | ~560MB Q8 | Strong | ONNX | MIT (license check) | "Production baseline" tier; instruction-prefixed. |
| **Qwen3-Embedding-0.6B** | 1024 (MRL 32–1024) | 32K | GGUF avail (q4_K_M…) | Very strong (CMTEB-R 71.0) | GGUF (node-llama-cpp) | Apache-2.0 | Instruction-aware, MRL (trim dims to save storage), 32K ctx. |
| **Qwen3-Embedding-4B** | 2560 (MRL) | 32K | GGUF q4_K_M ~2.5GB | Excellent (premium tier) | GGUF | Apache-2.0 | Higher quality, higher cost; consider for rerank-tier or power users. |
| **Qwen3-Embedding-8B** | 4096 | 32K | large | Top (MTEB multilingual #1, 70.58) | GGUF | Apache-2.0 | Ceiling; likely overkill for offline desktop indexing. |
| **gte-Qwen** (predecessor) | various | — | — | Strong | — | Apache-2.0 | Superseded by Qwen3-Embedding per its report. |
| **all-MiniLM-L6-v2** | 384 | 256 | 23MB (q8) | **Weak on Chinese** | ONNX (Xenova) | Apache-2.0 | Great default for English; **not** recommended as the Chinese primary. |

**Reranker choice space** (cross-encoder, 2nd stage): `bge-reranker-v2-m3` (0.6B, zh+en, CMTEB-R 72.2), `bge-reranker-base/large`, `Qwen3-Reranker-0.6B/4B/8B` (CMTEB-R up to 77.45), `jina-multilingual-reranker-v2`, `gte-multilingual-reranker-base`. **Or** cheap-LLM-as-reranker using Closure's existing LLM client (no extra model shipped). Sources: https://github.com/QwenLM/Qwen3-Embedding , https://qwenlm.github.io/blog/qwen3-embedding/ , https://huggingface.co/BAAI/bge-large-zh-v1.5 , https://huggingface.co/CompendiumLabs/bge-large-zh-v1.5-gguf , https://www.codesota.com/benchmarks/mteb , https://arxiv.org/pdf/2506.05176

### Node runtime options (offline)
- **transformers.js** (`@huggingface/transformers`, formerly Xenova) — ONNX Runtime under the hood; runs bge-m3/bge-zh/e5; **ESM-only v3+**; **v4 (PR #1382, merged Feb 2026) adds native WebGPU EP + CoreML on macOS via onnxruntime-node ≥1.22**; proven in Electron via the AnythingLLM Desktop fork (`Mintplex-Labs/transformersjs-electron`). `dtype: q8` default on CPU. Note: for small embedders WebGPU isn't always faster than CPU (bge-m3 fp32: CPU ~30ms vs WebGPU ~37ms on M2 Max — issue #1430). Sources: https://huggingface.co/docs/transformers.js/en/index , https://github.com/huggingface/transformers.js/issues/1430 , https://github.com/Mintplex-Labs/transformersjs-electron , https://github.com/cukeric/skills/blob/main/enterprise-AI-applications/references/local-offline-embeddings.md
- **node-llama-cpp** (`getLlama()` → `loadModel` → `createEmbeddingContext`) — GGUF models (bge-*-gguf, Qwen3-Embedding-GGUF), prebuilt binaries, Metal/CUDA/Vulkan, runs in-process; supports reranking too. Embeddings example uses `bge-small-en-v1.5-q8_0.gguf`. Source: https://node-llama-cpp.withcat.ai/guide/embedding
- **Other**: `@isdk/llama-node` (low-level, prebuilts for all desktop OS/arch), `llama-cpp-node-api` (in-process, Electron 35+), `embedeer` (transformers.js wrapper with isolated workers / socket daemon / gRPC / GPU).
- **Quantization caveat**: `q8` int8 path benefits from AVX-512 VNNI (Ice Lake+) or ARM NEON; older Intel falls back to scalar (slower). Test on the lowest-spec target machine.

---

## 5. Document-model → SQLite-index sync (source = `project.yaml`)

The source of truth is a **file** (`project.yaml`), not a SQLite table, so FTS5's classic "external-content trigger syncing from a SQLite source table" doesn't apply directly to the YAML→index hop — but it **does** apply to the index-internal `entry`→`entry_fts` hop once derived rows exist.

**Recommended pattern — on-save reconcile (app-layer) + index-internal triggers (DB-layer):**
1. **On save** (YAML write): parse → compute a **dirty diff** against the last-indexed version (per-entry / per-field hash). Three change-tracking shapes apply (Agentic Developer Cookbook): (a) flag columns / per-row `is_dirty`, (b) a central `change_log` table populated by the editor, (c) content-hash compare. For a file source-of-truth, **content-hash diff** is cleanest. Source: https://agenticdevelopercookbook.com/guidelines/implementing/data/sync-protocol
2. **Incremental reindex** only the dirty entries: upsert derived `entry` / `field_value` / `relation` / `entry_tag` rows; re-embed only changed AI-visible text → upsert `entry_vec`; let DB triggers refresh `entry_fts`. Avoid full re-embed on every save (embedding is the expensive step).
3. **`entry` → `entry_fts` via FTS5 external-content triggers** (the well-trodden pattern): three triggers `AFTER INSERT/UPDATE/DELETE` on `entry` (update = delete-old + insert-new, order matters); `INSERT INTO entry_fts(entry_fts) VALUES('rebuild')` after bulk imports that bypass triggers; `VALUES('optimize')` periodically to defragment. **Tokenizer choice for zh-CN**: `unicode61` (no `porter`) for Chinese, **or `trigram`** for language-agnostic substring/BM25 matching (PatentLLM hybrid-RAG template uses trigram; tradeoff = 2–3× larger index, no stemming — acceptable at our scale). Sources: https://www.sqlite.org/fts5.html , https://wiki.r-that.com/snippets/sqlite-fts5-triggers-verbatim/ , https://sqlite.work/fts5-external-content-tables-schema-duplication-integrity-challenges/ , https://media.patentllm.org/blog/database/hybrid-rag-200-lines , https://docs.powersync.com/client-sdks/full-text-search
4. **`entry` → `entry_vec` cannot be trigger-driven** (vec0 needs the embedding, which requires a model call) → the indexer module owns this hop. Store `model` + `dim` on each vector row so a model change doesn't silently corrupt similarity (mixing models in one vec0 table is invalid).
5. **FTS5 external-content pitfalls to guard against** (sqlite.work): schema drift between source and FTS table (must replicate columns + `UNINDEXED`), no FK enforcement on virtual tables → orphaned rows can cause "database disk image is malformed", trigger names are global (prefix with table name). Mitigation: generate FTS schema + triggers from the same source-of-truth definition; run `INSERT INTO entry_fts(entry_fts) VALUES('integrity-check')` on startup.

**FTS5 ↔ vec0 consistency**: both keyed by the same `rowid`/`entry_id`/`chunk_id`; the indexer writes both in one SQLite transaction (WAL) on save, so a crash can't leave FTS5 and vec0 divergent mid-write.

---

## 6. Flags (contested claims, thin evidence, weak consensus)

- **sqlite-vec-in-Electron maturity is concentrated in ONE production maintainer.** Almost all working Electron packaging guidance comes from PhotoStructure (the fork) plus a handful of project-specific fixes (ResearchClaw, electron-builder #8824). The upstream `asg017` package still carries open packaging bugs (#194, #174, #272). **Mitigation**: pin `@photostructure/sqlite-vec@^1.1.1` (not the upstream alpha), and budget a spike to validate a packaged build on win/mac/linux early. If the fork ever stalls, the manual-cosine fallback (same extension, scalar `vec_distance_cosine` over BLOBs) preserves the single-DB hybrid at our scale.
- **sqlite-vec is brute-force only.** ANN (issue #25) has been "coming" since 2024 and is NOT in a release as of mid-2026. This is fine at our scale (<~50k vectors) but becomes a hard wall if a single novel ever needs >~100k chunks (unlikely for 百万字). Re-evaluate only if multi-novel cross-search lands.
- **`IN` operator support in vec0 metadata `WHERE` is inconsistent** between the v0.1.6 release blog (shows `news_desk in (...)`) and the `vec0.html` reference (lists only `= != > >= < <=`). Treat `IN`/`LIKE`/tag-set filtering as **unsupported inside vec0**; do complex structured filters in SQL first, then KNN over the candidate set.
- **WebGPU isn't always faster for small embedders** (transformers.js #1430: bge-m3 fp32 CPU ~30ms vs WebGPU ~37ms on M2 Max). Don't assume GPU EP is a win for embedding-sized models; benchmark CPU `q8` first.
- **Chinese FTS5 tokenizer has no single consensus.** `unicode61` (word-segmented, needs a CJK-aware segmenter or it over-indexes), `trigram` (language-agnostic, 2–3× larger, good BM25 for CJK per PatentLLM), or a custom `simple`/jieba-style tokenizer. The project should pick one and dogfood it; trigram is the safest default for a zh-CN V1.
- **Chunk-size/overlap defaults (512/1024, overlap ~20%) are conventional, not optimized** for Chinese narrative. Narrative-aware (scene-boundary) chunking is recommended by multiple sources but has no closed-form optimum for our domain — validate against real chapter text.
- **Pure-JS/WASM HNSW (MiniVectorDB, vectra) avoids native rebuild entirely** — attractive if electron-rebuild pain ever grows — but both are **separate** from the SQLite engine, sacrificing the single-query hybrid JOIN that is sqlite-vec's main advantage. Only revisit if sqlite-vec packaging proves unsalvageable *and* scale grows past ~100k.
- **Embedding-model choice is genuinely a tradeoff space** (dim vs Chinese quality vs size vs speed vs runtime); the project explicitly does not pick one. The `entry_vec` schema must store `model` + `dim` per row so the choice is revocable without invalidating the index design.

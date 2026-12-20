# Research: Reranker / Embedding / Command-Bar Deep-Dive for Closure's KB

- **Query**: Go DEEP on (1) cross-encoder rerankers for Chinese + fiction/narrative under offline Node/Electron, (2) embeddings for Chinese + fiction prose (ColBERT/sparse/MRL/long-ctx/latency), (3) commercial precedent for a command-bar / @-mention natural-language query over a story KB. Present choices as a tradeoff space (no single pick); concrete numbers (dim, size, latency, zh/narrative quality).
- **Scope**: external (technical + product web research)
- **Date**: 2026-07-22
- **Method**: 8 serial anysearch queries + URL extraction. Companion to `hybrid-retrieval-sqlite-vec-research.md` (sqlite-vec + RRF k=60 + chunking + high-level model table §4) and `kb-structure-design-research.md` (per-novel SQLite schema + NovelCrafter/Sudowrite/NovelAI codex structure). This file goes deeper on selection + local runtime + fiction-specific quality; it does NOT re-cover sqlite-vec/RRF/chunking.
- **Project grounding**: offline-first Electron + better-sqlite3 + sqlite-vec (vec0) + FTS5, TypeScript, **no Python runtime** in the shipped app. Models run locally via ONNX (transformers.js / onnxruntime-node) or GGUF (node-llama-cpp). V1 language zh-CN. Domain: long-form Chinese fiction, million-word scale. Project policy = do NOT pick one model; present the tradeoff space.

---

## TL;DR

- **Reranker = the biggest quality lever after chunking.** For zh, the small-model Chinese leaderboard is surprisingly tight: `gte-multilingual-reranker-base` (0.3B, CMTEB-R 74.08) and `bge-reranker-v2-m3` (0.6B, 72.16) both beat `Qwen3-Reranker-0.6B` (71.31) on Chinese — but Qwen3-Reranker-4B/8B (75.94 / 77.45) are the quality ceiling. Qwen3 rerankers also have **32K context** (vs bge-v2-m3's 8192), which matters for long fiction passages. The efficient inference pattern everywhere is **yes/no-logprob scoring** (single forward pass, no decode).
- **Local runtime is real but uneven.** `node-llama-cpp` ships a dedicated `LlamaRankingContext.rank(q, doc)` (GGUF path); `transformers.js` runs `Xenova/bge-reranker-{base,large}` ONNX (v1 only — **v2-m3 has no Xenova ONNX**); community ONNX (Qwen3-Reranker YesNo variants, ~517–573MB) and `flashrank-js` (wraps bge-v2-m3 for JS) fill the gap. **Reranker quantization is risky** — GGUF Q6_K is the recommended minimum; avoid IQ3/IQ4 (scores drift). Ollama has **no** native rerank endpoint.
- **cheap-LLM-as-reranker loses to a dedicated cross-encoder** for structured relevance scoring (Wizard AI distillation case study: LLM judge hallucinated, inconsistent, slow → distilled to Qwen3-Reranker-0.6B at 8× lower latency). BUT the winning hybrid is **cross-encoder first pass → LLM judge only on top-k survivors**, and for *narrative reasoning* queries ("is this passage emotionally continuous with X") an LLM may still beat a cross-encoder.
- **Embeddings: bge-m3 vs Qwen3-Embedding is the real choice.** bge-m3 (568M, 1024d, 8192 ctx, MIT) uniquely emits **dense + sparse + ColBERT** from one model — but **sparse/ColBERT are NOT reachable through transformers.js's high-level pipeline** (dense-only); using them in JS requires raw ONNX + custom post-processing. Qwen3-Embedding-0.6B (1024d MRL, 32K, Apache-2.0) beats bge-m3 on multilingual at equal size and supports MRL dim-trimming.
- **Command-bar commercial precedent = YES, several.** The user's recollection maps to **NovelCrafter** (Chat + @-mention + name/alias detection + Mentions Tracker) and **Sudowrite Chat** ("knows your manuscript"). Critically, **neither uses vector RAG** — they use keyword/trigger context injection + long-context LLM. The 2026 wave (**PlotLens**, **Fabely**, **lore-weave**, **Arcanea/AuthorOS**, **Inxtone**) is moving to semantic RAG + knowledge-graph + entity-extraction-with-provenance. Closure's planned NL-query pipeline (structured pre-filter + FTS5 + vector + rerank → cited answer) is at/above this frontier and is **not yet publicly documented by any of them in full**.

---

## 1. Reranker choice space (cross-encoder, 2nd stage)

### 1A. Chinese retrieval quality (CMTEB-R) — vendor-self-reported, same retriever

All scores from the official Qwen3-Embedding blog rerank table. **Caveat (load-bearing):** "All scores are our runs based on the top-100 candidates retrieved by dense embedding model Qwen3-Embedding-0.6B" — i.e. every reranker was scored over the *same* candidate set, by the vendor. Treat as comparative-within-the-table, not absolute. Source: https://qwenlm.github.io/blog/qwen3-embedding/ , https://arxiv.org/html/2506.05176v2

| Reranker | Params | CMTEB-R (zh) | MTEB-R (en) | MMTEB-R (multi) | Max ctx | License |
|---|---|---|---|---|---|---|
| jina-multilingual-reranker-v2-base | 0.3B | **63.37** (weak zh) | 58.22 | 63.73 | — | CC-BY-NC |
| BGE-reranker-v2-m3 | 0.6B | **72.16** | 57.03 | 58.36 | **8192** | MIT |
| gte-multilingual-reranker-base | 0.3B | **74.08** (top small) | 59.51 | 59.44 (weak multi) | — | Apache-2.0 |
| Qwen3-Reranker-0.6B | 0.6B | **71.31** | 65.80 | 66.36 | **32K** | Apache-2.0 |
| Qwen3-Reranker-4B | 4B | **75.94** | 69.76 | 72.74 | 32K | Apache-2.0 |
| Qwen3-Reranker-8B | 8B | **77.45** (ceiling) | 69.02 | 72.94 | 32K | Apache-2.0 |

**Reading the table for fiction (zh-CN, long passages):**
- `gte-multilingual-reranker-base` is the surprise: **highest Chinese score at 0.3B** (74.08), beating both bge-v2-m3 and Qwen3-0.6B — but its multilingual score is weak, so it is a **zh-specialized** choice, not a general one. Worth a look if V1 is zh-only and model size matters.
- `bge-reranker-v2-m3` remains the pragmatic offline default: MIT, 8192 ctx, broad adoption, ONNX/GGUF widely available. Its zh score (72.16) is competitive for 0.6B.
- `Qwen3-Reranker-0.6B` has the **best multilingual** at 0.6B and a 32K context (long passages won't truncate) — strong if you want one reranker that also handles EN/code later.
- `Qwen3-Reranker-4B` (75.94) is the **quality tier** for users with RAM (GGUF Q6_K ≈ 3.1GB). `8B` (77.45) is the ceiling, likely overkill offline.
- **Sequence-length / truncation**: bge-v2-m3 caps at 8192; Qwen3 rerankers at 32K. Fiction passages chunked at 300–512 tokens are nowhere near either cap, but **query+passage pairs** for parent-document retrieval (a full scene ≈ 2–4K tokens) are safe under both. Long-context rerankers only matter if you rerank *whole scenes/chapters*.

### 1B. Local runtime under Node/Electron (ONNX vs GGUF)

| Path | Models available | API shape | Quantization caveat |
|---|---|---|---|
| **transformers.js** (`@huggingface/transformers` v4) | `Xenova/bge-reranker-base`, `Xenova/bge-reranker-large` (**v1 only — NO v2-m3 ONNX in Xenova**); community `n24q02m/Qwen3-Reranker-0.6B-ONNX` (INT8 573MB, Q4F16 517MB, **"YesNo" variants** — yes/no-only logits, 150× smaller output head); `DocDBrown/Qwen3-rerank-8B-onnx` | `pipeline('text-classification', model)` then score pairs. **Cross-encoder softmax-over-1 trap**: the pipeline returns a softmax over ≥1 labels; for reranking use the raw positive logit per pair, not the pipeline's normalized score. | q8/int8 default on CPU. |
| **node-llama-cpp** (`withcatai/node-llama-cpp`) | Any reranker GGUF: `batiai/Qwen3-Reranker-{0.6B,4B}-GGUF`, `n24q02m/Qwen3-Reranker-0.6B-GGUF`, bge-reranker GGUFs | **Dedicated `LlamaRankingContext`** with `rank(query, document) → 0..1` probability, template-based (`{{query}}`/`{{document}}`, defaults to model's chat template). First-class rerank API. Metal/CUDA/Vulkan, prebuilt binaries. | **Q6_K is the recommended minimum; avoid IQ3/IQ4** — reranker scores are sensitive to quantization (batiai measured r=0.998 Q6_K↔Q8_0, but IQ-quant tiers degrade ranking). |
| **flashrank-js** (new, 2026-05) | Default "mini" (~23MB EN); **multilingual default = bge-reranker-v2-m3** | `Reranker.create()` → `rerank({query, documents, topN})` → sorted `{index, score, document}[]`. Vercel-AI-SDK adapter. Node 20+. Built on `@huggingface/transformers`. | — (wraps transformers.js) |
| **Ollama** | bge-m3 (embed) exists; rerankers via GGUF | **No native `/api/rerank` endpoint** (as of mid-2026) — community GGUFs are "intended for direct llama.cpp integration or LangChain/LlamaIndex." Do NOT plan on Ollama for reranking. | — |

Sources: https://huggingface.co/Xenova/bge-reranker-base , https://huggingface.co/Xenova/bge-reranker-large , https://huggingface.co/n24q02m/Qwen3-Reranker-0.6B-ONNX , https://huggingface.co/DocDBrown/Qwen3-rerank-8B-onnx , https://huggingface.co/batiai/Qwen3-Reranker-4B-GGUF , https://github.com/withcatai/node-llama-cpp/blob/master/src/evaluator/LlamaRankingContext.ts , https://node-llama-cpp.withcat.ai/guide/embedding#reranking , https://github.com/zeeshan56656/flashrank-js , https://github.com/curiositech/windags-skills/blob/HEAD/skills/transformers-js-onnx-pipelines/SKILL.md

**The yes/no-logprob pattern (important):** Qwen3-Reranker (and the distilled Wizard AI model) score by **extracting the logprobs of the "yes"/"no" tokens from a single forward pass** and softmaxing — no autoregressive decoding. This is what makes a 0.6B–8B "generative" reranker fast: it is prefill-only. The community `n24q02m/Qwen3-Reranker-0.6B-ONNX` "YesNo" variant ships a 150×-smaller output head that emits only yes/no logits. If you build a custom ONNX rerank path, this is the efficient shape. Source: https://www.linkedin.com/pulse/how-we-built-cross-encoder-reranker-matches-llm-quality-oxomc

### 1C. Latency (concrete numbers — mostly GPU; CPU is the thin/contested area)

| Reranker | Hardware / shape | Latency | Source |
|---|---|---|---|
| BGE-reranker-v2-m3 | CPU (top-50 rescore) | **~200–400ms** | Reddit r/LangChain |
| BGE-reranker-v2-m3 | GPU (top-50 rescore) | ~50–100ms | Reddit r/LangChain |
| BGE-reranker-base (int8 ONNX) | **quad-core CPU**, batched | **8–15s** (original torch: 20–30s) | sentence-transformers #2470 |
| Qwen3-Reranker-0.6B (yes/no logprob, FP8) | NVIDIA Blackwell, batch-10, 100 concurrent | **67ms p50 per doc**, 1,467 docs/s | Wizard AI / LinkedIn |
| Qwen3-Reranker-0.6B base | NVIDIA H200, batch-10 | 2,336 docs/s, ~41ms/doc | Wizard AI / LinkedIn |
| BGE (pooling cross-encoder) | Blackwell, batch-10 | 985 docs/s, 100ms/doc | Wizard AI / LinkedIn |
| OpenAI LLM-as-judge (validator) | remote API, per-candidate call | **560ms per call** | Wizard AI / LinkedIn |
| Generic ~4B cross-encoder | cheap GPU (A10G) | **<50ms** | Hacker News |

**Reading for our offline-CPU desktop case:**
- **GPU numbers do not transfer to CPU.** The only honest CPU data point (BGE-reranker-base int8 on a quad-core) is **8–15s for a batch** — i.e. CPU reranking of a full candidate set on a weak machine is slow (seconds, not milliseconds). Flag this hard.
- The Wizard AI result is the cleanest apples-to-apples: **cross-encoder ≈ 8× lower per-doc latency than an LLM judge** (67ms vs 560ms), at comparable ranking quality after distillation.
- **RAG-paradox latency math** (Reddit, r/LangChain): adding a reranker (+80–200ms on CPU) lets you cut LLM context from ~50 chunks to ~5, saving **3,000–7,000ms** of LLM generation. Net pipeline latency goes **down**, not up. This is the strongest argument for always reranking before LLM generation.

### 1D. cheap-LLM-as-reranker vs dedicated cross-encoder — verdict for our case

**Winner: dedicated cross-encoder as the default 2nd stage; LLM judge only as an optional 3rd stage on the top-k survivors.**

Evidence (Wizard AI case study, e-commerce ranking, directly transferable to "is this passage relevant to the query"):
- They **started with an LLM-as-judge** (OpenAI scoring each candidate 0.0–1.0 on a constraint rubric) and **moved to a fine-tuned Qwen3-Reranker-0.6B** distilled from the LLM judge. Reasons the LLM lost:
  - "hallucinated matches, misinterpreted edge cases, and produced inconsistent scores on semantically identical inputs"
  - the prompt grew to "thousands of tokens" of exception rules; "accuracy plateaued, latency climbed, and each new fix broke a previously-working case"
  - one LLM call per candidate → 4–8s latency, 50–100 parallel calls/query.
- Crystallized lessons: **"Structured evaluation is better learned than prompted"** and **"Discrete classifications beat continuous scores"** (multi-class / yes-no beats a noisy 0–1 confidence).
- The winning architecture is the **hybrid** the task asks about: **cross-encoder first pass (cheap, filters via an adaptive bimodal cutoff) → LLM validator only on survivors** (their LLM judge now runs only on plausible candidates, "sharply reducing expensive LLM calls").
- HN consensus: "Rerankers are orders of magnitude faster and cheaper than LLMs… it's a lot easier to fine-tune a reranker on behavior data than an LLM." / "LLMs buy you easy robustness, baseline quality and capabilities in exchange for cost and latency, which is a good tradeoff until you have strong PMF."

**Where an LLM-as-reranker still wins (nuance for fiction):** a cross-encoder scores *lexical/semantic relevance* of (query, passage). It does **not** reason about narrative continuity, emotional valence, OOC risk, or "does this passage imply X about character Y." For those *reasoning* judgments (which Closure's audit layers care about), an LLM judge is architecturally required — a cross-encoder cannot represent "all constraints must be met" from a single scalar (Wizard AI: "This is architectural, not a data or capacity problem"). So: **cross-encoder for retrieval relevance; LLM for narrative-reasoning rerank/audit.** The project's existing configurable LLM client (cloud or local Ollama) is the right tool for the second, not the first.

### 1E. How many candidates to rerank + batch patterns

- No single number. Reddit (r/LangChain): "Is it top_50 to top_5, or perhaps top_20 to top_3? Every dataset and chunking strategy changes that answer." Tune empirically.
- Common convention: retrieve top-50 (RRF output) → rerank to **top-5** for the LLM. Wizard AI production = **10 candidates per query**, batched in one request.
- **Batching matters**: the efficient path packs N (query, doc) pairs sharing the query prefix into one batched forward pass (Wizard AI: ~55% prefix-cache hit on shared query tokens). node-llama-cpp's `LlamaRankingContext` and flashrank-js both accept a query + document list. **Avoid one-forward-pass-per-pair** loops.
- **Caching**: reranker scores are stable per (query, doc, model) — cache by hash to skip re-scoring unchanged candidates across re-queries in a session.

### 1F. Reranker recommendation tiers (tradeoff space, not a single pick)

| Tier | Model | Why | Local path |
|---|---|---|---|
| **offline-default** (balance) | `bge-reranker-v2-m3` (0.6B) | MIT, 8192 ctx, zh 72.16, broadest ONNX/GGUF adoption, smallest packaging risk | flashrank-js (JS wrapper) or node-llama-cpp GGUF Q6_K |
| **zh-specialized small** | `gte-multilingual-reranker-base` (0.3B) | Highest zh CMTEB-R at 0.3B (74.08); smallest viable zh reranker | ONNX via transformers.js (convert) |
| **offline-quality** | `Qwen3-Reranker-4B` (GGUF Q6_K 3.1GB) | zh 75.94, 32K ctx, best quality-for-size; for power users with RAM | node-llama-cpp `LlamaRankingContext` |
| **long-context** | `Qwen3-Reranker-0.6B` | 32K ctx, zh 71.31, best multilingual at 0.6B; rerank whole scenes without truncation | node-llama-cpp GGUF, or n24q02m ONNX YesNo |
| **cloud / managed** | Cohere Rerank 3.5 / ZeroEntropy zerank-2 | ~100–150ms, no local model; ZeroEntropy has calibrated scores + instruction-following, ~50% cheaper than Cohere | API (only when user opts into cloud) |
| **narrative-reasoning judge** | project's existing LLM client (cloud or local Ollama) | For *reasoning* rerank (continuity, OOC, emotion) a cross-encoder can't do — not a relevance reranker substitute | existing LLM client |

---

## 2. Embedding choice space (semantic recall ceiling) — Chinese + fiction prose

### 2A. Chinese quality + the open-weight ladder

Sources: https://qwenlm.github.io/blog/qwen3-embedding/ , https://presenc.ai/research/best-open-weight-embedding-models-2026 , https://www.medium.com/@mrAryanKumar/comparative-analysis-of-qwen-3-and-bge-m3-embedding-models-for-multilingual-information-retrieval-72c0e6895413 , https://huggingface.co/BAAI/bge-m3 , https://arxiv.org/abs/2402.03216

| Model | Params | Dim | Ctx | MTEB en / zh signal | License | Runtime | Notes |
|---|---|---|---|---|---|---|---|
| **bge-m3** (BAAI) | 568M | 1024 | 8192 | MTEB ~68.2; strong zh (100+ lang) | MIT | ONNX (Xenova/bge-m3, aapot/bge-m3-onnx) / GGUF (Ollama, bge-m3-GGUF) | **dense + sparse + ColBERT multi-vector in one model**. Most-deployed open embedder in production RAG (LangChain/LlamaIndex telemetry). Production baseline. |
| **Qwen3-Embedding-0.6B** | 0.6B | 1024 (MRL→32..1024) | 32K | CMTEB-R 71.02; **7.9% better than bge-m3 on MMTEB at equal params** | Apache-2.0 | GGUF (Qwen3-Embedding-0.6B-GGUF) / ONNX | Instruction-aware, MRL (trim dims), 32K. Strong zh + Asian languages (~119 lang). |
| **Qwen3-Embedding-4B** | 4B | 2560 (MRL) | 32K | ~72.4 MTEB; premium tier | Apache-2.0 | GGUF (q4_K_M ~2.5GB) | Quality tier; MRL-256 INT8 shrinks storage massively (see 2D). |
| **Qwen3-Embedding-8B** | 8B | 4096 (MRL) | 32K | ~75.1 MTEB; **#1 multilingual** (70.58) | Apache-2.0 | GGUF | Ceiling; overkill offline (580 passages/s, 9GB Q8). |
| **gte-multilingual-reranker-base** (sibling embedder: gte series) | — | — | — | strong zh | Apache-2.0 | — | See Presenc AI / Alibaba-NLP gte line. |
| **multilingual-e5-large-instruct** | 560M | 1024 | 512 | strong zh; instruction-prefixed | MIT (check) | ONNX | Production baseline; **512 ctx** (short). |
| **bge-large-zh-v1.5** | 0.3B | 1024 | 512 | strong zh-specialized (topped C-MTEB at release) | MIT | GGUF (CompendiumLabs/mradermacher) / ONNX | zh-only; small/fast on CPU; "30% CPU speedup, minimal accuracy loss" quantized. **512 ctx.** |
| **stella-en-1.5B-v5** | 1.5B | — | — | ~69.4 MTEB | MIT | — | ⚠ **English only.** Chinese Stella is a *different* model (e.g. `stella-base-zh`, `stella-mrl-large-zh-v3.5-1792d`) — do not confuse. |
| **gte-Qwen2-7B-Instruct** | 7B | — | — | ~70.2 MTEB | Apache-2.0 | — | Superseded by Qwen3-Embedding per its report. |
| **nomic-embed-text-v2** | 137M | 768 (MRL→256/128/64) | 8192 | ~62.3 MTEB en | MIT/Apache | ONNX/MLX | Fast tier (14,200 passages/s M5 Max); multilingual variant exists. |
| all-MiniLM-L6-v2 | 22M | 384 | 256 | weak zh | Apache-2.0 | ONNX (Xenova) | Great EN default; **not** a zh primary. |

**Fiction-prose caveat (load-bearing flag):** these are generic C-MTEB / MTEB retrieval scores (factual web-paragraph QA, short queries). **Narrative prose is a different distribution** — entity-heavy, dialogue, emotional/tonal nuance, implied meaning, long scenes. No public benchmark scores embedders on Chinese *literary* retrieval. Treat the table as a prior, not a guarantee; the project should build a small fiction eval set (real chapter chunks + author queries like "when did X last cry") and re-score the shortlist. This is the single biggest evidence gap.

### 2B. bge-m3's ColBERT / sparse modes — do they help fiction, and are they reachable in JS?

**Why they could help fiction:**
- **Sparse (lexical) weights**: a learned-keyword signal complementing BM25 FTS5. For Chinese, where trigram-BM25 is the safe FTS5 default (see companion file), a *learned* sparse vector (token importance from the embedder) could beat trigram on entity/term matching. bge-m3 produces it "without any additional cost" alongside the dense vector (BAAI's own pitch).
- **ColBERT (late-interaction, multi-vector)**: stores per-token vectors and scores via MaxSim. Excels at **entity-rich, multi-aspect queries** — exactly "when did character X last cry" (entity=X + event=crying + temporal). This is the textbook case for late-interaction over dense.

**The hard runtime caveat for our JS/offline stack:**
- **transformers.js's high-level `pipeline('feature-extraction')` only yields the DENSE vector** (mean/cls pooling). A Reddit user confirms: "I'm not sure how to configure the dense, sparse and colbert options with transformers.js (only pooling from cls to none/mean)." https://www.reddit.com/r/LocalLLaMA/comments/1akpjpn/bgem3_a_multilingual_embedding_model_from_the
- **TEI (text-embeddings-inference) does not support bge-m3 sparse/ColBERT reliably** (open issue huggingface/text-embeddings-inference#141; mainrag issue defers it to a FlagEmbedding fallback). https://github.com/silentspike/mainrag/issues/35
- **GGUF / Ollama / node-llama-cpp path = dense only** (llama.cpp embed gives a single pooled vector; sparse/ColBERT not exposed).
- To get all three in JS you must run the **raw ONNX** (`onnxruntime-node`) and implement: (a) the **sparse token-weight processor** (FlagEmbedding's `process_token_weights`: per-token weight → `{token_id: weight}` dict, dropping unused tokens) and (b) **ColBERT MaxSim** scoring yourself. Reference exports:
  - `aapot/bge-m3-onnx` — ONNX that outputs dense+sparse+ColBERT at once (Python example; O2 optimizations). https://huggingface.co/aapot/bge-m3-onnx
  - `yuniko-software/bge-m3-onnx` — native C#, Java, **Python** implementations generating all three types — **but NO Node/JS sample.** This is the gap. https://github.com/yuniko-software/bge-m3-onnx

**Recommendation on ColBERT/sparse for V1:** treat dense-only (transformers.js or GGUF) as the V1 default; the single dense vector + FTS5 (trigram BM25) + RRF already gives a strong hybrid (see companion file). Sparse/ColBERT from bge-m3 is a **power-user upgrade** that requires owning a raw-ONNX + custom-postprocessing path in JS — budget a spike, do not assume it's a drop-in.

### 2C. Matryoshka / MRL (trim dims to save storage)

- Qwen3-Embedding (all sizes) and nomic-embed-text-v2 support **MRL**: the same model emits a smaller dim (e.g. 256) by truncating, without retraining.
- **Storage math (mainrag, real reasoning):** at 10M chunks, full 1024d fp32 ≈ 30GB+ vs MRL-256 INT8 ≈ 2.5GB — "between needs a dedicated DB host and fits in CPU L3 cache." https://github.com/silentspike/mainrag/issues/35
- **For our scale (~5k–50k chunks for a million-word novel)** this is **not** the deciding factor (we are inside sqlite-vec's sweet spot either way), but MRL still roughly halves storage at modest quality cost and is a one-line config if the model supports it. Keep the `entry_vec` schema's `dim` column (already in the companion design) so MRL truncation is revocable.

### 2D. Local runtime + concrete CPU/embedding latency

**transformers.js v4 (released ~Mar 2026, current 4.2.0):**
- New **C++ WebGPU backend** that also runs server-side (Node/Bun/Deno), not just browser. 200+ architectures, ~3000 models. `device`: cpu/gpu/wasm/webgpu/cuda/dml/coreml/webnn. `dtype`: fp32/fp16/q8/q4/q4f16. `env.useWasmCache` → fully offline after first load. `onnx-community` is the recommended org for v4 (Xenova is legacy).
- BGE/E5 need prefix `"query: "` / `"passage: "`; `pooling: mean`; `normalize: true`.
- ⚠ **WebGPU is NOT always faster for small embedders** (transformers.js #1430: bge-m3 fp32 CPU ~30ms vs WebGPU ~37ms on M2 Max). Benchmark CPU `q8` first; do not assume GPU EP wins for embedding-sized models. https://huggingface.co/docs/transformers.js , https://github.com/huggingface/transformers.js/issues/1430

**Throughput numbers (Apple Silicon M5 Max, June 2026 — best public batch data):**

| Model | Runtime | Batch | passages/sec | GB/hour ingest | Mem Q8 | Cold start |
|---|---|---|---|---|---|---|
| nomic-embed-text-v2 (137M) | MLX 0.21 | 64 | **14,200** | 26.2 | 0.2GB | 1.2s |
| bge-m3 (568M) | MLX 0.21 | 64 | **4,800** | 8.8 | 0.7GB | 2.8s |
| bge-m3 (568M) | llama.cpp | 64 | 3,200 | 5.9 | 0.7GB | — |
| Qwen3-Embedding-8B | MLX 0.21 | 64 | 580 | 1.07 | 9GB | 14.4s |

Source: https://contracollective.com/blog/local-embeddings-apple-silicon-nomic-bge-qwen3-m5-max-2026 . **MLX ≈ 50% faster than llama.cpp for embeddings** (embedding inference is prefill-bound; MLX's prefill pipeline is better tuned for batch>16). Batch size matters more than for generation.

**CPU x86 (our likely target) — thin data:**
- Reddit (unspecified modern CPU): bge-m3 ONNX via transformers.js Node ≈ **4 encodes/sec (~250ms/encode)** dense-only. https://www.reddit.com/r/LocalLLaMA/comments/1akpjpn/bgem3_a_multilingual_embedding_model_from_the
- transformers.js #1430: bge-m3 fp32 CPU ~30ms (M2 Max — Apple Silicon CPU, not x86).
- No clean low-spec x86 number exists. The quad-core-CPU reranker data point (8–15s/batch) suggests **embedding a full novel on first index could take minutes on a weak machine** — batch aggressively, run indexing off the UI thread (Electron utilityProcess / worker), and surface progress. Test on the lowest-spec target machine.

**node-llama-cpp embedding path:** `getLlama()` → `loadModel()` → `createEmbeddingContext()` → `getEmbeddingFor(text)`. GGUF embedders (bge-*-gguf, Qwen3-Embedding-GGUF), prebuilt binaries, Metal/CUDA/Vulkan. Dense-only.

### 2E. Embedding recommendation tiers (tradeoff space)

| Tier | Model | Why | Local path |
|---|---|---|---|
| **offline-default (flexible)** | `bge-m3` (dense) | One model = potential dense+sparse+ColBERT later; MIT; 8192 ctx; strong zh; most-deployed | transformers.js (Xenova/bge-m3) dense-only V1; raw-ONNX sparse/ColBERT later |
| **offline-default (quality)** | `Qwen3-Embedding-0.6B` | Beats bge-m3 on multilingual at equal size; 32K ctx; MRL; Apache-2.0 | node-llama-cpp GGUF |
| **fast/small** | `nomic-embed-text-v2` (137M) or `bge-large-zh-v1.5` (zh-only) | Lowest mem/cold-start; zh-v1.5 tops zh at release | transformers.js / GGUF |
| **quality (power user)** | `Qwen3-Embedding-4B` + MRL-256 | Premium quality; MRL shrinks storage | node-llama-cpp GGUF q4_K_M |
| **sparse/ColBERT upgrade** | `bge-m3` raw ONNX (all 3 outputs) | Learned-sparse + late-interaction for entity-rich fiction queries | raw onnxruntime-node + custom JS post-processing (aapot/yuniko references) |

---

## 3. Command-bar / @-mention NL query over a story KB — commercial precedent

### 3A. The user's recollection maps to NovelCrafter + Sudowrite (incumbents) — but neither is vector RAG

**NovelCrafter — Chat + @-mention + name/alias detection (keyword context injection, NOT semantic RAG):**
- "Ask your novel about a character/location" works via **Chat** (LLM sidebar). Two ways to give the AI context:
  1. **Mention a character by name** in the message → its Codex entry is auto-added (this is the @-mention feel).
  2. **"+ Context" button** → "Entries by Type" → manually select entries (or "All Entries").
- **Backend = name/alias keyword detection**, not embeddings. The **Tracking** system (aliases, case-sensitive matching, auto-pluralisation, exclusion list) detects entry mentions in the manuscript/plan/snippets/chats.
- **Codex context collection order** when building the prompt: (1) mentions within beat/chat message + text prior to beat → (2) manual scene refs → (3) POV entry → (4) global/"Always include" entries → (5) related (child) entries (the *relation itself* is NOT added) → (6) filter empty entries. Then sorted: global → type → name.
- **AI Context per entry**: Always include / Include when detected (default) / Don't include when detected / Never include (private notes/spoilers).
- **Mentions Tracker + appearance heatmap**: indexes every mention by name/alias across the manuscript — this is NovelCrafter's closest thing to a *temporal index* of where an entity appears (the substrate for "when did X last cry"), but it is surfaced to the *human*, and the AI just reads injected entries + LLM-reasons.
- **Codex-as-prompt-template**: store a prompt/framework in a Codex entry, mention it by name → substituted in ("word substitution").
- **Prompt functions DSL**: `{include("NovelCrafter/Codex")}`, `{codex.context}`, `act(...)` etc. — a structured prompt-building language.
- Sources: https://www.novelcrafter.com/help/faq/codex/codex-reference-all , https://www.novelcrafter.com/courses/ultimate-beginners-guide/codex-and-chat , https://www.novelcrafter.com/help/faq/ai-and-prompting/codex-context-in-prompting , https://www.novelcrafter.com/help/docs/codex/aliases , https://www.novelcrafter.com/help/docs/codex/codex-tracking , https://www.novelcrafter.com/courses/codex-cookbook/prompt-templates , https://www.novelcrafter.com/help/reference/prompts/prompt-functions

**Sudowrite Chat — "knows your manuscript," closest commercial feel, backend unconfirmed:**
- "Sudowrite Chat instantly knows everything there is to know about your story." / "Chat knows your manuscript well enough to find the moments that sizzle. Ask it to surface passages that would make great TikTok content, suggest comp titles, or evaluate your story's marketability."
- Can present a **multi-step plan** for cross-manuscript changes (e.g. "changing a character's gender across your entire manuscript"); can comment/highlight/update Story Bible.
- **Backend mechanism not documented** — given modern long-context LLMs (Claude 200K+, Gemini 1M), it is widely believed to **stuff a large portion of the manuscript + Story Bible into the context window** rather than do vector RAG, but this is inference, not confirmed.
- Sources: https://sudowrite.framer.website/features/sudowrite-chat , https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/chat/5vbuELXf6LZQnGfVzsEXCV , https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/what-is-story-bible/jmWepHcQdJetNrE991fjJC

**NovelAI — Lorebook trigger-word injection (keyword, same family as SillyTavern):**
- "You define trigger words for each lore entry, and whenever those words appear in your story, NovelAI will inject the corresponding lore into the AI's context (invisibly)." Plus a Memory system. No semantic NL-Q&A feature. Sources: https://docs.novelai.net/en/text/lorebook/ , https://intellectualead.com/best-ai-to-write-book/

### 3B. The 2026 wave — semantic RAG / knowledge-graph / provenance (the real matches)

These are the products actually doing semantic retrieval over the manuscript, and the closest analogues to Closure's planned pipeline:

**PlotLens (plotlens.ai) — entity extraction + provenance citations + jump-to-source (closest to "structured + cited + jump"):**
- Upload manuscript (.docx/.pdf/.md/.txt/.rtf/.epub, even Scrivener) → auto-extracts every character/location/timeline/world-rule into **structured searchable entity cards** (aliases, traits, relationships).
- **Provenance**: "Every fact traced to the page it came from… Click any fact to jump to its source passage. Book/chapter/page-level granularity." Example citation: **"Source: Ch. 7, p. 89."**
- **Contradiction detection**: e.g. scar on left arm (Ch.7) vs right forearm (Ch.23 draft) flagged with citation to where the original fact was established.
- This is the cleanest commercial instance of **extract → structured cards → cite → jump** (the audit-trail pattern).
- Source: https://plotlens.ai/

**Fabely (fabely.ai) — semantic "Search with AI" (true NL semantic query):**
- **"Search with AI: a relational recall agent that pulls in context-blocks related to your prompt, tagged by location across chapters and notes."** ← this is the NL-query-over-manuscript feature, semantically.
- "Semantic pattern engine… interprets meaning and relational affinity." **Automated Codex** (auto-extracts characters/locations/lore into a living world bible). **Contradiction Guard** (identity drift). Intelligence surfaces "at semantic inflection points" (selection, pause, structural boundary).
- Source: https://www.fabely.ai/

**lore-weave (GitHub, AGPL-3.0) — explicit "RAG lore glossary":**
- "Open-source AI co-author… **RAG lore glossary**." "Ask 'what would Kael do here?' and the AI knows Kael's arc, his last scene, his allegiances… Because it read your book."
- Knowledge-graph auto-extraction per chapter; multi-agent verifier (catches name drift, pronoun flips); "canon-safe" composition. BYOK multi-LLM.
- Source: https://github.com/letuhao/lore-weave

**Arcanea Author / AuthorOS (GitHub, Claude Code skill) — vector semantic search over manuscripts:**
- "**Semantic search across 200K+ words of manuscripts (memsearch + Milvus)**." `/arcanea-author search "What did Lyria say about the Third Eye?"` ← exact NL-query command pattern.
- Uses `memsearch` (`pip install memsearch[local]`) for local vector search. (Note: memsearch is Python — not directly usable in our no-Python-runtime app, but the pattern is the reference.)
- Source: https://github.com/frankxai/arcanea-author

**graphify-novel (GitHub, 2026-04, open-source skill) — knowledge-graph Q&A:**
- "Ask it a question and it **traces connections across your full manuscript**." Example queries: "Where was this character last seen? Did you already establish that rule? Which threads are still open?"
- Uses `graphify` to extract a knowledge graph (characters/locations/events/themes relationships). Powers cross-chapter queries, structural-hub detection.
- Source: https://github.com/Anshler/graphify-novel

**Inxtone (GitHub, 2026) — "Story Bible Q&A" mode, same stack as Closure:**
- One of 6 AI modes is literally **"story bible Q&A."**
- **Tech stack: better-sqlite3 + FTS5 + React + Zustand** — architecturally the closest analogue to Closure. Gemini 3 Pro via `@google/genai`.
- **Five-layer priority context assembly** (L1 chapter content/outline/prev → L2 characters/relations/locations → L3 foreshadowing/hooks → L4 power-system rules → L5 user-pinned), priority-truncated to the LLM token budget (up to 1M tokens). **This is long-context priority-stuffing, NOT vector RAG** — but the explicit layered-assembly pattern is directly reusable.
- Source: https://github.com/VW-ai/Inxtone

**story-bible-assistant (GitHub, 2026) — minimal NL Q&A, long-context stuffing:**
- Local web app; ask NL questions about story files; reads `.txt/.md/.docx/.pdf`, concatenates with file headers, **truncates to 120,000 characters**, DeepSeek answers. Project-isolated. No DB, no RAG — pure long-context stuffing. Simple baseline.
- Source: https://github.com/fidelnamisi/story-bible-assistant

### 3C. Reusable NL-query pipeline pattern (mapped to Closure's KB)

Synthesizing across the above, the reusable pipeline for "ask a NL question about the story" is:

```
NL question (e.g. @"某人物上次哭是什么时候？" / "when did character X last cry?")
  │
  ▼
1. Intent parse (LLM or rule) → structured query facets
     entity=character X  · event=crying  · temporal=last-occurrence  · scope=manuscript
  │
  ▼
2. Structured pre-filter (SQL over our KB tables — companion kb-structure file):
     - resolve entity → entry_id via alias/name table (NovelCrafter alias detection pattern)
     - entry_type / tag / relation / lifecycle facets (foreshadow pending/resolved, visibility known/rumored)
     - temporal ordering via the mention table (NovelCrafter Mentions Tracker) or progression(effective_chapter)
  │
  ▼
3. Candidate retrieval over the temporal-ordered mention set:
     - FTS5 (trigram BM25) + vec0 dense KNN + RRF k=60 fusion  (companion hybrid-retrieval file)
     - [optional power-user] bge-m3 sparse/ColBERT for entity-rich multi-aspect match
  │
  ▼
4. Rerank (cross-encoder yes/no-logprob, §1) → top-5 passages
  │
  ▼
5. LLM answer with citations + jump-to-passage (PlotLens pattern: "Source: Ch.7, p.89")
```

**How each precedent informs a stage:**
- **Intent facets + entity resolution**: NovelCrafter (alias/name table), graphify-novel (KG "where was X last seen").
- **Structured pre-filter + temporal ordering**: NovelCrafter Mentions Tracker + the project's own `mention`/`progression`/`relation(bi-temporal)` tables (kb-structure file). Inxtone's 5-layer priority assembly is the prompt-side analogue.
- **Semantic retrieval**: Fabely ("Search with AI" recall agent), lore-weave (RAG glossary), Arcanea (memsearch+Milvus).
- **Rerank**: this is Closure's differentiator — **none of the surveyed tools publicly document a cross-encoder rerank stage** between retrieval and LLM. This is where Closure's pipeline is at/above the documented frontier.
- **Citations + jump**: PlotLens (page-level provenance), and the project's existing `source_ref`/`mention.position` columns (kb-structure file).

**On the specific "when did X last cry" query:** this is a **temporal-entity-event** query. The cheapest correct implementation reuses the **Mentions Tracker** substrate (NovelCrafter): every mention of character X is already indexed by (source_kind, source_id, position). Ordered by chapter/scene, that *is* the temporal sequence of X's appearances. Pull the most recent N passages mentioning X, FTS5+vector-rerank them by the event ("crying" / 哭), and have the LLM answer with the citation. No new schema needed beyond the `mention` table in the companion kb-structure design.

---

## 4. Flags (contested / thin evidence)

- **CMTEB-R reranker scores are vendor-self-reported over a fixed retriever.** Qwen's table runs every reranker over Qwen3-Embedding-0.6B's top-100. Comparative-within-table, not absolute; rerankers can swing with the first-stage retriever. Mitigation: build a fiction eval set; re-score the shortlist on *our* retriever's candidates.
- **No public Chinese-fiction-prose retrieval benchmark.** All zh quality numbers (CMTEB/CMTEB-R) are generic factual-paragraph QA. Narrative prose (entity-heavy, dialogue, emotion, implied meaning) is a different distribution. **This is the single biggest evidence gap** — do not let the table override a dogfooded fiction eval.
- **CPU rerank/embed latency on low-spec x86 is thin.** Almost all clean latency numbers are GPU (Wizard AI) or Apple-Silicon-Metal (Contra Collective). The one honest CPU data point (BGE-reranker-base int8 on quad-core = 8–15s/batch) signals weak-CPU reranking is slow. Must benchmark on the lowest-spec target machine; assume minutes-to-index a full novel on first run.
- **bge-m3 sparse/ColBERT are NOT a drop-in for transformers.js** (dense-only via pipeline) and **not exposed via GGUF/Ollama/node-llama-cpp**. Using them in a no-Python app requires raw onnxruntime-node + custom JS post-processing (sparse token-weight processor + ColBERT MaxSim). yuniko-software has C#/Java/Python samples but **no Node sample** — this is an implementation spike, not a config flag.
- **Reranker quantization degrades scores.** GGUF IQ3/IQ4 tiers hurt ranking quality; Q6_K is the recommended floor (batiai). Unlike embeddings (where q8 is generally safe), reranker score *margins* are sensitive — do not aggressively quantize the rerank stage.
- **Ollama has no native `/api/rerank`** as of mid-2026. If Ollama is the local-LLM substrate, reranking must go through node-llama-cpp (GGUF + `LlamaRankingContext`) or transformers.js/flashrank-js (ONNX), not Ollama.
- **transformers.js cross-encoder "softmax-over-1 trap":** the high-level `text-classification` pipeline returns softmaxed labels; for reranking you must read the raw positive logit per pair (curiositech SKILL). Naive pipeline scores can collapse to ~1.0 for everything.
- **WebGPU is not always faster for small embedders** (transformers.js #1430: bge-m3 CPU ~30ms vs WebGPU ~37ms on M2 Max). Benchmark CPU `q8` first; do not assume GPU EP wins at embedder scale.
- **Sudowrite Chat's backend is unconfirmed.** "Knows your manuscript" is consistent with long-context stuffing (Claude/Gemini 200K–1M) OR RAG; the docs do not say. Do not cite Sudowrite as proof that "commercial tools do vector RAG over manuscripts" — the documented semantic-RAG precedents are Fabely/lore-weave/Arcanea/PlotLens (the 2026 wave), not the incumbents.
- **Stella leaderboard confusion:** `stella-en-1.5B-v5` (~69.4 MTEB) is **English only**. Chinese Stella is a separate model line — do not assume the high MTEB score transfers to zh.
- **memsearch (Arcanea/AuthorOS) is Python** — a useful pattern reference but not directly reusable in a no-Python-runtime shipped app; port the *pattern* (vector index over manuscript chunks + NL query), not the tool.

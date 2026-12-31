<div align="center">

<img src="docs/assets/logo.png" alt="Closure — Open-Source, Free, Local-First AI Novel-Writing IDE" width="120" />

# Closure

> **"Even if the dawn of tomorrow lies shattered, may you still be crowned sovereign of your own story."**
>
> An open-source, free, local-first AI novel-writing IDE — you direct the story; AI checks canon, drafts prose, and audits every chapter.

[中文](README.md)

[![Version](https://img.shields.io/badge/version-v0.5.4-2ea44f.svg)](https://github.com/AoharuCat/Closure/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Fork](https://img.shields.io/badge/forked%20from-OrisonSpace-orange.svg)](https://github.com/LumenStorm/OrisonSpace)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20(Exp)%20%7C%20Linux%20(Exp)-lightgrey.svg)
![Electron](https://img.shields.io/badge/Electron-45.8.2-47848F.svg)

[**🌐 Official Website**](https://aoharucat.github.io/Closure/en/) · [**📖 Online Docs**](https://aoharucat.github.io/Closure/en/guide/) · [**⬇ Install Guide**](https://aoharucat.github.io/Closure/en/guide/install/) · [**❓ FAQ**](https://aoharucat.github.io/Closure/en/guide/faq/) · [📦 GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest) · [📋 Changelog](CHANGELOG.md)

![Visitor count](https://count.getloli.com/@Closure?theme=booru-lewd&padding=7&offset=0&align=top&scale=1.5&pixelated=1&darkmode=auto)

</div>

---

> 📌 **This is Closure** — a free, open-source, local-first AI novel-writing IDE evolved from [OrisonSpace](https://github.com/LumenStorm/OrisonSpace) (Apache-2.0). Your manuscript always stays on your own hard drive as plain Markdown/YAML files backed by local Git — no cloud lock-in, no subscription tiers, no word-count fees. **You steer vision and taste as director; AI tracks canon, prevents plot holes, drafts scenes, and reviews line by line.**
>
> 🚀 **Zero-Key 1-Minute Tour**: Open Closure and click straight into the bundled **`00000` *Magical Girl Rice Shower* offline zero-billing demo novel** — no API key needed to explore the structure outline, character graph, fantasy map, style cards, and full desktop workbench.
>
> Closure as a whole is released under **[AGPL-3.0-or-later](LICENSE)**; code derived from OrisonSpace retains [Apache-2.0](LICENSES/Apache-2.0.txt). For full attribution and provenance, see [NOTICE](NOTICE) and [OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md).

> [!WARNING]
> **v0.5.x Experimental Notice (Current: `v0.5.4`)**: Closure is iterating rapidly, and many capabilities have not yet endured large-scale, real-world long-serial testing — you may encounter unexpected bugs. Please feel free to open a **[GitHub Issue](https://github.com/AoharuCat/Closure/issues)** with reproduction steps, and focused **Pull Requests** against the `dev` branch are warmly welcome (see [CONTRIBUTING.md](CONTRIBUTING.md) for single-repo collaboration notes).

---

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/overview-setup-0.5.webp" alt="Project Setup Deck: All-Ages, Dual-Track R18 Side-Stories, and Native R18 modes with POV & volume planning" />
      <br />
      <sub><b>Project Setup Deck</b> · Pick content mode (All-Ages / Dual-Track Extras / Native R18), POV rules, and volume plan at kickoff</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/tavern-dual-track-0.5.webp" alt="BYO SillyTavern compat sandbox & physical All-Ages / R18 dual-track isolation" />
      <br />
      <sub><b>SillyTavern Compat × All-Ages / R18 Split</b> · Run your own presets in an isolated sandbox with mainline and side-stories kept cleanly apart</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/genre-guardrails-0.5.webp" alt="Genre promise matrix & six continuity guardrails" />
      <br />
      <sub><b>Continuity Guardrails</b> · Lock in hard world rules and story promises early so mid-book pacing and casts stay solid</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/persona-studio-0.5.webp" alt="Companion persona studio with zero-bleed prose isolation" />
      <br />
      <sub><b>Companion Personas</b> · Four lively partners to brainstorm with — zero chat voice ever leaks into your novel prose</sub>
    </td>
  </tr>
</table>

---

## Finish a Chapter in 5 Clear Steps

Every step from kickoff to final sign-off is inspectable and reversible — no blind prompt roulette:

1. **Set the Rules at Kickoff** — Choose your content mode (All-Ages / Dual-Track R18 Extras / Native R18), POV perspective, world laws, and six continuity guardrails. A local Git history initializes automatically so nothing is ever lost.
2. **Precheck & Lock Out Spoilers** — Beats pass an 11-dimension conflict check first (time elapsed, locations, injuries, inventory, and who knows what). The right-hand reference drawer locks to prior chapters only, keeping AI from spoiling twists or writing omnisciently.
3. **Draft in Two Phases** — The writer first lists any context gaps, verifies them against your local story graph, and then drafts the chapter — optionally paired with 60 white-box style cards, your own SillyTavern presets, or anti-refusal direct fallback.
4. **Zero-Cost Local De-Slop & Word-Level Diffs** — Runs local quote-masked de-slop checks (protecting character dialogue tics and proper nouns) plus a cross-chapter repetition radar before an 8-dimension citation-backed review. Approve edits word by word or revert in one click.
5. **Auto-Sync Your World Ledger** — Every finalized chapter updates events, character states, and foreshadowing automatically. Change any earlier canon entry later and Closure immediately flags every downstream chapter affected.

## Who It's For

Four core groups sit side by side in the first tier, alongside any novelist who values rigorous continuity and local data ownership:

- **Serialized Web-Fiction Authors** — Built to survive daily updates and the 300,000-word cold-start grind with automatic continuity tracking, secret-identity leak locks, anti-collapse guardrails, white-box style cards, and surgical polish for public platform reviews.
- **Fanfic & Light-Novel Creators** — Import source canon for book teardown, check official lore with keyless wiki search to catch contradictions, control character voice and alias awareness, and follow our ongoing dedicated fanfic anti-OOC pipeline.
- **SillyTavern Power Users Tired of Messy Long-Form Chats** — Bring your own SillyTavern presets, regexes, and extension scripts into a sandboxed runtime, while gaining million-word chapter skeletons, story timelines, spoiler locking, and physical All-Ages / R18 isolation.
- **Zero-Training Creators with a Reader's Eye** — You have a story to tell; even without formal writing training or calling yourself a seasoned novelist yet, knowing what reads well and steering as director lets you bypass the grueling apprenticeship and put chapters on the page.

> **Explicitly not served**: Content farms hoping to type one sentence and mass-produce entire books with zero care for prose quality.

---

## Four Flagship Capabilities

### 01. Million-Word Continuity & Leak Prevention: Edit One Rule, Flag Every Impacted Chapter

Ground long-form stability in reliable local ledgers instead of hoping an AI chat window remembers chapter 12:

- **Dual Ledgers & Prior-Chapter Spoiler-Lock** — Tracks *Objective Factual Truth* separately from *What the Reader Knows Right Now* (their gap is your live foreshadowing inventory). Writing chapter `k` exposes prior chapters only (`k-1` + `H/T/POV` gating), paired with multi-alias awareness whitelists and power-suppression arcs so identities and sealed abilities never slip early.
- **Edit Upstream, Spot Every Ripple Downstream** — Backed by the built-in story graph and dependency tracker (`world-amender`), changing any earlier lore card or character fate instantly highlights downstream chapters and payoffs that need updates.
- **Zero-Cost Dialogue-Safe De-Slop, Authorial Soul Engine & Crash Recovery** — Ships `@closure/native-core` (Rust napi-rs) accelerated de-slop linting (`llmlint` 3-layer quote masking protecting dialogue and canon names) and a `<30ms` repetition radar, paired with a 3-track emotion timeline and author emotion pulse, freshness/depiction exposure ledger, taste/anti-taste learning, and independent L1–L4 / L5 macro review center; backed by v2 `canon/*.yaml` shards, unified `workspace.sqlite`, 2-phase async page switching, crash-recoverable runs (`Pi Durable 1.11.0`), lossless chat memory (`LCM`), and a fail-closed OS-keychain vault (`StrictSecretVault`).

> 🔗 [Writing & Review Workflow](https://aoharucat.github.io/Closure/en/guide/writing-workflow/) · [Architecture Docs](docs/architecture/README.md)

### 02. BYO SillyTavern Compat Sandbox × Physical All-Ages / R18 Dual-Track Isolation

Adult fiction shouldn't lose tense scenes to blanket filters — and you shouldn't have to pick between great SillyTavern presets and million-word continuity:

- **All-Ages Default Anti-Refusal Fallback** — When sharp suspense, fierce conflict, or intense emotional scenes trigger false-positive refusals, the All-Ages track defaults to seamlessly routing to an uncensored direct model (`tagged-direct`). Built-in **TVD (Test-Verification-Driven Enhanced Generation)** remains available as an advanced optional strict verification mode whenever needed.
- **Sandboxed BYO SillyTavern Presets & Scripts** — Import and reuse global cross-project SillyTavern presets, regex rules, and extension scripts inside an isolated sandbox (`tavern-compat` / `QuickJS-NG`) with single-source dry-run preview, a 75/25 smart-adapt workbench, and 8-marker context bridging — **zero bundled third-party presets or jailbreak assets**. Main-process blind credential injection shields your keys, ACP/CLI L1+L2 bridging works seamlessly, and RP chat tics are stripped before hitting prose.
- **One-Book Dual-Track Isolation & Leak-Proof Export** — Start with *"Public Mainline + R18 Unrestricted Side-Stories"*: extras read mainline canon one-way while physically blocking adult facts and intimacy states from leaking back. Exporting public chapters strips all extras automatically, with `Audit-Rescue` micro-surgery for platform moderation snags.

> ⚠️ **Local Content & Compliance Notice**: Closure stores 100% of drafts as plain local files and bundles zero adult or jailbreak presets. When enabling R18 / Dual-Track modes or importing your own SillyTavern assets, comply with applicable local laws and policies.
>
> 🔗 [Official Guide: Guardrails & Dual-Track](https://aoharucat.github.io/Closure/en/guide/guardrails-and-dual-track/) · [Repo Guide (ZH)](docs/guides/长篇防写崩与双轨创作指南.md)

### 03. Test Wild Plot Ideas Safely Without Touching Your Mainline Draft

Want to explore alternate directions without wrecking finished chapters? Spin up isolated sandboxes:

- **True Multi-Open Deep Creation & Co-Reading Tabs** — Run multiple Deep Inquiry and Deep Reading sessions side by side across tabs without blocking project switches or background progress; Deep Reading adds chat-first tools and an any-file picker/inbox.
- **Independent Shadow Git Branches + One-Click 3-Way Merge** — Every Deep Creation run experiments on its own isolated shadow Git branch (up to 3 concurrent slots per book). Merge winners cleanly back via structured 3-way merge or discard experiments anytime with zero mainline mess — paired with the **Opening Arena** multi-draft showdown.
- **19 Proactive Lifecycle Skills + Custom Extensions** — Ships 19 specialized skills across kickoff, book teardown, outlining, prose craft, foreshadowing, revision, and canon checks that activate automatically by context, extensible under `.closure/skills/`.

> 🔗 [Official Guide: Timeline & Shadow Branching](https://aoharucat.github.io/Closure/en/guide/timeline/) · [Repo Guide (ZH)](docs/guides/时间线指南.md)

### 04. Multi-Channel Direct Connect (incl. Keyless Google Antigravity) × Slim Local AI Stack

Plug into flagship cloud models effortlessly while keeping local AI light enough for everyday desktops across 1,000-chapter books:

- **Unified `sqlite-vec` + Idle Auto-Unload Saves RAM** — Embedded SQLite (`better-sqlite3` FTS5 + `sqlite-vec`) delivers 4-way hybrid retrieval with zero external database servers and periodic cache shrinking. Local `EmbeddingGemma 2`, `GTE` reranking, `H2O-Lightning-4B`, and compute workers **automatically unload after 5–10 idle minutes**.
- **Full-Channel Connect + Isolated AGY Custom Writing Agent** — Supports **Google Antigravity CLI (`agy`) keyless isolated writing agent** (zero pollution of global host CLI config, sandboxed tool bridge out of the box), native ChatGPT sign-in, `Claude Agent SDK 0.3.358`, OpenAI / Anthropic / Gemini / OpenRouter / DeepSeek APIs, manual custom model ID entry (no `/models` endpoint required), local Ollama, local-only model groups with project-level local-only enforcement, and a 3-tier request timeout policy. The `Full` build pre-bundles `EmbeddingGemma 2`, the `GTE` reranker, and the `llama.cpp` runtime, while offline `MinerU` PDF parsing and local `Whisper` transcription can be added in-app in one click or imported locally.

> ⚠️ **Account-Channel Transparency Notice**: Direct account-based CLI or personal-subscription channels (such as Google Antigravity CLI) may fall into upstream Terms-of-Service (ToS) gray areas and experience policy fluctuations. For commercial work or strict stability, prefer official API keys or Google Vertex AI.
>
> 🔗 [Official Guide: Model Connections & Local Engines](https://aoharucat.github.io/Closure/en/guide/models/) · [Edition Picker](https://aoharucat.github.io/Closure/en/guide/install/)

---

## Optional Workbenches on Demand

Everything outside the core chapter loop stays out of your way until you open it:

| Workbench / Capability | What It Solves |
| :--- | :--- |
| **Writing Workspace & Workbench Fusion** | Live chapter-chain progress, mid-run steering directives, single/batch autonomy controls, default-quiet 5-signal review tray, Director Reference panel, auto-jump on drafting, and distraction-free writing. |
| **Structure Page & World Sandbox** | Four-tab StructurePage (Narrative Flow, Emotion & Info Flow, Story Timeline, Foreshadowing & Arcs, with unified promises and chapter POV audit), lockstep causal skeleton, and a full-screen World Sandbox with upstream ripple markers. |
| **Fantasy Maps & Character Graph v2** | Six-tier `World Atlas` modeling (*World → Room*) with zero-LLM hydrology/regions linked to canon cards; rebuilt Character Graph v2 and time-filtered custom calendars. |
| **Home Global Hub & White-Box Style Studio** | Access global Materials, Deconstruction, and Craft from home; 60 editable five-stage style cards, 20 clean-room playbooks, Character Design Pipeline, Style Exemplar Extraction v2, 9 chapter-title presets, and **39 × 10 = 390 `craft-kb` guides**. |
| **Ultra-Long Teardown & Keyless Research** | Supports 3M+ character batched book teardown (GB18030, AI chapter regex, arc reviews) and PDF/Word/EPUB/audio/video import (offline `MinerU` / `Whisper`); 6 keyless search engines + 7 wiki presets. |
| **Visual Studio (`2.0.10`)** | Streamlined 3-tab workflow with multi-tab parallel generation for multi-era portraits, spoiler-gated scene CGs, inline art & covers, vision-model curation, and NovelAI `stopAnlas` hard-stop. |
| **Companion Personas & Cloud Sync** | Four built-in co-creation partners plus custom library isolated from novel prose; optional S3-compatible (R2 / MinIO / OSS) and Git / GitHub private repo cross-device sync and snapshots. |
| **10-Language UI & Safety Hardening** | Full 10-language LTR UI (core + lazy-loaded shards), `00000` offline demo book, recycle-bin-first safe delete coordinator (no silent recursive deletes), and opt-in diagnostics controls. |

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/structure-page.webp" alt="Structure page: causal skeleton and chapter cards moving in lockstep" />
      <br />
      <sub><b>Structure & Pacing Cockpit</b> · Causal threads and volume cards sync in real time to trace foreshadowing and ripples</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/research-hub-0.5.webp" alt="Web research and offline document parsing hub" />
      <br />
      <sub><b>Teardown & Research Hub</b> · Keyless wiki search, source-tier grading, and offline MinerU PDF parsing</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>Expand: Comparison vs. Mainstream Tools & Open-Source Pioneer Evolution</b></summary>

#### 1. Horizontal Comparison vs. Four Mainstream Writing Categories

| Dimension | Western AI Suites<br>(`NovelCrafter` / `Sudowrite`) | Commercial Web-Novel SaaS<br>(`Wawa` / `Biling` / `Caiyun` / `Xinghuo`) | Chat Frontends / Generic Editors<br>(`SillyTavern` / `Scrivener`+`Cursor`) | Open-Source Auto-Book Scripts<br>(`AI_NovelGenerator` / `inkos`) | **Closure `v0.5.4`**<br>(Open-Source Local IDE) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Core Focus** | Cloud English writing suite | Cloud template fast-drafting | Single-turn RP / generic editor | Unattended batch generator | **Human-directed · Million-word IDE** |
| **Continuity & Ledgers** | Static codex, no state machine | Rolling summaries; drifts late | Keyword lorebooks; no timeline | Single-layer JSON summaries | **Embedded SQLite graph + dual ledger (Truth vs. Reader-Known) + ripples** |
| **Spoiler & POV Lock** | Manual progression tracking | No strict chapter POV isolation | No chapter ordinal; leaks early | Frequently omniscient | **Prior-chapter lock (`k-1` + `H/T/POV`) + per-chapter drawer** |
| **Tavern & Guardrails** | English-focused, no serial locks | Opening hooks; weak late locks | Rich presets, no long-book locks | Broad scoring or retry loops | **BYO Tavern sandbox + anti-refusal fallback + optional TVD + 6 guardrails** |
| **Style & Brainstorming** | Generic tone rewrites | Black-box homogenized prompts | Manual single-card presets | Minimal prompts; flat prose | **60 white-box cards + 20 playbooks + 19 skills + shadow Git branches** |
| **De-Slop & Repetition** | Spends extra tokens to rewrite | Heavy stock phrases & tics | Global regex (breaks dialogue) | Naive word lists or none | **Zero-cost `llmlint` (3-layer quote mask) + `<30ms` repetition radar** |
| **Content Modes & R18** | Bound by cloud host policies | **Blanket hard blocks** | No track split; manual export | Extras pollute mainline | **Physical All-Ages / R18 split + leak-proof export + `Audit-Rescue`** |
| **Teardown & Offline** | No teardown; no local PDF | Few templates; no deep parser | No teardown or source checks | Single-book script, no lore check | **Teardown + offline MinerU / auto-unload vectors + keyless search** |
| **Space, Graphs & Art** | Basic cards; external maps | Plain-text outlines | No native outline/map/graph | Plain text or forms | **Lockstep structure + `World Atlas` + graphs + Visual Studio `2.0.10`** |
| **Sovereignty & Cost** | Monthly SaaS (\$4–\$59/mo) + lock-in | **Subs + credit packs + cloud** | Free local, external API cost | Free local, flagship burn | **100% local plain files + multi-channel (incl. AGY) + local `H2O-4B`** |

#### 2. Standing on the Shoulders of Open-Source Pioneers

| Upstream / Reference Pioneer | Strong Foundation Provided | Original Scope Boundary | Closure Domain Evolution |
| :--- | :--- | :--- | :--- |
| **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)**<br>(Apache-2.0, direct fork base) | Local-first Electron + TipTap editor, folder workspaces & `isomorphic-git` snapshots | General document helper; no story-time, POV locks, or dual ledgers | Evolved into a **36-agent workbench**: embedded `sqlite-vec` graph, dual ledgers, World Sim V2, spoiler lock, BYO Tavern sandbox, 19 skills, 60 style cards, 10-language UI & research hub |
| **[llmlint](https://github.com/notnotype/llmlint) + `story-deslop`**<br>(AGPL-3.0 / MIT) | Fast zero-network static lint framework and syntax handlers | Full-text scans **mangle dialogue tics & proper nouns**; lacks web-novel clichés | **Non-invasive 3-layer quote-mask wrapper**: stripped network hooks; narration/dialogue/thought zero-offset masking, canon-name exemption, 4 MIT lists, 12 cliché families & **`<30ms` radar** |
| **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**<br>(GPL-3.0) | Mature anime tag autocomplete, weight composer & parameter UI | Disconnected from novel canon, eras, and spoiler gates | Rebuilt as **Visual Studio `2.0.10`** (3-tab + multi-tab parallel + `packages/novelai-core` offline dictionary) for multi-era portraits, spoiler-gated CGs, covers & vision curation |
| **[NeuroBook](https://github.com/notnotype/neuro-book) / `NovWr`**<br>(Open-source peers) | World-state slices, planned/factual promise duality, continuation receipts & alias ideas | Stopped at partial review or single-step continuation | Delivered **11-dim beat precheck → two-phase draft → 8-dim cited audit → word-level LCS revision → 15-target parity** & prior-chapter spoiler-lock drawer |
| **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent) / [LangGraph](https://github.com/langchain-ai/langgraph) / [Strands](https://github.com/strands-agents/harness-sdk) / [Pi](https://github.com/earendil-works/pi)** | Deep inquiry graphs, checkpointers, sub-agent isolation & durable execution | General dev SDKs without canon arbitration or persona bleed guards | `Pi Durable 1.11.0` crash recovery & multi-open creation (up to 3 shadow Git branches + 3-way merge); **Dual-Stage Purifier** ensures **0 bytes of persona bleed** into prose |
| **[SearchBoost](https://github.com/Mr-remon219/search-boost) + [lossless-claw](https://github.com/Martian-Engineering/lossless-claw) + [Azgaar](https://github.com/Azgaar/Fantasy-Map-Generator)** | Keyless search fusion, lossless compaction DAG & river/terrain algorithms | No canon source grading or contradiction check; maps unlinked to lore | Added **7 wiki presets + source tiers + conflict bounce-back** & offline **MinerU PDF**; lossless SQLite memory; maps bidirectionally anchored to canon cards |

</details>

---

## Download, Edition Picker & 3-Step Quickstart

Grab installers from **[GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest)** or follow the **[Official Install Guide](https://aoharucat.github.io/Closure/en/guide/install/)**. All editions share 100% identical UI and features; Windows highlights **`Full` (offline turnkey)** and **`Lite` (compact auto-updating)** side by side:

| Edition / Platform | Release Artifact Filename | Best For & Bundled Contents |
| :--- | :--- | :--- |
| **Windows `Full` (Offline Turnkey)** | `Closure-Full-Setup-0.5.4.exe` (x64)<br>*(Split `.7z.001/.002` or standalone extension pack provided with SHA-256 if over GitHub's 2 GiB cap)* | **Offline/low-bandwidth & turnkey local semantic-retrieval users.** Pre-bundles `EmbeddingGemma 2` embeddings, `GTE` reranker & `llama.cpp` runtime (5–10 min idle unload); offline `MinerU` PDF parsing and local `Whisper` transcription support one-click in-app install or local import. |
| **Windows `Lite` (Standard Compact)** | `Closure-Setup-0.5.4.exe` (x64)<br>`Closure-Setup-0.5.4-win-arm64.exe` (ARM64 Exp) | **Recommended for most Windows users.** Fast download with x64 **in-app auto-updates**; ships the full workbench, Tavern sandbox, graph, style cards, `00000` demo & keyless research. Offline model packs install on demand in *Settings*. |
| **Windows `Portable Lite`** | `Closure-portable-v0.5.4-win-x64.zip` (x64) | **External SSDs, restricted folders & isolated workspaces.** Extract and run; no auto-update (overwrite app folder to upgrade; drafts & settings stay separate). |
| **macOS** (Experimental) | `Closure-0.5.4-mac-arm64.dmg` / `.zip` (Apple Silicon)<br>`Closure-0.5.4-mac-x64.dmg` / `.zip` (Intel) | Passes CI suites & Electron first-frame smoke checks; see unsigned launch note below. |
| **Linux** (Experimental) | `Closure-0.5.4-linux-x86_64.AppImage` / `Closure-0.5.4-linux-arm64.AppImage`<br>`Closure-0.5.4-linux-amd64.deb` / `Closure-0.5.4-linux-arm64.deb` | Single-file `AppImage` (`chmod +x` and run) and Debian/Ubuntu `.deb` packages for both x64 and ARM64. |

### 3-Step Quickstart

1. **Install & Launch**: Run the installer or extract the portable zip (for split Full archives, download all parts and extract `.001` with 7-Zip / Bandizip / WinRAR). On Windows SmartScreen prompts, click **More info → Run anyway** (unsigned open-source build; verify via `SHA256SUMS.txt`).
2. **Try the `00000` Offline Demo Novel (No API Key)**: Click *Magical Girl Rice Shower* (read-only zero-billing sandbox) on the home screen to explore the structure cockpit, relationship graph, fantasy map, style cards, and 390 built-in craft guides immediately.
3. **Connect an AI Channel & Start Writing**: Open *Settings → Model Connections* for keyless Google Antigravity CLI (`agy`), native ChatGPT sign-in, Claude Agent SDK, OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter APIs, or local Ollama.

> **Platform Notes**: Windows x64 is the primary field-tested platform; CI runs full tests and first-frame smoke checks across all three OSes. On macOS (not yet Apple-notarized), drag `Closure.app` to `/Applications` and right-click **Open**, or run `xattr -cr /Applications/Closure.app`. For `arm64` hardware quirks, open an issue with your OS version and chip model.

---

## Architecture Overview, Public Docs & Repository Structure

| Layer | Core Stack |
| :--- | :--- |
| **Shell & Security** | Electron `45.8.2` · Node.js `>=24.24.0 <25` LTS · Multi-process isolation · Fail-closed `StrictSecretVault` |
| **UI & Visualization** | React 19 · TypeScript · Fluent UI 9 · Zustand · TipTap · Cytoscape / `World Atlas` · Visual Studio `2.0.10` · 10-lang LTR i18n |
| **Orchestration & Sandbox** | `Pi Durable 1.11.0` · **36-agent** narrative engine · 19 proactive skills · BYO Tavern sandbox (`QuickJS-NG`) · `lossless-claw` (`LCM`) |
| **Storage, Retrieval & Native** | `canon/*.yaml` v2 shards + `isomorphic-git` (shadow merge) · unified `workspace.sqlite` (`better-sqlite3` FTS5 + `sqlite-vec`) · `@closure/native-core` (Rust napi-rs) · local `EmbeddingGemma 2` / `GTE` |
| **Models & Offline Stack** | **Google Antigravity CLI (`agy` isolated agent)** · ChatGPT / `Claude Agent SDK 0.3.358` · major APIs · `llama.cpp` (`H2O-Lightning-4B`) · `MinerU` / `Whisper` / `SearchBoost` |
| **Engineering Gates** | `pnpm 12.30.1` monorepo · Turborepo · electron-vite · Vitest · Playwright E2E · Biome · ESLint · dependency-cruiser |

**Public Architecture & Engineering Contracts**: Browse module boundaries and runtime invariants directly inside the repo:
- **[docs/architecture/README.md](docs/architecture/README.md)** — Central architecture & contract index (L2 module profiles + security/storage/loop/UI/i18n contracts)
- **[docs/architecture/architecture-map.md](docs/architecture/architecture-map.md)** — L1 architecture map: 18 functional domains and change-impact matrix (T1–T7)
- **[docs/architecture/code-standards.md](docs/architecture/code-standards.md)** — 7-pillar code standards and 22 AST guardrail rules

#### Overall Architecture (Source: [closure-architecture.json](docs/diagrams/closure-architecture.json))

![Overall architecture](docs/assets/closure-architecture.webp)

In a local clone, open `docs/diagrams/*.html` offline in any browser for interactive zoom and dual light/dark themes.

<details>
<summary><b>Expand: Write-Chapter Loop & Two-Layer Review Funnel Diagrams</b></summary>

#### Write-Chapter, Dual-Track Isolation & Anti-Refusal Pipeline (Source: [write-chapter-chain.json](docs/diagrams/write-chapter-chain.json))

![Write-chapter chain](docs/assets/write-chapter-chain.webp)

Companion intent passes through the dual-stage purifier before the 11-dimension beat precheck → prior-chapter spoiler-lock and per-track context assembly → two-phase verified drafting (All-Ages anti-refusal direct fallback, R18 BYO Tavern sandbox, optional TVD strict mode) → human checkpoint sign-off, cited review, word-level revision, and dual-ledger sync.

#### Two-Layer Review Funnel & Micro-Surgical Rescue (Source: [review-funnel.json](docs/diagrams/review-funnel.json))

![Review funnel](docs/assets/review-funnel.webp)

Layer 1 runs zero-token local 3-layer quote-masked `llmlint` + `<30ms` repetition radar, routing clean drafts straight through. Flagged drafts enter Layer 2's 8-dimension verbatim-cited review against the `k-1` baseline, producing tiered word-level diffs with `Audit-Rescue` micro-surgery and automatic R18 extra exclusion on public export.

</details>

```text
apps/desktop/
  agent/              — @closure/desktop-agent (36 agents, 19 skills, write/review/teardown/WorldSim chains, masked llmlint)
  client/shell/       — @closure/desktop-shell (Electron 45.8.2 main, sharded storage/Git/shadow branches, SQLite graph, Pi 1.11.0, Tavern sandbox, CLI bridges)
  client/ui/          — @closure/desktop-ui (React 19 renderer, Writing/4-tab Structure/World Sandbox/Graph v2, multi-open creation & Visual Studio 2.0.10)
  e2e/                — @closure/desktop-e2e (Playwright end-to-end suite)
apps/diagnostics-worker/ — Optional self-hostable anonymous diagnostics receiver reference
packages/
  creative-domains/   — Shared creative-subdomain logic and rule orchestration
  media-research/     — Document parsing, web research, and multimodal ingestion
  model-protocols/    — Multi-channel adapters, tiered routing, Tavern bridge & circuit breakers
  native-core/        — @closure/native-core (Rust napi-rs lint, plagiarism & vector kernels)
  novelai-core/       — Visual Studio 2.0.10 core & self-contained offline tag dictionary build
  pi-runtime-host/    — Pi 1.11.0 runtime host integration layer
  shared-contracts/   — Cross-process Zod schemas, narrative state machines, guardrails & style-card schemas
  shell-core/         — Desktop shell core primitives
  storage-engine/     — v2 canon/*.yaml shards and unified workspace.sqlite storage engine
  story-sync/         — 5-category world-event extraction, dual-ledger reduction & canon patching
docs/
  architecture/       — Public architecture map, engineering standards & domain contracts (see docs/architecture/README.md)
  assets/             — Documentation & UI showcase visual assets (see docs/assets/README.md)
  diagrams/           — Structured diagram definitions (.json) & offline interactive HTML viewers (.html)
  guides/             — Repository user guides on quickstart, guardrails/dual-track & timeline versioning
LICENSES/             — Full third-party license texts, font notices & reference-project provenance ledgers
```

**Documentation & Guides**: [Website](https://aoharucat.github.io/Closure/en/) · [Online Guide](https://aoharucat.github.io/Closure/en/guide/) · [FAQ](https://aoharucat.github.io/Closure/en/guide/faq/) · [Install & Models](https://aoharucat.github.io/Closure/en/guide/install/) ([Quickstart](https://aoharucat.github.io/Closure/en/guide/quick-start/) · [Models](https://aoharucat.github.io/Closure/en/guide/models/) · [Repo ZH](docs/guides/快速上手与安装指南.md)) · [Guardrails & Dual-Track (ZH)](docs/guides/长篇防写崩与双轨创作指南.md) · [Timeline (ZH)](docs/guides/时间线指南.md) · [Developer Portal](https://aoharucat.github.io/Closure/en/developers/) ([Setup](https://aoharucat.github.io/Closure/en/developers/setup/) · [Architecture](https://aoharucat.github.io/Closure/en/developers/architecture/) · [Build & Test](https://aoharucat.github.io/Closure/en/developers/build-and-test/) · [Contributing](https://aoharucat.github.io/Closure/en/developers/contributing/)) · [CHANGELOG](CHANGELOG.md)

---

## Why Build Closure & Where the Name Comes From

**Our stance up front: creative writing is, and remains, human work.**

First and foremost, we hold deep respect for ordinary human writers who build their craft word by word by hand. The literary sensibility, ear for rhythm, and handmade works forged over years of dedication remain the richest treasure and aesthetic bedrock of storytelling; we never diminish their contribution or value. At the same time, we hold a hard line: feeding a one-sentence prompt into a machine to churn out hollow, mass-produced books builds nothing of worth. We refuse to build a content mill, and we explicitly do not serve people looking for that shortcut.

Yet the reality facing writers today is unmistakable. The serialized web-fiction market keeps tightening on newcomers: channels that once let authors publish live with reader feedback have narrowed, and many beginners now have to finish an entire book before earning a contract — even "semi-serialized" debuts often demand grinding through 300,000 words alone first. That solitary stretch burns through countless vivid ideas before they ever see daylight.

Closed-source commercial writing platforms profit directly from that anxiety — locking writers into opaque built-in AI APIs, layered subscriptions, word-count packs, and steep fees, keeping manuscripts hostage in the cloud while cutting off tense scenes with blanket moderation filters. **Closure breaks cleanly from that model.** Under AGPL-3.0, Closure is 100% open source, free, and local-first: zero memberships, zero word-count tolls, zero API markups. Your manuscripts stay as plain text on your own disk, and full sovereignty over which model, free channel, subscription, or local offline engine you connect belongs solely to you.

Closure is built for everyone carrying a story — **professional novelists, web-fiction authors, and everyday creators without formal training alike**. Our goal is to help you bypass the most passion-draining apprenticeship stretch (drilling rhetoric, tracking million-word continuity, and endless research) and bring your story to life. The true prerequisite is **aesthetic taste**: **you don't have to be a qualified writer yet, as long as you are at least a qualified reader** — able to tell when a scene rings true, when a character feels alive, and what to keep or cut. You hold the steering wheel as director; Closure handles research, drafting, craft, and self-audit.

Three stubborn failures drove this architecture: 1) **Most AI tools still "generate slop first, patch later"** (in surveys, 67% of writers avoid AI because *"fixing AI prose takes more effort than writing it from scratch"*); 2) **Mid-book collapse and black-box roulette** (past 300,000 words, casts forget canon, narration leaks twists, fragile mega-prompts snap on edits, and blanket filters cut off dramatic scenes — problems larger context windows alone cannot fix); and 3) **Fanfic authors still lack a serious lore-faithful workbench**. Closure's answer is direct: **verify narrative state first, then write the prose** — modeling Aristotle's four causes (*material × formal × efficient → final*) across world, structure, desire, and theme, locking literary roles to flagship models with zero silent downgrades, and delegating mechanical checks to free local rules or a 4B model. May you sit at your own disk, among your own words, and be crowned sovereign of your own story.

**Where the Name Comes From**: Closure (可露希尔) is an operator in *Arknights*, the chief engineering lead of Rhodes Island. When we started, we couldn't find a single writing tool friendly to fanfic authors — and we wanted to write *Arknights* fan fiction. Kickoff coincided with the game's seventh anniversary while Closure's banner was live, so naming the project after her felt natural. Dedicated fanfic anti-OOC gatekeeping remains actively advancing on our [roadmap](#roadmap), and we intend to see that founding promise through.

---

## Roadmap

### Delivered (up to `v0.5.4`)

- [x] Writing workspace & Workbench fusion (live progress, mid-run steering, single/batch autonomy, quiet 5-signal review tray, Director Reference panel, distraction-free writing); 4-tab StructurePage, full-screen World Sandbox & Character Graph v2
- [x] Authorial emotion flow & Soul Engine (3-track emotion timeline, key-chapter detection, freshness/depiction exposure ledger, taste/anti-taste learning & independent L1–L4 / L5 macro review center)
- [x] Home Global Hub, 3M+ char batched book teardown, Style Exemplar Extraction v2, Character Design Pipeline, 9 chapter-title presets & app-wide plain-language de-slop cleanup
- [x] Multi-thread plotting, lockstep Structure Cockpit & ripple audits; dual-layer world ledger (Truth vs. Reader-Known) & embedded `sqlite-vec` 4-way hybrid graph
- [x] Six-tier `World Atlas` maps & custom calendar/foreshadowing timeline; 60 white-box five-stage style cards, 8 micro-camera disciplines & 20 playbooks
- [x] Six continuity guardrails, multi-alias whitelists, power-suppression arcs, dual-tier card locks & `k-1` spoiler-lock reference drawer
- [x] Physical All-Ages / R18 dual-track isolation, global SillyTavern presets with dry-run / 75/25 smart-adapt / 8-marker sandbox, public export exclusion, `Audit-Rescue` & All-Ages anti-refusal fallback (with optional **TVD**)
- [x] `@closure/native-core` (Rust napi-rs) accelerated 3-layer quote-masked `llmlint` + `<30ms` repetition radar + 8-dim cited review; offline `MinerU` / `Whisper` + keyless search
- [x] Visual Studio `2.0.10` (3-tab + multi-tab parallel + vision curation + `stopAnlas` hard-stop); four companion personas isolated from prose & optional S3 / Git cloud sync backup
- [x] True multi-open Deep Creation & chat-first Deep Reading with any-file inbox, shadow Git branch 3-way merge & 19 proactive skills; manual custom model IDs, local-only model groups & project-level local-only enforcement, 3-tier timeouts, isolated AGY agent & cross-platform builds
- [x] 10-language LTR UI (core + lazy-loaded shards) & 390 `craft-kb` guides, 2-phase async page switching, v2 `canon/*.yaml` shards & unified `workspace.sqlite`, `00000` demo novel, fail-closed OS-keychain vault & recycle-bin-first delete coordinator

### Planned Next

- [ ] **Dedicated Fanfic Anti-OOC Pipeline** (deep canon anchor alignment, controlled divergence modeling, character voiceprint verification & dynamic OOC audit gates) — a founding goal of Closure, actively advancing
- [ ] **Interactive Browser Takeover & Video Storyboard Multimodal Research** (end-to-end runtime hardening for human-in-the-loop dynamic web capture and shot-by-shot video teardown)
- [ ] **Statistical Style-Fingerprint Learning & Multi-POV Character Voice Contrast**
- [ ] **Community Sharing Ecosystem for Book-Teardown Craft & White-Box Style Presets**
- [ ] **Cross-Branch Parallel Worldline System & Multi-Platform Publishing Export Enhancements**

---

## FAQ

**Q: What is the difference between `Full`, `Lite`, and `Portable Lite`?**
All three Windows builds share 100% identical UI and creative features: pick **Windows `Full`** (`Closure-Full-Setup-0.5.4.exe`, or split `.7z.001/.002` over 2 GiB) for turnkey local semantic retrieval and runtimes (pre-bundling `EmbeddingGemma 2`, the `GTE` reranker, and `llama.cpp`, with offline `MinerU` PDF parsing and local `Whisper` transcription available via one-click in-app install or local import); pick **Windows `Lite`** (`Closure-Setup-0.5.4.exe`) for a compact auto-updating installer where offline model packs download on demand in *Settings*; pick **Windows `Portable Lite`** (`Closure-portable-v0.5.4-win-x64.zip`) for extract-and-run portability on external SSDs. Linux ships `x86_64` / `arm64` `AppImage` and `.deb` packages.

**Q: How can I connect flagship models at low or zero cost?**
Sign in directly through the built-in **Google Antigravity CLI (`agy`) keyless channel** (connecting flagship Gemini models with an isolated local tool bridge), or reuse native ChatGPT sign-in, Claude Agent SDK, OpenRouter, DeepSeek, or local Ollama. Core literary roles stay permanently locked to flagship models while high-frequency checks, grading, and disambiguation run for free on local **`H2O-Lightning-4B`**.

**Q: Are Native R18 or Dual-Track manuscripts private? How are keys and deletions protected?**
**Your creative work never leaves your machine.** All drafts stay as plain local files with no Closure account required. API keys live inside a **fail-closed OS-keychain vault** (Electron `safeStorage`) and never reach the renderer; deletions go through a **recycle-bin-first safe delete coordinator** (no silent `rm -rf`). Automatic crash reports are off by default, minimal anonymous feature counters never send before explicit first-run confirmation, and telemetry strictly excludes prose, outlines, cards, materials, chats, prompts, API keys, and personal paths — with one-click opt-out, local preview/export, and remote deletion anytime.

**Q: Is Closure free and open source?**
Yes — 100% free and open source under [AGPL-3.0-or-later](LICENSE) (OrisonSpace-derived code retains Apache-2.0), with zero memberships or word-count fees. See the **[Official Online FAQ](https://aoharucat.github.io/Closure/en/guide/faq/)**.

---

## Open-Source Acknowledgements

Complete license texts, pinned commits, and offline credit inventories live in [NOTICE](NOTICE), [LICENSES/OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md), and in-app under *Settings → About → Open-Source Credits*:

### Tier 1: Direct Upstream Base & Embedded / Integrated Components
- **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)** (Apache-2.0, © Saki / LumenStorm) — Closure's direct upstream desktop IDE base, providing the local-first folder workspace, editor shell, and Git timeline foundation.
- **[llmlint](https://github.com/notnotype/llmlint)** (AGPL-3.0-only, © notnotype), **`oh-story-claudecode / story-deslop`** (MIT), and four MIT Chinese anti-slop dictionaries — static prose lint engine foundation (vendored offline without external detectors/telemetry and wrapped with Closure's 3-layer quote masker and fiction rulesets).
- **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)** (GPL-3.0-only, © LBEILC) and **[DanbooruSearchOnline](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline)** (GPL-3.0) — Visual Studio `2.0.10` asset workbench and offline tag dictionary base.
- **[Pi Runtime](https://github.com/earendil-works/pi)** (MIT, © Mario Zechner), **[lossless-claw](https://github.com/Martian-Engineering/lossless-claw)** (MIT, © Josh Lehman / Martian Engineering), and **[SearchBoost](https://github.com/Mr-remon219/search-boost)** (MIT, © Mr-remon219) — durable agent execution runtime, lossless context compaction DAG, and multi-engine search protocol adaptations.
- **Local Retrieval, Parsing & Typography**: **[MinerU](https://github.com/opendatalab/MinerU)**, **sqlite-vec**, **[OpenCC.js](https://github.com/nk2028/opencc-js)** (MIT & Apache-2.0), **llama.cpp**, and bundled open-source fonts **Google Sans**, **Noto Sans SC**, and **Google Sans Code** (SIL OFL 1.1).
- **Third-Party Character Artwork Notice**: Optional *Arknights* "Closure" character illustrations are © Hypergryph (Shanghai Hypergryph Network Technology Co., Ltd.), included solely as non-commercial fan-tribute decoration outside this repository's open-source licenses, and can be hidden anytime in *Settings → Appearance → Show character art* (see [docs/assets/README.md](docs/assets/README.md) and [NOTICE](NOTICE)).

### Tier 2: Clean-Room Architectural & Algorithmic Inspirations (see [SOURCES.json](LICENSES/reference-projects/SOURCES.json))
- **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent)** (Apache-2.0) — architectural inspiration for deep-inquiry graphs, parallel card dispatch, and page-indexed source verification (independently reimplemented in clean-room TypeScript).
- **[NeuroBook](https://github.com/notnotype/neuro-book)** (AGPL-3.0) & **[Hurricane0698/novelwriter](https://github.com/Hurricane0698/novelwriter)** — design inspiration for world-state slicing, planned/factual promise duality, layered chapter briefs, and continuation context receipts.
- **[LangGraph](https://github.com/langchain-ai/langgraph)** (MIT), **[Strands Agents](https://github.com/strands-agents/harness-sdk)** (Apache-2.0), & **[OpenAI Agents SDK](https://github.com/openai/openai-agents-python)** (MIT) — architectural patterns for human-in-the-loop checkpointers, `agents-as-tools` sub-agent context isolation, and per-node approval gating.
- **[Azgaar's Fantasy Map Generator](https://github.com/Azgaar/Fantasy-Map-Generator)** (MIT) & **[dagrejs/graphlib](https://github.com/dagrejs/graphlib)** (MIT) — algorithmic references for downslope river generation and bounded shortest-path relaxation routing in `World Atlas`.

### Community Thanks

Special thanks to the sincere, friendly, united, and professional [Linux DO community](https://linux.do) — I learned so much about AI engineering and creative workflows there.

> Linux DO — Learn AI at L-Station

---

## License, Community & Contributing

- **License**: Released under **[AGPL-3.0-or-later](LICENSE)**; code derived from OrisonSpace retains [Apache-2.0](LICENSES/Apache-2.0.txt). See [NOTICE](NOTICE).
- **Community**: QQ Group **`1106823246`** · [LinuxDO](https://linux.do/) · [GitHub Issues](https://github.com/AoharuCat/Closure/issues) · Private security disclosure via [SECURITY.md](SECURITY.md).
- **Single Public Repository (`AoharuCat/Closure`)**: `main` tracks stable releases and `dev` hosts active development. Because Closure is iterating quickly, bug-repro Issues and focused Pull Requests against `dev` are warmly welcome! Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/architecture/README.md](docs/architecture/README.md) before diving in.
- **Prerequisites**: Node.js **`>=24.24.0 <25`** (Node 24 LTS) and `pnpm >=12.0.0` (run `corepack enable` to match `pnpm@12.30.1`).

```bash
pnpm install                     # install workspace dependencies
pnpm dev                         # start the Electron desktop IDE with hot reload
pnpm test                        # run unit & integration test suites
pnpm typecheck                   # run TypeScript checks across the monorepo
pnpm format:check                # Biome formatting check only (zero overlap with ESLint)
pnpm lint                        # ESLint rules + dependency-cruiser architecture & security boundaries
pnpm check:standards             # 22 AST rules, 10-language parity & docs hygiene gates
node scripts/check-sanitized.mjs # public-repo zero-privacy & zero-local-path scan
pnpm credits:check               # verify third-party licenses & credits inventory
```

> **Note on `better-sqlite3`**: Closure `v0.5.4` uses **`better-sqlite3` 13 with N-API prebuilt binaries**, sharing one ABI across Node 24 and Electron `45.8.2` — dual-ABI rebuilding is normally unnecessary. Run `pnpm rebuild -r better-sqlite3` only if switching OS/architecture or restoring a cache without extracted `.node` binaries.

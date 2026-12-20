# Research: Per-Novel KB Structure — Structured yet Free

- **Query**: How to structure a per-novel knowledge base (offline-first AI novel-writing tool, Closure) that is structured enough for retrieval + consistency-checking + reliable LLM querying, BUT flexible enough that any author can invent arbitrary original world concepts (structured + leave-free-space).
- **Scope**: external (product / KB-design web research)
- **Date**: 2026-07-22
- **Method**: 7 serial anysearch queries + URL extraction. Tools surveyed: World Anvil, Campfire, LegendKeeper, Obsidian+Dataview, SillyTavern, NovelCrafter, Sudowrite, NovelAI, Notion, plus SQLite data-modeling benchmarks/projects.

---

## 1. Patterns Extracted (grouped by tool / category)

### 1A. Dedicated worldbuilding tools

**World Anvil — typed article templates + layered extension mechanisms**
- 28 fixed **article templates** (entity types): Character, Organization, Location, Species, Language, Plot, Document, Prose, etc. Each has tailored prompts + pre-defined relationship fields. Template-based typing on links: a "Leader" field only accepts Character articles.
  - Source: https://www.worldanvil.com/learn/article-guides/article-templates
- **Custom Article Templates** (Grandmaster+): derive from a parent template, can add default content/headers/CSS/tags and reorder layout — BUT **"will not let you create new text fields"** via the simple mode. True new-field creation is split across three mechanisms:
  1. **Custom sidebar fields** (per-template extra fields in the side panel).
  2. **Custom Statblock Templates** with a "Parts Configuration Mode" that lets the user **add new fillable fields** (YAML driver import supported) — this is the real custom-field engine.
  3. **Advanced templates (TWIG/HTML) + JSON data array** for arbitrary structured data attached to an article.
  - Sources: https://www.worldanvil.com/learn/article-guides/custom-templates , https://blog.worldanvil.com/worldanvil/dev-news/custom-article-templates-what-are-they-and-how-can-they-help-you-create-a-truly-unique-world-and-articles/ , https://www.worldanvil.com/learn/rpg/custom-blocks
- Classification = **tags** (free) + **article trees / plot trees / family trees / diplomacy webs** (auto-generated relationship graphs). Maps module = uploaded image + typed markers (pin/label/line/circle/polygon) + layers + marker groups; markers link to articles **or to other maps** (nested). Source: https://www.worldanvil.com/learn/map-making/maps
- **Takeaway**: heavily typed core (28 templates) with *fragmented* extension mechanisms; new fields are possible but gated behind statblocks/sidebar/JSON. Tension between strong template guidance and openness is real.

**Campfire Writing — module-per-concept + uniform "panel" extension**
- 18 **modules** (Character, Location, Map, Culture, Language, Religion, Philosophy, Magic, Item, Species, **Systems**, Plot, …). Each module is built on movable/resizable/modifiable **panels** — a uniform extension substrate (a panel can hold image/history/stats-table/custom content).
  - Source: https://campfirewriting.com/worldbuilding-tools
- **Maps Module**: custom **pins** that link to any story element (even other maps), **zones** (area covers, region linkage), **layers** (perspectives), nested notes, measuring tools (imperial/metric/custom units), journey tracking.
  - Source: https://campfirewriting.com/interactive-maps
- **Systems Module** = arrange any grouping of elements in a **flowchart** and define how systems/groups/scenes/plot beats work — the explicit "arbitrary graph / original concept" escape hatch.
- **Takeaway**: a fixed menu of typed modules BUT a uniform panel substrate + a freeform Systems flowchart module for anything uncaged. Concept of "module = typed surface; panel = open content."

**LegendKeeper — freeform wiki + nested maps (the most "free" of the three)**
- Wiki with **infinite page nesting**, rich-text editor (no tedious forms), auto-linking, page templates, **tags + featured images + properties per page**, @-mentions, full-text search, offline support.
  - Source: https://www.legendkeeper.com/features
- **Maps rebuilt (Jan 2026)**: nested maps (world→region→town→dungeon, infinite) = same nesting model as the wiki. Map objects = **pins + regions (polygon fill/stroke/labels, area+perimeter, border-snapping) + paths (roads/rivers/trade routes, zoom-level display, real distance) + labels**. **Every map object is linkable to a wiki page**; zoom-level visibility per object (LOD); calibration (measure a known distance → scale); fantasy navigation (route calc via named paths + travel-speed→duration); map-embed blocks on wiki pages (auto-center on linked pin). **Filter pins by tags; hide pins from players.** Create wiki pages from the map (bidirectional).
  - Sources: https://www.legendkeeper.com/features , https://www.legendkeeper.com/the-new-legendkeeper-map-tool-is-here/
- **Takeaway**: nesting is the universal structuring primitive (pages and maps both nest); map = image + typed geometric objects + LOD + entity-link + tag-filter. Strongest "spatial as first-class, linked to semantic entities" model.

### 1B. AI writing tools — story bible / codex

**SillyTavern World Info — the canonical "entry + trigger + token-budget" retrieval model**
- Entry = **freeform Content text blob + activation metadata** (NOT structured fields). Self-contained content is critical: title/keys/memos are **not** sent to the model, so Content must stand alone.
- Activation types: **Constant** (always inserted, no keyword needed), **Normal/Selective** (needs keyword hits), with **selective logic** (AND/OR/NOT between keygroups), **Vectorized** (semantic match), probability. **Recursive scanning**: entry A's content can trigger entry B's keys (chain activation across recursion depth).
- Budgeting & ordering: per-entry budget + global WI budget %, **scan depth** (N message pairs), **insertion order** (smaller=earlier/background, larger=closer-to-end=more influence), insertion position (before/after character def, before/after Author's Note, @D depth slot). Token budget wins over ordering.
- Context-specific sources: **global / character-bound / persona / chat** lorebooks.
  - Sources: https://docs.sillytavern.app/usage/core-concepts/worldinfo/ , https://github.com/SillyTavern/SillyTavern-Docs/blob/main/Usage/worldinfo.md , https://sillycard.xyz/blog/silly-tavern-lorebook-world-info-guide , https://sillycard.xyz/blog/sillytavern-world-lorebook-logic
- **Takeaway for us**: SillyTavern proves you can get reliable retrieval + context-budgeting from *unstructured* entries by putting all the structure into the **activation/retrieval metadata layer**. A strong counter-pattern to over-structuring content.

**NovelCrafter Codex — closest to our target "typed core + open extension + temporal"**
- **6 fixed Codex Types** (system-set, enum): Characters, Locations, Objects/Items, Lore, Subplot, **Other** (catch-all for corporations/gangs/clans/genre-info).
  - Source: https://www.novelcrafter.com/help/docs/codex/codex-types
- Entry shape: Header (type, name, **tags/labels**, thumbnail, **mentions tracker**) + Contents: Details tab (aliases, description, **custom details**) / Research tab / Tracking tab.
  - Source: https://www.novelcrafter.com/help/docs/codex/anatomy-codex-entry
- **Custom Details** = user-defined fields per entry/type, with explicit kinds: Rich Text, Quick Facts, **Standardized Tags/Dropdowns** (species/status/clan/MBTI), **Codex References** (typed links). "Add the fields you need to each entry." → this is the open-extension mechanism.
  - Source: https://www.novelcrafter.com/features/codex
- **Codex Relations** (Linked/Nested entries): mentioning the parent by name/alias **recursively pulls nested refs** into context (structured analogue of SillyTavern recursion).
- **Progressions / Additions**: **timeline-aware** — details can be assigned to specific timeline points and **overwrite outdated lore** to keep the bible accurate to the current moment. (Directly maps to our "narrative-state graphs.")
- **Per-field AI visibility**: a detail can be flagged "seen by AI" or "not seen by AI." Tags are human-only (NOT sent to AI); to make a fact AI-visible it must go in description/detail.
- **Mentions Tracker**: auto-indexes every mention by name/alias across manuscript; global mapping of appearances; case-sensitive matching optional.
  - Source: https://docs.novelcrafter.com/en/articles/8679451-example-codex-entries (description guidelines)
- **Takeaway**: typed core (6) + custom categories (tag groups) + **custom fields (user-defined, per-field AI-visibility)** + relations (nested recursive context) + progressions (temporal). This is almost exactly our "entry-based + tolerate missing + incremental fill" target.

**Sudowrite Story Bible — layered dependency graph + Braindump seed**
- Layered sequential model: **Braindump → Genre/Style → Synopsis → Characters → Worldbuilding → Outline → Scenes → Prose**. Each section **feeds the next** (Braindump drives Synopsis generation; Synopsis informs Characters; etc.) — an explicit **influence DAG**, not independent tabs.
  - Sources: https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/what-is-story-bible/jmWepHcQdJetNrE991fjJC , https://docs.sudowrite.com/using-sudowrite/1ow1qkGqof9rtcyGnrWUBS/braindump/bgfrku4qGdfbiFH3ar9PE2 , https://sudowrite.com/blog/story-bible-template/
- **Braindump** = freeform seed ("a sentence, a paragraph, a snippet, or any free-form passage"; "put absolutely anything you want") → structured later by AI generation. This is exactly our writing-theory source's "build a rough frame, interior can be empty, fill in as needed."
- Each field has Generate (AI fills) + Rewrite (AI modifies with instructions). Story Bible is persistent across documents.
- **Takeaway**: the *build process* itself is layered and incremental; the schema should support a dependency/influence graph between sections (our compiler layers map onto this).

**NovelAI — clean programmatic lorebook + Staged context assembly**
- Lorebook entry (API): `{ id, text, keys, displayName, enabled, ... }`. **Keys** are case-insensitive; keys wrapped in `/.../` are **regex** (with i/s/m/u flags); `&` = AND of multiple keys; `$` prefix for placeholder keys. **displayName is org-only** (not sent to AI). `alwaysOn` = constant. `hide` = conceal content (for shared scenarios). **Categories** = org containers with their own enabled toggle.
  - Sources: https://docs.novelai.net/en/text/lorebook/ , https://docs.novelai.net/en/scripting/lorebook-api/
- **Context Settings**: everything assembled in **Stages** (from stage 0) by **Insertion Order**; per-section budget/position/trimming. **Context Viewer** shows token breakdown by origin (lore/memory/author's note/story). Memory + Author's Note + Lorebook + Phrase Bias + Banned Tokens all compete for budget.
- **Ephemeral Context**: context entries that are **delayed/timed based on Story Step** → temporal activation (maps to our info-release / narrative-state).
  - Source: https://docs.novelai.net/en/text/editor/advancedsettings/
- **Takeaway**: the cleanest machine-model of entry + categories + staged token-budgeted assembly; ephemeral/timed context is a direct precedent for narrative-state-driven injection.

### 1C. KB / data-modeling patterns for "typed core + open extension"

**Three strategies compared (GraphQLite storage model)** — property-graph in SQLite via EAV:
| Strategy | Approach | Problem |
|---|---|---|
| Fixed schema | One table per node type | Requires migration for every new property; hard cross-type query |
| JSON blob | Single `properties TEXT` column | **No index support** on values; comparisons = full-table scans |
| **EAV** | Separate row per property | Flexible + indexable, but more JOINs per query |

GraphQLite's schema: minimal `nodes(id)`, `edges(source,target,type)`, `node_labels` (M2M labels), `property_keys` (normalized key strings), and **typed property tables** `node_props_{int,text,real,bool,json}` + edge variants. EAV trades query complexity for schema flexibility + efficient indexed lookups.
- Source: https://colliery-io.github.io/graphqlite/latest/explanation/storage-model.html

**Simon Willison — SQLite tags benchmark (100k rows, 100 tags, avg 6.5/row):**
| Strategy | Single-tag | AND(2) | Storage |
|---|---|---|---|
| **M2M junction table** | 1.41 ms | 2.26 ms | 8.7 MB |
| JSON + materialized lookup | 1.37 ms | 1.88 ms | 20 MB (redundant, sync burden) |
| **FTS5** | 3.28 ms | 2.59 ms | **7.0 MB (smallest)** |
| LIKE delimited string | 19.45 ms | 19.41 ms | 7.2 MB |
| JSON `json_each()` (no index) | **54.98 ms** | 54.63 ms | 9.1 MB |

→ **M2M for relational tag queries; FTS5 a close second and smallest; raw JSON `json_each()` AVOID for querying** (fine for storage/serialization only).
- Sources: https://simonwillison.net/2026/Mar/20/sqlite-tags-benchmark/ , https://github.com/simonw/research/tree/main/sqlite-tags-benchmark

**SQLite-as-graph (ctxgraph) — recursive CTEs + bi-temporal edges + embeddings:**
- Three tables: `episodes` (raw events), `entities` (id, name, entity_type, summary, metadata, **embedding BLOB**), `edges` (source, target, relation, fact, **valid_from / valid_until** + recorded_at, confidence, episode_id, metadata). FTS5 virtual tables + 8 indexes. **Bi-temporal** = "what was true in-world" vs "what the system knew when." Single binary, offline, tens-of-thousands of nodes fast enough.
  - Source: https://dev.to/rohansx/sqlite-as-a-graph-database-recursive-ctes-semantic-search-and-why-we-ditched-neo4j-1ai

**knowledge-graph-rdbms (cunicopia) — label property graph in one SQLite file:**
- 5 tables, **event-sourced + reversible**, MCP-ready. Nodes + **typed edges** + **labels** (sets) + **JSON properties**. "No schema to design up front; meaning accretes as facts." Explicitly designed as AI-agent memory substrate.
  - Source: https://github.com/cunicopia-dev/knowledge-graph-rdbms

**EAV critique (Cybertec, PostgreSQL):** EAV is "the worst possible design for performance" — many round-trips, many index mods, expensive inserts/deletes, poor analytics; OK only as a key-value store. **Caveat:** geared to high-write multi-tenant Postgres; for a single-user, offline, read-heavy per-novel KB, EAV joins over tens-of-thousands of entries are acceptable (corroborated by ctxgraph/knowledge-graph-rdbms). Hot/queried fields should still be promoted to real columns or materialized lookup.
  - Source: https://www.cybertec-postgresql.com/en/entity-attribute-value-eav-design-in-postgresql-dont-do-it/

### 1D. Tags / facets vs rigid taxonomy

**Obsidian + Dataview — note-per-entity, frontmatter properties, nested tags, wiki-link graph:**
- Note = table row; **YAML frontmatter** = typed columns (extensible at will); `[[wikilink]]` = foreign key; graph view = ER diagram; **Dataview query** = SQL view (FROM tag/folder/links composable with and/or/not; WHERE; SORT; GROUP BY; FLATTEN).
  - Sources: https://blacksmithgu.github.io/obsidian-dataview/annotation/metadata-pages/ , https://blacksmithgu.github.io/obsidian-dataview/annotation/add-metadata/ , https://blacksmithgu.github.io/obsidian-dataview/queries/data-commands/
- **Nested hierarchical tags**: `#Tag/1/A` — `tag:inbox` matches `#inbox/to-read` (prefix matching). Case-insensitive. Available in Search, Tags view, and Bases (`hasTag`). **Multiple orthogonal tag axes coexist** (this is the facets pattern).
  - Source: https://obsidian.md/help/tags
- **Inline fields** (`Key:: Value`, `[key:: val]`) allow queryable metadata mid-sentence / on list items. Implicit `file.*` fields (name, path, ctime, mtime, tags, **inlinks, outlinks**, aliases, tasks, lists, frontmatter, day, starred) auto-indexed.
- **Worldbuilding-vault method** (Vaultorial): folders per entity type + **relationships as frontmatter links** (`home: "[[Lowmark]]"`) → "gives you three things for free: graph view shows the world's shape, Dataview answers questions, renaming updates every reference." One template per entity type; numeric `year` for timeline sorting (world's own calendar).
  - Source: https://github.com/Vaultorial/obsidian-templates/blob/main/worldbuilding-vault/Start%20Here.md
- **worldbuilding-kb-template** (drjliddy) — explicit DB↔vault mapping + **integrity-as-live-queries**:
  - `entity_type`, `status`, `aka`, `sources` frontmatter; every fact cites a source; **conflicts flagged not guessed**; one authority order decides ties. Dataview dashboards: "unverified / missing source / open conflict." **KNOWN vs RUMORED markers** (epistemic state = our info-release map). Ships structure + rules, **no world data** ("bring your own world").
  - Source: https://github.com/drjliddy-max/worldbuilding-kb-template

**Notion databases — the canonical "typed-core property system + dynamic schema + relation graph + multi-view":**
- Database = **typed relational record store where every row is simultaneously a full page** (structured properties + rich document body). This duality = exactly our "entry = structured fields + freeform body."
- 17+ **property types**: title, rich_text, number, select, multi_select, status, date, people, files, checkbox, url, email, phone_number, **formula** (computed), **relation** (typed link, one/two-way auto-sync), **rollup** (aggregate over relation), created_time/by, last_edited_time/by, button, id, place, unique_id. **Select/multi_select/status carry option sets** (controlled vocabularies with colors).
- Schema = a set of **property definitions** `{ id, name, description, type, <type_config> }`. Properties are **first-class and user-defined at runtime** ("Add property → name + type") — **dynamic schema, no migration**. Property visibility toggle per view.
  - Sources: https://www.notion.com/help/database-properties , https://developers.notion.com/reference/property-schema-object , https://developers.notion.com/reference/property-object , https://www.notion.com/help/relations-and-rollups
- **Takeaway**: Notion proves "open extension without migration" is solved by (a) a property-definition registry per type and (b) value rows keyed by property-id (EAV-ish, but schema-guided per type). Two-way relations = the relation graph. Formula/rollup = derived fields (our compiler outputs).

---

## 2. Structure-vs-Flexibility Mechanisms, RANKED

Ranked by how well each delivers **structure (retrievable / consistent / queryable) WHILE preserving free space (arbitrary types / fields / links)** — best first.

1. **Schema-guided EAV / "property-definition registry + typed value rows" (Notion properties, NovelCrafter custom details, GraphQLite typed prop tables).** Structure: typed properties are queryable, indexable, constrainable; consistency checks target known fields. Freedom: user adds properties/types at runtime, zero migration; missing field = absent row (tolerates sparse entries). **Best fit for our entry-based model.**
2. **Typed-edge relation graph with free relation_type + bi-temporal validity (ctxgraph, knowledge-graph-rdbms, GraphQLite edges, Obsidian wiki-links).** Structure: typed links are traversable (recursive CTE), queryable, consistency-checkable (dangling/conflict); bi-temporal supports narrative-state. Freedom: arbitrary new relation types by string + registry; original concepts become linkable first-class nodes. **Best fit for narrative-state graphs + original concepts.**
3. **Orthogonal nested tag facets (Obsidian tags, NovelCrafter tags-as-categories, LegendKeeper pin-filter-by-tag).** Structure: prefix-queryable, M2M-indexed (1.4 ms), multi-axis. Freedom: infinite new facets/axes without touching schema — directly implements our orthogonal-form-function principle (new dimension → new tag path, coexists). **Best fit for cross-cutting classification.**
4. **Typed-core entity set as a *starting taxonomy*, extensible via user-defined types (NovelCrafter 6 types + Other, World Anvil 28 templates, Campfire modules, Notion "create database").** Structure: a known core set gets rich UI/queries/consistency (e.g., only Character can be POV). Freedom: "Other" / custom-type / custom-database escape hatch for anything original. **Best fit for four-cause starting taxonomy without it becoming a cage.**
5. **Activation/retrieval metadata layer over (optionally) freeform content (SillyTavern World Info, NovelAI lorebook).** Structure: reliable retrieval + token budgeting via keys/logic/order/recursion, independent of content shape. Freedom: content stays a free text blob. **Useful as the LLM-pull layer** — but we should keep it metadata-driven over structured entries rather than baking token-budget into every field.
6. **Temporal progressions / field-over-time (NovelCrafter Progressions, NovelAI Ephemeral Context, bi-temporal edges).** Structure: facts are versioned by story-time; outdated lore overwritten in-context but history retained. Freedom: schema doesn't change; only values gain time-dimension. **Best fit for non-linear/incremental filling.**
7. **Freeform body + structured header duality (Notion "row is a page", NovelCrafter description+details, World Anvil vignette+sidebar).** Structure: header fields are queryable. Freedom: body is unrestricted prose/JSON. **The "leave free space" primitive per entry.**
8. **Integrity constraints as live queries (drjliddy Dataview dashboards).** Structure: consistency rules become queryable dashboards (unverified / missing-source / open-conflict / KNOWN-vs-RUMORED). Freedom: rules don't constrain authoring freedom, they surface violations after the fact. **Best fit for consistency-checking without a rigid validator.**
9. **Pure JSON blob properties (avoid as primary query surface).** Flexible but unindexable without a materialized lookup; fine for storage/serialization or cold fields only.

---

## 3. Recommended KB Schema Shape (for our constraints)

### Design principle
**Hybrid: typed-core entity + schema-guided open-extension (EAV) + typed-edge relation graph + orthogonal tag facets + freeform body + temporal progressions.** Structure where it aids retrieval/consistency (core fields, typed relations, tag indexes); freedom where it matters (arbitrary types/fields/relation-types/facets, all added at runtime with zero migration). This directly implements **orthogonal-form-function**: a new classification dimension becomes either a new tag facet path or a new multi-select property_def, coexisting orthogonally — existing rows are untouched (absent EAV row = field absent).

### Concrete SQLite tables (per-novel; all tables carry `novel_id` for multi-novel DBs, or one DB file per novel)

```sql
-- (0) Identity / "node is just an identity" (GraphQLite) + Notion "row is a page"
CREATE TABLE entry (
  id              INTEGER PRIMARY KEY,
  novel_id        INTEGER NOT NULL,
  entry_type_id   INTEGER NOT NULL,        -- FK entry_type; the typed core
  title           TEXT NOT NULL,
  summary         TEXT,                    -- short AI-facing blurb (compiled/pinned)
  body_md         TEXT,                    -- FREEFORM body (the "free space"), markdown
  status          TEXT,                    -- e.g. draft|canon|deprecated
  ai_enabled      INTEGER NOT NULL DEFAULT 1,  -- per-entry AI visibility
  created_at      TEXT, updated_at         TEXT
);

-- (1) Typed core = STARTING taxonomy (four-cause), extensible by user at runtime
CREATE TABLE entry_type (
  id              INTEGER PRIMARY KEY,
  novel_id        INTEGER NOT NULL,
  key             TEXT NOT NULL,           -- 'character' | 'world.map_region' | 'plot.beat' | custom
  name            TEXT NOT NULL,
  icon            TEXT,
  parent_type_id  INTEGER,                 -- tree of types (specialization), nullable
  is_system       INTEGER NOT NULL DEFAULT 0,  -- seeded four-cause types vs user-created
  UNIQUE(novel_id, key)
);
-- Seed: world (map/resource, scene/atmosphere, power-rules, factions, hierarchy,
--               professions, power-system, knowledge/tools), character (S/A/B/C levels),
--               plot (six-step beats), plus 'other' catch-all + user originals.

-- (2) Open extension: property-definition registry (Notion properties / NovelCrafter details /
--     World Anvil statblock parts). Adding a field = INSERT here. NO migration.
CREATE TABLE property_def (
  id              INTEGER PRIMARY KEY,
  novel_id        INTEGER NOT NULL,
  entry_type_id   INTEGER,                 -- NULL = applies to all types (facet)
  key             TEXT NOT NULL,
  name            TEXT NOT NULL,
  datatype        TEXT NOT NULL,           -- text|richtext|number|select|multiselect|
                                           -- date|datetime|bool|url|reference|tags|json
  config_json     TEXT,                    -- select/multi options, units, regex, etc.
  ai_visible      INTEGER NOT NULL DEFAULT 1,  -- per-FIELD AI visibility (NovelCrafter)
  required        INTEGER NOT NULL DEFAULT 0,
  sort_order      INTEGER
);

-- (3) EAV values, TYPED columns for indexability (GraphQLite pattern). Absent row = field absent.
CREATE TABLE field_value (
  entry_id        INTEGER NOT NULL,
  property_def_id INTEGER NOT NULL,
  value_text      TEXT,
  value_number    REAL,
  value_date      TEXT,
  value_bool      INTEGER,
  value_json      TEXT,                    -- arrays/objects/reference-id lists/config-json values
  PRIMARY KEY (entry_id, property_def_id)
);
CREATE INDEX idx_fv_text   ON field_value(value_text);     -- promote hot fields
CREATE INDEX idx_fv_number ON field_value(value_number);

-- (4) Typed-edge relation graph + bi-temporal (ctxgraph / knowledge-graph-rdbms).
--     relation_type is a free string (registry table below) => arbitrary original relationships.
CREATE TABLE relation (
  id              INTEGER PRIMARY KEY,
  novel_id        INTEGER NOT NULL,
  src_entry_id    INTEGER NOT NULL,
  tgt_entry_id    INTEGER NOT NULL,
  relation_type   TEXT NOT NULL,           -- 'parent_of'|'member_of'|'located_in'|'knows'|custom
  valid_from      TEXT,                    -- bi-temporal: in-world truth window
  valid_until     TEXT,
  recorded_at     TEXT NOT NULL,           -- when system learned it
  confidence      REAL DEFAULT 1.0,
  source_ref      TEXT,                    -- citation (manusverse/chapter/scene)
  meta_json       TEXT
);
CREATE INDEX idx_rel_src ON relation(src_entry_id, relation_type);
CREATE INDEX idx_rel_tgt ON relation(tgt_entry_id, relation_type);
CREATE TABLE relation_type (              -- registry (extensible); keeps relation_type queryable
  novel_id INTEGER, key TEXT UNIQUE, name TEXT, is_system INTEGER,
  inverse_label TEXT                       -- e.g. member_of <-> has_member
);
-- Multi-hop traversal: recursive CTE over relation(src/target, type).

-- (5) Orthogonal tag facets (Obsidian nested tags + Simon Willison M2M winner).
CREATE TABLE tag (
  id        INTEGER PRIMARY KEY,
  novel_id  INTEGER NOT NULL,
  path      TEXT NOT NULL,                 -- 'faction/royalist' | 'visibility/known' | 'theme/hope'
  label     TEXT, color TEXT,
  UNIQUE(novel_id, path)
);                                        -- prefix queries: WHERE path LIKE 'faction/%'
CREATE TABLE entry_tag (
  entry_id  INTEGER NOT NULL,
  tag_id    INTEGER NOT NULL,
  PRIMARY KEY (entry_id, tag_id)
);
CREATE INDEX idx_et_tag ON entry_tag(tag_id);
-- Facets are just tag roots: visibility/(known|rumored) -> info-release;
--                           status/(canon|draft) ; theme/... ; arc/... All coexist orthogonally.

-- (6) Aliases = mention-tracking trigger keys (NovelCrafter aliases + SillyTavern/NovelAI keys)
CREATE TABLE alias (
  entry_id        INTEGER NOT NULL,
  alias_text      TEXT NOT NULL,
  case_sensitive  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, alias_text)
);
CREATE INDEX idx_alias_text ON alias(alias_text);

-- (7) Activation/retrieval metadata (SillyTavern/NovelAI) mapped onto structured entries.
--     Drives the LLM function-call pull layer (constant vs selective, priority, budget).
CREATE TABLE activation (
  entry_id          INTEGER PRIMARY KEY,
  mode              TEXT,                 -- 'constant' | 'selective' | 'vectorized'
  key_terms_json    TEXT,                 -- extra trigger keys (beyond aliases)
  logic             TEXT,                 -- 'AND'|'OR'|'NOT' when multiple keys
  insertion_order   INTEGER,             -- smaller=background, larger=high-influence
  token_budget_weight REAL,
  recursion_enabled INTEGER DEFAULT 1
);

-- (8) Temporal progressions (NovelCrafter) — field/relation value overrides by story-time.
CREATE TABLE progression (
  id              INTEGER PRIMARY KEY,
  novel_id        INTEGER NOT NULL,
  entry_id        INTEGER NOT NULL,
  property_def_id INTEGER,                -- NULL if this progression is relation-scoped
  relation_id     INTEGER,
  effective_chapter  INTEGER,             -- story-time anchor (chapter/beat/story_step)
  value_json      TEXT,
  note            TEXT
);
CREATE INDEX idx_prog_entry ON progression(entry_id, effective_chapter);

-- (9) Spatial / world-map (LegendKeeper nested maps + Campfire zones/paths + World Anvil markers)
CREATE TABLE map (
  id          INTEGER PRIMARY KEY,
  novel_id    INTEGER NOT NULL,
  parent_map_id INTEGER,                  -- nesting: world -> region -> town -> dungeon
  title       TEXT NOT NULL,
  image_path  TEXT,
  scale_unit  TEXT,                       -- imperial|metric|custom
  calibration_json TEXT                   -- measured-known-distance -> real distance
);
CREATE TABLE map_object (
  id          INTEGER PRIMARY KEY,
  map_id      INTEGER NOT NULL,
  kind        TEXT NOT NULL,              -- 'pin'|'region'|'path'|'label'
  geometry_json TEXT,                     -- point|polyline|polygon coords
  zoom_min    INTEGER, zoom_max INTEGER,  -- LOD visibility (LegendKeeper)
  linked_entry_id INTEGER,                -- bidirectional entity link
  label       TEXT, icon TEXT
);
CREATE INDEX idx_mapobj_link ON map_object(linked_entry_id);

-- (10) Full-text + vector + mentions (retrieval surfaces)
CREATE VIRTUAL TABLE entry_fts USING fts5(
  entry_id UNINDEXED, title, summary, body_md, aliases_text, content='', tokenize='unicode61'
);                                        -- keep in sync via triggers
-- vectors via sqlite-vec: entry_vec(entry_id, chunk_id, embedding, model)
CREATE TABLE mention (                    -- NovelCrafter mentions tracker
  entry_id    INTEGER NOT NULL,
  source_kind TEXT NOT NULL,              -- 'manuscript'|'scene'|'chat'
  source_id   INTEGER NOT NULL,
  position    INTEGER,
  matched_alias_text TEXT
);
CREATE INDEX idx_mention_entry ON mention(entry_id);
CREATE INDEX idx_mention_src   ON mention(source_kind, source_id);

-- (11) Consistency-checking as queryable surface (drjliddy integrity-as-live-queries)
--     Materialized or view-computed; never blocks authoring.
CREATE TABLE check_result (
  id          INTEGER PRIMARY KEY,
  novel_id    INTEGER NOT NULL,
  entry_id    INTEGER,
  rule_key    TEXT NOT NULL,              -- 'missing_required_field'|'dangling_relation'
                                          -- |'missing_source'|'conflicting_progression'
                                          -- |'ooc_risk'|'unverified'
  severity    TEXT,                       -- 'error'|'warn'|'info'
  detail_json TEXT
);

-- (12) Pinned "hot" compiled subset (<40K tokens) the Writer always sees.
--     Materialized by the compiler layers from the tables above; orthogonal to full KB.
CREATE TABLE hot_snapshot (
  novel_id    INTEGER NOT NULL,
  scope       TEXT,                       -- 'writer_default'|scene-id
  payload_json TEXT NOT NULL,             -- compiled structured subset
  updated_at  TEXT
);
```

### How this answers each requirement

- **Custom entity types** → `entry_type` rows (user-created, `is_system=0`); a brand-new original concept type is just an INSERT, first-class and queryable.
- **Custom fields** → `property_def` rows; values in `field_value`. New field = INSERT, zero migration; missing field = absent row (sparse tolerance). Per-field `ai_visible` (NovelCrafter).
- **World-map / regions** → `map` (nested via `parent_map_id`) + `map_object` (pin/region/path/label, LOD zoom-range, linked_entry_id). Bidirectional entity↔map links (LegendKeeper).
- **Original concepts as first-class** → any concept becomes an `entry` of a custom `entry_type`, with custom `property_def`s, linked by custom `relation_type`s, findable via FTS5/vector/tags. Never shoehorned into a generic note (the "Other" trap is avoided by making custom types trivial to create).
- **Narrative-state graphs** (info-release, foreshadow, causality, relationship, emotion-arc, desire, epistemic-at-time-t) → encoded as typed `relation` rows with bi-temporal `valid_from/until` + `progression` overrides + `visibility/known|rumored` tag facet. Ephemeral/timed pull via `activation` + story-time.
- **Retrieval (SQL + FTS5 + vector + pinned hot)** → `field_value` indexes + `entry_tag` M2M (relational) + `entry_fts` (full-text) + `entry_vec` (semantic) + `hot_snapshot` (compiled pinned). LLM Writer function-calls map cleanly to these surfaces.
- **Incremental / heterogeneous / non-linear filling** → sparse EAV (no field required unless `property_def.required`), Braindump-style freeform `body_md` seed, `progression` for later temporal fill, Sudowrite-style layered generation supported by dependency graph in `relation`/`property_def`.

### Main alternative considered
**Pure property-graph (label-property-graph in one SQLite file, à la knowledge-graph-rdbms / GraphQLite):** *everything* is a node + typed edge + JSON property; no `entry_type` / `property_def` registry — types and field names live only in labels/property keys.
- **Tradeoff:** maximum flexibility and uniformity; but it **loses the typed-core affordance** (rich per-type UI/queries, the four-cause starting taxonomy as a first-class thing, consistency checks that target known core fields like "Character must have identity"), and **structured SQL-by-type queries get harder** (everything is a generic node scan or a label join).
- **Why we pick the hybrid instead:** our differentiation *is* the four-cause narrative-theory starting taxonomy + structured compilers; a pure graph erodes that. The hybrid keeps the graph's freedom (free relation_type, custom types, custom fields, tag facets) **on top of** a typed core. JSON property blob is still available on `entry.body_md` / `meta_json` / `value_json` for cold/arbitrary data.

---

## 4. Flags (contested claims / weak consensus)

- **EAV performance is genuinely contested.** Cybertec (Postgres) calls EAV "worst possible design for performance." That verdict is scoped to high-write multi-tenant servers; SQLite single-user offline read-heavy per-novel KBs (tens-of-thousands of entries) are a different regime (ctxgraph, knowledge-graph-rdbms corroborate viability). **Mitigation:** promote hot/filtered fields to indexed typed columns or materialized lookups (Simon Willison JSON+lookup pattern) and to the compiled `hot_snapshot`; do not rely on EAV scans for the Writer hot path.
- **"Tags vs typed taxonomy as primary" has no industry consensus.** Obsidian/LegendKeeper lean tags+links; World Anvil/Campfire lean typed modules; NovelCrafter/Notion mix both. Our resolution (typed core = starting taxonomy; tags + custom fields = open extension; coexist) is a synthesis, not an industry standard — it should be validated by dogfooding.
- **World Anvil's openness is narrower than it looks.** Custom Article Templates in "simple" mode **cannot create new text fields** — true new fields require statblock parts, sidebar fields, or TWIG/JSON. Citing World Anvil as proof that "typed templates are easily extensible" overstates it; NovelCrafter (custom details) and Notion (add-property) are the cleaner precedents for runtime field creation.
- **Token-budgeting on structured entries is our extrapolation, not a proven pattern.** SillyTavern/NovelAI budgeting is battle-tested for *text-blob* lorebooks. Mapping insertion-order / token-budget onto structured entries (our `activation` table) adds complexity; industry has not validated this at scale. **Mitigation:** keep activation metadata-driven and compile the final pinned set in `hot_snapshot` rather than per-field budgeting.
- **Recursive context activation (SillyTavern) can explode the token budget** if relations are dense — community issues note unpredictable insertion/cutoff. A structured `relation`-driven recursion needs explicit depth + budget caps (we should cap recursion depth and total tokens).
- **Bi-temporal edges add write/query complexity** (two time dimensions to keep consistent). Worth it for "who-knew-what-when" epistemic queries, but it is a cost not all surveyed systems pay (NovelCrafter Progressions is simpler single-axis story-time). Could start with single-axis `effective_chapter` (progression) and adopt full bi-temporal edges only if epistemic-at-time-t queries demand it.
- **`json_each()` on raw JSON is a query anti-pattern** (55 ms vs 1.4 ms for M2M). If we store tag arrays or multi-values in JSON for serialization convenience, we must maintain a materialized lookup / junction table for the query path. Do not query directly via `json_each`.

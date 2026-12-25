---
id: wave7-sabc-character-tiers
title: "S/A/B/C Character Tier Budgets, Autonomous Actor Boundaries, and Supporting Cast Promotion"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Enforces S/A/B/C four-tier character profiling budgets by screentime: Tier-S requires 6 anchors + growth_curve; Tier-A requires 4 anchors + read-only npcAutonomy seeds; Tier-B caps at 3 lightweight anchors; Tier-C retains only roleTag/speechTic/oneLineAnchor and is barred from L0 context and world-clock simulation. Standardizes dramaticMisalignment's three sub-kinds, CognitionGraph physical blind-spot pruning, and B-to-A post-write promotion confirmation."
tags: [character, SABC tiers, detail budget, cast promotion, anti-OOC, context optimization, autonomous actors, dramatic misalignment, cognition isolation]
---

# S/A/B/C Character Tier Budgets, Autonomous Actor Boundaries, and Supporting Cast Promotion

> The deadliest mistake in long-form web fiction is "even effort everywhere": writing a 500-word tragic childhood for a teahouse keeper who appears for three lines—flooding the context window with junk—while leaving the main antagonist with just four words: "cunning and treacherous." **Screentime dictates profiling depth, and budgets lock memory density. Only active Tier-S/A characters enter background world-clock simulation as "autonomous actors"; Tier-B/C characters incur zero clock compute and zero UI clutter.**

---

## 1. Hard Profiling Specs Across All Four Tiers

| Tier | `characterTier` | Story Position | Mandatory Structural Anchors (All Required) | Strictly Forbidden Waste |
| :--- | :--- | :--- | :--- | :--- |
| **Tier S** | `S` (`macro`) | Protagonist, final book antagonist, #1 partner / core heroine (**Core Autonomous Actor**) | **6 core anchors + 1 `growth_curve`, plus `npcAutonomy` / `dramaticMisalignment` as needed**:<br>1. Desires & red lines (`coreDesire` / `coreFear` / `oocAnchors`)<br>2. Surface-depth persona & approach (`surface` / `innerTruth` / `personaApproach`)<br>3. Key past trauma events (`keyPastEvents`)<br>4. Voice & behavioral habits (`speechStyle` / `behaviorStyle` / `catchphrases`)<br>5. Appearance & signature hooks (`visualSignature` / `attireAndDemeanor` / `habitualGesture`)<br>6. Functional role + strong entity-graph edges | Missing `oocAnchors`, causing sudden double-standard idiot-plot collapses under pressure; ignoring `CognitionGraph` blind spots |
| **Tier A** | `A` (`meso`) | Arc boss, faction pillar, formidable ally / rival (**Primary Autonomous Actor**) | **4 core anchors + `npcAutonomy` (optional `dramaticMisalignment` and independent `growth_curve`)**:<br>1. Functional role + persona approach<br>2. Current core self-interest + red lines<br>3. Signature voice / appearance markers<br>4. `npcAutonomy` (`independentAgenda`, `localSuperiority`, `resourceCeiling`, `flipPrerequisites`) | Static cardboard villains waiting idle for the protagonist to raid them; allowing background simulation to overwrite character sheets directly |
| **Tier B** | `B` (`micro`) | Arc-recurring assistant, black-market broker, recurring rival lieutenant | **3 lightweight anchors**:<br>1. Immediate self-interest (greed / survival / promotion)<br>2. One signature tic or visual marker<br>3. One core trait + functional role | Fabricating irrelevant tragic backstories, standalone growth arcs, or offline clock computation |
| **Tier C** | `C` (`micro`) | Bystanders, gate guards, inn waiters, single-chapter cannon fodder | **3 ultra-lean fields (inline inside `details`)**:<br>- `roleTag` (short identity tag)<br>- `speechTic` (one-line verbal quirk)<br>- `oneLineAnchor` (one gesture or visual hook) | **Strictly barred from L0 core memory prefixes**; no long biographies or useless graph edges |

---

## 2. Post-Write Promotion Ladder (C → B → A → S) and B→A Detection

In serialized web fiction, a disposable walk-on often proves unexpectedly charismatic or naturally earns more screentime. The post-write mention node (`mention-ledger-node`) and `PromotionRecommendation` coordinate **incremental upgrades** while strictly honoring `AuthorLock` (locked sheets never trigger recommendations and `characterTier` is never silently mutated):
1. **C → B Promotion**: A Tier-C character appears across **>= 3 consecutive or cumulative chapters** (or receives high-frequency mentions plus a real transaction/state shift within a single chapter). Keep their existing name, verbal tic, and visual hook; add only one current self-interest and a stable behavioral trait.
2. **B → A Promotion (Primary Organic Detection Path)**: Triggering either signal surfaces a gentle suggestion banner on the profile page—**`[✨ Promote to Tier-A Autonomous Actor]`**:
   - Formal appearances in **>= 4 chapters**, OR **>= 3 chapters** combined with **>= 15 cumulative rough mentions** / **>= 2 state-change chapters**;
   - **OR establishing `>= 2` valid causal edges with a Tier-S core character in `CharacterGraph` (`derived + undercurrent`) alongside `>= 2` formal chapter appearances** (Tier-C characters who form `>= 2` Tier-S causal edges alongside state changes or high-frequency mentions also trigger evaluation).
   - **Only after the author clicks to confirm** does the tier upgrade to `'A'` and incrementally populate the four `npcAutonomy` fields, entering the undercurrent clock; all prior names, tics, visuals, and causal edges remain completely intact.
3. **A → S Promotion**: Cross-volume permanence (e.g., `>= 8` high-weight chapter appearances) while carrying a core emotional arc or ascending to primary antagonist. Complete all 6 anchors and a dedicated `growth_curve`; if `AuthorLock` (e.g., `lockScope: 'core_identity'`) is active, only append new developments—never retcon established lore.

---

## 3. Book-Launch & Pre-Write QA Red Lines

- **Protagonist Ready at Launch**: Before drafting Chapter 1, prepare at least 1 complete Tier-S protagonist sheet (with `growth_curve`) and 1 Tier-S/A core antagonist for the opening arc.
- **Relationships Go in the Graph, Not Bloated Profiles**: Store rivalries, mentorships, masquerade secrets, and debts as entity-graph edges—never pad character profiles with rambling summaries of "their shared history."
- **Read-Only `npcAutonomy` Blueprint Rule**: `npcAutonomy` on Tier-S/A sheets serves strictly as a read-only seed for `WorldClockEngine` offline chess moves (`offline agenda plan`). All background simulation writes to an isolated undercurrent table and **never overwrites character sheet body text** (especially protecting `AuthorLock`). When betrayal pressure `currentPressure` hits `80+`, an imminent-defection warning fires; `100` triggers an open turncoat flip.

---

## 4. Three Persona Systems × Dramatic Misalignment (`dramaticMisalignment`) × `CognitionGraph` Blind Spots

### 1. Three Persona Systems (`personality.personaApproach`)
- **`Hyper-Archetype Persona`**: Push a single defining trait to the extreme and cash it in 100% through concrete action, locking reader recall on page one (depth or contrast can be mined later, rather than leaving it a flat caricature).
- **`Surface-Depth Contrast Persona`**: `surface` (outer facade) runs counter to `innerTruth` (inner core), both driven by the same root trauma and core desire—making reveals feel visceral rather than disjointed.
- **`Dramatic Misalignment Persona` (structured field `dramaticMisalignment`)**: Weaponizes friction between inner traits/skills and outer contexts/identities/facades across three enum `kind` values:
  1. **`skill_scene_mismatch`**: Specialized skills or rare constitution clash with the immediate setting (e.g., modern forensic anatomy applied to alchemical zombie puppets; born ghost-blind wandering into a haunted terror zone);
  2. **`identity_value_mismatch`**: True moral compass collides with external social station (e.g., a rigidly principled soul transmigrated into a notorious playboy scion);
  3. **`forced_persona_contrast`**: A forced cover persona cracks against true nature under trigger pressure (e.g., an upright scholar forced to play a sleazy lecher for a mission, snapping back into lethal form at the moment of truth).
  - Persisted fields: `kind`, `innerTraitOrSkill`, `outerRoleOrContext`, `triggerSceneCues` (1–6 scene cue terms), `expectedIronyPayoff`. Both pre-write compilation (`world-sim-precheck`) and review (`multi-review-node`) deterministically match `triggerSceneCues` and inject `dramaticMisalignmentCue` automatically on hit.

### 2. `CognitionGraph` Blind-Spot Constraints (Zero Omniscient Villains)
- **Physical Pruning Hard Gate**: Before every `WorldClockEngine` autonomous-actor step or `DeepInquiry` world-sandbox simulation (Sister), the system calls `CognitionGraph` to physically strip out protagonist secrets, third-party plots, and `in_transit` causal ripples marked `unaware` for that character, forcing their `false_belief` / `deceived` misjudgments to drive decisions first.
- **Anti-Mind-Reading & Anti-Instant-Telepathy**: Antagonists optimize solely over intel they actually hold. The writing-view chapter drawer and pre-write subtext card surface `[Blind Spot N]` (`cognitiveBlindSpots`) alongside map propagation delays—permanently killing the "stabbed an enemy in a border town, and the sect patriarch ten thousand miles away flies into a rage in the very next chapter" omniscience bug.

---

## 5. Five-Layer Onion Reveal (`L1_hook` -> `L5_resonance`)

The fastest way to waste a great character in serial fiction is not shallow lore—it is **flipping the whole deck too early**. Dumping trauma, secrets, and climactic vows before readers care about the surface turns drama into noise. Pace character exposure across five layers:

| Layer | Enum | Core Job | Pre-Write Red Line |
| :--- | :--- | :--- | :--- |
| **Layer 1** | `L1_hook` | Plant a crisp visual or behavioral cue so readers recognize them instantly | Do not unload tragic monologues or secret origins on debut |
| **Layer 2** | `L2_daily` | Build emotional warmth through daily friction, small motives, and shared chores | **Essential warmup**: jumping straight to tragedy without L2 feels hollow |
| **Layer 3** | `L3_vulnerability` | Reveal a crack under the armor through one unexpected detail or slip | The crack must stay consistent with L1/L2 habits—never swap personalities |
| **Layer 4** | `L4_pressure_choice` | Force the character to confront their lie under extreme cost | Turns must exact real prices; reject cheap pep-talk absolution |
| **Layer 5** | `L5_resonance` | Echo the initial wish and bond to deliver a lingering farewell beat | Honor the earned change or tragedy without milking a closed wound |

- **Pre-write diagnostic anti-patterns**:
  1. **Dark turn without L2 warmup** (`needsL2WarmupBeforeDarkTurn`): add at least one concrete everyday scene before firing L3/L4 shocks.
  2. **Stuck at L1** (`stagnantAtL1`): if a core or main cast member repeats only taglines and functions across multiple chapters, move into L2 quickly.
  3. **Long absent** (`longAbsent`): reconnect missing S/A cast members through echoes, rumors, relics, or a purposeful return.
- **Optional depth arc for Tier A**: Tier S requires an independent `growth_curve`; Tier A may **optionally** maintain the same structured `growth_curve`, layer-tagged `turning_points`, and high-pressure `regressions`, scaling craft depth to actual screen time.

---

## 6. Five Character Arc Types (`arcType`) & High-Pressure Relapses (`regressions`)

Character arcs go far beyond linear redemption. Declare `soulCraft.arcType` early so review passes never punish an intentional trajectory:

1. **Positive Change Arc (`positive`)**: breaks an old false belief (Lie) and pays a real price to embrace what they truly need (Need).
2. **Flat Impact Arc (`flat_impact`)**: the protagonist's conviction is already settled; drama comes from how their steady truth collides with and reshapes the supporting cast (never write a flat arc as an emotionless plank).
3. **Disillusionment Arc (`disillusionment`)**: strips away a comforting illusion to uncover a colder truth, forcing the character to carry on awake and hurting.
4. **Tragic Fall Arc (`fall`)**: clings to the lie at the pivotal choice, walking eyes-open into self-ruin.
5. **Corruption Arc (`corruption`)**: sees the moral boundary clearly and deliberately embraces the darker lie.

- **High-pressure relapse rule (`regressions`)**: real people rarely heal in a single breakthrough. Under betrayal, grief, or extreme pressure, let characters slip back into old armor or sharp habits (tracked in `growth_curve.regressions`). **Regression is not out-of-character drift**—it proves new growth has to be re-earned under fire, making later breakthroughs hit far harder.

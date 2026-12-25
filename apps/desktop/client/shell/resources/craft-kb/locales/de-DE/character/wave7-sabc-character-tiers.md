---
id: wave7-sabc-character-tiers
title: "Vierstufiges S/A/B/C-Figurenbudget, Grenzen aktiver Akteure und Beförderungsnorm für Nebenfiguren"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Staffelt die Figurendokumentation nach Rede- und Spielzeitanteil in S/A/B/C: Stufe S benötigt 6 vollständige Anker + Entwicklungsbogen; Stufe A braucht 4 Anker + schreibgeschützten npcAutonomy-Seed; Stufe B ist auf 3 schlanke Anker begrenzt; Stufe C behält nur drei Minimalfelder (roleTag/speechTic/oneLineAnchor) und bleibt von L0 sowie der Offline-Weltuhr ausgeschlossen. Regelt die drei Untertypen von dramaticMisalignment, das physische Beschneiden blinder Flecken im CognitionGraph sowie den Bestätigungsprozess für Beförderungen von B nach A nach dem Schreiben."
tags: [Charaktere, SABC-Stufen, Detailbudget, Nebenfiguren-Beförderung, OOC-Schutz, Kontextoptimierung, Aktive Akteure, Dramatische Fehlausrichtung, Kognitive Isolation]
---

# Vierstufiges S/A/B/C-Figurenbudget, Grenzen aktiver Akteure und Beförderungsnorm für Nebenfiguren

> Der größte Fehler langer Fortsetzungsromane ist „gleichmäßige Ausleuchtung“: einem Teehaus-Wirt mit drei Textzeilen eine fünfhundert Wörter lange tragische Kindheit zu schreiben, die das Kontextfenster mit Ballast flutet, während der Hauptantagonist mit vier Worten wie „hinterlistig und verschlagen“ abgespeist wird. **Die Spielzeit bestimmt die Profiltiefe, das Budget deckelt die Erinnerungsdichte; nur aktive Figuren der Stufen S/A treten als „aktive Akteure“ in die Simulation der Hintergrund-Weltuhr ein – für B/C gilt null Uhrberechnung und null UI-Rauschen.**

---

## I. Verbindliche Profilvorgaben der vier Stufen

| Stufe | `characterTier` | Stellung in der Geschichte | Pflicht-Strukturanker (fehlt einer, ist das Profil unvollständig) | Strikte Tabuzone |
| :--- | :--- | :--- | :--- | :--- |
| **Stufe S** | `S` (`macro`) | Protagonist, Endgegner des Gesamtwerks, Partner Nr. 1 / zentrale weibliche Hauptfigur (**zentrale aktive Akteure**) | **6 Kernanker + 1 Entwicklungsbogen (`growth_curve`), bei Bedarf ergänzt um `npcAutonomy` / `dramaticMisalignment`**:<br>1. Begehren und rote Linien (`coreDesire` / `coreFear` / `oocAnchors`)<br>2. Fassade, Kern und Konstruktionsmethode (`surface` / `innerTruth` / `personaApproach`)<br>3. Prägende Traumata der Vergangenheit (`keyPastEvents`)<br>4. Sprechweise und Verhaltensmuster (`speechStyle` / `behaviorStyle` / `catchphrases`)<br>5. Erscheinung und markante Erkennungszeichen (`visualSignature` / `attireAndDemeanor` / `habitualGesture`)<br>6. Funktionale Rolle + starke Kanten im Beziehungsgraph | Fehlende `oocAnchors`, sodass die Figur in Krisen plötzlich mit zweierlei Maß misst und verdummt; Ignorieren kognitiver Blindstellen im `CognitionGraph` |
| **Stufe A** | `A` (`meso`) | Bogen-Hauptantagonist, Fraktionssäule, starker Verbündeter oder Rivale (**Hauptlast der aktiven Akteure**) | **4 Kernanker + eigenständige Agenda `npcAutonomy` (optional `dramaticMisalignment` und eigene `growth_curve`)**:<br>1. Funktionale Rolle + Persona-Konstruktionsmethode<br>2. Aktuelles zentrales Eigeninteresse + rote Linie<br>3. Markantes Stimm-/Erscheinungsmerkmal<br>4. `npcAutonomy` (unabhängiges Offline-Ziel `independentAgenda`, lokaler Vorteil `localSuperiority`, Ressourcenobergrenze `resourceCeiling`, Überläufer-/Kippschwelle `flipPrerequisites`) | Requisitenfiguren, die untätig auf den Protagonisten warten und offline einfrieren; direktes Überschreiben von Figurenblättern durch Hintergrund-Simulationen |
| **Stufe B** | `B` (`micro`) | Wiederkehrender Episoden-Helfer, Schwarzmarkt-Informant, mehrfach auftretender Untergebener des Gegners | **3 schlanke Anker**:<br>1. Aktuelles handfestes Eigeninteresse (Geldgier / Überleben / Beförderung)<br>2. Eine typische kleine Geste oder ein äußeres Merkmal<br>3. Eine Kernaussage zum Charakter + funktionale Zuordnung | Erfundene Traumabackstories ohne Bezug zur Haupthandlung, eigene Entwicklungsbögen oder Berechnung auf der Offline-Weltuhr |
| **Stufe C** | `C` (`micro`) | Passanten, Torwachen, Schankjungen, Ein-Kapitel-Kanonenfutter | **3 Minimalfelder (inline in `details`)**:<br>- `roleTag` (kurzes Rollenetikett)<br>- `speechTic` (ein satztypischer Sprach-Tick)<br>- `oneLineAnchor` (ein konkreter Bewegungs- oder Optik-Haken) | **Streng verboten im L0-Kernmemory-Präfix**, keine langen Biografien und keine nutzlosen Beziehungskanten |

---

## II. Beförderungsleiter nach dem Schreiben (C → B → A → S) und Zusammenspiel mit der B→A-Erkennung

In laufenden Serien wächst manche ursprünglich beiläufig angelegte Randfigur dem Publikum ans Herz oder bekommt organisch mehr Raum. Der Nachzählknoten (`mention-ledger-node`) und die Beförderungsempfehlung (`PromotionRecommendation`) führen eine **inkrementelle Aufwertung** unter strenger Wahrung von `AuthorLock` durch (gesperrte Karten erhalten keine Empfehlung; `characterTier` wird niemals stillschweigend geändert):
1. **Aufstieg C → B**: Dieselbe Figur der Stufe C tritt fortlaufend oder kumuliert in **>= 3 Kapiteln** auf (oder wird in einem Kapitel hochfrequent erwähnt und erfährt dort einen relevanten Handel bzw. Zustandswechsel). Alter Name, Sprach-Tick und äußerer Anker bleiben erhalten; ergänzt werden lediglich ein aktuelles Eigeninteresse und ein stabiles Verhaltensmerkmal.
2. **Aufstieg B → A (Hauptmotor der organischen Aufstiegs-Erkennung)**: Sobald eines der folgenden Signale greift, erscheint auf der Konfigurationsseite ein dezenter Hinweis **`[✨ Auf Stufe A (Aktiver Akteur) hochstufen]`**:
   - reguläre Auftritte in **>= 4 Kapiteln** oder Auftritte in **>= 3 Kapiteln** bei kumuliert **>= 15 groben Erwähnungen** / Zustandswechseln in **>= 2 Kapiteln**;
   - **oder mindestens `>= 2` wirksame Kausalkanten im `CharacterGraph` (`derived + undercurrent`) zu einer S-Stufen-Kernfigur bei gleichzeitig `>= 2` regulären Auftritten** (eine C-Figur löst bei `>= 2` Kausalkanten zur S-Stufe plus Zustandswechsel bzw. häufiger Nennung ebenfalls eine Prüfung aus).
   - Erst **nach ausdrücklicher Bestätigung durch Autorin oder Autor** steigt die Figur auf Stufe `'A'` auf, erhält inkrementell die vier Elemente von `npcAutonomy` und wird als aktiver Akteur in die Unterströmungs-Uhr aufgenommen; bisheriger Name, Sprach-Tick, Erscheinungsbild und Kausalkanten bleiben vollständig verlustfrei erhalten.
3. **Aufstieg A → S**: Bandübergreifende Stammpräsenz (z. B. Auftritte in `>= 8` Kapiteln mit hohem Gewicht) bei gleichzeitiger Übernahme einer zentralen emotionalen Hauptlinie oder Aufstieg zum Hauptgegner. Die 6 Kernanker und eine eigenständige `growth_curve` werden vervollständigt; liegt bereits ein `AuthorLock` vor (etwa `lockScope: 'core_identity'`), werden ausschließlich neue Entwicklungen ergänzt – rückwirkendes Umschreiben alter Setzungen ist streng untersagt.

---

## III. Rote Qualitätslinien beim Buchstart und vor dem Schreiben

- **Vollständiger Start beim Hauptcast**: Vor dem ersten Prosasatz existieren mindestens 1 vollständige S-Protagonistenkarte (mit `growth_curve`) sowie 1 zentraler Gegenspieler der Stufe S/A für den ersten Handlungsbogen.
- **Beziehungen gehören in den Graphen, nicht in Fließtext-Karten**: Feindschaft, Meister-Schüler-Verhältnis, Tarngeheimnisse und Schulden wandern vollständig in die Kanten des Entitäten-Beziehungsgraphen, statt Kartentexte mit langen Zusammenfassungen über „was früher zwischen ihnen war“ vollzustopfen.
- **Prinzip des schreibgeschützten `npcAutonomy`-Bauplans**: Die `npcAutonomy`-Daten auf S-/A-Karten dienen der `WorldClockEngine` ausschließlich als schreibgeschützter Ausgangssamen für Offline-Züge (`Offline-Aktionsplan`). Alle Hintergrund-Berechnungen landen in einer separaten Unterströmungstabelle und **überschreiben niemals den Kartentext zurück** (insbesondere zum Schutz von `AuthorLock`); erreicht der Abfalldruck `currentPressure` den Wert `80+`, wird eine Vorwarnung vor bevorstehendem Seitenwechsel ausgelöst, bei `100` erfolgt der offene Bruch.

---

## IV. Drei Persona-Systeme × Dramatische Fehlausrichtung (`dramaticMisalignment`) × Kognitive Blindstellen (`CognitionGraph`)

### 1. Die drei Persona-Systeme (`personality.personaApproach`)
- **`Überzeichnete Zuspitzung`**: Ein einzelnes Merkmal wird bis ans Äußerste getrieben und zu 100 % durch Handlungen eingelöst, um vom ersten Satz an hängen zu bleiben (später lassen sich bei Bedarf Hintergründe oder Brüche vertiefen, damit die Figur nicht bei bloßer Karikatur stehen bleibt).
- **`Innerer Kontrast`**: `surface` (äußere Hülle) und `innerTruth` (innerer Antrieb) widersprechen einander, werden aber durch dasselbe vergangene Trauma und denselben Kernwunsch zusammengehalten – so wirkt die Wendung organisch statt aufgesetzt.
- **`Dramatische Fehlausrichtung` (strukturiertes Feld `dramaticMisalignment`)**: Nutzt die Reibung zwischen inneren Eigenschaften/Fähigkeiten einer Figur und ihrer äußeren Szene/Rolle/Maske als natürlichen Motor für Dramatik und Ironie, unterteilt in drei Aufzählungstypen (`kind`):
  1. **`skill_scene_mismatch` (Fähigkeits-Szenen-Fehlausrichtung)**: Fachwissen oder besondere Konstitution prallt hart auf die aktuelle Situation (z. B. moderne Anatomie trifft auf alchemistische Leichenpuppen; angeborene Furchtlosigkeit gegenüber Geistern trifft auf eine bedrückende Spuk-Szenerie);
  2. **`identity_value_mismatch` (Identitäts-Werte-Fehlausrichtung)**: Echte Prinzipien und Moralvorstellungen kollidieren mit der äußeren Gesellschaftsrolle (z. B. ein zutiefst rechtschaffener Mensch im Körper eines verrufenen Lebemanns);
  3. **`forced_persona_contrast` (Masken-Wesen-Kontrast)**: Eine erzwungene Verstellung prallt unter Auslösebedingungen mit dem wahren Wesen zusammen (z. B. ein korrekter Ehrenmann muss für einen Auftrag den schmierigen Lebemann spielen und im Ernstfall seine wahre Art offenbaren, um den Schlag umzudrehen).
  - Persistierte Felder: `kind`, `innerTraitOrSkill` (innere Eigenschaft / Fertigkeit), `outerRoleOrContext` (äußere Rolle / Szene / Maske), `triggerSceneCues` (1–6 Szenen-Stichworte), `expectedIronyPayoff` (erwarteter ironischer oder Wendungsertrag). Vorkompilierung (`world-sim-precheck`) und Prüfknoten (`multi-review-node`) gleichen `triggerSceneCues` deterministisch ab und injizieren bei Treffer automatisch `dramaticMisalignmentCue`.

### 2. Kognitive Blindstellen im `CognitionGraph` (Verbot allwissender Antagonisten-Telepathie)
- **Harte physische Zurechtschneide-Sperre**: Vor jedem Lauf der `WorldClockEngine` für aktive Akteure oder des `DeepInquiry`-Weltsandbox-Akteursystems (`Sister`) löscht `CognitionGraph` physisch alle Protagonisten-Geheimnisse im Status `unaware`, fremde Geheimpläne sowie noch nicht am Zielknoten eingetroffene `in_transit`-Kausalwellen aus dem Wissensstand der Figur und setzt deren `false_belief`-/`deceived`-Fehleinschätzungen als primäre Entscheidungsgrundlage ein.
- **Schutz vor „Gedankenlesen“ und „Sofort-Depeschen“**: Antagonisten dürfen ausschließlich auf Basis ihrer tatsächlich bekannten Informationen optimal kalkulieren. Kapitel-Schubladen auf der Schreibseite und Subtext-Karten vor dem Schreiben weisen ausdrücklich `[Blinder Fleck N]` (`cognitiveBlindSpots`) aus; zusammen mit Laufzeitverzögerungen auf der Weltkarte verhindert dies endgültig den Realitätsbruch, dass nach einem geheimen Hinterhalt in einer Grenzstadt bereits im nächsten Kapitel der zehntausend Meilen entfernte Sektenpatriarch augenblicklich alles weiß und vor Wut tobt.

---

## 5. Fünf-Schichten-Enthüllung (`L1_hook` -> `L5_resonance`)

Der schnellste Weg, eine starke Figur im Fortsetzungsroman zu verschenken, ist nicht flaches Worldbuilding — sondern **zu frühes Aufdecken aller Karten**. Wer Traumata, Geheimnisse und Endentscheidungen ablädt, bevor Leser eine Bindung zur Oberfläche aufbauen, verspielt jede Wirkung. Steuere Informationen in fünf Schichten:

| Schicht | Enum | Kernaufgabe | Rote Linie vor dem Schreiben |
| :--- | :--- | :--- | :--- |
| **Schicht 1** | `L1_hook` | Einen klaren optischen oder verhaltensbezogenen Haken setzen | Keine langen Leidensmonologe oder Geheimherkünfte beim ersten Auftritt |
| **Schicht 2** | `L2_daily` | Wärme über Alltagsreibung, kleine Macken und gemeinsame Aufgaben sammeln | **Unverzichtbarer Speicher**: Drama ohne L2 wirkt leer |
| **Schicht 3** | `L3_vulnerability` | Durch ein unerwartetes Detail einen Riss unter dem Panzer zeigen | Muss zu L1/L2-Gewohnheiten passen, kein Persönlichkeitswechsel |
| **Schicht 4** | `L4_pressure_choice` | Die Figur unter echtem Preis mit ihrer Lüge konfrontieren | Jede Wende kostet etwas; keine billige Heilung durch Zureden |
| **Schicht 5** | `L5_resonance` | Anfangswunsch und Bindung zu einem nachklingenden Abschluss führen | Wandel oder Tragik würdigen, ohne geschlossene Wunden auszuschlachten |

- **Antimuster in der Vorabprüfung**:
  1. **Dunkle Wende ohne L2-Alltag** (`needsL2WarmupBeforeDarkTurn`): erst mindestens ein Kapitel konkreten Alltag nachlegen, bevor L3/L4 gezündet wird.
  2. **Stillstand in L1** (`stagnantAtL1`): bleibt eine Kernfigur kapitelweise bei Floskeln und Funktion, rasch in L2 öffnen.
  3. **Lange Abwesenheit** (`longAbsent`): fehlende S/A-Figuren über Gerüchte, Relikte oder gezielte Rückkehr wieder verankern.
- **Optionale Tiefe für Stufe A**: Stufe S verlangt eine eigene `growth_curve`; Stufe A darf **optional** dieselbe Struktur samt `turning_points` mit Schicht und `regressions` führen.

---

## 6. Fünf Entwicklungsbögen (`arcType`) und Rückfälle (`regressions`)

Entwicklung ist nicht nur geradlinige Läuterung. Lege `soulCraft.arcType` fest, damit spätere Prüfungen keine bewusste Kurve fehlbewerten:

1. **Positiver Entwicklungsbogen (`positive`)**: bricht die Lebenslüge (Lie) und zahlt den Preis für das echte Bedürfnis (Need).
2. **Flacher Wirkungsbogen (`flat_impact`)**: die Haltung der Hauptfigur steht fest und verändert das Umfeld (nicht als gefühlslosen Block schreiben).
3. **Desillusionierungsbogen (`disillusionment`)**: durchschaut den schönen Schein und trägt eine kältere Wahrheit wach weiter.
4. **Tragischer Abstiegsbogen (`fall`)**: klammert sich am Wendepunkt an die Lüge und steuert ins Verderben.
5. **Korruptionsbogen (`corruption`)**: erkennt die moralische Grenze klar und wählt bewusst die dunklere Lüge.

- **Rückfall-Regel (`regressions`)**: kaum jemand heilt in einem einzigen Schritt. Unter Verrat oder Hochdruck darf eine Figur in alte Panzer zurückfallen (`growth_curve.regressions`). **Rückfall ist kein Stilbruch** — er zeigt, dass Fortschritt immer wieder neu erkämpft werden muss.

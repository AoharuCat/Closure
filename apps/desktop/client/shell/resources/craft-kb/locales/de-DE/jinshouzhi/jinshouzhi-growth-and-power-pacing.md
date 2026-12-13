---
id: jinshouzhi-growth-and-power-pacing
title: "Wachstumskurven für Statuspanels, Systeme und Goldfinger sowie Schutz vor Power-Creep-Kollaps im Mittel- und Spätspiel"
craft_type: jinshouzhi
rating_scope: general
source: closure-wave10-core-kb-2026
summary: "Systematische Planung von Goldfinger-Wachstumskurven für Anfangs-, Mittel- und Spätphase sowie Strategien gegen Power-Creep; beschreibt im Detail die drei Modi von CustomSystemTables (singleton_kv / multi_row / append_ledger), neun numerische Spaltentypen, sieben Invarianten und Struktur-Upgrades via upgrade_schema. Trennt strikt zwischen strukturell ausgelöstem Voll-HUD und stiller Alltags-Fortschreibung, um die rechnerische Konsistenz dauerhaft abzusichern."
tags: [Goldfinger-Wachstumskurve, Power-Creep-Schutz, CustomSystemTables, HUD-Disziplin, Numerische Invarianten]
---

# Wachstumskurven für Statuspanels, Systeme und Goldfinger sowie Schutz vor Power-Creep-Kollaps im Mittel- und Spätspiel

> **Kernprinzip**: Je befriedigender der Spezialvorteil am Anfang zündet, desto schneller schlagen später Zahleninflation und „Seitenfüllerei per Statusfenster“ zurück. Ein langlebiges Langstrecken-System hält die Leserschaft vorne durch **abnehmenden Grenznutzen und Paradigmenwechsel** bei Laune und sichert hinten durch **strikte Datenstrukturen, Invarianten und sparsame HUD-Ausgabe**, dass nach einer halben Million Wörtern jede einzelne Zahl noch prüfbar bleibt und nichts miteinander kollidiert.

---

## I. Lebenszyklus des Goldfingers: Design einer dreistufigen Wachstumskurve

Wenn ein Vorteil vom ersten bis zum fünfhundertsten Kapitel immer nur nach dem Schema „Monster töten, Erfahrung sammeln, Punkte auf Angriff setzen“ funktioniert, ermüdet das Publikum schon nach hunderttausend Wörtern. Eine gesunde Entwicklungskurve zeigt einen **stufenweisen Paradigmenwechsel**, keine lineare Explosion ins Unermessliche:

| Lebenszyklus-Phase | Typischer Kapitelbereich | Zentraler Funktionsschwerpunkt | Zwingend einzubauende Engpässe oder Transformationsdruck |
| :--- | :--- | :--- | :--- |
| **Phase 1: Schneeball-Anlauf (Durchbruch & Überleben)** | Kapitel 1–30 | **Informationsvorsprung & präzise Verlustbegrenzung** – versteckten Wert erkennen, tödliche Fallen meiden, mit minimalem Einsatz das erste Startkapital hebeln | Extrem enges Kontingent, das gerade fürs Überleben reicht; hochprofitable Optionen tragen ein enormes Risiko der Enttarnung („Reichtum ohne Macht zieht Neider an“) |
| **Phase 2: Abnehmender Grenznutzen & Umbau (Vernetzung & Abwägung)** | Kapitel 31–150 | **Wechsel von „Eigenverstärkung“ zu „Hebel-Steuerung“** – reine Einzelwerte entscheiden keinen Kampf mehr; im Fokus stehen Ressourcenumwandlung, Team-Stärkung oder Informationsweberei | Reine Basisattribute stoßen an eine klare Decke; Upgrade-Kosten steigen geometrisch und zwingen den Protagonisten in weit riskantere Fraktionskämpfe um knappe Kernrohstoffe |
| **Phase 3: Paradigmenwechsel & Konvergenz (Regelumschreibung & Ablösung)** | Ab Kapitel 151 | **Das Werkzeug tritt in die zweite Reihe, das eigene Subjekt übernimmt** – der Goldfinger liefert keine fertigen Antworten oder Rohstärke mehr, sondern dient als höherer Regel-Kalkulator oder Fundament der eigenen Fraktion | Die „wahre Herkunft / der ultimative Preis“ des Vorteils rückt ans Licht; der Protagonist muss die Endfrage lösen: weiter vom System abhängig bleiben oder es absorbieren, abstreifen bzw. neu schmieden |

### Drei Bremsen gegen den „Dreifach-Crash der Zahleninflation“
1. **Multiplikation durch Addition ersetzen, Addition durch bedingte Schalter**: Vermeide leichtfertige Effekte wie „Alle Attribute × 10“; arbeite stattdessen mit „erhält beim Erfüllen bestimmter Umwelt- oder Kostenbedingungen eine mechanische Immunität oder das Erstschlagrecht“.
2. **Unverwässerbare Hartwährung (Engpass-Materialien) einführen**: Erfahrungspunkte und gewöhnliche Münzen lassen sich farmen, doch „Wegmarken / Kernschlüssel / Weltanerkennung“ für echte Stufensprünge müssen an nicht massenproduzierbare Handlungssingularitäten gebunden sein – kein endloses Kleinmonster-Grinden bis zum Halbgott.
3. **Alte Fähigkeiten verschmelzen statt wegwerfen**: Wenn ein früher Trumpf im Spätspiel an Feinden abprallt, nutze „Fusions-Upgrades oder veränderte Einsatzkontexte“ (etwa eine frühe Tarntechnik, die später mit Formationen gekoppelt zur „Kausalitätsabschirmung“ wird), statt sie ungenutzt verstauben zu lassen.

---

## II. `CustomSystemTables`: Ingenieursmäßige Buchführung und numerische Invarianten

Sobald eine Geschichte auf Statusfenster, Geisterader-/Ressourcenbücher, Questpunkte oder Sektenlager setzt, müssen prüfbare benutzerdefinierte Tabellen das bloße Raten aus dem Gedächtnis ersetzen:

### 1. Drei Tabellenmodelle mit klarer Aufgabenteilung
- **`singleton_kv` (Einzel-Schlüssel-Wert-Tabelle)**: Speichert ausschließlich den einen aktuellen Zustand des Protagonisten oder Hauptträgers – etwa das Hauptattribut-Panel, Haltbarkeit und Ladungsstand des gebundenen Fliegenden Schwertes oder die Gesamt-Reputation der Fraktion. Verlaufsdaten dürfen niemals in diese Einzeltabelle gestopft werden.
- **`multi_row` (Mehrzeilige Zustandstabelle)**: Verwaltet gleichartige, dynamisch wachsende oder schrumpfende Entitäten – etwa gelernte Fertigkeiten (Stufe / Beherrschung / Rest-Abklingzeit), Inventargegenstände oder gebundene Geistbestien und Doppelgänger. Jede Zeile braucht eine stabile `id` bzw. einen Primärschlüssel; wird eine Fertigkeit verändert, wird ausschließlich ihre Zeile aktualisiert.
- **`append_ledger` (Unveränderliches Buchungsjournal)**: Ein **ausschließlich ergänzendes** Audit-Protokoll – etwa Ein- und Ausgänge von Kausalschulden, Lebenszeit-Verbrauch oder Einlösungen großer Verdienste. Der Wert eines Journals liegt darin: Fragt ein Leser hundert Kapitel später „Woher hat der Protagonist plötzlich so viele Punkte?“, lässt sich jede einzelne Buchung lückenlos nachweisen.

### 2. Semantische Grenzen der neun Standard-Datenspalten
Beim Tabellenentwurf niemals alle Felder als freien Text oder ungebundene Zahl anlegen, sondern semantisch sauber zuordnen:
- **Kern-Skalen**: `level_progress` (mit Rangstufe sowie aktuellem Stand/Aufstiegsschwelle gegen bedeutungslose Level-999-Aufblähung), `bounded_meter` (Aktuell-/Maximal-Balken mit expliziter Unter- und Obergrenze, z. B. Leben / Verstand / Qi `120/200`).
- **Wirtschafts- und Zeitsteuerung**: `currency` (nicht-negative Ganz- oder Dezimalzahl für Geld/Punkte), `cooldown_timer` (strikter Countdown in Runden, Stunden oder Tagen, der mit jeder verstrichenen Kapitelzeit exakt heruntergezählt wird).
- **Zustands- und Logikfelder**: `enum` (endliche Auswahlliste wie „verdeckt / enttarnt / gesucht“), `boolean` (Freischaltschalter), `computed_formula` (rein abgeleitete Spalte wie Kampfwertung oder Traglastgrenze – **niemals manuell überschreiben**), `text` (knappe Merkmalsbeschreibung), `number` (regulär zählbare Größe).

### 3. Sieben Invarianten (`invariants`) als Schutzriegel gegen Logikfehler
Jede Zahlenänderung innerhalb eines Kapitels (Zugewinn, Verbrauch, Abrechnung) muss diese sieben eisernen Regeln erfüllen:
1. **Harte Unter- und Obergrenze (`min` / `max`)**: Währung, Lebensspanne und Haltbarkeit dürfen nicht ins Leere unter `0` fallen (sofern nicht ausdrücklich ein „Schulden-/Negativ-Verstand-Status“ mit Strafereignissen definiert ist).
2. **Dynamische Deckelung (`maxColRef`)**: Aktuelles Qi, Munition oder Ausdauer darf niemals den zugehörigen Wert in `max_mana` / `max_ammo` überschreiten; für Überfluss muss eine klare Umwandlungs- oder Verlustregel existieren.
3. **Monotonie-Wahrung (`monotonic`)**: Kumulative Gesamttötungen, verstrichene Lebensjahre oder historische Kausalschulden als **strikt wachsende** Felder dürfen durch Umformulierungen oder Rechenfehler niemals rückwärts springen.
4. **Freischalt-Vorbedingung (`requireUnlockedCol`)**: Bevor die Meisterschaft einer höheren Technik steigt oder ein Teilsystem verbraucht wird, muss der zugehörige Freischaltschalter bzw. Stufenrang wahr sein.
5. **Abklingzeit-Nullprüfung (`cooldown_ready`)**: Solange ein Abkling-Timer nicht auf null steht, darf der Protagonist im Text unter keinen Umständen „einfach noch einmal“ dieselbe Fähigkeit abfeuern.
6. **Zusammengesetzte Logik-Zusicherung (`assertion`)**: Zum Beispiel „aktuelle Gesamtlast ≤ Raumvolumen-Obergrenze“ oder „Anzahl gleichzeitig aktiver passiver Kerneffekte ≤ Anzahl geistiger Slots“.

---

## III. Versionssprünge und `upgrade_schema`: Die Kunst des langen Atems ohne Speicherstand-Löschung

Wenn ein Langzeitroman um Kapitel 150 vom „einfachen persönlichen Statuspanel“ zur „Regel-Deduktion oder Fraktionszentrale“ wächst, begehen viele Schreibende den Fehler, das alte System einfach über Bord zu werfen und neue Zahlen aus dem Nichts einzuführen – womit sämtliche frühen Daten entwertet werden.

Die saubere konstruktive Lösung ist ein **strukturelles Upgrade (`upgrade_schema` v1 → v2)**:
- **Historische Anker bewahren**: Die Endwerte der alten Felder werden als Anfangskonstanten oder Umrechnungsfaktoren in v2 übernommen (etwa: „Die in v1 angesammelten 10.000 weltlichen Verdienstpunkte werden im Verhältnis 100:1 in 100 Regelgewichts-Punkte für v2 verdichtet“; die alte Tabelle bleibt archiviert).
- **Inkrementell erweitern statt einreißen**: Ergänze nur die für den neuen Abschnitt nötigen Spalten (wie `rule_authority`, `exposure_heat`) oder neue Tabellen und migriere alte Fertigkeitszeilen nach expliziten „Sublimations-/Fusionsregeln“ – so spürt das Stammpublikum **kontinuierliches, gewachsenes Gewicht** statt eines billigen Redakteurs-Resets.

---

## IV. HUD-Ausgabedisziplin: Das Prinzip „Structural-Only Full HUD“

Nichts vertreibt Lesende in Systemromanen schneller als die „Textfüller-Müllzeit“, in der nach jedem besiegten Kleingeist oder jedem Schluck Wasser zwanzig Zeilen unveränderter Charakterwerte erneut abgedruckt werden.

### 1. Wann überhaupt ein vollständiges Statuspanel erscheinen darf
Halte dich strikt an die **strukturknoten-gesteuerte Ausgabe (Structural-Only Full HUD)** – im gesamten Buch ist ein komplettes oder zentrales Panel ausschließlich in diesen 3 Situationen erlaubt:
1. **Erstes Erwachen oder Freischaltung eines Kernmoduls (`first_awakening_or_unlock`)**: Erstmalige Etablierung des Panel-Rahmens, damit das Publikum die Spielregeln begreift.
2. **Großer Stufendurchbruch oder Architektur-Upgrade (`major_breakthrough_or_upgrade`)**: Bei einem Qualitätssprung, wirksamem `upgrade_schema` oder dem Hinzukommen eines ganzen taktischen Regelsets braucht die Leserschaft eine strukturierte Zwischenbilanz.
3. **Markante Handlungsbogen-Zäsur (`structural_arc_boundary`)**: Bestandsaufnahme aller Trümpfe vor einer großen Entscheidungsschlacht oder Rückkehr zur Vollstärke nach einer langen Unterdrückungsphase.

### 2. Stille Fortschreibung in Alltagskapiteln (`routine_delta`)
- In 95 % aller gewöhnlichen Kapitel ist **das Einfügen eines Vollpanels streng verboten**.
- Alltägliche Zahlenänderungen erfolgen entweder als **einzeiliger Mikrohinweis oder vollständig eingebettet in Körper- und Handlungsbeschreibung** (z. B. ein kurzes Aufleuchten am Sichtfeldrand `[Rest: 3/12]` oder rein physisch vermittelt: „Der letzte Hauch Kälte in seiner Handfläche versiegte, der linke Arm wurde bleischwer – vor morgen früh zur Hasenstunde ließe sich das nicht erneut erzwingen.“).
- Die Hintergrundtabelle verbucht jede einzelne Änderung präzise weiter, während der Erzähltext schlank und flüssig bleibt und das Eintauchen niemals zerreißt.

---

## V. Würdiger Abschluss: Wie der Goldfinger in den Ruhestand geht

Vor dem großen Finale muss die Beziehung zwischen Spezialvorteil und Protagonist sauber aufgelöst werden, damit am Ende nicht „der Cheat das Buch gewinnt und der Held nur eine leere Hülle ist“:
1. **Auflösung der übergeordneten Wahrheit**: Enthülle, warum der Vorteil ausgerechnet an diesen Protagonisten gebunden wurde (Vermächtnis eines Vorgängers, Selbstreparatur-Patch des Universums oder Köder einer höheren Entität), und erhebe „das System selbst“ zum zentralen Konflikt oder Verbündeten des Schlussbandes.
2. **Das Subjekt wächst über das Werkzeug hinaus**: Der bewegendste Schluss entsteht, wenn der Protagonist im entscheidenden Moment – weil das System menschliche Entscheidungen nicht berechnen kann oder der Preis untragbar wird – die Hilfe bewusst abschaltet oder verbrennt und den letzten Schlag allein aus gewachsenen Bindungen und eigenem Willen führt: **Das Werkzeug ist nur die Fähre; am Ufer angekommen ist der Mensch größer als das Boot.**

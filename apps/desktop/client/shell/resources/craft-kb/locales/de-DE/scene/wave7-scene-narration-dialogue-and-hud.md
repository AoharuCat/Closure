---
id: wave7-scene-narration-dialogue-and-hud
title: "Vierstufige Mikro-Szenenregie, Blockade-Lösungsbibliothek und Anti-Bläh-Disziplin für System-HUDs"
craft_type: qiaoduan
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Ordnet Schreibblockaden zunächst einem von 8 Konflikttypen zu und wählt aus 12 harten Aktionswegen sowie 4 Informations-Hebeln – ohne verdummendes Gerede. Jede Einzelszene folgt dem Mikro-4-Schritte-Muster: mindestens 2 physische Bühnenrequisiten aktiv einbinden, alle fünf Sinne mit Kriseninstinkt koppeln, Gefühle an konkrete Objekte auslagern und mobile-taugliche Atemabsätze unter 250 Zeichen/Wörtern halten. Systemtabellen über world_table_define unterliegen strikter HUD-Sparsamkeit: Vollansicht nur bei Erst-Erwachen, großem Durchbruch oder Bogenzäsur; Alltagsänderungen bleiben kompakte 1–2-Zeiler."
tags: [Szenenbau, Einzelszenen-Erzählung, Schreibblockade lösen, Sensorik & Psychologie, Absatzrhythmus, HUD-Disziplin]
---

# Vierstufige Mikro-Szenenregie × Blockade-Lösungsbibliothek × System-HUD-Disziplin

> Die mittlere Planung klärt: „Gegen wen wird in diesen fünf Kapiteln gekämpft und was steht auf dem Spiel?“ Die Mikro-Szenenregie klärt: **„Wie halten diese tausend Wörter das Auge des Publikums fest, ohne trocken wie ein Drehbuch zu klingen oder sich in endloser Wortfüllerei zu verlieren?“**

---

## I. Acht Konflikttypen und die 12+4-Bibliothek gegen Schreibblockaden

### 1. Stockt die Handlung, zuerst den genauen Blockadetyp bestimmen
① Harter Macht-/Ressourcenrückstand, ② Abriegelung wichtiger Informationen, ③ Offene Gesetze oder Sektenverbote, ④ Moralisches Dilemma rund um Loyalität oder Geiseln, ⑤ Innerer Verrat / Vertrauensbruch, ⑥ Unabwendbare Countdown-Frist, ⑦ Feindliches Gelände oder extreme Umwelt, ⑧ Verfahrene Pattsituation mehrerer Parteien.

### 2. Zwölf harte Aktionswege + vier Informationshebel (kein billiges Totreden)
- **12 harte Handlungswege**: Verdeckten Trumpf ziehen, Lücke im Regelwerk nutzen, Feindlager über Eigeninteressen spalten, dritte Macht als Klinge einsetzen, zentrales Druckmittel/Geisel sichern, Gelände- und Umweltfalle auslösen, mit Vertrag oder Siegelobjekt Druck ausüben, psychologische Schwachstelle zum Einknicken angreifen, Zeitfenster zum Abfangen nutzen, getarnt ins feindliche Hinterland eindringen, Zermürbungstausch erzwingen, Randziel opfern und sofort die Route wechseln.
- **4 Informations-Hebel**: Belauschen und Daten abgreifen, Scheinmanöver zum Herauslocken der Reaktion, falschen Köder auswerfen, alte Gegenstände und Rechnungsbücher kreuzprüfen, um Widersprüche aufzudecken.

---

## II. Mikro-4-Schritte-Ausführung pro Szene (vom Drehbuch zur vollen Immersion)

1. **Bühnenrequisiten praktisch bespielen**: Säulen im Saal, glitschiges Moos, kochendes Wasser in der Teekanne oder der Türspalt sind keine tapetenhafte Kulisse – in jedem Kampf oder Gespräch müssen **mindestens zwei konkrete physische Gegenstände aktiv in die Handlung eingreifen** (Tisch als Pfeilschild umwerfen, heißen Tee zur Sichtblockade schleudern, auf Dachziegel treten, um das Echo zu prüfen).
2. **Fünf Sinne + Kriseninstinkt verzahnen (keine trockene Bewegungsliste)**: Schreibe nicht bloß „Er zog das Schwert und stach zu, der andere wich aus“. Verwebe das Jucken von kaltem Wind auf schweißnasser Haut, metallischen Rostgeruch, verkrampfte Gelenke und den blitzartigen Gefahrensinn aus Kampferfahrung, sodass man direkt im Körper des Protagonisten steckt.
3. **Emotionen konsequent in reale Objekte verlagern**: Statt „Er war zutiefst schockiert und furchtbar nervös“, zeige: „Sein Daumen presste fester gegen die Teetasse, bis lauwarmer Tee über den Knöchel aufs Rechnungsbuch tropfte und einen halben Namen schwarz verwischte.“
4. **Atemrhythmus für mobiles Lesen (Absatzgrenze ≤ 250 Wörter)**: Keine bleischweren Textblöcke aus vier- oder fünfhundert Wörtern. Lass Dialog, knappe Körperaktion und kühle Gedankenanalyse im Wechsel atmen; der entscheidende Schlag eines Gefechts darf allein auf einer einzigen messerscharfen Kurzzeile sitzen.

---

## III. Eiserne Ausgaberegeln für benutzerdefinierte System-HUDs (gegen Bläh-Tabellen)

Arbeitet das Werk mit System, Attributen, Geisterstein-Konto oder Verstandesbalken (gesteuert über `world_table_define` / `world_table_mutate`), gilt für den Fließtext eisern: **Die Buchhaltung gehört in die Engine, die Anzeige gehorcht allein dem dramatischen Timing.**

| Szenen-Auslöser im Text | System-Trigger-Flag (`trigger`) | Erlaubte Darstellungsform im Fließtext |
| :--- | :--- | :--- |
| **Erstmaliges Erwachen des Goldfingers / Freischaltung eines neuen Moduls oder einer Tabelle** | `first_awakening_or_unlock` | **1 vollständiges Panel (Full HUD)** erlaubt, um Neugier und Spielregeln zu verankern |
| **Großer Stufendurchbruch / Klassenaufstieg / Struktur-Upgrade v1 → v2** | `major_breakthrough_or_upgrade` | **1 vollständiges neues Panel** erlaubt, um den Qualitätssprung greifbar einzulösen |
| **Abschlussbilanz eines großen Handlungsbogens / Bestandsaufnahme vor der Entscheidungsschlacht** | `structural_arc_boundary` | Ausschließlich an **großen Handlungsbogen-Grenzen (`narrative arc spans`)** einmalige Gesamtschau zulässig |
| **Alltägliche Zahlungen, kleine Erfahrungspunkte, Abkling-Ticks** | `routine_delta` | **Strenges Verbot vollständiger Attributtabellen!** Ebenso verboten ist jede starre Regel wie „alle 5 oder 10 Kapitel ein Voll-Panel“ – erlaube höchstens **1–2 kompakte Änderungszeilen** (z. B. `[Konto] Geistersteine -40 → 160｜Spaltstein-Hand Cooldown 2→1`) oder integriere es rein über Handlung |

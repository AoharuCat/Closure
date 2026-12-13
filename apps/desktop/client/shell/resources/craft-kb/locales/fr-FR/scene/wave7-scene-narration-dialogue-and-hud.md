---
id: wave7-scene-narration-dialogue-and-hud
title: "Narration microscopique en quatre temps par scène, boîte à outils de déblocage et discipline anti-remplissage du HUD"
craft_type: qiaoduan
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "En cas de blocage narratif, diagnostiquez d'abord l'obstacle parmi 8 classes de conflit avant de choisir entre 12 manœuvres dures et 4 leviers de renseignement, en proscrivant les résolutions par bavardage absurde. À l'échelle de la scène, exécutez quatre étapes microscopiques : impliquer >= 2 accessoires matériels réels dans l'action, synchroniser cinq sens et intuition de péril, projeter l'émotion sur des objets concrets et garder des paragraphes respirables <= 250 mots/signes pour lecture sur mobile. Pour les tables (world_table_define), n'affichez le HUD complet qu'aux éveils, grandes percées ou frontières d'arc, en limitant le quotidien à 1–2 lignes."
tags: [qiaoduan, "narration de scène", "déblocage d'intrigue", "psychologie sensorielle", "rythme des paragraphes", "discipline HUD"]
---

# Narration microscopique en 4 temps par scène × Arsenal de déblocage × Discipline du HUD

> La planification mésoscopique règle « qui affronter et quoi gagner sur cinq chapitres » ; la micro-scène règle « comment écrire ces mille mots pour que l'œil du lecteur ne décroche plus, sans sécheresse de scénario ni remplissage verbeux ».

---

## I. Huit classes de blocage et arsenal 12+4 pour relancer la scène

### 1. Quand l'intrigue coince, identifiez d'abord la nature de l'obstacle
① Écart brutal de force ou de ressources, ② information vitale verrouillée, ③ interdits de loi ou de règlement de secte, ④ dilemme moral d'affection ou d'otage, ⑤ trahison interne / ruine de confiance, ⑥ compte à rebours impératif, ⑦ terrain ou climat extrême, ⑧ impasse d'équilibre mutuel entre plusieurs factions.

### 2. Douze manœuvres dures + quatre voies de renseignement (proscrire les sermons naïfs)
- **12 actions dures** : abattre un atout caché, exploiter une faille littérale du règlement, semer la zizanie d'intérêts chez l'ennemi, utiliser une tierce puissance comme lame, prendre en otage une pièce matérielle ou humaine clé, tuer par le terrain ou l'environnement, contraindre par pacte ou sceau, fissurer le moral adverse, exploiter un décalage temporel, infiltrer l'arrière sous couverture, user l'ennemi à l'attrition ou lâcher un pion pour changer résolument de voie.
- **4 voies d'intelligence** : écoute clandestine, diversion d'essai pour sonder les défenses, faux appât pour ferrer un espion et recoupement d'archives ou de registres comptables pour pincer une incohérence.

---

## II. Exécution microscopique en 4 temps (passer du scénario sec à l'immersion)

1. **Accessoires de décor rendus actifs** : piliers de la salle, mousse glissante, bouilloire brûlante, fente du verrou ne sont pas du papier peint ; en duel comme en pourparlers, **faites participer physiquement au moins deux objets du décor à l'action** (renverser la table contre des flèches, jeter du thé bouillant pour aveugler, écraser une tuile pour sonder l'écho).
2. **Cinq sens + intuition simultanés (zéro chorégraphie sèche)** : ne écrivez pas « il dégaina, frappa et l'autre esquiva ». Incorporez l'air glacé qui pique la sueur, l'odeur ferreuse de rouille, les jointures raidies et ce pincement instinctif d'alarme acquis par expérience (sixième sens / instinct de danger) pour glisser le lecteur dans la peau du protagoniste.
3. **Toute émotion matérialisée dans des objets concrets** : plutôt que « il était très choqué et extrêmement nerveux », écrivez « son pouce serra l'anse de la tasse ; le thé tiède déborda sur ses phalanges et goutta sur le livre de comptes, noyant à moitié un nom sous l'encre noire ».
4. **Rythme de paragraphe mobile (respiration <= 250 mots ou équivalent)** : jamais de pavés noirs de quatre cents ou cinq cents mots d'un tenant ; alternez répliques, actions courtes et jugements secs à la ligne, et tranchez le coup fatal d'un duel par une phrase sèche d'une ligne.

---

## III. Règle d'airain d'affichage HUD des panneaux personnalisés (liste anti-remplissage)

Lorsque l'œuvre intègre un système, des attributs, un registre de pierres ou une jauge de santé mentale (pilotés via `world_table_define` / `world_table_mutate`), l'écriture doit obéir à une discipline stricte : **les calculs restent au code sous-jacent ; le texte n'affiche le tableau qu'aux instants dramatiques justifiés.**

| Instant narratif | Déclencheur système (`trigger`) | Format d'affichage autorisé dans le texte |
| :--- | :--- | :--- |
| **Premier éveil du système / déblocage d'un sous-système ou table** | `first_awakening_or_unlock` | Autorisé à afficher **1 fois le panneau complet (Full HUD)** pour fixer nouveauté et règles |
| **Percée majeure de royaume / changement de classe / mise à niveau v1→v2** | `major_breakthrough_or_upgrade` | Autorisé à afficher **1 fois le nouveau panneau complet** pour valider la métamorphose |
| **Bilan de fin de grande unité / revue avant bataille décisive** | `structural_arc_boundary` | Strictement limité aux nœuds de **frontière d'arc narratif (`narrative arc spans`)** pour un état complet unique |
| **Dépenses courantes, gains d'expérience, comptes à rebours** | `routine_delta` | **Interdiction absolue de coller la grande fiche complète !** Interdit d'instaurer « une fiche entière tous les 5 ou 10 chapitres » ; limitez-vous à **1–2 lignes compactes** (ex. `[Registre] Pierres -40 → 160｜Recharge Paume Brise-Roc 2→1`) ou fondez le delta dans l'action |

---
id: jinshouzhi-growth-and-power-pacing
title: "Courbe de progression des panneaux, systèmes et atouts spéciaux, et prévention de l'effondrement des échelles de puissance"
craft_type: jinshouzhi
rating_scope: general
source: closure-wave10-core-kb-2026
summary: "Planifie méthodiquement la courbe de croissance (début, milieu et fin de parcours) du « doigt d'or » ou atout spécial et les stratégies anti-inflation ; détaille les trois modes de CustomSystemTables (singleton_kv/multi_row/append_ledger), neuf classes de colonnes numériques, sept invariants d'intégrité et la norme de migration structurelle upgrade_schema, tout en séparant rigoureusement le HUD complet structurel des deltas quotidiens discrets pour préserver la cohérence comptable."
tags: ["courbe de progression d'atout", "anti-effondrement de puissance", CustomSystemTables, "sobriété du HUD", "invariants numériques"]
---

# Courbe de progression des panneaux, systèmes et atouts spéciaux, et prévention de l'effondrement des échelles de puissance

> **Positionnement central** : Plus l'atout spécial offert en ouverture procure de satisfaction facile, plus vite surviennent l'inflation numérique incontrôlée et le remplissage lassant de panneaux en milieu et fin de roman. Un système durable sur le long terme repose, côté récit, sur **des rendements décroissants et des sauts de paradigme**, et côté coulisses, sur **des structures de données strictes, des invariants vérifiables et un affichage sobre du HUD** pour qu'après cinq cent mille mots chaque chiffre reste auditable et cohérent.

---

## I. Cycle de vie de l'atout spécial : conception en trois phases de croissance

Si, du chapitre 1 au chapitre 500, un atout (« doigt d'or ») se borne éternellement à « tuer des monstres pour gagner de l'XP et monter l'attaque », le lecteur sature avant cent mille mots. Une courbe saine dessine une **transition de paradigme par paliers**, jamais une explosion linéaire exponentielle :

| Phase du cycle de vie | Plage typique de chapitres | Cœur fonctionnel | Goulet d'étranglement ou pression de mutation à introduire activement |
| :--- | :--- | :--- | :--- |
| **Phase 1 : Amorçage boule de neige (percée et survie)** | Chapitres 1–30 | **Asymétrie informative et coupe chirurgicale des pertes** — repérer la valeur cachée, esquiver les pièges mortels et débloquer le premier capital à faible coût | Plafond très bas, suffisant tout juste pour survivre ou manger ; les choix très rentables portent un risque extrême de trahison ou de convoitise mortelle |
| **Phase 2 : Rendements décroissants et mue (réseaux et arbitrages)** | Chapitres 31–150 | **Passage du « renforcement individuel » au « pilotage par levier »** — les bonus plats ne décident plus du sort des duels ; place à la conversion de ressources, au soutien d'équipe et au renseignement | L'empilement de stats de base bute sur un mur net ; le coût des niveaux explose en progression géométrique, forçant le protagoniste à entrer dans des jeux de factions plus risqués pour acquérir des composants rares |
| **Phase 3 : Saut de paradigme et convergence (réécriture des lois et émancipation)** | Chapitre 151 et au-delà | **L'outil recule au second plan ; la souveraineté du sujet prend les commandes** — l'atout ne livre plus de solutions ni de force brute directes, mais sert de calculateur de lois supérieures ou de socle à une faction | La « vérité d'origine / le prix ultime » de l'atout émerge au grand jour ; le protagoniste doit trancher l'enjeu final : « demeurer soumis à l'atout, ou bien l'absorber, s'en détacher ou le refondre » |

### Trois freins contre la « triple débâcle de l'inflation numérique »
1. **Remplacer les multiplicateurs par des additions, puis les additions par des interrupteurs conditionnels** : évitez les modificateurs sauvages de type « toutes stats ×10 » ; préférez « sous telle condition de terrain ou moyennant tel coût, confère une immunité mécanique ou l'initiative absolue ».
2. **Introduire une monnaie dure non diluable (composants de goulot)** : l'XP ou l'or ordinaires peuvent se farmer, mais les « balises de voie / clés maîtresses / reconnaissances du monde » requises pour changer de grand rang doivent être liées à des singularités narratives non reproductibles en masse, empêchant de fabriquer des demi-dieux en enchaînant des sbires.
3. **Retirer les anciennes capacités par fusion, jamais par oubli** : lorsqu'une technique phare du début ne perce plus les ennemis tardifs, recyclez-la via « fusion évolutive / changement de contexte d'usage » (une furtivité précoce couplée plus tard à des matrices pour créer un « camouflage causal ») au lieu de la laisser prendre la poussière.

---

## II. Registres d'ingénierie `CustomSystemTables` et invariants numériques

Dès qu'une œuvre s'appuie sur des panneaux, livres de veines spirituelles ou de ressources, points de mission ou dépôts de secte, remplacez les chiffres improvisés de mémoire par des tables auditables :

### 1. Trois structures de table selon leur rôle
- **`singleton_kv` (table clé-valeur unique)** : ne conserve que l'état actuel unique du protagoniste ou d'un support central — panneau principal d'attributs, durabilité et charge de l'épée liée, tableau global de réputation. Interdiction d'y entasser des historiques.
- **`multi_row` (table d'état multi-lignes)** : stocke des entités homogènes susceptibles d'être ajoutées ou retirées — liste de compétences acquises (rang / maîtrise / temps de recharge restant), inventaire portable, escouade de créatures ou clones liés. Chaque ligne possède un `id` ou une clé primaire stable pour ne modifier que la ligne visée.
- **`append_ledger` (grand livre en ajout seul)** : journal d'audit **en écriture seule sans modification rétroactive** — mouvements de dette karmique, usure d'espérance de vie, échanges majeurs de mérites. Sa force : cent chapitres plus tard, si un lecteur demande « d'où sortent tous ces points ? », l'auteur ouvre le grand livre et justifie chaque ligne jusqu'à la source.

### 2. Frontières sémantiques des neuf classes standards de colonnes
Lors de la création des tables, évitez de tout laisser en texte libre ou en nombres sans garde-fou ; affectez chaque colonne à son type exact :
- **Échelles cardinales** : `level_progress` (palier + seuil actuel/suivant, évitant les niveaux 999 insipides), `bounded_meter` (jauge bornée explicite actuel/max, comme vie/santé mentale/énergie `120/200`).
- **Verrous économiques et temporels** : `currency` (monnaie ou points non négatifs), `cooldown_timer` (compte à rebours strict en tours, heures ou jours décrémenté selon le temps réellement écoulé d'un chapitre à l'autre).
- **État et logique** : `enum` (énumération finie, ex. « tapi / exposé / recherché »), `boolean` (verrou de déblocage), `computed_formula` (colonne purement calculée, comme score de combat ou capacité de charge — **interdiction de falsifier manuellement le résultat calculé**), `text` (court trait descriptif) et `number` (valeur comptable courante).

### 3. Sept invariants (`invariants`) contre les incohérences chiffrées
Toute mise à jour numérique dans un chapitre (gain, dépense ou règlement) doit satisfaire ces contraintes (6 familles clés incluant le couple `min`/`max`) :
1. **Bornes strictes `min` / `max`** : monnaies, durée de vie et durabilité ne descendent jamais sous `0` par découvert fantôme (sauf si la table prévoit explicitement un état « dette / santé mentale négative » déclenchant une pénalité).
2. **Plafond dynamique `maxColRef`** : mana, munitions ou endurance actuels ne dépassent jamais leur colonne `max_mana` / `max_ammo` ; tout débordement suit une règle claire de conversion ou de perte.
3. **Conservation monotone `monotonic`** : les compteurs strictement croissants (total d'éliminations, années vécues consommées, dette causale historique) ne reculent jamais suite à une réécriture ou une erreur d'addition.
4. **Dépendance préalable `requireUnlockedCol`** : avant d'augmenter la maîtrise d'un art avancé ou de puiser dans un sous-système, le verrou ou palier requis doit être vrai.
5. **Verrou de recharge `cooldown_ready`** : tant que le compteur de recharge n'est pas à zéro, le récit ne peut en aucun cas montrer le protagoniste relancer cette capacité par distraction.
6. **Assertion logique composée `assertion`** : par exemple « masse totale actuelle <= capacité du stockage spatial » ou « nombre d'effets passifs actifs <= emplacements mentaux disponibles ».

---

## III. Montée de version et `upgrade_schema` : l'art d'évoluer sans réinitialiser la partie

Arrivés vers le chapitre 150, de nombreux longs récits font muter l'atout d'un « panneau personnel débutant » vers un « moteur d'inférence de lois / centre de commandement de faction ». L'erreur fréquente consiste à jeter l'ancien système pour inventer de nouveaux chiffres ex nihilo, rendant caducs tous les acquis précédents.

La bonne méthode technique consiste à exécuter une **migration de schéma (`upgrade_schema` v1 → v2)** :
- **Préserver les ancres historiques** : les valeurs finales figées des anciens champs doivent être héritées comme constantes initiales ou coefficients de conversion dans la v2 (ex. « les 10 000 points de mérite mortel accumulés en v1 se replient au taux 100:1 en 100 points de poids normatif v2 », tout en archivant l'ancienne table).
- **Extension incrémentale plutôt que table rase** : ajoutez uniquement les colonnes ou tables exigées par la nouvelle phase (`rule_authority`, `exposure_heat`) et migrez les anciennes compétences via des règles claires de « sublimation / fusion », donnant aux fidèles lecteurs **le poids d'une continuité organique** au lieu d'un ravalement forcé.

---

## IV. Discipline d'affichage du HUD : principe Structural-Only intégral

Rien ne fait plus fuir le lecteur que le remplissage paresseux consistant à recopier vingt lignes inchangées d'attributs après chaque menu monstre abattu ou gorgée d'eau bue.

### 1. Quand l'affichage complet du panneau reste autorisé
Respectez strictement le régime **Structural-Only Full HUD**, qui n'autorise le panneau complet ou principal que dans **3 situations** sur toute l'œuvre :
1. **Éveil initial ou déblocage d'un module central (`first_awakening_or_unlock`)** : installe le cadre et enseigne les règles au lecteur.
2. **Grande percée de royaume ou refonte d'architecture (`major_breakthrough_or_upgrade`)** : lors d'une mutation qualitative, d'un `upgrade_schema` ou d'un nouvel arsenal tactique, livre un bilan de palier.
3. **Frontière majeure d'arc narratif (`structural_arc_boundary`)** : inventaire complet des cartes avant une grande bataille décisive ou lors de la levée définitive d'une longue période de restriction.

### 2. Principe du delta silencieux dans les chapitres ordinaires (`routine_delta`)
- Dans 95 % des chapitres courants, **il est formellement interdit de coller la fiche complète**.
- Les variations ordinaires passent par **une micro-alerte d'une ligne ou se fondent dans le ressenti physique** (un bref éclat discret `[Reste : 3/12]`, ou directement par sensation : « Lorsque s'épuisa le dernier filet glacial dans sa paume, son bras gauche pesa soudain comme du plomb — impossible de relancer avant l'aube du lendemain »).
- La table sous-jacente met à jour chaque variation avec exactitude pendant que la prose reste nerveuse et fluide.

---

## V. Clôture de fin de récit : comment mettre l'atout à la retraite avec panache

Avant le grand final d'une longue série, réglez le rapport de souveraineté entre protagoniste et atout pour éviter l'impression que « le système a tout gagné à la place d'une coquille vide » :
1. **Bouclage de la vérité supérieure** : révélez pourquoi l'atout s'était lié précisément à lui (legs d'un aîné, correctif d'auto-réparation cosmique ou appât d'une entité supérieure), haussant la nature même de l'outil au rang d'enjeu ou d'allié du tome final.
2. **Le sujet dépasse l'outil** : le dénouement le plus bouleversant montre le protagoniste couper ou consumer volontairement son assistance à l'instant suprême — parce que le système ne sait pas calculer un choix humain ou exige un prix inacceptable — afin de porter l'ultime coup grâce aux liens tissés et à sa propre volonté forgée : **l'outil n'est que la barque ; une fois sur la rive, l'homme vaut plus que le bateau.**

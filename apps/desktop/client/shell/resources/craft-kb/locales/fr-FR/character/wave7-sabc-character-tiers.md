---
id: wave7-sabc-character-tiers
title: "Budget de personnages S/A/B/C, frontières des acteurs autonomes et protocole de promotion des seconds rôles"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Applique un budget de fiche en quatre rangs selon le temps de présence : le rang S requiert 6 ancres complètes + courbe d'évolution ; le rang A exige 4 ancres + graine npcAutonomy en lecture seule ; le rang B se limite à 3 ancres légères ; le rang C ne conserve que trois champs minimalistes (roleTag/speechTic/oneLineAnchor) avec interdiction d'entrer en L0 ou dans l'horloge hors champ. Normalise les trois sous-types de dramaticMisalignment, l'élagage physique des angles morts cognitifs dans CognitionGraph et la validation de promotion B->A après rédaction."
tags: [character, "hiérarchie SABC", "budget de détail", "promotion des seconds rôles", "prévention OOC", "optimisation de contexte", "acteurs autonomes", "décalage dramatique", "isolation cognitive"]
---

# Budget de détail S/A/B/C, frontières des acteurs autonomes et promotion des seconds rôles

> L'erreur fréquente des romans au long cours est de « doser l'effort partout à l'identique » : rédiger cinq cents mots d'enfance tragique pour un tenancier de maison de thé présent trois lignes, saturant la fenêtre de contexte de scories, tout en laissant à l'antagoniste principal un vague « fourbe et sournois ». **Le temps de présence dicte la profondeur de fiche et le budget verrouille la densité mémorielle ; seuls les rangs S/A actifs entrent comme « acteurs autonomes » dans l'horloge de simulation du monde en arrière-plan, tandis que les rangs B/C restent à zéro calcul d'horloge et zéro bruit d'interface.**

---

## I. Tableau comparatif des critères obligatoires sur quatre rangs

| Rang | `characterTier` | Statut narratif | Ancres structurelles requises (tout manquement invalide le rang) | Zone de gaspillage proscrite |
| :--- | :--- | :--- | :--- | :--- |
| **Rang S** | `S` (`macro`) | Protagoniste, adversaire ultime de l'œuvre, partenaire n° 1 / héroïne centrale (**acteur autonome central**) | **6 ancres majeures + 1 courbe d'évolution (`growth_curve`), avec `npcAutonomy` / `dramaticMisalignment` au besoin** :<br>1. Désir et lignes rouges (`coreDesire` / `coreFear` / `oocAnchors`)<br>2. Façade-fond et méthode (`surface` / `innerTruth` / `personaApproach`)<br>3. Événements traumatiques clés (`keyPastEvents`)<br>4. Voix et manies comportementales (`speechStyle` / `behaviorStyle` / `catchphrases`)<br>5. Physique et repères visuels (`visualSignature` / `attireAndDemeanor` / `habitualGesture`)<br>6. Emploi fonctionnel + arêtes fortes dans le graphe relationnel | Omettre `oocAnchors`, causant revirements arbitraires ou perte soudaine de lucidité en crise ; ignorer les angles morts de `CognitionGraph` |
| **Rang A** | `A` (`meso`) | Grand antagoniste d'arc, pilier de faction, allié ou rival puissant (**gros des acteurs autonomes**) | **4 ancres majeures + agenda autonome `npcAutonomy` (`dramaticMisalignment` et `growth_curve` indépendante en option)** :<br>1. Emploi fonctionnel + approche de caractérisation<br>2. Désir intéressé actuel + ligne rouge<br>3. Repère vocal/visuel marquant<br>4. `npcAutonomy` (objectif hors scène `independentAgenda`, supériorité locale `localSuperiority`, plafond de ressources `resourceCeiling`, seuil de retournement `flipPrerequisites`) | Personnage figurant qui attend figé sur place que le protagoniste vienne le défier ; laisser la simulation de fond écraser directement la fiche |
| **Rang B** | `B` (`micro`) | Assistant récurrent d'arc, informateur du marché noir, subalterne régulier d'un rival | **3 ancres légères** :<br>1. Intérêt personnel immédiat (cupidité/survie/promotion)<br>2. Un tic physique ou trait visuel distinctif<br>3. Un trait cardinal en une phrase + fonction | Inventer des traumas hors intrigue principale, une courbe d'évolution indépendante ou un calcul d'horloge hors champ |
| **Rang C** | `C` (`micro`) | Passant, garde, garçon d'auberge, chair à canon d'un seul chapitre | **3 champs minimalistes (intégrés dans `details`)** :<br>- `roleTag` (étiquette de rôle)<br>- `speechTic` (tic verbal en une ligne)<br>- `oneLineAnchor` (un point d'accroche gestuel ou physique) | **Interdiction absolue d'entrer dans le préfixe L0**, interdiction de rédiger de longues biographies ou des arêtes inutiles |

---

## II. Échelle de promotion post-rédaction (C → B → A → S) et détection B→A

En publication feuilleton, il arrive souvent qu'un figurant improvisé séduise ou prenne naturellement de l'ampleur. Le nœud statistique post-écriture (`mention-ledger-node`) et les recommandations de promotion (`PromotionRecommendation`) orchestrent une **montée en gamme incrémentale**, dans le strict respect de `AuthorLock` (aucune recommandation sur fiche verrouillée, jamais de réécriture silencieuse de `characterTier`) :
1. **Promotion C → B** : un même personnage C apparaît de manière continue ou cumulée dans **>= 3 chapitres** (ou reçoit une mention dense avec transaction ou changement d'état dans un chapitre). On conserve nom, tic verbal et repère visuel précédents en ajoutant un intérêt égoïste actuel et un trait comportemental stable.
2. **Promotion B → A (détection principale de montée organique)** : dès que l'un des signaux suivants se déclenche, un discret bandeau **`[✨ Promouvoir au rang A d'acteur autonome]`** s'affiche sur la page de fiche :
   - Apparition formelle sur **>= 4 chapitres**, ou sur **>= 3 chapitres** avec **>= 15 mentions cumulées** / **>= 2 chapitres** avec changement d'état ;
   - **Ou création de `>= 2` arêtes causales valides avec un personnage central de rang S dans `CharacterGraph` (`derived + undercurrent`) et présence formelle dans `>= 2` chapitres** (un rang C cumulant `>= 2` arêtes causales vers un S avec changement d'état ou haute fréquence déclenche aussi une évaluation).
   - **Ce n'est qu'après confirmation explicite de l'auteur** que la fiche passe en `'A'` et complète de manière incrémentale les quatre piliers de `npcAutonomy`, entrant officiellement dans l'horloge des courants souterrains ; nom, tic, apparence et arêtes demeurent intacts.
3. **Promotion A → S** : présence durable sur plusieurs tomes (p. ex. `>= 8` chapitres à fort poids) prenant en charge un fil émotionnel majeur ou accédant au statut d'antagoniste principal. Compléter les 6 ancres et une `growth_curve` autonome ; si `AuthorLock` (comme `lockScope: 'core_identity'`) est actif, n'ajouter que les évolutions neuves sans jamais réécrire le canon établi.

---

## III. Lignes rouges au démarrage et avant la rédaction

- **Protagoniste complet dès le départ** : avant d'écrire le premier chapitre doivent exister au moins 1 fiche S complète pour le protagoniste (avec `growth_curve`) et 1 antagoniste central S/A pour le premier arc.
- **Relations dans le graphe, jamais entassées dans la fiche** : inimitiés, liens maître-disciple, secrets d'imposture et dettes s'inscrivent sur les arêtes du graphe d'entités, jamais en longs paragraphes résumant leur passé à l'intérieur des fiches.
- **Principe du plan en lecture seule pour `npcAutonomy`** : le bloc `npcAutonomy` des fiches S/A sert uniquement de graine en lecture seule au moteur `WorldClockEngine` pour calculer les coups hors scène (`plan d'action hors scène`). Toute simulation en arrière-plan écrit dans une table dédiée aux courants souterrains et **n'écrase jamais à rebours le corps de la fiche** (préservant notamment `AuthorLock`) ; lorsque la pression de trahison `currentPressure` atteint `80+`, une alerte de défection imminente s'allume, et `100` déclenche la rupture.

---

## IV. Trois systèmes de caractérisation × Décalage dramatique (`dramaticMisalignment`) × Angles morts de `CognitionGraph`

### 1. Les trois systèmes de caractérisation (`personality.personaApproach`)
- **`Caractérisation par trait extrême`** : pousse un trait unique à son paroxysme et le tient à 100 % en actes pour accrocher d'emblée le lecteur (on peut ensuite creuser sa genèse ou son contraste pour éviter la caricature plate).
- **`Contraste surface-profondeur`** : `surface` (apparence extérieure) et `innerTruth` (vérité intime) s'opposent, mais découlent d'un même trauma et désir profond, offrant des retournements organiques et crédibles.
- **`Décalage dramatique` (champ structuré `dramaticMisalignment`)** : exploite la friction entre traits/compétences intérieurs et scène/statut/masque extérieurs pour catalyser un ressort dramatique naturel, divisé en trois sous-types (`kind`) :
  1. **`skill_scene_mismatch` (décalage compétence-scène)** : expertise ou constitution singulière en contraste brutal avec la situation immédiate (ex. : anatomie moderne face à un golem alchimique, ou absence innée de peur dans un huis clos surnaturel oppressant) ;
  2. **`identity_value_mismatch` (décalage statut-valeurs)** : valeurs intérieures authentiques en conflit frontal avec le rang social apparent (ex. : esprit d'une droiture inflexible réincarné en jeune noble débauché) ;
  3. **`forced_persona_contrast` (contraste masque-nature)** : rôle de façade imposé par nécessité qui se fissure sous certains déclencheurs pour révéler le vrai naturel (ex. : homme austère contraint de jouer les notables lubriques en mission et dévoilant sa véritable stature pour contre-attaquer au moment critique).
  - Champs enregistrés : `kind`, `innerTraitOrSkill` (trait ou compétence intérieurs), `outerRoleOrContext` (rôle, contexte ou masque extérieurs), `triggerSceneCues` (1 à 6 indices contextuels) et `expectedIronyPayoff` (effet ironique ou renversement attendu). La compilation pré-rédaction (`world-sim-precheck`) et le nœud de relecture (`multi-review-node`) apparient de manière déterministe `triggerSceneCues` et injectent automatiquement `dramaticMisalignmentCue` en cas de correspondance.

### 2. Contrainte d'angles morts de `CognitionGraph` (interdiction de l'omniscience des antagonistes)
- **Verrou physique strict** : avant chaque simulation d'acteurs autonomes dans `WorldClockEngine` ou simulation du plateau mondial dans `DeepInquiry`, le système appelle `CognitionGraph` pour élaguer physiquement les secrets du protagoniste face auxquels le personnage est `unaware`, les complots tiers et les ondes causales `in_transit` non encore parvenues à destination, plaçant ses erreurs de jugement `false_belief` / `deceived` en premier critère décisionnel.
- **Contre la « télépathie » et la « poste instantanée »** : l'antagoniste ne peut calculer le meilleur coup qu'avec les informations qu'il détient réellement ; le tiroir par chapitre et les cartes de sous-texte signalent `[Angle mort N]` (`cognitiveBlindSpots`), couplés aux délais de propagation géographique, afin d'éradiquer à jamais le défaut du « coup monté dans une ville frontalière dont le patriarche à dix mille lieues est informé et furieux dès le chapitre suivant ».

---

## 5. Révélation en cinq couches (`L1_hook` -> `L5_resonance`)

La manière la plus sûre de gâcher un bon personnage dans un feuilleton n'est pas le manque de profondeur, mais d'**abattre toutes ses cartes trop tôt**. Déverser traumas, secrets et choix finaux avant que le lecteur ne s'attache à la surface vide l'émotion. Dosez l'exposition en cinq strates :

| Couche | Enum | Rôle central | Ligne rouge avant écriture |
| :--- | :--- | :--- | :--- |
| **Couche 1** | `L1_hook` | Poser un repère visuel ou comportemental immédiat | Éviter les monologues tragiques ou origines secrètes dès la première scène |
| **Couche 2** | `L2_daily` | Nourrir le lien par des manies, frottements et gestes quotidiens | **Réserve indispensable** : basculer vers le drame sans L2 sonne faux |
| **Couche 3** | `L3_vulnerability` | Révéler une fissure sous l'armure via un détail inattendu | Rester cohérent avec les réflexes L1/L2 sans changer de personne |
| **Couche 4** | `L4_pressure_choice` | Pousser le personnage face à son mensonge au prix fort | Tout tournant se paie ; refuser l'absolution par simple discours |
| **Couche 5** | `L5_resonance` | Faire écho au souhait initial et au lien dans une sortie mémorable | Respecter la mue ou la tragédie sans essorer une plaie refermée |

- **Antipatrons à surveiller avant écriture** :
  1. **Virage sombre sans préparation L2** (`needsL2WarmupBeforeDarkTurn`) : insérer au moins un chapitre de scènes quotidiennes concrètes avant d'activer L3/L4.
  2. **Enlisement en L1** (`stagnantAtL1`) : si un personnage majeur ne répète que tics et fonctions, passez rapidement à L2.
  3. **Longue absence** (`longAbsent`) : reconnecter les personnages S/A absents par rumeurs, objets, échos ou retour motivé.
- **Courbe optionnelle en rang A** : le rang S exige une `growth_curve` indépendante ; le rang A peut tenir **en option** la même structure (`turning_points` avec couche et `regressions` sous pression).

---

## 6. Cinq types d'arc (`arcType`) et rechutes (`regressions`)

L'évolution ne se résume pas à une rédemption linéaire. Indiquer `soulCraft.arcType` protège l'intention face aux relectures :

1. **Arc positif (`positive`)** : brise la croyance erronée (Lie) et paie le prix du vrai besoin (Need).
2. **Arc plat d'impact (`flat_impact`)** : la conviction du héros est déjà stable et reconfigure les arcs des autres (ne pas le rendre inerte).
3. **Arc de désillusion (`disillusionment`)** : perce l'illusion mais découvre une vérité plus froide avec laquelle il faut continuer de vivre.
4. **Arc de chute tragique (`fall`)** : s'accroche au mensonge au moment clé et file vers sa perte.
5. **Arc de corruption (`corruption`)** : voit clairement la limite morale et embrasse volontairement le mensonge sombre.

- **Règle des rechutes (`regressions`)** : on guérit rarement en une seule scène. Sous trahison ou forte tension, autorisez le retour temporaire aux vieilles armures (`growth_curve.regressions`). **La rechute n'est pas une incohérence** : elle prouve qu'un progrès se regagne sous le feu.

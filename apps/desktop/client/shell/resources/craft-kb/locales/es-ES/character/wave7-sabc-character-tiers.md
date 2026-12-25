---
id: wave7-sabc-character-tiers
title: "Presupuesto de personajes S/A/B/C, límites de actores autónomos y protocolo de ascenso de secundarios"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Aplica un presupuesto de ficha en cuatro niveles según el peso narrativo: el rango S exige 6 anclas completas + arco de crecimiento; el A, 4 anclas + semilla npcAutonomy de solo lectura; el B se limita a 3 anclas ligeras; y el C conserva únicamente tres campos mínimos (roleTag/speechTic/oneLineAnchor) con acceso prohibido al nivel L0 y al reloj en segundo plano. Regula los tres subtipos de dramaticMisalignment, el recorte físico de puntos ciegos cognitivos en CognitionGraph y el flujo de confirmación de ascenso B->A tras la escritura."
tags: [character, "clasificación SABC", "presupuesto de detalle", "ascenso de secundarios", "prevención OOC", "optimización de contexto", "actores autónomos", "desalineación dramática", "aislamiento cognitivo"]
---

# Presupuesto de detalle en niveles S/A/B/C, límites de actores autónomos y ascenso de secundarios

> El mayor error al escribir ficción larga es repartir el esfuerzo por igual: dedicar quinientas palabras a la infancia trágica de un posadero que aparece tres líneas, atiborando la ventana de contexto con lastre, y dejar en cambio al antagonista principal con un escueto «astuto y siniestro». **El peso en escena determina la profundidad de la ficha y el presupuesto blinda la densidad de memoria; solo los rangos S/A activos entran como «actores autónomos» en la simulación de reloj del mundo en segundo plano, mientras los rangos B/C operan con cero cálculo temporal y cero ruido de interfaz.**

---

## I. Tabla comparativa de requisitos por nivel de ficha

| Nivel | `characterTier` | Estatus del personaje | Anclas estructurales obligatorias (la falta de una invalida el nivel) | Zona de despilfarro prohibida |
| :--- | :--- | :--- | :--- | :--- |
| **Nivel S** | `S` (`macro`) | Protagonista, antagonista final de la obra, compañero principal / coprotagonista clave (**actor autónomo nuclear**) | **6 anclas centrales + 1 arco de evolución (`growth_curve`), más `npcAutonomy` / `dramaticMisalignment` según proceda**:<br>1. Deseo y límites (`coreDesire` / `coreFear` / `oocAnchors`)<br>2. Fachada-trasfondo y método (`surface` / `innerTruth` / `personaApproach`)<br>3. Eventos traumáticos pasados clave (`keyPastEvents`)<br>4. Voz y hábitos conductuales (`speechStyle` / `behaviorStyle` / `catchphrases`)<br>5. Rasgos físicos y sellos memorables (`visualSignature` / `attireAndDemeanor` / `habitualGesture`)<br>6. Rol funcional + aristas fuertes en el grafo de relaciones | Omitir `oocAnchors`, provocando incoherencias morales o pérdida súbita de inteligencia ante apuros; ignorar los puntos ciegos de `CognitionGraph` |
| **Nivel A** | `A` (`meso`) | Gran antagonista de arco, pilar de facción, aliado o rival poderoso (**grueso de actores autónomos**) | **4 anclas centrales + agenda autónoma `npcAutonomy` (`dramaticMisalignment` y `growth_curve` independiente opcionales)**:<br>1. Rol funcional + enfoque de caracterización<br>2. Deseo interesado actual + línea roja<br>3. Rasgo vocal y visual distintivo<br>4. `npcAutonomy` (objetivo independiente fuera de escena `independentAgenda`, superioridad local `localSuperiority`, techo de recursos `resourceCeiling`, umbral de deserción/giro `flipPrerequisites`) | Personajes utilería que esperan congelados en el tiempo hasta que el protagonista venga a retarlos; permitir que la simulación en segundo plano sobrescriba directamente la ficha |
| **Nivel B** | `B` (`micro`) | Asistente recurrente de arco, informante del mercado negro, subordinado frecuente del rival | **3 anclas ligeras**:<br>1. Interés egoísta inmediato (codicia/supervivencia/ascenso)<br>2. Un microgesto o rasgo físico característico<br>3. Un rasgo definitorio en una frase + posición funcional | Inventar traumas ajenos a la trama principal, arcos de evolución propios o cálculo de reloj fuera de escena |
| **Nivel C** | `C` (`micro`) | Transeúnte, guardia, mozo de taberna, carne de cañón de un capítulo | **3 campos minimalistas (integrados en `details`)**:<br>- `roleTag` (etiqueta breve de rol)<br>- `speechTic` (muletilla en una línea)<br>- `oneLineAnchor` (un punto de enganche visual o gestual) | **Prohibido entrar en el prefijo de memoria nuclear L0**; prohibido redactar biografías largas o aristas de relación inútiles |

---

## II. Escalera de ascenso post-escritura (C → B → A → S) y detección B→A

En las entregas serializadas es habitual que un figurante concebido al vuelo resulte carismático o gane protagonismo orgánico. El nodo estadístico tras la escritura (`mention-ledger-node`) y las sugerencias de ascenso (`PromotionRecommendation`) coordinan una **mejora incremental**, respetando estrictamente `AuthorLock` (las fichas bloqueadas no reciben sugerencias y jamás se sobrescribe `characterTier` en silencio):
1. **Ascenso C → B**: un mismo personaje C aparece de forma continua o acumulada **>= 3 capítulos** (o es mencionado con alta frecuencia en un capítulo manteniendo una transacción válida o cambio de estado). Se conservan nombre, muletilla y rasgo visual previos y se añade una motivación egoísta actual junto con un rasgo conductual estable.
2. **Ascenso B → A (motor principal de promoción orgánica)**: al cumplirse cualquiera de las señales siguientes, aparece en la ficha un aviso discreto **`[✨ Ascender a actor autónomo de nivel A]`**:
   - Aparición formal en **>= 4 capítulos**, o aparición en **>= 3 capítulos** con **>= 15 menciones acumuladas** / cambio de estado en **>= 2 capítulos**;
   - **O bien establece `>= 2` aristas causales válidas con un personaje nuclear de nivel S en `CharacterGraph` (`derived + undercurrent`) y cuenta con `>= 2` apariciones formales** (si un nivel C acumula `>= 2` aristas causales con un S acompañadas de cambio de estado o menciones frecuentes, también activa evaluación).
   - **Solo tras la confirmación explícita del autor** asciende a nivel `'A'` y completa de forma incremental los cuatro elementos de `npcAutonomy`, entrando oficialmente como actor autónomo en el reloj de corrientes ocultas; nombre, muletilla, aspecto y aristas previas se preservan intactos.
3. **Ascenso A → S**: presencia estable a lo largo de varios volúmenes (p. ej., `>= 8` capítulos con alto peso dramático) asumiendo una línea emocional principal o elevándose a antagonista central. Se completan las 6 anclas y su propia `growth_curve`; si existía `AuthorLock` (como `lockScope: 'core_identity'`), solo se amplía la evolución reciente, quedando prohibido reescribir retroactivamente los datos establecidos.

---

## III. Líneas rojas al iniciar la obra y antes de redactar

- **Protagonista listo desde el arranque**: antes de redactar el texto principal debe existir al menos 1 ficha S completa para el protagonista (con `growth_curve`) y 1 antagonista nuclear S/A para el primer arco.
- **Relaciones al grafo, no apiladas en la ficha**: enemistades, vínculos maestro-discípulo, secretos de identidad y deudas van a las aristas del grafo de entidades, nunca en parrafadas interminables dentro de la ficha resumiendo «qué ocurrió entre ambos en el pasado».
- **Principio de plano de solo lectura para `npcAutonomy`**: el bloque `npcAutonomy` de las fichas S/A sirve únicamente como semilla de solo lectura para que `WorldClockEngine` haga avanzar las jugadas fuera de escena (`plan de acción fuera de escena`). Toda inferencia en segundo plano se escribe en una tabla separada de corrientes ocultas y **jamás sobrescribe a la inversa el cuerpo de la ficha** (protegiendo especialmente `AuthorLock`); cuando la presión de traición `currentPressure` alcanza `80+`, se dispara la alerta de deserción inminente, y en `100` estalla la ruptura.

---

## IV. Tres sistemas de caracterización × Desalineación dramática (`dramaticMisalignment`) × Puntos ciegos en `CognitionGraph`

### 1. Los tres enfoques de caracterización (`personality.personaApproach`)
- **`Caracterización por rasgo extremo`**: lleva un único rasgo al límite y lo cumple al 100 % con hechos para fijar un gancho inmediato en el lector (luego puede profundizarse su justificación o contraste para no quedarse en mera caricatura superficial).
- **`Contraste fachada-trasfondo`**: `surface` (apariencia externa) e `innerTruth` (verdad interior) se contradicen en superficie, pero responden a un mismo trauma pasado y deseo nuclear, logrando giros con peso humano y sin fisuras.
- **`Desalineación dramática` (campo estructurado `dramaticMisalignment`)**: explota la fricción entre rasgos o habilidades internas del personaje y su entorno, estatus o máscara externa para catalizar drama orgánico; se divide en tres valores enumerados (`kind`):
  1. **`skill_scene_mismatch` (desfase habilidad-escena)**: pericia profesional o constitución especial en fuerte choque con el escenario inmediato (ej.: conocimientos modernos de anatomía frente a un gólem alquímico, o alguien inmune al miedo en un entorno de terror sobrenatural opresivo);
  2. **`identity_value_mismatch` (desfase identidad-valores)**: principios auténticos en choque frontal con la posición social aparente (ej.: alguien de rectitud intachable encarnado en un señorito libertino);
  3. **`forced_persona_contrast` (contraste máscara-naturaleza)**: una careta adoptada por obligación se resquebraja ante ciertos detonantes revelando el carácter verdadero (ej.: alguien íntegro y austero que finge ser un vividor untuoso para una misión y en el instante crítico desvela su verdadero temple para contraatacar).
  - Campos persistidos: `kind`, `innerTraitOrSkill` (rasgo o habilidad interna), `outerRoleOrContext` (rol, contexto o máscara externa), `triggerSceneCues` (de 1 a 6 pistas situacionales) y `expectedIronyPayoff` (retorno irónico o giro esperado). Tanto la compilación previa (`world-sim-precheck`) como el nodo de revisión (`multi-review-node`) emparejan de forma determinista `triggerSceneCues` e inyectan automáticamente `dramaticMisalignmentCue` al coincidir.

### 2. Restricción de puntos ciegos en `CognitionGraph` (prohibida la omnisciencia del antagonista)
- **Compuerta física obligatoria**: antes de ejecutar cada inferencia de actores autónomos en `WorldClockEngine` o simulación de tablero mundial en `DeepInquiry`, el sistema invoca `CognitionGraph` para podar físicamente los secretos del protagonista ante los cuales el personaje figura como `unaware`, las conspiraciones ajenas y las ondas causales `in_transit` que aún no han alcanzado su nodo destino, situando sus juicios erróneos `false_belief` / `deceived` como base prioritaria de decisión.
- **Contra la «telepatía» y la «mensajería instantánea»**: el antagonista solo puede calcular su jugada óptima a partir de la información que realmente conoce; el cajón por capítulos de la vista de escritura y las tarjetas previas de subtexto marcan `[Punto ciego N]` (`cognitiveBlindSpots`), coordinándose con el retardo de propagación en el mapa para erradicar para siempre el absurdo de «apenas tienden una emboscada en una ciudad fronteriza y al capítulo siguiente el patriarca a diez mil leguas ya lo sabe al instante y monta en cólera».

---

## 5. Revelación en cinco capas (`L1_hook` -> `L5_resonance`)

La forma más rápida de arruinar a un buen personaje en ficción serial no es la falta de trasfondo, sino **destapar todas las cartas demasiado pronto**. Volcar traumas, secretos y sacrificios antes de que el lector sienta apego por la superficie deja la emoción en el vacío. Dosifica la información en cinco capas:

| Capa | Enum | Función central | Línea roja previa |
| :--- | :--- | :--- | :--- |
| **Capa 1** | `L1_hook` | Plantar un rasgo visual o conductual inconfundible | No soltar monólogos trágicos ni orígenes ocultos en el debut |
| **Capa 2** | `L2_daily` | Acumular calidez con roces diarios, manías y tareas compartidas | **Calentamiento esencial**: pasar al drama sin L2 suena falso |
| **Capa 3** | `L3_vulnerability` | Mostrar una grieta bajo la coraza mediante un gesto inesperado | Debe encajar con los hábitos de L1/L2 sin cambiar de personalidad |
| **Capa 4** | `L4_pressure_choice` | Obligar a encarar la mentira bajo un coste real | Todo giro exige precio; prohibida la absolución gratuita por discurso |
| **Capa 5** | `L5_resonance` | Recoger el deseo inicial y el vínculo en un cierre con eco | Honrar el cambio o la tragedia sin exprimir una herida cerrada |

- **Antipatrones de diagnóstico previo**:
  1. **Giro oscuro sin calentamiento L2** (`needsL2WarmupBeforeDarkTurn`): añade al menos un capítulo de escenas cotidianas antes de activar golpes L3/L4.
  2. **Estancamiento en L1** (`stagnantAtL1`): si un personaje central repite solo coletillas y función durante varios capítulos, llévalo pronto a L2.
  3. **Ausencia larga** (`longAbsent`): reconecta a los personajes S/A ausentes mediante ecos, objetos, rumores o un regreso con propósito.
- **Curva opcional para nivel A**: el nivel S exige una `growth_curve` independiente; el nivel A puede mantener **de forma opcional** la misma curva estructurada, `turning_points` con capa y `regressions` bajo presión.

---

## 6. Cinco tipos de arco (`arcType`) y retrocesos (`regressions`)

La evolución no se reduce a redención lineal. Declarar `soulCraft.arcType` evita que la revisión castigue una trayectoria deliberada:

1. **Arco positivo (`positive`)**: rompe la mentira (Lie) y paga un precio real para abrazar la necesidad verdadera (Need).
2. **Arco plano de impacto (`flat_impact`)**: el protagonista ya sostiene una verdad firme y transforma a los secundarios al chocar con ellos (nunca lo escribas como una tabla sin pulso).
3. **Arco de desilusión (`disillusionment`)**: desmonta una ilusión reconfortante, pero la realidad resulta más fría y obliga a seguir adelante con esa herida lúcida.
4. **Arco de caída trágica (`fall`)**: se aferra a la mentira en el momento decisivo y avanza hacia su propia ruina.
5. **Arco de corrupción (`corruption`)**: ve la frontera moral con claridad y abraza conscientemente la mentira más oscura.

- **Regla de retrocesos (`regressions`)**: casi nadie sana de golpe. Ante traiciones o presión extrema, permite que el personaje regrese a viejas corazas o hábitos (`growth_curve.regressions`). **El retroceso no es incoherencia**: demuestra que el cambio debe volver a ganarse bajo fuego.

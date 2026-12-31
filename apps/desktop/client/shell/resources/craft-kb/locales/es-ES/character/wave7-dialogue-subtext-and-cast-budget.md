---
id: wave7-dialogue-subtext-and-cast-budget
title: "Subtexto en el diálogo, diferenciación de voces y límite de personajes en escena"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Limita los personajes con diálogo por escena a 2–4 (máximo 5) y degrada a los transeúntes a marcadores de fondo de nivel C con etiqueta profesional. Los diálogos cumplen estrictamente las cuatro leyes de hierro del subtexto: prohíbe el intercambio enciclopédico de trasfondo, exige agendas ocultas, inercia vocal y microgestos manuales en cada cruce, evitando el tono de narrador único o de chistoso generalizado. En escenas de lucimiento del protagonista, exige reacciones diferenciadas de al menos 2–3 estratos de interés (base, competidores y cúpula de poder)."
tags: [character, "subtexto", "tensión dialogada", "voz del personaje", "límite en escena"]
---

# Subtexto en el diálogo, diferenciación de voces y límite de personajes en escena

> Existe una prueba implacable para saber si un personaje está bien construido: **tapa los nombres y, leyendo apenas tres intervenciones suyas, comprueba si se distingue quién habla y qué beneficio intenta arrancarle en ese instante a su interlocutor.**

---

## I. El «candado de presupuesto cognitivo» por escena

- **Capítulos iniciales de oro y escenas estándar de combate o negociación**: mantén entre **2 y 4** los personajes con nombre que intervienen activamente para impulsar la trama, con un máximo absoluto de **5**.
- **¿Cómo escribir escenas multitudinarias sin generar caos?** El resto de figurantes se degradan de manera uniforme a marcadores de fondo de nivel C (empleando identificadores funcionales como «el mercader de hierbas bajo y rechoncho de primera fila» o «el discípulo exterior de guardia» en lugar de inventar nombres de relleno), concediéndoles una única réplica con rasgo gremial solo cuando haga falta reflejar asombro estratificado o transmitir un dato clave.

---

## II. Cero diálogos insípidos: las cuatro leyes de hierro del subtexto

1. **Prohibido recitar la enciclopedia del mundo entre personajes**: A jamás debe preguntar «Hermano mayor, ¿qué es la píldora de condensación espiritual?», ni B puede soltar un manual de alquimia de trescientas palabras. Si quieres transmitir su rareza, escríbelo así: «A clavó la vista en el frasco de jade; su nuez subió y bajó apenas medio dedo antes de murmurar el precio al que había quedado desierta la puja medio año atrás».
2. **Propósito, ocultación y réplica**: en todo diálogo clave, ambas partes deben perseguir un interés propio: una intenta sonsacar información, rebajar el precio o ganar tiempo, mientras la otra esquiva a medias entre verdades y medias verdades o devuelve la jugada tendiendo un cepo. Recorta sin piedad los saludos de cortesía sin fricción.
3. **Voz acorde con el rango y la inercia (`voice.speechStyle`)**:
   - Jugadores de bajos fondos o cultivadores errantes del mercado negro: calculan primero pérdidas y ganancias, recurren a metáforas con objetos cotidianos y hablan con frases cortas y tajantes;
   - Patriarcas de linajes ilustres o viejos zorros: aplastan al rival invocando normas y protocolo; jamás dicen «no» de frente, sino «según los estatutos ancestrales de la casa, mucho me temo que esta partida difícilmente podrá asentarse en tesorería»;
   - Vigila el contagio de «todos hablan con chascarrillos modernos» o «todos son máquinas de soltar frases frías de protagonista imperturbable».
4. **Voz coordinada con microgestos (`habitualGesture`)**: qué hacen las manos mientras se habla (limpiar la hoja del cuchillo, hacer girar un botón de cobre, golpetear el borde de la taza de té, espiar la bocamanga del contrario). El gesto delata al instante el cálculo interior o la calma forzada del personaje.

---

## III. Plantilla de reacciones estratificadas del fondo (en lugar de «todos quedaron atónitos»)

Cuando el protagonista despliega en público un poder extraordinario o un tesoro rarísimo, en esa misma escena debes recoger las reacciones físicas diferenciadas de al menos **2 o 3 estratos de interés distintos**:
- **Actores de base con interés directo (colegas del gremio, cultivadores libres, sirvientes)**: se llevan instintivamente la mano al bolsillo o retroceden medio paso calculando si minutos antes se excedieron de lengua;
- **Competidores directos de rango medio**: aprietan los nudillos hasta blanquearlos y se les resecan los labios mientras buscan a la desesperada una grieta para cuestionar la autenticidad;
- **Mandatarios superiores y veteranos astutos**: la taza de té se detiene medio segundo en el aire y la mirada pasa de inmediato del escrutinio al cálculo de cómo reclutarlo o silenciarlo antes de que crezca.

---

## 4. La regla del «vaso de agua» contra los NPC herramienta

Incluso un guardián o informante breve deja de sonar a menú de misiones cuando recibe **un vaso de agua**: una pequeña preocupación inmediata ajena a la trama principal.

- **Contraste**:
  - *Herramienta*: «El callejón izquierdo lleva al mercado negro, aunque hoy hay patrulla.»
  - *Vaso de agua*: El posadero acerca su taza tibia medio palmo y repasa el borde mellado con un trapo. «Callejón izquierdo. Si pasan, enderecen el farol torcido junto a mi desagüe; si lo rompen los noctámbulos, mañana la guardia me multa a mí.»
- **Límite de presupuesto**: **una acción o 1–2 frases**, nunca una biografía de trescientas palabras. Conserva el tope en escena y hace sentir que el mundo sigue girando fuera de foco.

---

## 5. Red coral, espejos del protagonista y vínculos independientes

El fallo más discreto de un elenco largo es el **reparto girasol**: todos miran solo al protagonista y carecen de cuentas pendientes, tratos o afectos entre sí. Si el héroe sale de la sala, todo se congela.

### 1. Matriz de espejos del protagonista
Evita duplicar clones fieles o estrategas fríos; haz que cada secundario refracte una posibilidad distinta:
- **Espejo de contraste**: misma pérdida, respuesta opuesta.
- **Espejo complementario**: equilibra la carencia del protagonista mediante fricción cotidiana y respaldo mutuo.
- **Espejo de advertencia**: muestra en qué se convertiría el héroe si su defecto siguiera creciendo.

### 2. Vínculos laterales fuera del héroe
- **Al menos un lazo horizontal**: en `relationship_graph`, conviene que cada personaje S/A tenga **1 o más aristas independientes del protagonista** (alianza, deuda, rivalidad, mentoría o pacto).
- **Si salta `sunflowerRisk`**: introduce una breve fricción, acuerdo o tarea compartida entre dos secundarios. El protagonista no tiene por qué ocupar el centro de cada diálogo.

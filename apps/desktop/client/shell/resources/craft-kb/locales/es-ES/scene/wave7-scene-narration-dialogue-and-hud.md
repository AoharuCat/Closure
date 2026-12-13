---
id: wave7-scene-narration-dialogue-and-hud
title: "Narración microscópica en cuatro pasos por escena, arsenal de desbloqueo y disciplina anti-relleno del HUD"
craft_type: qiaoduan
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Ante un bloqueo narrativo, diagnostica primero el obstáculo entre 8 tipos de conflicto y elige salida entre 12 maniobras duras y 4 tácticas de inteligencia, prohibiendo victorias por verborrea absurda. En cada escena ejecuta cuatro pasos microscópicos: implicar >= 2 objetos físicos del escenario en la acción, sincronizar cinco sentidos e intuición de peligro, exteriorizar emociones en objetos concretos y respetar párrafos respirables <= 250 palabras/caracteres en lectura móvil. Para tablas de sistema (world_table_define), muestra el HUD completo solo en despertares, grandes saltos o fronteras de arco, limitando cambios rutinarios a 1–2 líneas."
tags: [qiaoduan, "narración por escena", "superar bloqueos", "psicología sensorial", "ritmo de párrafo", "disciplina HUD"]
---

# Narración microscópica en 4 pasos por escena × Arsenal de desbloqueo × Disciplina de HUD

> La planificación mesoscópica resuelve «contra quién peleamos estos cinco capítulos y qué ganamos»; la escena microscópica resuelve «cómo redactar estas mil palabras para que el ojo del lector no pueda detenerse, sin sonar seco como un guion ni inflar texto con paja».

---

## I. Ocho clases de conflicto y el arsenal 12+4 contra bloqueos narrativos

### 1. Cuando la trama se atasca, clasifica primero qué bloquea el avance
① Brecha dura de fuerza o recursos, ② información decisiva sellada, ③ prohibición de leyes visibles o estatutos de secta, ④ dilema moral por deudas afectivas o rehenes, ⑤ traición interna o quiebra de confianza, ⑥ reloj en cuenta atrás, ⑦ entorno o terreno hostil extremo, ⑧ punto muerto entre múltiples bandos que se vigilan mutuamente.

### 2. Doce maniobras duras + cuatro vías de inteligencia (prohibido resolver con sermones inverosímiles)
- **12 vías de acción directa**: mostrar una carta oculta, explotar una grieta literal del reglamento, sembrar cizaña de intereses en el campo rival, provocar la intervención letal de un tercero, tomar una baza humana o material clave como rehén, aprovechar el terreno para matar, imponer un contrato o sello vinculante, quebrar la convicción psicológica del rival, adelantarse explotando un desfase horario, infiltrarse disfrazado para golpear la retaguardia, ganar por desgaste prolongado o sacrificar un peón para cambiar de ruta con decisión.
- **4 vías de inteligencia**: escucha furtiva, finta de distracción para tantear defensas, lanzar un cebo falso para pescar al topo y cotejo cruzado de registros antiguos o libros de cuentas para cazar incoherencias.

---

## II. Ejecución microscópica en 4 pasos (de guion acartonado a inmersión viva)

1. **Utilería escénica funcional**: las columnas de la sala, el musgo resbaladizo, la tetera hirviendo o la rendija del cerrojo no son decorado pintado; en todo combate o negociación **deben intervenir físicamente al menos dos objetos del escenario en la acción** (volcar la mesa para parar flechas, arrojar té hirviendo para cegar, pisar una teja suelta para delatar o medir distancia sonora).
2. **Cinco sentidos + intuición simultánea (prohibida la coreografía seca)**: no te limites a escribir «desenvainó la espada, lanzó una estocada y el otro esquivó». Mete el escozor del aire frío secando el sudor, el tufo metálico a herrumbre, la tensión en las articulaciones y esa punzada instintiva de alerta captada gracias a la experiencia (sexto sentido / instinto de peligro), metiendo al lector dentro de la piel del protagonista.
3. **Toda emoción proyectada sobre objetos concretos**: en lugar de escribir «estaba muy impactado y sentía enorme nerviosismo», escribe «su pulgar apretó con fuerza el asa de la taza; el té tibio rebosó por los nudillos y goteó sobre el libro de cuentas, emborronando medio nombre en tinta negra».
4. **Ritmo de párrafo apto para lectura en pantalla (respiración <= 250 palabras o caracteres equivalente)**: evita bloques macizos de cuatrocientas o quinientas palabras sin aire; alterna réplicas, acciones breves y juicios fríos en líneas distintas, rematando el golpe decisivo de una pelea con una frase cortante de una sola línea.

---

## III. Ley de hierro para mostrar el HUD de paneles personalizados (lista anti-relleno)

Cuando la obra cuente con sistema, atributos, libro de recursos o medidor de cordura (gestionado mediante `world_table_define` / `world_table_mutate`), la puesta en texto debe obedecer una máxima: **las cuentas las lleva el código por debajo; el texto solo enseña el marcador cuando manda el drama.**

| Momento en el texto | Señal de disparo del sistema (`trigger`) | Formato de presentación permitido |
| :--- | :--- | :--- |
| **Primer despertar del sistema / desbloqueo de nuevo submódulo o tabla** | `first_awakening_or_unlock` | Se permite mostrar **1 vez el panel completo (Full HUD)** para fijar novedad y reglas |
| **Gran salto de reino / cambio de clase / actualización estructural v1→v2** | `major_breakthrough_or_upgrade` | Se permite mostrar **1 vez el panel renovado** para cobrar la sensación de salto cualitativo |
| **Balance al cierre de una unidad larga / recuento previo a batalla final** | `structural_arc_boundary` | Limitado estrictamente a los hitos de **frontera de arco narrativo (`narrative arc spans`)** para hacer balance completo una vez |
| **Gastos diarios, goteo de experiencia o cuentas atrás de enfriamiento** | `routine_delta` | **¡Prohibido pegar la tabla completa de atributos!** Queda prohibido fijar rutinas del tipo «cada 5 o 10 capítulos una página entera de ficha»; usa solo **1–2 líneas compactas** (ej. `[Libro] Piedras -40 → 160｜Enfriamiento Palma Romperrocas 2→1`) o intégralo directamente en la acción |

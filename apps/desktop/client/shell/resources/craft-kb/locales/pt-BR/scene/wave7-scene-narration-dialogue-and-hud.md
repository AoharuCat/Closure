---
id: wave7-scene-narration-dialogue-and-hud
title: "Narração micro em quatro passos por cena, biblioteca de desbloqueio e sobriedade do HUD de sistema"
craft_type: qiaoduan
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Ao travar a escrita, classifica primeiro o obstáculo entre 8 tipos de conflito e escolhe saída entre 12 jogadas concretas e 4 alavancas de inteligência, vetando discursos idiotizantes. Executa cada cena em 4 passos microscópicos: empregar ≥ 2 objetos físicos do cenário na ação, fundir os cinco sentidos com o instinto de perigo, externalizar emoções em objetos concretos e manter parágrafos arejados ≤ 250 palavras para leitura em celular. Tabelas de sistema (world_table_define) obedecem à trava anti-inchaço: exibição completa só no despertar, grande salto ou borda de arco, mantendo deltas comuns em 1–2 linhas compactas."
tags: [Construção de cena, Narração pontual, Desbloqueio criativo, Sentidos e psicologia, Ritmo de parágrafo, Disciplina de HUD]
---

# Narração micro em 4 passos × biblioteca de desbloqueio × disciplina de HUD do sistema

> O planejamento intermediário resolve "quem enfrentamos nestes cinco capítulos e o que ganhamos"; a cena micro resolve **"como fazer estas mil palavras prenderem o olho do leitor sem soar seco como roteiro nem arrastado como encheção de linguiça"**.

---

## I. 8 tipos de impasse e biblioteca 12+4 contra bloqueio criativo

### 1. Quando a cena empacar, identifique primeiro a natureza da trava
① Disparidade bruta de força/recursos, ② bloqueio de informação vital, ③ leis explícitas ou regras da seita, ④ dilema moral com reféns ou dívidas de gratidão, ⑤ traição interna / colapso de confiança, ⑥ contagem regressiva de prazo fatal, ⑦ terreno ou clima hostil, ⑧ impasse travado entre múltiplas facções.

### 2. 12 jogadas duras + 4 caminhos de inteligência (proibido vencer no papo furado)
- **12 ações concretas**: sacar trunfo oculto, explorar brecha da regra, plantar discórdia por interesse no campo inimigo, usar terceira força como lâmina, tomar refém ou ficha central de barganha, acionar armadilha do terreno, pressionar por contrato/insígnia, golpear ponto fraco psicológico, interceptar na brecha de tempo, infiltrar e sabotar a retaguarda, vencer por desgaste calculado, sacrificar peça menor para mudar de rota na hora.
- **4 alavancas de inteligência**: espionar e interceptar, manobra de distração para testar reação, soltar isca falsa, cruzar objetos antigos e livros-caixa para achar a ponta solta.

---

## II. Execução micro em 4 passos na cena (do roteiro seco à imersão)

1. **Transforme o cenário em ferramenta viva**: pilares da sala, musgo escorregadio, bule de água fervendo e fresta da porta não são papel de parede — durante luta ou negociação, **pelo menos dois objetos físicos da cena devem entrar na ação** (virar mesa para barrar flechas, jogar chá quente para cegar a visão, pisar em telhas soltas para testar o som).
2. **Cinco sentidos + instinto de risco juntos (sem lista seca de golpes)**: não escreva só "ele sacou a espada, atacou e o outro desviou". Coloque o vento frio ardendo no suor da pele, gosto metálico de ferrugem, tensão nas juntas e o sexto sentido afiado pelo perigo, jogando o leitor para dentro do corpo do protagonista.
3. **Projete emoções em objetos palpáveis**: troque "ele ficou muito chocado e nervoso" por "o polegar apertou a borda da xícara até o chá morno transbordar pelos nós dos dedos e pingar no livro-caixa, borrando de preto metade de um nome".
4. **Ritmo respirável para leitura móvel (limite ≤ 250 palavras por parágrafo)**: nunca erga blocos maciços de quatrocentas palavras sem pausa; alterne fala, ação curta e leitura fria do momento, chegando a isolar o golpe decisivo numa única linha seca e cortante.

---

## III. Lei de ferro para exibição de painéis HUD customizados (zero encheção)

Quando a obra usa sistema, atributos, razão de pedras espirituais ou medidor de sanidade (via `world_table_define` / `world_table_mutate`), o texto segue uma regra única: **a conta fica no motor de código; a exibição obedece só ao timing dramático.**

| Gatilho dramático no texto | Bandeira de sistema (`trigger`) | Formato permitido na prosa |
| :--- | :--- | :--- |
| **Primeiro despertar do trunfo / novo subsistema ou tabela liberada** | `first_awakening_or_unlock` | Permite exibir **1 painel completo (*Full HUD*)** para firmar novidade e regras |
| **Grande quebra de reino / mudança de classe / upgrade v1→v2** | `major_breakthrough_or_upgrade` | Permite exibir **1 painel completo atualizado** para celebrar o salto qualitativo |
| **Fechamento de arco longo / revisão prévia à batalha decisiva** | `structural_arc_boundary` | Permitido apenas em marcos reais de **arcos narrativos (`narrative arc spans`)** |
| **Descontos diários, pingos de XP e tiques de recarga** | `routine_delta` | **Proibido colar a tabela completa!** Proibido também impor "a cada 5 ou 10 capítulos mostra tudo"; use só **1–2 linhas compactas** (ex.: `[Razão] Pedras -40 → 160｜Palma Rachadora Recarga 2→1`) ou integre direto à ação |

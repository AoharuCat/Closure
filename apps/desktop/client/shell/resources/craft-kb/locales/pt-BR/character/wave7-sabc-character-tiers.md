---
id: wave7-sabc-character-tiers
title: "Orçamento de personagens em quatro níveis S/A/B/C, limites de agentes ativos e promoção de coadjuvantes"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Aplica orçamento rigoroso de ficha conforme o tempo de tela em níveis S/A/B/C: o nível S exige 6 âncoras completas + arco evolutivo; o nível A exige 4 âncoras + semente somente leitura npcAutonomy; o nível B limita-se a 3 âncoras enxutas; e o nível C mantém apenas 3 campos mínimos inline (roleTag/speechTic/oneLineAnchor), ficando fora do L0 e do relógio offline. Normatiza os três subtipos de dramaticMisalignment, o corte físico de pontos cegos no CognitionGraph e o fluxo de confirmação pós-escrita para promoção B→A."
tags: [Personagens, Classificação SABC, Orçamento de detalhes, Promoção de coadjuvantes, Anti-OOC, Otimização de contexto, Agentes ativos, Desalinhamento dramático, Isolamento cognitivo]
---

# Orçamento de detalhes S/A/B/C, limites de agentes ativos e norma de promoção de coadjuvantes

> O maior pecado em romances longos é distribuir esforço por igual: escrever quinhentas palavras de infância trágica para o dono de casa de chá que aparece por três linhas — entupindo a janela de contexto com lixo — enquanto o grande vilão recebe só "astuto e traiçoeiro". **O tempo em cena define a profundidade da ficha, o orçamento trava a densidade de memória; apenas personagens ativos S/A entram como "agentes ativos" na simulação do relógio mundial em segundo plano, com cálculo zero e ruído zero na interface para B/C.**

---

## I. Requisitos obrigatórios por nível de ficha

| Nível | `characterTier` | Papel na história | Âncoras estruturais obrigatórias (faltou uma, está reprovado) | Área estritamente proibida |
| :--- | :--- | :--- | :--- | :--- |
| **Nível S** | `S` (`macro`) | Protagonista, antagonista final da obra, parceiro nº 1 / co-protagonista central (**agentes ativos centrais**) | **6 âncoras centrais + 1 curva de evolução (`growth_curve`), com `npcAutonomy` / `dramaticMisalignment` conforme o caso**:<br>1. Desejo e limites (`coreDesire` / `coreFear` / `oocAnchors`)<br>2. Fachada, essência e método (`surface` / `innerTruth` / `personaApproach`)<br>3. Traumas marcantes do passado (`keyPastEvents`)<br>4. Voz e padrões de conduta (`speechStyle` / `behaviorStyle` / `catchphrases`)<br>5. Aparência e traços memoráveis (`visualSignature` / `attireAndDemeanor` / `habitualGesture`)<br>6. Papel funcional + arestas fortes no grafo de relações | Falta de `oocAnchors`, levando o personagem a perder coerência e inteligência em crises; ignorar pontos cegos no `CognitionGraph` |
| **Nível A** | `A` (`meso`) | Grande vilão de arco, pilar de facção, aliado ou rival de peso (**espinha dorsal dos agentes ativos**) | **4 âncoras centrais + agenda autônoma `npcAutonomy` (`dramaticMisalignment` opcional)**:<br>1. Papel funcional + método de construção de persona<br>2. Interesse próprio imediato + linha vermelha<br>3. Marca vocal ou visual distinta<br>4. `npcAutonomy` (objetivo offline `independentAgenda`, vantagem local `localSuperiority`, teto de recursos `resourceCeiling`, limiar de deserção/virada `flipPrerequisites`) | Bonecos estáticos esperando o protagonista invadir sua base e congelados offline; deixar a simulação de fundo sobrescrever a ficha |
| **Nível B** | `B` (`micro`) | Ajudante recorrente de arco, informante do mercado negro, subordinado frequente do rival | **3 âncoras enxutas**:<br>1. Interesse prático imediato (dinheiro / sobrevivência / promoção)<br>2. Um tique físico ou traço visual marcante<br>3. Uma característica essencial + papel funcional | Inventar traumas sem relação com a trama principal, curva evolutiva própria ou cálculo no relógio offline |
| **Nível C** | `C` (`micro`) | Figurantes, guardas de portão, garçons, bucha de canhão de um capítulo | **3 campos minimalistas (inline em `details`)**:<br>- `roleTag` (etiqueta curta de papel)<br>- `speechTic` (um cacoete de fala)<br>- `oneLineAnchor` (um gancho visual ou de ação) | **Estritamente proibido no prefixo de memória L0**; proibido escrever biografias longas ou arestas inúteis |

---

## II. Escada de promoção pós-escrita (C → B → A → S) e detecção B→A

Na escrita seriada, é comum um figurante criado de improviso conquistar o leitor ou ganhar espaço orgânico. O nó de contagem pós-escrita (`mention-ledger-node`) e a recomendação de promoção (`PromotionRecommendation`) operam uma **elevação incremental** sob respeito absoluto a `AuthorLock` (fichas travadas não recebem sugestão e `characterTier` nunca é alterado em silêncio):
1. **Promoção C → B**: o mesmo personagem C aparece de forma contínua ou acumulada em **>= 3 capítulos** (ou tem alta frequência de menções num único capítulo com troca relevante ou mudança de estado). Mantém nome, tique vocal e âncora física antigos, adicionando apenas seu interesse imediato e um traço estável de conduta.
2. **Promoção B → A (motor principal de detecção orgânica)**: ao atingir qualquer um dos sinais abaixo, surge na página de configurações uma barra suave de sugestão **`[✨ Promover para Agente Ativo Nível A]`**:
   - aparição formal em **>= 4 capítulos**, ou em **>= 3 capítulos** com **>= 15 menções brutas** acumuladas / mudanças de estado em **>= 2 capítulos**;
   - **ou estabelecimento no `CharacterGraph` (`derived + undercurrent`) de `>= 2` arestas causais válidas com um personagem central S junto de `>= 2` aparições formais** (um personagem C com `>= 2` arestas causais com nível S acompanhadas de mudança de estado ou menção frequente também dispara a avaliação).
   - **Somente após o clique de confirmação da pessoa autora** o personagem sobe para o nível `'A'` e recebe incrementalmente os quatro pilares de `npcAutonomy`, entrando oficialmente no relógio de correntes subterrâneas; nome, cacoete, aparência e arestas prévias permanecem intactos.
3. **Promoção A → S**: presença recorrente entre volumes (ex.: aparições em `>= 8` capítulos com alto peso), assumindo linha emocional central da trama ou ascendendo a antagonista principal. Completam-se as 6 âncoras e uma `growth_curve` independente; havendo `AuthorLock` prévio (como `lockScope: 'core_identity'`), apenas novos desdobramentos são anexados — sendo estritamente proibido reescrever definições anteriores (zero retcon).

---

## III. Linhas vermelhas de qualidade na abertura e antes da escrita

- **Elenco principal pronto antes da linha um**: antes de começar a prosa, é obrigatório existir ao menos 1 ficha S completa de protagonista (com `growth_curve`) e 1 oponente central S/A para o primeiro arco.
- **Relações vão para o grafo, nunca para blocos de texto na ficha**: inimizades, laços de mestre e discípulo, segredos de disfarce e dívidas ficam exclusivamente nas arestas do grafo de entidades, sem entupir o corpo da ficha com longos resumos de "o que houve entre os dois no passado".
- **Princípio de somente leitura de `npcAutonomy`**: o campo `npcAutonomy` nas fichas S/A serve apenas como semente somente leitura para o `WorldClockEngine` calcular jogadas offline (`ActorAgendaClock`). Toda dedução em segundo plano grava-se em tabela própria de correntes subterrâneas e **jamais sobrescreve o texto da ficha de personagem** (especialmente para proteger `AuthorLock`); quando a pressão de deserção `currentPressure` atinge `80+`, dispara alerta de ruptura iminente, e em `100` ocorre a traição aberta.

---

## IV. Três sistemas de persona × desalinhamento dramático (`dramaticMisalignment`) × pontos cegos (`CognitionGraph`)

### 1. Os três sistemas de persona (`personality.personaApproach`)
- **`Traço extremo caricatural`**: leva uma única característica ao limite máximo e a cumpre 100% em ações concretas, fisgando a memória logo na abertura (depois pode ganhar profundidade ou contraste caso necessário, evitando virar caricatura rasa).
- **`Contraste entre fachada e essência`**: `surface` (aparência exterior) e `innerTruth` (verdade íntima) apontam em direções opostas, mas são movidos pelo mesmo trauma passado e pela mesma ambição central — a virada soa orgânica, nunca artificial.
- **`Desalinhamento dramático` (campo estruturado `dramaticMisalignment`)**: explora o atrito entre traços/habilidades internas e cena/papel/máscara externa para gerar reação dramática espontânea, dividido em três tipos enumerados (`kind`):
  1. **`skill_scene_mismatch` (descompasso habilidade–cena)**: perícia técnica ou constituição singular choca-se com o cenário atual (ex.: conhecimento moderno de anatomia diante de marionetes alquímicas de cadáver; imunidade nata ao medo diante de um cenário de terror opressivo);
  2. **`identity_value_mismatch` (descompasso identidade–valores)**: princípios reais colidem com a posição social aparente (ex.: alguém de ética rígida reencarnado no corpo de um playboy inconsequente);
  3. **`forced_persona_contrast` (contraste máscara–natureza)**: uma máscara imposta à força entra em ruptura com o caráter verdadeiro sob certos gatilhos (ex.: um cavalheiro íntegro obrigado a fingir ser um libertino vulgar em missão secreta, precisando revelar sua face real na hora crítica para virar o jogo).
  - Campos persistidos: `kind`, `innerTraitOrSkill` (traço ou perícia interna), `outerRoleOrContext` (papel, contexto ou máscara externa), `triggerSceneCues` (1–6 pistas de cena) e `expectedIronyPayoff` (retorno irônico ou de virada esperado). Os nós de pré-compilação (`world-sim-precheck`) e revisão (`multi-review-node`) cruzam `triggerSceneCues` de forma determinística e injetam automaticamente `dramaticMisalignmentCue` quando há correspondência.

### 2. Pontos cegos no `CognitionGraph` (fim da telepatia onisciente dos vilões)
- **Corte físico obrigatório**: antes de rodar qualquer dedução de agentes ativos no `WorldClockEngine` ou no sistema de atores da sandbox mundial `DeepInquiry` (`Sister`), o `CognitionGraph` remove fisicamente da mente do personagem todo segredo do protagonista marcado como `unaware`, conspirações alheias ocultas e ondas causais `in_transit` que ainda não chegaram ao destino, usando suas crenças equivocadas (`false_belief` / `deceived`) como base nº 1 de decisão.
- **Barreira contra "leitura mental" e "mensagens instantâneas"**: antagonistas calculam sua melhor jogada estritamente com base naquilo que sabem de fato. A gaveta lateral por capítulo e o cartão de subtexto pré-escrita destacam explicitamente `[Ponto Cego N]` (`cognitiveBlindSpots`) que, combinados ao atraso de propagação no mapa, eliminam de vez o furo grotesco de "o herói armou uma emboscada secreta na cidade fronteiriça num capítulo, e no capítulo seguinte o patriarca a dez mil léguas já sabe tudo e explode de raiva".

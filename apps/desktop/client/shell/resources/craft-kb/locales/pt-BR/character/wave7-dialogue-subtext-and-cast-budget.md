---
id: wave7-dialogue-subtext-and-cast-budget
title: "Subtexto nos diálogos, voz distinta dos personagens e limite de elenco por cena"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Limita os personagens com falas ativas por cena a 2–4 (máximo de 5); os demais figurantes são rebaixados a marcadores de fundo de nível C com identificação profissional clara. Os diálogos seguem quatro leis de ferro do subtexto: proibido recitar enciclopédias de cenário entre personagens, cada embate exige interesses pessoais ocultos, cadência vocal própria e microgestos com as mãos, evitando que todos falem como narradores ou piadistas iguais. Nos momentos de brilho do protagonista, é obrigatório mostrar micro-reações distintas de 2–3 estratos de interesse (base, concorrentes e detentores do poder)."
tags: [Personagens, Subtexto, Tensão no diálogo, Voz do personagem, Orçamento de cena]
---

# Subtexto nos diálogos, voz distinta dos personagens e limite de elenco por cena

> O teste mais implacável para saber se um personagem realmente ganhou vida: **tampe o nome dele, leia três falas seguidas e veja se dá para saber na hora quem está falando e que vantagem ele tenta arrancar do outro neste exato momento.**

---

## I. A "trava de orçamento cognitivo" em cena única

- **Primeiros capítulos decisivos e cenas regulares de combate/negociação**: mantenha o número de personagens nomeados que realmente empurram a cena pelo diálogo entre **2 e 4 pessoas**, no máximo **5**.
- **Como escrever multidões sem virar bagunça?** Todos os demais presentes são rebaixados a marcadores de fundo de nível C (substitua nomes avulsos por rótulos funcionais como "o mercador de ervas baixinho e atarracado na primeira fila" ou "o discípulo externo de guarda"), recebendo no máximo 1 fala curta com traço profissional quando for necessário escalonar o espanto ou passar uma pista crucial.

---

## II. Nada de diálogo aguado: quatro leis de ferro do subtexto

1. **Proibido recitar enciclopédia de cenário um para o outro**: A jamais deve perguntar "Irmão sênior, o que é a Pílula de Condensação Espiritual?", nem B deve declamar um manual de alquimia de trezentas palavras. Para mostrar que algo é precioso, escreva: "A cravou os olhos no frasco de jade; o pomo de adão desceu meio dedo antes de ele sussurrar o lance encalhado do leilão de seis meses atrás."
2. **Com objetivo, ocultação e contra-ataque**: em todo diálogo decisivo, ambos os lados escondem segundas intenções — um quer arrancar informação, derrubar o preço ou ganhar tempo; o outro rebate com meias-verdades ou devolve a isca. Cortesia vazia sem atrito vai direto para a tesoura.
3. **Voz compatível com posição e hábito (`voice.speechStyle`)**:
   - Apostadores de beco / cultivadores errantes de mercado negro: calculam lucro e prejuízo antes de tudo, comparam com objetos concretos e usam frases curtas e secas;
   - Patriarcas de clãs antigos / velhas raposas: pressionam com protocolo e etiqueta, nunca dizem um "não" direto, preferindo "pelas regras dos ancestrais, receio que esta conta dificilmente entre nos livros";
   - Cuidado redobrado para não transformar o elenco inteiro em "piadistas modernos" ou "máquinas de frases frias e arrogantes".
4. **Voz sincronizada com microgestos (`habitualGesture`)**: o que as mãos fazem enquanto o personagem fala (limpar a lâmina, girar um botão de latão, tamborilar na borda da xícara, fixar o punho da manga alheia)? O gesto denuncia imediatamente o cálculo interno ou a calma forçada.

---

## III. Modelo de reações estratificadas do fundo (em vez de "todos ficaram chocados")

Quando o protagonista exibe em público uma força fora do comum ou um tesouro raro, a mesma cena precisa registrar reações distintas de pelo menos **2–3 estratos de interesse**:
- **Interessados da base (colegas de ofício / cultivadores independentes / serviçais)**: apertam instintivamente o próprio bolso ou dão meio passo para trás, conferindo em silêncio se disseram alguma besteira instantes antes;
- **Concorrentes diretos de nível médio**: cravam as unhas na palma da mão até esbranquiçar os nós dos dedos, sentem a boca secar e procuram desesperadamente uma falha para contestar a autenticidade;
- **Detentores do poder no topo / velhos articuladores**: a xícara de chá congela no ar por meio segundo, e o olhar muda instantaneamente da avaliação displicente para o cálculo frio — recrutar agora ou eliminar antes que cresça.

---

## 4. A regra do «copo d'água» contra NPCs descartáveis

Mesmo um porteiro ou informante rápido deixa de soar como menu de missão quando ganha **um copo d'água**: uma pequena preocupação imediata fora da trama do protagonista.

- **Comparação**:
  - *Descartável*: «Beco à esquerda leva ao mercado negro, mas a ronda está apertada.»
  - *Copo d'água*: O estalajadeiro puxa a caneca morna para perto e esfrega a borda lascada. «Beco à esquerda. Se passarem, endireitem a lanterna torta perto da minha calha; se quebrarem de noite, a guarda me multa cedo.»
- **Orçamento**: **um gesto ou 1–2 falas**, nunca uma biografia longa. O mundo continua vivo fora de cena.

---

## 5. Teia coral, espelhos do protagonista e vínculos independentes

O colapso mais silencioso de elencos longos é o **elenco girassol**: todo mundo orbita apenas o protagonista, sem contas, acordos ou afetos próprios entre si. Quando o herói sai da sala, tudo trava.

### 1. Matriz de espelhos do protagonista
Evite clones repetidos. Faça cada apoio refratar um rumo diferente:
- **Espelho de contraste**: mesma perda, resposta oposta.
- **Espelho complementar**: equilibra a falta do herói com atrito diário e retaguarda mútua.
- **Espelho de alerta**: mostra no que o herói se tornaria se a falha crescesse livre.

### 2. Laços horizontais fora do herói
- **Pelo menos uma aresta lateral**: no `relationship_graph`, vale manter **1 ou mais vínculos independentes do protagonista** por personagem S/A (aliança, dívida, rivalidade, mentoria ou troca).
- **Se acender `sunflowerRisk`**: crie um atrito curto, trato ou tarefa compartilhada entre dois coadjuvantes.

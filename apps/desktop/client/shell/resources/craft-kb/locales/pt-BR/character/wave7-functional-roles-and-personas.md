---
id: wave7-functional-roles-and-personas
title: "Oito papéis funcionais, três métodos de construção de persona e antagonistas tridimensionais"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "Define 8 papéis funcionais (emoção / dilema / método / conflito / cenário / disfarce / missão / escopo global) e 3 métodos de persona (traço extremo caricatural, contraste entre fachada e essência, desalinhamento dramático), exigindo que a multidão ao fundo sustente os momentos de ápice com cálculos e microgestos divididos por camada social. Todo rival de nível A/S precisa passar por 4 testes de estresse: interesse racional e agenda própria (independentAgenda), superioridade local, teto de recursos e gatilho de deserção ou corte de perdas, eliminando vilões bobos feitos só para apanhar."
tags: [Personagens, Papéis funcionais, Construção de persona, Antagonista tridimensional, Infiltrados, Figurantes de fundo]
---

# 8 papéis funcionais × 3 métodos de persona × antagonistas tridimensionais

> Um bom personagem não é uma "colagem de adjetivos", mas **o trabalho específico que ele executa na rede de conflitos da história (papel funcional)** somado à **forma como se torna inesquecível para o leitor (método de persona)**.

---

## I. Guia rápido dos 8 papéis funcionais (`functionalRole`)

1. **Personagem emocional**: entrega humor, afeto protetor, dor dilacerante e identificação emocional do leitor (o melhor amigo tagarela e leal, o mestre de língua afiada que protege os seus).
2. **Personagem de dilema**: já entra em cena carregando perseguições, dívidas impagáveis, doença fatal ou uma ruína familiar inevitável, arrastando o protagonista direto para o olho do furacão (a herdeira repudiada, o artesão decaído que esconde um mapa estelar secreto).
3. **Personagem de método**: detém uma técnica rara, a chave de acesso, inteligência clandestina ou autorização decisiva; o protagonista precisa conquistar a solução com moeda de troca, barganha ou respeito genuíno (proibido entregar poder de mão beijada).
4. **Personagem de conflito**: disputa com o protagonista exatamente a mesma fatia indivisível do bolo (vilão principal, rival direto de ascensão) — quanto mais legítima sua ambição, maior a pressão.
5. **Personagem de fundo**: materializa a hierarquia social, o peso do dinheiro e o oportunismo mundano — **nas cenas de virada em público, é obrigatório mostrar microgestos e murmúrios interesseiros por camada social, sendo proibido escrever fórmulas preguiçosas como "todos arfaram espantados / meu Deus, que mestre!"**.
6. **Personagem disfarçado**: infiltra-se no início em uma posição segura (ajudante, covarde, benfeitor), mas é na verdade o mandante oculto ou a peça decisiva de virada (registre em `masqueradeIdentities` a identidade aparente, a real e os pequenos deslizes), servindo de pavio para as grandes reviravoltas do meio para o fim.
7. **Personagem de missão**: impõe provas com contagem regressiva, recompensas por cabeça ou metas rígidas que obrigam o arco episódico a avançar sem parar.
8. **Personagem global**: aparece cedo apenas como regra, tabu, assinatura num mandado ou boato pairando sobre o mundo, entrando em pessoa nos volumes intermediários e finais para redefinir o teto da narrativa.

---

## II. Os 3 métodos de construção de persona (`personaApproach`)

| Método | Fórmula estrutural | Melhor posição no elenco | Segredo de memorabilidade em ficção seriada |
| :--- | :--- | :--- | :--- |
| **`Traço extremo caricatural`** | 1 marca forte levada a 120% + entrega incondicional em atos | Coadjuvantes B/C, parceiros em histórias leves de fantasia de poder | Nunca fique só na fala: se ele é "pão-duro patológico", ao saquear o corpo de um inimigo arranca até os cadarços das botas para amarrar ervas medicinais |
| **`Contraste entre fachada e essência`** | Rótulo externo (`surface`) oposto à obsessão íntima (`innerTruth`), mas ambos regidos por uma lógica interna coerente | Parceiros S, antagonistas carismáticos de nível A | Contraste não é esquizofrenia! Ex.: o administrador implacável do mercado negro que absorve prejuízos às escondidas só para sustentar o filho órfão de um irmão caído |
| **`Desalinhamento dramático`** | A autoimagem do personagem colide frontalmente com o que o ambiente e os outros projetam sobre ele | Comédias de superinterpretação, infiltrados, núcleo cômico | Nem precisa fabricar brigas forçadas: só o choque entre "o protagonista acha que está levando vida pacata na roça vs. a seita inteira crê que ele prepara um plano apocalíptico" gera cenas hilárias sem fim |

---

## III. Quatro testes de estresse para antagonistas A/S vivos (fim dos vilões idiotas)

Quando o adversário pensa e tem chances reais de vitória, a vitória do protagonista dá muito mais gosto. Antes de escrever qualquer grande oponente, passe por estas 4 perguntas:
1. **Qual é o interesse racional dele (`independentAgenda`)?** Se alguém estivesse no lugar dele naquele momento, tomar esses recursos ou eliminar o protagonista seria mesmo a jogada mais lucrativa?
2. **Onde está a superioridade local dele (`localSuperiority`)?** Quantos degraus acima ele está, e qual vantagem de terreno, autoridade oficial ou acesso antecipado à informação segura na mão?
3. **Qual é o ponto fraco e o teto de recursos dele (`resourceCeiling`)?** Até quanto ele ousa apostar, e qual linha vermelha o faria ser descartado pelos chefões acima dele? (Evita vilões que se sacrificam sem limite nenhum.)
4. **Sob quais condições ele muda de lado ou corta perdas (`flipPrerequisites`)?** Quando um estrategista percebe que a derrota é certa e cara demais, ele entrega aliados para salvar a própria pele ou vai para o tudo ou nada?

---

## 4. Roteamento adaptativo entre seis escolas de criação (ofício primeiro, gênero livre)

Uma única ficha precisa atender comédia cotidiana, tragédia épica e drama psicológico sombrio sem forçar uma régua só. Cada obra combina até **2 escolas** (`[principal, secundária]`) e cada ficha pode sobrescrevê-las com `designSchoolOverride`. Prioridade: **Sobrescrita da ficha > Escolas do livro > Modo geral**. Sugestões de gênero orientam, nunca travam.

| ID da escola | Nome universal de ofício (referência secundária) | Foco pré-escrita | Limite de proteção na revisão |
| :--- | :--- | :--- | :--- |
| `daily_bond_charm` | **Brilho cotidiano e reserva cômica** (ref.: Blue Archive) | Ciclos cômicos, sinais curtos, apoio no dia a dia | Protege cenas leves; não punir como enrolação nem exigir trauma |
| `mythic_curse_bond` | **Desejo mítico e maldição épica** (ref.: Type-Moon / FGO) | Desejo inacabado preso à maldição, fenda humana | Protege solenidade e laços não românticos contra banalização |
| `structural_wound_dossier` | **Ferida social e perfil contido** (ref.: Arknights) | Custo do poder espelhando feridas sistêmicas, contenção | Protege sobriedade e silêncios sem acusar falta de explicação |
| `catharsis_contrast_stage` | **Queda por contraste e ápice pessoal** (ref.: HoYoverse / Shaoji) | Distância fachada/essência dosada, clímax com preço | Protege carga dramática; rejeita rótulos vazios e perdão fácil |
| `toxic_defense_surgery` | **Defesa psicológica e cirurgia sombria** (ref.: Limbus Company) | Virtude que vira jaula, autoilusão partida na crise | **Proteção forte** contra falsos alertas de OOC por aspereza ou recaída |
| `classic_dramatic_web` | **Dramaturgia clássica e teia coral** (ref.: Sanderson / Truby / Weiland / shonen) | Carisma/iniciativa/competência, Flaw vs. Handicap | Protege protagonistas planos e anti-heróis compensados por ação |

---

## 5. Quatro perguntas de aprofundamento, Flaw vs. Handicap e seis armadilhas

### 1. Quatro perguntas de aprofundamento (com versão leve)
1. **Gancho inicial (`readerHook`)**: qual contraste, sinal ou equilíbrio fixa o personagem em 30 segundos?
2. **Mentira e jaula (`beliefLieAndCage`)**: qual crença falsa o protege e como sua virtude vira prisão?
3. **Ruído humano (`humanNoise`)**: fora da função de enredo, quais manias, pequenos egoísmos ou vieses o tornam real?
4. **Limite permanente e fecho (`permanentHandicap` / `signatureMomentAndFinale`)**: que preço não some nem ao evoluir e como a despedida ecoa o desejo inicial?

> **Versão leve**: em comédia ou romance leve, troque 2 e 4 por «que orgulho bobo ele defende?» e «que perrengue diário revela seu lado frágil?».

### 2. Separar `Flaw` de `permanentHandicap`
- **Falha dramática (`dramaticBone.dramaticFlaw`)**: fraqueza ou ponto cego mutável pelo arco.
- **Limite permanente (`soulCraft.permanentHandicap`)**: custo físico, voto, maldição ou marca de época que fica mesmo após a mudança. Misturar os dois barateia o arco ou congela o personagem.

### 3. Seis armadilhas comuns
1. **Tragédia antes do aquecimento L2**: pedir lágrimas antes de mostrar um sorriso comum.
2. **Rótulos ocos**: elogiar um gênio que só vence por erro infantil do rival.
3. **Absolvição torta**: apagar crimes graves com passado triste sem cobrar reparação.
4. **Perfeição asséptica**: zero `humanNoise`.
5. **Cura por sermão**: desmontar trauma profundo em três frases gentis.
6. **Voto sem conta**: prometer preço terrível e perdoar de graça no clímax.

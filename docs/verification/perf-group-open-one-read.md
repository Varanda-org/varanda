# Grupo público abre com um group.info e uma leitura

Branch `perf/group-open-one-read`, sobre `fix/group-seen-on-leave`. As linhas citadas são as da `origin/main`.

## Causa

Num grupo público aberto pelo nó da web, a primeira leitura (`readGroup`, `apps/app/src/screens/Grupo.js` por volta da linha 578) saía sem `marks`, porque `forumOn` só vira verdadeiro no render seguinte ao `group.info`. Um efeito (por volta das linhas 738 a 745) lia de novo, agora com `marks`, e o `group.info` e o `group.read` corriam duas vezes antes de a conversa saber onde abrir.

## Mudança

- `apps/app/src/groups.js`: função pura `readMarks({ hosted, page, info })`, verdadeira só para quem está no nó da web lendo um grupo público, nunca para uma Página.
- `Grupo.js`: a resposta do `group.info` grava `marksRef` antes da leitura, então a primeira leitura já pede `marks`. `markedOnce` fica marcado quando essa leitura já pediu, e a segunda passagem só acontece se o `group.info` falhou e chegou depois, como antes.

## Testes

Cada teste novo falha com o `Grupo.js` e o `groups.js` da base (conferido trocando os dois pela versão da base):

- `apps/app/test/groupOpenRead.test.js` (novo): "a public hosted group opens with one group.info and one group.read with marks", "a private group opens with one read and no marks", "info fails then succeeds: exactly one marked reread" e "a page group is unchanged: one read, no marks, no group.info".
- `apps/app/test/groups.test.js`: "readMarks: hosted member read of a public group only".
- `apps/app/test/groupReactions.test.js`: o recorte de `readGroup` ganha o `marksRef`.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/groupOpenRead.test.js
node apps/app/test/groups.test.js
node apps/app/test/groupReactions.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Na web e no PWA, com as ferramentas de rede abertas, abrir o grupo geral de uma comunidade pública: um `group.info` e um `group.read` com `marks`, não dois de cada. Num grupo privado e no grupo de uma Página, nada muda.

## Termos

Conferidos, sem mudança.

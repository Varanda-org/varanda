# Relógios de minuto param também nas telas de conversa

Branch `perf/chat-hidden-clocks`, empilhada em `fix/group-open-unread-hint` (mexe nos mesmos arquivos). As linhas citadas são as da `origin/main`.

## Causa

`perf/hidden-screen-clocks` parou o relógio de minuto em 15 pontos de 13 telas escondidas ou cobertas, mas deixou de fora a conversa de grupo (`apps/app/src/screens/Grupo.js:892`), a tela da comunidade (`apps/app/src/screens/Comunidade.js:214`) e a aba Conversas (`apps/app/src/screens/Conversas.js:618`), porque outros PRs desta série mexem nesses arquivos. Com um grupo aberto por cima da comunidade ou de Conversas, as telas de baixo continuavam renderizando a cada minuto sem que ninguém visse.

## Mudança

- `useNow` vira `useVisibleNow` nos três pontos, com o mesmo intervalo. As três telas ficam dentro de um `ScreenVisible`: o grupo e a comunidade na pilha (`apps/app/src/ui/StackLayer.js:375`), Conversas na sua aba em `apps/app/App.js`. Ao voltar a ficar visível, o relógio se atualiza na hora.
- O relógio só alimenta a renderização (horários relativos das linhas, divisórias de dia e a lista de Tópicos); nenhum efeito depende dele, então nada mais muda.

## Testes

- `apps/app/test/chatClocks.test.js` (novo): nenhuma das três telas chama `useNow(`, cada uma chama `useVisibleNow` uma vez com o intervalo de antes e o importa de `'../ui'`. Com as telas da base, falha (0 de 9 asserções).
- Os 50 arquivos de teste de `apps/app/test` que leem uma dessas três telas passam sem mudança.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/chatClocks.test.js
node apps/app/test/visibleNow.test.js
node apps/app/test/groupScreen.test.js
node apps/app/test/conversas.test.js
node apps/app/test/communityReload.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Em cada plataforma: abrir um grupo pela aba Conversas, ficar alguns minutos nele e voltar. Os horários das linhas ("há 3 min") aparecem certos assim que a lista volta.

## Termos

Conferidos, sem mudança.

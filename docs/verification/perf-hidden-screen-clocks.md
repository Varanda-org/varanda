# Relógios de minuto param em abas escondidas e telas cobertas

Branch `perf/hidden-screen-clocks`. As linhas citadas são as da `origin/main`.

## Causa

Telas como A Rua, Avisos e Recados usam `useNow(60000)` para atualizar "há 5 min". Esse relógio continuava batendo com a aba escondida ou com outra tela por cima, e cada batida rendia a tela inteira de novo, sem que ninguém visse.

## Mudança

`useNow(60000)` vira `useVisibleNow(60000)` (`apps/app/src/ui/index.js`, já existente) em 16 pontos: A Rua (2), Assunto, Avisos, Citações, Depoimentos (2), Eventos, Mensagens, Ajustes da Página, Recados, Salvos, Tópico, Varandinha e Visitas. Todos ficam dentro de um `ScreenVisible`. Ao voltar a ficar visível, o relógio se atualiza na hora. A prévia de A Rua, Identidade, Sincronizar e o vencimento dos Momentos continuam com `useNow`.

## Testes

- `apps/app/test/visibleNow.test.js`: "hidden screens pause the minute clock and the excluded ones do not" falha com as telas da base (28 de 67 asserções).
- `apps/app/test/pages.test.js`: pino do relógio de Ajustes da Página atualizado.
- `apps/app/test/salvosSnapshot.test.js`: o recorte de Salvos ganha o `useVisibleNow`.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/visibleNow.test.js
node apps/app/test/pages.test.js
node apps/app/test/salvosSnapshot.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Em cada plataforma: abrir Avisos, trocar de aba por alguns minutos e voltar. Os horários ("há 3 min") aparecem certos assim que a tela volta.

## Termos

Conferidos, sem mudança.

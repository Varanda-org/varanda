# Ponte do RPC serializa cada mensagem uma vez

Branch `perf/rpc-single-stringify`, empilhada em `perf/worklet-lazy-core`. As linhas citadas são as da `origin/main`.

## Causa

`createClient` e `createServerDispatcher` já entregam ao transporte o JSON de cada envelope (`send(message, text)`, `packages/rpc/lib/client.js:55`, `server.js:42` e `:134`). No celular, os dois lados da ponte entre o app e o worklet Bare ignoravam esse texto e chamavam `encodeFrame(message)` (`apps/app/src/client/native.js`, por volta da linha 100, e `send` em `apps/app/worklet/main.js`, por volta da linha 48), que faz `JSON.stringify` de novo. Cada pedido, resposta e evento era serializado duas vezes.

## Mudança

- `packages/rpc/lib/framing.js`: novo `encodeFrameText(text, max)`, que monta o mesmo quadro a partir do texto já serializado. `encodeFrame(obj, max)` continua conferindo que recebeu um objeto e passa a ser `encodeFrameText(JSON.stringify(obj), max)`. O tamanho é conferido antes de qualquer buffer ser alocado.
- `packages/rpc/index.js` exporta a função, e `docs/rpc.md` a descreve na seção 3 e a inclui na lista da seção 12.
- `native.js` e `worklet/main.js` enquadram o `text` que recebem e só voltam a `encodeFrame(message)` quando ele não é texto. Os dois despachantes do worklet (core e web) repassam o `text`.
- Os bytes no fio não mudam: mesmo cabeçalho, mesmo UTF-8 em JS puro (um surrogate solto vira `EF BF BD`), mesma recusa por tamanho, com a mesma mensagem.

Uma diferença de borda: um objeto cujo `toJSON` devolve `undefined` fazia `encodeFrame` lançar um `TypeError` de dentro de `utf8Encode`; agora lança `RpcError` `USAGE` (`'mensagem não é texto'`). Continua lançando, e os dois lados já tratam o erro.

## Testes

- `packages/rpc/test/framing.test.js` ganha quatro casos: bytes iguais aos de `encodeFrame` para ASCII, acentos, emoji e surrogate escapado; surrogate solto em `EF BF BD`; a mesma recusa em `max - 1`, `max` e `max + 1` para textos de 1, 2, 3 e 4 bytes por caractere; texto grande demais recusado sem alocar nenhum `Uint8Array`.
- `apps/app/test/bridgeFrame.test.js` (novo): confere os dois lados da ponte no código e roda `worklet/main.js` no caminho web com o pacote real: o quadro sai de `encodeFrameText`, `encodeFrame` não é chamado, e os bytes são os de `encodeFrame(message)`.
- `apps/app/test/helpers/stub-rpc.mjs` passa a reexportar `encodeFrameText`, que `native.js` agora importa.

Com os arquivos da `origin/main`, `bridgeFrame.test.js` fica em 0/3 e `framing.test.js` falha com `encodeFrameText is not a function`. Com a conferência de tamanho movida para depois da codificação, o caso de alocação falha.

A partir da raiz, um comando por linha:

```sh
npm run lint
node packages/rpc/test/framing.test.js
node apps/app/test/bridgeFrame.test.js
node apps/app/test/workletId.test.js
node apps/app/test/workletLazyCore.test.js
node packages/rpc/test/methods.test.js
npm run demo
```

## No aparelho

Falta, e é manual. No build de debug do Android e no simulador iOS: abrir o app, entrar, abrir Conversas e um grupo, mandar uma mensagem e uma foto. Tudo deve funcionar como antes.

## Termos

Conferidos, sem mudança.

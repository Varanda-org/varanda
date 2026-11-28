# Worklet carrega a sessão do core só no caminho do core

Branch `perf/worklet-lazy-core`. As linhas citadas são as da `origin/main`.

## Causa

`apps/app/worklet/main.js` pedia `@varanda/core/lib/session` no topo do arquivo (linha 20). O worklet que começa no tipo `web` não usa a sessão do core, mas carregava todo esse grafo de módulos na partida.

## Mudança

O `require` da sessão sai do topo e vai para dentro de `main()`, depois do retorno do tipo `web` e antes de `createSession`, como texto literal (o empacotador do Bare continua vendo o módulo). O `fs` continua no topo, porque `diagnostics()` o lê no caminho do core. O pacote gerado não é tocado.

## Testes

`apps/app/test/workletLazyCore.test.js` (novo). Com o `main.js` da base falham "worklet/main.js does not require the core session at load", "the core session require is a string literal after the web return, before createSession" e "the web path starts without ever requiring the core session" (este roda o worklet com todos os `require` simulados). "the core path with diagnostics starts and sends one diag line after the first answer" roda o caminho do core com `diagnostics: true` e confere a linha de diagnóstico, que lê o `fs` do topo. "mainWeb does not name the core session module" e "bare fs stays a module-level require before diagnostics" passam também na base: guardam o que não pode mudar.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/workletLazyCore.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Build de debug do Android e simulador iOS: o app abre, sincroniza e mostra o diário como antes, nos dois tipos de nó. O ganho de partida não foi medido.

## Termos

Conferidos, sem mudança.

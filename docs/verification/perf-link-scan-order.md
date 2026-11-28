# Busca de links pula palavras que não podem começar um link

Branch `perf/link-scan-order`. As linhas citadas são as da `origin/main`.

## Causa

`linkInToken` (`apps/app/src/links.js:241-244`) chamava `poisoned(token)` antes de `START_RE`. `poisoned` passa a palavra inteira por `displayText` e confere cada caractere, e rodava em toda palavra de todo texto mostrado com links, embora quase nenhuma comece com `http://`, `https://` ou `www.`.

## Mudança

`START_RE` vem primeiro; uma palavra sem início de link volta `null` sem passar por `poisoned`. Uma palavra com início de link passa por `poisoned` como antes, e `validStart` e `isHttpUrl` continuam conferindo por conta própria. `poisoned` é pura (não guarda estado), então só muda quanto trabalho é feito, não o resultado.

## Testes

`apps/app/test/links.test.js` ganha dois casos:

- equivalência: uma cópia do módulo com a ordem antiga (`poisoned` primeiro) e o módulo novo dão o mesmo resultado em `findLinks`, `hasLink` e `textSegments` (padrão, menções, hashtags, os dois) para 12283 textos gerados, com 4056 palavras envenenadas com início de link e 3471 sem;
- contagem: `poisoned` não roda para um texto longo sem início de link, roda para `https://a.com` e não para as palavras vizinhas.

Com o `links.js` da `origin/main`, o caso de contagem falha (asserções 4 e 7); o de equivalência passa, como deve. Com a linha de `poisoned` removida de vez, o de equivalência também falha.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/links.test.js
node apps/app/test/richText.test.js
node apps/app/test/linkPreview.test.js
npm run demo
```

## Termos

Conferidos, sem mudança.

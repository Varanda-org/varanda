# Instalação do service worker reaproveita o cache HTTP

Branch `perf/sw-install-http-cache`. As linhas citadas são as da `origin/main`.

## Causa

`fetchEntry` (`apps/app/scripts/sw.js`, por volta das linhas 185 a 208) buscava cada arquivo do precache com `cache: 'reload'`. Na primeira visita, a página acabava de baixar esses arquivos, e o service worker baixava tudo de novo.

## Mudança

- Um arquivo com sha256 é buscado primeiro com `cache: 'default'` e passa pelas mesmas conferências, na mesma ordem (status, tipo, redirecionamento, HTML, release, sha256, cabeçalhos). Se qualquer uma falhar, ou a busca der erro, ele é buscado uma única vez com `cache: 'reload'` e conferido de novo. Uma segunda falha faz a instalação falhar como hoje, sem guardar nada.
- Um arquivo sem sha256 continua com uma busca `cache: 'reload'`.
- As conferências foram para `checkEntry`, sem mudar o texto, para que a segunda tentativa rode o mesmo código. `credentials: 'omit'` e `redirect: 'error'` valem nas duas buscas.
- Quando a primeira resposta é recusada, o corpo dela é cancelado antes da segunda busca, para não segurar a conexão.
- O comentário de `deploy/seeder/Caddyfile` sobre o cache longo deixa de dizer que a instalação usa `cache: 'reload'`.
- Nada muda na hora de servir: `verifiedMatch`, a lógica de release e o tratador de `fetch` são os mesmos, e os bytes continuam conferidos pelo sha256 a cada resposta.

## Testes

`apps/app/test/sw.test.js` ganha seis casos de instalação: arquivo certo vem do cache HTTP sem `reload`; corpo velho na primeira busca gera um `reload` e guarda só os bytes certos; bytes errados duas vezes falham sem guardar nada; erro de rede na primeira busca gera um `reload`, e erro nas duas falha; arquivo sem sha256 usa um `reload`; uma resposta HTML recusada tem o corpo cancelado antes do `reload`. Com o `sw.js` da `origin/main`, o primeiro caso falha (`actual: [reload]`, `expected: [default]`).

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/sw.test.js
node apps/app/test/pwa.test.js
node apps/app/test/release.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Na web e no PWA, numa janela anônima, com as ferramentas de rede abertas: na primeira visita, os arquivos do precache saem do cache HTTP (sem segundo download completo). Depois de publicar uma versão nova, o service worker instala, e as respostas continuam conferidas.

## Termos

Conferidos, sem mudança.

## Não coberto

- Quando um arquivo falha nas duas buscas, os outros continuam baixando até o `Promise.all` terminar, como antes.
- Uma resposta ruim que chega da rede fica no cache HTTP do navegador, com ou sem esta mudança: uma busca `reload` também grava nele. Só o sha256 decide o que o service worker guarda.

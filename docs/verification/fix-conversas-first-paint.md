# Conversas mostra o esqueleto só com a lista vazia

Branch `fix/conversas-first-paint`. As linhas citadas são as da `origin/main`.

## Causa

`apps/app/src/screens/Conversas.js` (por volta da linha 1137) mostrava três linhas-esqueleto no rodapé enquanto a lista ao vivo não respondia, mesmo com as conversas guardadas já na tela. O esqueleto ficava embaixo das conversas reais, e a lista pulava quando ele sumia.

## Mudança

Função pura `listSkeleton({ loaded, count })` em `apps/app/src/conversas.js`. O rodapé com esqueleto só aparece com a lista vazia e ainda não carregada.

## Testes

- `apps/app/test/conversas.test.js`: "listSkeleton is true only while the list is not loaded and has no rows" falha com os dois arquivos da `origin/main`.
- `apps/app/test/chatSurfaces.test.js`: o pino do rodapé passa a ler o `listSkeleton`.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/conversas.test.js
node apps/app/test/chatSurfaces.test.js
node apps/app/test/conversasList.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Build de debug do Android, depois o simulador iOS, depois a web e o PWA:

1. Com conversas guardadas, fechar e reabrir o app com a rede lenta: as conversas guardadas aparecem sem esqueleto embaixo.
2. Numa instalação nova, sem nada guardado: o esqueleto aparece até a lista chegar.

## Termos

Conferidos, sem mudança.

## Não coberto

As linhas guardadas de grupos não têm horário (`apps/app/src/screenSnapshot.js`, por volta da linha 134), então ainda aparecem no fim e sobem quando a lista ao vivo chega. Guardar esse horário muda o que os Termos dizem que fica no aparelho.

# Foto guardada lida numa só transação

Branch `perf/peek-photo-one-read`. As linhas citadas são as da `origin/main`.

## Causa

Na web, cada leitura de uma foto guardada (`readName`, `apps/app/src/media/peekPhotoStore.js` por volta das linhas 231 a 250) listava o depósito inteiro do IndexedDB e só depois buscava a linha e os bytes. Com muitas fotos guardadas, cada miniatura custava uma listagem completa.

## Mudança

- `apps/app/src/media/peekPhotos.web.js`: `entry(name, binding)` lê o vínculo, a linha e os bytes numa só transação somente de leitura e responde `false` quando o vínculo é de outra identidade.
- `peekPhotoStore.js`: `readName` usa `entry` quando o depósito o tem, com as mesmas regras de leitura (validade, tamanho, tipo). Sem `entry`, continua listando e buscando como antes. As regras de remoção e de gravação não mudam.
- Diferença: pelo caminho de `entry`, uma linha presa a outra identidade nunca é apagada na leitura; ela só some como ausente. A corrida de `removeNames` fica como estava.

## Testes

Cada teste novo falha com os arquivos da base:

- `apps/app/test/peekPhotoStore.test.js`: "a read with entry makes one entry call and never lists", "without entry a read still lists and then gets", "the entry read keeps the read rules", "an entry read in flight when the binding changes answers null", "a failing or odd entry answers null and never throws" e "with entry, puts still list and evict to their caps".
- `apps/app/test/peekPhotosWeb.test.js`: "entry: a row bound to another identity answers false and stays", "entry matches get for a present, an absent and an expired row, in one read-only transaction" e "a read through the store over IndexedDB opens one transaction and never lists".
- `apps/app/test/peekKeepWeb.test.js`: o depósito falso ganha `entry`.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/peekPhotoStore.test.js
node apps/app/test/peekPhotosWeb.test.js
node apps/app/test/peekKeepWeb.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Na web e no PWA, com fotos guardadas da Espiadinha: abrir a lista e reabrir o app. As miniaturas aparecem como antes, e ao trocar de conta as da outra conta não aparecem.

## Termos

Conferidos, sem mudança.

## Não coberto

Uma linha vencida ou corrompida é apagada pelo nome, depois da leitura, como na `origin/main`. Se outra aba trocar de conta e guardar a mesma foto nesse intervalo, essa cópia nova se perde e é buscada de novo.

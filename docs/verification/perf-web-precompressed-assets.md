# App web com bundles pré-comprimidos

Branch `perf/web-precompressed-assets`. As linhas citadas são as da `origin/main`.

## Causa

O Caddy comprime cada resposta na hora (`encode zstd gzip`, `deploy/seeder/Caddyfile:115`), inclusive o bundle do app, que é o mesmo arquivo para todo mundo até a próxima versão. A compressão na hora usa um nível baixo, e o brotli, mais compacto, não é usado.

## Mudança

- `apps/app/scripts/finish-web.js` grava `<arquivo>.br` (brotli, qualidade 11) e `<arquivo>.gz` (gzip, nível 9) ao lado de cada arquivo `.js`, `.css`, `.json` ou `.svg` em `/_expo/static/` com mais de 1 KiB. As cópias são gravadas por último, depois do hash da versão, de `index.html` e de `sw.js`, cada uma num nome temporário renomeado no lugar. Uma nova execução as refaz.
- `index.html`, `sw.js` e `varanda-node-*.js` nunca ganham cópia: ficam fora de `/_expo/static/`, e o `update.sh` os regrava e copia de volta sozinhos (`update.sh:1724-1732`), o que deixaria uma cópia velha.
- `listAssets` não lista as cópias: a lista do precache e o id da versão são os mesmos com e sem elas, inclusive na segunda execução do servidor.
- `deploy/seeder/Caddyfile`: só o `file_server` do bloco do app (`handle {`, `:984-988`) ganha `precompressed br gzip`. O `encode zstd gzip` continua para o resto, e o bloco `/.well-known/*` não muda.
- O service worker confere o corpo já decodificado, então a conferência por sha256 não muda.

## Testes

- `apps/app/test/finishWebPrecompressed.test.js` (novo), sobre um `dist` montado num diretório temporário:
  - as cópias se descomprimem nos bytes originais;
  - não há cópia para arquivo pequeno, imagem, arquivo fora de `_expo/static`, `.map`, `index.html`, `sw.js` ou `varanda-node-<v>.js`;
  - versão, entradas do precache e `sw.js` iguais com e sem cópias;
  - uma nova execução dá os mesmos arquivos;
  - um `.br` ou `.gz` ao lado de um arquivo que não ganha cópia (pequeno, por exemplo) é um arquivo comum: entra no precache e continua no `dist` (todo endereço do precache existe depois da execução);
  - só o `file_server` do app tem `precompressed`.
- `apps/cli/test/caddyfile.test.js`: o pino do `file_server` do app passa a exigir `file_server {` com `precompressed br gzip`; o bloco `/.well-known/*` não pode ter `precompressed`; continuam dois `file_server`.

Com o `finish-web.js` da `origin/main`, falham os casos de cópia, de versão, de precache e de nova execução (este para o arquivo com `TypeError`); passam os dois de arquivo comum, que valem também antes da mudança. Só sem a exclusão em `listAssets`, os casos de versão e precache falham. Se a remoção das cópias antigas valer para todo `.js` de `/_expo/static/` e não só para os que ganham cópia, o caso do endereço do precache falha.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/finishWebPrecompressed.test.js
node apps/cli/test/caddyfile.test.js
node apps/app/test/release.test.js
node apps/app/test/pwa.test.js
node apps/cli/test/update.test.js
node apps/cli/test/deploy.test.js
npm run demo
```

## Medida

Num `dist` de 2026-11-28, `_expo/static` tem um só arquivo de texto, o bundle do app:

| Codificação | Bytes |
|---|---|
| sem compressão | 4.235.782 |
| gzip nível 9 | 1.273.888 |
| brotli qualidade 11 | 953.839 |

O brotli fica cerca de 25% abaixo do gzip. Comprimir leva cerca de 4,6 s por execução do `finish-web.js` neste Mac.

## Não rodado

- `caddy validate`: não há binário do Caddy nesta máquina, e o Docker precisa de aprovação. Falta conferir no servidor, depois do deploy, com `curl -sI -H 'Accept-Encoding: br' https://<domínio>/_expo/static/js/web/<bundle>.js`: a resposta deve vir com `Content-Encoding: br`, `Vary: Accept-Encoding` e o tamanho do `.br`.
- Que o `encode` do Caddy 2.11.6 não comprime de novo uma resposta que já tem `Content-Encoding` não foi conferido no código do Caddy nem num servidor.

## Não coberto

- Quando muda a origem de mídia, o `update.sh` roda o `finish-web.js` de novo numa cópia e aproveita só três arquivos; essa execução também gasta cerca de 4,6 s comprimindo cópias que descarta.
- Um navegador que aceita zstd mas não br continua recebendo zstd comprimido na hora.

## Termos

Conferidos, sem mudança.

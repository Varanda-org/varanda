# Bloco 0 dos escritores antes do reinício em `seeder-standalone` (branch test/seeder-standalone-writer-header)

Correção de teste intermitente. Nenhum código de produção muda.

## O problema

O teste `a standalone root purged at a restart keeps its header record for its member's writer; a mixed or keyless record is dropped` (`packages/core/test/seeder-standalone.test.js`) falhava em cerca de 1 de 3 rodadas, também com o arquivo rodando sozinho (`node packages/core/test/seeder-standalone.test.js`). Falhavam sempre as mesmas 3 asserções:

- `writer kept` dos escritores `WM` e `WN` (os de Z nas raízes `MIX` e `NOKEY`);
- `a group without a header record is never complete`, que vem da mesma falta.

O teste esperava `group-admitted` de cada núcleo, mas só esperava `downloaded` de `S` e `WS`. O semeador emite `group-admitted` antes de gravar o bloco 0 do núcleo no armazenamento principal. Quando o primeiro semeador fechava antes disso, o núcleo de `WM` ou `WN` ficava com `contiguousLength` 0. Na partida seguinte, o passo 3c (`packages/core/lib/seeder.js`, `core.contiguousLength === 0`) recusava esses escritores com `group-rejected` `no-header`. Como os membros já tinham saído da rede, nenhum join os trazia de volta.

Conferido com um log temporário (fora do commit) dos comprimentos logo antes do `close()`, em 8 rodadas: as 2 que falharam tinham `WM=0 WN=0`. Uma rodada com `WM=0 WN=0` passou, porque o fechamento chegou a gravar o bloco; nenhuma com `WM=1 WN=1` falhou. Nos logs do segundo semeador das rodadas com falha aparecem `WM:group-rejected:no-header` e `WN:group-rejected:no-header`.

## A correção

Antes de fechar o primeiro semeador, o teste espera o bloco 0 de `WV`, `WM` e `WN` (`downloaded(first.seeder, key, 1)`), como já fazia com `S` e `WS`. `WV` entra junto porque depende da mesma corrida, embora não tenha falhado nas rodadas observadas.

## Como verificar

```sh
node packages/core/test/seeder-standalone.test.js
npm run lint
npm run demo
```

- Antes, na `main`: 8 de 24 rodadas do arquivo sozinho falharam (2 de 8, 4 de 10 e 2 de 6, em três séries).
- Depois: 15 de 15 rodadas seguidas passaram, e 12 de 12 com seis cópias rodando ao mesmo tempo. Sempre 2 testes e 70 asserções, como antes, porque `downloaded` não é asserção.

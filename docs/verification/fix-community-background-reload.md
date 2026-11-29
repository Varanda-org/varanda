# Comunidade sem recargas por baixo de um grupo aberto

Branch `fix/community-background-reload`. As linhas citadas são as da `origin/main`.

## Causa

Três efeitos em `apps/app/src/screens/Comunidade.js` (por volta das linhas 302 a 338: versão da comunidade, versões dos grupos e marca de leitura) chamavam `load()` mesmo com um grupo aberto por cima. Cada recarga também mostrava o indicador de puxar para atualizar (`refreshing={loading && info !== null}`, por volta da linha 721; em `apps/app/src/screens/Comunidades.js`, por volta da linha 798), então a tela piscava ao voltar. A recarga ao voltar para o topo (por volta das linhas 327 a 332) já existia.

## Mudança

- `Comunidade.js`: os três efeitos continuam registrando o valor novo e só deixam de chamar `load()` quando `isTop === false`. Ao voltar, a recarga que já existia faz uma leitura.
- `Comunidade.js` e `Comunidades.js`: `refreshing` lê só um estado ligado pelo `onRefresh`, como em `apps/app/src/screens/Conversas.js` (por volta da linha 635). Em Comunidades, puxar ainda recarrega a lista e as prateleiras. No Android e no iOS o indicador acompanha só a leitura da lista: `reloadShelves()` só pede a nova leitura e não devolve uma promessa. Na web e no PWA, como na `origin/main`, ele some depois do giro mínimo de `RefreshableList`, porque o `refresh` de Comunidades não devolve a leitura; o de Comunidade espera `load()`, então lá ele acompanha a leitura também na web.

## Testes

- `apps/app/test/communityReload.test.js` (novo): "a covered community does not reload on version, group versions or seen until it returns" e "community refresh spinners read only the pull flag" falham com os dois arquivos da `origin/main`. "a visible community reloads on version, group versions and seen tick" confere o comportamento de sempre.
- `apps/app/test/comunidadesShelves.test.js`: pino do `refresh` atualizado. Ele continua exigindo que puxar recarregue as duas coisas.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/communityReload.test.js
node apps/app/test/comunidadesShelves.test.js
node apps/app/test/group-flow.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Build de debug do Android, depois o simulador iOS, depois a web e o PWA:

1. Abrir uma comunidade e o grupo geral dela. Num segundo aparelho, mandar mensagens e reações nesse grupo por um minuto.
2. Voltar para a comunidade: a tela não pisca e o indicador de atualizar não aparece.
3. Puxar a lista: o indicador aparece e some quando a leitura da lista termina, menos em Comunidades na web e no PWA, onde some depois do giro mínimo. Em Comunidades, as prateleiras podem chegar um pouco depois.

## Termos

Conferidos, sem mudança.

## Não coberto

Conversas continua recarregando quando fica escondida, porque essa leitura alimenta os avisos (`apps/app/App.js`, por volta da linha 2623).

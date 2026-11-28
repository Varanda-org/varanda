# Espiadinha reabre com a página guardada da última vez

Branch `fix/espiadinha-reopen-copy`. A correção fica em `apps/app/src/screens/Espiadinha.js`. As linhas abaixo são as da `origin/main`. O nome da função vale junto, se o arquivo andar.

## Causas

As quatro ficam presas em `apps/app/test/espiadinhaSnapshot.test.js`, cada uma num teste que falha com o `Espiadinha.js` da `origin/main`: "an empty page is stored only when it is complete", "a re-armed save with the allowed set unknown keeps a stranger and drops a denied author", "every purge re-arms a re-armed save; a wipe, another identity or an own deletion drops it", "a leave stores the armed page in the same turn" e "the armed save is flushed when the tab turns inactive or the app hides". A escrita na hora fica na função pura `flushPlan`.

1. `saveStep` (`apps/app/src/screens/Espiadinha.js`, por volta da linha 167) descartava de vez a gravação pendente na segunda mudança de geração. Na partida a geração anda várias vezes: `onFollows` chama `keepOnlyAuthors` (`apps/app/src/screens/ARua.js`, `MemberARua`, por volta da linha 2334), `commit` chama `dropAuthors` (`apps/app/src/blocksProvider.js`, `BlocksProvider`, por volta da linha 223) e, numa revogação, o `onRevokedRanges` registrado por `registerKeptStore` chama `bumpCacheGeneration` (`apps/app/src/media/keptLoad.js`, por volta da linha 230). Cada mudança de geração passa a rearmar a gravação na geração atual. Ela só cai num apagamento (`wipe`), noutra ligação, ou quando o sinal `refresh` andou (uma exclusão própria).

2. `rowsToWrite` (o mesmo arquivo, por volta da linha 156), com a gravação rearmada e o conjunto de seguidos ainda desconhecido, devolvia `null`. `flushSave` (por volta da linha 327) já tinha zerado a pendência (`saveRef.current = null`, por volta da linha 337), então nada tentava de novo. Agora ficam as linhas cujos autores passam todos por `notDenied` (não bloqueados). Devolve `null` só quando a página tinha linhas e nenhuma delas fica.

3. `rowsToWrite` gravava `[]` para uma primeira página vazia e incompleta, e a partida seguinte não tinha o que pintar. Uma página que o nó devolveu vazia e marcada incompleta (`meta.incomplete`, montada em `loadFirst`, por volta da linha 576) não grava nada. Uma página vazia completa continua gravando `[]`, e também uma página incompleta que só ficou vazia porque a pessoa seguiu os autores dela.

4. A espera de 2 segundos (`SAVE_DELAY_MS`, por volta da linha 65, no `armTimer` por volta da linha 362) se perdia ao sair da aba ou do app. Sair da aba (a tela fica inativa, um efeito sobre `active`) ou o app ir para o segundo plano (`subscribeVisible`, em `apps/app/src/visibility.web.js`, por volta da linha 17, e `apps/app/src/visibility.native.js`, por volta da linha 23) grava na hora a pendência. Com a lista fora de vista (`awayFrom`), uma gravação armada ou rearmada depois da saída também grava na hora, sem a espera. Continua só depois que o `block.list` ao vivo desta execução respondeu (`flushSave`, por volta da linha 332).

## Testes

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/espiadinhaSnapshot.test.js
node apps/app/test/peekSnapshot.test.js
node apps/app/test/localCaches.test.js
node apps/app/test/cachedRows.test.js
node apps/app/test/screenSnapshot.test.js
node apps/app/test/screenSnapshotStore.test.js
node apps/app/test/memberBlocks.test.js
node apps/app/test/diarioSnapshot.test.js
node apps/app/test/platformGate.test.js
npm run demo
```

## No aparelho

Celular primeiro: build de debug do Android, depois o simulador iOS, depois a web e o PWA. As marcas pedem bundle de desenvolvimento com `EXPO_PUBLIC_VARANDA_PERF=1` (`apps/app/src/perfMarks.js`).

No Android, o passo principal: abrir a Espiadinha, mandar o app para o segundo plano em até 2 s, encerrar o app e reabrir. As linhas pintam antes de `peek.read` responder. A marca `rows-snapshot:espiadinha` (por volta da linha 891) aparece antes de `rows-live:espiadinha` (`noteShown`, por volta da linha 387).

Também: sair da aba para outra aba em até 2 s, encerrar e reabrir. O mesmo resultado.

O mesmo no simulador iOS, na web e no PWA.

## Termos

Conferidos, sem mudança. A mesma página já era guardada. Nada de novo fica no aparelho.

## Não coberto

A gravação ainda se perde se o app morre antes de o `block.list` desta execução responder: uma saída nesse intervalo só marca a gravação como pendente. Com o conjunto de seguidos ainda desconhecido, um autor desbloqueado nesta execução continua fora da página guardada até o próximo apagamento. Um bloqueio ou desbloqueio (que move o sinal `refresh`) com uma gravação armada ainda a descarta, como antes; a página nova guarda quando a lista voltar a aparecer. Uma saída enquanto um `follow.add` ainda não respondeu pode guardar a pessoa recém-seguida; a limpeza de seguidos de A Rua ou o próximo `peek.read` a tira. O tempo de `peek.read` no nó é outro PR.

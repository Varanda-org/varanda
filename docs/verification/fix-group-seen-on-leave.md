# Grupo envia a marca de leitura pendente ao sair

Branch `fix/group-seen-on-leave`. As linhas citadas são as da `origin/main`.

## Causa

O efeito da marca de leitura em `apps/app/src/screens/Grupo.js` (por volta das linhas 1954 a 1977) zerava a marca pendente (`seenPending.current = false`) quando a tela deixava de ser a do topo, sem enviá-la. A tela desmontava depois, e o envio final não tinha mais nada para mandar. O nó só move a marca para a frente (`packages/web-member/lib/member-ops.js`, por volta da linha 5546), então a próxima abertura caía na mesma mensagem antiga. Além disso, o temporizador de 400 ms era rearmado a cada mudança do cursor e, num grupo movimentado, podia nunca disparar.

## Mudança

- `apps/app/src/readPosition.js`: função pura `seenStep` e `SEEN_MAX_WAIT_MS = 1500`. Ela decide entre descartar, enviar, segurar e esperar.
- `Grupo.js`: ao perder o topo ou a visibilidade com uma marca pendente, envia na hora. A espera de 400 ms continua, limitada a 1,5 s desde a primeira vez que armou. `markSeen` não muda.

## Testes

Cada teste novo falha com o `Grupo.js` e o `readPosition.js` da `origin/main` (conferido trocando os dois pela versão da `origin/main`):

- `apps/app/test/readPosition.test.js`: "seenStep drops, flushes, holds or waits, and flushes at 1500 ms".
- `apps/app/test/group-flow.test.js`: "Grupo sends a pending seen mark when it stops being the top screen, once" e "Grupo sends a seen mark by 1500 ms when the cursor changes every 300 ms". O pino de "Grupo marks only what shows: visible, on top, a reader, the latest read painted" foi atualizado.
- `apps/app/test/chatGestures.test.js`: pino do efeito atualizado.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/readPosition.test.js
node apps/app/test/group-flow.test.js
node apps/app/test/chatGestures.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Build de debug do Android, depois o simulador iOS, depois a web e o PWA:

1. Abrir o grupo geral de uma comunidade com mensagens não lidas, rolar até o fim e voltar logo em seguida.
2. Reabrir o grupo: ele abre no fim, não na mensagem antiga.
3. Num grupo com mensagens chegando a cada poucos segundos, rolar até o fim e ficar parado: em até 1,5 s a conversa sai das não lidas em Conversas.

## Termos

Conferidos, sem mudança.

## Não coberto

O pulo ao abrir (a lista guardada pinta no fim e depois rola até a primeira não lida) fica para outro PR. Se o app morre antes do envio, a marca se perde como antes.

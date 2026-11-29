# Grupo abre de uma vez na primeira mensagem não lida

Branch `fix/group-open-landing`, empilhada em `perf/group-open-one-read`. As linhas citadas são as da `origin/main`.

## Causa

Ao abrir um grupo com mensagens não lidas, a lista aparecia antes de saber onde parar. As linhas guardadas pintavam e rolavam para o fim (`apps/app/src/screens/Grupo.js:1844-1853`). Depois a leitura ao vivo planejava a chegada (`readPosition.js:35-41`), até 3 páginas antigas entravam por cima (`Grupo.js:2750`, âncora desligada até a chegada), e a lista pulava para a primeira não lida. Quem abria via a lista correr e pular.

## Mudança

- `apps/app/src/readPosition.js`: `openCurtain({ placed, planKind, hint, elapsedMs, shownBeforePlan })` e `OPEN_CURTAIN_MS = 2500`. A capa fica enquanto a chegada não terminou, o prazo não venceu e a lista ainda não foi vista, quando o plano é ir até uma linha (`'row'` ou `'older'`) ou, antes do plano, quando quem abriu avisou que há não lidas (`unreadHint`).
- `Grupo.js`: a capa é uma camada opaca com o `Skeleton`, desenhada por cima da lista, que continua com opacidade e layout normais. Assim `scrollToIndex`, o ajuste da chegada e a visibilidade das linhas funcionam como antes, e nenhuma marca de leitura sai antes da chegada (como antes). Enquanto há capa, a lista fica escondida dos leitores de tela.
- Uma lista que já apareceu sem aviso de não lidas nunca é coberta depois: o grupo guardado que pintou na hora continua na tela.
- Um único temporizador por abertura tira a capa em 2,5 s, mesmo que a chegada não termine. Ele conta o prazo como vencido ao disparar (o relógio lido na renderização pode estar um pouco atrás) e não renderiza de novo uma abertura que já chegou.
- O invólucro que esconde a lista dos leitores de tela tem `collapsable={false}`: achatado, ele poderia mover a vista nativa da lista no momento em que a capa sai.
- Leitura de Página e a aba Tópicos nunca têm capa.
- O botão "ir para o fim" não aparece por cima da capa: a caminhada da chegada rola a lista por baixo dela, e cada rolagem conta como longe do fim. Ele volta, se ainda couber, quando a capa sai.
- A regra de produto não muda: a abertura continua na primeira não lida, até 3 páginas para trás.
- A propriedade `unreadHint` ainda não é passada por ninguém; o PR `fix/group-open-unread-hint` liga Conversas e Comunidade a ela.

## Testes

- `apps/app/test/readPosition.test.js`: tabela de `openCurtain`, com a precedência das regras e `OPEN_CURTAIN_MS === 2500`.
- `apps/app/test/groupOpenCurtain.test.js` (novo), rodando o próprio trecho da tela:
  - aberto com aviso, passando por `'older'` e `'row'`: coberto até a chegada, depois descoberto;
  - sem aviso, linhas guardadas pintadas e depois plano `'row'`: nunca coberto;
  - sem linhas guardadas e sem aviso: coberto só quando há plano de linha;
  - prazo vencido: descoberto, e não volta; o temporizador força uma renderização e marca o prazo como vencido, e nada faz numa abertura que já chegou;
  - Página e Tópicos nunca cobertos;
  - abrir outro grupo zera a trava;
  - o botão "ir para o fim" fica fora enquanto há capa.
- `apps/app/test/chatGestures.test.js`: pinos da camada irmã da lista e de `keepVisiblePosition={placed}`.

Com o `Grupo.js` e o `readPosition.js` da base, os casos novos falham (o caso "nunca coberto" passa, como deve).

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/readPosition.test.js
node apps/app/test/groupOpenCurtain.test.js
node apps/app/test/chatGestures.test.js
node apps/app/test/group-flow.test.js
node apps/app/test/groupOpenRead.test.js
npm run demo
```

## No aparelho

Falta, e é manual, no simulador iOS, no build de debug do Android e na web:

1. Num aparelho sem o grupo guardado, abrir um grupo com várias mensagens não lidas. A tela mostra as linhas de carregamento e depois a conversa já parada na primeira não lida, sem rolar nem pular.
2. Abrir de novo o mesmo grupo (agora guardado), por um caminho sem aviso de não lidas (link de convite). A conversa guardada aparece na hora e não é coberta.
3. Com a rede lenta, a capa sai em 2,5 s, mesmo sem chegada.
4. Com VoiceOver ou TalkBack, enquanto há capa, a lista não é lida.

## Termos

Conferidos, sem mudança.

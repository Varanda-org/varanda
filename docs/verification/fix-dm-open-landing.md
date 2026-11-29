# Conversa privada abre de uma vez na primeira mensagem não lida

Branch `fix/dm-open-landing`, empilhada em `fix/group-open-landing`. As linhas citadas são as da `origin/main`.

## Causa

A conversa privada tinha o mesmo caminho que o grupo tinha antes de `fix/group-open-landing`. O plano de chegada só existe depois da leitura ao vivo (`apps/app/src/screens/Mensagem.js:1005`), então as linhas guardadas pintavam antes dele. Depois, as páginas antigas entravam por cima com a âncora desligada até a chegada (`keepVisiblePosition={placed}`, `:2173`), e a lista pulava para a primeira não lida. O esqueleto próprio da lista é o `ListEmptyComponent` (`:2105`), que não aparece quando há linhas guardadas.

## Mudança

- `Mensagem.js`: a mesma capa de `fix/group-open-landing`, com `openCurtain` e `OPEN_CURTAIN_MS` de `apps/app/src/readPosition.js`. A capa é uma camada opaca com o `Skeleton`, desenhada por cima da lista, que continua com opacidade e layout normais: `scrollToIndex`, o ajuste da chegada e a visibilidade das linhas funcionam como antes. Enquanto há capa, a lista fica escondida dos leitores de tela. O invólucro que a esconde tem `collapsable={false}`, para a vista nativa da lista não se mover quando a capa sai.
- Uma lista que já apareceu sem aviso de não lidas nunca é coberta depois. A trava vale por abertura: o escopo é a pessoa, a Página e a própria chave (`peer`, `pageKey`, `ownKey`), as mesmas dependências do efeito que reinicia a abertura.
- Um único temporizador por abertura tira a capa em 2,5 s, mesmo que a chegada não termine. Ele conta o prazo como vencido ao disparar e não renderiza de novo uma abertura que já chegou. Fica num efeito próprio, que só arma com a conversa desbloqueada (`gate.ready`): numa conversa bloqueada a tela não desenha a lista, e o relógio da abertura só começa na primeira renderização que a desenha. Sem isso, desbloquear depois de 2,5 s deixaria a capa sem temporizador. Uma conversa bloqueada de novo antes da chegada mantém esse relógio, e o temporizador espera só o que falta do prazo.
- O botão "ir para o fim" não aparece por cima da capa: a caminhada da chegada rola a lista por baixo dela, e cada rolagem conta como longe do fim.
- Nova propriedade opcional `unreadHint` (só `true` conta). O PR `fix/group-open-unread-hint` a passa quando a linha de Conversas tem não lidas.
- Sem exceções novas: uma conversa com chave antiga, a vista da Página como remetente e uma conversa bloqueada ou vão até a primeira não lida, ou planejam `'end'`, e com plano `'end'` a regra não cobre.
- A marca de leitura continua esperando a chegada, e a regra de produto não muda: a abertura continua na primeira não lida.

## Testes

- `apps/app/test/dmOpenCurtain.test.js` (novo), rodando o próprio trecho da tela:
  - a capa vem só de `openCurtain`, é irmã depois da lista, as três propriedades de acessibilidade ficam só na vista interna e só enquanto há capa, e a lista mantém as propriedades de rolagem e de visibilidade;
  - aberta com aviso, passando por `'older'` e `'row'`: coberta até a chegada, depois descoberta;
  - sem aviso, linhas guardadas pintadas antes do plano: nunca coberta;
  - sem linhas guardadas e sem aviso: coberta só quando há plano de linha, até a chegada;
  - prazo vencido: descoberta, e não volta;
  - a chave própria chegando no meio da abertura (nó do aparelho): com aviso, continua coberta e o prazo conta a partir da troca; sem aviso, a lista guardada já vista nunca é coberta;
  - o efeito de escopo marca o início e limpa os próprios temporizadores; abrir outra conversa zera a trava;
  - o efeito do prazo não arma nada com a conversa bloqueada; desbloqueada, arma o que falta do prazo (2,5 s na primeira lista, nada se já venceu), força uma renderização, conta o prazo como vencido, nada faz numa abertura que já chegou, e a limpeza o cancela;
  - a lista desenha as mesmas linhas que a trava lê (`data={rows}`), e o botão "ir para o fim" espera a capa sair.
- `apps/app/test/chatGestures.test.js`: o botão "ir para o fim" nunca aparece por cima da capa, nas duas conversas.

Com o `Mensagem.js` da base, `dmOpenCurtain.test.js` falha.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/dmOpenCurtain.test.js
node apps/app/test/chatGestures.test.js
node apps/app/test/readPosition.test.js
node apps/app/test/groupOpenCurtain.test.js
node apps/app/test/mensagemRows.test.js
node apps/app/test/mensagemSnapshot.test.js
npm run demo
```

## Não coberto

- Trocar de bloqueada para desbloqueada com a conversa aberta, ou o contrário, esbarra num erro que já existe na `origin/main`: `MensagemThread` chama hooks depois do retorno da conversa bloqueada (`Mensagem.js`, por volta das linhas 1722 e 1736), e o React lança um erro quando uma renderização chama mais ou menos hooks que a anterior. Este PR não mexe nisso; o prazo acima vale quando essa troca funcionar.

## No aparelho

Falta, e é manual, no simulador iOS, no build de debug do Android e na web:

1. Num aparelho sem a conversa guardada, abrir uma conversa privada com várias mensagens não lidas. A tela mostra as linhas de carregamento e depois a conversa já parada na primeira não lida, sem rolar nem pular.
2. Com a conversa guardada e mensagens novas, tocar na linha dela em Conversas (com `fix/group-open-unread-hint`): o mesmo.
3. Abrir uma conversa sem não lidas: aparece na hora, sem capa.
4. Com a rede lenta, a capa sai em 2,5 s, mesmo sem chegada.
5. Com VoiceOver ou TalkBack, enquanto há capa, a lista não é lida.

## Termos

Conferidos, sem mudança.

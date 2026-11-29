# Linha com não lidas avisa a conversa

Branch `fix/group-open-unread-hint`, empilhada em `fix/group-open-landing`, com `fix/community-background-reload` e `fix/conversas-first-paint` mescladas (este PR mexe nos mesmos arquivos de Comunidade e Conversas). As linhas citadas são as da `origin/main`.

## Causa

`fix/group-open-landing` cobre a abertura de um grupo até a chegada na primeira não lida, mas uma lista que já apareceu nunca é coberta. Um grupo guardado no aparelho pinta as linhas guardadas antes do plano, então sem aviso de quem abriu ele ainda aparecia no fim e pulava. As listas de Conversas e de grupos da comunidade sabem que a linha tem não lidas (`apps/app/src/conversas.js:99, 119`), mas abriam a conversa só com a chave (`apps/app/src/screens/Conversas.js:1183, 1191`; `apps/app/src/screens/Comunidade.js:666, 669`).

## Mudança

- `apps/app/App.js`: `openGroup(group, options)` guarda `params: { unread: true }` só quando `options.unread === true`; `openMessage` acrescenta `unread: true` aos parâmetros na mesma condição, ao lado de `initial` e `oldPage`. `Grupo` e `Mensagem` recebem `unreadHint` desse parâmetro.
- `Conversas.js`: a linha de conversa privada passa `{ unread: true }` quando `item.unread === true`; a de grupo, quando `item.unread > 0`.
- `Comunidade.js`: `openGroup` repassa as opções; as linhas de grupo de membro (normal e de reparo) passam o aviso só quando mostram a contagem de não lidas (`unreadLabel(g.unread)` não vazio), para a capa seguir o que a linha mostra. A linha da Página, o índice e os grupos tirados da lista não passam nada.
- O aviso é `true` ou ausente, nunca `false`. Toda outra abertura (link de convite, Comunidades, grupo recém-criado, abertura na fila depois de entrar, Nova conversa) continua como hoje: o grupo guardado aparece na hora.
- Na conversa privada, o aviso só tem efeito com `fix/dm-open-landing`, que dá a `Mensagem` a mesma capa. Até lá, `Mensagem` recebe a propriedade e a ignora.

## Testes

- `apps/app/test/groupOpenHint.test.js` (novo), rodando num contexto vm o próprio código das telas:
  - `openGroup` e o trecho de `openMessage` de `App.js`, com os avisos `{ unread: true }`, `{ unread: false }`, `{}`, `undefined`, `{ unread: 1 }` e `{ unread: 'true' }`: só o primeiro guarda `unread: true`;
  - `unreadHint` de `Grupo` e de `Mensagem` vem só de um parâmetro `true`;
  - as funções de toque das linhas de Conversas e de Comunidade, com e sem não lidas, e na Comunidade uma contagem que a linha não mostra (`1.5`, `'3'`, `true`) sem aviso; a linha da Página e os grupos tirados da lista sem aviso;
  - nenhum ponto passa `{ unread: false }`.
- `apps/app/test/conversas.test.js`: o pino das funções de toque das linhas passa a ser as chamadas novas, com o aviso só quando há não lidas.

Com `App.js`, `Conversas.js` e `Comunidade.js` da base, `groupOpenHint.test.js` falha (103 de 120 asserções passam).

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/groupOpenHint.test.js
node apps/app/test/conversas.test.js
node apps/app/test/conversasList.test.js
node apps/app/test/communityReload.test.js
node apps/app/test/comunidadesShelves.test.js
node apps/app/test/group-flow.test.js
node apps/app/test/groupOpenCurtain.test.js
npm run demo
```

## Não coberto

- Uma abertura com aviso fica coberta enquanto a leitura do grupo não responde, no máximo 2,5 s: sem internet, uma leitura sem resposta deixa a capa por cima das linhas guardadas até o prazo. Uma falha ou a resposta de um grupo bloqueado tira a capa assim que chega, porque o plano passa a `end`; o erro só aparece sem linhas guardadas, como na `origin/main`.
- Um segundo toque rápido na mesma linha, com a contagem ainda antiga, mostra as linhas de carregamento por um instante.

## No aparelho

Falta, e é manual, no simulador iOS, no build de debug do Android e na web:

1. Com um grupo já guardado no aparelho e mensagens novas nele, tocar na linha do grupo em Conversas. A tela mostra as linhas de carregamento e depois a conversa parada na primeira não lida, sem mostrar o fim antes.
2. O mesmo pela lista de grupos de uma comunidade, no grupo principal.
3. Tocar num grupo sem não lidas: a conversa guardada aparece na hora, sem capa.
4. Abrir o mesmo grupo por um link de convite: aparece na hora, sem capa.

## Termos

Conferidos, sem mudança.

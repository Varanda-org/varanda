# Publicação editada na Busca e na tela de uma hashtag (branch fix/search-edited-posts)

`diary.peek` devolve cada bloco como foi escrito e não aplica `post-edit` (`docs/rpc.md` 5.27). A Busca e a tela Assunto só liam o bloco da publicação, então mostravam o texto original, sem "editado".

## O que muda

- Semeador: rota nova `GET /index/edits/<ref>,<ref>,...` (`indexEdits` em `packages/core/lib/seeder.js`, `INDEX_EDITS_RE` em `apps/cli/lib/seed-ws.js`), que só diz em que bloco está a edição mais nova de cada publicação. É uma rota à parte porque os apps já instalados recusam uma resposta de `/index/topic` com uma chave a mais.
- App: a Busca e a Assunto pedem esse bloco ao nó com `diary.peek`, junto com a publicação, e aplicam a edição só se ela for um `post-edit` verificado do mesmo diário para aquela publicação (`applyEdits` em `apps/app/src/postEdit.js`).
- Edição indicada que não pôde ser lida ou conferida, ou que foi apagada: a publicação conta como indisponível, em vez de mostrar o texto antigo como se fosse o atual.
- Semeador anterior (404) ou falha na rota: a publicação aparece com o texto original, como antes.

## Limites

- Só vale depois que o semeador for atualizado.
- O índice de palavras do semeador continua com o texto original. Uma palavra acrescentada na edição não encontra a publicação, e uma publicação cuja edição tirou a palavra não aparece.
- Cada página de resultados faz um pedido a mais a `/index`.

## Como verificar

```sh
node packages/web-member/test/e2e-search-edit.test.js
node packages/core/test/seeder-post-public.test.js
node apps/cli/test/seed-ws.test.js
node apps/app/test/postEdit.test.js
node apps/app/test/topicPage.test.js
```

`e2e-search-edit.test.js` roda em loopback, com DHT local: um nó do navegador edita uma publicação, um semeador real a indexa e outro nó a lê pelos módulos do app. Com `applyEdits` sem efeito, ele e `postEdit.test.js` falham.

Não conferido em aparelho, emulador nem navegador.

# Causa real quando algo não está disponível (branch fix/unavailable-real-cause)

Seis telas usavam o texto "versão web" para qualquer impedimento, inclusive dentro da própria versão web.

| Onde | Causa | Antes | Agora |
|---|---|---|---|
| Anunciar, Editar anúncio | conta fechada | "Fotos só podem ser publicadas na versão web." | "Entre com sua passkey para adicionar fotos." |
| Denunciar, Recorrer de um bloqueio | conta fechada | formulário ou "carregando…" | "Entre com sua passkey para denunciar." / "... para recorrer." |
| Denunciar, Recorrer de um bloqueio | sem passkey | texto da versão web ou "carregando…" | "Crie sua passkey para denunciar." / "... para recorrer." |
| Cartão de enquete | publicação inválida | "Para votar, use a versão web do Varanda." | "Não dá para votar nesta publicação." |
| Cartão de evento | publicação inválida | "Para responder, use a versão web do Varanda." | "Não dá para responder a este evento." |

Numa conexão sem conta (`node.hosted` diferente de `true`), os textos da versão web continuam iguais; unificá-los é a #1002.

A causa vem de `accountBlock` e o texto de `accountBlockText`, `photoBlockText` e `cardBlockText`, em `apps/app/src/accountGate.js`, sem React.

## Como verificar

```sh
node apps/app/test/accountGate.test.js
node apps/app/test/feiraCompose.test.js
```

`accountGate.test.js` cobre cada causa e confere no código-fonte que as seis telas usam o módulo. Sem distinguir as causas, ele falha.

Não conferido em aparelho, emulador nem navegador.

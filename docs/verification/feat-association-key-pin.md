# Associação presa na descoberta da instalação

Branch `feat/association-key-pin` (Refs #64). O app traz a chave pública da associação de `https://bora.varanda.app` (`apps/app/src/associationPin.js`), um build do app na EAS pode prender a própria instalação com `EXPO_PUBLIC_VARANDA_INSTALLATION` e `EXPO_PUBLIC_VARANDA_ASSOCIATION` (o deploy da página web não repassa esse par), a associação guardada de qualquer instalação nunca é trocada por uma resposta posterior do `/varanda.json`, e a instalação padrão só aceita mídia num endereço `https://*.varanda.app` (`allowedMedia`). Vale no app nativo (`configStore.native.js`) e na página hospedada (`configStore.web.js`).

## Chave conferida

- `https://bora.varanda.app/varanda.json` respondeu `7a4e241c474e6f9d3b45d010e55af5d02af8c62ed4550d4534494dda1ae73a8d` em 2026-11-29 (uma leitura por TLS), o mesmo valor de `DEFAULT_ASSOCIATION`. A confirmação de que é a `VARANDA_ASSOCIATION` da implantação de produção cabe ao mantenedor.

## Testes automáticos

Cada arquivo rodado sozinho com `node apps/app/test/<arquivo>.test.js`:

- `associationPin.test.js` 12 testes, 103 asserções: instalação padrão presa com o ambiente vazio, diferente ou malformado; par do build casado pela origem (barra final, `:443`, chave em maiúsculas); chave malformada recusa (motivo `build`); `storedAssociation`, `usableStored` e `refusalOf` em todos os motivos; textos sem travessão e sem as palavras proibidas da tela de conexão; `allowedMedia` aceita `https://media.varanda.app` e subdomínios na instalação padrão e recusa outro domínio, o próprio `varanda.app`, sufixo parecido, porta, caminho, usuário, http e maiúsculas, e deixa a mídia das outras instalações como está; a instalação padrão escrita com ponto final (`https://bora.varanda.app.`) continua presa à chave e à regra da mídia.
- `installationStore.test.js` 46 testes, 372 asserções (nativo, `expo-file-system` simulado): primeira abertura na instalação padrão com outra chave (null, recusa `pin` com o erro, nada gravado, mídia intacta), depois a chave presa com mídia em `media.varanda.app` (aplicada) e com mídia fora de `varanda.app` (resposta aceita, mídia deixada de fora); a mesma instalação escolhida com ponto final recusa outra chave e deixa de fora a mídia fora de `varanda.app`; revalidação recusada com o registro e a mídia intactos; origem própria presa à chave guardada; troca em dois passos bloqueada através de uma resposta inválida (marca `invalid`, nada sem rede, outra chave recusada, a mesma chave limpa a marca); troca explícita de endereço e volta; par do build; registro estranho na instalação padrão não usado e substituído pela resposta presa; salvar de novo o mesmo endereço mantém o registro marcado, que continua recusando outra chave; arquivo ilegível durante a revalidação ainda recusa outra chave, sem gravar nada; arquivo existente cuja leitura falha não conta como primeiro contato numa origem sem chave presa, a resposta não é usada e nada é gravado; um arquivo lido que não é JSON válido conta como vazio e a próxima resposta aceita o conserta, também na instalação padrão; com o registro marcado, a associação lida antes da busca continua recusando outra chave; a mesma chave depois de uma leitura que falha não regrava o arquivo (a origem salva fica); salvar o endereço sobre um arquivo corrompido grava só a origem, e com uma leitura que falha não grava nada, avisa e mantém o endereço anterior; um registro marcado reescrito durante a busca ainda recusa outra chave; a instalação do build rodando ao lado de uma origem salva nunca substitui o registro dessa origem.
- `configStoreWeb.test.js` 25 testes, 110 asserções: as mesmas regras na página hospedada, com `location.origin`, a mídia da instalação padrão só em `varanda.app` (resposta ao vivo e revalidação; outra instalação mantém a sua), incluindo `getItem` que falha na descoberta e na revalidação, um valor que não é JSON válido, que conta como vazio e é regravado, e um registro marcado apagado durante a busca, que ainda recusa outra chave.
- `installation.test.js` 16 / 256, `localCaches.test.js` 20 / 156 (a revalidação recusada volta antes de `wipeLocalCaches`, e `begin` mostra o erro da recusa), `connectText.test.js` 9 / 37 (os três textos de recusa passam direto pela tela de conexão), `discovery.test.js` 5, `discoverHosted.test.js` 8, `config.test.js` 16, `ruaSnapshot.test.js` 48, `backgroundTask.test.js`, `platformGate.test.js`.
- `npx standard` nos arquivos alterados passa.

Conferências de mutação (cada uma desfeita depois):

- Loja nativa de volta à versão da `main`: 8 dos 36 testes de então falham (revalidação recusada, marca `invalid`, primeira abertura recusada, revalidação presa, origem própria, troca em dois passos, par do build, registro estranho).
- Nativo, `applyMedia` antes da recusa na revalidação: os dois testes de revalidação recusada falham na mídia. No caminho aguardado: 3 testes falham.
- Nativo, resposta inválida apagando o registro em vez de marcá-lo: o teste da marca e o da troca em dois passos falham.
- Nativo, sem a conferência `current()` em `writeDiscovered`: o teste da leitura presa falha.
- Nativo, salvar o mesmo endereço descartando um registro marcado: só o teste novo de salvar falha. Nativo e web, sem a associação do caminho rápido na revalidação: só o teste do registro ilegível falha.
- Registro ilegível, nativo e web: sem a guarda do caminho aguardado, com a leitura que falha voltando a contar como vazia, sem a associação lida antes da busca, sem a guarda de `writeDiscovered` (nativo) e sem `if (!readFailed)` na revalidação: cada mutação faz falhar o teste novo correspondente. Um JSON inválido de volta a contar como ilegível (nativo e web) a guarda da origem salva desligada em `writeDiscovered`, `saveInstallation` gravando depois de uma leitura que falha e o caminho aguardado sem a associação lida antes da busca: cada uma faz falhar o seu teste.
- Loja web de volta à versão da `main`: 10 dos 18 testes de então falham. Só a ordem de `applyMedia` invertida: 4 testes falham na mídia.
- A instalação padrão comparada só pelo texto exato (sem tirar o ponto final): os dois testes novos de `associationPin.test.js` e o teste nativo do ponto final falham.
- Sem `allowedMedia` em `applyMedia`: no nativo, o teste da primeira abertura na instalação padrão falha; na web, o teste novo de mídia falha (2 asserções).
- `node.js` e `connectText.js` de volta à `main`: as 7 asserções novas de `localCaches.test.js` e o teste novo de `connectText.test.js` falham.

## Não conferido

- Aparelhos: nada rodou no Android, no simulador iOS nem num navegador. A tela de recusa e a nota "A instalação respondeu com outra configuração. O app continua com a que já conhecia." foram conferidas só pelo código e pelos testes de fonte.
- Um build da EAS com o par `EXPO_PUBLIC_VARANDA_INSTALLATION` e `EXPO_PUBLIC_VARANDA_ASSOCIATION` (a inserção do Metro foi conferida só pela forma literal das leituras).
- O caminho de uma resposta inválida numa revalidação, que continua limpando os caches locais e desconectando, como antes desta mudança.

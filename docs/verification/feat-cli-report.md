# Denúncia pela CLI (branch feat/cli-report)

Parte da #142. O nó core passa a responder `report.sign` para denúncia de publicação e de conta (v1), e a CLI ganha `varanda report`. O serviço de conta aceita o `signer` de um diário core em `POST /account/report`.

## O que muda

- **Nó core (`packages/core/lib/session.js`, `packages/core/lib/member.js`).** `report.sign` assina a declaração `varanda-report-v1` sem mudá-la, com `member` igual à chave do próprio diário, pelo assinante Ed25519 do diário (`diary.keyPair`), e devolve `{ signature, signer }` (hex128 e hex64; `signer` é a chave pública crua do assinante). Com `writer`, `group`, `anexo` ou `kind` responde `USAGE` `'no nó core, só denúncia de publicação ou de conta'`. Sem identidade, `NOT_FOUND`. Interrompe uma sincronização em curso como as outras leituras de membro (abre o armazenamento), não acrescenta bloco e não fala com ninguém. A própria chave é `USAGE` `'não é possível denunciar a própria chave'`; uma declaração que `report.js` recusa é `USAGE` `'denúncia inválida'`. `dm.reportSign`, `account.sign` e todo outro `*.sign` de membro, exceto `page.sign` (5.84), continuam recusados.
- **`verifyReportBySigner` (`packages/core/lib/report.js`).** Só campos v1. Exige `isDiaryOfSigner(member, signer)` e então confere a declaração v1 sob o `signer`.
- **`POST /account/report` (`apps/cli/lib/account/mod-routes.js`).** `signer` opcional, hex64 minúsculo. Ausente, a conferência continua com `verifyReport` (`member` como chave pública). Presente, com `verifyReportBySigner`. `signer` malformado, ou junto de `kind` (`dm` ou `listing`), `writer` ou `group`, ou em `/account/report/anexo`, é `pedido-invalido`. Conferência que falha é `assinatura-invalida`. O nonce, a porta do vínculo (`nao-vinculado` em `/account/report/start`), a ordem de gastar o nonce depois de conferir, a deduplicação e os tetos não mudam. O `signer` fica na linha gravada, para a assinatura continuar conferível, e nunca é registrado em log.
- **`varanda report` (`apps/cli/lib/commands/report.js`).** Motivo `spam`, `assedio`, `ilegal` ou `outro`, com exatamente um de `--to <chave>:<seq>` (publicação) ou `--member <chave>` (conta). `--text` opcional, no máximo 280 pontos de código. `--account-origin` ou `VARANDA_ACCOUNT_ORIGIN`. `--json`. Confere a própria chave, pede o nonce em `POST /account/report/start`, assina no processo com `member.reportSign` e `quote` vazio, e envia `POST /account/report` com `signer`. Não reenvia. Um resultado desconhecido depois da assinatura termina com ` (resultado incerto: confira antes de repetir)`. A saída é `denúncia enviada` ou `denúncia já registrada (em aberto)`. Com `--json`, imprime `{ id, duplicate }`.
- **Limite.** Uma denúncia precisa de conta vinculada. Uma identidade da CLI ainda não tem como vincular: a verificação do celular e a prova do vínculo conferem `member` como a chave pública. Numa implantação real, `varanda report` responde a mensagem de vínculo para toda identidade da CLI, até existir o vínculo no core. Os testes provam o caminho vinculando o diário core direto no armazenamento de contas. Ao voltar para uma versão anterior, o serviço de conta recusa um `moderation.json` com uma linha que tenha `signer` (fica `indisponivel`), como já acontece com uma linha apagada; nenhuma linha assim existe antes de o vínculo no core existir.
- **Docs.** `docs/rpc.md` (5.20), `docs/protocol.md` (seções 1, 3, 7 e 11) e o `README.md` descrevem o comando, o `signer` e esse limite.

## Como verificar

A partir da raiz, no Node 24.22.1.

- `node packages/core/test/report.test.js`: 28/28 testes, 485 asserções.
- `node packages/core/test/session.test.js`: 47/47 testes, 497 asserções.
- `node packages/core/test/session-groups.test.js`: 20/20 testes, 720 asserções.
- `node apps/cli/test/account-mod.test.js`: 49/49 testes, 1078 asserções.
- `node apps/cli/test/moderation-store.test.js`: 111/111 testes, 920 asserções.
- `node apps/cli/test/dm-report.test.js`: 16/16 testes, 140 asserções.
- `node apps/cli/test/report-cli.test.js`: 8/8 testes, 208 asserções.
- `node apps/cli/test/cli.test.js`: 11/11 testes, 1456 asserções.
- `node apps/cli/test/readme-help.test.js`: 1/1 teste, 2 asserções.
- `npm run lint`: sem erros.
- `npm run demo`: `DEMO OK`.

Além desses, rodaram os 82 arquivos de teste que importam um módulo alterado, quatro por vez: 81 passaram. `packages/core/test/private-member-3.test.js` estourou o tempo de 30 s com a carga e passou sozinho (`VARANDA_TEST_CONCURRENCY=1`, 7/7). A suíte inteira roda na CI do GitHub, no Node 20 e no 24.

Não há conferência numa implantação real, porque uma identidade da CLI ainda não pode vincular a conta. A conferência no aparelho do painel nativo da #142 continua devida.

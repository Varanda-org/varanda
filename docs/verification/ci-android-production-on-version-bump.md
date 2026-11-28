# Android na produção quando a versão sobe

Branch `ci/android-production-on-version-bump`. O fluxo `android-release` escolhe a faixa do Google Play pela versão: produção quando `expo.version` do `apps/app/app.json` passa a do último build com sucesso, teste interno nos outros casos.

## Conferido

- [x] `node apps/cli/test/android-release-track.test.js` (26 testes, 182 asserções), contra uma API do GitHub falsa, sem rede:
  - versão maior vai para a produção; igual fica no teste interno; menor sai 1 sem escrever nada;
  - o `versionName` do `apps/app/android/app/build.gradle` tem de ser um só e igual ao `expo.version`: diferente, ausente, repetido ou inválido sai 1 antes de qualquer chamada;
  - num Re-run (`GITHUB_RUN_ATTEMPT` acima de 1), uma tentativa anterior com o passo de build com sucesso leva à faixa interna sem consultar o histórico; uma tentativa anterior que falhou no build deixa o histórico decidir; erro 500 nessa consulta ou `GITHUB_RUN_ATTEMPT` inválido sai 1;
  - um Re-run da execução de base não a esconde: com a tentativa 2 sem o passo de build (parada pelo `supersede`), cancelada, ou ainda na fila, esperando aprovação ou rodando, o build da tentativa 1 continua sendo a base (lista sem `status=completed`, jobs com `filter=all`, qualquer conclusão); uma execução cujo build falhou em todas as tentativas não conta. Com cada uma das três partes da correção desfeita, o teste do Re-run falha;
  - a lista de execuções é lida em páginas de 100, até 10 (a API mostra no máximo 1.000 execuções com filtro de branch): a base só na página 2 ou na 7 é achada, e uma página com menos de 100 encerra a leitura; só uma lista que termina sem build dá teste interno com aviso;
  - uma execução concluída com uma só tentativa, cancelada (o `supersede` cancela execuções que esperam aprovação) ou pulada (envios pausados), fica de fora sem consulta de jobs e sem gastar o limite de 100: 40 canceladas, 20 puladas e 5 falhas na frente da base em 0.2.0 dão produção, com consulta de jobs só das 5 falhas e da base. Uma falha é lida porque um passo posterior pode falhar depois de um build com sucesso: uma execução assim, na 0.3.0, vira a base e a 0.3.0 fica no teste interno. Com a regra antiga (pular qualquer conclusão diferente de sucesso), esses dois testes falham;
  - limite atingido sai 1 sem escrever nada, com o limite citado no erro: 100 execuções conferidas sem build (o `supersede` pode terminar uma execução verde sem build, 2 das primeiras 88) (também somando páginas), ou 10 páginas cheias sem build e sem fim da lista (nunca se pede a página 11);
  - os jobs de uma execução são lidos em páginas de 100 até cobrir o `total_count`: um passo de build com sucesso na página 2 de 102 jobs conta; um `total_count` não coberto em 5 páginas sai 1;
  - uma execução cujo passo de build falhou, faltou ou foi pulado (o passo `fresh` parou o job) em todas as tentativas não conta, e vale a anterior;
  - a execução atual nunca tem os jobs consultados;
  - só contam execuções de `push` ou `workflow_dispatch` deste repositório na `main`: uma execução de `pull_request` com um job `play` forjado e a versão 0.0.1, uma de fork, uma de outra branch e uma de outro evento são ignoradas, sem consulta de jobs, e não gastam o limite de 100;
  - o commit da execução tem de ser anterior ao atual (`compare` com status `ahead` ou `identical`); `diverged` ou `behind` fica de fora e vale uma execução mais antiga; uma resposta sem um desses status sai 1 sem escrever nada (sem a conferência, esse teste falha). Contra a API real, o `compare` de um commit de um mês antes até a `main` (2.941 arquivos, 2.581 commits) respondeu 200 com `ahead` em 2 s;
  - sem build anterior com sucesso numa lista que termina, teste interno com aviso;
  - erro 500 em qualquer chamada (inclusive o `compare`), falha de rede, JSON inválido, versão inválida no HEAD ou no build anterior, e `GITHUB_RUN_ID`, `GITHUB_REPOSITORY`, `GH_TOKEN` ou `GITHUB_SHA` ausentes ou inválidos: sai 1 sem escrever no `GITHUB_OUTPUT`, e o token nunca aparece no log;
  - comparação numérica: 0.10.0 é maior que 0.2.0, e 1.0 é igual a 1.0.0.
- [x] Regressão: com a decisão forçada para `internal`, 3 dos 12 testes de então falham (versão maior e os dois que dependem dela). Sem o filtro de evento, branch e repositório, 3 dos 16 de então falham (a execução de `pull_request` forjada, a de fork e outras, e o limite de 30). Com uma versão menor indo para a interna, 2 dos 20 falham; sem a conferência do `versionName`, 1 dos 20 falha. Desfazendo uma parte por vez, dos 24 testes: sem o salto das execuções de uma tentativa, 2 falham; com o limite de 30 voltando a dar teste interno, 1 falha; com 10 páginas cheias voltando a dar teste interno, 1 falha; com `MAX_PAGES` 5, 2 falham; com uma só página de jobs, 1 falha. Com o código desta branch, o arquivo passa.
- [x] `node apps/cli/test/android-release.test.js` (10 testes, 168 asserções): os dois `eas build` exatos (produção com `--auto-submit-with-profile play-production` e sem `--no-wait`; interno com `--auto-submit --no-wait`), o passo da faixa antes do primeiro `npm ci` e sem `EXPO_TOKEN`, o nome do passo de build igual ao do script, `timeout-minutes: 180` e o perfil `play-production` do `eas.json`.
- [x] `node apps/cli/test/supersede.test.js` (8 testes, 138 asserções), `node apps/cli/test/ios-release.test.js` (9 testes, 157 asserções) e `node apps/cli/test/ios-app-review.test.js` (16 testes, 89 asserções).
- [x] O script contra a API real do GitHub, só leitura, com o `main` em c027e8a0d e a execução #87 como atual: achou a execução #88 (46131734696, 797e8af99, versão 0.2.0) como último build com sucesso e escreveu `track=internal`. O primeiro build depois do merge, ainda na 0.2.0, vai para o teste interno.
- [x] `npm run lint`.
- [x] `npm run demo`.
- A suíte inteira roda na CI do GitHub.

## Não conferido

- Um envio real para a produção do Google Play: depende da permissão de lançar na produção dada à conta de serviço no Play Console (docs/google-play.md, passo 5) e do acesso à produção do app.
- `--auto-submit-with-profile` e a espera do `eas build` sem `--no-wait` foram conferidos na ajuda do `eas-cli` 27.2.0, não numa execução do fluxo.

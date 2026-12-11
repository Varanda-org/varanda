# Conferência do `.env` do semeador independente do locale (branch fix/deploy-env-locale)

Continua o PR `fix/well-known-locale`, que tratou só de `ler_associacoes` (`deploy/seeder/well-known.sh`). As outras conferências do `.env` estão em `conferir_antes` (`deploy/seeder/deploy.sh`) e em `conferir_env_web` e `conferir_env_semeador` (`deploy/seeder/update.sh`), e têm o mesmo problema.

## O problema

No glibc, as faixas das expressões do bash seguem o locale. Em `en_US.UTF-8` e `pt_BR.UTF-8`:

| Valor | `[[ v =~ ^[a-z0-9]$ ]]` em `en_US.UTF-8` | em `C` |
|---|---|---|
| `é` | casa | não casa |
| `ß` | casa | não casa |
| `٣` | casa | não casa |

Os limites numéricos passam também por `[ "$valor" -lt "$minimo" ] || [ "$valor" -gt "$maximo" ]`. Com `١٢`, os dois `[` dão erro ("integer expression expected"). O erro conta como falso, e o `if` não recusa. Assim, com `LC_ALL=en_US.UTF-8`, `VARANDA_MAX_EXTERNAL=١٢` passava pela conferência, e o comentário do próprio script diz que um valor assim derruba o semeador só depois da troca.

O mesmo acontecia com `VARANDA_DOMAIN` (letra acentuada), `VARANDA_ASSOCIATION`, `VARANDA_CDN_SECRET`, `VARANDA_TRUSTED_PROXIES`, as origens (`VARANDA_FEIRA_ORIGIN` e as outras do `origem_re`) e os limites do serviço de conta (`limite_re`).

## O que muda

- `conferir_antes`, `conferir_env_web` e `conferir_env_semeador` declaram `local LC_ALL=C`. Em `conferir_antes`, a declaração vem depois das conferências do git, logo antes da leitura do `.env`. Ao sair de cada função, o locale de quem chamou volta.
- Nada mais muda: as mensagens em pt-BR saem iguais (o `printf` repassa os bytes), e `tr '[:upper:]' '[:lower:]'` nos e-mails já era byte a byte no GNU tr.

## Testes

Um teste novo em cada arquivo roda a função num locale em que `[0-9]` casa `١` (`en_US.UTF-8` ou `pt_BR.UTF-8`, o primeiro que a máquina tiver, escolhido pela sonda de `apps/cli/test/helpers/loose-locale.js`, a mesma do teste de `ler_associacoes`; sem nenhum, o teste avisa e não confere nada). A CI roda em `C.UTF-8`, onde o problema não aparece, por isso o locale é forçado.

- `apps/cli/test/deploy.test.js`, `deploy.sh: conferir_antes refuses accented letters and digits of other scripts whatever the locale`.
- `apps/cli/test/update.test.js`, `update.sh: conferir_env refuses accented letters and digits of other scripts whatever the locale`.

Os dois partem de um `.env` válido (que tem de passar) e acrescentam, um por vez: `VARANDA_DOMAIN=app.exemplé.org`, `VARANDA_ASSOCIATION` com o último dígito `٣`, `VARANDA_MAX_MEMBERS=١٢`, `VARANDA_FEIRA_ORIGIN=https://feirá.exemplo.org`, `VARANDA_TRUSTED_PROXIES=١٠.0.0.0/8`, `VARANDA_CDN_SECRET` com o último dígito `٣` e `VARANDA_MAX_EXTERNAL=١٢`. Cada um tem de ser recusado com o nome da variável no registro.

## Como verificar

```sh
LC_ALL=C.UTF-8 node apps/cli/test/deploy.test.js
LC_ALL=C.UTF-8 node apps/cli/test/update.test.js
npm run lint
npm run demo
```

Conferido nesta máquina (Linux, glibc):

- Com a correção: `deploy.test.js` 84/84 testes e 1714/1714 asserções; `update.test.js` 112/112 e 2653/2653.
- Sem a correção (só os dois scripts revertidos): os 7 casos falham nos dois testes novos, 14 asserções em cada arquivo, com `en_US.UTF-8`. O resto passa.

## Fora desta branch

- Outras expressões com faixas em `update.sh` (`cid`, nomes de arquivo, `chave_hex_re`) e em `build-web.sh` (`commit`) conferem valores que vêm do git ou do próprio servidor, não do `.env`. Ficaram como estão.

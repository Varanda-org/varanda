# Conferência de `/.well-known` independente do locale (branch fix/well-known-locale)

`ler_associacoes` (`deploy/seeder/well-known.sh`) confere `VARANDA_ANDROID_STORE_BUILD`, `VARANDA_ANDROID_CERT_SHA256` e `VARANDA_IOS_APP_ID` com expressões do bash como `^[1-9][0-9]{0,8}$`. No glibc, a faixa `[0-9]` segue o locale: em `en_US.UTF-8` e `pt_BR.UTF-8` ela também casa algarismos de outras escritas, e em `C` e `C.UTF-8` não.

| Locale | `[[ ١٢ =~ ^[1-9][0-9]{0,8}$ ]]` |
|---|---|
| `pt_BR.UTF-8` | casa |
| `en_US.UTF-8` | casa |
| `C.UTF-8` | não casa |
| `C` | não casa |

A CI roda em `C.UTF-8`, então o caso `١٢` de `STORE_BAD` (`apps/cli/test/deploy.test.js`) passava lá. Numa máquina com `LC_CTYPE=pt_BR.UTF-8`, o teste `deploy.sh: VARANDA_ANDROID_STORE_BUILD publishes app-release.json in the shape the app parses` falhava: o valor era aceito e o `app-release.json` gravado.

## O que muda

- `ler_associacoes` declara `local LC_ALL=C`. As conferências da função passam a valer byte a byte. Ao sair da função, o locale de quem chamou volta.
- Teste novo, `well-known.sh refuses digits of other scripts whatever the locale`: roda `ler_associacoes` com `LC_ALL` no primeiro locale da máquina em que `[0-9]` casa `١` (`en_US.UTF-8` ou `pt_BR.UTF-8`), escolhido pela sonda de `apps/cli/test/helpers/loose-locale.js`. Com cada uma das três variáveis contendo um algarismo arábico-índico, a função tem de retornar 1 e nomear a variável. Se nenhum desses locales existir, o teste avisa e não confere nada.

## Como verificar

```sh
node apps/cli/test/deploy.test.js
LC_ALL=C.UTF-8 node apps/cli/test/deploy.test.js
npm run lint
npm run demo
```

Conferido nesta máquina (Linux, glibc, `LC_CTYPE=pt_BR.UTF-8`):

- Com a correção: 84/84 testes e 1704/1704 asserções, no locale da máquina e com `LC_ALL=C.UTF-8`.
- Sem a correção, com `LC_ALL=C.UTF-8`: o teste novo falha (6 asserções, rodando em `en_US.UTF-8`). No locale da máquina, falham também o teste de `VARANDA_ANDROID_STORE_BUILD` e as asserções que dependem dele.
- Fora da função, o mesmo `[[ ١ =~ [0-9] ]]` continua casando em `pt_BR.UTF-8`: a troca de locale fica dentro de `ler_associacoes`.

## Fora desta branch

- `deploy.sh` e `update.sh` têm outras conferências com faixas (`VARANDA_TRUSTED_PROXIES`, o segredo do CDN, os limites numéricos). Os limites numéricos passam ainda por `[ -lt ]`, que recusa algarismos de outras escritas. As outras não foram alteradas aqui.

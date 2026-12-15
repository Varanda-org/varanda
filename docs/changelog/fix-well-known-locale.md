### Corrigido

- O deploy do semeador recusa algarismos de outras escritas (como `١٢`) em `VARANDA_ANDROID_STORE_BUILD`, `VARANDA_ANDROID_CERT_SHA256` e `VARANDA_IOS_APP_ID` também num servidor com locale `pt_BR.UTF-8` ou `en_US.UTF-8` (PR `fix/well-known-locale`). Antes, nesses locales, o valor passava pela conferência e ia para os arquivos de `/.well-known`. Verificação em `docs/verification/fix-well-known-locale.md`.

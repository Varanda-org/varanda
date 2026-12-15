### Corrigido

- `deploy.sh` e `update.sh` conferem o `.env` do semeador no locale C (PR `fix/deploy-env-locale`). Num servidor com `pt_BR.UTF-8` ou `en_US.UTF-8`, um domínio com letra acentuada, uma chave da associação ou um segredo do CDN com algarismo de outra escrita, um CIDR como `١٠.0.0.0/8` e um limite como `VARANDA_MAX_EXTERNAL=١٢` passavam pela conferência, e o limite derrubaria o semeador depois da troca. Verificação em `docs/verification/fix-deploy-env-locale.md`.

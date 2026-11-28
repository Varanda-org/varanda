### Corrigido

- Na web, "Conectar de novo" num aparelho desconectado da conta sempre recusava, mesmo logo depois de entrar com a passkey: a página não avisava o nó de que o desbloqueio veio de uma passkey nesta abertura (`fresh`), e o `device.reconnect` exige isso. O app nativo já avisava. Agora a página passa `fresh` depois de uma passkey e nunca ao retomar a sessão guardada.

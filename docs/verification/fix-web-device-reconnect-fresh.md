# Conectar de novo na web

Branch `fix/web-device-reconnect-fresh`. `packages/web-member/web/node.js` passa `fresh: true` ao `setKeyPair` depois de uma passkey (entrar, concluir, recuperação) e `fresh: false` ao retomar a sessão guardada, como `apps/app/worklet/identity-install.js` já fazia no nativo desde 567c1d595. Sem isso o `device.reconnect` da sessão web recusava sempre com "para conectar de novo, entre com a passkey".

## Conferido

- `packages/web-member/test/resume.test.js`: o espião de `setKeyPair` registra `fresh`; depois da passkey ele é `true`, na retomada é `false`. Sem a correção, a primeira asserção falha (`fresh: false`).
- `packages/web-member/test/session-devices.test.js` já cobre a sessão: com `fresh` o `device.reconnect` registra o aparelho, sem ele recusa.

## Falta conferir

- No ar, depois do deploy da web: num aparelho desconectado, entrar com a passkey e tocar em "Conectar de novo". A faixa some e o aparelho volta para "Conectados" em Ajustes > Aparelhos conectados.

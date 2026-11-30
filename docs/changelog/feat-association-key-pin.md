### Segurança

- O app traz a chave pública da associação da instalação padrão (`https://bora.varanda.app`) e recusa um `/varanda.json` que nomeia outra. A associação guardada de qualquer instalação nunca é trocada por uma resposta posterior; a mídia ainda pode ser atualizada, e na instalação padrão só num endereço `https://*.varanda.app`. Uma resposta inválida não apaga mais essa associação (PR `feat/association-key-pin`). Verificação em `docs/verification/feat-association-key-pin.md`.
- Nota para quem opera: mudar a `VARANDA_ASSOCIATION` de uma instalação faz os apps já instalados e os navegadores que voltam recusarem essa instalação.

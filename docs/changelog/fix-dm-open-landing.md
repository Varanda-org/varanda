### Corrigido

- Ao abrir uma conversa privada que ainda precisa chegar à primeira mensagem não lida, a conversa fica sob as linhas de carregamento até parar nessa mensagem, em vez de aparecer no fim, carregar mensagens antigas por cima e pular; uma conversa que já apareceu não é coberta, e a capa sai em até 2,5 s (PR `fix/dm-open-landing`). Verificação em `docs/verification/fix-dm-open-landing.md`.

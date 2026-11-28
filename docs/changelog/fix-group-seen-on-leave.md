### Corrigido

- Ao sair de um grupo, a marca de leitura pendente é enviada em vez de se perder, e num grupo movimentado ela sai em até 1,5 s. A próxima abertura começa na primeira mensagem ainda não lida, não sempre na mesma mensagem antiga (PR `fix/group-seen-on-leave`). Verificação em `docs/verification/fix-group-seen-on-leave.md`.

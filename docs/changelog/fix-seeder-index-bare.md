### Corrigido

- No app para iOS e Android, a aba Depoimentos do próprio perfil mostrava "erro interno" em vez dos depoimentos esperando aprovação. Deixar um recado (Mural) e dar ajuda ou presente na Varandinha falhavam do mesmo jeito, e o aviso de visita deixava de ser enviado sem erro algum. A causa era que as leituras do índice do semeador pelo nó precisavam de `AbortController`, que o ambiente do app não tem. Agora elas funcionam lá e mantêm o prazo (PR `fix/seeder-index-bare`). Verificação em `docs/verification/fix-seeder-index-bare.md`.

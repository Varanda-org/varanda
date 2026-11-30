### Adicionado

- O painel pode ocultar uma publicação do diário pelo `mod apply` (PR `feat/panel-hide-post`, #225): a pessoa marca ocultar publicação, a conta continua, e o operador assina a lista de publicações ocultas numa execução do `mod apply` no terminal. O `mod apply --yes` nunca oculta nem desoculta: só o servidor de conta confirma que o número é uma publicação. A triagem com IA nem oculta nem aprende essa decisão. Verificação em `docs/verification/feat-panel-hide-post.md`.

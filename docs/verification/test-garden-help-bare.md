# Regar na Varandinha sem AbortController (Bare)

Branch `test/garden-help-bare`. Só teste: a correção é a de `docs/verification/fix-seeder-index-bare.md` (#988), que já está na `main`. Não houve execução em aparelho nem no worklet Bare.

## Por quê

No app para iOS, "Regar" num vaso de quem a pessoa segue mostrava "erro interno". `garden.help` lê `/index/garden/<dono>` por `seederIndexJson`, que antes de #988 criava `new AbortController()` sem conferir; o Bare não tem `AbortController`, e o `ReferenceError` virava `INTERNAL`. O teste de #988 cobria `testimonial.pending` e `scrap.write`, não `garden.help`.

## Teste

`packages/web-member/test/seeder-index-bare.test.js`, caso novo: com a Varandinha ligada e um `follow` de `OTHER` no diário, `AbortController` apagado do global e o índice respondendo 404, `garden.help { to: OTHER, pot: 0 }` responde `NOT_FOUND` "semeador indisponível" em menos de 5 s, pede só `/index/garden/<OTHER>`, não escreve `garden-help` e não chama `onInternalError`.

| Sem a correção (`new AbortController()` incondicional em `seederIndexJson`) | Com a correção |
|---|---|
| falha: `INTERNAL` "erro interno", o erro relatado | passa |

## Limites

- O caso para no índice (404). O caminho de uma rega aceita (peeks e escrita) segue coberto por `garden-e2e.test.js`, no Node.
- Quem tem o app instalado continua vendo o erro até um build com #988 sair: o último `ios-release` concluído foi em `797e8af99`, antes de #988.

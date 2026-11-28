# Leituras do índice do semeador sem AbortController (Bare)

Branch `fix/seeder-index-bare`. Não houve execução em aparelho nem no worklet Bare: o que foi conferido está em "Testes", e o que não foi, em "Limites".

## O que mudou

- `packages/web-member/lib/session.js`: `seederIndexJson` só cria um `AbortController` quando ele existe, e o prazo passa a ser uma corrida com um temporizador sobre cabeçalhos e corpo, que não depende do sinal. Sem controlador (Bare), o corpo recebido é cancelado no prazo; com controlador, o abort segue cancelando a busca no navegador.
- `testimonialPointers` deixou de ter a sua própria busca e usa `seederIndexJson`, com a mesma regra de origem, o mesmo limite e a mesma verificação da lista `pending`.
- `packages/web-member/test/seeder-index-bare.test.js`: teste de regressão.

## Causa

As linhas citadas nesta seção são as de `packages/web-member/lib/session.js` em `origin/main` (c027e8a0d), antes da correção.

No app para iOS e Android o nó do navegador roda num worklet Bare. `new AbortController()` ficava antes do `try` em `testimonialPointers` (linha 3787) e em `seederIndexJson` (3831). Bare não tem `AbortController`, então o `ReferenceError` saía do `try`, chegava a `toRpcError` (734-748) e virava `INTERNAL` "erro interno". É a linha `e:pending` da aba Depoimentos (`testimonial.pending`, 5161-5168). `scrap.write` (5258-5262), `garden.help` (5659-5663) e `garden.give` (5717-5720) mostram o mesmo erro; `visits.note` captura e responde `{ queued: false }` (5548-5553), então a visita só deixava de ser enviada.

`apps/app/worklet/bare-fetch.js` lê só `options.method` (linha 33) e nunca o sinal, e `testimonialPending` (4130-4131) e `visitTarget` (3756-3759) não têm corrida externa. Por isso só proteger a criação do controlador deixaria essas buscas presas aos temporizadores do `bare-fetch`.

Sonda do Bare (`packages/core/node_modules/bare-runtime/bin/bare -e "console.log(typeof AbortController)"`): imprime `undefined` no bare-runtime 1.33.4. O app embarca o Bare pelo react-native-bare-kit 0.16.0, cuja versão pode diferir.

## Testes

`packages/web-member/test/seeder-index-bare.test.js`, com `AbortController` apagado do global (restaurado no teardown) e respostas no formato do `bare-fetch` (corpo em stream, sem `text()`, o sinal ignorado):

| Caso | Sem a correção | Com a correção |
|---|---|---|
| 1. índice 200 vazio: `testimonial.pending` responde `{ items: [], kept: [], incomplete: false }`, a URL foi pedida, nenhum sinal | falha: `INTERNAL` "erro interno", nenhuma URL pedida, `onInternalError` com `ReferenceError: AbortController is not defined` | passa |
| 2. a busca nunca termina: `NOT_FOUND` "semeador indisponível" em menos de 5 s | falha: `INTERNAL` "erro interno" na hora | passa (cerca de 310 ms) |
| 3. corpo que nunca termina: o mesmo, e o corpo é cancelado | falha: `INTERNAL` "erro interno" na hora | passa (cerca de 310 ms) |
| 4. `scrap.write` com índice 404: `NOT_FOUND`, `/index/scraps/` e `/index/follow/` pedidos, só `member-cert` no log | falha: `INTERNAL` "erro interno" | passa |
| 5. com `AbortController`: o sinal é passado e termina abortado no prazo | não termina em 5 s (abortar não rejeita uma busca que ignora o sinal) e estoura o `t.timeout` de 8 s | passa (cerca de 310 ms) |

Comandos, a partir da raiz:

- `node packages/web-member/test/seeder-index-bare.test.js`
- `node packages/web-member/test/scraps.test.js`, `session-e2e.test.js`, `testimonial-decide-e2e.test.js`, `session-dm-unlock.test.js`, `garden-e2e.test.js` e `visits-e2e.test.js`, um por vez
- `npm run lint`
- `npm run demo`

## Limites

- Sem execução em aparelho nem no worklet. Node com o global apagado e um stub no formato do `bare-fetch` fazem as vezes do Bare, e o erro do teste sem a correção coincide com o `ReferenceError` do Bare só por esse stand-in.
- `packages/web-member/lib/page-feed.js` não foi mexido: a linha 354 fica atrás do retorno de `typeof fetchFn !== 'function'` (353). A sessão monta o leitor sem `fetch` (`session.js` 1335-1342), e o padrão é `globalThis.fetch` (`page-feed.js` 205), que o Bare não tem: no app ela nunca roda. No navegador e no Node ela roda, mas lá `AbortController` existe.
- No Bare, depois do prazo, um pedido sem resposta termina no máximo nos temporizadores do próprio `bare-fetch` (10 s de ociosidade, 30 s no total).
- O app instalado continua mostrando o erro até sair uma nova versão com esta correção.

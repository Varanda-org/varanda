# Passkey antes de um código de recuperação ou de uma passkey nova numa sessão guardada (branch fix/passkey-before-recovery-code)

A partir de `origin/main` em `c027e8a0`. Sem mudança de protocolo nem de Termos. `docs/rpc.md` (API `identity` do handle) ganha `confirmNeeded` no `status()`, a recusa `CONFIRM` de `addPasskey()` e `makeRecoveryCode()` e a marca que um `confirm()` aprovado deixa.

## O que mudou

Nó do navegador (`packages/web-member/web/node.js`):

- Com o nó aberto pela sessão guardada (`resumed`), `addPasskey()` e `makeRecoveryCode()` só rodam depois de um `confirm()` aprovado nessa abertura. Antes disso recusam `CONFIRM` `'confirme com a passkey deste aparelho antes de continuar'`, sem cerimônia e sem embrulhar nada.
- `confirm()` aprovado guarda uma marca em memória, presa à raiz desbloqueada. Ela some no `lock()`, `signOut()`, `reset()`, `close()` e no próximo `install`. Um `confirm()` cancelado não marca nada.
- `status().confirmNeeded`: verdadeiro enquanto a marca falta numa abertura pela sessão guardada.
- Uma entrada com a passkey na mesma abertura (não pela sessão guardada) não pede nada a mais.

Nó nativo dentro do app (`apps/app/src/identity.native.js`): o mesmo comportamento. A checagem lê `identity.status` (`resumed` do worklet) antes de `addPasskey()` (antes da cerimônia) e de `makeRecoveryCode()` (antes do `identity.recoveryWrap`). O worklet não muda.

App (`apps/app/src/screens/Passkeys.js`, `apps/app/src/recovery.js`, `apps/app/src/help.js`):

- 'Criar código de recuperação' (e 'Criar código novo'): com `confirmNeeded`, o toque chama `confirm()` antes de qualquer await e só depois cria o código.
- 'Adicionar passkey' (e 'Adicionar a nova passkey' do Trocar): com `confirmNeeded`, o toque é a confirmação e mostra "Passkey confirmada. Toque de novo para adicionar a passkey."; o toque seguinte cria a passkey. Duas cerimônias no mesmo toque não são aceitas por todo navegador (Safari pede um toque para cada uma). O cartão do Trocar fica aberto para esse toque.
- A explicação fica atrás do (i) de Passkeys e recuperação (`KEPT_SESSION_TEXT`).

## Testes

- `packages/web-member/test/web-node-recovery.test.js`, teste novo "confirm: a kept session asks for the bound passkey before a recovery code or an added passkey": entrada com passkey sem pedido; abertura pela sessão guardada com `confirmNeeded`, `CONFIRM` nos dois caminhos sem cerimônia de criação; `confirm()` cancelado sem efeito; `confirm()` aprovado libera os dois; `lock` e nova abertura pedem de novo. Sem a correção falha (`confirmNeeded` indefinido e o código é criado).
- `apps/app/test/identityRecoveryNative.test.js`, teste novo com o mesmo roteiro no nó nativo. O worklet falso passou a informar `resumed`. Sem a correção falha (13 asserções).
- `apps/app/test/recovery.test.js`: `confirmIfNeeded` chama `confirm()` na hora, só quando preciso, e rejeita numa falha; textos novos em pt-BR, sem travessão, e o texto no (i).
- `apps/app/test/passkeysScreen.test.js`: o pedido da passkey fica dentro do toque, o código só depois dele, e Adicionar não encadeia a criação.

## O que rodou

- `npm run lint`.
- Os arquivos de teste tocados e os que importam os módulos alterados, um a um com `node <arquivo>`.
- `npm run demo` ("DEMO OK").
- A suíte inteira roda na CI do GitHub (Node 20 e 24).

## O que ficou de fora

- Conferência em aparelho. O fluxo precisa de uma conta com passkey aberta pela sessão guardada: o build de debug do Android não entra com passkey numa instalação de produção e o simulador iOS depende do domínio associado (`docs/development.md`). Fica para o APK de preview do EAS e para o navegador: abrir o app com a sessão guardada, tocar em Criar código de recuperação (pede a passkey, depois mostra o código) e em Adicionar passkey (pede a passkey, depois um segundo toque cria).

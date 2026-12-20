# Resposta a um recado com envio incerto (branch fix/scrap-reply-uncertain)

Issue #997.

## O que muda

- `sendReply` (`apps/app/src/screens/Recados.js`) não fecha mais a folha quando o envio fica incerto. O texto continua no campo, com o aviso e o botão de conferência que o modelo de `scraps.js` já previa. Nada é reenviado sozinho.
- A folha de resposta recebe `dismissable={false}` durante o envio, o que desliga o gesto de fechar do iOS.
- O campo da resposta a um recado abre focado (`autoFocus`).
- Ao responder um momento, a conversa abre com o campo focado (`focusSignal` em `apps/app/src/ui/ChatComposer.js`). Só o contexto de momento liga o foco; a resposta privada a uma publicação não muda.

## Testes

Em `scraps.test.js`:

- o envio incerto, com os manipuladores da tela e o modelo real: a folha fica aberta, o texto é mantido, o aviso aparece e há um só pedido;
- o envio que deu certo fecha a folha;
- o gesto e o foco são conferidos só pelo código-fonte.

Sem a correção, os testes do envio incerto, do gesto e do foco falham.

## Executado

Linux, Node 24.22.2:

- `npm test -w apps/app`: 543 arquivos, 0 falhas.
- `npm test -- --affected=upstream/main`: 723 arquivos, 3 falhas, todas em `apps/cli/test`, que esta mudança não toca: `commands`, `secrets` e `update`. Com a máquina carregada, `update` e `secrets` passaram do limite de 180 s por arquivo e `commands` passou do limite de 30 s de um teste. `secrets` e `update` passam com `node <arquivo>`, fora da suíte. `commands` estourou o mesmo limite também sozinho, com o notebook na bateria; com `--timeout 120000` passa (13/13), e o teste `member commands` leva 26,7 s dos 30 s do limite padrão. Na branch fix/silent-read-failures, com o mesmo código em `apps/cli`, ele leva 24,8 s.
- `npm run lint`: passa.
- `npm run demo`: termina com "DEMO OK".

## Não conferido

- O gesto no iOS e o foco com o teclado aberto, no Android e no iOS.
- O navegador.
- Node 20.

# Falhas de leitura na conversa e nas comunidades do Diário (branch fix/silent-read-failures)

Issue #1010.

## O que muda

- Conversa (`apps/app/src/screens/Mensagem.js`): com mensagens na tela, uma falha ao carregar as anteriores ou ao atualizar aparece no topo da lista, com "Tentar de novo". Se a falha foi nas anteriores, o botão pede a mesma página; nos outros casos, atualiza a conversa. Com a lista vazia, o erro continua no lugar de antes e ganha o mesmo botão.
- Diário (`apps/app/src/screens/Diario.js` e `apps/app/src/ui/CommunitiesBox.js`): quando `community.list` falha e não há lista anterior, a caixa mostra "Não deu para carregar as comunidades." com "Tentar de novo". Uma lista já lida continua na tela. Sem comunidades e sem falha, a caixa continua escondida.

A nova tentativa é sempre por toque.

## Testes

- `mensagemRows.test.js`: o cabeçalho da lista sem falha, com falha nas anteriores, com falha ao atualizar e com a lista vazia.
- `communitiesBoxScreen.test.js`: a caixa sem comunidades, com falha e com uma lista já lida. A leitura no Diário é conferida só pelo código-fonte.

Sem a correção, os testes novos falham.

## Executado

Linux, Node 24.22.2:

- `npm test -w apps/app`: 543 arquivos, 0 falhas. Uma rodada anterior teve 1 falha, em `publicGroupsBoxScreen.test.js`, que fixa a ordem das props de `<CommunitiesBox>`; a ordem foi restaurada.
- `npm test -- --affected=upstream/main`: 723 arquivos, 4 falhas, todas em `apps/cli/test`, que esta mudança não toca: `account-delete-sms`, `commands`, `secrets` e `update`. Com a máquina carregada, `update` e `secrets` passaram do limite de 180 s por arquivo, `commands` passou do limite de 30 s de um teste e `account-delete-sms` passou da folga de tempo de uma asserção. Rodados com `node <arquivo>`, fora da suíte, passam; `commands` só passou com a máquina livre, porque com carga estourou de novo o mesmo limite.
- `npm run lint`: passa.
- `npm run demo`: termina com "DEMO OK".

## Não conferido

- Android, iOS e navegador.
- Node 20.

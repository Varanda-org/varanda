# Chips de dia do evento e espaço no fim do texto (branch fix/event-day-chips)

Issue #1011.

## O que muda

- `dayChips` (`apps/app/src/ui/DateTimeField.js`) esconde o chip cuja data outro chip já mostra. Num sábado ficam "Hoje" e "Amanhã"; numa sexta, "Sábado" some, porque é amanhã.
- `apps/app/src/screens/Publicar.js` congela o texto com `trimEnd()` nos quatro caminhos: publicação, Página, enquete e evento. O campo não muda enquanto a pessoa digita. Um texto só de espaços não conta mais como texto, então o botão não fica ativo só por ele.
- `sendReply` (`apps/app/src/screens/Conversa.js`) faz o mesmo na resposta rápida. O rascunho guardado continua comparado com o texto como foi digitado.

As conversas privadas e os grupos não mudam.

## Testes

- `dateTimeField.test.js`: os chips num sábado, num domingo, numa sexta e numa quarta.
- `publicarAnnounce.test.js`: enquete e evento enviados sem o espaço final, e o campo limpo depois do envio sem perder uma edição posterior. Os caminhos de publicação e de Página são conferidos só pelo código-fonte.
- `conversaScreen.test.js`: a resposta rápida enviada sem o espaço final.

Sem a correção, os testes novos falham.

## Executado

Linux, Node 24.22.2:

- `npm test -w apps/app`: 543 arquivos, 0 falhas.
- `npm test -- --affected=upstream/main`: 723 arquivos, 4 falhas, todas em `apps/cli/test`, que esta mudança não toca: `account-delete-sms`, `commands`, `secrets` e `update`. Com a máquina carregada, `update` e `secrets` passaram do limite de 180 s por arquivo, `commands` passou do limite de 30 s de um teste e `account-delete-sms` passou da folga de tempo de uma asserção. Rodados com `node <arquivo>`, fora da suíte, passam.
- `npm run lint`: passa.
- `npm run demo`: termina com "DEMO OK".

## Não conferido

- Android, iOS e navegador.
- Node 20.

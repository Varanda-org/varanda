# Avatar do cabeçalho da conversa não remonta

Branch `fix/chat-header-stable-avatar`. As linhas citadas são as da `origin/main`.

## Causa

`apps/app/src/ui/ChatHeader.js` (por volta das linhas 39 a 51) embrulhava o avatar num `Pressable` só quando havia `onPress`. Num grupo, `onPress` chega com o `group.info`, e o tipo do elemento mudava: o avatar desmontava e montava de novo, e a foto piscava ao abrir a conversa.

## Mudança

O avatar fica sempre no mesmo `Pressable`. Sem `onPress`, ele fica desativado (`disabled`) e fora do foco (`focusable={false}`). Com ou sem `onPress`, continua escondido dos leitores de tela, como antes, porque os títulos já levam o rótulo e a ação.

## Testes

- `apps/app/test/chatHeaderStable.test.js` (novo): "ChatHeader leading keeps its element type when onPress arrives" falha com o `ChatHeader.js` da `origin/main`.
- `apps/app/test/mediaAvatar.test.js`: o teste do `mediaAuthor` passa a ler o avatar dentro do `Pressable`.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/chatHeaderStable.test.js
node apps/app/test/mediaAvatar.test.js
npm run demo
```

## No aparelho

Falta, e é manual. Build de debug do Android, depois o simulador iOS, depois a web e o PWA: abrir um grupo com foto e olhar o avatar do cabeçalho enquanto a conversa carrega. A foto aparece uma vez, sem piscar. Tocar no avatar abre os detalhes do grupo, como antes.

## Termos

Conferidos, sem mudança.

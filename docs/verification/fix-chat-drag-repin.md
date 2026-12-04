# Conversa presa ao fim de novo depois de um arrasto (branch fix/chat-drag-repin)

Antes, um arrasto soltava a lista do fim no começo do gesto, e nada a prendia de novo. Depois de arrastar de volta ao fim, uma linha que crescia mais tarde (foto, cartão de link, player) deixava a vista curta.

A correção está no commit c6d8136bc:
- `apps/app/src/scrollRest.js` (novo): o redutor `restStep` diz quando a rolagem feita pela pessoa parou. Um gesto parado é:
  - o fim do embalo (`settled`);
  - ou 150 ms (`REST_MS`) sem quadro de rolagem depois de soltar.

  Um gesto que não moveu a lista (um toque) não conta.
- `apps/app/src/ui/RefreshableList.js`: nova prop `onScrollRest`. No nativo, ela vem de `onScrollBeginDrag`, `onScrollEndDrag`, `onMomentumScrollBegin` e `onMomentumScrollEnd`. Na web, que não tem esses eventos, vem de:
  - `touchstart`/`touchend`;
  - `mousedown` e `mouseup` na janela;
  - `wheel` e teclas;
  - e dos quadros de rolagem.

  A escolha é pela existência do evento, não por `Platform.OS`.
- `apps/app/src/dm-screen.js`: `pinToEnd` aceita o evento `rest`, que prende a lista de novo quando a vista parou no fim (`atEnd`, folga de 48 px).
- `Mensagem.js` e `Grupo.js`: `restEnd` passa o `rest` para `pinToEnd`, e a lista recebe `onScrollRest={restEnd}`.

## Como foi medido

- **Android:**
  - emulador `varanda-api36` (API 36, 1080x2400), recriado depois da limpeza de disco com a aprovação de quem mantém o projeto, com o build de debug `app.varanda.debug` e o JS de um Metro na porta 8081 (`EXPO_PUBLIC_VARANDA_VITRINE=1`, cache limpo);
  - gestos pelo `adb shell input`, sempre em x 540:
    - arrasto parado: `input motionevent` DOWN, seis MOVE, 0,6 s parado e UP. O último MOVE chega junto com o UP, então a lista ainda corre um pouco depois de soltar;
    - arremesso: `input swipe` de 1100 px (conversa) ou 1200 px (grupo) em 150 ms;
    - para longe: arrasto parado de 400 px para baixo;
  - os registros são as linhas `LOG` do Metro. Eles não dizem se o `rest` veio do fim do embalo ou do silêncio de 150 ms.
- **iOS:**
  - simulador "iPhone 17" (iOS 26.2), app `app.varanda` reaberto com o JS de um Metro na porta 8082 (`EXPO_PUBLIC_VARANDA_VITRINE=1`, cache limpo), sem build nativo novo;
  - gestos com o `touch_path` do simulador. Um arrasto comum termina com velocidade, ou seja, com embalo e `onMomentumScrollEnd`. Para medir o caminho sem embalo (o silêncio de 150 ms), o dedo ficou parado antes de soltar: 20 pontos alternando x entre 200 e 200,5 a cada 16 ms;
  - os registros são as linhas `LOG` do Metro.
- **Web:**
  - Chrome headless por CDP com perfil próprio, no mesmo bundle do Metro;
  - um amostrador de 8 ms lê `scrollTop`, `scrollHeight` e `clientHeight` da lista. A prova de que nada rolou com animação é o amostrador: uma só transição de `scrollTop` depois do crescimento;
  - desktop: 800x600, roda do mouse. Para sair, 6 eventos de -100 a cada 40 ms; para voltar, 10 de +100;
  - celular: 375x812, dpr 2, toque emulado. Os gestos:
    - para sair, um arrasto de 360 px;
    - para voltar, 560 px em passos de 12 px a cada 16 ms, com 120 ms parado antes de soltar;
    - o arremesso: 300 px em passos de 30 px a cada 16 ms, soltando sem pausa.
- **Edições temporárias, as mesmas nas três plataformas e desfeitas no fim** (os arquivos voltaram ao HEAD e `git diff HEAD` ficou vazio):
  - `apps/app/src/vitrine/request.js`: a conversa com João Nascimento e o grupo "Passeios de bicicleta" ganharam 60 mensagens "antiga N", para a lista ter o que rolar;
  - `Mensagem.js` e `Grupo.js`:
    - um espaçador no rodapé da lista que cresce 200 px 1 s depois do último quadro de rolagem feito pela pessoa. É a linha que cresce depois de renderizar;
    - registros `[DB]` de cada quadro de `trackBottom` (y, alturas, `end`, `pinned`, `away`), de cada `rest`, de cada `followEnd` e de cada `onContentSizeChange`;
    - uma chave global `__dbNoRest` que ignora o `rest`. O "antes" foi medido com ela, no mesmo bundle e nos mesmos gestos.
- O worklet (`apps/app/assets/worklet/main.bundle.js`, gerado e ignorado pelo git) foi empacotado com `scripts/pack-worklet.sh` para o Metro resolver o app e foi apagado no fim.
- **O que os números significam:** `end` = y + altura da lista - altura do conteúdo, e 0 é o fim. "Final" é o `end` depois de a linha crescer 200 px.

## Resultados

| Plataforma | Tela | Cenário | Resultado | Números |
|---|---|---|---|---|
| Android | conversa | arremesso de volta ao fim | passou | a vista chegou a `end = 0` (y 2277, conteúdo 2795, lista 518); `rest` com `end = true` 168 ms depois do último quadro; o crescimento foi seguido num só quadro, y 2277 → 2477, final `end = 0` |
| Android | conversa | arrasto parado de volta ao fim | passou | `rest` com `end = true` 132 ms depois do último quadro (y 2677, conteúdo 3195); crescimento seguido, y 2677 → 2877, final `end = 0`. Um segundo quadro veio 48 ms depois, no mesmo y, quando o conteúdo encolheu 1 px |
| Android | conversa | arrasto para longe (duas vezes) | passou | `rest` com `end = false` (`end` -399 e -254); o crescimento não foi seguido e nenhum quadro veio depois |
| Android | conversa | antes (`__dbNoRest`) | falhou, como esperado | de volta a `end = 0` (y 2277, conteúdo 2795); `rest` ignorado; o crescimento não foi seguido; final `end = -200` |
| Android | grupo | arremesso de volta ao fim | passou | lista de 648; `end = 0` em y 1704 (conteúdo 2352); `rest` com `end = true` 143 ms depois do último quadro; crescimento seguido num só quadro, y 1704 → 1904, final `end = 0` |
| Android | grupo | arrasto parado de volta ao fim | passou | `rest` com `end = true` 152 ms depois do último quadro (y 2104, conteúdo 2752); crescimento seguido num só quadro, y 2104 → 2304, final `end = 0` |
| Android | grupo | arrasto para longe (duas vezes) | passou | `rest` com `end = false` (`end` -306 e -413); crescimento não seguido, nenhum quadro depois |
| Android | grupo | antes (`__dbNoRest`) | falhou, como esperado | de volta a `end = 0` (y 1704, conteúdo 2352); `rest` ignorado; crescimento não seguido; final `end = -200` |
| iOS | conversa | arremesso de volta ao fim | passou | `rest` no fim do embalo, no mesmo ms do último quadro, `end = true`; o crescimento foi seguido 38 ms depois, num só quadro, já em `end = 0` (y 2532, conteúdo 2989, lista 457) |
| iOS | conversa | arrasto parado de volta, a 36 px do fim | passou | `rest` pelo silêncio, cerca de 580 ms depois do último quadro (o dedo ainda parado), `end = true`; crescimento seguido num só quadro, final `end = 0` |
| iOS | conversa | arrasto para longe (-517, -426 e -126 parado) | passou | `rest` com `end = false` nos três; o crescimento não foi seguido e nenhum quadro veio depois: a vista ficou onde a pessoa deixou |
| iOS | conversa | antes (`__dbNoRest`) | falhou, como esperado | de volta a `end = 0` (y 2332, conteúdo 2789); `rest` ignorado; o crescimento não foi seguido; final `end = -200` |
| iOS | grupo | arrasto para longe, depois arremesso de volta | passou | para longe: `rest` com `end = false`, crescimento não seguido. De volta: `rest` com `end = true`, crescimento seguido num só quadro, final `end = 0` (y 1959, conteúdo 2546, lista 587) |
| Web desktop | conversa | roda de volta ao fim | passou | `rest` com `end = true` cerca de 340 ms depois de a vista chegar ao fim; depois do crescimento, `scrollTop` 2278 → 2478 numa só transição; final `end = 0`. Antes: final `end = -200` |
| Web desktop | conversa | roda para longe | passou | `scrollTop` ficou em 1678; final `end = -800` |
| Web desktop | grupo | roda de volta e para longe | passou | de volta: `scrollTop` 1804 → 2004 numa só transição, final `end = 0` (antes: `-200`). Para longe: `scrollTop` ficou em 1204 |
| Web celular | conversa | arrasto de volta ao fim | passou | lista de 484 px; `rest` com `end = true` cerca de 150 ms depois do `touchend`; `scrollTop` 2205 → 2405 numa só transição (em até 8 ms); final `end = 0`. Antes: final `end = -200` |
| Web celular | conversa | arremesso de volta ao fim | passou | a inércia rolou até 2167 ms; `rest` em 2417 ms, com `end = true`; final `end = 0` |
| Web celular | conversa | arrasto para longe | passou | `rest` com `end = false`; `scrollTop` ficou em 1860; final `end = -545` |
| Web celular | grupo | arrasto de volta e para longe | passou | lista de 614 px. De volta: `scrollTop` 1614 → 1814 numa só transição, final `end = 0` (antes: `-200`). Para longe: `scrollTop` ficou em 1269, final `end = -545` |

Nenhuma rolagem animada apareceu em nenhum cenário: na web, uma só transição de `scrollTop` por crescimento; no Android e no iOS, um só quadro depois de cada `followEnd`, já no fim.

Testes que falham sem a correção:
- `apps/app/test/scrollRest.test.js` (novo, 9 testes): o redutor, com o embalo do Android, o silêncio do iOS, o dedo parado, o toque, a rolagem feita pelo app, a roda e a tecla;
- `apps/app/test/chatListEnd.test.js` (+4):
  - a lista avisa um só `rest` depois de um arrasto nativo, com ou sem embalo;
  - na web, os quadros da inércia adiam o `rest`;
  - uma lista sem `onScrollRest` não guarda temporizador;
  - a lista liga o `rest` aos eventos nativos e à entrada da web;
- `apps/app/test/chatGestures.test.js` (+1): um arrasto que para no fim prende a lista de novo, e a linha que cresce depois é seguida;
- `apps/app/test/feedRender.test.js` (5 asserções a mais no teste do efeito de roda, tecla e clique da web): o clique segura o gesto, e o botão solto fora da lista o encerra.

Conferido tirando a correção (as fontes de `origin/main`): os quatro arquivos falham. Com a correção, os 55 arquivos de teste do app que leem os módulos mudados passam (1371 testes), `npm run lint` passa e `npm run demo` termina com "DEMO OK". A suíte inteira roda na CI do GitHub.

## Não executado

- Aparelho físico (Android ou iPhone), iPad e PWA instalado.
- Linha que cresce de verdade (foto, cartão de link, player): o crescimento foi o espaçador de 200 px.

## Limites

- **Crescimento durante o gesto:** uma linha que cresce com o dedo ainda na tela ou durante o embalo não é seguida. A lista só volta a seguir depois do `rest`.
- **Re-preso dentro da folga:** um `rest` a até 48 px do fim prende de novo sem rolar. A vista só encosta no fim no próximo crescimento (iOS, arrasto parado a 36 px).
- **Toque no fim, na web:** um toque sem arrasto ainda solta a lista, como antes desta mudança. O `rest` não conta um gesto que não moveu a lista, então o toque não a prende de novo.
- **Gestos sintéticos:** no simulador iOS, o `touch_path` solta com velocidade, a não ser que o dedo fique parado antes de soltar; os dois caminhos foram medidos (embalo e silêncio). No emulador Android, o arrasto parado do `adb` ainda corre um pouco depois de soltar, então um arrasto que solta sem nenhum embalo não foi medido lá.

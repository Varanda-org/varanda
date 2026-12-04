# Rolagem das conversas ao enviar e ponto de leitura (branch fix/chat-send-scroll)

A correção está nos commits bfdd39063 e 3be4f3406:
- `apps/app/src/ui/RefreshableList.js`:
  - um `scrollToEnd` sem animação vai até o fim exato da `ScrollView`;
  - as conversas usam `keepRowOnly`, ou seja `maintainVisibleContentPosition` sem o autoscroll de 24 px para o topo.
- `apps/app/src/readPosition.js`: `atEnd` aceita `known`, o último tamanho vindo de `onContentSizeChange`.
- `Mensagem.js` e `Grupo.js`: rolam até o fim só sem animação, mantêm o acerto de 50 ms e passam `known` e `keepRowOnly`.

## Como foi medido

- **Android:**
  - emulador `varanda-api36` (1080x2400), build de debug `app.varanda.debug`;
  - Metro com `EXPO_PUBLIC_VARANDA_VITRINE=1` e cache limpo, pelo método de `docs/verification/fix-android-chat-scroll.md`.
- **iOS:**
  - simulador "Varanda Vitrine", app `app.varanda` reaberto com o JS do mesmo Metro, sem build nativo novo;
  - os registros são as linhas `LOG` do Metro.
- **Web:**
  - desktop: Chromium do painel do app, 800x600;
  - celular: Chrome headless por CDP, 375x812, dpr 2, com perfil próprio. Os eventos de toque e roda vêm do CDP, e um amostrador de 8 ms lê `scrollTop`, `scrollHeight` e `clientHeight` da lista. A prova de que nada rolou com animação é o amostrador: uma só transição por envio. Interceptar `scrollTo`, `scrollBy` e `scrollIntoView` não serve de prova, porque o react-native-web rola com `element.scroll`;
  - "standalone": o mesmo Chrome com `matchMedia('(display-mode: standalone)')` forçado a verdadeiro. `Emulation.setEmulatedMedia` não mudou esse valor. É o mesmo motor e o mesmo bundle numa aba comum, **não um PWA instalado**.
- **Edições temporárias, desfeitas no fim** (os arquivos voltaram ao HEAD e `git diff HEAD` ficou vazio):
  - em `apps/app/src/vitrine/request.js`, a conversa com João Nascimento e o grupo "Passeios de bicicleta" ganharam 60 mensagens "antiga N" antes das de sempre. A conversa tem 69 linhas no total, em páginas de 30 (30 ao abrir, depois 30 e 9). O grupo vem em páginas de 24, o teto de `group.read` com `marks`;
  - registros `[DB]`:
    - cada `scrollToEnd` e `scrollToOffset`, com a animação e a origem;
    - cada quadro de `trackBottom` (y, alturas, `known`, `away`, `pinned`);
    - cada `onContentSizeChange` (csc);
    - cada `loadOlder`;
    - o valor de `maintainVisibleContentPosition`;
    - a entrada do acerto de 50 ms.
- **O que os números significam:**
  - `end` = y + altura da lista - altura do conteúdo, e 0 é o fim;
  - "linha de cima" é a mensagem no topo da tela, comparada por captura de tela antes e depois.
- O worklet (`apps/app/assets/worklet/main.bundle.js`, gerado e ignorado pelo git) foi empacotado com `scripts/pack-worklet.sh` para o Metro resolver o app e foi apagado no fim.

## Resultados

| Plataforma | Tela | Cenário | Resultado | Números |
|---|---|---|---|---|
| Android | conversa | V1, envio no fim | passou | série de 30 envios: 0 `scrollToEnd` animados, texto na tela nos 30, último quadro `end = 0` em 29 (no envio 26 o registro parou em `end = -38` sem o acerto). Série de 26 com o registro do acerto: 0 animados, `end = 0` nos 26, acerto nos 26 |
| Android | conversa | V5, página antiga com a vista a ~100 dp do topo | passou uma vez, falhou outra | primeira tentativa (100 dp): csc 2412 → 4471, quadro y100 → y2159 251 ms depois (+2059), "antiga 40" no mesmo lugar, `away = true`. Segunda (~165 dp): falhou como no topo. Veja "Limites" |
| Android | conversa | V5, página antiga com a vista parada no topo (offset 0) | **falhou** (3 de 3) | página do meio: csc 2412 → 1483 → … → 2098, nenhum quadro depois; a linha de cima passa de "antiga 40" para "antiga 10". Última página: csc 2098 → 4554, nenhum quadro; "antiga 10" → "antiga 1". Veja "Limites" |
| Android | grupo | V1, envio no fim | passou | 4 `scrollToEnd`, 0 animados, último quadro `end = 0`, `away = false` |
| Android | grupo | 10 envios seguidos | passou | csc de 4656 (1º envio) a 4999 (10º), ~38 px por envio; 42 `scrollToEnd`, 0 animados; nenhum quadro curto (`end < -2`); `end = 0` e `away = false` depois de cada envio |
| Android | grupo | V5, página do meio no offset 0 | passou | csc 2083 → 3911; quadro y0 → y1862 97 ms depois; "antiga 43" na mesma posição; `away = true` |
| Android | grupo | V5, última página no offset 0 | passou, com folga de uma linha | "antiga 19" continua a primeira linha inteira; subiu ~88 px de 2400 porque o botão "mensagens anteriores" sumiu |
| iOS | conversa | V1, 10 envios no fim | passou | csc +38 por envio; 31 `scrollToEnd`, 0 animados; nenhum quadro curto; `end = 0` e `away = false` depois de cada envio |
| iOS | conversa | V3, envio longe do fim | passou | 4 `scrollToEnd` sem animação; primeiro quadro `end = 0`; o botão "ir para o fim" sumiu |
| iOS | conversa | V5, página do meio e última, chegando durante um arremesso | passou na chegada | o quadro ajustado veio 14 ms (meio) e 36 ms (última) depois do csc; `away = true`. A inércia do arremesso continua rolando depois, então a linha final é a do gesto |
| Web desktop | conversa | V1, V3, V5 (duas páginas), V7 | passou | V1: uma transição até `end = 0`. V3: `end = 0` em até 2,5 s. V5: `scrollTop` subiu exatamente o que o conteúdo cresceu (+1350 e +428). V7: depois de apagar a última mensagem, `end = 0` e o botão "ir para o fim" ausente |
| Web celular | conversa | V1 (3 envios), V5 (duas páginas) | passou | `end = 0` depois de cada envio, uma transição por envio; V5 +1216 e +472, iguais ao crescimento do conteúdo |
| Web standalone emulado | conversa | V1, V5 | passou | números idênticos aos do celular |

Ponto de leitura (B2): em todo V5 em que a linha foi mantida (Android, iOS e web), `away` ficou verdadeiro em todos os quadros depois da página antiga. Nas falhas da conversa privada no Android, nenhum quadro veio depois da página, então não há `away` registrado. Os casos de `known` maior que a altura do quadro estão nos testes de `apps/app/test/readPosition.test.js`.

## Não executado

- V2 (mensagem de várias linhas e resposta), V4 (mensagem recebida), V6 (linha que cresce depois de renderizar) e V8 (S1 a S8), em todas as plataformas: o tempo da tarefa foi para V1, V3 e V5.
- Android: V3 e V7, na conversa e no grupo.
- iOS:
  - o grupo;
  - V5 com a vista parada no topo e toque no botão. No iOS a busca da página dispara durante a aproximação (quadros a cada ~16 ms) e a página chega antes de a vista parar no topo.
- A tabela "antes" (`origin/main`).
- Aparelho físico, iPad e PWA instalado.

## Limites

- **Android, conversa privada, página antiga:** a linha lida pode se perder, e a tela passa a mostrar a nova mensagem mais antiga. No topo (offset 0) isso aconteceu sempre (3 de 3); a ~165 dp, uma vez. O sintoma é o mesmo de antes desta correção, então não é regressão. Corrigido depois na branch `fix/chat-older-page-window` (`docs/verification/fix-chat-older-page-window.md`).
  - **Causa**, medida com registros do estado da `VirtualizedList` (`@react-native/virtualized-lists` 0.83.10):
    - o quadro de rolagem que dispara a busca da página também agenda uma atualização da janela de células da lista (`_updateCellsToRender`, linhas 1909-1917);
    - a página local responde em ~7 ms, e o React processa as duas atualizações no mesmo render;
    - a atualização da lista monta a máscara já com os 60 itens novos, então `getDerivedStateFromProps` (linha 711) vê o mesmo número de itens e não desloca a janela;
    - a linha lida (agora no índice 30) fica fora da janela [0, 26] e é desmontada, e o ajuste nativo não tem o que seguir;
    - a chave guardada fica velha, e a página seguinte desloca 39 em vez de 9.
  - **Sem remontagem:** uma só lista e uma só view nativa por abertura, e as chaves das linhas são estáveis.
  - **O grupo:** a mesma corrida acontece, mas a página do grupo tem 24 linhas, e a linha lida (índice 24) continua dentro da janela [0, 30], então o ajuste nativo ainda a mantém.
  - **iOS e web:** não reproduziram a corrida nas medições.
- **Android, conversa privada, ao enviar:** em cerca de 4 de cada 10 envios aparece um quadro com a vista 38 px curta, que dura de 3 a 64 ms e se corrige sozinho. A lista encolhe de 397 para 353 px quando a linha nova chega.
- **Linha que cresce:** depois de a pessoa arrastar a lista de volta ao fim, ela não fica presa ao fim. Isso não foi medido e fica para outra mudança.
- **Web:** não usa `maintainVisibleContentPosition`. O V5 da web passa pelo `WebAnchor` de sempre, e aqui só se conferiu que ele não regrediu.

# Linha lida ao chegar uma página antiga (branch fix/chat-older-page-window)

A correção:
- `apps/app/src/prependWindow.js`: envolve o `getDerivedStateFromProps` da `VirtualizedList` para as listas que mantêm a linha lida (`maintainVisibleContentPosition`);
- `apps/app/src/ui/prependGuard.native.js` instala o envoltório uma vez, só para o `KEEP_ROW` das conversas, chamado de `apps/app/src/ui/RefreshableList.js`. `prependGuard.web.js` não faz nada;
- `apps/app/test/prependWindow.test.js` repete a corrida no código real da lista (`@react-native/virtualized-lists` 0.83.10).

Nenhuma tela muda. A Rua (`KEEP_VISIBLE`) e as outras listas continuam com a função da lista sem alteração.

## A corrida

Medida em `docs/verification/fix-chat-send-scroll.md` ("Limites"):
- o quadro de rolagem que dispara a busca da página antiga também agenda a atualização da janela de células da lista (`_updateCellsToRender`, um atualizador de `setState`, linhas 1909-1917 de `VirtualizedList.js`);
- a página local responde em ~7 ms, e o React processa o atualizador e a página no mesmo render;
- o atualizador monta a máscara com as props desse render, já com as linhas novas. `getDerivedStateFromProps` (linha 711) vê o mesmo número de itens que a máscara e não desloca a janela;
- a linha lida (agora no índice 30) fica fora da janela [0, 26] e é desmontada, e o ajuste nativo não tem o que seguir;
- `firstVisibleItemKey` fica velha, e a página seguinte desloca 39 em vez de 9.

O mesmo retorno antecipado continua na `main` do React Native.

## Duas saídas comparadas

**(a) Segurar a página no app** (adiar o `setRaw`, `startTransition`, `useDeferredValue`, `flushSync`, um atraso). Não exclui a corrida:
- no React 19.2 do React Native, `getHighestPriorityLanes` junta as faixas Sync, InputContinuous e Default num só render. O atualizador da lista e uma página adiada para uma dessas faixas ainda podem cair juntos;
- numa transição, o render que pula o atualizador não grava o estado derivado na base enquanto a fila não esvazia. O atualizador é reaplicado depois sobre o estado de antes do deslocamento, e a máscara volta a contar as linhas novas;
- um atraso fixo só muda a chance, e a página pode chegar durante outro quadro.

**(b) Envolver a função estática da lista no app** (escolhida):
- `VirtualizedList.getDerivedStateFromProps` é pública e estática. O envoltório guarda no estado da lista o número de itens e a janela que a função devolveu por último. Quando o número mudou desde então, a máscara já tem o número novo e a primeira chave mudou, um atualizador rodou antes neste render: a função da lista recebe a janela e o número de antes dele e desloca como faz sem a corrida. Todas as outras chamadas vão para a função da lista como estão;
- vale só para `maintainVisibleContentPosition === KEEP_ROW` (conversa privada e grupo);
- não é um patch em `node_modules`: o repositório não usa `patch-package`, a CI e o preview do EAS instalam com `--ignore-scripts`, e as dependências têm versão exata. O teste confere a versão 0.83.10 e o retorno antecipado na fonte, e falha numa atualização da lista que mude esse código;
- também cobre o caso da transição acima, porque olha só o estado que chega à função.

## Como foi medido

- **Teste:** `node apps/app/test/prependWindow.test.js`, 5 testes e 30 asserções. Sem a correção (o envoltório chamando só a função da lista), os testes 2 e 5 falham. Sem a chamada em `RefreshableList.js`, o teste 5 falha.
- **Android:** emulador `varanda-api36` (1080x2400), build de debug `app.varanda.debug`, Metro com `EXPO_PUBLIC_VARANDA_VITRINE=1` e cache limpo, pelo método de `docs/verification/fix-android-chat-scroll.md`. No meio das medições o AVD sumiu do disco e foi recriado com o mesmo nome (imagem `android-36` `google_apis` arm64, perfil `pixel_7`), com o mesmo APK de debug, feito de outra árvore de trabalho; o JS vem do Metro desta branch. A primeira linha da tabela é do AVD antigo, as outras do recriado.
  - Arremesso: `adb shell input swipe` rápido (150 ms) até o topo.
  - Vista parada a ~165 dp: `adb shell input motionevent` (um passo pequeno para passar do limiar de toque, outro de 126 dp, dedo parado 3 s), de modo que a página chega com a vista parada.
- **iOS:** simulador "Varanda Vitrine", app `app.varanda` reaberto com o JS do mesmo Metro, sem build nativo novo. Os registros são as linhas `LOG` do Metro.
- **Web:** Chromium do painel do app, desktop (1024 de largura) e emulação de celular (375x812). Um amostrador de 8 ms lê `scrollTop` e `scrollHeight` da lista e a mensagem no topo.
- **Edições temporárias, desfeitas no fim** (os arquivos voltaram ao HEAD):
  - em `apps/app/src/vitrine/request.js`, a conversa com João Nascimento e o grupo "Passeios de bicicleta" ganharam 60 mensagens "antiga N" antes das de sempre, como em `fix-chat-send-scroll.md`. A conversa tem 69 linhas, em páginas de 30 (30 ao abrir, depois 30 e 9);
  - registros `[DB]`: cada quadro de `trackBottom` (y, alturas, `known`, `away`), cada `onContentSizeChange` (csc), cada `loadOlder` e, em `prependWindow.js`, cada mudança do número de itens (`derive`): números antes e depois, a contagem da máscara, se a corrida foi corrigida (`race`), a janela antes e depois e a chave guardada;
  - o worklet (`apps/app/assets/worklet/main.bundle.js`, gerado e ignorado pelo git) foi empacotado para o Metro resolver o app e apagado no fim.
- **O que os números significam:** y em dp (pt no iOS); "linha de cima" é a mensagem no topo da tela, comparada por captura de tela ou pelo texto no ponto do topo da lista.

## Resultados

| Plataforma | Tela | Cenário | Resultado | Números |
|---|---|---|---|---|
| Android | conversa | V5, página do meio, busca disparada a ~100 dp (fim do arrasto) | passou | `derive 30 -> 60`, máscara 60, `race true`, janela [0, 26] → [30, 59], chave da antiga 40 → antiga 10. csc 2536 → 4675; quadro y100 → y2239 (+2139, o mesmo que o conteúdo cresceu); "antiga 41" na mesma posição |
| Android | conversa | V5 no offset 0, 1ª vez, página do meio | passou | busca a y105 no arrasto, quadros y22 e y0 antes da página. `race false`, janela [0, 29] → [30, 59] pela própria lista. csc 2536 → 4675, quadro y0 → y2173; "antiga 41", a linha de cima, continua na tela (antiga 39, 40 e 41 no topo) |
| Android | conversa | V5 no offset 0, 1ª vez, última página | passou | busca a y0. `derive 60 -> 70`, máscara 60, `race false`, janela [0, 52] → [10, 62] (desloca 10, não 39). csc 2881, quadro y422; "antiga 10" no topo, as 9 novas acima |
| Android | conversa | V5 no offset 0, 2ª vez, página do meio | passou | busca a y100, quadro y0 antes da página. `race false`, [0, 29] → [30, 59]. csc 4675, quadro y2173; antiga 39, 40 e 41 no topo |
| Android | conversa | V5 no offset 0, 2ª vez, última página | passou | busca a y154. `race false`, [0, 52] → [10, 62]. csc 2881, quadro y542; "antiga 12" no topo |
| Android | conversa | V5 no offset 0, 3ª vez, página do meio | passou | busca a y0. `race false`, [0, 29] → [30, 59]. csc 4675, quadro y2173; antiga 39, 40 e 41 no topo |
| Android | conversa | V5 com a vista parada a ~165 dp, página do meio | passou | dedo parado, quadro y165, busca a y165. `race false`, [0, 29] → [30, 59]. csc 2536 → 4675, quadro y165 → y2304 (+2139, o mesmo que o conteúdo cresceu). Depois, três medições de altura (csc 4485, 4225 e 3934), e y acompanhou cada uma exatamente (2114, 1854 e 1563); antiga 42, 43 e 44 no topo |
| Android | grupo | V5, página do meio, arremesso até o offset 0 | passou | busca a y127, quadro y0. `derive 24 -> 48`, máscara 48, `race true`, janela [0, 30] → [24, 47]. csc 2118 → 3968, quadro y0 → y1885; "antiga 42" no topo |
| Android | grupo | V5, última página no offset 0 | passou | busca a y0. `derive 48 -> 66`, máscara 66, `race true`, janela [0, 35] → [18, 62]. csc 4103, quadro y0 → y1187; "antiga 19", a primeira linha antes da página, continua perto do topo, com as 18 novas acima |
| iOS | conversa | V5, página do meio, busca a y199 durante o arrasto | passou | `race false`, janela [0, 27] → [30, 57] pela própria lista. Depois, as alturas reais das linhas encolhem o conteúdo (4255 → 3355) e y acompanha; "antiga 41" no topo |
| iOS | conversa | V5, última página, busca a y200 | passou na chegada | `derive 60 -> 70`, `race false`, janela [0, 47] → [10, 57] (desloca 10, não 39). Quadro y140 → y560 (+420, as 9 linhas novas acima). A inércia do arrasto continua rolando depois |
| Web desktop | conversa | V5, página do meio e última | passou | `scrollHeight` +1300 e `scrollTop` +1300 ("antiga 42" no topo); depois +366 e +366 ("antiga 12" no topo) |
| Web celular | conversa | V5, página do meio | passou | `scrollHeight` +1300 e `scrollTop` +1300, "antiga 42" no topo |

A corrida não aparece em toda página. `race true` quer dizer que o envoltório encontrou a máscara já com as linhas novas e deslocou a janela; `race false` quer dizer que a própria lista deslocou, e o envoltório não mudou nada. No Android, a correção agiu em 3 das 9 páginas: uma vez na conversa privada (AVD antigo) e nas duas páginas do grupo. Na conversa privada do AVD recriado, a corrida não apareceu em nenhuma das 6 páginas. Essas medições mostram que nada regrediu, e a corrida em si fica coberta pelo teste, que a repete no código real da lista.

No grupo, sem a correção, a janela ficava em [0, 30] e ainda continha a linha lida (índice 24) (`fix-chat-send-scroll.md`). Com a correção, ela vai para [24, 47], como a lista faz sem a corrida.

## Não executado

- A tabela "antes" no AVD recriado: na conversa privada a corrida não apareceu ali, então uma medição sem a correção teria os mesmos números. As falhas de antes (3 de 3 no offset 0, no AVD antigo) estão em `docs/verification/fix-chat-send-scroll.md`.
- iOS e web: o grupo. A correção vale para o grupo pelo mesmo `KEEP_ROW`, e o teste cobre a lista, não a tela.
- Aparelho físico, iPad e PWA instalado.

## Limites

- **A Rua** usa `KEEP_VISIBLE`, fora do envoltório. A mesma corrida pode acontecer lá, mas não foi medida.
- **Versão da lista:** o envoltório depende de como `getDerivedStateFromProps` da 0.83.10 lê o estado (só o número de células da máscara e a janela). O teste falha se a versão ou esse trecho mudar, e a correção deve ser revista nessa hora.
- **Web:** não usa `maintainVisibleContentPosition`. O V5 da web passa pelo `WebAnchor` de sempre, e aqui só se conferiu que ele não regrediu.

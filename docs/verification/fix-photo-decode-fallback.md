# Foto de publicação que não se desenha (branch fix/photo-decode-fallback)

Uma pessoa mandou uma captura do app Android, na aba A Rua: a foto de uma publicação aparecia como um retângulo cinza 4:5, sem ícone, sem "foto indisponível" e sem "Toque para carregar".

## O caminho no código

A captura bate com o caminho abaixo, reproduzido no emulador. A causa no aparelho de quem mandou não foi confirmada (veja "O que não foi conferido").

- `FadingPhoto` (`apps/app/src/ui/MediaView.js`) desenha um fundo cinza de carregamento e só revela a imagem no `onLoad`.
- A foto inteira recebia `onError={undefined}` fora do passo da miniatura, e a miniatura por baixo (`'under:'`) não tinha `onError`. Um bitmap que passa pelas conferências da busca (`rpc.mediaBounds` lê o cabeçalho, o hash confere) e não se decodifica ficava cinza para sempre.
- A miniatura por baixo some quando a foto inteira já está na memória ou guardada no aparelho (`underRequest`, `fullAtHand`), ou seja, em qualquer segunda visita. Com movimento reduzido, `shown()` era chamado antes do `onLoad` e tirava a miniatura cedo.

## A correção

- `apps/app/src/media/variant.js`: `underRequest` recebe `lost` e devolve a miniatura quando a foto inteira não se desenhou; `lostView` escolhe o estado da linha nesse caso; `markLost` ignora o retorno atrasado de uma URL antiga.
- `apps/app/src/ui/MediaView.js`: a falha da foto inteira traz a miniatura de volta, ou mostra "foto indisponível" com toque para tentar de novo; a falha da miniatura também cai em "foto indisponível". O toque esquece a URL no cache (`cache.forget`) e recarrega. Com movimento reduzido, `shown()` espera o `onLoad`.
- Nenhum texto novo, nenhuma repetição automática, nenhum `Platform.OS`.

## Testes

- `node apps/app/test/mediaVariant.test.js`: 24 testes, 170 asserções.
- `node apps/app/test/mediaFade.test.js`: 6 testes, 63 asserções.
- Com o `MediaView.js` da `main` e o resto desta branch, 7 asserções de ligação em `mediaVariant` (teste 20) e 2 de movimento reduzido em `mediaFade` (teste 6) falham. Com a correção, todas passam.
- Também passam `mediaBackdrop`, `mediaNetworkHold`, `peekKeep`, `mediaHash`, `mediaKeptLoad`, `mediaPrefetch` e `nodeHandle`.

## Nos aparelhos

### Como a falha foi forçada

Edição local em `apps/app/src/vitrine/fixtures.js` e `apps/app/src/vitrine/publicMedia.js`, desfeita no fim (os dois arquivos voltaram ao HEAD):
- uma quinta foto de 2048 bytes: cabeçalho JPEG válido (SOI e SOF0 de 1080x1350, três componentes) sem tabelas de quantização ou de Huffman e sem varredura. `mediaBounds` e o hash aceitam, o decodificador falha;
- essa foto em publicações da Lia e do João, umas com miniatura (160x120, a foto 0 da demo) e outras sem;
- `descriptorOf` também lê `post.thumbs`, para a vitrine servir a miniatura.

Com bytes aleatórios sem cabeçalho, a busca recusa a foto e a linha já mostrava "foto indisponível" antes desta branch: não é o caminho do problema.

### Android

Emulador `varanda-api36` (API 36, 1080x2400), build de debug `app.varanda.debug` feito em outra árvore de trabalho, JS desta branch pelo Metro com `EXPO_PUBLIC_VARANDA_VITRINE=1` e cache limpo. A versão "antes" é a mesma montagem com o `MediaView.js` da `main` no lugar.

| Caso | Antes (`main`) | Depois |
|---|---|---|
| "Um café na varanda…", com miniatura, foto inteira guardada no aparelho | retângulo cinza, sem ícone nem texto (o da captura) | a miniatura da publicação |
| "A biblioteca abre as portas…", sem miniatura | retângulo cinza | "foto indisponível" |
| Toque na foto do café, tela cheia | não conferido | "foto indisponível", leitor de tela: "foto 1 de 1, indisponível; toque para tentar de novo" |
| Toque para tentar de novo na tela cheia | não conferido | recarrega uma vez, falha de novo e volta a "foto indisponível", sem repetição |
| Movimento reduzido (`transition_animation_scale` 0, o app registrou `reduceMotion: true`) | não conferido | café: miniatura; biblioteca: "foto indisponível" |
| Foto válida (Horta do Bairro) | desenha | desenha |

`adb logcat` do teste: nenhum `FATAL EXCEPTION` e nenhum erro de `ReactNativeJS`. Para ler o estado da linha, o `MediaView.js` ganhou registros `console.log` temporários durante o teste, apagados depois (o arquivo final é o revisado).

### iOS

Simulador "Varanda Vitrine" (iOS 26.2), app de debug feito em outra árvore de trabalho, JS desta branch pelo mesmo Metro.

| Caso | Depois |
|---|---|
| A Rua, "Pequenos encontros fazem uma grande diferença", com miniatura | a miniatura da publicação |
| A Rua, "A chuva chegou na hora certa…", sem miniatura | "foto indisponível" |
| Toque em "Pequenos encontros", tela cheia | "foto indisponível" |
| Toque para tentar de novo na tela cheia | volta a "foto indisponível", sem repetição; a linha do feed continua com a miniatura |
| Perfil da Lia, café e biblioteca | "foto indisponível" nos dois: `Diario.js` lê o diário sem miniaturas |
| Fotos válidas ("Primeiras fotos da exposição", "Parada para um café no caminho") | desenham |

O registro do Metro não mostrou erro de JS, só os avisos de ciclo de `require` que já existem na `main`.

## O que não foi conferido

- A causa no aparelho da captura não foi confirmada. A hipótese é uma foto AVIF em grade, enviada de um iPhone, que o Android não decodifica (`docs/verification/feat-media-avif-format.md`). Esta branch torna a falha visível e recuperável; não faz essa foto se desenhar.
- Um decodificador que não chama nem `onLoad` nem `onError` continua cinza.
- Sem miniatura (publicação sem `thumbs`, ou telas que leem sem elas, como o perfil), a linha só mostra "foto indisponível".
- A correção do `shown()` antecipado com uma foto válida e movimento reduzido está coberta só pelo teste: a foto carrega rápido demais para ver no emulador.
- No iOS não rodaram o "antes" nem o movimento reduzido (a ferramenta do simulador não liga essa opção).
- A web e o PWA não foram conferidos no navegador: só os testes cobrem o `onError` do `Image` do react-native-web.
- A suíte inteira roda na CI do GitHub (Node 20 e 24).

# Erros de formulário, Enter em links e áreas de toque na web

Branch `fix/a11y-form-errors`. Refs #154, #55. Parte de código do que restava das duas issues; as conferências em aparelho continuam devidas.

## O que muda

- `ErrorText announce` (`apps/app/src/ui/index.js`) fala o texto com `AccessibilityInfo.announceForAccessibility` quando ele aparece. Só onde o erro responde ao que a pessoa acabou de fazer: o erro de um `Field`, as linhas de escolha e a barra da Feira, e os erros de ação de Identidade (vínculo, troca de @nome, passkey). Os outros `ErrorText` (abas escondidas, linhas de lista, erros de carregamento) seguem só com `role="alert"`, como antes. `createSpeakOnce` (`apps/app/src/speakOnce.js`) não fala de novo um erro que outra cópia já mostra na tela, e fala de novo o mesmo erro depois que todas as cópias somem. No react-native-web a chamada não faz nada e o navegador lê `role="alert"` sozinho.
- `Field quietError`: um erro que muda a cada tecla (a contagem de caracteres de um tópico, a regra do @nome de uma Página enquanto ele é digitado) não é falado nem é alerta; fica só ligado ao campo.
- `Field` recebe `error`: desenha o texto embaixo do campo e o liga ao campo (`accessibilityHint` no iOS e no Android; `aria-describedby` com `useId`, `nativeID` e `aria-invalid` na web). Telas: Identidade (certificado nos três lugares e @nome nas três formas), Anunciar e AnuncioEditar (campos de texto; as linhas de escolha mantêm o erro embaixo delas), ComunidadeInfo e GrupoAjustes (nome e descrição), NovaPagina (@nome), Comunidades (nome; o aviso de tamanho e o de termo proibido aparecem juntos, como antes) e NewTopicSheet.
- Enter em `role="link"` na web (#427): o react-native-web deixa o Enter de um link para o navegador, mas o elemento é um `div` ou `span`. `apps/app/src/linkEnter.web.js` põe um só ouvinte de `keydown` no documento, na fase de captura (o `Pressable` interrompe o Enter na raiz do React), e chama `click()` depois que o evento termina, o que passa pelo `onPress` de sempre; regra pura em `linkEnterRule.js` (sem modificadores, sem repetição, não em `<a>` nem em link desativado, não quando outro tratador já usou a tecla, como a menção que abre a si mesma). No celular é um módulo vazio.
- Áreas de toque na web (#55): `hitPad` (`apps/app/src/hit.js`) transforma o `hitSlop` em padding com margem negativa igual, somado ao estilo da caixa; `PostRow` usa nos alvos do cabeçalho só onde `HIT_SLOP_WORKS` (par `hitSlopWorks.web.js` / `.native.js`) é falso. O `Pill` já tinha 44 pt (nada a fazer).
- Citação com cartão de link (#388): `quoteHasCard` decide quando a citação tem cartão (com um endereço que o `LinkCard` aceita, `cardUrlHost`); `QuoteCard` separa o cartão do bloco agrupado e `PostRow` tira essa citação da camada escondida, como já fazia com o player. A citação tirada da camada fica no mesmo lugar, antes do cartão da própria publicação (antes, a citação com player ou menção ia para depois dele).
- Revisão (Claude, porque o grok esgotou tempo e turnos): os achados acima de fala restrita, `quietError`, os dois avisos de Comunidades, `cardUrlHost` e a ordem da citação vieram dela.

## Conferido

- `npx standard` nos arquivos alterados.
- Testes de arquivo (`node apps/app/test/<arquivo>`): `a11yIdentidade`, `speakOnce` (novo), `linkEnter` (novo), `hit`, `linkPreview`, `feiraCompose`, `buttonVariants`, `platformGate` e os demais que leem os arquivos alterados.
- Regressão: com `ui/index.js`, `PostRow.js`, `QuoteCard.js` e `Identidade.js` da `main`, os testes novos de `a11yIdentidade`, `hit` e `linkPreview` falham; com a mudança, passam.
- `npm run demo` termina com `DEMO OK`.
- Enter na web, num navegador de verdade (painel do Claude, Chromium), com uma página mínima de react-native-web 0.21.3 e o `linkEnter.web.js` desta branch: Enter num `Pressable` com papel de link chama `onPress` uma vez; num botão, uma vez (como antes); numa menção dentro de um link, só a menção abre; num link desativado e com Cmd+Enter, nada. Com a primeira versão desta branch (ouvinte sem captura), Enter no link não fazia nada, como apontou a revisão do grok.
- A suíte completa roda na CI do GitHub.

## Devido (aparelho, ninguém conferiu ainda)

Android primeiro, depois iOS, depois web e PWA:

1. TalkBack (build de debug): em Identidade, enviar um @nome inválido e um certificado inválido. O erro é falado uma vez quando aparece, e ao voltar ao campo ele é lido com o rótulo. Conferir que não é falado duas vezes.
2. VoiceOver (simulador iOS): o mesmo; e na Feira, enviar um anúncio sem título e sem cidade.
3. Fonte grande (200%) nos dois: o erro embaixo do campo não corta nem sobrepõe o botão.
4. Web com teclado: Tab até o nome de uma publicação, o @ de uma menção e um cartão de link; Enter abre cada um uma vez. Ctrl/Cmd+Enter não abre.
5. Web com mouse: clicar logo acima e abaixo do nome, da data e do "republicou" de uma publicação abre o alvo, e nada no cabeçalho mudou de lugar.
6. Leitor de tela (TalkBack, VoiceOver e NVDA ou VoiceOver no Safari): numa publicação que cita outra com cartão de link, o cartão é alcançável e abre o link.

## Fora do escopo

- Uma citação sem cartão e sem menção continua dentro da camada escondida do `PostRow` e não é lida pelo leitor de tela; fica para outra tarefa.

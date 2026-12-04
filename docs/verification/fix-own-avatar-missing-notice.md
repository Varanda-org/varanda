# Aviso de foto do perfil indisponível

Branch `fix/own-avatar-missing-notice`. O `Avatar` (`apps/app/src/ui/Avatar.js`) anota em `missingAvatars` (`apps/app/src/media/cache.js`) a foto que ainda responde 404 da própria instalação depois de toda a escada de novas tentativas (2, 5, 15, 30 e 60 s), mesmo quando a última resposta chega depois de o `Avatar` sair da tela, e tira a anotação quando a mesma foto carrega depois (da rede ou da cópia guardada). O novo hook `useAvatarMissing` lê esse registro, e Editar perfil (`apps/app/src/screens/Perfil.js`) mostra `photoGoneNote` dentro de `<Notice>`, logo abaixo dos botões da foto e antes da linha com a ajuda. O registro é do módulo, não da tela: a folha de Editar perfil desmonta o conteúdo quando fecha. A escada só anda enquanto algum `Avatar` da mesma foto continua montado (por exemplo, o do cabeçalho do perfil); com ele, ela termina mesmo com a folha fechada. Nenhum `profile.set` automático, nenhuma nova tentativa além da escada que já existia, nenhum `Platform.OS`.

## Conferido

- `npm run lint`: sem erros.
- `npm run demo`: termina com `DEMO OK`.
- Os 80 arquivos de teste do app que importam ou leem os arquivos mudados (mais os que varrem as telas com `readdirSync`) e `apps/cli/test/changelog.test.js`, cada um sozinho: todos passam. A suíte completa roda na CI do GitHub.
- Cada arquivo rodado sozinho:
  - `node apps/app/test/mediaAvatar.test.js`: 57/57 testes, 751/751 asserções (antes 51 testes). Novos: (a) só 404 do começo ao fim: não anotada depois da primeira falha nem no meio da escada, anotada quando a última tentativa falha; (b) escada terminada em 502, em erro de rede ou com 404 seguido de 502 na última tentativa não é anotada, e um SHA-256 diferente nunca é tentado de novo nem anotado; (c) anotada, e um carregamento bem-sucedido depois tira a anotação; (d) o último 404 chega depois de o `Avatar` sair da tela e a foto fica anotada; (e) um componente com `useAvatarMissing`, rodado com os efeitos, pede nova renderização quando a foto é anotada e quando a anotação sai, e para de pedir depois de desmontado; e `useAvatarMissing` só responde para chave e foto válidas.
  - `node apps/app/test/mediaCache.test.js`: 33/33 (antes 31).
  - `node apps/app/test/profileSave.test.js`: 17/17, 101/101 asserções (antes 15). Novo: `Perfil.js` chama `useAvatarMissing(` e `photoGoneNote(`, mostra o aviso dentro de `<Notice>` entre os botões e a ajuda, e não repete a frase.
  - `node apps/app/test/help.test.js`: 16/16.
  - `node apps/app/test/a11yDiarioPerfil.test.js`: 3/3.
  - `node apps/app/test/uiKit.test.js`: 32/32.
  - `node apps/app/test/platformGate.test.js`: 7/7.
- Regressão: com a chamada `missingAvatars.note(key)` removida do `Avatar.js`, `mediaAvatar.test.js` falha em "Avatar: a photo still answering 404 after the whole ladder is noted as missing" (`noted once the last attempt failed`, actual false, expected true) e em "Avatar: a later successful load of a noted photo clears it". Com a chamada de volta, todos passam.
- Regressão da ordem: com o `if (!alive) return` de volta antes da anotação, (d) falha (`noted though the mount is gone`, actual false, expected true; 56/57). Restaurado, 57/57.
- Regressão da assinatura: com `missingAvatars.subscribe` tirado de `useAvatarMissing`, (e) falha em `a note asks for a render` e `a clear asks for a render` (56/57). Restaurado, 57/57.

## Não conferido

- Limite: quando o aparelho ainda tem uma cópia local da própria foto (na memória ou o arquivo guardado), o `Avatar` desenha essa cópia e não busca nada, então o aviso não aparece nesse aparelho; e um carregamento posterior da cópia guardada tira uma anotação feita antes. O aviso só aparece onde não há cópia local.
- Limite: uma foto que volta a existir depois de a escada terminar continua anotada até um `Avatar` dela carregar de novo; ao abrir Editar perfil, o aviso pode aparecer por cerca de 2 s, até o `Avatar` da folha carregar a foto e tirar a anotação.
- Nada foi conferido em aparelho (Android, iOS, web ou PWA): o build de debug não entra com passkey numa instalação de produção, e o aviso só aparece numa conta hospedada cuja foto responde 404. Passos manuais:
  1. Num navegador com os dados do site apagados (ou num aparelho ou navegador novo), entrar numa conta hospedada cuja própria foto responde 404 (a cópia enviada não está mais na instalação), abrir uma tela que mostra a própria foto, como o cabeçalho do perfil, e esperar cerca de dois minutos com ela na tela.
  2. Abrir Editar perfil: o aviso "Sua foto não está mais disponível." aparece abaixo dos botões da foto, numa linha própria, antes da linha com a ajuda.
  3. Escolher uma foto nova e salvar: o aviso some.
- O aviso depende de a escada ter terminado nesta execução do app: depois de reabrir o app, ele só volta quando a foto falhar de novo por toda a escada.

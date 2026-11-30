# Limite dos bytes de mídia sem referência (branch docs/media-orphan-bound)

Fecha a #129 pela alternativa do próprio critério ("há limite e coleta documentados"): o limite fica documentado, com o motivo de não haver coleta; os bytes não são coletados. Muda só `docs/protocol.md`, `docs/rpc.md`, `docs/app.md` e dois testes. Nenhum código, formato de registro, mensagem ou método do RPC muda. Nada muda nos Termos.

- **O limite.** Os blocos de um envio cuja publicação falhou contam como qualquer outro bloco. No aparelho, `appendMediaBlocks` compara o tamanho inteiro do núcleo com 8192 blocos e 256 MiB, e nada reenvia sozinho (o portão recusando a declaração não grava nada, um novo Publicar envia só os itens ainda sem descritor, a cópia reduzida da capa tenta cada publicação uma vez por aparelho). O escritor de Páginas do serviço de conta recusa além dos mesmos limites (`limite`). No semeador, no máximo 4 núcleos vinculados por diário, cada um derrubado (`quota`) ao passar a cota, e o orçamento de armazenamento cobra o núcleo inteiro da cota do diário: no máximo cerca de 1 GiB por diário por vez, dentro do `memberCap` dele. Um núcleo derrubado sai da cota do diário na hora, mas fica no disco (contado no total do semeador) até o fim da limpeza, então nesse intervalo um quinto núcleo do diário pode estar no disco.
- **Sem coleta.** A regra de leitura já liberaria um intervalo desses se uma lápide efetiva o listasse (`deletedRanges` devolve todo intervalo listado num núcleo declarado que nenhum registro vivo mostra), mas a regra de escrita só põe na lápide os descritores do próprio alvo, e nenhum escritor emite lápide para o envio de uma publicação que falhou ou de um rascunho descartado. Limpar só no aparelho não chega à cópia do semeador.
- **Troca de núcleo no `docs/app.md`.** Três trechos ainda diziam que o núcleo cheio não é trocado; desde a #940 o aparelho abre outro enquanto o diário tem menos de 4 núcleos, e só então o envio falha.
- **Correção de texto.** A limitação dizia "no máximo 4 x 256 MiB ao longo da vida do diário"; um aparelho novo ainda declara um quinto núcleo (e derruba o mais antigo), então o texto passa a dizer "4 x 256 MiB por vez num semeador", mais um núcleo derrubado até o fim da limpeza.

Como verificar, a partir da raiz:

- `node packages/core/test/seeder-media.test.js`: o teste novo confere que os blocos órfãos não ficam vivos nem apagados, continuam servidos, entram na cota do diário (`memberUse` sobe 5 + 128 bytes com um bloco órfão de 5 bytes) e, ao passar `maxMediaBlocks`, derrubam o núcleo inteiro com `quota`, sem derrubar o diário. Com a cobrança do crescimento desligada em `seeder.js` (a linha `this._storage.set(key, diary, coreCharge(core))` de `checkQuota`), o teste falha por tempo esgotado em "órfão cobrado da cota do diário".
- `node packages/web-member/test/session-media.test.js`: o teste novo envia uma foto, faz o `post.create` falhar e confere que o envio seguinte começa depois dos blocos órfãos, que continuam no núcleo.
- `npm run lint` e `npm run demo`; a suíte inteira roda na CI do GitHub.

Limites:

- Os bytes órfãos continuam públicos: quem souber o intervalo pode lê-los no semeador enquanto o núcleo estiver vinculado.
- Sem conferência em aparelho: nada muda no app nem no nó.

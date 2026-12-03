# Semeador mantém núcleos de mídia ainda usados

Branch `fix/seeder-keep-referenced-media`. O semeador (`packages/core/lib/seeder.js`) liga os 4 núcleos de mídia declarados mais recentes de um diário (`MAX_MEDIA_CORES`) e mais até 4 núcleos declarados mais antigos (`MAX_MEDIA_KEPT`) que algum registro vivo do diário ainda mostra (foto ou `preview.image` de publicação, foto de perfil, `post-cover`, `post-thumbs` de publicação viva, anúncio e `listing-edit` de anúncio vivo), no máximo 8 por diário (`MAX_MEDIA_BOUND`; `MEDIA_TRACK_MAX` = 12). A seleção está em `keptMediaCores` (`packages/core/lib/media.js`). O núcleo da foto da versão mais nova que sobrevive do perfil vem primeiro; apagar uma versão devolve a vez. Os mantidos só são decididos quando a varredura alcançou o fim e o diário não é irregular; antes disso os núcleos ligados ficam retidos (no máximo 4). Esconder uma publicação em execução refaz o fim da passagem. Sob pressão de espaço ou de vagas os mantidos saem primeiro (`storage-full`), o da foto de perfil por último. Publicação apagada ou escondida não conta; publicações de grupo e momentos não mudam. O limite do escritor (`MAX_MEDIA_CORES` = 4) continua o mesmo.

## Conferido

- `npm run lint`: sem erros.
- `npm run demo`: termina com `DEMO OK`.
- Cada arquivo rodado sozinho, testes/asserções (antes = testes em `origin/main`):
  - `node packages/core/test/media.test.js`: 12/12, 132/132 (antes 6).
  - `node packages/core/test/seeder-media.test.js`: 23/23, 190/190 (antes 11).
  - `node packages/core/test/seeder-delete.test.js`: 43/43, 348/348 (antes 41).
  - `node packages/core/test/seeder-storage-budget.test.js`: 22/22, 235/235 (antes 14).
  - `node packages/core/test/storage-budget.test.js`: 19/19, 139/139 (antes 19).
  - `node packages/core/test/blocklist-seeder-media.test.js`: 7/7, 93/93 (antes 7).
  - `node packages/core/test/seeder-post-public.test.js`: 12/12, 157/157 (antes 12).
  - `node apps/cli/test/seeder-index.test.js`: 56/56, 9102/9102 (antes 56).
- Mais 37 arquivos que exercitam o semeador (todos os `packages/core/test/seeder*.test.js`, os de apagamento e de mídia do `packages/web-member`, os do `apps/cli` que montam o semeador à mão, `readme-help`, `changelog` e `cli`), cada um sozinho: todos passam. A suíte completa roda na CI do GitHub.
- Regressão 1: com `entry.kept` forçado a `[]` onde é decidido no fim de `_runScan`, `seeder-media.test.js` falha por "tempo esgotado: mídia K0 baixada" (o núcleo mantido nunca é baixado, saída com erro). Restaurado, passa.
- Regressão 2: com o modo indeciso de `_mediaWanted` sem acrescentar nada além do conjunto mais recente, `seeder-media.test.js` falha em "an undecided diary holds its bound older cores; a decided one with nothing kept drops them" e em "a core pushed out of the latest set while a hole hides the post showing it is held, and kept once the post is read". Restaurado, passa.
- Regressão 3: com `keptMediaCores` ignorando `first` (a foto de perfil vem primeiro), `seeder-media.test.js` falha por "tempo esgotado: media-rejected d3fe40ed unbound" (o núcleo da foto de perfil no mais antigo é solto em vez de ficar). Restaurado, passa.
- Regressões da pressão de espaço (`seeder-storage-budget.test.js`, registradas em rodadas anteriores), pelo nome do teste: "a latest core growing past the share sheds the kept core, never the member, and the kept core is not fetched again in this serve"; "a new declaration past the share sheds the oldest kept core and is admitted" (também no ponto da reserva: com o corte revertido ali, K5 responde `storage-full`); "under share pressure the avatar core is the last extra to go". Cada uma falha sem a correção correspondente e passa com ela.
- Regressões da rodada de correção: um perfil apagado devolve a vez da foto à versão que sobrevive (`not ok 2` "the surviving profile names the avatar core" e `not ok 3` "the deleted version is forgotten"); uma publicação escondida em execução refaz a decisão dos mantidos sem o diário crescer. Falham sem a correção, passam com ela.
- Regressão 4 (segunda rodada de correção): com o corte de vaga antes da busca de volta em `_admitMedia`, `seeder-storage-budget.test.js` falha em "a latest core whose admission fails over a full media table sheds no kept core" (asserções "b's kept core was not shed" e "b's kept core stays bound and served"). Agora nada de outro diário sai antes de o núcleo novo ser servido. Restaurado, passa.
- Regressão 5 (segunda rodada de correção): com `_extraMedia` de volta à ordem só por seq da ligação, `seeder-storage-budget.test.js` falha em "a core that just left the latest set gives its media slot to the new latest core" (asserção "K4 is admitted": `media-rejected`, `media-full`). Restaurado, passa.
- Regressão 6 (terceira rodada de correção): com `_mediaSlot` sem a folga acima do teto (`return over < 0`), `seeder-storage-budget.test.js` falha em "a latest core takes the media slot of another diary's kept core" por "tempo esgotado: media admitted 18a63a0d" (o núcleo de b nunca entra, saída com erro). Restaurado, 22/22.
- Regressão 7 (terceira rodada de correção): com o corte da memória de recusas de volta só para diário decidido, `seeder-media.test.js` falha em "an irregular diary that keeps declaring cores refused by their header keeps a bounded refused memo" (`not ok 3 - the memo stays bounded: 10`; 22/23). Restaurado, 23/23.
- Regressão 8 (terceira rodada de correção): sem a saída do núcleo que virou só mantido durante a abertura, `seeder-storage-budget.test.js` falha em "a core that is only kept once served over the cap goes itself, never another diary's kept core" por "tempo esgotado: media media-full 6140dba2" (o núcleo mantido do outro diário sai no lugar, saída com erro). Restaurado, 22/22.
- `seeder.js`, `media.js` e `protocol.md` voltaram idênticos às cópias de segurança depois de cada reversão (`cmp` sem diferença).

## Não conferido

- Nada foi conferido num semeador de verdade (nenhuma implantação) nem em aparelho.
- Núcleos apagados antes desta mudança não voltam sozinhos: só se algum par ainda os tiver.
- Limite: um buraco antes da declaração de um núcleo mantido, numa primeira passagem, o derruba (como já acontecia com os núcleos mais recentes).
- Limite: enquanto indeciso, passados 4 núcleos retidos, ficam primeiro os que um registro lido até então mostra; um núcleo cujo único registro vivo está depois de um buraco pode ser solto e volta de um par quando a varredura alcança o fim.
- Limite: a memória de tempo esgotado dura uma passagem de serviço (uma busca de 15 s por serviço para um núcleo que ninguém tem).
- Limite: a vez da foto de perfil se perde quando as 8 versões lembradas do perfil são apagadas; uma versão trazida de volta ao apagar sua lápide só retoma a vez no próximo serviço.
- Limite: a ordem do "mais antigo" entre diários compara o seq de cada diário; `_extrasCharge` pode subestimar (solta menos, nunca mais).
- Limite: uma tentativa que falha nunca tira extra de outro diário, que só sai depois que o núcleo novo é servido. Os extras do próprio diário podem sair antes, na reserva da parte, logo depois da busca: uma falha depois disso (gravação, abertura, garfo, cota ou núcleo que deixou de ser querido) já os tirou. Numa corrida rara, se os extras saíram nesse meio tempo, o núcleo recém-admitido é que sai, com `media-full`; o mesmo vale para um núcleo que saiu dos mais recentes durante a abertura (só mantido, nunca passa do teto).
- Limite: enquanto o diário está indeciso, a memória de recusas guarda só os núcleos mais recentes e os que as contagens lidas até então manteriam (no máximo 8); um núcleo fora disso pode ser buscado mais uma vez depois da decisão.
- Limite: antes da primeira varredura depois de um reinício o núcleo da foto de perfil é desconhecido, então um início acima do orçamento ou da parte de um membro (por exemplo, depois de baixar `VARANDA_STORAGE_BYTES`) solta extras só por tamanho ou por idade e pode levar o núcleo da foto de perfil, que costuma ser o mais antigo. Ele fica recusado pelo resto do serviço e, como foi apagado, só volta se algum par ainda o tiver.
- Limite: acima do orçamento ou na falta de vagas, as fotos de perfil de todos os diários ficam depois de todos os outros extras; quando os outros não bastam, saem também extras menores que não precisariam sair.
- Limite: no ponto de vagas, vagas cheias mais extras e nenhum espaço respondem `storage-full` (antes `media-full`); não há aviso `storage-member-over` quando só os extras resolvem um membro.
- Limite: o piso por membro (`full`) ainda conta 4 núcleos: em orçamentos abaixo de cerca de 35 GiB os núcleos mantidos só entram enquanto a parte tem espaço.

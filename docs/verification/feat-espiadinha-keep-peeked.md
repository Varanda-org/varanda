# A Espiadinha reabre rápido quando nada mudou

Branch `feat/espiadinha-keep-peeked`. Antes, cada abertura do app refazia a primeira `peek.read`: conexão nova, descoberta e cerca de 48 diários, cerca de 6 idas e voltas cada, cerca de 4,8 s no Android, e nesse intervalo as publicações na tela ficavam sem contagem, sem coração e sem abrir. Nada passava de um retrato de 5 minutos na memória. Agora o nó guarda uma entrada `peekKept` (arquivo no app nativo, IndexedDB na web) com os registros verificados de até 64 diários espiados, no máximo 4 MiB e 7 dias, lida e gravada só com a identidade aberta. Um diário é reaproveitado sem pedido de bloco só quando a dica de comprimento da descoberta é igual ao comprimento verificado guardado. Qualquer outra dica busca como antes, e uma janela posterior ainda confere o histórico com o hash da árvore guardado. Seguir, bloquear, diários e publicações ocultos e emissor revogado continuam valendo em toda leitura. A cópia não é compartilhada nem anunciada. Ela é apagada ao trancar e ao Sair (as duas escolhas de manter a mídia), no Recomeçar, em qualquer bloqueio feito aqui (`block.set` ligado) ou que chega de outro aparelho (`seen.merge`), e uma troca de conta ou de instalação não a reaproveita (presa ao dono e à associação). Uma entrada vencida é apagada no início da sessão, mesmo com a sessão trancada. Só o tempo de blocos por diário sai: o tempo de conexão e o de candidatos continuam. A linha lenta de `peek.read` ganha `reusados N` quando N passa de 0, sem chaves. Os Termos e a Política de Privacidade, versão 117, descrevem a cópia.

## Conferido

- `packages/web-member/test/peek-kept.test.js`: ida e volta, toda recusa, corte determinístico por quantidade e por bytes, e `reusable` recusa qualquer outra dica.
- `packages/web-member/test/peek-kept-read.test.js`: um segundo espião no mesmo armazenamento não pede bloco dos diários que não mudaram e devolve os mesmos itens; um diário que cresceu é buscado de novo; diários bloqueados, ocultos ou de emissor revogado não aparecem; `forgetKept` deixa a entrada nula e uma leitura em andamento não grava nada; com a identidade trancada, não lê nem grava; outro dono ou outra associação, entrada corrompida, vencida ou uma leitura que lança é ignorada e a entrada é apagada; uma gravação que falha não faz a leitura falhar; uma janela posterior ainda é aceita; `sweepKept` apaga uma entrada vencida com a sessão trancada.
- `packages/web-member/test/peek-kept-read.test.js`, casos de proteção: uma entrada com um diário bloqueado ou uma publicação oculta pela associação (também por uma edição, texto alternativo ou miniatura que aponta para ela) é apagada inteira na leitura seguinte; quando o próprio diário precisa ser buscado, nenhum diário guardado da mesma lista é reusado; um `block.set` durante a leitura de moderação não deixa a leitura gravar depois do apagamento; uma leitura abortada durante a primeira carga não impede a limpeza nas seguintes.
- `packages/web-member/test/peek-kept-session.test.js`: trancar com os dois valores de `keepMedia`, Sair, Recomeçar, `block.set` ligado e um `seen.merge` que muda os bloqueios deixam `peekKept` nulo; uma entrada vencida é apagada no início, com a sessão trancada; retomar com a mesma chave a mantém; `block.set` desligado a mantém.
- Termos: `apps/app/test/legal.test.js` (o teste da versão 117 e o digest) e `apps/site/test/legal.test.js` (as páginas no disco são o render do texto do app).

## Não conferido

Nada deste PR rodou em aparelho.

Android, build de debug:

1. Abra a Espiadinha e deixe a lista carregar.
2. Feche o app e reabra, sem nada ter mudado.
3. Compare a linha lenta de `peek.read` (`conexão`, `candidatos`, `blocos`, `reusados`) da primeira abertura com a da reabertura. `blocos` deve cair e `reusados` deve ficar cerca do número de diários. O tempo de conexão e o de candidatos continuam.
4. Tranque o app, destrave e abra a Espiadinha de novo. A abertura seguinte busca os diários de novo: a linha não traz `reusados`, que só aparece acima de 0.

O mesmo roteiro no simulador iOS e no PWA da web.

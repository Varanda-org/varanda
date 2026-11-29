# Fotos seguram nos dados móveis (issue #80)

Automático: `apps/app/test/mediaNetworkHold.test.js` (`mediaHeld`, `ownMedia`, `heldError`, `createTapAllow` com `clear`, texto do quadro, e a ligação em `MediaView`: portão lido quando a busca começa, toque libera a miniatura e o tamanho cheio, toques esquecidos ao bloquear ou sair), `help.test.js`.

Não conferido em aparelho (a conferir no Android e no iOS, build de debug):
1. Dados móveis, chave ligada: em A Rua, foto de outra pessoa que nunca foi vista mostra "Toque para carregar"; nenhuma requisição `/media` sai antes do toque.
2. Tocar no quadro carrega a foto, mesmo com outras fotos na fila; se a miniatura falhar, o tamanho cheio carrega sem outro toque; rolar para longe e voltar não pede outro toque.
3. Foto já vista (cache ou cópia guardada) aparece sem toque; foto própria aparece sem toque; foto em largura total cuja miniatura já foi vista mostra a miniatura, e o toque abre a tela cheia.
4. Tocar numa foto carregada abre a tela cheia, que carrega a foto grande sem outro toque; ao fechar, o quadro do feed (e outro quadro da mesma foto, como uma citação ou o Mural) mostra a foto carregada.
5. Vídeo: o pôster fica como quadro suave com o botão de tocar; tocar toca o vídeo. Capas de player e prévias de link também ficam como quadro suave, e o toque continua abrindo o link ou o player.
6. Voltar ao Wi-Fi carrega os quadros que esperavam; desligar a chave também.
7. Bloquear o app ou sair da conta e entrar de novo: as fotos tocadas antes voltam a pedir toque.
8. Web e PWA: nada muda (o navegador não distingue dados móveis).
Limites: avatares, mídia das conversas e a tarefa de segundo plano (#48) não seguem a chave; puxar para atualizar libera a sincronização, não as fotos; uma foto que já começou a baixar antes da troca para dados móveis termina.

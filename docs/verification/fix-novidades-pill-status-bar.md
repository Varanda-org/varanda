# fix/novidades-pill-status-bar

- Causa: com a barra do perfil escondida (lista no topo), Diário e Membro passavam `newItemsTop` indefinido, e o `NewItemsPill` caía em `top: 8`, dentro da barra de status, onde o sistema fica com o toque. A Rua já somava `insets.top`.
- Teste: `node apps/app/test/profileBar.test.js` passa, com os dois casos novos de `newItemsPillTop` (barra escondida: `insets.top + 8`; barra visível: abaixo da barra e das abas fixadas, como antes).
- Limite: no Diário, com a barra escondida, a pílula (44 pt) cobre os 12 pt de cima dos botões redondos da faixa (Ajuda e, num celular estreito, Ajustes), como já acontecia na web, onde não há recuo. Os botões continuam tocáveis abaixo disso.
- `npm run lint` e `npm run demo` passam. A suíte roda na CI do GitHub.
- Não conferido em aparelho (emulador/simulador): falta abrir o próprio perfil no Android e no iOS com publicações novas pendentes e tocar no "ver novidades", que deve ficar logo abaixo do relógio.

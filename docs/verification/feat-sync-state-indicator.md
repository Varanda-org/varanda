# Estado da sincronização na nota das abas

Branch `feat/sync-state-indicator` (issue #48, parte "indicador de estado"). A regra está em `apps/app/src/syncState.js`; a nota, em `apps/app/src/ui/SyncNote.js`, montada uma vez na pilha de notas embaixo da barra das abas (`apps/app/App.js`).

## Conferido

- `node apps/app/test/syncState.test.js`: a dobra do rastro (rajada pelo horário dos próprios sinais, ligação só com a rodada contínua, o par e o mesmo `runId`), a hora da última sincronização (marcada quando a ligação termina em silêncio, mantida quando termina no meio de um recebimento, inclusive quando a conexão com o nó fecha e zera os sinais), a ordem dos estados, a pausa só onde o aparelho distingue a conexão (`canTellMetered`) e só depois que a rodada contínua termina (a parada pedida pela pausa pode atrasar ou falhar), a nota "Sincronizando…" só depois de 3 s de recebimento e a ajuda com hoje, ontem, outro dia, nenhuma e um horário fora do intervalo.
- `node apps/app/test/syncNote.test.js`: a nota pausada (texto, ícone, botão (i), anúncio educado e sem alerta), nada com a pausa num aparelho que não distingue a conexão, "Sincronizando…" só depois de 3 s, nada desligado, sem rede ou em dia, o recuo do Diário, e no `App.js` uma só montagem depois da `PushNote`, com `held` no `autoSync`.
- `node apps/app/test/noteBar.test.js`: o espaço `trailing` fica depois do texto e antes do fechar, e não acrescenta nada sem ele.
- Sem mudança nas expectativas: `storageFullNote`, `push-shell`, `pwa`, `ruaChrome`, `platformGate`, `help` e `dayClock` (o `useDayWake` agora exportado também acorda a nota à meia-noite e na volta do app).
- `node apps/app/test/replyBar.test.js`: o trecho de `ui/index.js` que o teste executa agora tem o `useDayWake` exportado, e o teste tira todo `export` do trecho, não só o primeiro.
- Os outros 91 arquivos de teste do app que leem `ui/index.js`, `NoteBar`, `OfflineNote`, `node.js` ou `App.js` passam sem mudança.
- Os testes novos do espaço `trailing`, da conexão fechada no meio de um recebimento e da rodada contínua ainda ligada com a pausa falham sem a correção (conferido tirando a correção e rodando de novo).
- `npm run lint` e `npm run demo` ("DEMO OK"). A suíte completa roda na CI do GitHub do PR (Node 20 e 24).

## Não conferido

Nada foi conferido no emulador Android, no simulador iOS, na web nem no PWA. Para conferir:

1. Android e iOS, com "Sincronizar só no Wi-Fi" ligada e dados móveis: "Sincronização pausada nos dados móveis" aparece embaixo da barra das abas (no Diário, embaixo da área segura); o (i) abre "Sincronização pausada" com a hora da última sincronização; puxar para atualizar tira a nota até a conexão mudar; de volta ao Wi-Fi, a nota some.
2. Abrir o app com muitas publicações para receber: "Sincronizando…" aparece depois de 3 s de recebimento contínuo e some 2 s depois do último. A nota fica no fluxo da tela, então o conteúdo embaixo desce e sobe junto.
3. Uma publicação nova que chega sozinha não mostra a nota.
4. Web: a nota pausada nunca aparece (`canTellMetered` é falso).
5. TalkBack e VoiceOver anunciam a nota sem "alerta".

Fica de fora: a nota não aparece nas telas empilhadas (perfil, conversa), e a hora da última sincronização não é guardada entre aberturas do app.

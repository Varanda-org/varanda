# Fotos da Espiadinha na reabertura (branch fix/espiadinha-reopen-photos)

Na reabertura, as linhas guardadas da Espiadinha mostram foto e avatar lidos do aparelho. A leitura vale depois que a lista de bloqueios guardada é lida ou `block.list` responde, e nunca para um autor bloqueado. Ela não depende do conjunto de seguidos. Gravar a foto no aparelho continua exigindo o `block.list` desta abertura e o conjunto de seguidos de A Rua. Uma foto vista antes dessa resposta fica na memória (no máximo 64 fotos, 4 MiB ao todo, 60 s cada) e é gravada quando a lista responde, depois de conferir de novo: o mesmo apagamento, sem bloqueio, sem seguir e sem revogação desde então. Ela some num apagamento, num bloqueio, numa revogação ou aos 60 s. A limpeza dos arquivos de quem deixou de ser seguido, quando a lista de seguidos de A Rua chega, não apaga as fotos da Espiadinha. Elas saem pelos 7 dias e pela regra de retenção das linhas guardadas.

## Testes

```sh
npm run lint
node apps/app/test/localCaches.test.js
node apps/app/test/mediaKeptLoad.test.js
node apps/app/test/peekKeep.test.js
node apps/app/test/peekKeepWeb.test.js
node apps/app/test/peekPhotosWeb.test.js
node apps/app/test/peekPhotoStore.test.js
node apps/app/test/espiadinhaSnapshot.test.js
node apps/app/test/platformGate.test.js
npm run demo
```

## No aparelho

Celular primeiro. Percorra os três passos no build de debug do Android, depois no simulador iOS, e só então na web e no PWA. Use uma conta pessoal numa instalação hospedada, com fotos na Espiadinha. As marcas de desenvolvimento pedem `EXPO_PUBLIC_VARANDA_PERF=1` e aparecem no console.

1. Abra a Espiadinha e espere as fotos. Feche o app por completo e reabra.
   Esperado: as fotos e os avatares das linhas guardadas aparecem na hora, sem espaço cinza. No console aparecem primeiro `rows-snapshot:espiadinha` e depois `rows-live:espiadinha`.
2. Em outro aparelho, bloqueie alguém que tenha linha com foto na página guardada. Reabra a Espiadinha neste aparelho.
   Esperado: a linha e a foto dessa pessoa não permanecem depois que `block.list` responde.
3. Toque em Sair e entre de novo.
   Esperado: nenhuma foto guardada da Espiadinha aparece antes da página nova.

## Termos

Os Termos foram conferidos e não mudam. Nada de novo é guardado e a retenção não muda.

## Não coberto

- O tempo de `peek.read` do nó, que fica para outro PR.
- Uma foto de alguém bloqueado em outro aparelho desde a última abertura pode aparecer por cerca de um segundo, até `block.list` responder.

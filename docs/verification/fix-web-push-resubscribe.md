# Inscrição de avisos perdida na web (branch fix/web-push-resubscribe)

Quando o navegador expira ou troca a inscrição, os avisos paravam até a pessoa religar em Ajustes. E todo navegador sem suporte mostrava o texto do iPhone.

## Renovação ao abrir o app

O service worker não consegue registrar uma inscrição: o registro é assinado pela chave do diário (`push.sign`), que só existe no nó desbloqueado. Por isso a comparação é feita na abertura do app, a alternativa prevista na #995, e não em `pushsubscriptionchange`.

`pushLost` (`apps/app/src/push-offer.js`) só deixa renovar quando:

- os avisos estavam ligados neste navegador para esta conta (`varanda-push-on` no `localStorage`, gravado quando navegador e serviço concordam que estão ligados, e apagado ao desligar, em Sair e em Recomeçar);
- a permissão já é `granted`, então o navegador não pergunta nada;
- o navegador respondeu que não há inscrição, ou o serviço respondeu que não a conhece. Uma leitura que falhou não conta.

Há no máximo uma tentativa por abertura do app, qualquer que seja o resultado, e nenhum pedido é repetido. Depois de uma falha ou de uma resposta incerta, a faixa "Ativar avisos" aparece como antes, sem mensagem de erro.

## Texto de navegador sem suporte

- iPhone e iPad: "No iPhone e no iPad, os avisos só funcionam com o Varanda na Tela de Início."
- Os demais: "Este navegador não recebe avisos. Abra o Varanda no navegador padrão do aparelho."

## Limites

- Os avisos só voltam quando a pessoa abre o app: até lá, os avisos do intervalo não chegam.
- O serviço guarda 4 navegadores por conta. Com um quinto, o mais antigo sai da lista; ao ser aberto, ele se registra de novo e tira outro.

## Como verificar

```sh
node apps/app/test/push-offer.test.js
node apps/app/test/push-state.test.js
node apps/app/test/push-switch.test.js
node apps/app/test/install-offer.test.js
```

Sem a chamada de renovação, ou sem apagar a marca em Sair, `push-offer.test.js` falha. Com um só texto de falta de suporte, `push-state.test.js` e `push-switch.test.js` falham.

Não conferido: entrega real de push, inscrição expirada num navegador real e os textos em cada navegador.

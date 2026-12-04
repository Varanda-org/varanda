### Corrigido

- Enviar uma mensagem não faz mais a lista pular. A rolagem até o fim é só sem animação e vai até o fim exato. Isso foi medido na conversa privada (Android, iOS e web) e no grupo (Android). No Android ainda aparece às vezes um quadro 38 px antes do fim, que dura até 64 ms (PR `fix/chat-send-scroll`, verificação em `docs/verification/fix-chat-send-scroll.md`).
- Carregar mensagens mais antigas com a vista perto do topo não puxa mais a tela para a primeira mensagem da página nova. Na conversa privada do Android, uma corrida da lista do React Native ainda pode perder a mensagem lida (PR `fix/chat-send-scroll`).

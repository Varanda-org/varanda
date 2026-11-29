### Corrigido

- Acessibilidade dos formulários (#154): um erro de validação é falado pelo leitor de tela quando aparece (o VoiceOver não lia o papel de alerta sozinho) e fica ligado ao campo, lido junto com ele (dica no iOS e no Android, `aria-describedby` e `aria-invalid` na web). Vale para Identidade (certificado e @nome), Feira (anunciar e editar), nome e descrição de comunidade e de grupo, @nome de Página, nova comunidade e novo tópico.
- Na web, Enter abre um link focado pelo teclado (#55, #427): os links do app não respondiam ao Enter.
- Na web, o avatar, o nome, o @nome, a data e as linhas "republicou", "comentou" e "seguir" de uma publicação têm a mesma área de toque de 44 pt do celular (#55).
- O cartão de link de uma publicação citada fica ao alcance do leitor de tela, como o player de música (#55, #388).

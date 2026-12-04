#!/usr/bin/env bash
# Implanta no servidor a versão atual de origin/main: atualiza o checkout,
# gera o app web, reconstrói e sobe o semeador e o Caddy (com o módulo de limite por cliente), confere a saúde e,
# se algo falhar, volta sozinho para a versão anterior (commit, imagem e www),
# sem reconstruir nada. Rode como root, da raiz do repositório ou não:
#   bash deploy/seeder/deploy.sh </dev/null       # implanta a ponta de main
#   printf '%s\n' <sha> | bash deploy/seeder/deploy.sh
# Com um SHA na entrada, só implanta se ele for exatamente a ponta de
# origin/main. Passo a passo no README, seção "Implantação automática pelo
# GitHub Actions".
#
# Modelo de confiança: a chave do GitHub Actions só consegue rodar este
# script (comando forçado no authorized_keys e sudoers sem argumentos), e
# este script só implanta a ponta de origin/main. Quem vazar a chave
# consegue, no máximo, reimplantar a mesma ponta. Quem controla o servidor de
# fato é quem faz merge em main: os compose, o Dockerfile e o build-web.sh
# vêm do checkout e rodam como root. A proteção real é a regra de main
# (revisão, code owners e os checks exigidos).
#
# Códigos de saída: 0 implantado; 1 falha (nada mudou, ou voltou para a
# versão anterior); 2 uso errado; 3 main já avançou além do SHA pedido (uma
# execução mais nova implanta).
set -Eeuo pipefail

# Caminho fixo: sob sudo ou com um ambiente estranho, os comandos são sempre
# os do sistema.
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
# Estas três variáveis vêm só do deploy/seeder/.env, que este script confere.
# O docker compose prefere uma variável exportada no shell de quem chamou ao
# valor do .env: sem o unset, um VARANDA_TRUSTED_PROXIES herdado (0.0.0.0/0)
# chegaria ao Caddy sem passar pela conferência. Nada abaixo as lê do ambiente
# (o build do app as recebe explicitamente, já conferidas).
unset VARANDA_TRUSTED_PROXIES VARANDA_MEDIA_ORIGIN VARANDA_CDN_SECRET
# Se a conexão SSH cair, a implantação segue até o fim (ou até a volta): um
# deploy pela metade é pior que um deploy sem ninguém olhando.
trap '' HUP PIPE

state=/var/lib/varanda-deploy
# Lock e registro dentro de $state (0700, root), nunca em /run/lock ou
# /var/log: lá outros usuários (ou o grupo syslog) criam arquivos, e um link
# simbólico ou FIFO plantado no nome seria aberto por root.
log_file="$state/deploy.log"
lock_file="$state/lock"
# Acima disto o registro vira .1 (só uma geração guardada).
log_max_bytes=5242880
sha_re='^[0-9a-f]{40}$'
# Minúsculas e sem ponto final: o semeador exige que https://<domínio> seja
# exatamente uma origem (originList em apps/cli/lib/cli.js) e não subiria.
domain_re='^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'
# A origem da Feira e a das páginas de publicação: https, minúsculas, sem
# caminho (PUBLIC_ORIGIN_RE em apps/cli/lib/seed-ws.js).
origem_re='^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[1-9][0-9]{0,4})?$'
# A chave pública da associação, servida pelo Caddy em /varanda.json. Qualquer
# caixa, como na CLI e no app (que normalizam para minúsculas); a sonda compara
# o corpo com o valor exato do .env, que é o que o Caddy serve.
assoc_re='^[0-9a-fA-F]{64}$'
# O Content-Type de /account/health: JSON, com ou sem parâmetros (charset).
json_type_re='^application/json( *;.*)?$'
# Um e-mail de moderador em VARANDA_MODERATOR_EMAILS (só a forma, sem espaço).
moderator_re='^[^[:space:],@]+@[^[:space:],@]+$'
# Os limites opcionais do serviço de conta: um inteiro positivo sem zero à
# esquerda, dentro da faixa NOME:mínimo:máximo abaixo. A faixa é a mesma de
# LIMIT_ENV em apps/cli/lib/commands/account.js (um teste compara as duas):
# um valor fora dela derrubaria o serviço só depois de trocar o contêiner.
limite_re='^[1-9][0-9]{0,7}$'
limites_conta='VARANDA_MAX_MEMBERS:1:4096 VARANDA_ACCOUNT_MAX_CONNECTIONS:1:4096 VARANDA_ACCOUNT_RATE:1:10000 VARANDA_ACCOUNT_BURST:1:100000 VARANDA_ACCOUNT_MAX_PENDING:1:100000 VARANDA_INVITES_PER_WEEK:1:100 VARANDA_INVITE_DROPS:1:1 VARANDA_FEIRA_INVITES_PER_WEEK:1:100'

root=''
www=''
domain=''
assoc=''
# A origem https do CDN que serve /media/* (VARANDA_MEDIA_ORIGIN, opcional).
# Vazio: sem CDN, /varanda.json sem a chave media e o build sem a variável.
media_origin=''
# Os CIDRs do CDN em que o Caddy confia para ler o endereço do cliente
# (VARANDA_TRUSTED_PROXIES, opcional), separados por espaço. Vazio: ninguém é
# de confiança.
trusted_proxies=''
# O segredo que um CDN sem intervalos fixos (o Bunny) manda no cabeçalho
# X-Varanda-Edge (VARANDA_CDN_SECRET, opcional): 64 hex minúsculos. Vazio:
# nenhum pedido é tratado como vindo do CDN. Nunca impresso.
cdn_secret=''
# As associações do app nativo (passkeys com rpId = o domínio) e a build da
# Google Play, conferidas em conferir_antes e gravadas em www por
# publicar_web. Vazio: arquivo ausente.
android_cert=''
ios_app_id=''
android_store_build=''
expected=''
target=''
previous=''
sem_registro=0
image_anterior=''
caddy_anterior=''
isolado=0
# O que a implantação já mexeu: a volta só desfaz o que mudou (uma falha no
# build não reinicia o semeador nem o Caddy).
www_trocado=0
imagem_trocada=0
servicos_trocados=0

# Abre uma conexão WebSocket de verdade, com o Origin de produção, usando o
# ws da própria CLI dentro da imagem do semeador (que confere o TLS). Os
# valores chegam como argumentos, nunca interpolados no código.
ws_script='
const [url, origin] = process.argv.slice(1);
const WebSocket = require("ws");
const ws = new WebSocket(url, { origin });
const timer = setTimeout(() => process.exit(1), 10000);
ws.on("open", () => { clearTimeout(timer); ws.terminate(); process.exit(0); });
ws.on("error", () => process.exit(1));
'

# Antes de isolar a saída: só a mensagem, direto para quem chamou.
morrer_cedo() {
  local code=$1
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

# Uma linha com data no registro e, se a conexão ainda existir, para quem
# chamou (fd 3). Escrever num SSH morto falha sem matar nada (|| true).
log() {
  local linha
  linha="$(date -u '+%Y-%m-%dT%H:%M:%SZ') $*"
  printf '%s\n' "$linha" || true
  if [ "$isolado" = 1 ]; then
    printf '%s\n' "$linha" >&3 2>/dev/null || true
  fi
}

compose() {
  docker compose -f deploy/seeder/compose.yaml -f deploy/seeder/compose.web.yaml "$@"
}

# O contêiner do serviço seeder, rodando ou parado. Por rótulo, para não
# pegar os avulsos de um docker compose run sem --rm (o compose ps -a os
# lista junto). O projeto é o name: de compose.yaml.
conteiner_semeador() {
  docker ps -a -q \
    --filter label=com.docker.compose.project=varanda-seeder \
    --filter label=com.docker.compose.service=seeder \
    --filter label=com.docker.compose.oneoff=False
}

# O contêiner do serviço web (o Caddy), do mesmo jeito e pelo mesmo motivo.
conteiner_caddy() {
  docker ps -a -q \
    --filter label=com.docker.compose.project=varanda-seeder \
    --filter label=com.docker.compose.service=web \
    --filter label=com.docker.compose.oneoff=False
}

# O Caddy só lê VARANDA_TRUSTED_PROXIES, VARANDA_MEDIA_ORIGIN e
# VARANDA_CDN_SECRET do ambiente com que o contêiner subiu, e um deploy do
# mesmo commit não sobe nada: esta função diz se o contêiner web que roda tem
# as três iguais às de deploy/seeder/.env (já conferido, em $trusted_proxies,
# $media_origin e $cdn_secret). Uma variável ausente no contêiner vale vazia.
# Sem contêiner, ou se o docker falha, diz que não (recria). O segredo só é
# comparado, nunca impresso.
web_com_env_atual() {
  local id atual
  id=$(conteiner_caddy | head -n 1) || return 1
  [ -n "$id" ] || return 1
  atual=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id") || return 1
  [ "$(printf '%s\n' "$atual" | sed -n 's/^VARANDA_TRUSTED_PROXIES=//p' | tail -n 1)" = "$trusted_proxies" ] &&
    [ "$(printf '%s\n' "$atual" | sed -n 's/^VARANDA_MEDIA_ORIGIN=//p' | tail -n 1)" = "$media_origin" ] &&
    [ "$(printf '%s\n' "$atual" | sed -n 's/^VARANDA_CDN_SECRET=//p' | tail -n 1)" = "$cdn_secret" ]
}

# Numa falha, quem chamou já viu as linhas de log(); a saída crua do build e
# do docker fica só no servidor, porque o log do GitHub Actions de um
# repositório público é público.
# shellcheck disable=SC2329 # chamada pelo trap EXIT.
ao_sair() {
  local rc=$?
  if [ "$isolado" = 1 ] && [ "$rc" = 1 ]; then
    printf '%s\n' "detalhes no servidor: $log_file" >&3 2>/dev/null || true
  fi
}

# ERR antes de qualquer mudança: só o snapshot foi gravado, o que está no ar
# continua igual. Numa subshell (uma substituição de comando) só sai: quem
# trata é o shell principal, quando a falha chega até ele.
# shellcheck disable=SC2329 # chamada pelo trap ERR.
erro_antes() {
  if [ "${BASH_SUBSHELL:-0}" -gt 0 ]; then
    exit 1
  fi
  trap - ERR
  log "falha antes de qualquer mudança (linha ${BASH_LINENO[0]:-?}); nada foi alterado"
  exit 1
}

preparar_estado() {
  (umask 077 && mkdir -p "$state")
  chmod 0700 "$state"
}

# Depois do lock: uma segunda execução esperando não gira o registro de
# quem está implantando.
preparar_registro() {
  if [ -f "$log_file" ] && [ "$(wc -c <"$log_file")" -gt "$log_max_bytes" ]; then
    mv -f "$log_file" "$log_file.1"
  fi
  (umask 077 && : >>"$log_file")
  chmod 0600 "$log_file"
}

# Toda a saída (a nossa, a do git, do build e do docker) vai para o registro;
# só log() escreve no SSH, pelo fd 3. Motivo: os filhos herdam o SIGPIPE
# ignorado, e um build escrevendo num SSH que caiu falharia com EPIPE no meio
# da implantação.
isolar_saida() {
  exec 3>&1
  exec >>"$log_file" 2>&1
  isolado=1
}

pegar_lock() {
  exec 9>"$lock_file"
  if flock -n 9; then
    return 0
  fi
  log 'esperando outra implantação terminar (até 600 s)'
  if ! flock -w 600 9; then
    log 'outra implantação em curso'
    exit 1
  fi
}

# Os dois caminhos usam o mesmo projeto do compose: um deploy por SSH num
# servidor que já atualiza por imagem reescreveria o checkout e trocaria os
# contêineres. O marcador é escrito pelo `update.sh install`.
recusar_pull() {
  if [ -e "$state/modo-pull" ]; then
    log 'este servidor atualiza por imagem (deploy/seeder/update.sh); para voltar ao deploy por SSH apague /var/lib/varanda-deploy/modo-pull'
    exit 1
  fi
}

# O SHA testado chega pela entrada padrão (nunca por argumento: o sudoers não
# aceita nenhum). Vazio quer dizer "implante a ponta" (o caminho manual).
ler_sha() {
  IFS= read -r -t 30 expected || true
  # Daqui em diante ninguém lê do SSH.
  exec 0</dev/null
  if [ -n "$expected" ] && ! [[ $expected =~ $sha_re ]]; then
    log 'uso: a entrada deve ser vazia ou um SHA de 40 dígitos hexadecimais'
    exit 2
  fi
}

# Só a ponta de origin/main é implantada. Um SHA que main já deixou para trás
# sai com 3 (a execução mais nova implanta); um que ainda não chegou ao fetch
# ganha algumas tentativas antes de falhar.
escolher_alvo() {
  local tentativa=0
  git fetch -q --prune origin main
  target=$(git rev-parse origin/main)
  if [ -z "$expected" ] || [ "$expected" = "$target" ]; then
    return 0
  fi
  while :; do
    if git merge-base --is-ancestor "$expected" "$target" 2>/dev/null; then
      log "obsoleto: origin/main já está em $target"
      exit 3
    fi
    if [ "$tentativa" -ge 5 ]; then
      log "origin/main ainda não contém $expected"
      exit 1
    fi
    tentativa=$((tentativa + 1))
    sleep 10
    git fetch -q --prune origin main
    target=$(git rev-parse origin/main)
    if [ "$expected" = "$target" ]; then
      return 0
    fi
  done
}

conferir_antes() {
  local env_file="$root/deploy/seeder/.env" triagem origem_feira origem_publicacao google_id google_secret moderators item itens=0 nome limite entrada min max faixa minimo maximo valor stats mods_lc stats_itens=0 saude saude_re proxies_ok oct hex itens_proxy ip prefixo esquerda direita grupos dois_pontos
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    log "alterações locais em $root: guarde ou descarte"
    exit 1
  fi
  # Uma árvore limpa ainda pode ter commits que não estão em origin/main; o
  # reset os deixaria só no reflog.
  if ! git merge-base --is-ancestor HEAD "$target"; then
    log "commits locais em $root que não estão em origin/main: guarde-os num branch"
    exit 1
  fi
  if [ ! -f "$env_file" ]; then
    log "falta deploy/seeder/.env (copie de .env.example e defina VARANDA_DOMAIN)"
    exit 1
  fi
  # As faixas das conferências abaixo ([a-z], [0-9]) seguem o locale: em
  # pt_BR.UTF-8 e en_US.UTF-8 o bash aceita nelas letras acentuadas e
  # algarismos de outras escritas, e um limite como ١٢ ainda passaria pelo
  # [ -lt ], que falha sem recusar. Em C, só os caracteres ASCII.
  local LC_ALL=C
  # Lido, nunca executado: só a última linha VARANDA_DOMAIN=, sem aspas.
  domain=$(sed -n 's/^VARANDA_DOMAIN=//p' "$env_file" | tail -n 1 | tr -d '\r"'"'")
  if ! [[ $domain =~ $domain_re ]]; then
    log 'VARANDA_DOMAIN ausente ou inválido em deploy/seeder/.env'
    exit 1
  fi
  # Do mesmo jeito: lida, nunca executada. Conferida antes de qualquer
  # mudança, para o compose up não falhar no meio da implantação.
  assoc=$(sed -n 's/^VARANDA_ASSOCIATION=//p' "$env_file" | tail -n 1 | tr -d '\r"'"'")
  if ! [[ $assoc =~ $assoc_re ]]; then
    log 'VARANDA_ASSOCIATION ausente ou inválida em deploy/seeder/.env'
    exit 1
  fi
  # O cliente OAuth do serviço de conta (compose.web.yaml exige os dois).
  # Lidos do mesmo jeito, só para ver se estão vazios: o valor nunca vai para
  # o registro nem para quem chamou (o segredo, em especial).
  google_id=$(sed -n 's/^VARANDA_GOOGLE_CLIENT_ID=//p' "$env_file" | tail -n 1 | tr -d '\r"'"'")
  if [ -z "$google_id" ]; then
    log 'VARANDA_GOOGLE_CLIENT_ID ausente em deploy/seeder/.env'
    exit 1
  fi
  google_secret=$(sed -n 's/^VARANDA_GOOGLE_CLIENT_SECRET=//p' "$env_file" | tail -n 1 | tr -d '\r"'"'")
  if [ -z "$google_secret" ]; then
    log 'VARANDA_GOOGLE_CLIENT_SECRET ausente em deploy/seeder/.env'
    exit 1
  fi
  # Moderadores: opcional (vazio deixa o painel desligado, e um .env sem a
  # linha continua implantando). Lida do mesmo jeito, nunca executada e nunca
  # impressa (são e-mails). Cada item precisa ter a forma a@b, sem espaço,
  # vírgula nem outro @, e são no máximo 32. Um comentário no fim da linha
  # (espaço e #) é descartado, como o Compose faz com um valor sem aspas.
  moderators=$(sed -n 's/^VARANDA_MODERATOR_EMAILS=//p' "$env_file" | tail -n 1 | tr -d '\r"'"'" |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$moderators" ]; then
    while IFS= read -r item; do
      item=${item#"${item%%[![:space:]]*}"}
      item=${item%"${item##*[![:space:]]}"}
      itens=$((itens + 1))
      if [ "$itens" -gt 32 ] || ! [[ $item =~ $moderator_re ]]; then
        log 'VARANDA_MODERATOR_EMAILS inválido em deploy/seeder/.env'
        exit 1
      fi
    done < <(printf '%s\n' "$moderators" | tr ',' '\n')
  fi
  # Estatísticas de uso: opcional (vazio desliga a aba, a amostragem e o
  # usage.json, e um .env sem a linha continua implantando). Lida do mesmo
  # jeito, nunca executada e nunca impressa (são e-mails). Cada item precisa
  # ter a forma a@b, são no máximo 32 e cada um precisa estar também em
  # VARANDA_MODERATOR_EMAILS (a aba fica dentro do painel de moderação), para
  # o erro aparecer aqui, antes de qualquer mudança, e não depois da troca.
  # A comparação ignora maiúsculas (o Google entrega o e-mail em minúsculas)
  # e usa tr, não ${x,,}: o bash 3.2 do macOS não tem essa expansão. Como nos
  # limites, espaço em volta do = é aceito (o Compose aplica a linha) e aspas
  # não são removidas: o Compose as repassa ao serviço, que recusaria o valor,
  # então um item entre aspas não casa com a lista e é recusado aqui.
  stats=$(sed -n 's/^[[:space:]]*VARANDA_STATS_EMAILS[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$stats" ]; then
    # Vírgulas nas pontas: ",item," só casa com um item inteiro da lista. A
    # lista de moderadores é relida aqui com a mesma regra (espaço em volta do
    # = aceito, aspas mantidas), para comparar com a linha que o Compose aplica.
    mods_lc=$(sed -n 's/^[[:space:]]*VARANDA_MODERATOR_EMAILS[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
      sed 's/[[:space:]]#.*$//')
    mods_lc=",$(printf '%s' "$mods_lc" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'),"
    while IFS= read -r item; do
      item=${item#"${item%%[![:space:]]*}"}
      item=${item%"${item##*[![:space:]]}"}
      item=$(printf '%s' "$item" | tr '[:upper:]' '[:lower:]')
      stats_itens=$((stats_itens + 1))
      if [ "$stats_itens" -gt 32 ] || ! [[ $item =~ $moderator_re ]] || [[ $mods_lc != *",$item,"* ]]; then
        log 'VARANDA_STATS_EMAILS inválido em deploy/seeder/.env'
        exit 1
      fi
    done < <(printf '%s\n' "$stats" | tr ',' '\n')
    # O endpoint de saúde do semeador, lido só com as estatísticas ligadas.
    # Vazio usa o padrão do compose (http://127.0.0.1:8788); um valor presente
    # precisa ficar no loopback, com porta válida, e nunca é impresso.
    saude=$(sed -n 's/^[[:space:]]*VARANDA_SEEDER_HEALTH[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
      sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
    saude_re='^http://(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})/?$'
    if [ -n "$saude" ] && { ! [[ $saude =~ $saude_re ]] || [ "${BASH_REMATCH[2]}" -gt 65535 ]; }; then
      log 'VARANDA_SEEDER_HEALTH inválido em deploy/seeder/.env'
      exit 1
    fi
  fi
  # Limites opcionais do serviço de conta: ausente ou vazio passa (valem os
  # padrões). Lidos do mesmo jeito, nunca executados e nunca impressos; um
  # valor presente precisa ser um inteiro positivo dentro da faixa que o
  # serviço aceita (a forma vem antes, então a comparação só vê inteiros).
  for entrada in $limites_conta; do
    nome=${entrada%%:*}
    min=${entrada#*:}
    max=${min#*:}
    min=${min%%:*}
    # Sem aspas: o Compose passa o texto entre aspas inteiro (comentário
    # incluído), então um valor entre aspas é recusado em vez de limpo aqui.
    limite=$(sed -n "s/^[[:space:]]*$nome[[:space:]]*=//p" "$env_file" | tail -n 1 | tr -d '\r' |
      sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
    if [ -n "$limite" ] && { ! [[ $limite =~ $limite_re ]] || [ "$limite" -lt "$min" ] || [ "$limite" -gt "$max" ]; }; then
      log "$nome inválido em deploy/seeder/.env"
      exit 1
    fi
    case $nome in
      VARANDA_INVITES_PER_WEEK) por_semana=$limite ;;
      VARANDA_INVITE_DROPS) sorteio=$limite ;;
      VARANDA_FEIRA_INVITES_PER_WEEK) feira_semana=$limite ;;
    esac
  done
  # Os convites de surpresa sem o número semanal derrubariam o serviço na
  # partida (readEnv em apps/cli/lib/commands/account.js).
  if [ -n "${sorteio:-}" ] && [ -z "${por_semana:-}" ]; then
    log "VARANDA_INVITE_DROPS exige VARANDA_INVITES_PER_WEEK em deploy/seeder/.env"
    exit 1
  fi
  # Os convites da Feira exigem os convites comuns e o segredo de triagem
  # (readEnv em apps/cli/lib/commands/account.js); sem eles o serviço cairia
  # na partida. O segredo só é lido aqui, nunca impresso.
  if [ -n "${feira_semana:-}" ]; then
    if [ -z "${por_semana:-}" ]; then
      log "VARANDA_FEIRA_INVITES_PER_WEEK exige VARANDA_INVITES_PER_WEEK em deploy/seeder/.env"
      exit 1
    fi
    triagem=$(sed -n 's/^[[:space:]]*VARANDA_TRIAGE_TOKEN[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
      sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
    if [ -z "$triagem" ]; then
      log "VARANDA_FEIRA_INVITES_PER_WEEK exige VARANDA_TRIAGE_TOKEN em deploy/seeder/.env"
      exit 1
    fi
  fi
  # A origem https das páginas públicas da Feira no semeador: opcional (vazio
  # desliga as rotas /f/*), e exatamente uma origem como VARANDA_DOMAIN.
  origem_feira=$(sed -n 's/^[[:space:]]*VARANDA_FEIRA_ORIGIN[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$origem_feira" ] && ! [[ $origem_feira =~ $origem_re ]]; then
    log "VARANDA_FEIRA_ORIGIN inválido em deploy/seeder/.env"
    exit 1
  fi
  # A origem das páginas públicas de publicação: mesma regra, opcional (vazio:
  # cada página redireciona para o app e /p/policy diz que estão desligadas)
  # e independente da origem da Feira.
  origem_publicacao=$(sed -n 's/^[[:space:]]*VARANDA_POSTS_ORIGIN[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$origem_publicacao" ] && ! [[ $origem_publicacao =~ $origem_re ]]; then
    log "VARANDA_POSTS_ORIGIN inválido em deploy/seeder/.env"
    exit 1
  fi
  # Só NOME=valor: o docker compose lê o .env com o próprio parser, que
  # também aceita "export NOME=valor" e "NOME: valor". A conferência abaixo
  # (sed) veria vazio, pularia as regras e o Caddy receberia o texto cru.
  for nome_cdn in VARANDA_MEDIA_ORIGIN VARANDA_TRUSTED_PROXIES VARANDA_CDN_SECRET; do
    if [ -n "$(grep -E "^[[:space:]]*(export[[:space:]]+)?$nome_cdn([^A-Za-z0-9_]|\$)" "$env_file" | grep -Ev "^[[:space:]]*$nome_cdn[[:space:]]*=")" ]; then
      log "$nome_cdn em deploy/seeder/.env fora do formato NOME=valor (sem export e sem ':'): o docker compose leria um valor que este script não confere"
      exit 1
    fi
  done
  # A origem https do CDN de /media/*: opcional (vazio desliga), e exatamente
  # uma origem, como as da Feira. O Caddy a põe no CSP e em /varanda.json, e o
  # build do app a grava no service worker (finish-web.js recusa outra forma).
  media_origin=$(sed -n 's/^[[:space:]]*VARANDA_MEDIA_ORIGIN[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$media_origin" ] && ! [[ $media_origin =~ $origem_re ]]; then
    log "VARANDA_MEDIA_ORIGIN inválido em deploy/seeder/.env"
    exit 1
  fi
  # Os CIDRs do CDN em que o Caddy confia para ler o endereço do cliente
  # (X-Forwarded-For): opcional (vazio: ninguém é de confiança), ou CIDRs IPv4
  # (prefixo de /8 a /32) e IPv6 (de /16 a /128) separados por um espaço.
  # Só os intervalos publicados do CDN cabem aqui: quem está num intervalo
  # confiável escolhe o próprio endereço, e um intervalo largo demais deixa
  # qualquer cliente fugir dos limites por endereço. Nada de private_ranges,
  # outra palavra ou chave: o valor entra no Caddyfile na hora de carregar.
  trusted_proxies=$(sed -n 's/^[[:space:]]*VARANDA_TRUSTED_PROXIES[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$trusted_proxies" ]; then
    proxies_ok=0
    if [[ $trusted_proxies =~ ^[0-9a-fA-F:./\ ]+$ ]] && [[ $trusted_proxies != *'  '* ]]; then
      proxies_ok=1
      oct='(0|[1-9][0-9]?|1[0-9][0-9]|2[0-4][0-9]|25[0-5])'
      hex='[0-9a-fA-F]{1,4}'
      read -r -a itens_proxy <<<"$trusted_proxies"
      for item in "${itens_proxy[@]}"; do
        ip=${item%/*}
        prefixo=${item##*/}
        if [[ $item != */* ]] || ! [[ $prefixo =~ ^(0|[1-9][0-9]{0,2})$ ]]; then
          proxies_ok=0
        elif [[ $ip =~ ^$oct(\.$oct){3}$ ]]; then
          if [ "$prefixo" -lt 8 ] || [ "$prefixo" -gt 32 ]; then
            proxies_ok=0
          fi
        elif [[ $ip =~ ^[0-9a-fA-F:]+$ ]]; then
          if [ "$prefixo" -lt 16 ] || [ "$prefixo" -gt 128 ]; then
            proxies_ok=0
          elif [[ $ip =~ ^$hex(:$hex){7}$ ]]; then
            :
          elif [[ $ip == *::* ]]; then
            # Uma só abreviação '::': até 7 grupos no total.
            esquerda=${ip%%::*}
            direita=${ip#*::}
            if [ -n "$esquerda" ] && ! [[ $esquerda =~ ^$hex(:$hex)*$ ]]; then
              proxies_ok=0
            elif [ -n "$direita" ] && ! [[ $direita =~ ^$hex(:$hex)*$ ]]; then
              proxies_ok=0
            else
              grupos=0
              if [ -n "$esquerda" ]; then
                dois_pontos=${esquerda//[^:]/}
                grupos=$((${#dois_pontos} + 1))
              fi
              if [ -n "$direita" ]; then
                dois_pontos=${direita//[^:]/}
                grupos=$((grupos + ${#dois_pontos} + 1))
              fi
              if [ "$grupos" -gt 7 ]; then
                proxies_ok=0
              fi
            fi
          else
            proxies_ok=0
          fi
        else
          proxies_ok=0
        fi
      done
    fi
    if [ "$proxies_ok" != 1 ]; then
      log "VARANDA_TRUSTED_PROXIES inválido em deploy/seeder/.env: só CIDRs IPv4 (/8 a /32) e IPv6 (/16 a /128), separados por um espaço"
      exit 1
    fi
  fi
  # O segredo do CDN (X-Varanda-Edge): opcional (vazio desliga), e exatamente
  # 64 dígitos hexadecimais minúsculos (openssl rand -hex 32). O valor nunca
  # vai para o registro, nem numa recusa: a mensagem só diz o formato.
  cdn_secret=$(sed -n 's/^[[:space:]]*VARANDA_CDN_SECRET[[:space:]]*=//p' "$env_file" | tail -n 1 | tr -d '\r' |
    sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
  if [ -n "$cdn_secret" ] && ! [[ $cdn_secret =~ ^[0-9a-f]{64}$ ]]; then
    log "VARANDA_CDN_SECRET inválido em deploy/seeder/.env: só 64 dígitos hexadecimais minúsculos (openssl rand -hex 32)"
    exit 1
  fi
  # Um CDN na frente de /media/* sem os CIDRs dele nem o segredo: todo pedido
  # chegaria com o endereço de um servidor do CDN, e os limites por endereço
  # (um por cliente) virariam um limite só para todos.
  if [ -n "$media_origin" ] && [ -z "$trusted_proxies" ] && [ -z "$cdn_secret" ]; then
    log "VARANDA_MEDIA_ORIGIN exige VARANDA_TRUSTED_PROXIES ou VARANDA_CDN_SECRET em deploy/seeder/.env: sem os CIDRs do CDN ou o segredo, todos os clientes de /media/* dividiriam um só limite por endereço"
    exit 1
  fi
  # Limites do semeador web: opcionais (ausente ou vazio usa o padrão do
  # semeador). Lidos do mesmo jeito, nunca executados e nunca impressos; um
  # valor presente precisa ser inteiro positivo canônico e estar na mesma
  # faixa que o semeador aceita (apps/cli/lib/cli.js, optionalEnvInteger): um
  # valor fora dela derrubaria o semeador só depois da troca, e a volta usa o
  # mesmo .env. A tabela é NOME:mínimo:máximo; o teste a compara com cli.js.
  for faixa in VARANDA_MAX_EXTERNAL:1:4096 VARANDA_MAX_SOCKETS:1:8192 \
    VARANDA_FRAME_MEMORY:8454144:1073741824 VARANDA_STORAGE_BYTES:1073741824:1125899906842624 \
    VARANDA_MEDIA_MAX_IN_FLIGHT:1:1024 VARANDA_MEDIA_RATE:1:100000 VARANDA_MEDIA_BURST:1:100000 \
    VARANDA_INDEX_MAX_IN_FLIGHT:1:1024 VARANDA_INDEX_RATE:1:100000 VARANDA_INDEX_BURST:1:100000; do
    IFS=: read -r limite minimo maximo <<<"$faixa"
    # Sem aspas: o Compose passa o texto entre aspas inteiro (comentário
    # incluído), então um valor entre aspas é recusado em vez de limpo aqui.
    valor=$(sed -n "s/^[[:space:]]*${limite}[[:space:]]*=//p" "$env_file" | tail -n 1 | tr -d '\r' |
      sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')
    [ -n "$valor" ] || continue
    # No máximo dezesseis dígitos: o inteiro de 64 bits do bash compara até
    # 9999999999999999 sem transbordar (VARANDA_STORAGE_BYTES chega a 1 PiB).
    if ! [[ $valor =~ ^[1-9][0-9]{0,15}$ ]] || [ "$valor" -lt "$minimo" ] || [ "$valor" -gt "$maximo" ]; then
      log "$limite inválido em deploy/seeder/.env"
      exit 1
    fi
    # O limite por endereço do Caddy em /media/* (480 a cada 10 s) passaria de
    # 25% do orçamento global do semeador (rate x 10 s) com um ritmo abaixo de
    # 192 por segundo: um só endereço poderia esgotá-lo. Só um aviso.
    if [ "$limite" = VARANDA_MEDIA_RATE ] && [ $((valor * 10)) -lt 1920 ]; then
      log "aviso: VARANDA_MEDIA_RATE=$valor deixa o limite por endereço de /media/* (480 a cada 10 s) acima de 25% do total do semeador"
    fi
  done
  # Associações do app nativo: opcionais, com as regras de well-known.sh
  # (as mesmas do build-web.sh). Conferidas aqui, antes de qualquer mudança.
  if ! ler_associacoes "$env_file"; then
    exit 1
  fi
}

# A versão no ar é a última implantada por este script. Um git pull manual
# move HEAD sem mudar o que roda, então HEAD é só o último recurso.
versao_anterior() {
  local registro="$state/implantado"
  if [ -s "$registro" ]; then
    previous=$(head -n 1 "$registro")
    if [[ $previous =~ $sha_re ]] && git cat-file -e "$previous^{commit}" 2>/dev/null; then
      return 0
    fi
    log "registro da versão em produção inválido em $registro"
    exit 1
  fi
  previous=$(git rev-parse HEAD)
  sem_registro=1
  log "sem registro da versão em produção; usando HEAD ($previous)"
}

# Tudo que a volta precisa é guardado e conferido antes de mudar qualquer
# coisa: nunca se restaura um snapshot pela metade.
guardar_snapshots() {
  local tmp="$state/www-anterior.tmp" cid
  # A imagem do contêiner do semeador, não a etiqueta: um docker compose build
  # sem reiniciar move varanda-seeder:local para uma imagem que nunca rodou.
  # Parado também serve: um semeador que caiu ainda é a versão anterior.
  cid=$(conteiner_semeador)
  case "$cid" in
    '')
      log 'não há contêiner do semeador: suba-o uma vez à mão (README)'
      exit 1
      ;;
    *[!0-9a-f]*)
      log "mais de um contêiner do serviço seeder: $(printf '%s' "$cid" | tr '\n' ' ')"
      exit 1
      ;;
  esac
  image_anterior=$(docker inspect -f '{{.Image}}' "$cid")
  if [ -z "$image_anterior" ]; then
    log 'não foi possível ler a imagem do semeador em execução'
    exit 1
  fi
  docker image tag "$image_anterior" varanda-seeder:anterior
  if [ "$(docker image inspect -f '{{.Id}}' varanda-seeder:anterior)" != "$image_anterior" ]; then
    log 'a cópia da imagem anterior não confere'
    exit 1
  fi

  # O Caddy, igual ao semeador: a imagem do contêiner, não a etiqueta
  # varanda-caddy:local (que o compose build move sem reiniciar nada).
  cid=$(conteiner_caddy)
  case "$cid" in
    '')
      log 'não há contêiner do Caddy: suba-o uma vez à mão (README)'
      exit 1
      ;;
    *[!0-9a-f]*)
      log "mais de um contêiner do serviço web: $(printf '%s' "$cid" | tr '\n' ' ')"
      exit 1
      ;;
  esac
  caddy_anterior=$(docker inspect -f '{{.Image}}' "$cid")
  if [ -z "$caddy_anterior" ]; then
    log 'não foi possível ler a imagem do Caddy em execução'
    exit 1
  fi
  docker image tag "$caddy_anterior" varanda-caddy:anterior
  if [ "$(docker image inspect -f '{{.Id}}' varanda-caddy:anterior)" != "$caddy_anterior" ]; then
    log 'a cópia da imagem anterior do Caddy não confere'
    exit 1
  fi

  if [ ! -f "$www/index.html" ] || [ ! -f "$www/varanda-node.js" ]; then
    log 'deploy/seeder/www sem o app publicado: rode build-web.sh uma vez à mão (README)'
    exit 1
  fi
  rm -rf "$tmp"
  mkdir -m 0700 "$tmp"
  cp -a "$www/." "$tmp/"
  if [ ! -f "$tmp/index.html" ] || [ ! -f "$tmp/varanda-node.js" ]; then
    log 'a cópia de deploy/seeder/www não confere'
    exit 1
  fi
  rm -rf "$state/www-anterior"
  mv "$tmp" "$state/www-anterior"
  log "snapshot: commit $previous, imagens $image_anterior e $caddy_anterior, www"
}

# Saúde do semeador pelo endpoint local: 200 só depois de seed ready.
aguardar_health() {
  local fim=$((SECONDS + 180)) code
  while [ "$SECONDS" -lt "$fim" ]; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 \
      http://127.0.0.1:8788/health || true)
    if [ "$code" = 200 ]; then
      return 0
    fi
    sleep 3
  done
  log 'o semeador não respondeu 200 em 127.0.0.1:8788/health em 180 s'
  return 1
}

# O Caddy responde o index.html (200) para qualquer caminho sem extensão, e
# um arquivo com extensão que falta é um 404 de verdade; mesmo assim um 200
# não prova nada: os bytes servidos precisam ser os de www. Sem --compressed
# o Caddy não comprime e a comparação é direta.
servido_igual() {
  local arquivo=$1 baixado="$state/sonda.tmp"
  rm -f "$baixado"
  if curl -fsS --connect-timeout 5 --max-time 10 -o "$baixado" "https://$domain/$2" \
    && cmp -s "$baixado" "$www/$arquivo"; then
    rm -f "$baixado"
    return 0
  fi
  rm -f "$baixado"
  return 1
}

# /varanda.json vem do Caddyfile, não de www. Pelo mesmo motivo, só um 200
# não basta (sem o handle, o fallback serviria index.html): o corpo precisa ser
# byte a byte o JSON com a associação de deploy/seeder/.env (e a origem do
# CDN, quando definida).
servido_json() {
  local baixado="$state/sonda.tmp" esperado="$state/sonda-esperado.tmp" media=''
  # Com VARANDA_MEDIA_ORIGIN o Caddyfile acrescenta "media" como última chave.
  # Um Caddyfile que não lê a variável (uma volta para um commit anterior)
  # segue servindo o corpo antigo.
  if [ -n "$media_origin" ] && grep -q 'VARANDA_MEDIA_ORIGIN' "$root/deploy/seeder/Caddyfile"; then
    media=$(printf ',"media":"%s"' "$media_origin")
  fi
  rm -f "$baixado" "$esperado"
  if printf '{"v":1,"association":"%s"%s}' "$assoc" "$media" >"$esperado" \
    && curl -fsS --connect-timeout 5 --max-time 10 -o "$baixado" "https://$domain/varanda.json" \
    && cmp -s "$baixado" "$esperado"; then
    rm -f "$baixado" "$esperado"
    return 0
  fi
  rm -f "$baixado" "$esperado"
  return 1
}

# O serviço de conta pelo domínio: prova o handle /account/* do Caddy e o
# contêiner account. O fallback do Caddy também responderia 200, então o corpo
# precisa ser exatamente {"status":"ok"} seguido de LF (o serviço termina todo
# corpo JSON com uma quebra de linha: apps/cli/lib/account/server.js, send) e
# o tipo, JSON. /account/health responde ok mesmo sem emissor configurado (a
# cerimônia vem depois do deploy). Só esta URL fixa, sem consulta: nenhum
# código do Google passa aqui.
servido_conta() {
  local baixado="$state/sonda.tmp" esperado="$state/sonda-esperado.tmp" tipo
  rm -f "$baixado" "$esperado"
  if printf '%s\n' '{"status":"ok"}' >"$esperado" \
    && tipo=$(curl -fsS --connect-timeout 5 --max-time 10 -o "$baixado" -w '%{content_type}' \
      "https://$domain/account/health") \
    && [[ $tipo =~ $json_type_re ]] \
    && cmp -s "$baixado" "$esperado"; then
    rm -f "$baixado" "$esperado"
    return 0
  fi
  rm -f "$baixado" "$esperado"
  return 1
}

# O painel de moderação pelo domínio, sem cookie e sem seguir redirecionamento:
# GET /account/mod/api/me precisa responder 401, JSON e exatamente
# {"error":"nao-autorizado"} mais LF (todo corpo JSON do serviço termina com
# LF, como em servido_conta). Passa com o painel desligado
# (VARANDA_MODERATOR_EMAILS vazio) e prova o handle /account/* do Caddy
# chegando às rotas de moderação, não ao fallback do app. Nunca pede
# /account/mod/login (iniciaria um fluxo OAuth) e nenhum cookie é enviado.
servido_moderacao() {
  local baixado="$state/sonda.tmp" esperado="$state/sonda-esperado.tmp" resposta
  rm -f "$baixado" "$esperado"
  if printf '%s\n' '{"error":"nao-autorizado"}' >"$esperado" \
    && resposta=$(curl -sS --connect-timeout 5 --max-time 10 -o "$baixado" \
      -w '%{http_code} %{content_type}' "https://$domain/account/mod/api/me") \
    && [[ $resposta =~ ^401\ (.*)$ ]] \
    && [[ ${BASH_REMATCH[1]} =~ $json_type_re ]] \
    && cmp -s "$baixado" "$esperado"; then
    rm -f "$baixado" "$esperado"
    return 0
  fi
  rm -f "$baixado" "$esperado"
  return 1
}

# O Caddyfile lido é o do checkout atual: depois que a volta faz o reset para
# um commit anterior ao /varanda.json (ou ao /account/*), a sonda dele não
# roda e a volta ainda passa na saúde. A primeira implantação com uma sonda
# nova roda o deploy.sh anterior (o bash já leu o arquivo inteiro antes do
# git reset), sem ela: essa primeira vez é conferida à mão, com curl.
# O mesmo vale para o sw.js e para o bundle com hash em /_expo/: a primeira
# implantação que traz estas sondas ainda roda o deploy.sh anterior, então
# elas só valem a partir da implantação seguinte, e essa primeira vez é
# conferida à mão, com curl. Uma volta para um www sem sw.js (ou sem bundle
# citado no index.html) ainda passa: a sonda só roda se o arquivo existe.
# O bundle prova que o Caddy serve o arquivo com hash, não o index.html.
# O version.json é comparado com a cópia de www, não com $target: uma volta
# para um www sem o arquivo, ou com o do commit anterior, ainda passa. Na
# implantação que o traz esta sonda não roda (o shell já carregou o deploy.sh
# anterior), mas o arquivo é publicado mesmo assim: o build-web.sh novo o
# grava no dist da cópia e o cp antigo o leva para www.
# A cópia do nó da versão (varanda-node-<versão>.js, a que a página carrega)
# sai da marca varanda-release do index.html de www, como o bundle: uma volta
# para um www sem a marca pula a sonda.
aguardar_web() {
  local fim=$((SECONDS + 60)) json=0 conta=0 moderacao=0 bundle versao
  if grep -q 'handle /varanda.json' "$root/deploy/seeder/Caddyfile"; then
    json=1
  fi
  if grep -q 'handle /account/\*' "$root/deploy/seeder/Caddyfile"; then
    conta=1
  fi
  # Uma volta para um commit sem as rotas de moderação (B2) pula a sonda.
  if grep -q '/account/mod/api/me' "$root/apps/cli/lib/account/mod-routes.js" 2>/dev/null; then
    moderacao=1
  fi
  bundle=$(grep -o '/_expo/static/js/web/index-[0-9a-f]*\.js' "$www/index.html" | head -n 1 || true)
  versao=$(versao_web "$www/index.html")
  while [ "$SECONDS" -lt "$fim" ]; do
    if servido_igual index.html '' && servido_igual varanda-node.js varanda-node.js \
      && { [ "$json" = 0 ] || servido_json; } \
      && { [ ! -f "$www/sw.js" ] || servido_igual sw.js sw.js; } \
      && { [ ! -f "$www/version.json" ] || servido_igual version.json version.json; } \
      && { [ -z "$bundle" ] || servido_igual "${bundle#/}" "${bundle#/}"; } \
      && { [ -z "$versao" ] || servido_igual "varanda-node-$versao.js" "varanda-node-$versao.js"; } \
      && { [ "$conta" = 0 ] || servido_conta; } \
      && { [ "$moderacao" = 0 ] || servido_moderacao; }; then
      return 0
    fi
    sleep 3
  done
  if [ "$conta" = 1 ]; then
    log "https://$domain/ não serve o app de deploy/seeder/www, /varanda.json com VARANDA_ASSOCIATION e /account/health em 60 s"
  elif [ "$json" = 1 ]; then
    log "https://$domain/ não serve o app de deploy/seeder/www e /varanda.json com VARANDA_ASSOCIATION em 60 s"
  else
    log "https://$domain/ não serve o app de deploy/seeder/www em 60 s"
  fi
  return 1
}

# Um upgrade de verdade pelo domínio, com o Origin de produção: prova o TLS,
# o proxy do Caddy e a lista de origens do semeador. GET sem upgrade não
# serve (o semeador responde 426 e só confere o Origin no upgrade).
sondar_ws() {
  local tentativa=0
  while [ "$tentativa" -lt 3 ]; do
    tentativa=$((tentativa + 1))
    if compose exec -T seeder node -e "$ws_script" "wss://$domain/seeder" "https://$domain"; then
      return 0
    fi
    sleep 5
  done
  log "o WebSocket wss://$domain/seeder não abriu com Origin https://$domain"
  return 1
}

# Sem && entre as etapas: cada falha precisa voltar com código diferente de
# zero para quem chamou (o main, onde ela dispara a volta).
verificar_saude() {
  if ! aguardar_health; then
    return 1
  fi
  if ! aguardar_web; then
    return 1
  fi
  if ! sondar_ws; then
    return 1
  fi
  log 'saúde: health 200, app servido, WebSocket aberto'
}

# O build do app web roda npm ci, com os scripts de instalação das
# dependências, como root num contêiner. Ele recebe só uma cópia exportada do
# commit, nunca o checkout: uma dependência maliciosa não reescreve os
# compose, o Caddyfile nem este script antes do compose up. Quem gera é o
# build-web.sh do checkout (já no commit testado), não o da cópia, e a cópia
# para www é feita aqui, só de arquivos e diretórios comuns: um link
# simbólico deixado pelo build levaria a cópia para fora (gravando como root
# no servidor) ou publicaria arquivos do servidor.
construir_web() {
  local base="$root/.deploy-build" stage dist p
  stage="$base/src"
  rm -rf "$base"
  mkdir -m 0700 "$base"
  mkdir "$stage"
  git archive "$target" | tar -x -C "$stage"
  # O build roda como nobody, o dono da cópia (o build-web.sh usa o dono do
  # diretório): sem root no contêiner, ele não deixa binário setuid de root.
  # E $base (0700, de root, fora do contêiner) impede que outro usuário do
  # servidor alcance o que o build deixar em $stage.
  chown -R 65534:65534 "$stage"
  # O commit vai para o app (Ajustes) só na forma exata.
  if ! [[ $target =~ $sha_re ]]; then
    log 'alvo não é um commit'
    return 1
  fi
  # A origem do CDN vai ao build só quando definida (finish-web.js a grava no
  # service worker e recusa uma forma inválida); sem ela, nada passa, nem uma
  # variável herdada do ambiente de quem chamou.
  local -a media_env=()
  if [ -n "$media_origin" ]; then
    media_env=(VARANDA_MEDIA_ORIGIN="$media_origin")
  fi
  env -u VARANDA_MEDIA_ORIGIN EXPO_PUBLIC_VARANDA_COMMIT="$target" ${media_env[@]+"${media_env[@]}"} bash deploy/seeder/build-web.sh "$stage"
  dist="$stage/apps/app/dist"
  for p in "$stage/apps" "$stage/apps/app" "$dist"; do
    if [ -L "$p" ] || [ ! -d "$p" ]; then
      log "o build deixou $p como link simbólico ou não diretório"
      return 1
    fi
  done
  if [ -n "$(find "$dist" ! -type f ! -type d -print -quit)" ]; then
    log 'o build gerou links simbólicos ou arquivos especiais em apps/app/dist'
    return 1
  fi
  if [ ! -f "$dist/index.html" ] || [ ! -f "$dist/varanda-node.js" ] || [ ! -f "$dist/sw.js" ]; then
    log 'o build não gerou index.html, varanda-node.js e sw.js'
    return 1
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ] \
    || [ "$(git rev-parse HEAD)" != "$target" ]; then
    log 'o checkout mudou durante o build'
    return 1
  fi
}

# Publica em www o app que construir_web gerou e conferiu. Fica para depois
# do build da imagem: se ele falhar, o site nunca serviu o app novo.
publicar_web() {
  local base="$root/.deploy-build" novo="$root/.deploy-www"
  # O app inteiro primeiro ao lado, com as associações e o version.json, e
  # só então em www (mesclar_www): o Caddy nunca serve um www vazio.
  rm -rf "$novo"
  mkdir -m 0755 "$novo"
  copiar_app "$base/src/apps/app/dist" "$novo"
  gravar_associacoes "$novo"
  # Root refaz os bytes a partir do $target conferido; nunca os lê da cópia.
  gravar_versao "$novo" "$target"
  www_trocado=1
  mesclar_www "$novo" "$www"
  rm -rf "$novo" "$base"
}

# mesclar_www (troca o conteúdo de www por renames) mora em well-known.sh,
# que build-web.sh também usa.

# Os arquivos de associação do app nativo, em www/.well-known, com os valores
# que conferir_antes já validou (well-known.sh).
publicar_associacoes() {
  gravar_associacoes "$www"
}

# O sudoers dá root a este arquivo, que fica dentro do checkout: se alguém
# além de root puder escrevê-lo (ou aos diretórios acima dele no checkout),
# ganha root.
conferir_dono() {
  local p
  # O .git também: root roda git aqui, e quem escreve .git/config (um
  # core.fsmonitor, por exemplo) roda código como root.
  for p in "$root" "$root/deploy" "$root/deploy/seeder" "$root/deploy/seeder/deploy.sh" \
    "$root/deploy/seeder/well-known.sh" "$root/.git" "$root/.git/config"; do
    if [ "$(stat -c '%u' "$p")" != 0 ] || [ -n "$(find "$p" -maxdepth 0 -perm /022)" ]; then
      morrer_cedo 1 "$p precisa ser de root e sem escrita para grupo ou outros"
    fi
  done
}

# A volta: roda com set +e, confere cada passo à mão e sempre sai com 1.
# Restaura o que foi guardado, sem reconstruir nada, e só o que a
# implantação chegou a mexer.
# shellcheck disable=SC2329 # chamada pelos traps ERR, INT e TERM.
voltar() {
  local falhas=0 motivo cid image_rodando caddy_rodando
  if [ "${BASH_SUBSHELL:-0}" -gt 0 ]; then
    exit 1
  fi
  trap - ERR
  trap '' INT TERM
  set +e
  if [ "${1:-}" = sinal ]; then
    motivo='interrompida por sinal'
  else
    motivo="falha na linha ${BASH_LINENO[0]:-?}"
  fi
  log "implantação de $target: $motivo; voltando para $previous"
  # O motivo de uma falha do Caddy ou do semeador fica no registro do servidor.
  if [ "$servicos_trocados" = 1 ]; then
    compose logs --no-color --tail 50 seeder web account
    # Com um Caddyfile inválido o caddy run sai sem dizer por quê; o adapt
    # diz. Só diagnóstico: o resultado não muda a volta.
    compose run --rm --no-deps -T web caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
  fi
  rm -rf "$root/.deploy-build" "$root/.deploy-www"

  if ! git reset -q --hard "$previous"; then
    falhas=$((falhas + 1))
    log "volta: git reset para $previous falhou"
  fi
  # Sem registro, $previous é só o HEAD de antes, que um git pull manual pode
  # ter movido sem mudar o que rodava: imagem e www voltam, o commit não é
  # garantido.
  if [ "$sem_registro" = 1 ]; then
    falhas=$((falhas + 1))
    log "volta: sem registro da versão anterior; confira se $previous é o commit que rodava"
  fi
  if [ "$www_trocado" = 1 ]; then
    # www é um bind mount: troca-se o conteúdo, nunca o diretório. A cópia
    # guardada entra como no deploy (mesclar_www, com dono, modo e data dela):
    # sem apagar antes, e a página anterior por último, depois do nó dela.
    if ! { mkdir -p "$www" \
      && mesclar_www "$state/www-anterior" "$www"; }; then
      falhas=$((falhas + 1))
      log "volta: restaurar deploy/seeder/www falhou (a cópia está em $state/www-anterior)"
    fi
  fi
  # Um docker compose up --no-build depois usaria a etiqueta: ela volta a
  # apontar para a imagem anterior mesmo que os serviços não tenham mudado.
  if [ "$imagem_trocada" = 1 ]; then
    if ! docker image tag varanda-seeder:anterior varanda-seeder:local; then
      falhas=$((falhas + 1))
      log 'volta: restaurar a imagem varanda-seeder:anterior falhou'
    fi
    if ! docker image tag varanda-caddy:anterior varanda-caddy:local; then
      falhas=$((falhas + 1))
      log 'volta: restaurar a imagem varanda-caddy:anterior falhou'
    fi
  fi
  if [ "$servicos_trocados" = 0 ]; then
    log 'volta: o semeador e o Caddy não chegaram a ser trocados'
  else
    if ! compose up -d --no-build --force-recreate --remove-orphans; then
      falhas=$((falhas + 1))
      log 'volta: compose up falhou'
    fi
    if ! verificar_saude; then
      falhas=$((falhas + 1))
      log 'volta: a versão anterior não passou na verificação de saúde'
    fi
    cid=$(conteiner_semeador)
    image_rodando=''
    if [ -n "$cid" ]; then
      image_rodando=$(docker inspect -f '{{.Image}}' "$cid")
    fi
    if [ "$image_rodando" != "$image_anterior" ]; then
      falhas=$((falhas + 1))
      log "volta: o semeador roda a imagem ${image_rodando:-nenhuma}, não $image_anterior"
    fi
    cid=$(conteiner_caddy)
    caddy_rodando=''
    if [ -n "$cid" ]; then
      caddy_rodando=$(docker inspect -f '{{.Image}}' "$cid")
    fi
    if [ "$caddy_rodando" != "$caddy_anterior" ]; then
      falhas=$((falhas + 1))
      log "volta: o Caddy roda a imagem ${caddy_rodando:-nenhuma}, não $caddy_anterior"
    fi
  fi

  if [ "$falhas" -eq 0 ]; then
    log "voltou para $previous"
  else
    log "volta falhou ($falhas passos): intervenção manual"
  fi
  exit 1
}

main() {
  if [ "$#" -ne 0 ]; then
    morrer_cedo 2 'uso: sem argumentos'
  fi
  if [ "$(id -u)" -ne 0 ]; then
    morrer_cedo 1 'exigido root'
  fi
  local cmd
  for cmd in git docker curl flock; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      morrer_cedo 1 "falta $cmd"
    fi
  done
  root="$(cd "$(dirname "$0")/../.." && pwd)"
  # Os compose e o build-web.sh usam caminhos relativos à raiz; sob sudo o
  # diretório atual é o $HOME de quem chamou.
  cd "$root"
  www="$root/deploy/seeder/www"
  conferir_dono
  # Carregado só depois de conferir o dono: root roda o que estiver nele. E
  # antes da troca de commit: a implantação usa as regras já conferidas, como
  # faz com o resto deste script.
  # shellcheck source=deploy/seeder/well-known.sh
  . "$root/deploy/seeder/well-known.sh"

  preparar_estado
  pegar_lock
  preparar_registro
  isolar_saida
  trap ao_sair EXIT
  trap erro_antes ERR
  log "início (pid $$)"
  recusar_pull
  ler_sha
  escolher_alvo
  conferir_antes
  versao_anterior
  # A ponta já está no ar: só confere a saúde. Repetir a implantação não
  # muda nada e derruba o serviço por instantes (uma chave vazada não deve
  # conseguir isso em laço). Sem saúde, implanta de novo para consertar.
  if [ "$sem_registro" = 0 ] && [ "$previous" = "$target" ] \
    && [ "$(git rev-parse HEAD)" = "$target" ]; then
    if verificar_saude; then
      # O Caddy só lê VARANDA_TRUSTED_PROXIES, VARANDA_MEDIA_ORIGIN e
      # VARANDA_CDN_SECRET do ambiente com que subiu: uma troca delas em .env
      # também vale sem um commit novo, mas só com o web recriado (o resto
      # não muda). O Caddy novo é sondado de novo, e uma falha aqui não troca
      # mais nada.
      if ! web_com_env_atual; then
        log "já implantado $target e saudável, mas o web roda com outro VARANDA_TRUSTED_PROXIES, VARANDA_MEDIA_ORIGIN ou VARANDA_CDN_SECRET: recriando o web"
        if ! compose up -d --force-recreate --no-deps web || ! verificar_saude; then
          log "o web recriado não passou na verificação de saúde"
          exit 1
        fi
      fi
      # Uma troca de certificado ou de equipe (ou o desligamento) em .env vale
      # sem um commit novo: só os arquivos de associação mudam, nada é
      # reconstruído nem reiniciado. Uma falha não troca nada (gravar_associacoes
      # é tudo ou nada) e não passa pelo erro_antes, que diria outra coisa.
      if ! publicar_associacoes; then
        log "já implantado $target e saudável, mas as associações do app nativo não foram atualizadas"
        exit 1
      fi
      log "já implantado $target e saudável; associações do app nativo atualizadas"
      exit 0
    fi
    log "já implantado $target, mas sem saúde: implantando de novo"
  fi
  guardar_snapshots

  # Daqui em diante, qualquer falha volta para a versão anterior. Cada passo é
  # um comando solto (fora de if, || e &&) para que a falha chegue ao trap.
  # Um Ctrl-C ou SIGTERM no meio (com o www em parte trocado) também volta.
  log "implantando $target (antes: $previous)"
  trap voltar ERR
  trap 'voltar sinal' INT TERM
  git reset -q --hard "$target"
  construir_web
  # Primeiro só as imagens (o semeador e o Caddy com o módulo de limite por
  # cliente, Dockerfile.caddy): se o build delas falhar, nada que roda foi
  # tocado. Mas as etiquetas varanda-seeder:local e varanda-caddy:local já
  # podem ter mudado: a volta as restaura.
  imagem_trocada=1
  compose build
  publicar_web
  servicos_trocados=1
  # Sem --remove-orphans aqui: ele também remove os contêineres avulsos de um
  # docker compose run (um seed list do operador, por exemplo). A volta usa.
  compose up -d --no-build
  # O Caddy só lê o Caddyfile ao iniciar (admin off): se ele mudou, ou se não
  # se sabe o que roda, o Caddy é recriado.
  if [ "$sem_registro" = 1 ] || ! git diff --quiet "$previous" "$target" -- deploy/seeder/Caddyfile; then
    compose up -d --force-recreate --no-deps web
  fi
  verificar_saude
  trap - ERR INT TERM

  # No ar e saudável: o resto não justifica voltar. Mas um registro velho
  # faria a próxima volta misturar versões: sem gravar o novo, apaga-se o
  # velho (a próxima implantação usa HEAD, que agora é $target).
  if ! { printf '%s\n' "$target" >"$state/implantado.tmp" \
    && mv -f "$state/implantado.tmp" "$state/implantado"; }; then
    if ! rm -f "$state/implantado"; then
      log "implantado $target, mas $state/implantado ficou com a versão antiga: apague-o à mão"
      exit 1
    fi
    log "aviso: não foi possível gravar $state/implantado; registro apagado"
  fi
  if ! docker image prune -f; then
    log 'aviso: docker image prune falhou'
  fi
  log "implantado $target"
  exit 0
}

main "$@"

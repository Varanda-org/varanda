### Alterado

- Na web e no PWA, a instalação do service worker aproveita os arquivos que a página acabou de baixar, em vez de baixar tudo de novo. Cada arquivo continua conferido pelo sha256 antes de ser guardado (PR `perf/sw-install-http-cache`). Verificação em `docs/verification/perf-sw-install-http-cache.md`.

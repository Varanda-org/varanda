### Alterado

- O app web passa a ser servido com o bundle pré-comprimido em brotli e gzip, gravados no build; o Caddy usa essas cópias no bloco do app e mantém a compressão na hora para o resto (PR `perf/web-precompressed-assets`). Verificação em `docs/verification/perf-web-precompressed-assets.md`.

# Ícones sem a fonte Ionicons

Branch `perf/icons-no-ionicons`. As linhas citadas são as da `origin/main`.

## Causa

`apps/app/src/ui/Icon.js` carregava a fonte Ionicons inteira (cerca de 390 KB) para quatro desenhos: o coração cheio, a estrela cheia e as categorias Roupa e Móveis da Feira (`Icon.js:6`, `:92-95`, `:158-178`). O resto do app usa a Feather.

## Mudança

- O coração e a estrela cheios são desenhados com `react-native-svg` (já é dependência do app), sobre a geometria da Feather, MIT, com o aviso de licença no arquivo.
- Roupa e Móveis ganham contornos próprios na grade de 24 da Feather, com o mesmo traço (camiseta e cama vista de lado).
- Sai o import de `@expo/vector-icons/Ionicons` e o `loadFont` dela; `loadIcons` carrega só a Feather.
- Nenhuma mudança em `package.json`.
- `apps/site/artwork/app-design.md` deixa de dizer que o coração curtido é o `heart` da Ionicons.

## Testes

- `apps/app/test/uiKit.test.js`: `cat_roupa` e `cat_moveis` são desenhos, o coração e a estrela cheios não são a Feather de contorno, e nenhum arquivo de `apps/app/src` menciona Ionicons.
- `apps/app/test/avaliarStars.test.js`: a estrela selecionada é a desenhada e cheia.

Com o `Icon.js` da `origin/main`, os dois arquivos falham.

A partir da raiz, um comando por linha:

```sh
npm run lint
node apps/app/test/uiKit.test.js
node apps/app/test/avaliarStars.test.js
node apps/app/test/platformGate.test.js
npm run demo
```

## No aparelho

Falta, e é manual. No build de debug do Android, no simulador iOS e na web: curtir uma publicação (coração cheio), avaliar uma troca na Feira (estrelas cheias) e abrir as categorias da Feira (Roupa e Móveis). Os desenhos devem ter o tamanho e a cor dos outros ícones. Na web, as ferramentas de rede não devem mostrar o download de `Ionicons.ttf`. Ao curtir e descurtir, conferir que o coração desenhado fica alinhado com o de contorno da Feather (`PostRow.js:924`).

## Termos

Conferidos, sem mudança.

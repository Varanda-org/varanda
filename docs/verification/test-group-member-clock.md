# Relógio fixo no teste de cortes de grupo (branch test/group-member-clock)

Desde 2027-01-02T00:00Z, `packages/core/test/group-member.test.js` falha na `main`, no teste "groupCuts: an admit or a ban never names a writer past the diary's cut on it (#350)".

`slotLoaded` monta o grupo com o `now` fixo de `test/helpers/groups.js` (2027-01-01T00:00Z). `probePosts` (`packages/core/lib/member.js`) data a publicação de sondagem com a hora real. Passadas 24 horas do `now` fixo (`MAX_FUTURE_MS`), a sondagem é recusada como registro do futuro e o escritor some dos cortes.

## O que muda

Só o teste: `slotLoaded` usa a hora real, como numa sessão. O código do produto não tem o problema, porque nele a sondagem e o `now` vêm do mesmo relógio.

## Como verificar

```sh
node packages/core/test/group-member.test.js
```

| Relógio | Antes | Depois |
|---|---|---|
| 2026-12-20 | passa | passa |
| 2027-01-01T23:58Z | passa | passa |
| 2027-01-02T00:02Z | falha | passa |
| 2035-06-01 | não conferido | passa |

As datas foram simuladas trocando `Date` só neste teste. Com a data real de 2027-01-02, o arquivo inteiro passa (212/212 asserções).

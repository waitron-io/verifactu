# Technical index review, 8 December 2026

The source-watch alert [#173](https://github.com/waitron-io/verifactu/issues/173) reported one
changed fingerprint, AEAT's
[technical information index](https://sede.agenciatributaria.gob.es/Sede/iva/sistemas-informaticos-facturacion-verifactu/informacion-tecnica.html),
and two fetch errors, `HTTP 403` from GitHub's API for both watched repositories. A read-only check
on macOS from `ba57bb1` reproduced the change, `16b03747…` to `ce5e17d5…`, and reported no other
change among the 43 sources: both GitHub requests succeeded there. The refresh ran in a
`node:22-slim` container, as the weekly workflow runs on Linux, so the two watched GitHub commits'
metadata copies were left as they were; neither commit moved.

## What changed

`git diff --no-index --word-diff` of the archived normalized text
([before](../archive/aeat-technical-index/16b037478ed221b829ecb4a6fb8604064f4388590b2c2b7a9e7a0afb9404f362.txt),
[after](../archive/aeat-technical-index/ce5e17d58e490d666274e5ef624a6beca5e1318f307bba95c0dba6ff9ff3a8ae.txt))
shows two differences and nothing else:

1. The test portal link's text is now “Portal de pruebas externas”, with a lower-case “p”. The
   section heading above it still reads “Portal de Pruebas externas”.
2. The same link moved from `https://preportal.aeat.es/` to
   `https://preportal.aeat.es/PRE-Exteriores/Inicio/_menu_/SPFE___Solucion_Publica_de_Facturacion_Electronica/SPFE___Solucion_Publica_de_Facturacion_Electronica.html`,
   the test portal's section for AEAT's public electronic-invoicing solution rather than its
   VERI\*FACTU section, which the [17 November review](2026-11-17-technical-index.md) recorded and
   the [2 December review](2026-12-02-faq.md) saw undone.

The new address answered HTTP 200 on 8 December. Neither address appears in this library's code,
tests or guides (`git grep preportal -- ':!sources/archive' ':!sources/reviews'` finds nothing),
and every other link on the index is unchanged. No code, schema, fixture or documentation change
follows from this revision.

## The GitHub errors

The workflow called GitHub's API without credentials. Such calls share a limit of 60 an hour per
address (`curl -sI https://api.github.com/repos/inoguerols/verifactu/commits/main` printed
`x-ratelimit-limit: 60` on 8 December), and a hosted runner's address is shared with other jobs.
The run's log records only the status, so the cause is not proven; GitHub answers an exhausted
limit with 403 or 429
([REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). The watch now sends the workflow's
own token, as `GITHUB_TOKEN`, to `api.github.com` only, and a refusal from `api.github.com` now
carries GitHub's message, shortened to one line.

# Changelog

## Unreleased

## 0.4.0 — 2026-12-26

- Breaking: One record that cannot be read in AEAT's lookup reply, for example one with a state the
  library does not know, no longer makes `client.consultar` and `parseRespuestaConsulta` throw. The
  records that can be read are returned in `registros` as before. Each one that cannot is listed in
  the new required field `RespuestaConsulta.registrosNoLeidos` (type `RegistroNoLeido`), with the
  reason and, where they can be read, its number and `RefExterna`. **Check `registrosNoLeidos` on
  every page:** `registros` alone no longer shows that a reply was read in full, so a record missing
  from it may still be held by AEAT. A reply whose envelope, result or page marker cannot be read
  still throws, and so now does every lookup reply that is cut off or is not well-formed XML; some
  of those were read as complete before. Code that builds a `RespuestaConsulta` itself, such as a
  test double, must add the field.
- Require fast-xml-parser 5.12.1 or later. Earlier versions fall in the vulnerable ranges of two
  security advisories: GHSA-474x-hrwr-fgx4 (slow scanning of unterminated stop-node tags, fixed
  in 5.12.0) and GHSA-7cfw-w2rf-f3jc (slow attribute scanning in its XML validator, fixed in
  5.12.1).

## 0.3.0 — 2026-12-09

- Breaking: Remove support for AEAT's service for records sent when AEAT demands them
  (`SOAP_ENDPOINTS_REQUERIMIENTO`, `SOAP_ENDPOINTS_REQUERIMIENTO_SELLO` and the `Cabecera`
  `RemisionRequerimiento` block), because the library supports only VERI\*FACTU. `serializeEnvio`
  and `parseEnvio` now refuse a header carrying `RemisionRequerimiento`.
- Accept a zero `CuotaRepercutida` on a nonzero `S1` base, and a nonzero one on a zero base, as
  long as it is within AEAT's ±€10 tolerance: `S1_CUOTA_REPERCUTIDA_SIGN` now refuses only a charged
  tax whose sign is opposite to its base's. AEAT's test environment accepted a 0.05 base with 0.00
  charged tax at 10%.
- Make the test fake (`createFakeAeat`) refuse a future invoice date (1112) by its clock's date in
  Madrid, not midnight UTC, so a record dated today in Madrid is no longer refused from midnight in
  Madrid (22:00 UTC in summer, 23:00 in winter) until midnight UTC.

## 0.2.1 — 2026-10-03

- Accept a zero `CuotaRepercutida` on an `S1` line when its base times its rate rounds to 0.00,
  such as a €0.02 base at 21%. A zero on a base whose tax rounds to 0.01 or more in either
  direction is still refused.

## 0.2.0 — 2026-10-01

- Add `checkChain` to check record fingerprints, predecessor links, and creation times.
- Add `VerifactuTransportError` with structured network, HTTP, and SOAP diagnostics.
  Network failures now wrap the original error in `cause`.
- Keep transport error excerpts within 500 UTF-16 code units without splitting characters.
- Report the full `SistemaInformatico.IdSistemaInformatico` path in software ID validation errors.
- Replace the documentation with simpler English and Spanish guides and verified examples.

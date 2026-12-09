# @waitron/verifactu

TypeScript implementation of Spain's Veri\*Factu invoicing records: construction, hashing,
chaining, validation, QR payloads, SOAP submission and consulta.

Read the [English documentation](https://waitron-io.github.io/verifactu/en/) or
[Spanish documentation](https://waitron-io.github.io/verifactu/es/). Start with Getting started
([English](https://waitron-io.github.io/verifactu/en/getting-started/),
[Spanish](https://waitron-io.github.io/verifactu/es/getting-started/)); both sites include the API
reference.

> **This library is a tool for building SIFs. It is not itself a SIF.**
> A _sistema informático de facturación_ is a deployed system. Its duties vary by operating mode
> and include choices that source code cannot make: permanent installation identity, invoice
> numbering, durable chain/retry state, invoice-document retention, operator UI, and the applicable
> declaración responsable. See [`PROVENANCE.md`](./PROVENANCE.md).

From 0.3.0, each release has its own declaración responsable, the producer's statement that the
software meets the Veri\*Factu rules: it is attached to the release's
[GitHub Release page](https://github.com/waitron-io/verifactu/releases) and ships inside the npm
package as `DECLARACION-RESPONSABLE.md`. It covers this library as a component only. A system that
uses the library still owes its own declaration, naming the library version it uses.

## Design

Pure and stateless. Every export is a function over plain data. There is no database, no
persistence, no ambient state and no I/O except through an injected `fetch`. Chain state,
ordering, retries and storage belong to the caller — chain append has to join the host's
transaction, which a stateful library could not do.

Allocate `NumeroInstalacion` durably and never reuse it for the same seller, including
after reinstalling the same software. Set `IndicadorMultiplesOT` from the invoicing operations of
the current SaaS user, not from the software's global tenant count. Drafts and imported invoices
stay outside the record-building boundary; once you issue an invoice, never delete it and reuse
its seller/serial/date identity.

Types mirror AEAT's schema names exactly (`RegistroAlta`, `Encadenamiento`, `DetalleDesglose`);
functions are named in English.

## Usage

```ts
import {
  assertValid,
  buildAltaRecord,
  buildQrPayload,
  type SistemaInformatico,
} from "@waitron/verifactu";

const sistema: SistemaInformatico = {
  NombreRazon: "Example SL",
  NIF: "B12345674",
  NombreSistemaInformatico: "Example POS",
  IdSistemaInformatico: "01",
  Version: "1.0",
  NumeroInstalacion: "001",
  TipoUsoPosibleSoloVerifactu: "S",
  TipoUsoPosibleMultiOT: "N",
  IndicadorMultiplesOT: "N",
};

const record = buildAltaRecord({
  IDEmisorFactura: "89890001K",
  NumSerieFactura: "T01/000123",
  FechaExpedicionFactura: new Date(),
  NombreRazonEmisor: "Example SL",
  TipoFactura: "F2",
  DescripcionOperacion: "Venta en establecimiento",
  Desglose: [
    {
      ClaveRegimen: "01",
      CalificacionOperacion: "S1",
      BaseImponibleOimporteNoSujeto: "10",
      CuotaRepercutida: "2.1",
      TipoImpositivo: "21",
    },
  ],
  CuotaTotal: "2.1",
  ImporteTotal: "12.1",
  Encadenamiento: { PrimerRegistro: "S" },
  SistemaInformatico: sistema,
  generadoEn: new Date(),
  // The offset of the zone the invoice is ISSUED in, at the moment of issue —
  // not a fixed constant, and not the server's own zone. 120 is Spain's
  // summer (CEST) offset; during winter (CET) it is 60. Derive this from the
  // issuing location's calendar, never from the runtime environment's zone.
  offsetMinutes: 120,
});

assertValid(record);
const qr = buildQrPayload(record, "production");
```

Use `NIF` for a Spanish software producer. For a producer identified outside Spain, replace `NIF`
with `IDOtro`; never provide both. `IdSistemaInformatico` is always exactly two uppercase letters
from A to Z or digits. The software name and both `TipoUsoPosible...` flags must contain a value.
Local validation checks these published rules, but only AEAT can confirm that an identity is
registered.

When you upgrade, correct any one-character or lowercase system ID and any blank software name or
usage flag before deploying. Earlier versions accepted those values; `assertValid` now blocks them.

Use `validate` when you want to show several issues in a form. Call `assertValid` immediately before
submission when invalid records should stop the operation. It throws `VerifactuValidationError`
with a readable message such as `SistemaInformatico.NombreSistemaInformatico: ... at most 30
characters (NOMBRE_SISTEMA_LENGTH)`. Its `issues` property contains the same structured issues, so
you can report the exact field without parsing the message. A malformed predecessor hash produces
the `HUELLA_ANTERIOR_FORMAT` warning rather than blocking submission because AEAT classifies the
format problem as non-rejecting. A predecessor hash longer than 64 characters or containing an
XML control character still blocks the record because it breaks the XML schema or parsing. If an
earlier version's fatal issue guarded your chain, handle the warning
explicitly when you upgrade. You should still investigate it before relying on the chain.

The builder calculates each record's own hash from the values it writes to XML. If you change a
hashed field afterward, `validate` reports `HUELLA_MISMATCH` as a warning. A malformed hash of at
most 64 characters produces `HUELLA_FORMAT` as a warning; a longer one is an error because it
breaks AEAT's XML schema. A missing hash or XML control character is also an error. Investigate
either warning before filing, even though AEAT may accept the record with errors.

`validate` now reports `NIF_CONTROL` for malformed nine-character Spanish tax IDs. If you block
submission on validation errors, review this new issue when updating from an earlier version.
For K/L/M IDs with letters in their seven-character body, the check covers the shape only.

`validate` also enforces AEAT's operation-date window, the invoice-family restrictions on
`FacturaSimplificadaArt7273` and `FacturaSinIdentifDestinatarioArt61d`, and the required `Macrodato`
field at an absolute total of €100,000,000. Recipient-issued and third-party-issued invoices can be
represented with `EmitidaPorTerceroODestinatario` and `Tercero`; the builder, XML serializer, and
request parser preserve those fields, while validation checks their required combinations and local
NIF or EU VAT-number structure. Recipient identities receive the corresponding identity-choice,
Spanish-country, type-07, and EU VAT-shape checks. AEAT remains responsible for confirming
registration.

For a cancellation, keep `IDEmisorFacturaAnulada` equal to `Cabecera.ObligadoEmision.NIF`; XML
serialization rejects a mismatch. If someone other than the taxpayer generated the cancellation,
provide `GeneradoPor` and `Generador` together. The generator needs exactly one NIF or `IDOtro`,
and its NIF must differ from the taxpayer's. `GeneradoPor: "E"` requires a NIF. For a Spanish
generator using `IDOtro`, `D` permits `IDType: "03"` or `"07"`, while `T` requires `"03"` and
forbids `"07"` in any country. Local validation also checks NIF shape and EU VAT-number structure;
only AEAT can confirm registration.

The library supports only VERI\*FACTU submission, where every record goes to AEAT as it is issued.
It does not support AEAT's separate service for records sent when AEAT demands them (the
`RemisionRequerimiento` header and the `RequerimientoSOAP` addresses), which only systems outside
VERI\*FACTU use; `serializeEnvio` and `parseEnvio` refuse a header that carries that block.

The submission header accepts an optional `RemisionVoluntaria` block (optional `FechaFinVeriFactu`
and `Incidencia`); omit it for an ordinary submission. `serializeEnvio` checks header NIF form and
the end date. The date's year must be the current or preceding year in Madrid; from 1 January 2027
it must be `31-12-20XX`. Pass `{ now }` as its third argument for a controlled local clock. AEAT
alone confirms NIF registration and uses its own clock. Each submission holds 1–1000 separate
record wrappers, each with exactly one alta or cancellation; serialization and parsing enforce that
shape at runtime.

An accepted record with errors may still need a new corrected record, except for AEAT's published
exemptions.

`FechaHoraHusoGenRegistro` must identify a real calendar instant with a numeric offset. When it is
more than one minute ahead of the current time, `validate` returns the non-blocking
`FECHA_HORA_FUTURE` warning for both alta and cancellation records. Pass `{ now }` as the second
argument when you need a controlled clock; `assertValid` does not throw for this AEAT advisory.

Detail-line validation also applies AEAT's dated IVA rates and equivalence-surcharge pairings,
`BaseImponibleACoste` eligibility, reverse-charge and non-subject field rules, and IVA/IGIC
exemption codes. An IVA `E5` line requires any supplied recipient to use `IDOtro`. `Cupon: "S"`
is limited to `R1` and `R5` invoices. Regime codes are checked against the IVA, IPSI, or IGIC
list, including each special rule for regimes `02`, `03`, `04`, `06`, `07`, `08`, `10`, `11`,
`14`, and IGIC `20`. An invalid or missing IPSI regime remains a warning through 31 December 2026,
matching AEAT's acceptance window, and becomes an error on 1 January 2027. The boundary uses the
current instant in the numeric offset carried by `FechaHoraHusoGenRegistro`. A malformed timestamp
already produces `FECHA_HORA_FORMAT`, so the IPSI issue stays a warning rather than adding a second
date-derived error. Every `S1` line must include `TipoImpositivo` and `CuotaRepercutida`; validation
checks the applicable base, sign, and AEAT's ±€10 formula tolerance, except for the published
correction cases. The sign check refuses only a charged tax whose sign is opposite to its base's: a
zero on either side counts as the same sign, so a 0.00 charged tax on a 40.00 base at 21% is
checked only by the ±€10 tolerance. A nonzero `CuotaRepercutida` is otherwise rejected outside
`S1`. For an `F2`, the sum of every line's base and charged tax may reach €3,010 including AEAT's
+€10 margin. The cap does not apply when you set
`NumRegistroAcuerdoFacturacion` or `FacturaSinIdentifDestinatarioArt61d: "S"`.

The separate `IdAcuerdoSistemaInformatico` field carries an optional software-system agreement ID
up to 16 characters. It does not lift the `F2` amount cap. AEAT alone can confirm whether either
agreement identifier exists.

A rectificativa (`R1`-`R5`) is built the same way, with `TipoRectificativa` set to say whether it
substitutes (`S`) or adjusts (`I`) the original invoice. `FacturasRectificadas` may identify the
invoice(s) being rectified only on `R1`-`R5`. `ImporteRectificacion` is required for, and allowed
only on, an `S` correction. `FacturasSustituidas` is a different field: use it only on an `F3`
invoice that replaces simplified invoices. For a voluntary Veri*Factu resubmission after an AEAT
rejection, set `RechazoPrevio` to `S` or `X` only together with `Subsanacion: "S"`. A present
reference group must contain at least one invoice; local validation checks each reference's NIF,
1–60-character invoice number, and real date:

```ts
const rectificativa = buildAltaRecord({
  IDEmisorFactura: "89890001K",
  NumSerieFactura: "T01/000124",
  FechaExpedicionFactura: new Date(),
  NombreRazonEmisor: "Example SL",
  TipoFactura: "R1",
  TipoRectificativa: "S",
  Destinatarios: {
    IDDestinatario: [{ NombreRazon: "Customer SL", NIF: "B12345674" }],
  },
  FacturasRectificadas: [
    {
      IDEmisorFactura: "89890001K",
      NumSerieFactura: "T01/000123",
      FechaExpedicionFactura: new Date("2024-01-01"),
    },
  ],
  ImporteRectificacion: { BaseRectificada: "10", CuotaRectificada: "2.1" },
  DescripcionOperacion: "Rectificación de T01/000123",
  Desglose: [
    {
      ClaveRegimen: "01",
      CalificacionOperacion: "S1",
      BaseImponibleOimporteNoSujeto: "10",
      CuotaRepercutida: "2.1",
      TipoImpositivo: "21",
    },
  ],
  CuotaTotal: "2.1",
  ImporteTotal: "12.1",
  Encadenamiento: { PrimerRegistro: "S" },
  SistemaInformatico: sistema,
  generadoEn: new Date(),
  offsetMinutes: 120, // the issuing zone's offset at issue time — see note above, not a constant
});
```

Submission and consulta go through an injected `fetch`, so certificate handling (mTLS with the
sello de entidad or representative certificate) stays a deployment concern rather than something
this library configures:

```ts
import { createClient, SOAP_ENDPOINTS } from "@waitron/verifactu";

const client = createClient({ endpoint: SOAP_ENDPOINTS.production, fetch });

const respuesta = await client.submit(
  { ObligadoEmision: { NombreRazon: sistema.NombreRazon, NIF: "89890001K" } },
  [{ RegistroAlta: record }],
);
```

## The rule that matters most

**Build once and send the record unchanged.** The builder formats amounts to two decimal places
and hashes those same strings. If you change a formatted field before serialising, its stored
huella no longer describes the record you send. AEAT allows one or two decimal places, but its
published examples do not establish whether `123.1` and `123.10` require different hashes. Use
the builder's two-decimal form while that boundary remains unverified in preproduction.

## Releasing

The first release, `0.1.0`, was published by hand from a local checkout with `npm publish`, so
there was a person present for npm's two-factor prompt.

Every release after that uses npm's **Trusted Publishing**: pushing a `v*` tag (for example
`v0.1.0`) runs the release workflow, which builds, re-runs the pack-smoke check, and publishes the
package to npm. There is no npm token in this repository — the workflow proves who it is to npm
using a short-lived identity token that GitHub Actions issues for the run (OIDC). It passes
`--provenance` so npm attaches a [provenance statement](https://docs.npmjs.com/generating-provenance-statements) to the release.

For this to work, the package's Trusted Publisher is configured on npmjs.com to trust this exact
workflow: organisation `waitron-io`, repository `verifactu`, workflow file `release.yml`. Only a
publish that runs from that workflow, in that repository, is accepted. Trusted Publishing also
needs a recent npm and Node — npm 11.5.1 or later and Node 22.14 or later — which the workflow
installs and provisions itself, so nothing extra is required of a contributor.

Before npm publishes, the workflow renders the release's declaración responsable from
[`declarations/template.md`](./declarations/template.md) with `scripts/declaration.mjs`, attaches
it to the tag's GitHub Release (creating the Release, with the version's `CHANGELOG.md` section as
its notes, if none exists yet) and checks that the npm package contains it. A published
declaration never changes: if the Release already holds a different file, the release fails. If
the tag's Release is still a draft, the release also fails, because a draft is not public: publish
the draft Release or delete it, then re-run the job.

To cut a release:

1. Land a release PR that sets `package.json` and `package-lock.json` to X.Y.Z, adds
   `## X.Y.Z — <date>` under `## Unreleased` in `CHANGELOG.md` and, for 0.3.0, removes the template's
   `release-blocker` line.
2. Load the four producer settings locally: `WAITRON_PRODUCER_NAME`, `WAITRON_PRODUCER_TAX_ID`,
   `WAITRON_PRODUCER_ADDRESS` and `DECLARATION_PLACE`.
3. On the merged commit, run `node scripts/declaration.mjs --preview` and read the text it prints.
   The date shown is today's; the release uses the date of the tag.
4. Only then tag that merged commit and push the annotated tag: `git tag -a vX.Y.Z` and
   `git push origin vX.Y.Z`.

The release refuses to run until the template's `release-blocker` line is removed, which waits for
the tax adviser's answer on the declaration's wording, and until the repository has the three
secrets `WAITRON_PRODUCER_NAME`, `WAITRON_PRODUCER_TAX_ID` and `WAITRON_PRODUCER_ADDRESS` and the
variable `DECLARATION_PLACE`.

## Licence

Apache License 2.0. See [`LICENSE`](./LICENSE). The AEAT documents this library is implemented
from, and the references consulted, are recorded in [`PROVENANCE.md`](./PROVENANCE.md).

## Outage-header preproduction probe

After the probe change is reviewed and merged, run it from `main` using the existing
`aeat-preproduction` environment:

```sh
gh workflow run live-aeat.yml --repo waitron-io/verifactu --ref main -f mode=outage-flag
```

This mode sends four synthetic test submissions: a freshly generated alta with
`RemisionVoluntaria.Incidencia="S"`, an alta created before a six-minute hold with the same
flag, a fresh unflagged alta, and a fresh flagged cancellation of the first alta. It respects
each reply's `TiempoEsperaEnvio` before the next request and generates fresh records after
those waits. The delayed record keeps its original generation time and hash.

Before sending, it prints these expectations: the fresh flagged record, control and
cancellation are `Correcto`; the held record is `AceptadoConErrores`, code `2004`. These are
hypotheses for the experiment. An unexpected warning or refusal remains in the evidence and
makes the run fail; independent submissions still run after a complete, valid reply.
Transport failures and missing, extra or malformed reply lines stop the probe as incomplete.
The cancellation is attempted even if the first alta was refused; interpret it alongside that
original reply.

Retain the run ID, head SHA and each `AEAT outage-flag` JSON entry from the workflow log.
The entries contain sent records, send times, complete parsed replies and raw SOAP replies;
issuer, recipient and software-provider names and tax IDs are replaced with `[identity]`,
including XML character references. Fixed test-product names and IDs remain visible. Publish those
results beside the earlier protocol evidence before drawing a conclusion about a caller's
restart behaviour. The test-service endpoint is selected by the existing certificate-kind
setting. These results do not establish production acceptance or legal compliance.

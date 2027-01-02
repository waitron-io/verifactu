import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  assertValid,
  buildAltaRecord,
  buildAnulacionRecord,
  buildQrPayload,
  computeHuella,
  createClient,
  formatDate,
  formatDateTime,
  SOAP_ENDPOINTS,
  SOAP_ENDPOINTS_SELLO,
} from "../dist/index.js";
import { hasValidNifControl } from "../dist/nif.js";

const MIXED_REGIME_EXCLUSIONS = new Set(["03", "05", "06", "08", "09"]);

// AEAT may name the certificate's holder, who need not be a configured party.
const SPANISH_TAX_NUMBER = /(?<![0-9A-Z])(?:ES)?(?:\d{8}[A-Z]|[A-Z]\d{7}[0-9A-Z])(?![0-9A-Z])/gi;

function required(name, env = process.env) {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} before running the AEAT preproduction check`);
  return value;
}

function madridClock(now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Madrid",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZoneName: "shortOffset",
    })
      .formatToParts(now)
      .map(({ type, value }) => [type, value]),
  );
  const offsetHours = Number(parts.timeZoneName?.replace("GMT", ""));
  if (!Number.isInteger(offsetHours) || ![1, 2].includes(offsetHours)) {
    throw new Error("Could not determine the Madrid UTC offset");
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    offsetMinutes: offsetHours * 60,
  };
}

export function assertConsultation(result) {
  if (!["ConDatos", "SinDatos"].includes(result.ResultadoConsulta)) {
    throw new Error(`Unexpected AEAT consultation result: ${result.ResultadoConsulta}`);
  }
  if (!["S", "N"].includes(result.IndicadorPaginacion)) {
    throw new Error(`Unexpected AEAT pagination flag: ${result.IndicadorPaginacion}`);
  }
  if (!Array.isArray(result.registros)) {
    throw new Error("AEAT consultation response did not include a records array");
  }
  if (result.ResultadoConsulta === "SinDatos" && result.registros.length !== 0) {
    throw new Error("AEAT returned records with a SinDatos result");
  }
  if (result.registrosNoLeidos?.length > 0) {
    const reasons = result.registrosNoLeidos.map(({ motivo }) => motivo).join("; ");
    throw new Error(`AEAT returned records that could not be read: ${reasons}`);
  }
}

function recordSerial(record) {
  return record.IDFactura.NumSerieFactura ?? record.IDFactura.NumSerieFacturaAnulada;
}

export function assertSubmission(result, record, operation = "alta") {
  const serial = recordSerial(record);
  const line = result.RespuestaLinea.find((entry) => entry.IDFactura.NumSerieFactura === serial);
  if (!line || line.EstadoRegistro !== "Correcto") {
    const description = line?.DescripcionErrorRegistro ? `: ${line.DescripcionErrorRegistro}` : "";
    throw new Error(
      `AEAT rejected the test ${operation}: code ${line?.CodigoErrorRegistro ?? "unknown"}${description}`,
    );
  }
  if (result.EstadoEnvio !== "Correcto") {
    throw new Error("AEAT rejected the submission batch");
  }
}

export function mixedRegimeSubmissionEvidence(result, record) {
  const serial = recordSerial(record);
  const line = result.RespuestaLinea?.find((entry) => entry.IDFactura.NumSerieFactura === serial);
  if (!line) throw new Error("AEAT did not return the mixed-regime response line");
  return {
    EstadoEnvio: result.EstadoEnvio,
    EstadoRegistro: line.EstadoRegistro,
    CodigoErrorRegistro: line.CodigoErrorRegistro,
    DescripcionErrorRegistro: line.DescripcionErrorRegistro,
  };
}

export function assertStoredRecord(result, record, expectedState = "Correcto") {
  const serial = recordSerial(record);
  const stored = result.registros.find((entry) => entry.IDFactura.NumSerieFactura === serial);
  if (!stored) throw new Error("AEAT did not return the submitted test record");
  if (stored.DatosRegistroFacturacion.Huella !== record.Huella) {
    throw new Error("AEAT's stored hash differs from the submitted hash");
  }
  if (stored.EstadoRegistro !== expectedState) {
    throw new Error(
      `AEAT consulta expected ${expectedState} but returned ${stored.EstadoRegistro ?? "no state"}`,
    );
  }
  return stored;
}

export function assertStoredRecordAt(stage, result, record, expectedState = "Correcto") {
  try {
    return assertStoredRecord(result, record, expectedState);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const recordCount = Array.isArray(result?.registros)
      ? `${result.registros.length} records`
      : "records unavailable";
    throw new Error(
      `${stage}: ${message} (${result?.ResultadoConsulta ?? "unknown result"}, ${recordCount})`,
      { cause: error },
    );
  }
}

export function assertExpandedStoredRecord(result, record) {
  const stored = assertStoredRecordAt("expanded issuer consulta", result, record);
  if (stored.DatosRegistroFacturacion.NombreRazonEmisor !== record.NombreRazonEmisor) {
    throw new Error("AEAT expanded consulta did not return the expected issuer name");
  }
  const software = stored.DatosRegistroFacturacion.SistemaInformatico;
  if (
    !software ||
    software.NIF !== record.SistemaInformatico.NIF ||
    software.IdSistemaInformatico !== record.SistemaInformatico.IdSistemaInformatico ||
    software.NumeroInstalacion !== record.SistemaInformatico.NumeroInstalacion
  ) {
    throw new Error("AEAT expanded consulta did not return the expected software installation");
  }
}

export function assertPaginationAdvanced(result, record) {
  assertConsultation(result);
  const repeated = result.registros.some(
    (entry) =>
      entry.IDFactura.IDEmisorFactura === record.IDFactura.IDEmisorFactura &&
      entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura &&
      entry.IDFactura.FechaExpedicionFactura === record.IDFactura.FechaExpedicionFactura,
  );
  if (repeated) throw new Error("AEAT pagination repeated the cursor record");
}

export function assertQrLookup(result, record) {
  if (result.status !== "OK" || result.respuesta?.resultado !== "00") {
    throw new Error(
      `AEAT QR lookup did not find the submitted invoice: ${result.mensaje ?? "unknown"}`,
    );
  }
  const expected = {
    nif: record.IDFactura.IDEmisorFactura,
    numserie: record.IDFactura.NumSerieFactura,
    fecha: record.IDFactura.FechaExpedicionFactura,
    importe: record.ImporteTotal,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (String(result.respuesta[field]) !== value) {
      throw new Error(`AEAT QR lookup returned a different ${field}`);
    }
  }
}

export function assertQrPreproductionUrl(url) {
  if (url.origin !== "https://prewww2.aeat.es" || url.pathname !== "/wlpl/TIKE-CONT/ValidarQR") {
    throw new Error("Live AEAT QR tests can only call the preproduction QR endpoint");
  }
}

async function checkQrLookup(record) {
  const url = new URL(buildQrPayload(record, "preproduction"));
  url.searchParams.set("formato", "json");
  assertQrPreproductionUrl(url);
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "waitron-verifactu-live-test" },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`AEAT QR lookup failed with HTTP ${response.status}`);
  let result;
  try {
    result = JSON.parse(body);
  } catch {
    throw new Error("AEAT QR lookup did not return JSON");
  }
  assertQrLookup(result, record);
}

function certificateFetch(endpoint, pfx, passphrase) {
  return async (url, init) => {
    if (url !== endpoint || !url.startsWith("https://prewww")) {
      throw new Error("Live AEAT SOAP tests can only call the configured preproduction endpoint");
    }
    return new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method: init.method,
          headers: init.headers,
          pfx,
          passphrase,
          timeout: 30_000,
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 500 })),
          );
          response.on("error", reject);
          response.on("close", () => {
            if (!response.complete) reject(new Error("AEAT's reply was cut off before it ended"));
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("AEAT request timed out")));
      req.on("error", reject);
      req.end(init.body);
    });
  };
}

async function loadCertificate() {
  const base64 = process.env.AEAT_TEST_P12_BASE64;
  const path = process.env.AEAT_TEST_P12_PATH;
  if (!base64 && !path) {
    throw new Error("Set AEAT_TEST_P12_BASE64 or AEAT_TEST_P12_PATH");
  }
  return base64 ? Buffer.from(base64, "base64") : readFile(path);
}

function buildTestRecordWith(
  { nif, name, systemNif, systemName, recipientNif, recipientName, now, generatedAt, runId },
  probe,
) {
  const { year, month, day, offsetMinutes } = madridClock(now);
  return buildAltaRecord({
    IDEmisorFactura: nif,
    NumSerieFactura: `${probe.serialPrefix}/${year}${month}${day}/${runId}`,
    RefExterna: `${probe.referencePrefix}-${runId}`,
    FechaExpedicionFactura: now,
    NombreRazonEmisor: name,
    TipoFactura: "F1",
    DescripcionOperacion: probe.description,
    Desglose: probe.desglose,
    CuotaTotal: probe.cuotaTotal,
    ImporteTotal: probe.importeTotal,
    Destinatarios: {
      IDDestinatario: [{ NombreRazon: recipientName, NIF: recipientNif }],
    },
    Encadenamiento: { PrimerRegistro: "S" },
    SistemaInformatico: {
      NombreRazon: systemName,
      NIF: systemNif,
      NombreSistemaInformatico: "Waitron VeriFactu test",
      IdSistemaInformatico: "WT",
      Version: "0.1.0",
      NumeroInstalacion: `CI-${runId}`,
      TipoUsoPosibleSoloVerifactu: "S",
      TipoUsoPosibleMultiOT: "N",
      IndicadorMultiplesOT: "N",
    },
    generadoEn: generatedAt ?? now,
    offsetMinutes,
  });
}

export function buildTestRecord(options) {
  return buildTestRecordWith(options, {
    serialPrefix: "CI",
    referencePrefix: "CI",
    description: "Prueba de integración en preproducción",
    desglose: [
      {
        ClaveRegimen: "01",
        CalificacionOperacion: "S1",
        TipoImpositivo: "21.00",
        BaseImponibleOimporteNoSujeto: "1.00",
        CuotaRepercutida: "0.21",
      },
    ],
    cuotaTotal: "0.21",
    importeTotal: "1.21",
  });
}

// GitHub keeps GITHUB_RUN_ID across re-run attempts; a re-run must not resend
// the first attempt's invoice numbers.
export function liveRunId(env, now) {
  if (env.GITHUB_RUN_ID === undefined) return String(now.getTime());
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  return Number.isInteger(attempt) && attempt > 1
    ? `${env.GITHUB_RUN_ID}-${attempt}`
    : env.GITHUB_RUN_ID;
}

let casedCodePoints;
const codePointsByCharacter = new Map();
const escapeLiteral = (character) => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The flags "iu" fold a literal's case more widely than toLowerCase and toUpperCase
// (s matches U+017F, k the Kelvin sign) but never a numeric reference's code, so a
// reference must name every code point the literal matches.
function codePointsMatching(character) {
  if (!codePointsByCharacter.has(character)) {
    if (casedCodePoints === undefined) {
      casedCodePoints = [];
      for (let code = 0; code <= 0x10ffff; code++) {
        if (code >= 0xd800 && code <= 0xdfff) continue;
        const cased = String.fromCodePoint(code);
        if (cased.toUpperCase() !== cased || cased.toLowerCase() !== cased) {
          casedCodePoints.push(code);
        }
      }
    }
    const pattern = new RegExp(`^${escapeLiteral(character)}$`, "iu");
    codePointsByCharacter.set(
      character,
      [...new Set([character.codePointAt(0), ...casedCodePoints])].filter((code) =>
        pattern.test(String.fromCodePoint(code)),
      ),
    );
  }
  return codePointsByCharacter.get(character);
}

export function outageFlagEvidenceJson(evidence, identities, label = "[identity]") {
  const named = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  const whitespace = "(?:\\s|&#0*(?:9|10|13|32|160);|&#x0*(?:9|a|d|20|a0);)+";
  const patterns = [
    ...new Set(identities.filter(Boolean).map((identity) => identity.trim().replace(/\s+/gu, " "))),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(
      (identity) =>
        new RegExp(
          [...identity]
            .map((character) => {
              if (character === " ") return whitespace;
              const literal = escapeLiteral(character);
              const references = codePointsMatching(character).map(
                (code) => `&#0*${code};|&#x0*${code.toString(16)};`,
              );
              return `(?:${literal}|${references.join("|")}${named[character] ? "|" + named[character] : ""})`;
            })
            .join(""),
          "giu",
        ),
    );
  // AEAT's reply names the presenter (NIFPresentador), who need not be a configured party.
  const presenter =
    /(<(?:[\w.-]+:)?NIFPresentador\b[^>]*>)[\s\S]*?(<\/(?:[\w.-]+:)?NIFPresentador\s*>)/gu;
  return JSON.stringify(evidence, (key, value) => {
    if (key === "NIFPresentador" && value !== undefined) return "[identity]";
    return typeof value === "string"
      ? patterns.reduce(
          (text, pattern) => text.replace(pattern, label),
          value.replace(presenter, "$1[identity]$2"),
        )
      : value;
  });
}

export async function submitOutageFlagProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawReply = () => undefined,
  } = {},
) {
  const alta = (stage, generatedAt) =>
    buildTestRecord({
      ...options,
      now: generatedAt,
      runId: `${options.runId}-OUTAGE-${stage}`,
    });
  const heldAt = now();
  const delayed = alta("delayed", heldAt);
  const evidence = { incomplete: false };
  let original;
  let originalIssuedAt;
  let previous;
  let previousStage;
  for (const stage of ["freshFlagged", "delayedFlagged", "control", "cancellationFlagged"]) {
    try {
      if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
      if (stage === "delayedFlagged") {
        const remaining = Math.ceil((heldAt.getTime() + 360_000 - now().getTime()) / 1000);
        if (remaining > 0) await waitForSubmission(remaining);
      }
    } catch (error) {
      return {
        ...evidence,
        incomplete: true,
        stoppedAfter: previousStage,
        waitError: error instanceof Error ? error.message : String(error),
      };
    }
    const sentAt = now();
    const record =
      stage === "delayedFlagged"
        ? delayed
        : stage === "cancellationFlagged"
          ? buildTestCancellation({ record: original, issuedAt: originalIssuedAt, now: sentAt })
          : alta(stage, sentAt);
    if (stage === "freshFlagged") {
      original = record;
      originalIssuedAt = sentAt;
    }
    const header =
      stage === "control" ? cabecera : { ...cabecera, RemisionVoluntaria: { Incidencia: "S" } };
    const entry = {
      sentAt: sentAt.toISOString(),
      records: [record],
      incidence: stage === "control" ? null : "S",
    };
    try {
      entry.response = await client.submit(header, [
        stage === "cancellationFlagged" ? { RegistroAnulacion: record } : { RegistroAlta: record },
      ]);
      entry.rawReply = rawReply();
    } catch (error) {
      entry.transportError = error instanceof Error ? error.message : String(error);
      entry.rawReply = rawReply();
      evidence[stage] = entry;
      report(stage, entry);
      return { ...evidence, incomplete: true, stoppedAfter: stage };
    }
    const response = entry.response;
    const lines = response.RespuestaLinea ?? [];
    const line = lines[0];
    const batchState = {
      Correcto: "Correcto",
      AceptadoConErrores: "ParcialmenteCorrecto",
      Incorrecto: "Incorrecto",
    }[line?.EstadoRegistro];
    const complete =
      lines.length === 1 &&
      isDeepStrictEqual(line.IDFactura, successorRecordKey(record)) &&
      batchState !== undefined &&
      response.EstadoEnvio === batchState;
    entry.matchesExpectation =
      complete &&
      (stage === "delayedFlagged"
        ? line.EstadoRegistro === "AceptadoConErrores" && line.CodigoErrorRegistro === 2004
        : line.EstadoRegistro === "Correcto");
    evidence[stage] = entry;
    report(stage, entry);
    if (!complete) return { ...evidence, incomplete: true, stoppedAfter: stage };
    previous = response;
    previousStage = stage;
  }
  return evidence;
}

export async function submitDoubleCorrectionProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawExchange = () => undefined,
    clearRawExchange = () => {},
  } = {},
) {
  const evidence = { incomplete: false };
  let previousResponse;
  let previousRecord;
  let original;
  let expectedStored;
  for (const stage of ["original", "firstCorrection", "secondCorrection"]) {
    const entry = {};
    let attempted = false;
    try {
      if (previousResponse) await waitForSubmission(previousResponse.TiempoEsperaEnvio);
      const generatedAt = now();
      if (stage === "original") {
        original = buildTestRecord({
          ...options,
          now: generatedAt,
          runId: `${options.runId}-DOUBLE`,
        });
        entry.record = original;
      } else {
        const correction = {
          ...original,
          DescripcionOperacion: `Double correction probe: ${stage}`,
          Subsanacion: "S",
          RechazoPrevio: "N",
          Encadenamiento: {
            RegistroAnterior: { ...previousRecord.IDFactura, Huella: previousRecord.Huella },
          },
        };
        entry.record = refreshProbeRecordGeneration(correction, generatedAt);
      }
      assertValid(entry.record);
      clearRawExchange();
      attempted = true;
      entry.response = await client.submit(cabecera, [{ RegistroAlta: entry.record }]);
      entry.exchange = rawExchange();
      const lines = entry.response.RespuestaLinea ?? [];
      entry.matchesExpectation =
        Boolean(entry.exchange?.request && entry.exchange?.reply) &&
        entry.response.EstadoEnvio === "Correcto" &&
        lines.length === 1 &&
        lines[0].EstadoRegistro === "Correcto" &&
        isDeepStrictEqual(lines[0].IDFactura, entry.record.IDFactura);
      if (entry.matchesExpectation) expectedStored = entry.record;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      if (attempted) entry.exchange = rawExchange();
      entry.matchesExpectation = false;
    }
    evidence[stage] = entry;
    report(stage, entry);
    if (!entry.matchesExpectation) {
      evidence.incomplete = true;
      evidence.stoppedAfter = stage;
      break;
    }
    previousRecord = entry.record;
    previousResponse = entry.response;
  }
  if (original) {
    const entry = {};
    try {
      const [day, month, year] = original.IDFactura.FechaExpedicionFactura.split("-");
      entry.filter = {
        Ejercicio: year,
        Periodo: month,
        NumSerieFactura: original.IDFactura.NumSerieFactura,
        FechaExpedicionFactura: `${day}-${month}-${year}`,
      };
      clearRawExchange();
      entry.response = await client.consultar(
        issuerConsultaHeader(cabecera.ObligadoEmision),
        entry.filter,
      );
      entry.exchange = rawExchange();
      assertConsultation(entry.response);
      const records = entry.response.registros;
      entry.matchesExpectation =
        Boolean(entry.exchange?.request && entry.exchange?.reply) &&
        expectedStored !== undefined &&
        entry.response.ResultadoConsulta === "ConDatos" &&
        records.length === 1 &&
        isDeepStrictEqual(records[0].IDFactura, original.IDFactura) &&
        records[0].EstadoRegistro === "Correcto" &&
        records[0].DatosRegistroFacturacion.Huella === expectedStored.Huella;
    } catch (error) {
      entry.exchange = rawExchange();
      entry.error = error instanceof Error ? error.message : String(error);
      entry.matchesExpectation = false;
    }
    evidence.consultation = entry;
    report("consultation", entry);
    if (!entry.matchesExpectation) evidence.incomplete = true;
  }
  return evidence;
}

const FINAL_CENT_PLAN = [
  ["aSale", "A", "F2", "9.90", "2.10", "12.00"],
  ["aCorrection1", "A1", "R5", "-9.90", "-2.08", "-11.98"],
  ["aCorrection2", "A2", "R5", "0.00", "-0.02", "-0.02"],
  ["bSale", "B", "F2", "10.00", "2.10", "12.10"],
  ["bCorrection1", "B1", "R5", "-5.00", "-1.05", "-6.05"],
  ["bCorrection2", "B2", "R5", "-4.98", "-1.04", "-6.02"],
  ["bCorrection3", "B3", "R5", "-0.02", "-0.01", "-0.03"],
];

export async function submitFinalCentCorrectionProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawExchange = () => undefined,
    clearRawExchange = () => {},
  } = {},
) {
  const evidence = { incomplete: false };
  let previousResponse;
  let previousRecord;
  let sale;
  for (const [stage, label, tipo, base, cuota, total] of FINAL_CENT_PLAN) {
    const entry = {};
    let attempted = false;
    try {
      if (previousResponse) await waitForSubmission(previousResponse.TiempoEsperaEnvio);
      const built = buildTestRecord({ ...options, now: now(), runId: `${options.runId}-CENT` });
      const body = { ...built };
      delete body.Destinatarios;
      const record = {
        ...body,
        IDFactura: {
          ...built.IDFactura,
          NumSerieFactura: `${built.IDFactura.NumSerieFactura.replace("CI/", `CI-${tipo}/`)}-${label}`,
        },
        RefExterna: `${built.RefExterna}-${label}`,
        DescripcionOperacion: `Final cent correction probe: ${stage}`,
        TipoFactura: tipo,
        ...(tipo === "R5"
          ? {
              TipoRectificativa: "I",
              FacturasRectificadas: { IDFacturaRectificada: [sale.IDFactura] },
            }
          : {}),
        Desglose: [
          { ...built.Desglose[0], BaseImponibleOimporteNoSujeto: base, CuotaRepercutida: cuota },
        ],
        CuotaTotal: cuota,
        ImporteTotal: total,
        ...(previousRecord
          ? {
              Encadenamiento: {
                RegistroAnterior: { ...previousRecord.IDFactura, Huella: previousRecord.Huella },
              },
            }
          : {}),
      };
      entry.record = { ...record, Huella: computeHuella(record) };
      if (tipo === "F2") sale = entry.record;
      assertValid(entry.record);
      clearRawExchange();
      attempted = true;
      entry.response = await client.submit(cabecera, [{ RegistroAlta: entry.record }]);
      entry.exchange = rawExchange();
      const lines = entry.response.RespuestaLinea ?? [];
      entry.matchesExpectation =
        Boolean(entry.exchange?.request && entry.exchange?.reply) &&
        entry.response.EstadoEnvio === "Correcto" &&
        lines.length === 1 &&
        lines[0].EstadoRegistro === "Correcto" &&
        isDeepStrictEqual(lines[0].IDFactura, entry.record.IDFactura);
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      if (attempted) entry.exchange = rawExchange();
      entry.matchesExpectation = false;
    }
    evidence[stage] = entry;
    report(stage, entry);
    if (!entry.matchesExpectation) {
      evidence.incomplete = true;
      evidence.stoppedAfter = stage;
      break;
    }
    previousRecord = entry.record;
    previousResponse = entry.response;
  }
  return evidence;
}

const ADVANCE_REST_PLAN = [
  ["case1Advance", 1, "1A", "F2", "advance", [["10.00", "45.45", "4.55"]], "4.55", "50.00"],
  [
    "case1Rest",
    1,
    "1R",
    "F2",
    "rest after the advance",
    [
      ["10.00", "-27.27", "-2.73"],
      ["21.00", "66.12", "13.88"],
    ],
    "11.15",
    "50.00",
  ],
  ["case2Advance", 2, "2A", "F1", "advance", [["10.00", "45.45", "4.55"]], "4.55", "50.00"],
  [
    "case2Rest",
    2,
    "2R",
    "F1",
    "rest after the advance",
    [
      ["10.00", "-27.27", "-2.73"],
      ["21.00", "66.12", "13.88"],
    ],
    "11.15",
    "50.00",
  ],
  [
    "case3ZeroRest",
    3,
    "3R",
    "F2",
    "the €0.00 rest with lines of opposite sign",
    [
      ["10.00", "-27.27", "-2.73"],
      ["21.00", "24.79", "5.21"],
    ],
    "2.48",
    "0.00",
  ],
  [
    "case4Rest",
    4,
    "4R",
    "F2",
    "rest, VAT not base × rate",
    [["10.00", "3.92", "0.43"]],
    "0.43",
    "4.35",
  ],
  [
    "case4Control",
    4,
    "4C",
    "F2",
    "control, the meal's own record",
    [["10.00", "6.65", "0.70"]],
    "0.70",
    "7.35",
  ],
  [
    "case5Control",
    5,
    "5C",
    "F2",
    "control with positive lines only",
    [
      ["10.00", "18.18", "1.82"],
      ["21.00", "66.12", "13.88"],
    ],
    "15.70",
    "100.00",
  ],
];

const ADVANCE_REST_STATES = ["Correcto", "AceptadoConErrores", "Incorrecto"];

function advanceRestUnverified(entry) {
  if (!entry.exchange?.request || !entry.exchange?.reply) {
    return "the raw request or reply was not captured";
  }
  const lines = entry.response.RespuestaLinea ?? [];
  if (lines.length !== 1) return `AEAT's reply has ${lines.length} lines, not 1`;
  const [line] = lines;
  if (!isDeepStrictEqual(line.IDFactura, entry.record.IDFactura)) {
    return "AEAT's reply names another invoice";
  }
  if (line.Operacion?.TipoOperacion !== "Alta") return "AEAT's reply line is not for an Alta";
  if (line.RefExterna !== undefined && line.RefExterna !== entry.record.RefExterna) {
    return "AEAT's reply line carries another RefExterna";
  }
  if (!ADVANCE_REST_STATES.includes(line.EstadoRegistro)) {
    return "AEAT's reply line gives no recognised EstadoRegistro";
  }
  return undefined;
}

export function advanceRestSummary(stage, entry) {
  const [, number, , tipo, description] = ADVANCE_REST_PLAN.find(([name]) => name === stage);
  const reason = entry.unverified ?? (entry.response ? undefined : "no answer from AEAT was read");
  const line = entry.response?.RespuestaLinea?.[0];
  return {
    case: number,
    record: `${description} (${tipo})`,
    ...(reason === undefined
      ? {
          EstadoEnvio: entry.response.EstadoEnvio,
          EstadoRegistro: line.EstadoRegistro,
          ...(line.CodigoErrorRegistro === undefined
            ? {}
            : { CodigoErrorRegistro: line.CodigoErrorRegistro }),
          ...(line.DescripcionErrorRegistro === undefined
            ? {}
            : { DescripcionErrorRegistro: line.DescripcionErrorRegistro }),
        }
      : { verdict: "unverified", reason }),
    ...(entry.error ? { error: entry.error } : {}),
  };
}

// A refused record is not in AEAT's chain, so the next one links to the last
// record AEAT kept.
export async function submitAdvanceRestProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawExchange = () => undefined,
    clearRawExchange = () => {},
  } = {},
) {
  const evidence = { incomplete: false };
  let previousResponse;
  let previousRecord;
  for (const [stage, , label, tipo, , lines, cuota, total] of ADVANCE_REST_PLAN) {
    const entry = {};
    let attempted = false;
    let answerUsable = false;
    try {
      if (previousResponse) await waitForSubmission(previousResponse.TiempoEsperaEnvio);
      const built = buildTestRecord({ ...options, now: now(), runId: `${options.runId}-REST` });
      const body = { ...built };
      if (tipo !== "F1") delete body.Destinatarios;
      const record = {
        ...body,
        IDFactura: {
          ...built.IDFactura,
          NumSerieFactura: `${built.IDFactura.NumSerieFactura.replace("CI/", `CI-${tipo}/`)}-${label}`,
        },
        RefExterna: `${built.RefExterna}-${label}`,
        DescripcionOperacion: `Advance rest probe: ${stage}`,
        TipoFactura: tipo,
        Desglose: lines.map(([rate, base, vat]) => ({
          ...built.Desglose[0],
          TipoImpositivo: rate,
          BaseImponibleOimporteNoSujeto: base,
          CuotaRepercutida: vat,
        })),
        CuotaTotal: cuota,
        ImporteTotal: total,
        ...(previousRecord
          ? {
              Encadenamiento: {
                RegistroAnterior: { ...previousRecord.IDFactura, Huella: previousRecord.Huella },
              },
            }
          : {}),
      };
      entry.record = { ...record, Huella: computeHuella(record) };
      assertValid(entry.record);
      clearRawExchange();
      attempted = true;
      entry.response = await client.submit(cabecera, [{ RegistroAlta: entry.record }]);
      entry.exchange = rawExchange();
      const unverified = advanceRestUnverified(entry);
      if (unverified !== undefined) entry.unverified = unverified;
      answerUsable = unverified === undefined;
      const state = answerUsable ? entry.response.RespuestaLinea[0].EstadoRegistro : undefined;
      entry.matchesExpectation =
        answerUsable && entry.response.EstadoEnvio === "Correcto" && state === "Correcto";
      if (state === "Correcto" || state === "AceptadoConErrores") previousRecord = entry.record;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      if (attempted) entry.exchange = rawExchange();
      entry.matchesExpectation = false;
    }
    evidence[stage] = entry;
    report(stage, entry);
    if (!answerUsable) {
      evidence.incomplete = true;
      evidence.stoppedAfter = stage;
      break;
    }
    previousResponse = entry.response;
  }
  return evidence;
}

const R5S_KINDS = {
  futureReceipt: ["Receipt", "F", "receipt dated tomorrow (F2)", "Incorrecto", 1112],
  todayReceipt: ["Receipt", "F", "receipt dated today (F2)", "Correcto"],
  refund: ["Refund", "I", "refund of 5.00 by difference (R5 I)", "Correcto"],
  dateFix: ["DateFix", "S", "date fix replacing the receipt (R5 S)", "Correcto"],
  dateFixRefund: [
    "Refund",
    "I",
    "refund of 5.00 by difference naming the date fix (R5 I)",
    "Correcto",
  ],
};

const R5S_PLAN = [
  [1, [["futureReceipt", "refund", "dateFix"]]],
  [2, [["futureReceipt"], ["refund"], ["dateFix"]]],
  [3, [["futureReceipt"], ["dateFix"]]],
  [4, [["todayReceipt"], ["refund"]]],
  [5, [["futureReceipt"], ["dateFix"], ["dateFixRefund"]]],
];

const R5S_STAGES = new Map(
  R5S_PLAN.flatMap(([number, requests]) =>
    requests.flat().map((kind) => [`case${number}${R5S_KINDS[kind][0]}`, [number, kind]]),
  ),
);

// The next Madrid day at the same wall-clock time where that time exists, so
// the generation time and the issue date name one day across a clock change.
function sameMadridTimeTomorrow(now) {
  const later = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const shift = madridClock(now).offsetMinutes - madridClock(later).offsetMinutes;
  return new Date(later.getTime() + shift * 60_000);
}

// Each case chains every record to the one before it, a refused one included,
// because the issuing system keeps its chain locally and files every record it
// wrote.
export function buildReplacementAfterCreditProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  for (const stage of stages) {
    const [number, kind] = R5S_STAGES.get(stage);
    const [, label] = R5S_KINDS[kind];
    const generatedAt = kind === "futureReceipt" ? sameMadridTimeTomorrow(now) : now;
    const { offsetMinutes } = madridClock(generatedAt);
    const corrected =
      kind === "dateFixRefund"
        ? built.find((record) => record.TipoRectificativa === "S")
        : built[0];
    const previous = built.at(-1);
    const [amount, vat, total] =
      kind === "refund" || kind === "dateFixRefund"
        ? ["-4.55", "-0.45", "-5.00"]
        : ["45.45", "4.55", "50.00"];
    const body = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: `${base.IDFactura.NumSerieFactura.replace("CI/", "CI-R5S/")}-${number}${label}`,
        FechaExpedicionFactura: formatDate(generatedAt, offsetMinutes),
      },
      RefExterna: `CI-R5S-${options.runId}-${number}${label}`,
      TipoFactura: corrected ? "R5" : "F2",
      ...(corrected
        ? {
            TipoRectificativa: label,
            FacturasRectificadas: { IDFacturaRectificada: [corrected.IDFactura] },
          }
        : {}),
      ...(kind === "dateFix"
        ? { ImporteRectificacion: { BaseRectificada: "0.00", CuotaRectificada: "0.00" } }
        : {}),
      DescripcionOperacion: `Replacement after credit probe: case ${number} ${kind}`,
      Desglose: [
        {
          ...base.Desglose[0],
          TipoImpositivo: "10.00",
          BaseImponibleOimporteNoSujeto: amount,
          CuotaRepercutida: vat,
        },
      ],
      CuotaTotal: vat,
      ImporteTotal: total,
      Encadenamiento: previous
        ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
        : { PrimerRegistro: "S" },
      FechaHoraHusoGenRegistro: formatDateTime(generatedAt, offsetMinutes),
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-R5S-${options.runId}-${number}`,
      },
    };
    delete body.Destinatarios;
    const record = { ...body, Huella: computeHuella(body) };
    assertValid(record, { now: generatedAt });
    built.push(record);
  }
  return built.slice(chain.length);
}

function envelopeStateOf(lines) {
  if (lines.every((line) => line.EstadoRegistro === "Correcto")) return "Correcto";
  if (lines.every((line) => line.EstadoRegistro === "Incorrecto")) return "Incorrecto";
  return "ParcialmenteCorrecto";
}

function verifiedReplyLines(request, records) {
  if (!request.exchange?.request || !request.exchange?.reply) {
    return { unverified: "the raw request or reply was not captured" };
  }
  if (!isSubmissionWait(request.response.TiempoEsperaEnvio)) {
    return {
      unverified: `AEAT's reply gives no usable TiempoEsperaEnvio: ${request.response.TiempoEsperaEnvioRaw ?? "(none)"}`,
    };
  }
  const lines = request.response.RespuestaLinea ?? [];
  if (lines.length !== records.length) {
    return { unverified: `AEAT's reply has ${lines.length} lines, not ${records.length}` };
  }
  const matched = [];
  for (const record of records) {
    const named = lines.filter((line) => isDeepStrictEqual(line.IDFactura, record.IDFactura));
    if (named.length !== 1) {
      return { unverified: "AEAT's reply does not name each invoice sent exactly once" };
    }
    const [line] = named;
    if (line.Operacion?.TipoOperacion !== "Alta") {
      return { unverified: "AEAT's reply line is not for an Alta" };
    }
    if (line.RefExterna !== undefined && line.RefExterna !== record.RefExterna) {
      return { unverified: "AEAT's reply line carries another RefExterna" };
    }
    if (!ADVANCE_REST_STATES.includes(line.EstadoRegistro)) {
      return { unverified: "AEAT's reply line gives no recognised EstadoRegistro" };
    }
    matched.push(line);
  }
  if (request.response.EstadoEnvio !== envelopeStateOf(matched)) {
    return {
      unverified: `AEAT's EstadoEnvio ${request.response.EstadoEnvio ?? "(none)"} disagrees with its lines`,
    };
  }
  return { lines: matched };
}

function replacementAfterCreditExpected(stage) {
  const [, , , state, code] = R5S_KINDS[R5S_STAGES.get(stage)[1]];
  return { state, code, text: code === undefined ? state : `${state} ${code}` };
}

function answerSummary(entry) {
  if (entry.notSent !== undefined) return { verdict: "not sent", reason: entry.notSent };
  const reason = entry.unverified ?? (entry.line ? undefined : "no answer from AEAT was read");
  const { line } = entry;
  return {
    ...(reason === undefined
      ? {
          ...(entry.EstadoEnvio === undefined ? {} : { EstadoEnvio: entry.EstadoEnvio }),
          EstadoRegistro: line.EstadoRegistro,
          ...(line.CodigoErrorRegistro === undefined
            ? {}
            : { CodigoErrorRegistro: line.CodigoErrorRegistro }),
          ...(line.DescripcionErrorRegistro === undefined
            ? {}
            : { DescripcionErrorRegistro: line.DescripcionErrorRegistro }),
        }
      : { verdict: "unverified", reason }),
    ...(entry.error ? { error: entry.error } : {}),
  };
}

export function replacementAfterCreditSummary(stage, entry) {
  const [number, kind] = R5S_STAGES.get(stage);
  return {
    case: number,
    record: R5S_KINDS[kind][2],
    expected: replacementAfterCreditExpected(stage).text,
    ...answerSummary(entry),
  };
}

export function replacementAfterCreditPassed(evidence) {
  return (
    !evidence.incomplete &&
    [...R5S_STAGES.keys()].every(
      (stage) =>
        evidence[stage]?.matchesExpectation === true &&
        evidence.consulta?.[stage]?.matchesExpectation === true,
    )
  );
}

async function lookupSentRecord(
  client,
  header,
  record,
  submittedState,
  day = record.FechaOperacion ?? record.IDFactura.FechaExpedicionFactura,
) {
  const [, month, year] = day.split("-");
  const entry = { filter: minimalIssuerConsultaFilter(record, year, month) };
  try {
    const result = await client.consultar(header, entry.filter);
    assertConsultation(result);
    entry.ResultadoConsulta = result.ResultadoConsulta;
    entry.RegistrosEncontrados = result.registros.length;
    entry.IndicadorPaginacion = result.IndicadorPaginacion;
    if (result.ResultadoConsulta === "SinDatos" && result.IndicadorPaginacion !== "N") {
      entry.unanswered = "AEAT's lookup says it found nothing but offers another page";
      entry.matchesExpectation = false;
      return entry;
    }
    let found;
    if (result.ResultadoConsulta === "ConDatos") {
      [found] = result.registros;
      if (
        result.registros.length !== 1 ||
        result.IndicadorPaginacion !== "N" ||
        !isDeepStrictEqual(found.IDFactura, record.IDFactura)
      ) {
        entry.unanswered =
          "AEAT's lookup does not return exactly one row for the invoice asked about";
        entry.found = result.registros.map((row) => row.IDFactura);
        entry.matchesExpectation = false;
        return entry;
      }
      entry.EstadoRegistro = found.EstadoRegistro;
      if (found.CodigoErrorRegistro !== undefined) {
        entry.CodigoErrorRegistro = found.CodigoErrorRegistro;
        entry.DescripcionErrorRegistro = found.DescripcionErrorRegistro;
      }
      entry.Huella = found.DatosRegistroFacturacion?.Huella;
    }
    entry.matchesExpectation =
      submittedState === "Correcto"
        ? found?.EstadoRegistro === "Correcto" && entry.Huella === record.Huella
        : submittedState !== "Incorrecto" || found === undefined;
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
    entry.matchesExpectation = false;
  }
  return entry;
}

const R5S_CASES = R5S_PLAN.map(([number, requests]) =>
  requests.map((kinds) => kinds.map((kind) => `case${number}${R5S_KINDS[kind][0]}`)),
);

export function submitReplacementAfterCreditProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: R5S_CASES,
      build: buildReplacementAfterCreditProbeRecords,
      expected: replacementAfterCreditExpected,
    },
    hooks,
  );
}

const NOT_SENT_AFTER_MISMATCH =
  "not sent: an earlier record in its case was not answered as expected";

// Each case is its own chain; each request's records are built after the wait
// before it, because AEAT answered 2004 for a record generated over 240
// seconds before it arrived. A stage whose `expected` is undefined is reported
// without a verdict. With `stopCaseOnMismatch`, a case sends nothing more once
// a line is answered otherwise, unless `carriesOn(stage, line)` returns true.
async function submitChainedProbe(
  client,
  cabecera,
  options,
  probe,
  {
    report = () => {},
    reportConsulta = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawExchange = () => undefined,
    clearRawExchange = () => {},
  } = {},
) {
  const evidence = { incomplete: false, requests: [] };
  const sent = [];
  let previousResponse;
  submitting: for (const requests of probe.cases) {
    const chain = [];
    let caseStopped = false;
    for (const stages of requests) {
      if (caseStopped) {
        const entries = stages.map((stage) => {
          evidence[stage] = { notSent: NOT_SENT_AFTER_MISMATCH, matchesExpectation: false };
          return [stage, evidence[stage]];
        });
        report({ stages, notSent: NOT_SENT_AFTER_MISMATCH }, entries);
        continue;
      }
      const request = { stages };
      const entries = stages.map(() => ({}));
      let attempted = false;
      let checked = {};
      try {
        if (previousResponse) await waitForSubmission(previousResponse.TiempoEsperaEnvio);
        const batch = probe.build(options, stages, now(), chain);
        chain.push(...batch);
        for (const [i, record] of batch.entries()) entries[i].record = record;
        clearRawExchange();
        attempted = true;
        sent.push(...stages);
        request.response = await client.submit(
          cabecera,
          batch.map((record) => ({ RegistroAlta: record })),
        );
        request.exchange = rawExchange();
        checked = verifiedReplyLines(request, batch);
        if (checked.unverified !== undefined) request.unverified = checked.unverified;
      } catch (error) {
        request.error = error instanceof Error ? error.message : String(error);
        if (attempted) request.exchange = rawExchange();
      }
      for (const [i, stage] of stages.entries()) {
        const entry = entries[i];
        if (checked.lines) {
          const line = checked.lines[i];
          const expected = probe.expected(stage);
          entry.EstadoEnvio = request.response.EstadoEnvio;
          entry.line = line;
          if (expected !== undefined) {
            entry.matchesExpectation =
              line.EstadoRegistro === expected.state &&
              (expected.code === undefined || Number(line.CodigoErrorRegistro) === expected.code);
          }
        } else {
          if (request.unverified !== undefined) entry.unverified = request.unverified;
          if (request.error !== undefined) entry.error = request.error;
          entry.matchesExpectation = false;
        }
        evidence[stage] = entry;
      }
      evidence.requests.push(request);
      report(
        request,
        stages.map((stage, i) => [stage, entries[i]]),
      );
      if (!checked.lines) {
        evidence.incomplete = true;
        evidence.stoppedAfter = stages.at(-1);
        break submitting;
      }
      previousResponse = request.response;
      caseStopped =
        probe.stopCaseOnMismatch === true &&
        stages.some(
          (stage, i) =>
            entries[i].matchesExpectation === false &&
            probe.carriesOn?.(stage, entries[i].line) !== true,
        );
    }
  }
  evidence.consulta = {};
  const consultaCabecera = issuerConsultaHeader(cabecera.ObligadoEmision);
  for (const stage of sent) {
    const { record, line } = evidence[stage];
    const entry = await lookupSentRecord(client, consultaCabecera, record, line?.EstadoRegistro);
    if (entry.error !== undefined || entry.unanswered !== undefined) evidence.incomplete = true;
    evidence.consulta[stage] = entry;
    reportConsulta(stage, entry);
  }
  return evidence;
}

const CANJE_STAGES = {
  caseAReceipt: ["a", "receipt dated today (F2)", "Correcto"],
  caseAInvoice: ["a", "full invoice dated today replacing the receipt (F3)", "Correcto"],
  caseBReceipt: ["b", "receipt dated yesterday (F2)", "Correcto"],
  caseBInvoice: [
    "b",
    "full invoice dated today replacing the receipt, carrying the sale's date (F3)",
    "Correcto",
  ],
  caseCInvoice: ["c", "full invoice replacing a receipt never sent (F3)", undefined],
};

const CANJE_CASES = [
  [["caseAReceipt"], ["caseAInvoice"]],
  [["caseBReceipt"], ["caseBInvoice"]],
  [["caseCInvoice"]],
];

export function buildCanjeProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const { offsetMinutes } = madridClock(now);
  const today = formatDate(now, offsetMinutes);
  const built = [...chain];
  for (const stage of stages) {
    const letter = stage[4];
    const invoice = stage.endsWith("Invoice");
    const serial = (series) =>
      `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-F3-${series}/`)}-${letter}`;
    const replaced = invoice
      ? (built.find((record) => record.TipoFactura === "F2")?.IDFactura ?? {
          IDEmisorFactura: options.nif,
          NumSerieFactura: serial("FS"),
          FechaExpedicionFactura: today,
        })
      : undefined;
    if (stage === "caseAInvoice" && replaced.FechaExpedicionFactura !== today) {
      throw new Error(
        `Case (a)'s receipt was dated ${replaced.FechaExpedicionFactura} but its full invoice would have been dated ${today}: the Madrid day changed between them, so nothing more was sent; run again away from Madrid midnight`,
      );
    }
    if (
      stage === "caseBInvoice" &&
      replaced.FechaExpedicionFactura !== previousSpanishCalendarDate(today)
    ) {
      throw new Error(
        `Case (b)'s receipt was dated ${replaced.FechaExpedicionFactura} but its full invoice would have been dated ${today}, not the day after it: the Madrid day changed between them, so nothing more was sent; run again away from Madrid midnight`,
      );
    }
    const previous = built.at(-1);
    const body = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: serial(invoice ? "FF" : "FS"),
        FechaExpedicionFactura:
          stage === "caseBReceipt" ? previousSpanishCalendarDate(today) : today,
      },
      RefExterna: `CI-F3-${options.runId}-${letter.toUpperCase()}${invoice ? "F3" : "F2"}`,
      TipoFactura: invoice ? "F3" : "F2",
      ...(invoice ? { FacturasSustituidas: { IDFacturaSustituida: [replaced] } } : {}),
      ...(stage === "caseBInvoice" ? { FechaOperacion: replaced.FechaExpedicionFactura } : {}),
      DescripcionOperacion: `Canje probe: case ${letter} ${invoice ? "F3" : "F2"}`,
      Desglose: [
        {
          ...base.Desglose[0],
          TipoImpositivo: "10.00",
          BaseImponibleOimporteNoSujeto: "45.45",
          CuotaRepercutida: "4.55",
        },
      ],
      CuotaTotal: "4.55",
      ImporteTotal: "50.00",
      Encadenamiento: previous
        ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
        : { PrimerRegistro: "S" },
      FechaHoraHusoGenRegistro: formatDateTime(now, offsetMinutes),
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-F3-${options.runId}-${letter.toUpperCase()}`,
      },
    };
    if (!invoice) delete body.Destinatarios;
    const record = { ...body, Huella: computeHuella(body) };
    assertValid(record, { now });
    built.push(record);
  }
  return built.slice(chain.length);
}

function canjeExpected(stage) {
  const state = CANJE_STAGES[stage][2];
  return state === undefined ? undefined : { state };
}

export function canjeSummary(stage, entry) {
  const [letter, record, state] = CANJE_STAGES[stage];
  return {
    case: letter,
    record,
    expected: state ?? "reported only",
    ...answerSummary(entry),
  };
}

export function canjePassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(CANJE_STAGES)
      .filter((stage) => canjeExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

export function submitCanjeProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    { cases: CANJE_CASES, build: buildCanjeProbeRecords, expected: canjeExpected },
    hooks,
  );
}

const NINE_AT_TEN = [["10.00", "8.18", "0.82"]];
const SIX_AT_TEN = [["10.00", "5.45", "0.55"]];

const RESTATEMENT_STAGES = {
  caseAReceipt: { record: "receipt of 9.00 (F2)", type: "F2", lines: NINE_AT_TEN },
  caseARestatement: {
    record: "restatement to 6.00 naming the receipt, rectified 8.18 + 0.82 (R5 S)",
    type: "R5",
    names: "caseAReceipt",
    lines: SIX_AT_TEN,
    rectified: ["8.18", "0.82"],
  },
  caseBRestatement: {
    record: "restatement to 3.00 naming case A's restatement, rectified 5.45 + 0.55 (R5 S)",
    type: "R5",
    names: "caseARestatement",
    lines: [["10.00", "2.73", "0.27"]],
    rectified: ["5.45", "0.55"],
  },
  caseERefund: {
    record: "correction of -3.00 by differences naming case B's restatement (R5 I)",
    type: "R5",
    names: "caseBRestatement",
    lines: [["10.00", "-2.73", "-0.27"]],
  },
  caseCInvoice: {
    record: "full invoice of 121.00 at 21% dated yesterday (F1)",
    type: "F1",
    day: -1,
    lines: [["21.00", "100.00", "21.00"]],
  },
  caseCRestatement: {
    record:
      "restatement to 60.50 naming the full invoice, rectified 100.00 + 21.00, carrying FechaOperacion (R1 S)",
    type: "R1",
    names: "caseCInvoice",
    operation: true,
    lines: [["21.00", "50.00", "10.50"]],
    rectified: ["100.00", "21.00"],
  },
  caseDReceipt: { record: "receipt of 9.00 (F2)", type: "F2", lines: NINE_AT_TEN },
  caseDRefund: {
    record: "correction of -9.00 by differences naming the receipt (R5 I)",
    type: "R5",
    names: "caseDReceipt",
    lines: [["10.00", "-8.18", "-0.82"]],
  },
  caseFReceipt: {
    record: "receipt of 6.00 at 10% and 3.63 at 21% (F2)",
    type: "F2",
    lines: [...SIX_AT_TEN, ["21.00", "3.00", "0.63"]],
  },
  caseFRestatement: {
    record: "restatement to 6.00 at 10% only, rectified 8.45 + 1.18 over both rates (R5 S)",
    type: "R5",
    names: "caseFReceipt",
    lines: SIX_AT_TEN,
    rectified: ["8.45", "1.18"],
  },
  caseGReceipt: {
    record: "receipt of 9.00 dated yesterday (F2)",
    type: "F2",
    day: -1,
    lines: NINE_AT_TEN,
  },
  caseGRestatement: {
    record:
      "restatement to 6.00 today naming the receipt, rectified 8.18 + 0.82, carrying FechaOperacion (R5 S)",
    type: "R5",
    names: "caseGReceipt",
    operation: true,
    lines: SIX_AT_TEN,
    rectified: ["8.18", "0.82"],
  },
  caseIReceipt: {
    record: "receipt of 9.00 dated tomorrow (F2)",
    type: "F2",
    day: 1,
    lines: NINE_AT_TEN,
    state: "Incorrecto",
    code: 1112,
  },
  caseIReplacement: {
    record: "replacement of the refused receipt, 9.00, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseIReceipt",
    lines: NINE_AT_TEN,
    rectified: ["0.00", "0.00"],
  },
  caseIRestatement: {
    record: "restatement to 6.00 naming the replacement, rectified 8.18 + 0.82 (R5 S)",
    type: "R5",
    names: "caseIReplacement",
    lines: SIX_AT_TEN,
    rectified: ["8.18", "0.82"],
  },
  caseHReceipt: {
    record: "receipt of 9.00 dated tomorrow (F2)",
    type: "F2",
    day: 1,
    lines: NINE_AT_TEN,
    state: null,
  },
  caseHRestatement: {
    record: "restatement to 6.00 naming the receipt dated tomorrow, rectified 8.18 + 0.82 (R5 S)",
    type: "R5",
    names: "caseHReceipt",
    lines: SIX_AT_TEN,
    rectified: ["8.18", "0.82"],
    state: null,
  },
  caseJReceipt: {
    record: "receipt of 9.00 dated tomorrow (F2)",
    type: "F2",
    day: 1,
    lines: NINE_AT_TEN,
    state: "Incorrecto",
    code: 1112,
  },
  caseJRestatement: {
    record: "restatement to 6.00 naming the refused receipt, rectified 8.18 + 0.82 (R5 S)",
    type: "R5",
    names: "caseJReceipt",
    lines: SIX_AT_TEN,
    rectified: ["8.18", "0.82"],
  },
  caseJReplacement: {
    record: "replacement of the refused receipt, 9.00, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseJReceipt",
    lines: NINE_AT_TEN,
    rectified: ["0.00", "0.00"],
  },
  caseJRefund: {
    record: "correction of -1.00 by differences naming the replacement (R5 I)",
    type: "R5",
    names: "caseJReplacement",
    lines: [["10.00", "-0.91", "-0.09"]],
  },
  caseKInvoice: {
    record: "full invoice of 12.10 at 21% to the recipient dated tomorrow (F1)",
    type: "F1",
    day: 1,
    lines: [["21.00", "10.00", "2.10"]],
    state: "Incorrecto",
    code: 1112,
  },
  caseKRestatement: {
    record: "restatement to 6.05 naming the refused full invoice, rectified 10.00 + 2.10 (R1 S)",
    type: "R1",
    names: "caseKInvoice",
    lines: [["21.00", "5.00", "1.05"]],
    rectified: ["10.00", "2.10"],
  },
  caseKReplacement: {
    record: "replacement of the refused full invoice, 12.10, rectified 0.00 + 0.00 (R4 S)",
    type: "R4",
    names: "caseKInvoice",
    lines: [["21.00", "10.00", "2.10"]],
    rectified: ["0.00", "0.00"],
  },
  caseKRefund: {
    record: "correction of -1.21 by differences naming the replacement (R1 I)",
    type: "R1",
    names: "caseKReplacement",
    lines: [["21.00", "-1.00", "-0.21"]],
  },
};

const RESTATEMENT_CASES = [
  [["caseAReceipt"], ["caseARestatement"], ["caseBRestatement"], ["caseERefund"]],
  [["caseCInvoice"], ["caseCRestatement"]],
  [["caseDReceipt"], ["caseDRefund"]],
  [["caseFReceipt"], ["caseFRestatement"]],
  [["caseGReceipt"], ["caseGRestatement"]],
  [["caseIReceipt"], ["caseIReplacement"], ["caseIRestatement"]],
  [["caseHReceipt"], ["caseHRestatement"]],
  [["caseJReceipt"], ["caseJRestatement"], ["caseJReplacement"], ["caseJRefund"]],
  [["caseKInvoice"], ["caseKRestatement"], ["caseKReplacement"], ["caseKRefund"]],
];

const RESTATEMENT_CHAIN_START = new Map(
  RESTATEMENT_CASES.flatMap((requests) => requests.flat().map((stage) => [stage, requests[0][0]])),
);

const RESTATEMENT_SERIES = { F2: "FS", F1: "FF", R5: "RS", R1: "RF", R4: "RF" };

function restatementSerialEnd(stage) {
  const kind = stage.slice(5);
  return `${stage[4]}${{ Restatement: "S", Refund: "I", Replacement: "Q" }[kind] ?? ""}`;
}

const LAST_DAY_OF_LAST_MONTH = "the last day of last month";

function madridDayFrom(now, days) {
  const today = formatDate(now, madridClock(now).offsetMinutes);
  if (days === LAST_DAY_OF_LAST_MONTH) return previousSpanishCalendarDate(`01${today.slice(2)}`);
  if (days === -1) return previousSpanishCalendarDate(today);
  if (days === 1) {
    const tomorrow = sameMadridTimeTomorrow(now);
    return formatDate(tomorrow, madridClock(tomorrow).offsetMinutes);
  }
  return today;
}

function centsSum(values) {
  return (values.reduce((sum, value) => sum + Math.round(Number(value) * 100), 0) / 100).toFixed(2);
}

// A record built after the Madrid day changed would no longer ask its case's question.
function assertChainDay(built, now, day, label) {
  if (built.length === 0) return;
  const began = built[0].IDFactura.FechaExpedicionFactura;
  if (began !== madridDayFrom(now, day)) {
    const relation = { [-1]: ", not the day after it", 1: ", not the day before it" }[day];
    throw new Error(
      `Case (${label})'s chain began with a record dated ${began}, but this one would be dated ${madridDayFrom(now, 0)}${relation ?? ""}: the Madrid day changed between them, so nothing more was sent; run again away from Madrid midnight`,
    );
  }
}

function chainedProbeRecord(
  base,
  {
    serial,
    issueDate,
    reference,
    type,
    named,
    rectified,
    operationDate,
    description,
    lines,
    previous,
    generatedAt,
    installation,
    recipient,
    validated = true,
  },
) {
  const { offsetMinutes } = madridClock(generatedAt);
  const body = {
    ...base,
    IDFactura: { ...base.IDFactura, NumSerieFactura: serial, FechaExpedicionFactura: issueDate },
    RefExterna: reference,
    TipoFactura: type,
    ...(type.startsWith("R")
      ? {
          TipoRectificativa: rectified ? "S" : "I",
          FacturasRectificadas: { IDFacturaRectificada: [named.IDFactura] },
        }
      : {}),
    ...(rectified
      ? { ImporteRectificacion: { BaseRectificada: rectified[0], CuotaRectificada: rectified[1] } }
      : {}),
    ...(operationDate ? { FechaOperacion: operationDate } : {}),
    DescripcionOperacion: description,
    Desglose: lines.map(([rate, amount, vat]) => ({
      ...base.Desglose[0],
      TipoImpositivo: rate,
      BaseImponibleOimporteNoSujeto: amount,
      CuotaRepercutida: vat,
    })),
    CuotaTotal: centsSum(lines.map(([, , vat]) => vat)),
    ImporteTotal: centsSum(lines.flatMap(([, amount, vat]) => [amount, vat])),
    Encadenamiento: previous
      ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
      : { PrimerRegistro: "S" },
    FechaHoraHusoGenRegistro: formatDateTime(generatedAt, offsetMinutes),
    SistemaInformatico: { ...base.SistemaInformatico, NumeroInstalacion: installation },
  };
  if (["F2", "R5"].includes(type)) delete body.Destinatarios;
  else if (recipient) body.Destinatarios = { IDDestinatario: [recipient] };
  const record = { ...body, Huella: computeHuella(body) };
  if (validated) assertValid(record, { now: generatedAt });
  return record;
}

function namedRecord(built, stage, names, serialOf) {
  if (names === undefined) return undefined;
  const named = built.find((record) => record.IDFactura.NumSerieFactura === serialOf(names));
  if (named === undefined) throw new Error(`${stage} must be built after ${names} in its chain`);
  return named;
}

export function buildRestatementProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-RST-${RESTATEMENT_SERIES[RESTATEMENT_STAGES[stage].type]}/`)}-${restatementSerialEnd(stage)}`;
  for (const stage of stages) {
    const spec = RESTATEMENT_STAGES[stage];
    const letter = stage[4].toLowerCase();
    const start = RESTATEMENT_CHAIN_START.get(stage);
    assertChainDay(built, now, RESTATEMENT_STAGES[start].day ?? 0, letter);
    const named = namedRecord(built, stage, spec.names, serialOf);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, spec.day ?? 0),
        reference: `CI-RST-${options.runId}-${restatementSerialEnd(stage)}`,
        type: spec.type,
        named,
        rectified: spec.rectified,
        operationDate: spec.operation ? named.IDFactura.FechaExpedicionFactura : undefined,
        description: `Restatement probe: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: spec.day === 1 ? sameMadridTimeTomorrow(now) : now,
        installation: `CI-RST-${options.runId}-${start[4]}`,
      }),
    );
  }
  return built.slice(chain.length);
}

function restatementExpected(stage) {
  const { state = "Correcto", code } = RESTATEMENT_STAGES[stage];
  if (state === null) return undefined;
  return { state, code, text: code === undefined ? state : `${state} ${code}` };
}

export function restatementSummary(stage, entry) {
  return {
    case: stage[4].toLowerCase(),
    record: RESTATEMENT_STAGES[stage].record,
    expected: restatementExpected(stage)?.text ?? "reported only",
    ...answerSummary(entry),
  };
}

export function restatementPassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(RESTATEMENT_STAGES)
      .filter((stage) => restatementExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

export function restatementDecisions(evidence) {
  const answers = (stages) =>
    Object.fromEntries(stages.map((stage) => [stage, answerSummary(evidence[stage] ?? {})]));
  const receipt = evidence.caseHReceipt?.line;
  // A refused record's lookup matches only when it finds nothing.
  const receiptRefused =
    receipt?.EstadoRegistro === "Incorrecto" &&
    Number(receipt.CodigoErrorRegistro) === 1112 &&
    evidence.consulta?.caseHReceipt?.matchesExpectation === true;
  return {
    fechaOperacionOnRestatement: answers(["caseCRestatement", "caseGRestatement"]),
    restatementNamingRefusedReceipt: {
      receiptRefused,
      ...answers(["caseHReceipt", "caseHRestatement"]),
    },
    correctionAfterRestatedRefusedReceipt: answers([
      "caseJReceipt",
      "caseJRestatement",
      "caseJReplacement",
      "caseJRefund",
    ]),
    correctionAfterRestatedRefusedFullInvoice: answers([
      "caseKInvoice",
      "caseKRestatement",
      "caseKReplacement",
      "caseKRefund",
    ]),
  };
}

export function submitRestatementProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: RESTATEMENT_CASES,
      build: buildRestatementProbeRecords,
      expected: restatementExpected,
    },
    hooks,
  );
}

const TICKET_AT_TEN = [["10.00", "45.00", "4.50"]];
const RESTATED_AT_TEN = [["10.00", "15.00", "1.50"]];
const MIXED_TICKET = [
  ["10.00", "-27.27", "-2.73"],
  ["21.00", "66.12", "13.88"],
];

const BACK_OUT_STAGES = {
  caseADeposit: {
    record: "deposit receipt of 22.00 (F2)",
    end: "AD",
    type: "F2",
    lines: [["10.00", "20.00", "2.00"]],
  },
  caseATicket: {
    record: "table's ticket of 49.50, the deposit taken off (F2)",
    end: "AT",
    type: "F2",
    lines: TICKET_AT_TEN,
  },
  caseABackOut: {
    record: "deposit backed out, -22.00 by differences naming the deposit (R5 I)",
    end: "AI",
    type: "R5",
    names: "caseADeposit",
    lines: [["10.00", "-20.00", "-2.00"]],
  },
  caseARestatement: {
    record: "ticket restated to 16.50 naming the ticket, rectified 45.00 + 4.50 (R5 S)",
    end: "AS",
    type: "R5",
    names: "caseATicket",
    lines: RESTATED_AT_TEN,
    rectified: ["45.00", "4.50"],
  },
  caseBTicket: {
    record: "table's ticket of 20.00 after a 100.00 deposit (F2)",
    end: "BT",
    type: "F2",
    lines: [["10.00", "18.18", "1.82"]],
  },
  caseBRestatement: {
    record: "ticket restated upwards to 90.00 naming the ticket, rectified 18.18 + 1.82 (R5 S)",
    end: "BS",
    type: "R5",
    names: "caseBTicket",
    lines: [["10.00", "81.82", "8.18"]],
    rectified: ["18.18", "1.82"],
  },
  caseCTicket: { record: "ticket of 49.50 (F2)", end: "CT", type: "F2", lines: TICKET_AT_TEN },
  caseCToZero: {
    record: "correction of -49.50 by differences naming the ticket (R5 I)",
    end: "CI",
    type: "R5",
    names: "caseCTicket",
    lines: [["10.00", "-45.00", "-4.50"]],
  },
  caseCUpwards: {
    record: "correction of +16.50 by differences naming the ticket, after it went to zero (R5 I)",
    end: "CP",
    type: "R5",
    names: "caseCTicket",
    lines: RESTATED_AT_TEN,
  },
  caseDTicket: {
    record: "ticket of 50.00, 10% -27.27 - 2.73 and 21% 66.12 + 13.88 (F2)",
    end: "DT",
    type: "F2",
    lines: MIXED_TICKET,
  },
  caseDRestatement: {
    record:
      "ticket restated to 40.00, 10% 18.18 + 1.82 and 21% 16.53 + 3.47, naming the ticket, rectified 38.85 + 11.15 (R5 S)",
    end: "DS",
    type: "R5",
    names: "caseDTicket",
    lines: [
      ["10.00", "18.18", "1.82"],
      ["21.00", "16.53", "3.47"],
    ],
    rectified: ["38.85", "11.15"],
  },
  caseETicket: { record: "ticket of 49.50 (F2)", end: "ET", type: "F2", lines: TICKET_AT_TEN },
  caseEToZero: {
    record: "correction of -49.50 by differences naming the ticket (R5 I)",
    end: "EI",
    type: "R5",
    names: "caseETicket",
    lines: [["10.00", "-45.00", "-4.50"]],
  },
  caseEZero: {
    record: "correction of 0.00 by differences, 10% 0.00 + 0.00, naming the ticket (R5 I)",
    end: "EZ",
    type: "R5",
    names: "caseETicket",
    lines: [["10.00", "0.00", "0.00"]],
    state: null,
  },
  caseEOpposite: {
    record:
      "correction of 0.00 by differences, 10% +45.45 + 4.55 and 21% -41.32 - 8.68, naming the ticket (R5 I)",
    end: "EO",
    type: "R5",
    names: "caseETicket",
    lines: [
      ["10.00", "45.45", "4.55"],
      ["21.00", "-41.32", "-8.68"],
    ],
    state: null,
  },
  caseFInvoice: {
    record: "deposit as a full invoice of 22.00 to the recipient (F1)",
    end: "FF",
    type: "F1",
    lines: [["10.00", "20.00", "2.00"]],
  },
  caseFCredit: {
    record:
      "deposit backed out, -22.00 by differences naming the full invoice, to the recipient (R4 I)",
    end: "FC",
    type: "R4",
    names: "caseFInvoice",
    lines: [["10.00", "-20.00", "-2.00"]],
  },
  caseGTicket: {
    record: "ticket of 50.00, 10% -27.27 - 2.73 and 21% 66.12 + 13.88 (F2)",
    end: "GT",
    type: "F2",
    lines: MIXED_TICKET,
  },
  caseGFirst: {
    record: "correction of -50.00 by differences at 21%, -41.32 - 8.68, naming the ticket (R5 I)",
    end: "GI",
    type: "R5",
    names: "caseGTicket",
    lines: [["21.00", "-41.32", "-8.68"]],
  },
  caseGSecond: {
    record:
      "correction of +40.00 by differences, 10% +45.45 + 4.55 and 21% -8.27 - 1.73, naming the ticket (R5 I)",
    end: "GP",
    type: "R5",
    names: "caseGTicket",
    lines: [
      ["10.00", "45.45", "4.55"],
      ["21.00", "-8.27", "-1.73"],
    ],
  },
  caseHInvoice: {
    record: "table's ticket as a full invoice of 20.00 to the recipient (F1)",
    end: "HF",
    type: "F1",
    lines: [["10.00", "18.18", "1.82"]],
  },
  caseHUpwards: {
    record: "correction of +70.00 by differences naming the full invoice, to the recipient (R1 I)",
    end: "HP",
    type: "R1",
    names: "caseHInvoice",
    lines: [["10.00", "63.64", "6.36"]],
  },
};

const BACK_OUT_CASES = [
  [["caseADeposit"], ["caseATicket"], ["caseABackOut"], ["caseARestatement"]],
  [["caseBTicket"], ["caseBRestatement"]],
  [["caseCTicket"], ["caseCToZero"], ["caseCUpwards"]],
  [["caseDTicket"], ["caseDRestatement"]],
  [["caseETicket"], ["caseEToZero"], ["caseEZero"], ["caseEOpposite"]],
  [["caseFInvoice"], ["caseFCredit"]],
  [["caseGTicket"], ["caseGFirst"], ["caseGSecond"]],
  [["caseHInvoice"], ["caseHUpwards"]],
];

const BACK_OUT_SERIES = { F2: "FS", F1: "FF", R5: "RS", R4: "R4", R1: "RF" };

export function buildBackOutProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-ABO-${BACK_OUT_SERIES[BACK_OUT_STAGES[stage].type]}/`)}-${BACK_OUT_STAGES[stage].end}`;
  for (const stage of stages) {
    const spec = BACK_OUT_STAGES[stage];
    const letter = stage[4];
    assertChainDay(built, now, 0, letter);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, 0),
        reference: `CI-ABO-${options.runId}-${spec.end}`,
        type: spec.type,
        named: namedRecord(built, stage, spec.names, serialOf),
        rectified: spec.rectified,
        description: `Advance back-out probe: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: now,
        installation: `CI-ABO-${options.runId}-${letter}`,
      }),
    );
  }
  return built.slice(chain.length);
}

function backOutExpected(stage) {
  const { state = "Correcto" } = BACK_OUT_STAGES[stage];
  if (state === null) return undefined;
  return { state, text: state };
}

export function backOutSummary(stage, entry) {
  return {
    case: stage[4],
    record: BACK_OUT_STAGES[stage].record,
    expected: backOutExpected(stage)?.text ?? "reported only",
    ...answerSummary(entry),
  };
}

export function backOutPassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(BACK_OUT_STAGES)
      .filter((stage) => backOutExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

function lookupSummary(entry, sent) {
  if (entry === undefined) return { verdict: "not looked up" };
  const reason = entry.error ?? entry.unanswered;
  if (reason !== undefined) return { verdict: "unanswered", reason };
  if (entry.ResultadoConsulta === "SinDatos") return { foundOnce: false };
  return {
    foundOnce: true,
    EstadoRegistro: entry.EstadoRegistro,
    ...(entry.CodigoErrorRegistro === undefined
      ? {}
      : { CodigoErrorRegistro: entry.CodigoErrorRegistro }),
    sameHashAsSent: entry.Huella === sent?.Huella,
  };
}

export function backOutDecisions(evidence) {
  const verified = (stage) =>
    evidence[stage]?.matchesExpectation === true &&
    evidence.consulta?.[stage]?.matchesExpectation === true;
  const answers = (stages) =>
    Object.fromEntries(
      stages.map((stage) => [
        stage,
        {
          ...answerSummary(evidence[stage] ?? {}),
          lookup: lookupSummary(evidence.consulta?.[stage], evidence[stage]?.record),
        },
      ]),
    );
  return {
    zeroCorrectionsAfterCorrectionToZero: {
      ticketAndCorrectionToZeroVerified: verified("caseETicket") && verified("caseEToZero"),
      ...answers(["caseEZero", "caseEOpposite"]),
    },
  };
}

export function submitBackOutProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    { cases: BACK_OUT_CASES, build: buildBackOutProbeRecords, expected: backOutExpected },
    hooks,
  );
}

const RECEIPT_AT_TEN = [["10.00", "15.00", "1.50"]];
const INVOICE_AT_TWENTY_ONE = [["21.00", "100.00", "21.00"]];

const REOPEN_INCREASE_STAGES = {
  caseAReceipt: {
    record: "receipt of 16.50, 15.00 + 1.50 at 10% (F2)",
    end: "AR",
    type: "F2",
    lines: RECEIPT_AT_TEN,
  },
  caseARestatement: {
    record:
      "receipt restated upwards to 18.70, 17.00 + 1.70 at 10%, naming the receipt, rectified 15.00 + 1.50 (R5 S)",
    end: "AS",
    type: "R5",
    names: "caseAReceipt",
    lines: [["10.00", "17.00", "1.70"]],
    rectified: ["15.00", "1.50"],
  },
  caseBReceipt: {
    record: "receipt of 16.50, 15.00 + 1.50 at 10% (F2)",
    end: "BR",
    type: "F2",
    lines: RECEIPT_AT_TEN,
  },
  caseBRestatement: {
    record:
      "receipt restated to 18.92 at a new rate, 10% 15.00 + 1.50 and 21% 2.00 + 0.42, naming the receipt, rectified 15.00 + 1.50 (R5 S)",
    end: "BS",
    type: "R5",
    names: "caseBReceipt",
    lines: [
      ["10.00", "15.00", "1.50"],
      ["21.00", "2.00", "0.42"],
    ],
    rectified: ["15.00", "1.50"],
  },
  caseCInvoice: {
    record: "full invoice of 121.00, 100.00 + 21.00 at 21%, to the recipient (F1)",
    end: "CF",
    type: "F1",
    lines: INVOICE_AT_TWENTY_ONE,
  },
  caseCRestatement: {
    record:
      "full invoice restated upwards to 145.20, 120.00 + 25.20 at 21%, naming the full invoice, rectified 100.00 + 21.00, to the recipient (R1 S)",
    end: "CS",
    type: "R1",
    names: "caseCInvoice",
    lines: [["21.00", "120.00", "25.20"]],
    rectified: ["100.00", "21.00"],
  },
  caseDInvoice: {
    record: "full invoice of 121.00, 100.00 + 21.00 at 21%, to the recipient (F1)",
    end: "DF",
    type: "F1",
    lines: INVOICE_AT_TWENTY_ONE,
  },
  caseDRestatement: {
    record:
      "full invoice restated to 143.00 at a new rate, 21% 100.00 + 21.00 and 10% 20.00 + 2.00, naming the full invoice, rectified 100.00 + 21.00, to the recipient (R1 S)",
    end: "DS",
    type: "R1",
    names: "caseDInvoice",
    lines: [
      ["21.00", "100.00", "21.00"],
      ["10.00", "20.00", "2.00"],
    ],
    rectified: ["100.00", "21.00"],
  },
  caseEReceipt: {
    record: "receipt of 11.06, 10.05 + 1.01 at 10% (F2)",
    end: "ER",
    type: "F2",
    lines: [["10.00", "10.05", "1.01"]],
  },
  caseERestatement: {
    record:
      "receipt restated upwards to 14.41, 13.10 + 1.31 at 10%, naming the receipt, rectified 10.05 + 1.01 (R5 S)",
    end: "ES",
    type: "R5",
    names: "caseEReceipt",
    lines: [["10.00", "13.10", "1.31"]],
    rectified: ["10.05", "1.01"],
  },
};

const REOPEN_INCREASE_CASES = [
  [["caseAReceipt"], ["caseARestatement"]],
  [["caseBReceipt"], ["caseBRestatement"]],
  [["caseCInvoice"], ["caseCRestatement"]],
  [["caseDInvoice"], ["caseDRestatement"]],
  [["caseEReceipt"], ["caseERestatement"]],
];

const REOPEN_INCREASE_SERIES = { F2: "FS", F1: "FF", R5: "RS", R1: "RF" };

export function buildReopenIncreaseProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-RIN-${REOPEN_INCREASE_SERIES[REOPEN_INCREASE_STAGES[stage].type]}/`)}-${REOPEN_INCREASE_STAGES[stage].end}`;
  for (const stage of stages) {
    const spec = REOPEN_INCREASE_STAGES[stage];
    const letter = stage[4];
    assertChainDay(built, now, 0, letter);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, 0),
        reference: `CI-RIN-${options.runId}-${spec.end}`,
        type: spec.type,
        named: namedRecord(built, stage, spec.names, serialOf),
        rectified: spec.rectified,
        description: `Reopen increase probe: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: now,
        installation: `CI-RIN-${options.runId}-${letter}`,
      }),
    );
  }
  return built.slice(chain.length);
}

function reopenIncreaseExpected() {
  return { state: "Correcto", text: "Correcto" };
}

export function reopenIncreaseSummary(stage, entry) {
  return {
    case: stage[4],
    record: REOPEN_INCREASE_STAGES[stage].record,
    expected: "Correcto",
    ...answerSummary(entry),
  };
}

export function reopenIncreasePassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(REOPEN_INCREASE_STAGES).every(
      (stage) =>
        evidence[stage]?.matchesExpectation === true &&
        evidence.consulta?.[stage]?.matchesExpectation === true,
    )
  );
}

export function submitReopenIncreaseProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: REOPEN_INCREASE_CASES,
      build: buildReopenIncreaseProbeRecords,
      expected: reopenIncreaseExpected,
    },
    hooks,
  );
}

const THIRTY_SEVEN_AT_TEN = [["10.00", "33.64", "3.36"]];

const ONE_CENT_REMAINDER_STAGES = {
  caseAInvoice: {
    record: "full invoice of 37.00, 33.64 + 3.36 at 10%, to customer A (F1)",
    end: "AF",
    type: "F1",
    lines: THIRTY_SEVEN_AT_TEN,
  },
  caseAGiveBack: {
    record:
      "give-back of -36.95 by differences, -33.60 + -3.35 at 10%, naming the full invoice, to customer A (R1 I)",
    end: "AG",
    type: "R1",
    names: "caseAInvoice",
    lines: [["10.00", "-33.60", "-3.35"]],
  },
  caseARest: {
    record:
      "credit of the rest, -0.05 by differences, -0.04 + -0.01 at 10%, naming the full invoice, to customer A (R1 I)",
    end: "AC",
    type: "R1",
    names: "caseAInvoice",
    lines: [["10.00", "-0.04", "-0.01"]],
  },
  caseANewInvoice: {
    record: "new full invoice of the rest, 0.05, 0.04 + 0.01 at 10%, to customer B (F1)",
    end: "AN",
    type: "F1",
    lines: [["10.00", "0.04", "0.01"]],
    customer: "B",
  },
  caseBReceipt: {
    record: "receipt of 0.31, 0.30 + 0.01 at 4% (F2)",
    end: "BR",
    type: "F2",
    lines: [["4.00", "0.30", "0.01"]],
  },
  caseBGiveBack: {
    record: "give-back of -0.14 by differences, -0.14 + 0.00 at 4%, naming the receipt (R5 I)",
    end: "BG",
    type: "R5",
    names: "caseBReceipt",
    lines: [["4.00", "-0.14", "0.00"]],
  },
  caseCReceipt: {
    record: "receipt of 37.00, 33.64 + 3.36 at 10% (F2)",
    end: "CR",
    type: "F2",
    lines: THIRTY_SEVEN_AT_TEN,
  },
  caseCRestatement: {
    record:
      "receipt restated to 0.05, 0.04 + 0.01 at 10%, naming the receipt, rectified 33.64 + 3.36 (R5 S)",
    end: "CS",
    type: "R5",
    names: "caseCReceipt",
    lines: [["10.00", "0.04", "0.01"]],
    rectified: ["33.64", "3.36"],
  },
  caseDZeroVat: {
    record: "receipt of 0.05, 0.05 + 0.00 at 10% (F2)",
    end: "DR",
    type: "F2",
    lines: [["10.00", "0.05", "0.00"]],
  },
  caseEReceipt: {
    record: "receipt of ten 1.00 lines, 10.00, 8.30 + 1.70 at 21% (F2)",
    end: "ER",
    type: "F2",
    lines: [["21.00", "8.30", "1.70"]],
  },
  caseEGiveBack: {
    record: "give-back of -9.76 by differences, -8.07 + -1.69 at 21%, naming the receipt (R5 I)",
    end: "EG",
    type: "R5",
    names: "caseEReceipt",
    lines: [["21.00", "-8.07", "-1.69"]],
  },
  caseECent: {
    record: "give-back of -0.01 by differences, -0.01 + 0.00 at 21%, naming the receipt (R5 I)",
    end: "EC",
    type: "R5",
    names: "caseEReceipt",
    lines: [["21.00", "-0.01", "0.00"]],
  },
  caseERestatement: {
    record:
      "receipt restated to what is left, 0.23, 0.22 + 0.01 at 21%, naming the receipt, rectified 8.30 + 1.70 (R5 S)",
    end: "ES",
    type: "R5",
    names: "caseEReceipt",
    lines: [["21.00", "0.22", "0.01"]],
    rectified: ["8.30", "1.70"],
  },
  // F asks AEAT whether it takes a correction by differences of 0.00 base and
  // -0.01 VAT. Five 0.37 dishes at 4% (1.85) less a 1.18 advance leave a final
  // receipt of 0.67. Each give-back states what is left at its rate, base
  // rounded from the gross, and files the difference: 0.53 back leaves 0.14,
  // 0.13 + 0.01; 0.01 back leaves 0.13, 0.13 + 0.00, so the last files
  // 0.00 + -0.01. Its answer is reported, not expected.
  caseFAdvance: {
    record: "advance receipt of 1.18, 1.13 + 0.05 at 4% (F2)",
    end: "FA",
    type: "F2",
    lines: [["4.00", "1.13", "0.05"]],
  },
  caseFReceipt: {
    record: "final receipt of five 0.37 dishes less the 1.18 advance, 0.67, 0.64 + 0.03 at 4% (F2)",
    end: "FR",
    type: "F2",
    lines: [["4.00", "0.64", "0.03"]],
  },
  caseFGiveBack: {
    record:
      "give-back of -0.53 by differences, -0.51 + -0.02 at 4%, naming the final receipt (R5 I)",
    end: "FG",
    type: "R5",
    names: "caseFReceipt",
    lines: [["4.00", "-0.51", "-0.02"]],
  },
  caseFCent: {
    record:
      "give-back of -0.01 by differences, 0.00 + -0.01 at 4%, naming the final receipt, reported only (R5 I)",
    end: "FC",
    type: "R5",
    names: "caseFReceipt",
    lines: [["4.00", "0.00", "-0.01"]],
    state: null,
  },
  caseGZeroVat: {
    record: "receipt of 40.00, 40.00 + 0.00 at 21%, reported only (F2)",
    end: "GR",
    type: "F2",
    lines: [["21.00", "40.00", "0.00"]],
    state: null,
  },
};

const ONE_CENT_REMAINDER_CASES = [
  [["caseAInvoice"], ["caseAGiveBack"], ["caseARest"], ["caseANewInvoice"]],
  [["caseBReceipt"], ["caseBGiveBack"]],
  [["caseCReceipt"], ["caseCRestatement"]],
  [["caseDZeroVat"]],
  [["caseEReceipt"], ["caseEGiveBack"], ["caseECent"], ["caseERestatement"]],
  [["caseFAdvance"], ["caseFReceipt"], ["caseFGiveBack"], ["caseFCent"]],
  [["caseGZeroVat"]],
];

const ONE_CENT_REMAINDER = {
  stages: ONE_CENT_REMAINDER_STAGES,
  cases: ONE_CENT_REMAINDER_CASES,
  tag: "CI-OCR",
  title: "One cent remainder probe",
};

const STAGED_SERIES = { F2: "FS", F1: "FF", R5: "RS", R1: "RF", R4: "R4" };

function buildStagedRecords({ stages: specs, tag, title }, options, stages, now, chain) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `${tag}-${STAGED_SERIES[specs[stage].type]}/`)}-${specs[stage].end}`;
  for (const stage of stages) {
    const spec = specs[stage];
    const letter = stage[4];
    const first = Object.keys(specs).find((each) => each[4] === letter);
    assertChainDay(built, now, specs[first].day ?? 0, letter);
    const named = namedRecord(built, stage, spec.names, serialOf);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, spec.day ?? 0),
        reference: `${tag}-${options.runId}-${spec.end}`,
        type: spec.type,
        named,
        rectified: spec.rectified,
        operationDate:
          typeof spec.operation === "number"
            ? madridDayFrom(now, spec.operation)
            : spec.operation
              ? named.IDFactura.FechaExpedicionFactura
              : undefined,
        description: `${title}: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: spec.day === 1 ? sameMadridTimeTomorrow(now) : now,
        installation: `${tag}-${options.runId}-${letter}`,
        recipient:
          spec.customer === "B"
            ? { NombreRazon: SECOND_CUSTOMER, NIF: options.otherRecipientNif }
            : undefined,
      }),
    );
  }
  return built.slice(chain.length);
}

// A `state` of null is reported without a verdict.
function stagedExpected({ stages: specs }, stage) {
  const { state = "Correcto", code } = specs[stage];
  if (state === null) return undefined;
  return { state, code, text: code === undefined ? state : `${state} ${code}` };
}

function stagedSummary(probe, stage, entry) {
  return {
    case: stage[4],
    record: probe.stages[stage].record,
    expected:
      stagedExpected(probe, stage)?.text ??
      (probe.stages[stage].asks === undefined ? "reported only" : "either answer is a finding"),
    ...answerSummary(entry),
  };
}

function stagedPassed(probe, evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(probe.stages)
      .filter((stage) => stagedExpected(probe, stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      ) &&
    stagedFindings(probe, evidence).every(({ clear }) => clear)
  );
}

// Each question a probe asks, with AEAT's answer: clear when the reply was read and its lookup
// agrees with it, whichever the answer is.
function stagedFindings({ stages: specs }, evidence) {
  return Object.entries(specs)
    .filter(([, { asks }]) => asks !== undefined)
    .map(([stage, { asks, record }]) => {
      const { line } = evidence[stage] ?? {};
      const lookup = evidence.consulta?.[stage];
      return {
        asks,
        record,
        answer: line?.EstadoRegistro ?? "none",
        ...(line?.CodigoErrorRegistro === undefined
          ? {}
          : { code: line.CodigoErrorRegistro, says: line.DescripcionErrorRegistro }),
        clear: line !== undefined && lookup?.matchesExpectation === true,
      };
    });
}

function submitStagedProbe(probe, client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: probe.cases,
      build: (...args) => buildStagedRecords(probe, ...args),
      expected: (stage) => stagedExpected(probe, stage),
      stopCaseOnMismatch: probe.stopCaseOnMismatch,
    },
    hooks,
  );
}

function oneCentRemainderCustomerB(options) {
  const otherRecipientNif = required("AEAT_TEST_SECOND_CUSTOMER_NIF");
  if (!hasValidNifControl(otherRecipientNif)) {
    throw new Error(
      "AEAT_TEST_SECOND_CUSTOMER_NIF is not a well-formed Spanish tax number (its form or control character is wrong); nothing was sent: set it to customer B's NIF",
    );
  }
  if (customerBIsTaken({ ...options, otherRecipientNif })) {
    throw new Error(
      "Customer B's tax number (AEAT_TEST_SECOND_CUSTOMER_NIF) is the issuer's or customer A's, so the new full invoice would be addressed to one of them; nothing was sent: give customer B another tax number",
    );
  }
  return { otherRecipientNif };
}

const SMALL_SUBSTITUTIONS = {
  stages: {
    caseAReceipt: {
      record: "receipt of three 3.00 beers, 9.00, 8.19 + 0.81 at 10% (F2)",
      end: "AR",
      type: "F2",
      lines: [["10.00", "8.19", "0.81"]],
    },
    caseARestatement: {
      record:
        "receipt restated to 0.05, 0.05 + 0.00 at 10%, naming the receipt, rectified 8.19 + 0.81 (R5 S)",
      end: "AS",
      type: "R5",
      names: "caseAReceipt",
      lines: [["10.00", "0.05", "0.00"]],
      rectified: ["8.19", "0.81"],
    },
    caseBReceipt: {
      record: "receipt of two 18.00 cakes, 36.00, 32.72 + 3.28 at 10% (F2)",
      end: "BR",
      type: "F2",
      lines: [["10.00", "32.72", "3.28"]],
    },
    caseBRestatement: {
      record:
        "receipt restated to 0.01, 0.00 + 0.01 at 10%, naming the receipt, rectified 32.72 + 3.28 (R5 S)",
      end: "BS",
      type: "R5",
      names: "caseBReceipt",
      lines: [["10.00", "0.00", "0.01"]],
      rectified: ["32.72", "3.28"],
    },
    caseCReceipt: {
      record:
        "final receipt of seven 0.50 dishes less an advance of 3.46, 0.04, 0.00 + 0.04 at 10%, reported only (F2)",
      end: "CR",
      type: "F2",
      lines: [["10.00", "0.00", "0.04"]],
      state: null,
    },
  },
  cases: [
    [["caseAReceipt"], ["caseARestatement"]],
    [["caseBReceipt"], ["caseBRestatement"]],
    [["caseCReceipt"]],
  ],
  tag: "CI-SSB",
  title: "Small substitutions probe",
  stopCaseOnMismatch: true,
};

const ADVANCE_FINAL_RECEIPT = {
  record:
    "final receipt of twelve 5.00 dishes less an advance of 59.50, 0.50, 0.45 + 0.05 at 10% (F2)",
  type: "F2",
  lines: [["10.00", "0.45", "0.05"]],
};

function advanceGiveBack(letter, total, vat) {
  return {
    [`case${letter}Receipt`]: { ...ADVANCE_FINAL_RECEIPT, end: `${letter}R` },
    [`case${letter}Restatement`]: {
      record: `final receipt restated to ${total}, 0.45 + ${vat} at 10%, naming the final receipt, rectified 0.45 + 0.05 (R5 S)`,
      end: `${letter}S`,
      type: "R5",
      names: `case${letter}Receipt`,
      lines: [["10.00", "0.45", vat]],
      rectified: ["0.45", "0.05"],
    },
  };
}

const ADVANCE_SMALL_GIVE_BACKS = {
  stages: { ...advanceGiveBack("A", "0.49", "0.04"), ...advanceGiveBack("B", "0.46", "0.01") },
  cases: [
    [["caseAReceipt"], ["caseARestatement"]],
    [["caseBReceipt"], ["caseBRestatement"]],
  ],
  tag: "CI-ASG",
  title: "Advance small give-backs probe",
  stopCaseOnMismatch: true,
};

const WHOLE_INVOICE = [
  ["10.00", "20.00", "2.00"],
  ["21.00", "10.00", "2.10"],
];
const LESS_ONE_DISH = [
  ["10.00", "10.00", "1.00"],
  ["21.00", "10.00", "2.10"],
];
const negated = (lines) => lines.map(([rate, amount, vat]) => [rate, `-${amount}`, `-${vat}`]);
const WHOLE_INVOICE_RECTIFIED = ["30.00", "4.10"];
const FULL_INVOICE = {
  record: "full invoice to customer A of 34.10, 22.00 at 10% and 12.10 at 21% (F1)",
  type: "F1",
  lines: WHOLE_INVOICE,
};
const MISSPELT_INVOICE = {
  record:
    "full invoice to customer A's tax number under a misspelt name, of 34.10, 22.00 at 10% and 12.10 at 21% (F1)",
  type: "F1",
  lines: WHOLE_INVOICE,
  customer: "misspelt",
  state: null,
};
const SECOND_CUSTOMER = "Second Customer SL";
const ADVANCE_OFF_INVOICE = [
  ["10.00", "109.09", "10.91"],
  ["21.00", "-24.79", "-5.21"],
];

const FOURTEEN_AT_TEN = {
  record: "receipt of 14.00, 12.73 + 1.27 at 10% (F2)",
  type: "F2",
  lines: [["10.00", "12.73", "1.27"]],
};

const REOPEN_SPLITS = {
  stages: {
    caseAInvoice: { ...FULL_INVOICE, end: "AF" },
    caseARestatement: {
      record:
        "restatement one dish lower, to 23.10, naming the full invoice, rectified 30.00 + 4.10, customer A's tax number under its registered name (R4 S)",
      end: "AS",
      type: "R4",
      names: "caseAInvoice",
      lines: LESS_ONE_DISH,
      rectified: WHOLE_INVOICE_RECTIFIED,
    },
    caseBInvoice: { ...FULL_INVOICE, end: "BF" },
    caseBRestatement: {
      record:
        "restatement to the 21% dish alone, 12.10, the 10% rate left out, naming the full invoice, rectified 30.00 + 4.10, customer A's tax number under its registered name (R4 S)",
      end: "BS",
      type: "R4",
      names: "caseBInvoice",
      lines: [["21.00", "10.00", "2.10"]],
      rectified: WHOLE_INVOICE_RECTIFIED,
    },
    caseLReceipt: { ...FOURTEEN_AT_TEN, end: "LR" },
    caseLRestatement: {
      record:
        "restatement with the receipt's own figures, 12.73 + 1.27 at 10%, naming the receipt, rectified 12.73 + 1.27 (R5 S)",
      end: "LS",
      type: "R5",
      names: "caseLReceipt",
      lines: FOURTEEN_AT_TEN.lines,
      rectified: ["12.73", "1.27"],
    },
    caseMReceipt: {
      ...FOURTEEN_AT_TEN,
      record: `${FOURTEEN_AT_TEN.record}, reported only`,
      end: "MR",
      state: null,
    },
    caseMCorrection: {
      record:
        "correction of -3.00 by differences, -2.73 + -0.27 at 10%, naming the receipt, reported only (R5 I)",
      end: "MI",
      type: "R5",
      names: "caseMReceipt",
      lines: [["10.00", "-2.73", "-0.27"]],
      state: null,
    },
    caseMZero: {
      record:
        "correction of 0.00 by differences, 0.00 + 0.00 at 10%, naming the receipt, reported only (R5 I)",
      end: "MZ",
      type: "R5",
      names: "caseMReceipt",
      lines: [["10.00", "0.00", "0.00"]],
      state: null,
    },
    caseNInvoice: { ...FULL_INVOICE, end: "NF" },
    caseNRestatement: {
      record:
        "restatement lower, to 28.60, one 11.00 dish's price lowered to 5.50 (15.00 + 1.50 at 10%, 10.00 + 2.10 at 21%), naming the full invoice, rectified 30.00 + 4.10, customer A's tax number under its registered name (R1 S)",
      end: "NS",
      type: "R1",
      names: "caseNInvoice",
      lines: [
        ["10.00", "15.00", "1.50"],
        ["21.00", "10.00", "2.10"],
      ],
      rectified: WHOLE_INVOICE_RECTIFIED,
    },
    caseOInvoice: { ...FULL_INVOICE, end: "OF" },
    caseOCredit: {
      ...creditToZero("R4", "caseOInvoice"),
      record:
        "credit to zero, -34.10, by differences naming the full invoice, every group negated, customer A's tax number under its registered name (R4 I)",
      end: "OI",
    },
    caseOFirstReissue: {
      record:
        "new full invoice to customer A of 23.10, 11.00 at 10% and 12.10 at 21%, the first part of the split (F1)",
      end: "O1",
      type: "F1",
      lines: LESS_ONE_DISH,
    },
    caseOSecondReissue: {
      record:
        "new full invoice to customer A of 11.00, 10.00 + 1.00 at 10%, the second part of the split; with the first, 34.10 (F1)",
      end: "O2",
      type: "F1",
      lines: [["10.00", "10.00", "1.00"]],
    },
  },
  cases: [
    [["caseAInvoice"], ["caseARestatement"]],
    [["caseBInvoice"], ["caseBRestatement"]],
    [["caseLReceipt"], ["caseLRestatement"]],
    [["caseMReceipt"], ["caseMCorrection"], ["caseMZero"]],
    [["caseNInvoice"], ["caseNRestatement"]],
    [["caseOInvoice"], ["caseOCredit"], ["caseOFirstReissue"], ["caseOSecondReissue"]],
  ],
  tag: "CI-RSP",
  title: "Reopen splits probe",
  stopCaseOnMismatch: true,
};

const BILL_AT_TEN = [["10.00", "23.59", "2.36"]];

const REFUSED_PAPERS = {
  receipt: {
    original: "receipt of 25.95, 23.59 + 2.36 at 10%, dated today (F2)",
    originalType: "F2",
    tenBack: "R5",
    allBack: "R5",
    changeAlone: "R5",
  },
  "full invoice": {
    original: "full invoice to customer A of 25.95, 23.59 + 2.36 at 10%, dated today (F1)",
    originalType: "F1",
    tenBack: "R1",
    allBack: "R4",
    changeAlone: "R4",
  },
};
const FIFTEEN_LEFT = { lines: [["10.00", "14.50", "1.45"]], rectified: ["23.59", "2.36"] };
const BILL_BACK = { lines: negated(BILL_AT_TEN) };
const NOTHING_REPLACED = ["0.00", "0.00"];

// The change alone naming the refused correction, or that correction repeated in full, naming the
// refused one or the original.
const CORRECTION_FORMS = {
  A: { says: "the change alone, naming the refused correction", names: "Refused" },
  B: { says: "the refused correction repeated, naming it", names: "Refused" },
  C: { says: "the refused correction repeated, naming the original", names: "Original" },
};

// A `state` of null: whether AEAT takes a form is the question, so either answer is a finding.
function refusedCorrectionCase(letter, form, paper, change) {
  const kind = REFUSED_PAPERS[paper];
  const { says, names } = CORRECTION_FORMS[form];
  const [original, refused, replacement, later] = ["Original", "Refused", "New", "Later"].map(
    (stage) => `case${letter}${stage}`,
  );
  const ten = change === "ten back";
  const type = ten ? kind.tenBack : kind.allBack;
  const repeated = ten ? FIFTEEN_LEFT : BILL_BACK;
  const how = ten ? "to 15.95, rectified 23.59 + 2.36 (S)" : "of -25.95 by differences (I)";
  const answers = `form ${form}, ${paper}, ${change}`;
  return {
    [original]: {
      record: kind.original,
      end: `${letter}O`,
      type: kind.originalType,
      lines: BILL_AT_TEN,
    },
    [refused]: {
      record: `${type} ${how} dated tomorrow, naming the original`,
      end: `${letter}X`,
      type,
      names: original,
      day: 1,
      operation: ten,
      ...repeated,
      state: "Incorrecto",
      code: 1112,
    },
    [replacement]: {
      record:
        form === "A"
          ? `${kind.changeAlone} of ${ten ? "-10.00" : "-25.95"}, rectified 0.00 + 0.00 (S): ${says}`
          : `${type} ${how}: ${says}`,
      end: `${letter}N`,
      names: `case${letter}${names}`,
      ...(form === "A"
        ? {
            type: kind.changeAlone,
            lines: ten ? [["10.00", "-9.09", "-0.91"]] : negated(BILL_AT_TEN),
            rectified: NOTHING_REPLACED,
          }
        : { type, ...repeated }),
      state: null,
      asks: `${answers}: the new correction`,
    },
    ...(ten && {
      [later]: {
        record: `${type} to 13.95, rectified 14.50 + 1.45 (S), naming the ${form === "A" ? "refused" : "new"} correction`,
        end: `${letter}L`,
        type,
        names: form === "A" ? refused : replacement,
        lines: [["10.00", "12.68", "1.27"]],
        rectified: ["14.50", "1.45"],
        state: null,
        asks: `${answers}: a later correction on top`,
      },
    }),
  };
}

const REFUSED_CORRECTION_CASES = ["ten back", "all back"]
  .flatMap((change) =>
    Object.keys(CORRECTION_FORMS).flatMap((form) =>
      Object.keys(REFUSED_PAPERS).map((paper) => [form, paper, change]),
    ),
  )
  .map((options, index) => refusedCorrectionCase(String.fromCharCode(65 + index), ...options));

// A 20.00 bill at 10%, all paid in advance, loses 4.00 of food. The advance taken off goes from
// -18.18 - 1.82 to -14.54 - 1.46 and the food by -3.63 - 0.37, which leaves +0.01 - 0.01.
const PAID_IN_ADVANCE_CASE = {
  caseMAdvance: {
    record: "advance receipt of 20.00, 18.18 + 1.82 at 10% (F2)",
    end: "MA",
    type: "F2",
    lines: [["10.00", "18.18", "1.82"]],
  },
  caseMReceipt: {
    record: "final receipt of the 20.00 meal less the 20.00 advance, 0.00, 0.00 + 0.00 at 10% (F2)",
    end: "MR",
    type: "F2",
    lines: [["10.00", "0.00", "0.00"]],
  },
  caseMAdvanceCorrection: {
    record:
      "correction of -4.00 by differences, -3.64 - 0.36 at 10%, naming the advance receipt (R5 I)",
    end: "MAC",
    type: "R5",
    names: "caseMAdvance",
    lines: [["10.00", "-3.64", "-0.36"]],
  },
  caseMReceiptCorrection: {
    record:
      "correction of 0.00 by differences, +0.01 - 0.01 at 10%, naming the final receipt (R5 I)",
    end: "MRC",
    type: "R5",
    names: "caseMReceipt",
    lines: [["10.00", "0.01", "-0.01"]],
    state: null,
    asks: "bill paid in advance, 4.00 of food cancelled: a correction of +0.01 base and -0.01 VAT",
  },
};

// A second correction, filed before the fix, takes 5.00 more off: 14.50 + 1.45 less 4.55 + 0.45.
// The repeat states the bill as it then stands, and as replaced the same bill without the refused
// -9.09 - 0.91, a figure no document stated.
function refusedThenCorrectedCase(letter, paper) {
  const { tenBack } = REFUSED_PAPERS[paper];
  const [original, refused, second, repeat] = ["Original", "Refused", "Second", "Repeat"].map(
    (stage) => `case${letter}${stage}`,
  );
  const setUp = refusedCorrectionCase(letter, "B", paper, "ten back");
  const question = {
    type: tenBack,
    names: refused,
    lines: [["10.00", "9.95", "1.00"]],
    state: null,
  };
  const answers = `form B after a second correction, ${paper}`;
  return {
    [original]: setUp[original],
    [refused]: setUp[refused],
    [second]: {
      ...question,
      record: `${tenBack} to 10.95, 5.00 more off, rectified 14.50 + 1.45 (S), naming the refused correction`,
      end: `${letter}S`,
      rectified: ["14.50", "1.45"],
      asks: `${answers}: the second correction`,
    },
    [repeat]: {
      ...question,
      record: `${tenBack} to 10.95, rectified 19.04 + 1.91 (S): the refused correction said again with the bill's standing figures, naming it`,
      end: `${letter}N`,
      rectified: ["19.04", "1.91"],
      asks: `${answers}: the refused correction said again`,
    },
  };
}

const REFUSED_CORRECTION_REPLACEMENT_CASES = [
  ...REFUSED_CORRECTION_CASES,
  PAID_IN_ADVANCE_CASE,
  refusedThenCorrectedCase("N", "receipt"),
  refusedThenCorrectedCase("O", "full invoice"),
];

const REFUSED_CORRECTION_REPLACEMENT = {
  stages: Object.assign({}, ...REFUSED_CORRECTION_REPLACEMENT_CASES),
  cases: REFUSED_CORRECTION_REPLACEMENT_CASES.map((stages) =>
    Object.keys(stages).map((stage) => [stage]),
  ),
  tag: "CI-RCN",
  title: "Refused correction replacement probe",
  stopCaseOnMismatch: true,
};

const REFUSED_FOR_ITS_DATE = { day: 1, state: "Incorrecto", code: 1112 };

// These cases copy the records Waitron filed when it was run through the same situations.
function bareChange(type, names, lines) {
  return { type, names, lines, state: null };
}

function billRefusedTooCase(letter, paper) {
  const { originalType, tenBack, changeAlone } = REFUSED_PAPERS[paper];
  const [original, refused, billAgain, again, later] = [
    "Original",
    "Refused",
    "BillAgain",
    "New",
    "Later",
  ].map((stage) => `case${letter}${stage}`);
  const setUp = refusedCorrectionCase(letter, "B", paper, "ten back");
  const asks = `the bill was refused too and put right first, ${paper}`;
  return {
    requests: [[original, refused], [billAgain], [again], [later]],
    stages: {
      [original]: {
        ...setUp[original],
        record: `${paper} of 25.95, 23.59 + 2.36 at 10%, dated tomorrow (${originalType})`,
        ...REFUSED_FOR_ITS_DATE,
      },
      [refused]: { ...setUp[refused], operation: false },
      [billAgain]: {
        record: `the bill issued again: ${changeAlone} to 25.95, rectified 0.00 + 0.00 (S), naming the refused bill`,
        end: `${letter}B`,
        type: changeAlone,
        names: original,
        lines: BILL_AT_TEN,
        rectified: NOTHING_REPLACED,
      },
      [again]: {
        ...bareChange(tenBack, refused, [["10.00", "-9.09", "-0.91"]]),
        record: `${tenBack} of -10.00 by differences (I): the change alone, naming the refused correction`,
        end: `${letter}N`,
        asks: `${asks}: the new correction`,
      },
      [later]: {
        ...bareChange(tenBack, billAgain, [["10.00", "-1.82", "-0.18"]]),
        record: `${tenBack} of -2.00 by differences (I), naming the bill issued again`,
        end: `${letter}L`,
        asks: `${asks}: a later correction on top`,
      },
    },
  };
}

function madeFullInvoiceCase(letter) {
  const [original, refused, credit, full, again, later] = [
    "Original",
    "Refused",
    "Credit",
    "Full",
    "New",
    "Later",
  ].map((stage) => `case${letter}${stage}`);
  const setUp = refusedCorrectionCase(letter, "B", "receipt", "ten back");
  const asks = "the receipt was made a full invoice in between";
  return {
    requests: [[original], [refused], [credit, full], [again], [later]],
    stages: {
      [original]: setUp[original],
      [refused]: setUp[refused],
      [credit]: {
        record: "credit of the receipt as it stands, -15.95, naming nothing (F2)",
        end: `${letter}C`,
        type: "F2",
        lines: negated(FIFTEEN_LEFT.lines),
      },
      [full]: {
        record: "full invoice to customer A of 15.95, 14.50 + 1.45 at 10% (F1)",
        end: `${letter}F`,
        type: "F1",
        lines: FIFTEEN_LEFT.lines,
      },
      [again]: {
        ...bareChange("R5", refused, [["10.00", "-9.09", "-0.91"]]),
        record: "R5 of -10.00 by differences (I): the change alone, naming the refused correction",
        end: `${letter}N`,
        asks: `${asks}: the new correction`,
      },
      [later]: {
        record: "R1 to 13.95, rectified 14.50 + 1.45 (S), naming the full invoice",
        end: `${letter}L`,
        type: "R1",
        names: full,
        lines: [["10.00", "12.68", "1.27"]],
        rectified: ["14.50", "1.45"],
        state: null,
        asks: `${asks}: a later correction of the full invoice`,
      },
    },
  };
}

// Restating the bill without the refused 11.00 would replace -7.05. Once that change is filed alone,
// every later correction of the bill is filed alone too, so the second question needs no new bill.
function belowZeroThenAloneCase(letter, paper) {
  const { tenBack: type } = REFUSED_PAPERS[paper];
  const [original, refused, off, again, secondRefused, secondAgain, later] = [
    "Original",
    "Refused",
    "Off",
    "New",
    "SecondRefused",
    "SecondNew",
    "Later",
  ].map((stage) => `case${letter}${stage}`);
  const setUp = refusedCorrectionCase(letter, "B", paper, "ten back");
  const twoOff = [["10.00", "-1.82", "-0.18"]];
  const alone = `an earlier correction already carried only the change, ${paper}`;
  const stages = {
    [original]: setUp[original],
    [refused]: {
      ...setUp[refused],
      record: `${type} to 36.95, 11.00 added, rectified 23.59 + 2.36 (S) dated tomorrow, naming the original`,
      lines: [["10.00", "33.59", "3.36"]],
    },
    [off]: {
      record: `${type} to 3.95, 33.00 taken off, rectified 33.59 + 3.36 (S), naming the refused correction`,
      end: `${letter}M`,
      type,
      names: refused,
      lines: [["10.00", "3.59", "0.36"]],
      rectified: ["33.59", "3.36"],
    },
    [again]: {
      ...bareChange(type, refused, [["10.00", "10.00", "1.00"]]),
      record: `${type} of +11.00 by differences (I): the change alone, naming the refused correction`,
      end: `${letter}N`,
      asks: `the amount replaced would be below zero, ${paper}: the new correction`,
    },
    [secondRefused]: {
      record: `${type} of -2.00 by differences (I) dated tomorrow, naming the correction to 3.95`,
      end: `${letter}Y`,
      type,
      names: off,
      lines: twoOff,
      ...REFUSED_FOR_ITS_DATE,
    },
    [secondAgain]: {
      ...bareChange(type, secondRefused, twoOff),
      record: `${type} of -2.00 by differences (I): the change alone, naming the second refused correction`,
      end: `${letter}Z`,
      asks: `${alone}: the new correction`,
    },
    [later]: {
      ...bareChange(type, off, [["10.00", "-0.91", "-0.09"]]),
      record: `${type} of -1.00 by differences (I), naming the correction to 3.95`,
      end: `${letter}L`,
      asks: `${alone}: a later correction on top`,
    },
  };
  return { requests: Object.keys(stages).map((stage) => [stage]), stages };
}

const REFUSED_CORRECTION_BARE_CHANGE_CASES = [
  billRefusedTooCase("A", "receipt"),
  billRefusedTooCase("B", "full invoice"),
  madeFullInvoiceCase("C"),
  belowZeroThenAloneCase("D", "receipt"),
  belowZeroThenAloneCase("E", "full invoice"),
];

const REFUSED_CORRECTION_BARE_CHANGE = {
  stages: Object.assign({}, ...REFUSED_CORRECTION_BARE_CHANGE_CASES.map(({ stages }) => stages)),
  cases: REFUSED_CORRECTION_BARE_CHANGE_CASES.map(({ requests }) => requests),
  tag: "CI-RCB",
  title: "Refused correction bare change probe",
  stopCaseOnMismatch: true,
};

function datedYesterday(letter, paper) {
  const { originalType: type, original } = REFUSED_PAPERS[paper];
  return {
    record: original.replace("today", "yesterday"),
    end: `${letter}O`,
    type,
    day: -1,
    lines: BILL_AT_TEN,
  };
}

// Every record is expected Correcto, so AceptadoConErrores, a warning, fails the run.
function differenceDateCase(letter, paper, type, change, dated) {
  const [original, correction] = ["Original", "Correction"].map((stage) => `case${letter}${stage}`);
  const ten = change === "ten back";
  const date = dated ? "with FechaOperacion yesterday" : "without FechaOperacion";
  return {
    [original]: datedYesterday(letter, paper),
    [correction]: {
      record: `${type} of ${ten ? "-10.00" : "-25.95"} by differences (I) dated today, naming the original, ${date}`,
      end: `${letter}I`,
      type,
      names: original,
      operation: dated ? -1 : undefined,
      lines: ten ? [["10.00", "-9.09", "-0.91"]] : negated(BILL_AT_TEN),
      asks: `${type} by differences, ${change}, ${date}`,
    },
  };
}

const DIFFERENCE_DATE_CASES = [
  differenceDateCase("A", "receipt", "R5", "ten back", true),
  differenceDateCase("B", "receipt", "R5", "ten back", false),
  differenceDateCase("C", "full invoice", "R1", "ten back", true),
  differenceDateCase("D", "full invoice", "R1", "ten back", false),
  {
    caseEOriginal: datedYesterday("E", "receipt"),
    caseERestatement: {
      record:
        "R5 to 15.95, rectified 23.59 + 2.36 (S) dated today, naming the original, with FechaOperacion yesterday",
      end: "ES",
      type: "R5",
      names: "caseEOriginal",
      operation: -1,
      ...FIFTEEN_LEFT,
    },
    caseECorrection: {
      record:
        "R5 of -15.95 by differences (I) dated today, taking the receipt's last version to zero and naming it, with FechaOperacion yesterday",
      end: "EI",
      type: "R5",
      names: "caseERestatement",
      operation: -1,
      lines: negated(FIFTEEN_LEFT.lines),
      asks: "R5 by differences, the last version to zero, with FechaOperacion yesterday",
    },
  },
  differenceDateCase("F", "full invoice", "R4", "all back", true),
];

const DIFFERENCE_DATE = {
  stages: Object.assign({}, ...DIFFERENCE_DATE_CASES),
  cases: DIFFERENCE_DATE_CASES.map((stages) => Object.keys(stages).map((stage) => [stage])),
  tag: "CI-DFO",
  title: "Difference date probe",
  stopCaseOnMismatch: true,
};

function refundedInFull(letter, day, says) {
  const { original, originalType } = REFUSED_PAPERS.receipt;
  return {
    [`case${letter}Receipt`]: {
      record: original.replace("today", says),
      end: `${letter}O`,
      type: originalType,
      day,
      lines: BILL_AT_TEN,
    },
    [`case${letter}Refund`]: {
      record: `R5 of -25.95 by differences (I) dated today, naming the receipt, with FechaOperacion ${says}`,
      end: `${letter}I`,
      type: "R5",
      names: `case${letter}Receipt`,
      operation: true,
      lines: negated(BILL_AT_TEN),
      asks: `R5 by differences, a receipt never corrected, all back, with FechaOperacion ${says}`,
    },
  };
}

// The receipt and corrections Waitron filed when it was run through a bill of ten 5.00 dishes and
// one of 20.00, with 60.00 paid in advance and 10.00 in cash, closed below its advance.
const BELOW_ITS_ADVANCE = {
  record:
    "final receipt of a 70.00 bill less a 60.00 advance, 10.00, 9.13 + 0.87 at 10%, dated yesterday (F2)",
  type: "F2",
  day: -1,
  lines: [["10.00", "9.13", "0.87"]],
};

function belowItsAdvance(receipt, end, [base, vat], total, asks) {
  return {
    record: `R5 of ${total} by differences, ${base} and ${vat} (I) dated today, naming the receipt, with FechaOperacion yesterday`,
    end,
    type: "R5",
    names: receipt,
    operation: true,
    lines: [["10.00", base, vat]],
    asks,
  };
}

const DIFFERENCE_DATE_2_CASES = [
  refundedInFull("G", -1, "yesterday"),
  {
    caseHReceipt: { ...BELOW_ITS_ADVANCE, end: "HO" },
    caseHCorrection: belowItsAdvance(
      "caseHReceipt",
      "HI",
      ["-9.08", "-0.92"],
      "-10.00",
      "receipt and correction come to 0.00, with +0.05 base and -0.05 VAT left",
    ),
  },
  {
    caseIReceipt: { ...BELOW_ITS_ADVANCE, end: "IO" },
    caseIFirst: belowItsAdvance(
      "caseIReceipt",
      "IF",
      ["-9.09", "-0.91"],
      "-10.00",
      "receipt and correction come to 0.00, with +0.04 base and -0.04 VAT left",
    ),
    caseISecond: belowItsAdvance(
      "caseIReceipt",
      "IS",
      ["-0.06", "0.06"],
      "0.00",
      "a correction of 0.00 with -0.06 base and +0.06 VAT, on a receipt already at 0.00",
    ),
  },
  refundedInFull("J", LAST_DAY_OF_LAST_MONTH, LAST_DAY_OF_LAST_MONTH),
];

const DIFFERENCE_DATE_2 = {
  stages: Object.assign({}, ...DIFFERENCE_DATE_2_CASES),
  cases: DIFFERENCE_DATE_2_CASES.map((stages) => Object.keys(stages).map((stage) => [stage])),
  tag: "CI-DFT",
  title: "Difference date probe 2",
  stopCaseOnMismatch: true,
};

// The probe has already looked the refund up under its FechaOperacion's month. Where it was issued
// in another month, asking under that one too shows whether AEAT files it by one date or the other.
async function lookupRefundMonths(client, header, evidence, stage) {
  const { record } = evidence[stage] ?? {};
  const underSale = evidence.consulta?.[stage];
  if (record === undefined || underSale === undefined) {
    return { finding: "not looked up: the refund was not sent", clear: false };
  }
  const issued = record.IDFactura.FechaExpedicionFactura;
  const monthOf = (day) => day.slice(3);
  const answerOf = (day, { unanswered, error, RegistrosEncontrados }) => ({
    month: monthOf(day),
    found: (unanswered ?? error) === undefined ? RegistrosEncontrados === 1 : "no clear answer",
  });
  const sale = answerOf(record.FechaOperacion, underSale);
  if (monthOf(issued) === monthOf(record.FechaOperacion)) {
    return {
      underFechaOperacionMonth: sale,
      finding:
        "FechaOperacion and the issue date share a month, so this lookup cannot tell which one AEAT files it under",
      clear: sale.found === true,
    };
  }
  const issue = answerOf(issued, await lookupSentRecord(client, header, record, undefined, issued));
  const answers = {
    "true,false": "filed under the month of FechaOperacion, not of issue",
    "false,true": "filed under the month of issue, not of FechaOperacion",
    "true,true": "found under both months",
    "false,false": "found under neither month",
  };
  return {
    underFechaOperacionMonth: sale,
    underIssueMonth: issue,
    finding: answers[`${sale.found},${issue.found}`] ?? "no clear answer",
    clear: sale.found === true && issue.found !== "no clear answer",
  };
}

const DIFFERENCE_DATE_2_RUN = { runId: "51833037698", issueDate: "25-12-2026" };

function differenceDate2Run({
  AEAT_TEST_EXISTING_RUN_ID: runId,
  AEAT_TEST_EXISTING_ISSUE_DATE: issueDate,
}) {
  if (!runId && !issueDate) return DIFFERENCE_DATE_2_RUN;
  if (!runId || !/^\d{2}-\d{2}-\d{4}$/.test(issueDate ?? "")) {
    throw new Error(
      "Give both the run ID and the issue date (DD-MM-YYYY) of the difference-date-2 run, or neither",
    );
  }
  return { runId, issueDate };
}

async function lookUpDifferenceDate2(client, header, nif, { runId, issueDate }, report) {
  const [day, month, year] = issueDate.split("-");
  const sentAt = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), 12));
  const days = [madridDayFrom(sentAt, LAST_DAY_OF_LAST_MONTH), issueDate];
  let reply;
  // Offers no submit, so nothing here can send a record.
  const lookupOnly = {
    consultar: async (...request) => (reply = await client.consultar(...request)),
  };
  let allClear = true;
  for (const stage of ["caseGReceipt", "caseGRefund", "caseJReceipt", "caseJRefund"]) {
    const { type, end, day: dated } = DIFFERENCE_DATE_2.stages[stage];
    const IDFactura = {
      IDEmisorFactura: nif,
      NumSerieFactura: `${DIFFERENCE_DATE_2.tag}-${RESTATEMENT_SERIES[type]}/${year}${month}${day}/${runId}-${end}`,
      FechaExpedicionFactura: madridDayFrom(sentAt, dated ?? 0),
    };
    const months = {};
    for (const asked of days) {
      const entry = await lookupSentRecord(lookupOnly, header, { IDFactura }, undefined, asked);
      const problem = entry.unanswered ?? entry.error;
      let answer = { answer: "not found" };
      if (problem !== undefined) {
        answer = { answer: `no clear answer: ${problem}` };
      } else if (entry.RegistrosEncontrados === 1) {
        const [row] = reply.registros;
        const stated = (field) => row.DatosRegistroFacturacion[field] ?? "not in the reply";
        answer = {
          answer: "found",
          FechaOperacion: stated("FechaOperacion"),
          FechaExpedicionFactura: row.IDFactura.FechaExpedicionFactura,
          TipoFactura: stated("TipoFactura"),
          TipoRectificativa: stated("TipoRectificativa"),
          EstadoRegistro: row.EstadoRegistro,
        };
      }
      months[asked.slice(3)] = answer;
      report(stage, asked.slice(3), answer);
    }
    const answers = Object.entries(months);
    const found = answers.filter(([, { answer }]) => answer === "found");
    const unclear = answers.some(([, { answer }]) => answer.startsWith("no clear answer"));
    let finding = `NOT FOUND under ${Object.keys(months).join(" or ")}`;
    if (unclear) {
      finding = "no clear answer for every month";
    } else if (found.length > 0) {
      finding = found
        .map(
          ([name, { FechaOperacion }]) =>
            `returned under ${name}, FechaOperacion ${FechaOperacion}`,
        )
        .join("; ");
    }
    const clear = !unclear && found.length > 0;
    report(stage, "lookup", {
      NumSerieFactura: IDFactura.NumSerieFactura,
      finding,
      months,
      clear,
    });
    allClear &&= clear;
  }
  return allClear;
}

function creditToZero(type, names) {
  return {
    record: `credit to zero by differences naming the full invoice, customer A as sent (${type} I)`,
    type,
    names,
    lines: negated(WHOLE_INVOICE),
  };
}

const CUSTOMER_WORDING = {
  misspelt: "customer A's tax number still under the misspelt name",
  registered: "customer A's tax number under its registered name",
};
const customerWording = (customer) => CUSTOMER_WORDING[customer] ?? "customer A as sent";

function restatedLessOneDish(names, customer, state) {
  return {
    record: `restatement one dish lower, to 23.10, naming the full invoice, rectified 30.00 + 4.10, ${customerWording(customer)} (R1 S)`,
    type: "R1",
    names,
    lines: LESS_ONE_DISH,
    rectified: WHOLE_INVOICE_RECTIFIED,
    customer,
    state,
  };
}

function restatedSameFigures(names, customer) {
  return {
    record: `restatement with the same figures naming the full invoice, rectified 30.00 + 4.10, ${customerWording(customer)} (R4 S)`,
    type: "R4",
    names,
    lines: WHOLE_INVOICE,
    rectified: WHOLE_INVOICE_RECTIFIED,
    customer,
  };
}

// A corrective that changes no customer repeats the one its invoice was sent to.
const FULL_INVOICE_CHANGE_STAGES = {
  caseA1Invoice: FULL_INVOICE,
  caseA1Credit: creditToZero("R4", "caseA1Invoice"),
  caseA2Invoice: FULL_INVOICE,
  caseA2Credit: creditToZero("R1", "caseA2Invoice"),
  caseA3Invoice: FULL_INVOICE,
  caseA3Dish: {
    record: "credit of one dish, -11.00 at 10%, by differences naming the full invoice (R1 I)",
    type: "R1",
    names: "caseA3Invoice",
    lines: [["10.00", "-10.00", "-1.00"]],
  },
  caseA3Rest: {
    record: "credit of the rest, -23.10, by differences naming the full invoice (R4 I)",
    type: "R4",
    names: "caseA3Invoice",
    lines: negated(LESS_ONE_DISH),
  },
  caseA4Invoice: FULL_INVOICE,
  caseA4Restatement: restatedLessOneDish("caseA4Invoice"),
  caseA4Credit: {
    record: "credit to zero, -23.10, by differences naming the restatement (R4 I)",
    type: "R4",
    names: "caseA4Restatement",
    lines: negated(LESS_ONE_DISH),
  },
  caseB1Invoice: MISSPELT_INVOICE,
  caseB1Restatement: restatedSameFigures("caseB1Invoice", "registered"),
  caseB2Invoice: FULL_INVOICE,
  caseB2Restatement: restatedSameFigures("caseB2Invoice"),
  caseB3Invoice: MISSPELT_INVOICE,
  caseB3Restatement: restatedLessOneDish("caseB3Invoice", "registered"),
  caseB4Invoice: MISSPELT_INVOICE,
  caseB4Restatement: restatedLessOneDish("caseB4Invoice", "misspelt", null),
  caseB4Renaming: {
    record:
      "restatement with the restated figures naming the restatement, rectified 20.00 + 3.10, customer A's tax number under its registered name (R4 S)",
    type: "R4",
    names: "caseB4Restatement",
    lines: LESS_ONE_DISH,
    rectified: ["20.00", "3.10"],
    customer: "registered",
  },
  caseB5Invoice: FULL_INVOICE,
  caseB5Credit: creditToZero("R4", "caseB5Invoice"),
  caseB5Reissue: {
    record: "full invoice to customer B of 34.10, carrying FechaOperacion yesterday (F1)",
    type: "F1",
    lines: WHOLE_INVOICE,
    operation: -1,
    customer: "B",
  },
  caseB6Invoice: {
    record:
      "full invoice to customer A of 90.00, 120.00 at 10% (dishes) and an opposite-sign group of -30.00 at 21% (an advance taken off) (F1)",
    type: "F1",
    lines: ADVANCE_OFF_INVOICE,
  },
  caseB6Credit: {
    record:
      "credit to zero by differences naming the full invoice, -120.00 at 10% and +30.00 at 21% reversing the opposite-sign group, customer A as sent (R4 I)",
    type: "R4",
    names: "caseB6Invoice",
    lines: [
      ["10.00", "-109.09", "-10.91"],
      ["21.00", "24.79", "5.21"],
    ],
  },
  caseB6Reissue: {
    record:
      "full invoice to customer B of 90.00, 120.00 at 10% and the opposite-sign group of -30.00 at 21%, carrying FechaOperacion yesterday (F1)",
    type: "F1",
    lines: ADVANCE_OFF_INVOICE,
    operation: -1,
    customer: "B",
  },
};

const FULL_INVOICE_CHANGE_CASES = [
  ["A1", ["caseA1Invoice", "caseA1Credit"]],
  ["A2", ["caseA2Invoice", "caseA2Credit"]],
  ["A3", ["caseA3Invoice", "caseA3Dish", "caseA3Rest"]],
  ["A4", ["caseA4Invoice", "caseA4Restatement", "caseA4Credit"]],
  ["B1", ["caseB1Invoice", "caseB1Restatement"]],
  ["B2", ["caseB2Invoice", "caseB2Restatement"]],
  ["B3", ["caseB3Invoice", "caseB3Restatement"]],
  ["B4", ["caseB4Invoice", "caseB4Restatement", "caseB4Renaming"]],
  ["B5", ["caseB5Invoice", "caseB5Credit", "caseB5Reissue"]],
  ["B6", ["caseB6Invoice", "caseB6Credit", "caseB6Reissue"]],
];

const FULL_INVOICE_CHANGE_SERIAL_ENDS = new Map(
  FULL_INVOICE_CHANGE_CASES.flatMap(([name, stages]) =>
    stages.map((stage, i) => [stage, `${name}-${i + 1}`]),
  ),
);

const FULL_INVOICE_CHANGE_SERIES = { F1: "FF", R1: "R1", R4: "R4" };

export function fullInvoiceChangesPart(argument) {
  if (argument === undefined || argument === "" || argument === "all") return "all";
  if (argument === "part-a" || argument === "b6") return argument;
  throw new Error(`Unknown full-invoice-changes cases ${argument}: use all, part-a or b6`);
}

export function fullInvoiceChangesCases(part) {
  const runs = {
    all: () => true,
    "part-a": (name) => name.startsWith("A"),
    b6: (name) => name === "B6",
  };
  return FULL_INVOICE_CHANGE_CASES.filter(([name]) => runs[part](name)).map(([, stages]) =>
    stages.map((stage) => [stage]),
  );
}

const sameTaxNumber = (a, b) => String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
const sameName = (a, b) =>
  String(a).trim().replace(/\s+/g, " ").toLowerCase() ===
  String(b).trim().replace(/\s+/g, " ").toLowerCase();

export function misspeltName(name) {
  const letters = Array.from(
    new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(String(name).trim()),
    ({ segment }) => segment,
  );
  const middle = Math.floor(letters.length / 2);
  const forward = Array.from({ length: letters.length - middle }, (_, i) => middle + i);
  const backward = Array.from({ length: middle }, (_, i) => middle - 1 - i);
  for (const i of [...forward, ...backward]) {
    const [a, b] = [letters[i], letters[i + 1]];
    if (b === undefined || !/^\p{L}/u.test(a) || !/^\p{L}/u.test(b)) continue;
    const swapped = [...letters.slice(0, i), b, a, ...letters.slice(i + 2)].join("");
    if (!sameName(swapped, letters.join(""))) return swapped;
  }
  throw new Error("the name has no two neighbouring different letters to swap");
}

function customerBIsTaken(options) {
  return (
    sameTaxNumber(options.otherRecipientNif, options.recipientNif) ||
    sameTaxNumber(options.otherRecipientNif, options.nif)
  );
}

export function buildFullInvoiceChangesProbeRecords(options, stages, now, chain = []) {
  if (
    stages.some((stage) => FULL_INVOICE_CHANGE_STAGES[stage].customer === "B") &&
    customerBIsTaken(options)
  ) {
    throw new Error("customer B must have another tax number than customer A and the issuer");
  }
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-FIC-${FULL_INVOICE_CHANGE_SERIES[FULL_INVOICE_CHANGE_STAGES[stage].type]}/`)}-${FULL_INVOICE_CHANGE_SERIAL_ENDS.get(stage)}`;
  const customers = {
    registered: () => undefined,
    misspelt: () => ({
      NombreRazon: misspeltName(options.recipientName),
      NIF: options.recipientNif,
    }),
    B: () => ({ NombreRazon: SECOND_CUSTOMER, NIF: options.otherRecipientNif }),
  };
  for (const stage of stages) {
    const spec = FULL_INVOICE_CHANGE_STAGES[stage];
    const name = stage.slice(4, 6);
    assertChainDay(built, now, 0, name);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, 0),
        reference: `CI-FIC-${options.runId}-${FULL_INVOICE_CHANGE_SERIAL_ENDS.get(stage)}`,
        type: spec.type,
        named: namedRecord(built, stage, spec.names, serialOf),
        rectified: spec.rectified,
        operationDate: spec.operation ? madridDayFrom(now, spec.operation) : undefined,
        description: `Full invoice changes probe: case ${name} ${stage.slice(6)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: now,
        installation: `CI-FIC-${options.runId}-${name}`,
        recipient: customers[spec.customer]?.(),
      }),
    );
  }
  return built.slice(chain.length);
}

function fullInvoiceChangesExpected(stage) {
  const { state = "Correcto" } = FULL_INVOICE_CHANGE_STAGES[stage];
  if (state === null) return undefined;
  return { state };
}

export function fullInvoiceChangesSummary(stage, entry) {
  return {
    case: stage.slice(4, 6),
    record: FULL_INVOICE_CHANGE_STAGES[stage].record,
    expected: fullInvoiceChangesExpected(stage)?.state ?? "reported only",
    ...answerSummary(entry),
  };
}

export function fullInvoiceChangesPassed(evidence, part) {
  return (
    !evidence.incomplete &&
    fullInvoiceChangesCases(part)
      .flat(2)
      .filter((stage) => fullInvoiceChangesExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

export function fullInvoiceChangesCustomerB(env, part) {
  const namesCustomerB = fullInvoiceChangesCases(part)
    .flat(2)
    .some((stage) => FULL_INVOICE_CHANGE_STAGES[stage].customer === "B");
  if (!namesCustomerB) return {};
  const otherRecipientNif = required("AEAT_TEST_SECOND_CUSTOMER_NIF", env);
  if (!hasValidNifControl(otherRecipientNif)) {
    throw new Error(
      "AEAT_TEST_SECOND_CUSTOMER_NIF is not a well-formed Spanish tax number (its form or control character is wrong); nothing was sent: set it to customer B's NIF, or run part-a",
    );
  }
  return { otherRecipientNif };
}

function fullInvoiceChangesMisspeltName(options) {
  try {
    return misspeltName(options.recipientName);
  } catch {
    return undefined;
  }
}

export function fullInvoiceChangesIdentities(options) {
  return [
    options.nif,
    options.name,
    options.systemNif,
    options.systemName,
    options.recipientNif,
    options.recipientName,
    fullInvoiceChangesMisspeltName(options),
    options.otherRecipientNif,
  ].filter((identity) => identity !== undefined);
}

export async function submitFullInvoiceChangesProbe(client, cabecera, options, hooks) {
  const cases = fullInvoiceChangesCases(options.part);
  const customers = new Set(
    cases.flat(2).map((stage) => FULL_INVOICE_CHANGE_STAGES[stage].customer),
  );
  if (customers.has("B") && customerBIsTaken(options)) {
    throw new Error(
      "Customer B's tax number (AEAT_TEST_SECOND_CUSTOMER_NIF) is the issuer's or customer A's, so a full invoice would be addressed to one of them; nothing was sent: give customer B another tax number, or run part-a",
    );
  }
  if (customers.has("misspelt") && fullInvoiceChangesMisspeltName(options) === undefined) {
    throw new Error(
      "Customer A's name (AEAT_TEST_RECIPIENT_NAME) has no two neighbouring different letters to swap, so cases B1, B3 and B4 cannot send it misspelt; nothing was sent: give customer A another name, or run part-a",
    );
  }
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases,
      build: buildFullInvoiceChangesProbeRecords,
      expected: fullInvoiceChangesExpected,
      stopCaseOnMismatch: true,
    },
    hooks,
  );
}

const TWELVE_AT_TWO_RATES = [
  ["10.00", "4.55", "0.45"],
  ["21.00", "5.79", "1.21"],
];

// `clockOf` freezes this record's FechaHoraHusoGenRegistro to the named
// record's, as Waitron writes a credit and its full invoice with one clock.
// The build stops when that time is over 200 seconds old, because AEAT answers
// 2004 for a record generated more than 240 seconds before it arrives.
// `unvalidated` skips the library's validate so AEAT, not the library, answers
// case (c): its future FechaOperacion is a validate error.
const CREDIT_THEN_FULL_STAGES = {
  caseAReceipt: {
    record: "receipt of 9.00 at 10% dated today (F2)",
    type: "F2",
    lines: NINE_AT_TEN,
  },
  caseACredit: {
    record: "credit of -9.00 at 10% dated today, no FechaOperacion (F2)",
    type: "F2",
    lines: negated(NINE_AT_TEN),
  },
  caseAInvoice: {
    record:
      "full invoice of 9.00 at 10% to the recipient dated today, no FechaOperacion, generated at the credit's time (F1)",
    type: "F1",
    lines: NINE_AT_TEN,
    clockOf: "caseACredit",
  },
  caseBReceipt: {
    record: "receipt of 12.00, 5.00 at 10% and 7.00 at 21%, dated yesterday (F2)",
    type: "F2",
    day: -1,
    lines: TWELVE_AT_TWO_RATES,
  },
  caseBCredit: {
    record: "credit of -12.00 at both rates dated today, FechaOperacion yesterday (F2)",
    type: "F2",
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
  },
  caseBInvoice: {
    record:
      "full invoice of 12.00 at both rates to the recipient dated today, FechaOperacion yesterday, generated at the credit's time (F1)",
    type: "F1",
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    clockOf: "caseBCredit",
  },
  caseCCredit: {
    record: "credit of -9.00 at 10% dated today, FechaOperacion tomorrow (F2)",
    type: "F2",
    operation: 1,
    lines: negated(NINE_AT_TEN),
    reportedOnly: true,
    unvalidated: true,
    expectedText: "reported only (expected refused)",
  },
  caseDInvoice: {
    record:
      "full invoice of 12.00 at both rates to the recipient dated today, FechaOperacion yesterday (F1)",
    type: "F1",
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    reportedOnly: true,
  },
  caseDReplacement: {
    record:
      "replacement of the full invoice with the same figures, FechaOperacion yesterday, rectified 0.00 + 0.00 (R4 S)",
    type: "R4",
    names: "caseDInvoice",
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    rectified: ["0.00", "0.00"],
    reportedOnly: true,
  },
  caseECredit: {
    record: "credit of -12.00 at both rates dated today, FechaOperacion yesterday (F2)",
    type: "F2",
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    reportedOnly: true,
  },
  caseEReplacement: {
    record:
      "replacement of the credit with the same negative figures, FechaOperacion yesterday, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseECredit",
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    rectified: ["0.00", "0.00"],
    reportedOnly: true,
  },
};

const CREDIT_THEN_FULL_CASES = [
  [["caseAReceipt"], ["caseACredit"], ["caseAInvoice"]],
  [["caseBReceipt"], ["caseBCredit"], ["caseBInvoice"]],
  [["caseCCredit"]],
  [["caseDInvoice"], ["caseDReplacement"]],
  [["caseECredit"], ["caseEReplacement"]],
];

const CREDIT_THEN_FULL_CHAIN_START = new Map(
  CREDIT_THEN_FULL_CASES.flatMap((requests) =>
    requests.flat().map((stage) => [stage, requests[0][0]]),
  ),
);

const CREDIT_THEN_FULL_SERIAL_ENDS = new Map(
  CREDIT_THEN_FULL_CASES.flatMap((requests) =>
    requests.flat().map((stage, i) => [stage, `${stage[4]}${i + 1}`]),
  ),
);

const CREDIT_THEN_FULL_SERIES = { F2: "FS", F1: "FF", R4: "R4", R5: "R5" };

export function buildCreditThenFullInvoiceProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-CFI-${CREDIT_THEN_FULL_SERIES[CREDIT_THEN_FULL_STAGES[stage].type]}/`)}-${CREDIT_THEN_FULL_SERIAL_ENDS.get(stage)}`;
  for (const stage of stages) {
    const spec = CREDIT_THEN_FULL_STAGES[stage];
    const letter = stage[4].toLowerCase();
    const start = CREDIT_THEN_FULL_CHAIN_START.get(stage);
    assertChainDay(built, now, CREDIT_THEN_FULL_STAGES[start].day ?? 0, letter);
    const clockRecord = namedRecord(built, stage, spec.clockOf, serialOf);
    const clockAge = clockRecord
      ? now.getTime() - Date.parse(clockRecord.FechaHoraHusoGenRegistro)
      : 0;
    if (clockAge > 200_000) {
      throw new Error(
        `Case (${letter})'s full invoice would carry its credit's FechaHoraHusoGenRegistro ${clockRecord.FechaHoraHusoGenRegistro}, so it would be at least ${Math.floor(clockAge / 1000)} seconds old on arrival against AEAT's 240-second margin: nothing more was sent; run again`,
      );
    }
    const record = chainedProbeRecord(base, {
      serial: serialOf(stage),
      issueDate: madridDayFrom(now, spec.day ?? 0),
      reference: `CI-CFI-${options.runId}-${CREDIT_THEN_FULL_SERIAL_ENDS.get(stage).toUpperCase()}`,
      type: spec.type,
      named: namedRecord(built, stage, spec.names, serialOf),
      rectified: spec.rectified,
      operationDate: spec.operation ? madridDayFrom(now, spec.operation) : undefined,
      description: `Credit then full invoice probe: case ${letter} ${stage.slice(5)}`,
      lines: spec.lines,
      previous: built.at(-1),
      generatedAt: clockRecord ? new Date(clockRecord.FechaHoraHusoGenRegistro) : now,
      installation: `CI-CFI-${options.runId}-${letter.toUpperCase()}`,
      validated: !spec.unvalidated,
    });
    built.push(record);
  }
  return built.slice(chain.length);
}

function creditThenFullInvoiceExpected(stage) {
  return CREDIT_THEN_FULL_STAGES[stage].reportedOnly ? undefined : { state: "Correcto" };
}

export function creditThenFullInvoiceSummary(stage, entry) {
  return {
    case: stage[4].toLowerCase(),
    record: CREDIT_THEN_FULL_STAGES[stage].record,
    expected:
      creditThenFullInvoiceExpected(stage)?.state ??
      CREDIT_THEN_FULL_STAGES[stage].expectedText ??
      "reported only",
    ...answerSummary(entry),
  };
}

export function creditThenFullInvoicePassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(CREDIT_THEN_FULL_STAGES)
      .filter((stage) => creditThenFullInvoiceExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

export function submitCreditThenFullInvoiceProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: CREDIT_THEN_FULL_CASES,
      build: buildCreditThenFullInvoiceProbeRecords,
      expected: creditThenFullInvoiceExpected,
    },
    hooks,
  );
}

const REFUSED_CREDIT_SERIES = { F2: "FS", F1: "FF", R5: "R5" };

const REFUSED_CREDIT_STAGES = {
  caseAReceipt: {
    record: "receipt of 9.00 at 10% dated today (F2)",
    type: "F2",
    lines: NINE_AT_TEN,
  },
  caseACredit: {
    record: "credit of -9.00 at 10% dated tomorrow, no FechaOperacion (F2)",
    type: "F2",
    day: 1,
    lines: negated(NINE_AT_TEN),
    state: "Incorrecto",
    code: 1112,
  },
  caseAReplacement: {
    record:
      "replacement of the refused credit with the same negative figures dated today, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseACredit",
    lines: negated(NINE_AT_TEN),
    rectified: ["0.00", "0.00"],
    state: null,
  },
  caseAInvoice: {
    record: "full invoice of 9.00 at 10% to the recipient dated today, no FechaOperacion (F1)",
    type: "F1",
    lines: NINE_AT_TEN,
    state: null,
  },
  caseBReceipt: {
    record: "receipt of 12.00, 5.00 at 10% and 7.00 at 21%, dated yesterday (F2)",
    type: "F2",
    day: -1,
    lines: TWELVE_AT_TWO_RATES,
  },
  caseBCredit: {
    record: "credit of -12.00 at both rates dated tomorrow, FechaOperacion yesterday (F2)",
    type: "F2",
    day: 1,
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    state: "Incorrecto",
    code: 1112,
  },
  caseBReplacement: {
    record:
      "replacement of the refused credit with the same negative figures dated today, FechaOperacion yesterday, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseBCredit",
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    rectified: ["0.00", "0.00"],
    state: null,
  },
  caseBInvoice: {
    record:
      "full invoice of 12.00 at both rates to the recipient dated today, FechaOperacion yesterday (F1)",
    type: "F1",
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    state: null,
  },
};

const REFUSED_CREDIT_CASES = [
  [["caseAReceipt"], ["caseACredit"], ["caseAReplacement"], ["caseAInvoice"]],
  [["caseBReceipt"], ["caseBCredit"], ["caseBReplacement"], ["caseBInvoice"]],
];

const REFUSED_CREDIT_CHAIN_START = new Map(
  REFUSED_CREDIT_CASES.flatMap((requests) =>
    requests.flat().map((stage) => [stage, requests[0][0]]),
  ),
);

const REFUSED_CREDIT_SERIAL_ENDS = new Map(
  REFUSED_CREDIT_CASES.flatMap((requests) =>
    requests.flat().map((stage, i) => [stage, `${stage[4]}${i + 1}`]),
  ),
);

export function buildRefusedCreditReplacementProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-RCR-${REFUSED_CREDIT_SERIES[REFUSED_CREDIT_STAGES[stage].type]}/`)}-${REFUSED_CREDIT_SERIAL_ENDS.get(stage)}`;
  for (const stage of stages) {
    const spec = REFUSED_CREDIT_STAGES[stage];
    const letter = stage[4].toLowerCase();
    const start = REFUSED_CREDIT_CHAIN_START.get(stage);
    assertChainDay(built, now, REFUSED_CREDIT_STAGES[start].day ?? 0, letter);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, spec.day ?? 0),
        reference: `CI-RCR-${options.runId}-${REFUSED_CREDIT_SERIAL_ENDS.get(stage).toUpperCase()}`,
        type: spec.type,
        named: namedRecord(built, stage, spec.names, serialOf),
        rectified: spec.rectified,
        operationDate: spec.operation ? madridDayFrom(now, spec.operation) : undefined,
        description: `Refused credit replacement probe: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: spec.day === 1 ? sameMadridTimeTomorrow(now) : now,
        installation: `CI-RCR-${options.runId}-${letter.toUpperCase()}`,
      }),
    );
  }
  return built.slice(chain.length);
}

function refusedCreditReplacementExpected(stage) {
  const { state = "Correcto", code } = REFUSED_CREDIT_STAGES[stage];
  if (state === null) return undefined;
  return { state, code, text: code === undefined ? state : `${state} ${code}` };
}

export function refusedCreditReplacementSummary(stage, entry) {
  return {
    case: stage[4].toLowerCase(),
    record: REFUSED_CREDIT_STAGES[stage].record,
    expected: refusedCreditReplacementExpected(stage)?.text ?? "reported only",
    ...answerSummary(entry),
  };
}

export function refusedCreditReplacementPassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(REFUSED_CREDIT_STAGES)
      .filter((stage) => refusedCreditReplacementExpected(stage) !== undefined)
      .every(
        (stage) =>
          evidence[stage]?.matchesExpectation === true &&
          evidence.consulta?.[stage]?.matchesExpectation === true,
      )
  );
}

export function submitRefusedCreditReplacementProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: REFUSED_CREDIT_CASES,
      build: buildRefusedCreditReplacementProbeRecords,
      expected: refusedCreditReplacementExpected,
      stopCaseOnMismatch: true,
    },
    hooks,
  );
}

const REFUSED_REISSUE_SERIES = { F2: "FS", F1: "FF", R4: "R4", R5: "R5" };

const REFUSED_REISSUE_STAGES = {
  caseAReceipt: {
    record: "receipt of 9.00 at 10% dated today (F2)",
    type: "F2",
    lines: NINE_AT_TEN,
  },
  caseACredit: {
    record: "credit of -9.00 at 10% dated tomorrow, no FechaOperacion (F2)",
    type: "F2",
    day: 1,
    lines: negated(NINE_AT_TEN),
    state: "Incorrecto",
    code: 1112,
  },
  caseAInvoice: {
    record:
      "full invoice of 9.00 at 10% to the recipient dated tomorrow, no FechaOperacion, in the credit's request (F1)",
    type: "F1",
    day: 1,
    lines: NINE_AT_TEN,
    state: "Incorrecto",
    code: 1112,
  },
  caseAInvoiceReplacement: {
    record:
      "replacement of the refused full invoice with the same figures to the recipient dated today, rectified 0.00 + 0.00 (R4 S)",
    type: "R4",
    names: "caseAInvoice",
    lines: NINE_AT_TEN,
    rectified: ["0.00", "0.00"],
  },
  caseACreditReplacement: {
    record:
      "replacement of the refused credit with the same negative figures dated today, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseACredit",
    lines: negated(NINE_AT_TEN),
    rectified: ["0.00", "0.00"],
  },
  caseBReceipt: {
    record: "receipt of 12.00, 5.00 at 10% and 7.00 at 21%, dated yesterday (F2)",
    type: "F2",
    day: -1,
    lines: TWELVE_AT_TWO_RATES,
  },
  caseBCredit: {
    record: "credit of -12.00 at both rates dated tomorrow, FechaOperacion yesterday (F2)",
    type: "F2",
    day: 1,
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    state: "Incorrecto",
    code: 1112,
  },
  caseBInvoice: {
    record:
      "full invoice of 12.00 at both rates to the recipient dated tomorrow, FechaOperacion yesterday, in the credit's request (F1)",
    type: "F1",
    day: 1,
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    state: "Incorrecto",
    code: 1112,
  },
  caseBInvoiceReplacement: {
    record:
      "replacement of the refused full invoice with the same figures to the recipient dated today, FechaOperacion yesterday, rectified 0.00 + 0.00 (R4 S)",
    type: "R4",
    names: "caseBInvoice",
    operation: -1,
    lines: TWELVE_AT_TWO_RATES,
    rectified: ["0.00", "0.00"],
  },
  caseBCreditReplacement: {
    record:
      "replacement of the refused credit with the same negative figures dated today, FechaOperacion yesterday, rectified 0.00 + 0.00 (R5 S)",
    type: "R5",
    names: "caseBCredit",
    operation: -1,
    lines: negated(TWELVE_AT_TWO_RATES),
    rectified: ["0.00", "0.00"],
  },
};

const REFUSED_REISSUE_CASES = [
  [
    ["caseAReceipt"],
    ["caseACredit", "caseAInvoice"],
    ["caseAInvoiceReplacement"],
    ["caseACreditReplacement"],
  ],
  [
    ["caseBReceipt"],
    ["caseBCredit", "caseBInvoice"],
    ["caseBInvoiceReplacement"],
    ["caseBCreditReplacement"],
  ],
];

const REFUSED_REISSUE_CHAIN_START = new Map(
  REFUSED_REISSUE_CASES.flatMap((requests) =>
    requests.flat().map((stage) => [stage, requests[0][0]]),
  ),
);

const REFUSED_REISSUE_SERIAL_ENDS = new Map(
  REFUSED_REISSUE_CASES.flatMap((requests) =>
    requests.flat().map((stage, i) => [stage, `${stage[4]}${i + 1}`]),
  ),
);

export function buildRefusedReissueRepairProbeRecords(options, stages, now, chain = []) {
  const base = buildTestRecord({ ...options, now });
  const built = [...chain];
  const serialOf = (stage) =>
    `${base.IDFactura.NumSerieFactura.replace("CI/", `CI-RRR-${REFUSED_REISSUE_SERIES[REFUSED_REISSUE_STAGES[stage].type]}/`)}-${REFUSED_REISSUE_SERIAL_ENDS.get(stage)}`;
  for (const stage of stages) {
    const spec = REFUSED_REISSUE_STAGES[stage];
    const letter = stage[4].toLowerCase();
    const start = REFUSED_REISSUE_CHAIN_START.get(stage);
    assertChainDay(built, now, REFUSED_REISSUE_STAGES[start].day ?? 0, letter);
    built.push(
      chainedProbeRecord(base, {
        serial: serialOf(stage),
        issueDate: madridDayFrom(now, spec.day ?? 0),
        reference: `CI-RRR-${options.runId}-${REFUSED_REISSUE_SERIAL_ENDS.get(stage).toUpperCase()}`,
        type: spec.type,
        named: namedRecord(built, stage, spec.names, serialOf),
        rectified: spec.rectified,
        operationDate: spec.operation ? madridDayFrom(now, spec.operation) : undefined,
        description: `Refused reissue repair probe: case ${letter} ${stage.slice(5)}`,
        lines: spec.lines,
        previous: built.at(-1),
        generatedAt: spec.day === 1 ? sameMadridTimeTomorrow(now) : now,
        installation: `CI-RRR-${options.runId}-${letter.toUpperCase()}`,
      }),
    );
  }
  return built.slice(chain.length);
}

function refusedReissueRepairExpected(stage) {
  const { state = "Correcto", code } = REFUSED_REISSUE_STAGES[stage];
  return { state, code, text: code === undefined ? state : `${state} ${code}` };
}

export function refusedReissueRepairSummary(stage, entry) {
  return {
    case: stage[4].toLowerCase(),
    record: REFUSED_REISSUE_STAGES[stage].record,
    expected: refusedReissueRepairExpected(stage).text,
    ...answerSummary(entry),
  };
}

export function refusedReissueRepairPassed(evidence) {
  return (
    !evidence.incomplete &&
    Object.keys(REFUSED_REISSUE_STAGES).every(
      (stage) =>
        evidence[stage]?.matchesExpectation === true &&
        evidence.consulta?.[stage]?.matchesExpectation === true,
    )
  );
}

export function submitRefusedReissueRepairProbe(client, cabecera, options, hooks) {
  return submitChainedProbe(
    client,
    cabecera,
    options,
    {
      cases: REFUSED_REISSUE_CASES,
      build: buildRefusedReissueRepairProbeRecords,
      expected: refusedReissueRepairExpected,
      stopCaseOnMismatch: true,
      // Waitron's planned fix offers the credit's replacement once AEAT holds the
      // full invoice, answered Correcto or AceptadoConErrores.
      carriesOn: (stage, line) =>
        REFUSED_REISSUE_STAGES[stage].type === "R4" && line.EstadoRegistro === "AceptadoConErrores",
    },
    hooks,
  );
}

export async function submitFourBehaviourProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawReply = () => undefined,
    clearRawReply = () => {},
  } = {},
) {
  const evidence = { incomplete: false, incompleteStages: [] };
  let previous;
  let original;
  let issuedAt;
  let cancellation;
  for (const stage of [
    "original",
    "cancellation",
    "cancellationRetry",
    "zero",
    "validHash",
    "wrongHash",
  ]) {
    if (stage.startsWith("cancellation") && !original) continue;
    const entry = {};
    try {
      if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
      const sentAt = now();
      entry.sentAt = sentAt.toISOString();
      let record;
      if (stage === "cancellation") {
        cancellation = buildTestCancellation({ record: original, issuedAt, now: sentAt });
        record = cancellation;
      } else if (stage === "cancellationRetry") {
        record = cancellation;
      } else {
        const built = buildTestRecord({
          ...options,
          now: sentAt,
          runId: `${options.runId}-FOUR-${stage}`,
        });
        record = { ...built, TipoFactura: "F2" };
        delete record.Destinatarios;
        if (stage === "zero") {
          record = {
            ...record,
            Desglose: record.Desglose.map((line) => ({
              ...line,
              BaseImponibleOimporteNoSujeto: "0.00",
              CuotaRepercutida: "0.00",
            })),
            CuotaTotal: "0.00",
            ImporteTotal: "0.00",
          };
        }
        record.Huella = computeHuella(record);
        if (stage === "wrongHash") {
          record.Huella = (record.Huella[0] === "0" ? "1" : "0") + record.Huella.slice(1);
        }
        if (stage === "original") {
          original = record;
          issuedAt = sentAt;
        }
      }
      entry.record = record;
      clearRawReply();
      entry.response = await client.submit(cabecera, [
        stage.startsWith("cancellation") ? { RegistroAnulacion: record } : { RegistroAlta: record },
      ]);
      entry.rawReply = rawReply();
      previous = entry.response;
      const lines = entry.response.RespuestaLinea ?? [];
      const line = lines[0];
      const batchState = {
        Correcto: "Correcto",
        AceptadoConErrores: "ParcialmenteCorrecto",
        Incorrecto: "Incorrecto",
      }[line?.EstadoRegistro];
      const complete =
        typeof entry.rawReply === "string" &&
        entry.rawReply.length > 0 &&
        lines.length === 1 &&
        isDeepStrictEqual(line.IDFactura, successorRecordKey(record)) &&
        batchState !== undefined &&
        entry.response.EstadoEnvio === batchState;
      entry.matchesExpectation =
        complete &&
        (stage === "cancellationRetry"
          ? line.CodigoErrorRegistro === 3000 &&
            line.RegistroDuplicado?.EstadoRegistroDuplicado === "Anulada"
          : stage === "wrongHash"
            ? line.EstadoRegistro === "AceptadoConErrores" && line.CodigoErrorRegistro === 2000
            : line.EstadoRegistro === "Correcto");
      evidence[stage] = entry;
      if (!complete || (stage === "original" && line.EstadoRegistro === "Incorrecto")) {
        evidence.incomplete = true;
        evidence.incompleteStages.push(stage);
        if (stage === "original") original = undefined;
        report(stage, entry);
        continue;
      }
      if (["cancellationRetry", "zero", "validHash", "wrongHash"].includes(stage)) {
        const identity = successorRecordKey(record);
        const [day, month, year] = identity.FechaExpedicionFactura.split("-");
        clearRawReply();
        entry.consultation = await client.consultar(
          issuerConsultaHeader(cabecera.ObligadoEmision),
          {
            Ejercicio: year,
            Periodo: month,
            NumSerieFactura: identity.NumSerieFactura,
            FechaExpedicionFactura: `${day}-${month}-${year}`,
          },
        );
        entry.consultationRawReply = rawReply();
        assertConsultation(entry.consultation);
      }
      report(stage, entry);
    } catch (error) {
      if (entry.record && !entry.response) entry.rawReply = rawReply();
      else if (entry.response && !entry.consultation) entry.consultationRawReply = rawReply();
      evidence[stage] = entry;
      report(stage, entry);
      return {
        ...evidence,
        incomplete: true,
        stoppedAfter: stage,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return evidence;
}

export function buildDecimalVariantTestRecord(options) {
  const built = buildTestRecordWith(options, {
    serialPrefix: "CI-DECIMAL",
    referencePrefix: "CI-DECIMAL",
    description: "Prueba de decimales léxicos en preproducción",
    desglose: [
      {
        ClaveRegimen: "01",
        CalificacionOperacion: "S1",
        TipoImpositivo: "21.00",
        BaseImponibleOimporteNoSujeto: "100.00",
        CuotaRepercutida: "21.00",
      },
    ],
    cuotaTotal: "21.00",
    importeTotal: "121.00",
  });
  // Only the two hash-input totals bypass the builder's two-decimal policy; local validation
  // intentionally flags their format, while the pinned filing XSD permits one decimal.
  const record = {
    ...built,
    CuotaTotal: "21.0",
    ImporteTotal: "121.0",
  };
  return { ...record, Huella: computeHuella(record) };
}

export function buildTextTrimProbeRecords(
  options,
  references = [
    ["space", " "],
    ["tab", "\t"],
    ["line-feed", "\n"],
    ["nbsp", "\u00a0"],
  ].map(([variant, padding]) => [variant, `${padding}CI-TRIM-${options.runId}${padding}`]),
) {
  return references.map(([variant, RefExterna]) => {
    const built = buildTestRecord(options);
    const record = {
      ...built,
      IDFactura: {
        ...built.IDFactura,
        NumSerieFactura: built.IDFactura.NumSerieFactura.replace("CI/", `CI-TRIM-${variant}/`),
      },
      RefExterna,
    };
    return { variant, record: { ...record, Huella: computeHuella(record) } };
  });
}

export function buildStateTransitionProbeRecords(options) {
  const base = buildTestRecord(options);
  const withIdentity = (suffix) => {
    const record = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-STATE-${suffix}/`),
      },
      RefExterna: `CI-STATE-${suffix}-${options.runId}`,
    };
    return { ...record, Huella: computeHuella(record) };
  };
  const accepted = withIdentity("DUP");
  const rejected = { ...withIdentity("REJ"), RechazoPrevio: "S" };
  const correction = { ...rejected, Subsanacion: "S", RechazoPrevio: "X" };
  return { accepted, rejected, correction };
}

export function buildFirstRecordProbeRecords(options) {
  const base = buildTestRecord(options);
  const predecessor = (record) => ({ ...record.IDFactura, Huella: record.Huella });
  const make = (suffix, systemId, chain, previous) => {
    const record = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-FIRST-${suffix}/`),
      },
      RefExterna: `CI-FIRST-${suffix}-${options.runId}`,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        IdSistemaInformatico: systemId,
        NumeroInstalacion: `CI-FIRST-${options.runId}-${chain}`,
      },
      Encadenamiento: previous
        ? { RegistroAnterior: predecessor(previous) }
        : { PrimerRegistro: "S" },
    };
    return { ...record, Huella: computeHuella(record) };
  };
  const repeatedFirst = make("REPEAT-1", "F1", "R");
  const chainedFirst = make("CHAIN-1", "F2", "C");
  const correctionFirst = make("CORR-1", "F3", "X");
  const rejected = { ...make("CORR-2", "F3", "X", correctionFirst), RechazoPrevio: "S" };
  return {
    repeated: {
      first: repeatedFirst,
      second: make("REPEAT-2", "F1", "R"),
    },
    chained: {
      first: chainedFirst,
      second: make("CHAIN-2", "F2", "C", chainedFirst),
    },
    correction: {
      first: correctionFirst,
      rejected,
      corrected: { ...rejected, Subsanacion: "S", RechazoPrevio: "X" },
    },
  };
}

export function buildRejectedPredecessorProbeRecords(options, count = 3) {
  if (!Number.isInteger(count) || count < 2 || count > 1000) {
    throw new Error("Rejected-predecessor batch must contain 2 to 1000 records");
  }
  const base = buildTestRecord(options);
  const chain = (kind) => {
    const records = [];
    for (let index = 0; index < count; index++) {
      const previous = records.at(-1);
      const record = {
        ...base,
        IDFactura: {
          ...base.IDFactura,
          NumSerieFactura: base.IDFactura.NumSerieFactura.replace(
            "CI/",
            `CI-RP-${kind}-${String(index + 1).padStart(4, "0")}/`,
          ),
        },
        RefExterna: `CI-RP-${kind}-${index + 1}-${options.runId}`,
        SistemaInformatico: {
          ...base.SistemaInformatico,
          NumeroInstalacion: `CI-RP-${options.runId}-${kind}`,
        },
        Encadenamiento: previous
          ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
          : { PrimerRegistro: "S" },
        ...(kind === "R" && index === 0 ? { RechazoPrevio: "S" } : {}),
      };
      records.push({ ...record, Huella: computeHuella(record) });
    }
    return records;
  };
  return { rejected: chain("R"), control: chain("C") };
}

// Above two records the order is sorted neither way; two records allow only the reversed order.
export function replyOrderPermutation(size, key) {
  const values = Array.from({ length: size }, (_, index) => index + 1);
  if (size === 2) return [2, 1];
  let seed = [...`${key}:${size}`].reduce(
    (hash, char) => Math.imul(hash ^ char.charCodeAt(0), 16777619),
    2166136261,
  );
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let index = size - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [values[index], values[other]] = [values[other], values[index]];
  }
  const sorted = (direction) =>
    values.every((value, index) => index === 0 || (value - values[index - 1]) * direction > 0);
  if (sorted(1) || sorted(-1)) [values[0], values[1]] = [values[1], values[0]];
  return values;
}

export function buildReplyOrderProbeRecords(options, size, { refusedAt } = {}) {
  if (!Number.isInteger(size) || size < 2 || size > 1000) {
    throw new Error("Reply-order envío must contain 2 to 1000 records");
  }
  const base = buildTestRecord(options);
  const numbers = replyOrderPermutation(size, "number");
  const issueOrder = replyOrderPermutation(size, "issue");
  const generatedOrder = replyOrderPermutation(size, "generated");
  const day = 24 * 60 * 60 * 1000;
  const records = [];
  for (let index = 0; index < size; index++) {
    const previous = records.at(-1);
    const number = numbers[index];
    const issuedAt = new Date(options.now.getTime() - (2 + ((issueOrder[index] - 1) % 5)) * day);
    const generatedAt = new Date(options.now.getTime() - generatedOrder[index] * 3000);
    const built = buildTestRecordWith(
      { ...options, now: issuedAt, generatedAt },
      {
        serialPrefix: "CI",
        referencePrefix: "CI",
        description: base.DescripcionOperacion,
        desglose: base.Desglose,
        cuotaTotal: base.CuotaTotal,
        importeTotal: base.ImporteTotal,
      },
    );
    const record = {
      ...built,
      IDFactura: {
        ...built.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace(
          "CI/",
          `CI-RO-${size}-${String(number).padStart(4, "0")}/`,
        ),
      },
      RefExterna: `CI-RO-${size}-${number}-${options.runId}`,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-RO-${options.runId}-${size}`,
      },
      Encadenamiento: previous
        ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
        : { PrimerRegistro: "S" },
      ...(index === refusedAt ? { RechazoPrevio: "S" } : {}),
    };
    records.push({ ...record, Huella: computeHuella(record) });
  }
  return records;
}

// [records in the envío, index of the record sent for refusal]
export const REPLY_ORDER_PLAN = [
  [2, undefined],
  [5, 2],
  [50, 25],
  [1000, 500],
];

export function readReplyLineSerials(xml) {
  const lines = xml.match(/<(?:[\w-]+:)?RespuestaLinea>[\s\S]*?<\/(?:[\w-]+:)?RespuestaLinea>/g);
  return (lines ?? []).map((line) => /<(?:[\w-]+:)?NumSerieFactura>([^<]*)</.exec(line)?.[1]);
}

export function buildAbsentOriginalCancellationProbeRecords(options) {
  const base = buildTestRecord(options);
  const ordinaryAlta = {
    ...base,
    IDFactura: {
      ...base.IDFactura,
      NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", "CI-CANCEL-ORDINARY/"),
    },
    RefExterna: `CI-CANCEL-ORDINARY-${options.runId}`,
    SistemaInformatico: {
      ...base.SistemaInformatico,
      NumeroInstalacion: `CI-CANCEL-${options.runId}-O`,
    },
  };
  const alta = { ...ordinaryAlta, Huella: computeHuella(ordinaryAlta) };
  const ordinaryCancellation = buildTestCancellation({
    record: alta,
    issuedAt: options.now,
    now: options.now,
  });
  const absent = buildAnulacionRecord({
    IDEmisorFacturaAnulada: options.nif,
    NumSerieFacturaAnulada: base.IDFactura.NumSerieFactura.replace("CI/", "CI-CANCEL-ABSENT/"),
    FechaExpedicionFacturaAnulada: options.now,
    SinRegistroPrevio: "S",
    Encadenamiento: { PrimerRegistro: "S" },
    SistemaInformatico: {
      ...base.SistemaInformatico,
      NumeroInstalacion: `CI-CANCEL-${options.runId}-A`,
    },
    generadoEn: options.now,
    offsetMinutes: madridClock(options.now).offsetMinutes,
  });
  return {
    ordinary: { alta, cancellation: ordinaryCancellation },
    absent: { cancellation: absent },
  };
}

export function buildChangedDuplicateProbeRecords(options) {
  const base = buildTestRecord(options);
  const named = (kind) => {
    const record = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-DUP-${kind}/`),
      },
      RefExterna: `CI-DUP-${kind}-${options.runId}`,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-DUP-${options.runId}-${kind}`,
      },
    };
    return { ...record, Huella: computeHuella(record) };
  };
  const original = named("TEST");
  const changedContent = {
    ...original,
    Encadenamiento: { RegistroAnterior: { ...original.IDFactura, Huella: original.Huella } },
    DescripcionOperacion: "Prueba duplicada con contenido distinto en preproducción",
    Desglose: [
      { ...original.Desglose[0], BaseImponibleOimporteNoSujeto: "2.00", CuotaRepercutida: "0.42" },
    ],
    CuotaTotal: "0.42",
    ImporteTotal: "2.42",
  };
  return {
    control: named("CONTROL"),
    original,
    changed: { ...changedContent, Huella: computeHuella(changedContent) },
  };
}

function successorProbeAlta(options, kind, position, previous) {
  const base = buildTestRecord(options);
  const record = {
    ...base,
    IDFactura: {
      ...base.IDFactura,
      NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-SU-${kind}-${position}/`),
    },
    RefExterna: `CI-SU-${kind}-${position}-${options.runId}`,
    SistemaInformatico: {
      ...base.SistemaInformatico,
      NumeroInstalacion: `CI-SU-${kind}-${options.runId}`,
    },
    Encadenamiento: previous
      ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
      : { PrimerRegistro: "S" },
  };
  return { ...record, Huella: computeHuella(record) };
}

export function buildConflictSuccessorProbeRecords(options) {
  const probes = {};
  for (const kind of ["control", "later", "batch"]) {
    const original = successorProbeAlta(options, kind, 1);
    if (kind === "control") {
      probes[kind] = { original, successor: successorProbeAlta(options, kind, 2, original) };
      continue;
    }
    const changedContent = {
      ...original,
      Encadenamiento: { RegistroAnterior: { ...original.IDFactura, Huella: original.Huella } },
      Desglose: [
        {
          ...original.Desglose[0],
          BaseImponibleOimporteNoSujeto: "2.00",
          CuotaRepercutida: "0.42",
        },
      ],
      CuotaTotal: "0.42",
      ImporteTotal: "2.42",
    };
    const changed = { ...changedContent, Huella: computeHuella(changedContent) };
    const successor = successorProbeAlta(options, kind, 2, changed);
    probes[kind] = {
      original,
      changed,
      successor,
      ...(kind === "batch" ? { later: successorProbeAlta(options, kind, 3, successor) } : {}),
    };
  }
  return probes;
}

export function buildHeldCancellationSuccessorProbeRecords(options) {
  const probes = {};
  for (const kind of ["control", "rejected"]) {
    const first = successorProbeAlta(options, `cancel-${kind}`, 1);
    const original = kind === "rejected" ? { ...first, RechazoPrevio: "S" } : first;
    const cancellation = buildTestCancellation({
      record: original,
      issuedAt: options.now,
      now: options.generatedAt ?? options.now,
    });
    const successor = successorProbeAlta(options, `cancel-${kind}`, 2, {
      IDFactura: original.IDFactura,
      Huella: cancellation.Huella,
    });
    probes[kind] = { original, cancellation, successor };
  }
  return probes;
}

function successorRecordKey(record) {
  return record.IDFactura.NumSerieFactura
    ? record.IDFactura
    : {
        IDEmisorFactura: record.IDFactura.IDEmisorFacturaAnulada,
        NumSerieFactura: record.IDFactura.NumSerieFacturaAnulada,
        FechaExpedicionFactura: record.IDFactura.FechaExpedicionFacturaAnulada,
      };
}

async function submitSuccessorStages(
  client,
  cabecera,
  stages,
  report,
  waitForSubmission,
  prepareChain,
) {
  const evidence = { incomplete: false };
  const names = [
    ...new Set([
      cabecera.ObligadoEmision.NombreRazon,
      ...stages.flatMap(([, recordsForStage]) =>
        recordsForStage().flatMap((record) => [
          record.NombreRazonEmisor,
          record.SistemaInformatico.NombreRazon,
          ...(record.Destinatarios?.IDDestinatario ?? []).map(({ NombreRazon }) => NombreRazon),
        ]),
      ),
    ]),
  ]
    .filter((name) => typeof name === "string" && name.length > 0)
    .sort((a, b) => b.length - a.length);
  const redact = (message) =>
    names.reduce(
      (text, name) => text.replaceAll(name, "[name]"),
      String(message).replace(/\b(?:ES)?[A-Z0-9]{9}\b/g, "[NIF]"),
    );
  let previous;
  let previousStage;
  for (const [stage, recordsForStage, prerequisite, allowMissingSibling, chain] of stages) {
    if (prerequisite?.held) {
      const records = recordsForStage();
      evidence[stage] = {
        notSubmitted: true,
        reason: "held-after-original-rejection",
        NumSerieFactura: recordSerial(records[0]),
        Huella: records[0].Huella,
      };
      report(stage, evidence[stage]);
      continue;
    }
    if (previous) {
      try {
        await waitForSubmission(previous.TiempoEsperaEnvio);
      } catch (error) {
        evidence.incomplete = true;
        evidence.stoppedAfter = previousStage;
        evidence.waitError = redact(error.message);
        return evidence;
      }
    }
    // Prepare unsent synthetic records after waiting; never rebuild the record being replayed.
    try {
      if (chain) prepareChain(chain, stage);
    } catch (error) {
      evidence[stage] = { generationError: redact(error instanceof Error ? error.message : error) };
      report(stage, evidence[stage]);
      evidence.incomplete = true;
      evidence.stoppedBefore = stage;
      return evidence;
    }
    const records = recordsForStage();
    let response;
    try {
      response = await client.submit(
        cabecera,
        records.map((record) =>
          record.IDFactura.NumSerieFactura
            ? { RegistroAlta: record }
            : { RegistroAnulacion: record },
        ),
      );
    } catch (error) {
      evidence[stage] = { transportError: redact(error.message) };
      report(stage, evidence[stage]);
      evidence.incomplete = true;
      evidence.stoppedAfter = stage;
      return evidence;
    }
    const replies = response.RespuestaLinea ?? [];
    const lines = records.map((record) => {
      const key = successorRecordKey(record);
      const matches = replies.filter((line) => isDeepStrictEqual(line.IDFactura, key));
      const line = matches.length === 1 ? matches[0] : undefined;
      return {
        NumSerieFactura: key.NumSerieFactura,
        FechaExpedicionFactura: key.FechaExpedicionFactura,
        HuellaEnviada: record.Huella,
        RegistroAnterior: record.Encadenamiento.RegistroAnterior && {
          NumSerieFactura: record.Encadenamiento.RegistroAnterior.NumSerieFactura,
          Huella: record.Encadenamiento.RegistroAnterior.Huella,
        },
        EstadoRegistro: line?.EstadoRegistro,
        CodigoErrorRegistro: line?.CodigoErrorRegistro,
        DescripcionErrorRegistro:
          line?.DescripcionErrorRegistro && redact(line.DescripcionErrorRegistro),
        RegistroDuplicado: line?.RegistroDuplicado && {
          ...line.RegistroDuplicado,
          DescripcionErrorRegistro:
            line.RegistroDuplicado.DescripcionErrorRegistro &&
            redact(line.RegistroDuplicado.DescripcionErrorRegistro),
        },
        Respuestas: matches.length,
      };
    });
    const entry = {
      EstadoEnvio: response.EstadoEnvio,
      TiempoEsperaEnvio: response.TiempoEsperaEnvio,
      CSV: response.CSV,
      lines,
      unexpected: replies.filter(
        (line) =>
          !records.some((record) => isDeepStrictEqual(line.IDFactura, successorRecordKey(record))),
      ).length,
      ...(stage === "batchRetry"
        ? {
            replayReason:
              evidence.batchConflict.lines[1].Respuestas === 0
                ? "missing-service-reply"
                : "simulated-client-lost-response",
          }
        : {}),
    };
    evidence[stage] = entry;
    report(stage, entry);
    const answered = (line) =>
      line.Respuestas === 1 &&
      ["Correcto", "AceptadoConErrores", "Incorrecto"].includes(line.EstadoRegistro);
    const envelopeValid =
      ["Correcto", "ParcialmenteCorrecto", "Incorrecto"].includes(response.EstadoEnvio) &&
      !(
        response.EstadoEnvio === "Correcto" &&
        lines.some((line) => line.EstadoRegistro !== "Correcto")
      ) &&
      !(
        response.EstadoEnvio === "Incorrecto" &&
        lines.some((line) => ["Correcto", "AceptadoConErrores"].includes(line.EstadoRegistro))
      );
    const complete = envelopeValid && entry.unexpected === 0 && lines.every(answered);
    if (!complete) evidence.incomplete = true;
    const first = lines[0];
    const expected =
      prerequisite === undefined ||
      (answered(first) &&
        [prerequisite.state].flat().includes(first.EstadoRegistro) &&
        (prerequisite.code === undefined ||
          String(first.CodigoErrorRegistro) === String(prerequisite.code)) &&
        (prerequisite.state !== "Correcto" || response.EstadoEnvio === "Correcto"));
    if (
      !envelopeValid ||
      !expected ||
      (!complete &&
        !(
          allowMissingSibling &&
          answered(first) &&
          lines[1].Respuestas === 0 &&
          entry.unexpected === 0
        ))
    ) {
      evidence.incomplete = true;
      evidence.stoppedAfter = stage;
      return evidence;
    }
    previous = response;
    previousStage = stage;
  }
  return evidence;
}

export function prepareSuccessorProbeChain(records, kind, buildRecords, options, now, stage) {
  if (stage === "batchLater") {
    records.batch.later = refreshProbeRecordGeneration(records.batch.later, now);
  } else {
    records[kind] = buildRecords({ ...options, generatedAt: now })[kind];
  }
}

export function submitConflictSuccessorProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
  prepareChain = () => {},
) {
  const accepted = { state: "Correcto" };
  const conflict = { state: "Incorrecto", code: 3000 };
  return submitSuccessorStages(
    client,
    cabecera,
    [
      ["controlOriginal", () => [records.control.original], accepted, false, "control"],
      ["controlSuccessor", () => [records.control.successor], accepted],
      ["laterOriginal", () => [records.later.original], accepted, false, "later"],
      ["laterConflict", () => [records.later.changed], conflict],
      ["laterSuccessor", () => [records.later.successor]],
      ["batchOriginal", () => [records.batch.original], accepted, false, "batch"],
      ["batchConflict", () => [records.batch.changed, records.batch.successor], conflict, true],
      ["batchRetry", () => [records.batch.successor]],
      ["batchLater", () => [records.batch.later], undefined, false, "batch"],
    ],
    report,
    waitForSubmission,
    prepareChain,
  );
}

export function submitHeldCancellationSuccessorProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
  prepareChain = () => {},
) {
  const accepted = { state: "Correcto" };
  return submitSuccessorStages(
    client,
    cabecera,
    [
      ["controlOriginal", () => [records.control.original], accepted, false, "control"],
      ["controlCancellation", () => [records.control.cancellation], accepted],
      ["controlSuccessor", () => [records.control.successor], accepted],
      [
        "rejectedOriginal",
        () => [records.rejected.original],
        { state: "Incorrecto", code: 1161 },
        false,
        "rejected",
      ],
      ["heldCancellation", () => [records.rejected.cancellation], { held: true }],
      ["rejectedSuccessor", () => [records.rejected.successor]],
    ],
    report,
    waitForSubmission,
    prepareChain,
  );
}

const RECEIPT_25_AT_TEN = [["10.00", "22.73", "2.27"]];
const RECEIPT_5_AT_TEN = [["10.00", "4.55", "0.45"]];
const SECOND_CANCELLATION_STAGES = {
  caseKIssue: { box: 1, lines: RECEIPT_25_AT_TEN, says: "receipt of 25.00", accepted: true },
  caseKFirstCancellation: { box: 1, says: "first cancellation of the 25.00", accepted: true },
  caseKSecondCancellation: { box: 2, says: "second cancellation of the 25.00" },
  caseKLater: { box: 2, lines: RECEIPT_5_AT_TEN, says: "later receipt of 5.00" },
  caseLIssue: { box: 1, lines: RECEIPT_25_AT_TEN, says: "receipt of 25.00", accepted: true },
  caseLFirstCancellation: { box: 2, says: "first cancellation of the 25.00", accepted: true },
  caseLSecondCancellation: { box: 1, says: "second cancellation of the 25.00" },
  caseLLater: { box: 1, lines: RECEIPT_5_AT_TEN, says: "later receipt of 5.00" },
};

function secondCancellationRecord(options, stage, now, records) {
  const { box, lines } = SECOND_CANCELLATION_STAGES[stage];
  const letter = stage[4];
  const base = buildTestRecord({ ...options, now });
  const installation = `CI-SC-${options.runId}-${letter}${box}`;
  const reference = `CI-SC-${options.runId}-${stage.slice(4)}`;
  const last = Object.values(records).findLast(
    (record) => record.SistemaInformatico.NumeroInstalacion === installation,
  );
  const previous = last && { IDFactura: successorRecordKey(last), Huella: last.Huella };
  if (lines) {
    return chainedProbeRecord(base, {
      serial: `${base.IDFactura.NumSerieFactura.replace("CI/", "CI-SC/")}-${letter}${stage.endsWith("Issue") ? 1 : 2}`,
      issueDate: madridDayFrom(now, 0),
      reference,
      type: "F2",
      description: `Second cancellation: case ${letter} ${stage.slice(5)}`,
      lines,
      previous,
      generatedAt: now,
      installation,
    });
  }
  const issued = records[`case${letter}Issue`];
  const body = {
    ...buildTestCancellation({
      record: issued,
      issuedAt: new Date(issued.FechaHoraHusoGenRegistro),
      now,
    }),
    RefExterna: reference,
    Encadenamiento: previous
      ? { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } }
      : { PrimerRegistro: "S" },
    SistemaInformatico: { ...base.SistemaInformatico, NumeroInstalacion: installation },
  };
  const record = { ...body, Huella: computeHuella(body) };
  assertValid(record, { now });
  return record;
}

// A refused second cancellation is an answer, so the later receipt still follows it.
async function submitSecondCancellationProbe(client, cabecera, options, report, reportConsulta) {
  const records = {};
  const stages = Object.keys(SECOND_CANCELLATION_STAGES);
  const evidence = await submitSuccessorStages(
    client,
    cabecera,
    stages.map((stage) => [
      stage,
      () => (records[stage] ? [records[stage]] : []),
      SECOND_CANCELLATION_STAGES[stage].accepted
        ? { state: ["Correcto", "AceptadoConErrores"] }
        : undefined,
      false,
      stage,
    ]),
    report,
    waitForNextSubmission,
    (stage) => {
      records[stage] = secondCancellationRecord(options, stage, new Date(), records);
    },
  );
  evidence.consulta = {};
  for (const [stage, record] of Object.entries(records)) {
    if (!SECOND_CANCELLATION_STAGES[stage].lines) continue;
    const refused = evidence[stage].lines?.[0].EstadoRegistro === "Incorrecto";
    const entry = await lookupSentRecord(
      client,
      issuerConsultaHeader(cabecera.ObligadoEmision),
      record,
    );
    delete entry.matchesExpectation;
    evidence.consulta[stage] = entry;
    if (refused || entry.EstadoRegistro === undefined) evidence.incomplete = true;
    reportConsulta(stage, entry);
  }
  return evidence;
}

const RECEIPT_42_AT_TEN = [["10.00", "38.18", "3.82"]];
// Invented numbers: the digits 98765432 or 98765431 with the check letter or digit they require.
const INVENTED_SPANISH_CUSTOMER = { NombreRazon: "Invented Customer", NIF: "98765432M" };
const SECOND_INVENTED_SPANISH_CUSTOMER = { NombreRazon: "Invented Customer", NIF: "98765431G" };
const INVENTED_EU_CUSTOMER = {
  NombreRazon: "Invented Customer",
  IDOtro: { CodigoPais: "DE", IDType: "02", ID: "DE987654328" },
};
const RESEND_REFUSED_CASES = {
  a: {
    caseAReceipt: { type: "F2", number: 1, says: "receipt of 42.00", lookUp: true },
    caseACorrection: {
      type: "R5",
      number: 2,
      names: "caseAReceipt",
      fault: true,
      says: "correction of -42.00, RechazoPrevio S without Subsanacion",
    },
    caseALater: { type: "F2", number: 3, says: "later receipt of 42.00" },
    caseAResend: {
      again: "caseACorrection",
      says: "the correction again, Subsanacion S and RechazoPrevio X",
      lookUp: true,
    },
  },
  b: {
    caseBReceipt: { type: "F2", number: 1, says: "receipt of 42.00", lookUp: true },
    caseBResend: {
      again: "caseBReceipt",
      says: "the receipt again, Subsanacion S and RechazoPrevio X",
    },
  },
  c: {
    caseCInvoice: {
      type: "F1",
      number: 1,
      recipient: INVENTED_SPANISH_CUSTOMER,
      says: "full invoice of 42.00 to an invented Spanish number",
    },
  },
  d: {
    caseDInvoice: {
      type: "F1",
      number: 1,
      recipient: INVENTED_EU_CUSTOMER,
      says: "full invoice of 42.00 to an invented German VAT number",
    },
  },
};

// A case goes on only while its records are answered as `expects` says; one without it is the
// question itself. An R4 without a `recipient` goes to the configured one.
const REPLACE_REFUSED_CASES = {
  a: {
    caseAInvoice: {
      type: "F1",
      number: 1,
      recipient: INVENTED_SPANISH_CUSTOMER,
      expects: "refused",
      says: "full invoice of 42.00 to an invented number",
    },
    caseAReplacement: {
      type: "R4",
      number: 2,
      names: "caseAInvoice",
      says: "R4 S of 42.00 to the configured customer, replacing 0.00, naming the refused invoice",
      lookUp: true,
    },
  },
  b: {
    caseBReceipt: {
      type: "F2",
      number: 1,
      expects: "accepted",
      says: "receipt of 42.00",
      lookUp: true,
    },
    caseBCredit: {
      type: "F2",
      number: 2,
      negative: true,
      expects: "accepted",
      says: "the receipt's credit, a receipt of -42.00",
      lookUp: true,
    },
    caseBInvoice: {
      type: "F1",
      number: 3,
      recipient: INVENTED_SPANISH_CUSTOMER,
      expects: "refused",
      says: "full invoice of 42.00 to an invented number",
    },
    caseBReplacement: {
      type: "R4",
      number: 4,
      names: "caseBInvoice",
      says: "R4 S of 42.00 to the configured customer, replacing 0.00, naming the refused invoice",
      lookUp: true,
    },
  },
  c: {
    caseCInvoice: {
      type: "F1",
      number: 1,
      recipient: INVENTED_SPANISH_CUSTOMER,
      expects: "refused",
      says: "full invoice of 42.00 to an invented number",
    },
    caseCFirstReplacement: {
      type: "R4",
      number: 2,
      names: "caseCInvoice",
      recipient: SECOND_INVENTED_SPANISH_CUSTOMER,
      expects: "refused",
      says: "R4 S of 42.00 to a second invented number, replacing 0.00, naming the refused invoice",
    },
    caseCReplacement: {
      type: "R4",
      number: 3,
      names: "caseCFirstReplacement",
      says: "R4 S of 42.00 to the configured customer, replacing 0.00, naming the refused first R4",
      lookUp: true,
    },
  },
};
const REFUSED_RECORD_PROBES = {
  "resend-refused": {
    cases: RESEND_REFUSED_CASES,
    choices: "all, a, b, c or d",
    prefix: "CI-RR",
    description: "Resend after a refusal",
  },
  "replace-refused": {
    cases: REPLACE_REFUSED_CASES,
    choices: "all, a, b or c",
    prefix: "CI-XR",
    description: "Replacement of a refused invoice",
  },
};

function chosenCases(mode, { cases, choices }, argument) {
  if (argument === undefined || argument === "" || argument === "all") return Object.keys(cases);
  if (Object.hasOwn(cases, argument)) return [argument];
  throw new Error(`Unknown ${mode} cases ${argument}: use ${choices}`);
}

function refusedRecordProbeRecord({ prefix, description }, options, stage, spec, now, records) {
  const letter = stage[4];
  const last = Object.values(records).at(-1);
  const previous = last && { IDFactura: last.IDFactura, Huella: last.Huella };
  const reference = `${prefix}-${options.runId}-${stage.slice(4)}`;
  if (spec.again) {
    const record = refreshProbeRecordGeneration(
      {
        ...records[spec.again],
        RefExterna: reference,
        Subsanacion: "S",
        RechazoPrevio: "X",
        Encadenamiento: { RegistroAnterior: { ...previous.IDFactura, Huella: previous.Huella } },
      },
      now,
    );
    assertValid(record, { now });
    return record;
  }
  const base = buildTestRecord({ ...options, now });
  const record = chainedProbeRecord(base, {
    serial: `${base.IDFactura.NumSerieFactura.replace("CI/", `${prefix}/`)}-${letter}${spec.number}`,
    issueDate: madridDayFrom(now, 0),
    reference,
    type: spec.type,
    named: records[spec.names],
    rectified: spec.type === "R4" ? ["0.00", "0.00"] : undefined,
    description: `${description}: case ${letter}`,
    lines: spec.type === "R5" || spec.negative ? negated(RECEIPT_42_AT_TEN) : RECEIPT_42_AT_TEN,
    previous,
    generatedAt: now,
    installation: `${prefix}-${options.runId}-${letter}`,
    recipient: spec.recipient,
  });
  return spec.fault ? { ...record, RechazoPrevio: "S" } : record;
}

// The cases are independent: one without an answer never keeps the others from being sent.
async function submitRefusedRecordProbe(
  probe,
  client,
  cabecera,
  options,
  letters,
  report,
  reportConsulta,
  reportUnexpected,
) {
  const withoutAnswer = new Set();
  const questionNotAnswered = [];
  const lookUps = [];
  let wait;
  for (const letter of letters) {
    const records = {};
    for (const [stage, spec] of Object.entries(probe.cases[letter])) {
      let evidence;
      for (const attempt of [1, 2]) {
        if (wait !== undefined) await waitForNextSubmission(wait);
        records[stage] ??= refusedRecordProbeRecord(
          probe,
          options,
          stage,
          spec,
          new Date(),
          records,
        );
        evidence = await submitSuccessorStages(
          client,
          cabecera,
          [[stage, () => [records[stage]]]],
          (_stage, entry) => report(stage, spec, attempt, entry),
          waitForNextSubmission,
        );
        const next = evidence[stage].TiempoEsperaEnvio;
        wait = isSubmissionWait(next) ? next : (wait ?? 60);
        if (evidence[stage].transportError === undefined) break;
      }
      if (spec.lookUp) lookUps.push([letter, stage, records[stage]]);
      if (evidence.incomplete) {
        withoutAnswer.add(letter.toUpperCase());
        break;
      }
      const { EstadoRegistro, CodigoErrorRegistro } = evidence[stage].lines[0];
      // 3000 is AEAT's duplicate: it already holds the invoice.
      const outcome =
        EstadoRegistro === "Incorrecto" && CodigoErrorRegistro !== 3000 ? "refused" : "accepted";
      if (spec.expects !== undefined && spec.expects !== outcome) {
        const answer = [EstadoRegistro, CodigoErrorRegistro].filter(Boolean).join(" ");
        reportUnexpected(
          stage,
          `expected ${spec.expects}, AEAT answered ${answer}: case ${letter.toUpperCase()} does not answer its question, and the rest of it was not sent`,
        );
        questionNotAnswered.push(letter.toUpperCase());
        break;
      }
    }
  }
  const header = issuerConsultaHeader(cabecera.ObligadoEmision);
  for (const [letter, stage, record] of lookUps) {
    let entry;
    for (const attempt of [1, 2]) {
      if (attempt === 2) await waitForNextSubmission(wait);
      entry = await lookupSentRecord(client, header, record);
      delete entry.matchesExpectation;
      reportConsulta(stage, entry);
      if (entry.error === undefined) break;
    }
    if (entry.error !== undefined) withoutAnswer.add(letter.toUpperCase());
  }
  return {
    withoutAnswer: [...withoutAnswer],
    ...(questionNotAnswered.length > 0 && { questionNotAnswered }),
  };
}

// One case per way a refusal can end, or a record can arrive late:
// A: refused for its date, which stops being in the future at midnight. The next two receipts of
//    its chain are accepted meanwhile, so it also arrives after its successors.
// B, C: refused because AEAT does not hold the invoice they correct or cancel, which then arrives.
// D: refused for a customer number that stays unknown.
// E: sent for the first time after its successors.
// F: a right record under a heading with the business's name misspelt.
// G: two chained records in one request, the first with that misspelt name inside.
// H: names an invented producer of the invoicing program.
// A to E are sent before the rest, which therefore cannot affect them; A's end waits for midnight.
const RESEND_UNCHANGED = {
  choices: "all, a, b, c, d, e, f, g or h",
  cases: { a: true, b: true, c: true, d: true, e: true, f: true, g: true, h: true },
};
const INVENTED_PRODUCER = { NombreRazon: "Invented Producer", NIF: "98765432M" };
// In the order they are sent. A step is sent only once the steps in `needs` were answered as named.
const RESEND_UNCHANGED_STEPS = {
  caseAOpening: { says: "opening receipt" },
  caseALate: { says: "receipt dated tomorrow, expected refused with 1112" },
  caseANext: { says: "receipt chained behind the refused one" },
  caseALast: { says: "receipt chained behind that one" },
  caseBCorrection: {
    says: "correction (Subsanacion S) of a receipt AEAT does not hold yet, expected refused with 3002",
  },
  caseBReceipt: { says: "the receipt it corrects", needs: { caseBCorrection: "refused" } },
  caseBCorrectionAgain: {
    says: "the refused correction again, unchanged",
    again: "caseBCorrection",
    needs: { caseBCorrection: "refused", caseBReceipt: "accepted" },
  },
  caseCCancellation: {
    says: "cancellation of a receipt AEAT does not hold yet, expected refused with 3002",
  },
  caseCReceipt: { says: "the receipt it cancels", needs: { caseCCancellation: "refused" } },
  caseCCancellationAgain: {
    says: "the refused cancellation again, unchanged",
    again: "caseCCancellation",
    needs: { caseCCancellation: "refused", caseCReceipt: "accepted" },
  },
  caseDInvoice: { says: "full invoice to an invented number, expected refused with 1239" },
  caseDInvoiceAgain: {
    says: "the refused full invoice again, unchanged",
    again: "caseDInvoice",
    needs: { caseDInvoice: "refused" },
  },
  caseEOpening: { says: "opening receipt" },
  caseENext: { says: "third receipt of the chain, sent before the second" },
  caseELast: { says: "fourth receipt of the chain, sent before the second" },
  caseELate: { says: "second receipt of the chain, sent after the third and fourth" },
  caseALateAgain: {
    says: "the refused receipt again, unchanged, now that its day has begun",
    again: "caseALate",
    needs: { caseALate: "refused" },
    afterMidnight: true,
    tries: 5,
  },
  caseFReceipt: {
    says: "right receipt, under a heading with the business's name misspelt",
    misspeltHeading: true,
  },
  caseGFirst: {
    says: "two chained receipts in one request, the first with the business's name misspelt inside, the second with the right name",
    with: "caseGSecond",
  },
  caseHReceipt: { says: "receipt naming an invented producer of the invoicing program" },
  caseHReceiptAgain: {
    says: "that receipt again, unchanged",
    again: "caseHReceipt",
    needs: { caseHReceipt: "refused" },
  },
};
const MINUTE = 60_000;
// The test service has refused a receipt dated the next day at 22:41 Madrid time (run 46070947073)
// and accepted one dated the new day at 00:10 (COMPLIANCE-AUDIT.md, 28 November 2026).
const AFTER_MIDNIGHT = { resend: 11 * MINUTE, generated: 10.5 * MINUTE };
const BEFORE_MIDNIGHT = { earliest: 300 * MINUTE, latest: 90 * MINUTE };

function nextMadridMidnight(now) {
  const [day, month, year] = madridDayFrom(now, 1).split("-").map(Number);
  const utcMidnight = Date.UTC(year, month - 1, day);
  return utcMidnight - madridClock(new Date(utcMidnight)).offsetMinutes * MINUTE;
}

function assertUnchangedResendStart(letters, now) {
  if (!letters.includes("a")) return;
  const left = nextMadridMidnight(now) - now.getTime();
  if (left > BEFORE_MIDNIGHT.earliest || left < BEFORE_MIDNIGHT.latest) {
    throw new Error(
      "Nothing was sent: case a waits for Madrid midnight, so start between 19:00 and 22:30 Madrid time",
    );
  }
}

function unchangedResendRecords(letter, options, now, opening) {
  const prefix = `CI-RU-${options.runId}-${letter.toUpperCase()}`;
  const base = buildTestRecord({ ...options, now });
  if (letter === "h") Object.assign(base.SistemaInformatico, INVENTED_PRODUCER);
  const build = (name, number, previous, { issuerName = options.name, ...changes } = {}) =>
    chainedProbeRecord(
      { ...base, NombreRazonEmisor: issuerName },
      {
        serial: `${base.IDFactura.NumSerieFactura.replace("CI/", "CI-RU/")}-${letter.toUpperCase()}${number}`,
        issueDate: madridDayFrom(now, 0),
        reference: `${prefix}${name}`,
        type: "F2",
        description: `Unchanged resend: case ${letter.toUpperCase()}`,
        lines: RECEIPT_42_AT_TEN,
        previous,
        generatedAt: now,
        installation: prefix,
        ...changes,
      },
    );
  if (letter === "a" || letter === "e") {
    // The rest is built after the opening receipt's wait: AEAT warns (2004) about a record over 240
    // seconds old, and the late one is sent last.
    if (!opening) return { opening: build("Opening", 1) };
    // Generated within AEAT's 240 seconds of its second sending, so no 2004 hides another answer.
    const dated = letter === "a" && {
      issueDate: madridDayFrom(now, 1),
      generatedAt: new Date(nextMadridMidnight(now) + AFTER_MIDNIGHT.generated),
    };
    const late = build("Late", 2, opening, dated || {});
    const next = build("Next", 3, late);
    const last = build("Last", 4, next);
    return { opening, late, next, last };
  }
  if (letter === "d") {
    return {
      invoice: build("Invoice", 1, undefined, {
        type: "F1",
        recipient: INVENTED_SPANISH_CUSTOMER,
      }),
    };
  }
  if (letter === "g") {
    const first = build("First", 1, undefined, { issuerName: misspeltName(options.name) });
    return { first, second: build("Second", 2, first) };
  }
  const receipt = build("Receipt", 1);
  if (letter === "f" || letter === "h") return { receipt };
  const changed =
    letter === "b"
      ? {
          ...receipt,
          Subsanacion: "S",
          Encadenamiento: { RegistroAnterior: { ...receipt.IDFactura, Huella: receipt.Huella } },
        }
      : buildTestCancellation({ record: receipt, issuedAt: now, now });
  const name = letter === "b" ? "correction" : "cancellation";
  const body = { ...changed, RefExterna: `${prefix}${name[0].toUpperCase()}${name.slice(1)}` };
  const record = { ...body, Huella: computeHuella(body) };
  assertValid(record, { now });
  return { receipt, [name]: record };
}

function unchangedResendAnswer({ transportError, lines }, reply) {
  if (transportError !== undefined) {
    // A fault that blames the sender is AEAT's answer to the whole request.
    const fault = /<faultcode[^>]*>[^<]*Client[^<]*<[\s\S]*?<faultstring[^>]*>([^<]*)</.exec(
      reply ?? "",
    );
    return fault
      ? { kind: "refused whole", text: `WHOLE SENDING REFUSED (${fault[1].trim()})` }
      : { kind: "none", text: `no answer (${transportError})` };
  }
  const each = lines.map(unchangedResendLineAnswer);
  const kinds = new Set(each.map(({ kind }) => kind));
  return {
    kind: kinds.size === 1 ? each[0].kind : kinds.has("none") ? "none" : "mixed",
    text: each.map(({ text }) => text).join(", then "),
  };
}

function unchangedResendLineAnswer({
  EstadoRegistro,
  CodigoErrorRegistro,
  DescripcionErrorRegistro,
  RegistroDuplicado,
}) {
  const detail = [CodigoErrorRegistro, DescripcionErrorRegistro].filter(Boolean).join(" ");
  if (["Correcto", "AceptadoConErrores"].includes(EstadoRegistro)) {
    return {
      kind: "accepted",
      text: detail ? `ACCEPTED WITH A WARNING (${EstadoRegistro}, ${detail})` : "ACCEPTED",
    };
  }
  if (EstadoRegistro !== "Incorrecto") return { kind: "none", text: "a reply without a state" };
  if (Number(CodigoErrorRegistro) === 3000) {
    const held = RegistroDuplicado?.EstadoRegistroDuplicado ?? "not stated";
    return { kind: "duplicate", text: `DUPLICATE (${detail}; state of the one held: ${held})` };
  }
  return { kind: "refused", text: `REFUSED (${detail || "no code"})` };
}

function unchangedResendHolding(entry) {
  if (entry.error ?? entry.unanswered) return "unknown, its lookup gave no clear answer";
  if (entry.EstadoRegistro === undefined) return "nothing";
  return [
    entry.holds ?? `another fingerprint (${entry.Huella ?? "none stated"})`,
    entry.EstadoRegistro,
    entry.CodigoErrorRegistro,
  ]
    .filter(Boolean)
    .join(" ");
}

const isClearAnswer = (answer, more = []) =>
  ["accepted", "refused", "duplicate", ...more].includes(answer.kind) && !answer.unclear;

function unchangedResendResults(letters, answers, holdings, senderNote) {
  const answerTo = (stage) => answers[stage] ?? { kind: "none", text: "not reached" };
  const resend = (first, again) => ({
    answered: isClearAnswer(answerTo(again)),
    text: `first ${answerTo(first).text}; again ${answerTo(again).text}`,
  });
  const arrival = (late, lastBefore) => {
    const letter = late[4];
    const successors = [`case${letter}Next`, `case${letter}Last`];
    const change = successors.map((stage) => {
      const [before, after] = [lastBefore, late].map((step) => holdings[step]?.[stage]);
      return `${stage} before: ${before ?? "not looked up"}, after: ${after ?? "not looked up"}`;
    });
    return {
      answered:
        isClearAnswer(answerTo(late)) &&
        successors.some((stage) => answerTo(stage).kind === "accepted"),
      text: `${answerTo(late).text}; ${change.join("; ")}`,
    };
  };
  const wrongProgram = () => {
    const first = answerTo("caseHReceipt");
    if (first.kind !== "refused") {
      return { answered: isClearAnswer(first, ["refused whole"]), text: first.text };
    }
    return resend("caseHReceipt", "caseHReceiptAgain");
  };
  const names = (stage) => ({
    answered: isClearAnswer(answerTo(stage), ["refused whole", "mixed"]),
    text: `${answerTo(stage).text}; AEAT holds ${Object.values(holdings[stage] ?? {}).join(" and ") || "not looked up"}`,
  });
  const questions = {
    "(a) sent again unchanged once the cause of the refusal is gone": {
      a: () => resend("caseALate", "caseALateAgain"),
      b: () => resend("caseBCorrection", "caseBCorrectionAgain"),
      c: () => resend("caseCCancellation", "caseCCancellationAgain"),
    },
    "(a) sent again unchanged while the cause remains": {
      d: () => resend("caseDInvoice", "caseDInvoiceAgain"),
    },
    "(b) arriving after its successors": {
      e: () => arrival("caseELate", "caseELast"),
      a: () => arrival("caseALateAgain", "caseALast"),
    },
    "(d) the business's name misspelt in the heading": {
      f: () => {
        const { answered, text } = names("caseFReceipt");
        return { answered, text: `${text}. ${senderNote}` };
      },
    },
    "(e) two chained records with different business names in one sending": {
      g: () => names("caseGFirst"),
    },
    "(c) wrong details of the invoicing program": { h: wrongProgram },
  };
  return Object.entries(questions).flatMap(([question, cases]) => {
    const asked = Object.keys(cases).filter((letter) => letters.includes(letter));
    if (asked.length === 0) return [];
    const found = asked.map((letter) => ({ letter: letter.toUpperCase(), ...cases[letter]() }));
    const answered = found.some((each) => each.answered);
    const text = found.map(
      (each) => `case ${each.letter}${each.answered ? "" : " (gives no answer)"}: ${each.text}`,
    );
    return [{ question, answered, text: `${answered ? "" : "NOT ANSWERED. "}${text.join(" | ")}` }];
  });
}

// No failure of one step, a fault of this script included, keeps the steps that do not need it
// from being sent.
async function submitUnchangedResendProbe(
  client,
  cabecera,
  options,
  letters,
  { report, reportLookup, reportNotSent, reportSoFar, rawRequest, rawReply },
) {
  const [sender, other] = /^[A-HJNP-SUVW]/.test(options.nif)
    ? ["a company's", "a self-employed person"]
    : ["a person's", "a company"];
  const senderNote = `The test certificate's tax number is ${sender}, so this teaches nothing about ${other}`;
  const header = issuerConsultaHeader(cabecera.ObligadoEmision);
  const records = {};
  const answers = {};
  const holdings = {};
  const requests = {};
  let wait;
  const recordOf = (stage) => records[stage[4]]?.[stage.slice(5).toLowerCase()];
  const lookUp = async (record, letter) => {
    let entry;
    for (const attempt of [1, 2, 3]) {
      if (attempt > 1) await waitForNextSubmission(5);
      entry = await lookupSentRecord(client, header, record);
      if (entry.error === undefined) break;
    }
    delete entry.matchesExpectation;
    const held = Object.entries(records[letter]).find(([, each]) => each.Huella === entry.Huella);
    if (held) entry.holds = `case${letter}${held[0][0].toUpperCase()}${held[0].slice(1)}`;
    return entry;
  };
  const heading = (misspelt) =>
    misspelt
      ? submissionHeader({ ...cabecera.ObligadoEmision, NombreRazon: misspeltName(options.name) })
      : cabecera;
  const sendStep = async (stage, step, sent) => {
    const { again, afterMidnight, tries = 3 } = step;
    const letter = stage[4];
    let lost = false;
    for (let attempt = 1; ; attempt++) {
      if (wait !== undefined) await waitForNextSubmission(wait);
      if (afterMidnight && attempt === 1) {
        const generated = new Date(recordOf(again).FechaHoraHusoGenRegistro).getTime();
        const resendAt = generated - AFTER_MIDNIGHT.generated + AFTER_MIDNIGHT.resend;
        await waitForNextSubmission(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
      }
      records[letter] ??= unchangedResendRecords(letter.toLowerCase(), options, new Date());
      if (!recordOf(again ?? stage)) {
        const { opening } = records[letter];
        records[letter] = unchangedResendRecords(
          letter.toLowerCase(),
          options,
          new Date(),
          opening,
        );
      }
      const record = recordOf(again ?? stage);
      const sending = step.with ? [record, recordOf(step.with)] : [record];
      const evidence = await submitSuccessorStages(
        client,
        heading(step.misspeltHeading),
        [[stage, () => sending]],
        () => {},
        waitForNextSubmission,
      );
      const entry = evidence[stage];
      requests[stage] = rawRequest();
      const answer = unchangedResendAnswer(entry, rawReply());
      answers[stage] = answer;
      report(stage, attempt, {
        ...entry,
        ...(again && { sameBytesAsFirst: requests[stage] === requests[again] }),
      });
      wait = isSubmissionWait(entry.TiempoEsperaEnvio) ? entry.TiempoEsperaEnvio : (wait ?? 60);
      for (const each of sending) sent.add(recordSerial(each));
      holdings[stage] = {};
      const held = new Map();
      for (const [name, each] of Object.entries(records[letter])) {
        // A correction or cancellation is looked up under the receipt it is about.
        const serial = each.IDFactura.NumSerieFactura;
        if (!sent.has(serial) || each.Subsanacion) continue;
        const about = `case${letter}${name[0].toUpperCase()}${name.slice(1)}`;
        const found = await lookUp(each, letter);
        holdings[stage][about] = unchangedResendHolding(found);
        reportLookup(about, stage, found);
        if (found.holds) held.set(recordOf(found.holds), holdings[stage][about]);
      }
      if (answer.kind === "none" && sending.every((each) => held.has(each))) {
        const found = sending.map((each) => held.get(each)).join(" and ");
        answers[stage] = {
          kind: "accepted",
          text: `ACCEPTED (its reply was lost; the lookup finds ${found})`,
        };
      }
      if (lost && ["duplicate", "mixed"].includes(answers[stage].kind)) {
        answers[stage].unclear = true;
        answers[stage].text +=
          ", UNCLEAR: an earlier try, whose reply was lost, may be the one held";
      }
      const refusedWhole = answers[stage].kind === "refused whole";
      if (
        attempt === tries ||
        (refusedWhole ? step.misspeltHeading : answers[stage].kind !== "none")
      )
        return;
      // A reply without a state is not asked for again: AEAT did receive the record.
      if (entry.transportError === undefined) return;
      lost ||= !refusedWhole;
    }
  };
  const sentSerials = {};
  for (const [stage, step] of Object.entries(RESEND_UNCHANGED_STEPS)) {
    const letter = stage[4].toLowerCase();
    if (!letters.includes(letter)) continue;
    const unmet = Object.entries(step.needs ?? {}).find(
      ([needed, kind]) =>
        answers[needed].kind !== kind &&
        // A duplicate is a record AEAT already holds.
        !(kind === "accepted" && answers[needed].kind === "duplicate"),
    );
    if (unmet) {
      const text = `not sent, because ${unmet[0]} was not ${unmet[1]}: ${answers[unmet[0]].text}`;
      answers[stage] = { kind: "not sent", text };
      reportNotSent(stage, text);
      continue;
    }
    try {
      if (step.afterMidnight) {
        const sentSoFar = letters.filter((each) => "abcde".includes(each));
        reportSoFar(unchangedResendResults(sentSoFar, answers, holdings, senderNote));
      }
      await sendStep(stage, step, (sentSerials[letter] ??= new Set()));
    } catch (error) {
      const text = `the script failed: ${error instanceof Error ? error.message : error}`;
      // An answer AEAT already gave stands.
      if (!answers[stage] || answers[stage].kind === "none")
        answers[stage] = { kind: "none", text };
      reportNotSent(stage, text);
    }
  }
  return unchangedResendResults(letters, answers, holdings, senderNote);
}

export function buildFreshInstallationProbeRecords(options) {
  const base = buildTestRecord(options);
  const recordFor = (kind) => {
    const record = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-INSTALL-${kind}/`),
      },
      RefExterna: `CI-INSTALL-${kind}-${options.runId}`,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-INSTALL-${options.runId}-${kind}`,
      },
    };
    return { ...record, Huella: computeHuella(record) };
  };
  return { existing: recordFor("EXISTING"), fresh: recordFor("FRESH") };
}

export async function submitHandoverTailProbe(
  client,
  cabecera,
  options,
  {
    report = () => {},
    waitForSubmission = waitForNextSubmission,
    now = () => new Date(),
    rawReply = () => undefined,
    clearRawReply = () => {},
  } = {},
) {
  const evidence = { incomplete: true };
  const heads = new Map();
  let previous;
  let originalA3;
  const prepare = (stage, generatedAt) => {
    const installation = stage[0];
    const prior = heads.get(installation);
    const record = buildTestRecord({ ...options, now: generatedAt, runId: options.runId });
    record.IDFactura.NumSerieFactura = record.IDFactura.NumSerieFactura.replace(
      "CI/",
      `CI-HANDOVER-${stage}/`,
    );
    record.RefExterna = `CI-HANDOVER-${options.runId}-${stage}`;
    record.SistemaInformatico.NumeroInstalacion = `CI-HANDOVER-${options.runId}-${installation}`;
    record.Encadenamiento = prior
      ? { RegistroAnterior: { ...prior.IDFactura, Huella: prior.Huella } }
      : { PrimerRegistro: "S" };
    record.Huella = computeHuella(record);
    assertValid(record);
    heads.set(installation, record);
    return record;
  };
  for (const stage of ["A1", "A2", "A3", "B1B2", "A4", "B3", "A5", "A3Replay", "storedA3"]) {
    const entry = {};
    let requestStarted = false;
    try {
      if (stage === "storedA3") {
        const [, month, year] = originalA3.IDFactura.FechaExpedicionFactura.split("-");
        entry.filter = expandedIssuerConsultaFilter(originalA3, year, month);
        clearRawReply();
        requestStarted = true;
        entry.response = await client.consultar(
          issuerConsultaHeader(cabecera.ObligadoEmision),
          entry.filter,
        );
        entry.rawReply = rawReply();
        assertConsultation(entry.response);
        const matches = entry.response.registros.filter((stored) =>
          isDeepStrictEqual(stored.IDFactura, originalA3.IDFactura),
        );
        entry.record = matches[0];
        const software = entry.record?.DatosRegistroFacturacion.SistemaInformatico;
        entry.matchesExpectation =
          matches.length === 1 &&
          entry.record.EstadoRegistro === "Correcto" &&
          entry.record.DatosRegistroFacturacion.Huella === originalA3.Huella &&
          software?.NIF === originalA3.SistemaInformatico.NIF &&
          software?.IdSistemaInformatico === originalA3.SistemaInformatico.IdSistemaInformatico &&
          software?.NumeroInstalacion === originalA3.SistemaInformatico.NumeroInstalacion;
      } else {
        if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
        let records = [originalA3];
        if (stage !== "A3Replay") {
          const generatedAt = now();
          if (stage === "B1B2") {
            evidence.tailPrepared = {
              A4: prepare("A4", generatedAt),
              A5: prepare("A5", generatedAt),
            };
          }
          records =
            stage === "B1B2"
              ? [prepare("B1", generatedAt), prepare("B2", generatedAt)]
              : [evidence.tailPrepared?.[stage] ?? prepare(stage, generatedAt)];
          if (stage === "A3") originalA3 = records[0];
        }
        if (records.length === 1) entry.record = records[0];
        else entry.records = records;
        clearRawReply();
        requestStarted = true;
        entry.response = await client.submit(
          cabecera,
          records.map((record) => ({ RegistroAlta: record })),
        );
        entry.rawReply = rawReply();
        const lines = entry.response.RespuestaLinea ?? [];
        const replay = stage === "A3Replay";
        entry.matchesExpectation =
          lines.length === records.length &&
          entry.response.EstadoEnvio === (replay ? "Incorrecto" : "Correcto") &&
          records.every((record) => {
            const matches = lines.filter((line) =>
              isDeepStrictEqual(line.IDFactura, record.IDFactura),
            );
            const line = matches[0];
            return (
              matches.length === 1 &&
              line.EstadoRegistro === (replay ? "Incorrecto" : "Correcto") &&
              (replay
                ? line.CodigoErrorRegistro === 3000 &&
                  line.RegistroDuplicado?.EstadoRegistroDuplicado === "Correcta"
                : line.CodigoErrorRegistro === undefined)
            );
          });
        previous = entry.response;
      }
      evidence[stage] = entry;
      report(stage, entry);
      if (!entry.matchesExpectation) return { ...evidence, stoppedAfter: stage };
    } catch (error) {
      if (requestStarted) entry.rawReply = rawReply();
      evidence[stage] = entry;
      report(stage, entry);
      return {
        ...evidence,
        stoppedAfter: stage,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  evidence.incomplete = false;
  return evidence;
}

export function buildRegisteredNameMismatchProbeRecords(options) {
  const base = buildTestRecord(options);
  const named = (kind, issuerName) => {
    const record = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-NAME-${kind}/`),
      },
      RefExterna: `CI-NAME-${kind}-${options.runId}`,
      NombreRazonEmisor: issuerName,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-NAME-${options.runId}-${kind}`,
      },
    };
    return { ...record, Huella: computeHuella(record) };
  };
  return {
    control: named("CONTROL", options.name),
    mismatch: named(
      "MISMATCH",
      options.name === "Nombre incorrecto para prueba"
        ? "Otro nombre incorrecto para prueba"
        : "Nombre incorrecto para prueba",
    ),
  };
}

export function buildRejectedInvoiceCreditProbeRecords(options) {
  const base = buildTestRecord(options);
  const scenario = (kind) => {
    const originalBody = {
      ...base,
      IDFactura: {
        ...base.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace(
          "CI/",
          `CI-CREDIT-${kind}-ORIGINAL/`,
        ),
      },
      RefExterna: `CI-CREDIT-${kind}-ORIGINAL-${options.runId}`,
      SistemaInformatico: {
        ...base.SistemaInformatico,
        NumeroInstalacion: `CI-CREDIT-${options.runId}-${kind}`,
      },
      ...(kind === "REJECTED" ? { RechazoPrevio: "S" } : {}),
    };
    const original = { ...originalBody, Huella: computeHuella(originalBody) };
    const creditBody = {
      ...base,
      IDFactura: {
        ...original.IDFactura,
        NumSerieFactura: base.IDFactura.NumSerieFactura.replace("CI/", `CI-CREDIT-${kind}-NOTE/`),
      },
      RefExterna: `CI-CREDIT-${kind}-NOTE-${options.runId}`,
      SistemaInformatico: original.SistemaInformatico,
      TipoFactura: "R1",
      TipoRectificativa: "I",
      FacturasRectificadas: { IDFacturaRectificada: [original.IDFactura] },
      Desglose: [
        {
          ...base.Desglose[0],
          BaseImponibleOimporteNoSujeto: "-1.00",
          CuotaRepercutida: "-0.21",
        },
      ],
      CuotaTotal: "-0.21",
      ImporteTotal: "-1.21",
      Encadenamiento: { RegistroAnterior: { ...original.IDFactura, Huella: original.Huella } },
    };
    return { original, credit: { ...creditBody, Huella: computeHuella(creditBody) } };
  };
  return { control: scenario("CONTROL"), rejected: scenario("REJECTED") };
}

export async function submitCancellationComparisonProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let prior;
  for (const [stage, record, operation] of [
    ["ordinaryAlta", records.ordinary.alta, "RegistroAlta"],
    ["ordinaryCancellation", records.ordinary.cancellation, "RegistroAnulacion"],
    ["absentCancellation", records.absent.cancellation, "RegistroAnulacion"],
  ]) {
    if (prior) await waitForSubmission(prior.TiempoEsperaEnvio);
    let response;
    try {
      response = await withLiveStage(stage, () =>
        client.submit(cabecera, [{ [operation]: record }]),
      );
    } catch (error) {
      evidence[stage] = {
        transportError: (error.cause instanceof Error
          ? error.cause.message
          : String(error)
        ).replace(/\b[A-Z0-9]{9}\b/g, "[NIF]"),
      };
      report(stage, evidence[stage]);
      evidence.incomplete = true;
      return evidence;
    }
    const serial = recordSerial(record);
    const matches =
      response.RespuestaLinea?.filter((entry) => entry.IDFactura?.NumSerieFactura === serial) ?? [];
    const line = matches.length === 1 ? matches[0] : undefined;
    evidence[stage] = {
      NumSerieFactura: serial,
      HuellaEnviada: record.Huella,
      SinRegistroPrevio: record.SinRegistroPrevio,
      EstadoEnvio: response.EstadoEnvio,
      TiempoEsperaEnvio: response.TiempoEsperaEnvio,
      EstadoRegistro: line?.EstadoRegistro,
      CodigoErrorRegistro: line?.CodigoErrorRegistro,
      DescripcionErrorRegistro: line?.DescripcionErrorRegistro?.replace(
        /\b[A-Z0-9]{9}\b/g,
        "[NIF]",
      ),
      Respuestas: matches.length,
    };
    report(stage, evidence[stage]);
    if (
      matches.length !== 1 ||
      !line?.EstadoRegistro ||
      (stage === "ordinaryAlta" && line.EstadoRegistro !== "Correcto")
    ) {
      evidence.incomplete = true;
      return evidence;
    }
    prior = response;
  }
  evidence.incomplete = false;
  return evidence;
}

async function submitPredecessorStage(client, cabecera, records, stage) {
  let response;
  try {
    response = await withLiveStage(stage, () =>
      client.submit(
        cabecera,
        records.map((record) => ({ RegistroAlta: record })),
      ),
    );
  } catch (error) {
    return {
      transportError: (error.cause instanceof Error ? error.cause.message : String(error)).replace(
        /\b[A-Z0-9]{9}\b/g,
        "[NIF]",
      ),
    };
  }
  const lines = records.map((record) => {
    const serial = record.IDFactura.NumSerieFactura;
    const matches =
      response.RespuestaLinea?.filter((entry) => entry.IDFactura?.NumSerieFactura === serial) ?? [];
    const line = matches.length === 1 ? matches[0] : undefined;
    return {
      NumSerieFactura: serial,
      HuellaEnviada: record.Huella,
      RegistroAnterior: record.Encadenamiento.RegistroAnterior && {
        NumSerieFactura: record.Encadenamiento.RegistroAnterior.NumSerieFactura,
        Huella: record.Encadenamiento.RegistroAnterior.Huella,
      },
      EstadoRegistro: line?.EstadoRegistro,
      CodigoErrorRegistro: line?.CodigoErrorRegistro,
      DescripcionErrorRegistro: line?.DescripcionErrorRegistro?.replace(
        /\b[A-Z0-9]{9}\b/g,
        "[NIF]",
      ),
      Respuestas: matches.length,
    };
  });
  return {
    EstadoEnvio: response.EstadoEnvio,
    TiempoEsperaEnvio: response.TiempoEsperaEnvio,
    CSV: response.CSV,
    lines,
  };
}

export async function submitChangedDuplicateProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const stage of ["control", "original", "changed"]) {
    if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
    evidence[stage] = await submitPredecessorStage(client, cabecera, [records[stage]], stage);
    report(stage, evidence[stage]);
    const line = evidence[stage].lines?.[0];
    if (
      evidence[stage].transportError ||
      line?.Respuestas !== 1 ||
      !line.EstadoRegistro ||
      (stage !== "changed" && line.EstadoRegistro !== "Correcto")
    ) {
      evidence.incomplete = true;
      return evidence;
    }
    previous = evidence[stage];
  }
  evidence.incomplete = false;
  return evidence;
}

export async function submitFreshInstallationProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const stage of ["existing", "fresh"]) {
    if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
    evidence[stage] = await submitPredecessorStage(client, cabecera, [records[stage]], stage);
    report(stage, evidence[stage]);
    const line = evidence[stage].lines?.[0];
    if (
      evidence[stage].transportError ||
      line?.Respuestas !== 1 ||
      !line.EstadoRegistro ||
      (stage === "existing" && line.EstadoRegistro !== "Correcto")
    ) {
      evidence.incomplete = true;
      return evidence;
    }
    previous = evidence[stage];
  }
  evidence.incomplete = false;
  return evidence;
}

export async function submitRegisteredNameMismatchProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const stage of ["control", "mismatch"]) {
    if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
    evidence[stage] = await submitPredecessorStage(client, cabecera, [records[stage]], stage);
    report(stage, evidence[stage]);
    const line = evidence[stage].lines?.[0];
    if (
      evidence[stage].transportError ||
      line?.Respuestas !== 1 ||
      !line.EstadoRegistro ||
      (stage === "control" && line.EstadoRegistro !== "Correcto")
    ) {
      evidence.incomplete = true;
      return evidence;
    }
    previous = evidence[stage];
  }
  evidence.incomplete = false;
  return evidence;
}

export async function submitRejectedInvoiceCreditProbe(
  client,
  cabecera,
  records,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const [stage, record] of [
    ["controlOriginal", records.control.original],
    ["controlCredit", records.control.credit],
    ["rejectedOriginal", records.rejected.original],
    ["rejectedCredit", records.rejected.credit],
  ]) {
    if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
    evidence[stage] = await submitPredecessorStage(client, cabecera, [record], stage);
    report(stage, evidence[stage]);
    const line = evidence[stage].lines?.[0];
    if (
      evidence[stage].transportError ||
      line?.Respuestas !== 1 ||
      !line.EstadoRegistro ||
      (stage.startsWith("control") && line.EstadoRegistro !== "Correcto") ||
      (stage === "rejectedOriginal" && line.EstadoRegistro !== "Incorrecto")
    ) {
      evidence.incomplete = true;
      return evidence;
    }
    previous = evidence[stage];
  }
  evidence.incomplete = false;
  return evidence;
}

export async function submitRejectedPredecessorProbe(
  client,
  cabecera,
  batches,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const kind of ["control", "rejected"]) {
    if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
    evidence[kind] = await submitPredecessorStage(
      client,
      cabecera,
      batches[kind],
      `${kind} predecessor batch`,
    );
    report(kind, evidence[kind]);
    if (evidence[kind].transportError) {
      evidence.incomplete = true;
      return evidence;
    }
    previous = evidence[kind];
  }
  evidence.incomplete =
    Object.values(evidence).some((batch) =>
      batch.lines.some((line) => line.Respuestas !== 1 || !line.EstadoRegistro),
    ) ||
    evidence.control.lines.some((line) => line.EstadoRegistro !== "Correcto") ||
    evidence.rejected.lines[0].EstadoRegistro !== "Incorrecto";
  return evidence;
}

export async function submitRejectedPredecessorLaterBatchProbe(
  client,
  cabecera,
  batches,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = {};
  let previous;
  for (const kind of ["control", "rejected"]) {
    for (const [suffix, records] of [
      ["First", batches[kind].slice(0, 1)],
      ["Successors", batches[kind].slice(1)],
    ]) {
      if (previous) await waitForSubmission(previous.TiempoEsperaEnvio);
      const stage = `${kind}${suffix}`;
      evidence[stage] = await submitPredecessorStage(client, cabecera, records, stage);
      report(stage, evidence[stage]);
      if (
        evidence[stage].transportError ||
        evidence[stage].lines.some((line) => line.Respuestas !== 1 || !line.EstadoRegistro) ||
        (kind === "control" &&
          evidence[stage].lines.some((line) => line.EstadoRegistro !== "Correcto")) ||
        (kind === "rejected" &&
          suffix === "First" &&
          evidence[stage].lines[0].EstadoRegistro !== "Incorrecto")
      ) {
        evidence.incomplete = true;
        return evidence;
      }
      previous = evidence[stage];
    }
  }
  evidence.incomplete = false;
  return evidence;
}

export function refreshProbeRecordGeneration(record, now) {
  const refreshed = {
    ...record,
    FechaHoraHusoGenRegistro: formatDateTime(now, madridClock(now).offsetMinutes),
  };
  return { ...refreshed, Huella: computeHuella(refreshed) };
}

function stateSubmissionEvidence(result, record) {
  const line = result.RespuestaLinea?.find(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  return {
    NumSerieFactura: record.IDFactura.NumSerieFactura,
    HuellaEnviada: record.Huella,
    EstadoEnvio: result.EstadoEnvio,
    TiempoEsperaEnvio: result.TiempoEsperaEnvio,
    RespuestaLineaEncontrada: line !== undefined,
    EstadoRegistro: line?.EstadoRegistro,
    CodigoErrorRegistro: line?.CodigoErrorRegistro,
    DescripcionErrorRegistro: line?.DescripcionErrorRegistro,
    Operacion: line?.Operacion,
    RegistroDuplicado: line?.RegistroDuplicado,
  };
}

async function stateConsultaEvidence(client, header, record, year, month, stage) {
  const result = await withLiveStage(stage, () =>
    client.consultar(header, minimalIssuerConsultaFilter(record, year, month)),
  );
  assertConsultation(result);
  const stored = result.registros.find(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  return {
    ResultadoConsulta: result.ResultadoConsulta,
    IndicadorPaginacion: result.IndicadorPaginacion,
    RegistroEncontrado: stored !== undefined,
    EstadoConsultado: stored?.EstadoRegistro,
    CodigoErrorConsultado: stored?.CodigoErrorRegistro,
    DescripcionErrorConsultado: stored?.DescripcionErrorRegistro,
    HuellaConsultada: stored?.DatosRegistroFacturacion?.Huella,
    SubsanacionConsultada: stored?.DatosRegistroFacturacion?.Subsanacion,
    RechazoPrevioConsultado: stored?.DatosRegistroFacturacion?.RechazoPrevio,
  };
}

export async function submitReplyOrderProbe(
  client,
  cabecera,
  envios,
  rawReply,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const evidence = { envios: [], anyDifferent: false, incomplete: false };
  let prior;
  for (const records of envios) {
    const size = records.length;
    const numberOf = (serial) =>
      Number(new RegExp(`^CI-RO-${size}-(\\d{4})/`).exec(serial ?? "")?.[1]) || serial;
    const sent = records.map((record) => record.IDFactura.NumSerieFactura);
    const stage = `envío of ${size}`;
    if (prior) await waitForSubmission(prior.TiempoEsperaEnvio);
    let response;
    try {
      response = await withLiveStage(stage, () =>
        client.submit(
          cabecera,
          records.map((record) => ({ RegistroAlta: record })),
        ),
      );
    } catch (error) {
      const entry = {
        size,
        transportError: (error.cause instanceof Error
          ? error.cause.message
          : String(error)
        ).replace(/\b[A-Z0-9]{9}\b/g, "[NIF]"),
      };
      evidence.envios.push(entry);
      report(stage, entry);
      evidence.incomplete = true;
      return evidence;
    }
    const lines = response.RespuestaLinea ?? [];
    const replied = lines.map((line) => line.IDFactura?.NumSerieFactura);
    const raw = readReplyLineSerials(rawReply() ?? "");
    const difference = sent.findIndex((serial, index) => replied[index] !== serial);
    const estados = {};
    for (const line of lines)
      estados[line.EstadoRegistro] = (estados[line.EstadoRegistro] ?? 0) + 1;
    const sentSet = new Set(sent);
    const replyCounts = new Map();
    for (const serial of replied) replyCounts.set(serial, (replyCounts.get(serial) ?? 0) + 1);
    const planned = records.find((record) => record.RechazoPrevio === "S");
    const plannedLine =
      planned &&
      lines.find((line) => line.IDFactura?.NumSerieFactura === planned.IDFactura.NumSerieFactura);
    const missing = sent.filter((serial) => !replyCounts.has(serial)).map(numberOf);
    const unexpected = [...replyCounts.keys()].filter((serial) => !sentSet.has(serial));
    const duplicated = [...replyCounts].filter(([, count]) => count > 1).map(([serial]) => serial);
    const entry = {
      size,
      EstadoEnvio: response.EstadoEnvio,
      TiempoEsperaEnvio: response.TiempoEsperaEnvio,
      CSV: response.CSV,
      lineCount: lines.length,
      sameOrder: isDeepStrictEqual(replied, sent),
      rawMatchesParsed: isDeepStrictEqual(raw, replied),
      firstDifference:
        difference === -1 && replied.length === sent.length
          ? undefined
          : difference + 1 || sent.length + 1,
      estados,
      refused: lines.flatMap((line, index) =>
        line.EstadoRegistro === "Incorrecto"
          ? [
              {
                position: index + 1,
                number: numberOf(line.IDFactura?.NumSerieFactura),
                CodigoErrorRegistro: line.CodigoErrorRegistro,
              },
            ]
          : [],
      ),
      sentNumbers: sent.map(numberOf),
      replyNumbers: replied.map(numberOf),
      missing,
      unexpected,
      duplicated,
      answeredEach:
        !missing.length &&
        !unexpected.length &&
        !duplicated.length &&
        lines.every((line) => line.EstadoRegistro),
      plannedRefusal: planned && {
        number: numberOf(planned.IDFactura.NumSerieFactura),
        asPlanned:
          plannedLine?.EstadoRegistro === "Incorrecto" && plannedLine.CodigoErrorRegistro === 1161,
      },
    };
    evidence.envios.push(entry);
    report(stage, entry);
    if (!entry.answeredEach || !entry.rawMatchesParsed) evidence.incomplete = true;
    else if (!entry.sameOrder) evidence.anyDifferent = true;
    if (entry.plannedRefusal?.asPlanned === false) evidence.incomplete = true;
    // Each envío is a chain of its own, so a later one still gives order evidence: carry on.
    prior = response;
  }
  return evidence;
}

export async function submitFirstRecordProbe(
  client,
  cabecera,
  consultaCabecera,
  records,
  year,
  month,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
  refreshCorrection = () => records.correction,
  refreshFinalCorrection = (record) => record,
) {
  const evidence = {};
  let priorResponse;
  let pendingRecord;
  let lastSubmittedRecord;
  let activeStage;
  const send = async (key, recordOrFactory) => {
    if (priorResponse) {
      activeStage = `wait before ${key}`;
      await withLiveStage(`wait before ${key}`, () =>
        waitForSubmission(priorResponse.TiempoEsperaEnvio),
      );
    }
    const record = typeof recordOrFactory === "function" ? recordOrFactory() : recordOrFactory;
    activeStage = key;
    pendingRecord = record;
    const response = await withLiveStage(key, () =>
      client.submit(cabecera, [{ RegistroAlta: record }]),
    );
    priorResponse = response;
    lastSubmittedRecord = record;
    pendingRecord = undefined;
    evidence[key] = stateSubmissionEvidence(response, record);
    report(key, evidence[key]);
    return evidence[key];
  };
  const consult = async (key, record) => {
    activeStage = key;
    evidence[key] = await stateConsultaEvidence(client, consultaCabecera, record, year, month, key);
    report(key, evidence[key]);
    return evidence[key];
  };
  const isControlCorrect = (entry) =>
    entry.EstadoEnvio === "Correcto" && entry.EstadoRegistro === "Correcto";

  const run = async () => {
    if (!isControlCorrect(await send("repeatedFirst", records.repeated.first))) {
      evidence.stoppedAfter = "repeatedFirst";
      await consult("consultaRepeatedFirst", records.repeated.first);
      return evidence;
    }
    await send("repeatedSecond", records.repeated.second);
    await consult("consultaRepeatedFirst", records.repeated.first);
    await consult("consultaRepeatedSecond", records.repeated.second);

    if (!isControlCorrect(await send("chainedFirst", records.chained.first))) {
      evidence.stoppedAfter = "chainedFirst";
      await consult("consultaChainedFirst", records.chained.first);
      return evidence;
    }
    await send("chainedSecond", records.chained.second);
    await consult("consultaChainedFirst", records.chained.first);
    await consult("consultaChainedSecond", records.chained.second);

    let correctionRecords;
    if (
      !isControlCorrect(
        await send("correctionFirst", () => {
          correctionRecords = refreshCorrection();
          return correctionRecords.first;
        }),
      )
    ) {
      evidence.stoppedAfter = "correctionFirst";
      await consult("consultaCorrectionFirst", correctionRecords.first);
      return evidence;
    }
    const rejected = await send("rejected", correctionRecords.rejected);
    await consult("consultaRejected", correctionRecords.rejected);
    if (
      rejected.EstadoEnvio !== "Incorrecto" ||
      rejected.EstadoRegistro !== "Incorrecto" ||
      rejected.CodigoErrorRegistro !== 1161
    ) {
      evidence.stoppedAfter = "rejected";
      await consult("consultaCorrectionFirst", correctionRecords.first);
      return evidence;
    }
    let correctedRecord;
    await send("corrected", () => {
      correctedRecord = refreshFinalCorrection(correctionRecords.corrected);
      return correctedRecord;
    });
    await consult("consultaCorrectionFirst", correctionRecords.first);
    await consult("consultaCorrected", correctedRecord);
    evidence.incomplete =
      [
        [evidence.consultaRepeatedFirst, records.repeated.first],
        [evidence.consultaRepeatedSecond, records.repeated.second],
        [evidence.consultaChainedFirst, records.chained.first],
        [evidence.consultaChainedSecond, records.chained.second],
        [evidence.consultaCorrectionFirst, correctionRecords.first],
        [evidence.consultaCorrected, correctedRecord],
      ].some(
        ([entry, record]) => !entry.RegistroEncontrado || entry.HuellaConsultada !== record.Huella,
      ) ||
      evidence.consultaRejected.RegistroEncontrado ||
      (evidence.consultaCorrected.SubsanacionConsultada !== undefined &&
        evidence.consultaCorrected.SubsanacionConsultada !== "S") ||
      (evidence.consultaCorrected.RechazoPrevioConsultado !== undefined &&
        evidence.consultaCorrected.RechazoPrevioConsultado !== "X");
    return evidence;
  };
  try {
    return await run();
  } catch (error) {
    evidence.stoppedAfter = activeStage;
    evidence.error = (error instanceof Error ? error.message : String(error)).replace(
      /\b[A-Z0-9]{9}\b/g,
      "[NIF]",
    );
    const uncertainRecord = pendingRecord ?? lastSubmittedRecord;
    if (uncertainRecord) {
      try {
        await consult("consultaAfterFailure", uncertainRecord);
      } catch (consultaError) {
        evidence.consultaAfterFailureError = (
          consultaError instanceof Error ? consultaError.message : String(consultaError)
        ).replace(/\b[A-Z0-9]{9}\b/g, "[NIF]");
      }
    }
    report("failure", {
      stoppedAfter: evidence.stoppedAfter,
      error: evidence.error,
      consultaAfterFailureError: evidence.consultaAfterFailureError,
    });
    return evidence;
  }
}

export async function submitStateTransitionProbe(
  client,
  cabecera,
  consultaCabecera,
  records,
  year,
  month,
  report = () => {},
  waitForSubmission = waitForNextSubmission,
) {
  const send = async (stage, key, record) => {
    const response = await withLiveStage(stage, () =>
      client.submit(cabecera, [{ RegistroAlta: record }]),
    );
    const evidence = stateSubmissionEvidence(response, record);
    report(key, evidence);
    return { response, evidence };
  };
  const consult = async (stage, key, record) => {
    const evidence = await stateConsultaEvidence(
      client,
      consultaCabecera,
      record,
      year,
      month,
      stage,
    );
    report(key, evidence);
    return evidence;
  };
  const wait = (stage, response) =>
    withLiveStage(stage, () => waitForSubmission(response.TiempoEsperaEnvio));

  const first = await send("state accepted alta", "accepted", records.accepted);
  const evidence = { accepted: first.evidence };
  if (first.evidence.EstadoEnvio !== "Correcto" || first.evidence.EstadoRegistro !== "Correcto") {
    evidence.stoppedAfter = "accepted";
    evidence.consultaAccepted = await consult(
      "state accepted consulta",
      "consultaAccepted",
      records.accepted,
    );
    return evidence;
  }
  await wait("wait before identical alta retry", first.response);
  const duplicate = await send("state identical alta retry", "duplicate", records.accepted);
  evidence.duplicate = duplicate.evidence;
  if (duplicate.evidence.EstadoRegistro !== "Incorrecto") {
    evidence.stoppedAfter = "duplicate";
    evidence.consultaAccepted = await consult(
      "state accepted consulta",
      "consultaAccepted",
      records.accepted,
    );
    return evidence;
  }
  await wait("wait before controlled rejection", duplicate.response);
  const rejected = await send("state controlled rejection", "rejected", records.rejected);
  evidence.rejected = rejected.evidence;
  if (
    rejected.evidence.EstadoRegistro !== "Incorrecto" ||
    rejected.evidence.CodigoErrorRegistro !== 1161
  ) {
    evidence.stoppedAfter = "rejected";
    evidence.consultaAccepted = await consult(
      "state accepted consulta",
      "consultaAccepted",
      records.accepted,
    );
    evidence.consultaCorrection = await consult(
      "state rejection consulta",
      "consultaCorrection",
      records.rejected,
    );
    return evidence;
  }
  await wait("wait before corrected alta", rejected.response);
  const correction = await send("state corrected alta", "correction", records.correction);
  evidence.correction = correction.evidence;
  evidence.consultaAccepted = await consult(
    "state accepted consulta",
    "consultaAccepted",
    records.accepted,
  );
  evidence.consultaCorrection = await consult(
    "state corrected consulta",
    "consultaCorrection",
    records.correction,
  );
  evidence.incomplete =
    !evidence.consultaAccepted.RegistroEncontrado ||
    !evidence.consultaCorrection.RegistroEncontrado;
  return evidence;
}

export async function submitTextTrimProbe(
  client,
  cabecera,
  consultaCabecera,
  probes,
  year,
  month,
  mode = "text-trim",
  onUnansweredLookup = (error) => {
    throw error;
  },
) {
  const submitted = await withLiveStage(`${mode} alta submission`, () =>
    client.submit(
      cabecera,
      probes.map(({ record }) => ({ RegistroAlta: record })),
    ),
  );
  const evidence = [];
  for (const { variant, record } of probes) {
    const serial = record.IDFactura.NumSerieFactura;
    const line = submitted.RespuestaLinea?.find(
      (entry) => entry.IDFactura.NumSerieFactura === serial,
    );
    const consulted = await withLiveStage(`${mode} ${variant} issuer consulta`, async () => {
      const result = await client.consultar(
        consultaCabecera,
        minimalIssuerConsultaFilter(record, year, month),
      );
      assertConsultation(result);
      return result;
    }).catch(onUnansweredLookup);
    const stored = consulted.registros.find((entry) => entry.IDFactura.NumSerieFactura === serial);
    evidence.push({
      variant,
      NumSerieFactura: serial,
      RefExternaEnviada: record.RefExterna,
      HuellaEnviada: record.Huella,
      EstadoEnvio: submitted.EstadoEnvio,
      EstadoRegistro: line?.EstadoRegistro,
      CodigoErrorRegistro: line?.CodigoErrorRegistro,
      DescripcionErrorRegistro: line?.DescripcionErrorRegistro,
      RefExternaRespuesta: line?.RefExterna,
      ConsultaSinRespuesta: consulted.unanswered,
      ResultadoConsulta: consulted.ResultadoConsulta,
      EstadoConsultado: stored?.EstadoRegistro,
      RefExternaConsultada: stored?.DatosRegistroFacturacion?.RefExterna,
      HuellaConsultada: stored?.DatosRegistroFacturacion?.Huella,
    });
  }
  return evidence;
}

function longReferenceVerdict(evidence) {
  const compare = (received) => {
    if (received === undefined) return "reference missing";
    return received === evidence.RefExternaEnviada ? "identical" : "different";
  };
  const reply =
    evidence.EstadoRegistro === undefined
      ? "no line for the record"
      : compare(evidence.RefExternaRespuesta);
  let lookup;
  if (evidence.ConsultaSinRespuesta !== undefined) lookup = "lookup not answered";
  else if (evidence.EstadoConsultado === undefined) lookup = "record not found";
  else lookup = compare(evidence.RefExternaConsultada);
  const accepted = ["Correcto", "AceptadoConErrores"].includes(evidence.EstadoRegistro);
  return {
    accepted,
    reply,
    lookup,
    passed: accepted && reply === "identical" && lookup === "identical",
  };
}

export async function submitDecimalVariantProbe(
  client,
  cabecera,
  consultaCabecera,
  record,
  year,
  month,
) {
  const submitted = await withLiveStage("decimal-variant alta submission", () =>
    client.submit(cabecera, [{ RegistroAlta: record }]),
  );
  const line = submitted.RespuestaLinea?.find(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  const consulted = await withLiveStage("decimal-variant issuer consulta", () =>
    client.consultar(consultaCabecera, minimalIssuerConsultaFilter(record, year, month)),
  );
  assertConsultation(consulted);
  const stored = consulted.registros.find(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  return {
    NumSerieFactura: record.IDFactura.NumSerieFactura,
    CuotaTotal: record.CuotaTotal,
    ImporteTotal: record.ImporteTotal,
    HuellaEnviada: record.Huella,
    EstadoEnvio: submitted.EstadoEnvio,
    RespuestaLineaEncontrada: line !== undefined,
    EstadoRegistro: line?.EstadoRegistro,
    CodigoErrorRegistro: line?.CodigoErrorRegistro,
    DescripcionErrorRegistro: line?.DescripcionErrorRegistro,
    ResultadoConsulta: consulted.ResultadoConsulta,
    EstadoConsultado: stored?.EstadoRegistro,
    HuellaConsultada: stored?.DatosRegistroFacturacion?.Huella,
    CuotaTotalConsultada: stored?.DatosRegistroFacturacion?.CuotaTotal,
    ImporteTotalConsultado: stored?.DatosRegistroFacturacion?.ImporteTotal,
    DesgloseConsultado: stored?.DatosRegistroFacturacion?.Desglose,
  };
}

export function buildMixedRegimeTestRecord(options) {
  const { excludedRegime = "03", legacyPrefix = false, ...recordOptions } = options;
  if (!MIXED_REGIME_EXCLUSIONS.has(excludedRegime)) {
    throw new Error("Mixed-regime exclusion must be 03, 05, 06, 08, or 09");
  }
  // AEAT rules 15.6.4 and 15.6.6 require distinct line shapes for regimes 06 and 08.
  const excludedLine =
    excludedRegime === "08"
      ? {
          Impuesto: "01",
          ClaveRegimen: excludedRegime,
          CalificacionOperacion: "N2",
          BaseImponibleOimporteNoSujeto: "100.00",
        }
      : {
          Impuesto: "01",
          ClaveRegimen: excludedRegime,
          CalificacionOperacion: "S1",
          TipoImpositivo: "21.00",
          BaseImponibleOimporteNoSujeto: "100.00",
          ...(excludedRegime === "06" && { BaseImponibleACoste: "100.00" }),
          CuotaRepercutida: "21.00",
        };
  return buildTestRecordWith(recordOptions, {
    serialPrefix: legacyPrefix ? "CI-MIXED" : `CI-MIXED-${excludedRegime}`,
    referencePrefix: legacyPrefix ? "CI-MIXED" : `CI-MIXED-${excludedRegime}`,
    description: "Prueba de totales con regímenes mixtos en preproducción",
    desglose: [
      {
        Impuesto: "01",
        ClaveRegimen: "01",
        CalificacionOperacion: "S1",
        TipoImpositivo: "21.00",
        BaseImponibleOimporteNoSujeto: "1.00",
        CuotaRepercutida: "0.21",
      },
      excludedLine,
    ],
    cuotaTotal: "999.00",
    importeTotal: "999.00",
  });
}

export async function submitMixedRegimeProbe(client, cabecera, record) {
  assertValid(record);
  const submitted = await withLiveStage("mixed-regime alta submission", () =>
    client.submit(cabecera, [{ RegistroAlta: record }]),
  );
  return mixedRegimeSubmissionEvidence(submitted, record);
}

// AEAT may reformat xsd:decimal text; compare its numeric value while keeping codes exact.
const DESGLOSE_DECIMAL_FIELDS = new Set([
  "TipoImpositivo",
  "BaseImponibleOimporteNoSujeto",
  "BaseImponibleACoste",
  "CuotaRepercutida",
  "TipoRecargoEquivalencia",
  "CuotaRecargoEquivalencia",
]);

function canonicalDecimal(value) {
  if (typeof value !== "string") return value;
  const parsed = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!parsed) return value;
  const [, sign, integer, fraction = ""] = parsed;
  const canonicalInteger = integer.replace(/^0+(?=\d)/, "");
  const canonicalFraction = fraction.replace(/0+$/, "");
  const canonicalSign =
    sign === "-" && (canonicalInteger !== "0" || canonicalFraction !== "") ? "-" : "";
  return `${canonicalSign}${canonicalInteger}${canonicalFraction ? `.${canonicalFraction}` : ""}`;
}

function canonicalDesglose(lines) {
  return lines.map((line) =>
    Object.fromEntries(
      Object.entries(line).map(([field, value]) => [
        field,
        DESGLOSE_DECIMAL_FIELDS.has(field) ? canonicalDecimal(value) : value,
      ]),
    ),
  );
}

function comparison(expected, stored, canonicalize = (value) => value) {
  if (stored === undefined) return { status: "omitted", expected };
  return {
    status: isDeepStrictEqual(canonicalize(stored), canonicalize(expected)) ? "match" : "mismatch",
    expected,
    stored,
  };
}

export async function consultStoredMixedRegimeProbe(client, options) {
  const dateParts = /^(\d{2})-(\d{2})-(\d{4})$/.exec(options.issueDate);
  if (!dateParts) throw new Error("mixed-regime issue date must use DD-MM-YYYY");
  const [, day, month, year] = dateParts;
  const prefix = options.legacyPrefix ? "CI-MIXED" : `CI-MIXED-${options.excludedRegime}`;
  const serial = `${prefix}/${year}${month}${day}/${options.runId}`;
  const result = await withLiveStage("stored mixed-regime issuer consulta", () =>
    client.consultar(issuerConsultaHeader({ NombreRazon: options.name, NIF: options.nif }), {
      Ejercicio: year,
      Periodo: month,
      NumSerieFactura: serial,
      FechaExpedicionFactura: options.issueDate,
    }),
  );
  assertConsultation(result);
  const stored = result.registros.find(
    (entry) =>
      entry.IDFactura.NumSerieFactura === serial &&
      entry.IDFactura.FechaExpedicionFactura === options.issueDate,
  );
  if (!stored) throw new Error("AEAT did not return the historical mixed-regime record");
  const data = stored.DatosRegistroFacturacion;
  const generatedAt = data.FechaHoraHusoGenRegistro;
  const canRebuildHash = typeof generatedAt === "string";
  const expected = buildMixedRegimeTestRecord({
    ...options,
    now: new Date(canRebuildHash ? generatedAt : `${year}-${month}-${day}T12:00:00Z`),
  });
  const storedDesglose = data.Desglose?.DetalleDesglose;
  const normalizedDesglose = Array.isArray(storedDesglose)
    ? storedDesglose
    : storedDesglose === undefined
      ? undefined
      : [storedDesglose];
  return {
    NumSerieFactura: serial,
    EstadoRegistro: stored.EstadoRegistro,
    Huella:
      canRebuildHash || data.Huella === undefined
        ? comparison(expected.Huella, data.Huella)
        : {
            status: "unverifiable",
            stored: data.Huella,
            reason: "AEAT omitted FechaHoraHusoGenRegistro",
          },
    CuotaTotal: comparison(expected.CuotaTotal, data.CuotaTotal, canonicalDecimal),
    ImporteTotal: comparison(expected.ImporteTotal, data.ImporteTotal, canonicalDecimal),
    Desglose: comparison(expected.Desglose, normalizedDesglose, canonicalDesglose),
  };
}

export async function consultUnicodeDateProbe(client, header, { runId, issueDate }) {
  const date = /^(\d{2})-(\d{2})-(\d{4})$/.exec(issueDate);
  if (!date || !/^\d+(?:-\d+)?$/.test(runId)) {
    throw new Error(
      "Unicode-date probe needs an ASCII DD-MM-YYYY issue date and a numeric run ID, optionally followed by -<attempt>",
    );
  }
  const [, day, month, year] = date;
  const serial = `CI-DECIMAL/${year}${month}${day}/${runId}`;
  const filter = {
    Ejercicio: year,
    Periodo: month,
    NumSerieFactura: serial,
    FechaExpedicionFactura: issueDate,
  };
  const sameRecord = (entry) =>
    entry.IDFactura.NumSerieFactura === serial &&
    entry.IDFactura.FechaExpedicionFactura === issueDate;
  const evidence = (result) => ({
    ResultadoConsulta: result.ResultadoConsulta,
    IndicadorPaginacion: result.IndicadorPaginacion,
    ...(result.ClavePaginacion !== undefined && { ClavePaginacion: result.ClavePaginacion }),
    registros: result.registros.map((entry) => ({
      IDFactura: entry.IDFactura,
      ...(entry.EstadoRegistro !== undefined && { EstadoRegistro: entry.EstadoRegistro }),
      ...(entry.CodigoErrorRegistro !== undefined && {
        CodigoErrorRegistro: entry.CodigoErrorRegistro,
      }),
      ...(entry.DescripcionErrorRegistro !== undefined && {
        DescripcionErrorRegistro: entry.DescripcionErrorRegistro,
      }),
    })),
    found: result.registros.some(sameRecord),
  });
  const ascii = await withLiveStage("Unicode-date ASCII baseline", () =>
    client.consultar(header, filter),
  );
  assertConsultation(ascii);
  if (!ascii.registros.some(sameRecord)) {
    throw new Error("ASCII baseline did not return the known decimal-variant record");
  }
  const arabicIndicDigits = (value) =>
    value.replace(/[0-9]/g, (digit) => "٠١٢٣٤٥٦٧٨٩"[Number(digit)]);
  let arabicIndicResult;
  try {
    arabicIndicResult = await withLiveStage("Unicode-date Arabic-Indic consulta", () =>
      client.consultar(header, {
        ...filter,
        Ejercicio: arabicIndicDigits(year),
        FechaExpedicionFactura: arabicIndicDigits(issueDate),
      }),
    );
  } catch (error) {
    return {
      NumSerieFactura: serial,
      ascii: evidence(ascii),
      arabicIndic: {
        requestError: {
          name: error instanceof Error ? error.name : "UnknownError",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    };
  }
  assertConsultation(arabicIndicResult);
  return {
    NumSerieFactura: serial,
    ascii: evidence(ascii),
    arabicIndic: evidence(arabicIndicResult),
  };
}

export function assertStoredMixedRegimeEvidence(evidence) {
  if (evidence.EstadoRegistro !== "Correcto") {
    throw new Error(
      `stored mixed-regime record is ${evidence.EstadoRegistro ?? "missing its state"}`,
    );
  }
  for (const field of ["Huella", "CuotaTotal", "ImporteTotal", "Desglose"]) {
    if (evidence[field].status === "mismatch") {
      throw new Error(`stored mixed-regime ${field} differs from the submitted fixture`);
    }
  }
  if (evidence.Huella.status !== "match") {
    throw new Error("AEAT did not return enough data to verify Huella");
  }
}

export function buildTestCancellation({ record, issuedAt, now }) {
  const { offsetMinutes } = madridClock(now);
  return buildAnulacionRecord({
    IDEmisorFacturaAnulada: record.IDFactura.IDEmisorFactura,
    NumSerieFacturaAnulada: record.IDFactura.NumSerieFactura,
    FechaExpedicionFacturaAnulada: issuedAt,
    Encadenamiento: { RegistroAnterior: { ...record.IDFactura, Huella: record.Huella } },
    SistemaInformatico: record.SistemaInformatico,
    generadoEn: now,
    offsetMinutes,
  });
}

function isSubmissionWait(seconds) {
  return Number.isInteger(seconds) && seconds >= 0;
}

export async function waitForNextSubmission(seconds) {
  if (!isSubmissionWait(seconds)) {
    throw new Error(`AEAT returned an invalid submission wait: ${seconds}`);
  }
  if (seconds > 0) await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

export async function withLiveStage(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${stage}: ${message}`, { cause: error });
  }
}

export function certificateKind(value = process.env.AEAT_TEST_CERT_KIND) {
  const kind = value || "personal";
  if (!["personal", "sello"].includes(kind)) throw new Error("Invalid certificate kind");
  return kind;
}

export function issuerConsultaHeader(obligadoEmision) {
  return { ObligadoEmision: obligadoEmision };
}

export function representativeConsultaHeader(obligadoEmision) {
  return { ObligadoEmision: obligadoEmision, IndicadorRepresentante: "S" };
}

export function recipientConsultaHeader(certificateHolder) {
  return { Destinatario: certificateHolder };
}

export function submissionHeader(obligadoEmision) {
  return { ObligadoEmision: obligadoEmision };
}

export function minimalIssuerConsultaFilter(record, year, month) {
  return {
    Ejercicio: year,
    Periodo: month,
    NumSerieFactura: record.IDFactura.NumSerieFactura,
  };
}

export function issuerFilteredConsultaFilter(record, year, month) {
  return {
    ...minimalIssuerConsultaFilter(record, year, month),
    Contraparte: record.Destinatarios.IDDestinatario[0],
    FechaExpedicionFactura: record.IDFactura.FechaExpedicionFactura,
  };
}

function previousSpanishCalendarDate(value) {
  const [day, month, year] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 1);
  return [date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear()]
    .map((part, index) => (index < 2 ? String(part).padStart(2, "0") : String(part)))
    .join("-");
}

export function expandedIssuerConsultaFilter(record, year, month) {
  const system = record.SistemaInformatico;
  return {
    Ejercicio: year,
    Periodo: month,
    NumSerieFactura: record.IDFactura.NumSerieFactura,
    // AEAT rejects equal endpoints: Desde must be strictly earlier than Hasta.
    RangoFechaExpedicion: {
      Desde: previousSpanishCalendarDate(record.IDFactura.FechaExpedicionFactura),
      Hasta: record.IDFactura.FechaExpedicionFactura,
    },
    SistemaInformatico: {
      NombreRazon: system.NombreRazon,
      NIF: system.NIF,
      IdSistemaInformatico: system.IdSistemaInformatico,
      NombreSistemaInformatico: system.NombreSistemaInformatico,
      Version: system.Version,
      NumeroInstalacion: system.NumeroInstalacion,
      TipoUsoPosibleSoloVerifactu: system.TipoUsoPosibleSoloVerifactu,
      TipoUsoPosibleMultiOT: system.TipoUsoPosibleMultiOT,
      IndicadorMultiplesOT: system.IndicadorMultiplesOT,
    },
    RefExterna: record.RefExterna,
    DatosAdicionalesRespuesta: {
      MostrarNombreRazonEmisor: "S",
      MostrarSistemaInformatico: "S",
    },
  };
}

export function describeRepresentativeConsulta(result, record) {
  const present = result.registros.some(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  return `AEAT representative consulta returned ${result.ResultadoConsulta}; submitted record ${present ? "present" : "absent"}.`;
}

export function describeRecipientConsulta(result, record) {
  const present = result.registros.some(
    (entry) => entry.IDFactura.NumSerieFactura === record.IDFactura.NumSerieFactura,
  );
  return `AEAT recipient consulta returned ${result.ResultadoConsulta}; submitted record ${present ? "present" : "absent"}.`;
}

const NAME_CHECK_ENDPOINTS = [SOAP_ENDPOINTS.preproduction, SOAP_ENDPOINTS_SELLO.preproduction];
const NAME_CHECK_WRONG_NAME = "Invented Company For Testing SL";
// In AEAT's list these say that the tax number "no está identificado". The right name was accepted
// with the same number just before, so only the name can be the cause.
const NOT_IDENTIFIED_CODES = ["4104", "4107", "1109", "1110"];
const COMPANY_FORM = /(?<=[\s,])S\.?\s?[LA]\.?(?:\s?U\.?)?$/iu;

const withoutMarks = (text, marks) => text.normalize("NFD").replace(marks, "").normalize("NFC");
const otherCompanyForm = (name) =>
  name.trim().replace(COMPANY_FORM, (form) => {
    const letters = form.replace(/[^\p{L}]/gu, "");
    return form.includes(".") ? letters : [...letters, ""].join(".");
  });

export function writtenDifferently(name) {
  const written = name.trim();
  // The tilde of ñ and the cedilla of ç stay: without them the name has another letter.
  const unaccented = withoutMarks(written, /[\u0300-\u0302\u0308]/g);
  const reformed = otherCompanyForm(unaccented);
  const text = /\p{Ll}/u.test(reformed) ? reformed.toUpperCase() : reformed.toLowerCase();
  return {
    text,
    changed: [
      ...(text !== reformed ? ["letter case"] : []),
      ...(unaccented !== written.normalize("NFC") ? ["accents"] : []),
      ...(reformed !== unaccented ? ["company form"] : []),
    ],
  };
}

function nameCheckHider(nif, name) {
  const forms = [name, NAME_CHECK_WRONG_NAME]
    .flatMap((name) => [name, otherCompanyForm(name)])
    .flatMap((name) => [name, writtenDifferently(name).text, withoutMarks(name, /\p{M}/gu)])
    .flatMap((name) => [name, otherCompanyForm(name)]);
  const hide = (text, values, label) => JSON.parse(outageFlagEvidenceJson(text, values, label));
  const plain = (text) => withoutMarks(text, /\p{M}/gu).toUpperCase();
  const nameWords = plain(name.trim().replace(COMPANY_FORM, ""))
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 4);
  return (text) => {
    const hidden = hide(hide(text, forms, "[name]"), [nif], "[tax ID]")
      .replace(/(NOMBRE_?RAZON\s*:)[\s\S]*/i, "$1[name]")
      .replace(SPANISH_TAX_NUMBER, "[tax ID]")
      .replace(/\s+/g, " ")
      .trim();
    return nameWords.some((word) => plain(hidden).includes(word))
      ? "[words withheld: they repeat the name]"
      : hidden;
  };
}

async function askNameCheck(client, header, period, hide) {
  try {
    const { ResultadoConsulta } = await client.consultar(header, period);
    if (["ConDatos", "SinDatos"].includes(ResultadoConsulta))
      return { kind: "accepted", text: "ACCEPTED" };
  } catch (error) {
    if (error.kind === "soap") {
      const [, code, words] = /^\s*(?:Codigo\[(\d+)\]\.?)?([\s\S]*)$/.exec(error.faultReason ?? "");
      const shown = hide(words);
      return {
        kind: "refused",
        code,
        words: shown,
        forItsName: NOT_IDENTIFIED_CODES.includes(code) && /identificad/i.test(words),
        text: `REFUSED, ${code ? `code ${code}` : "no code"}: "${shown}"`,
      };
    }
    if (error.kind === "http")
      return { kind: "none", text: `NO ANSWER (HTTP ${error.status} without a SOAP answer)` };
    if (error.kind === "network")
      return { kind: "none", text: `NO ANSWER (${hide(error.message)})` };
  }
  return { kind: "none", text: "NO ANSWER (the reply does not answer the question)" };
}

export async function runNameCheck({ endpoint, nif, name, now, fetch, print }) {
  print(`address: ${endpoint}`);
  if (!NAME_CHECK_ENDPOINTS.includes(endpoint))
    throw new Error("The address is not AEAT's test service, so nothing was sent");
  const client = createClient({ endpoint, fetch });
  const { year, month } = madridClock(now);
  const different = writtenDifferently(name);
  const hide = nameCheckHider(nif, name);
  const ask = async (label, asked) => {
    const answer = await askNameCheck(
      client,
      issuerConsultaHeader({ NombreRazon: asked, NIF: nif }),
      { Ejercicio: year, Periodo: month },
      hide,
    );
    print(`${label}: ${answer.text}`);
    return answer;
  };
  const conclude = (text, answered = true) => {
    print(`CONCLUSION: ${answered ? "" : "NOT ANSWERED: "}${text}`);
    return answered;
  };
  const stopped = () => conclude("a request got no answer, so nothing more was sent.", false);

  const right = await ask("right name", name);
  if (right.kind === "none") return stopped();
  const wrong = await ask("wrong name", NAME_CHECK_WRONG_NAME);
  if (wrong.kind === "none") return stopped();
  if (right.kind === "accepted" && wrong.kind === "accepted")
    return conclude("AEAT accepted both names: this question cannot tell a wrong name.");
  if (right.kind === "refused") {
    const alike =
      wrong.kind === "refused" &&
      right.code === wrong.code &&
      (right.code !== undefined || right.words === wrong.words);
    return alike
      ? conclude(
          `AEAT refused both names alike, ${right.text}: this question cannot tell a wrong name. The right name was refused too, so read why.`,
        )
      : conclude("AEAT refused the right name and answered the wrong one differently.", false);
  }
  if (!wrong.forItsName)
    return conclude(`the wrong name was ${wrong.text}, but not for its name.`, false);

  const notices = `AEAT notices a wrong name: ${wrong.text}.`;
  const unchanged = ["letter case", "accents", "company form"].filter(
    (each) => !different.changed.includes(each),
  );
  const third = await ask(
    `right name written differently (changed: ${different.changed.join(", ")}${unchanged.length > 0 ? `; nothing to change: ${unchanged.join(", ")}` : ""})`,
    different.text,
  );
  if (third.kind === "none") {
    conclude(`${notices} The third question got no answer.`);
    return false;
  }
  return conclude(
    third.kind === "accepted"
      ? `${notices} It accepts the right name written differently.`
      : `${notices} It also refuses the right name written differently, ${third.text}: which of the differences matters (${different.changed.join(", ")}) stays unknown.`,
  );
}

async function main() {
  const mode = process.argv[2] ?? "consult";
  if (
    ![
      "consult",
      "submit",
      "mixed-regime",
      "mixed-regime-consult",
      "decimal-variant",
      "unicode-dates",
      "text-trim",
      "state-transitions",
      "first-record",
      "rejected-predecessor",
      "rejected-predecessor-large",
      "rejected-predecessor-later",
      "cancellation-comparison",
      "changed-duplicate",
      "fresh-installation",
      "handover-tail",
      "registered-name-mismatch",
      "rejected-invoice-credit",
      "reply-order",
      "conflict-successors",
      "held-cancellation-successors",
      "outage-flag",
      "four-behaviours",
      "double-correction",
      "final-cent-correction",
      "advance-rest",
      "replacement-after-credit",
      "canje",
      "restatement-corrections",
      "advance-back-out",
      "reopen-increases",
      "one-cent-remainder",
      "small-substitutions",
      "advance-small-give-backs",
      "early-resend",
      "reopen-splits",
      "full-invoice-changes",
      "credit-then-full-invoice",
      "refused-credit-replacement",
      "refused-reissue-repair",
      "refused-correction-replacement",
      "refused-correction-bare-change",
      "difference-date",
      "difference-date-2",
      "difference-date-2-lookup",
      "second-cancellation",
      "resend-refused",
      "replace-refused",
      "resend-unchanged",
      "name-check",
      "long-reference",
    ].includes(mode)
  ) {
    throw new Error("Unknown AEAT preproduction mode");
  }
  const fullInvoicePart =
    mode === "full-invoice-changes" ? fullInvoiceChangesPart(process.argv[3]) : undefined;
  const refusedCases = Object.hasOwn(REFUSED_RECORD_PROBES, mode)
    ? chosenCases(mode, REFUSED_RECORD_PROBES[mode], process.argv[3])
    : undefined;
  const unchangedCases =
    mode === "resend-unchanged" ? chosenCases(mode, RESEND_UNCHANGED, process.argv[3]) : undefined;
  if (unchangedCases) assertUnchangedResendStart(unchangedCases, new Date());
  const nif = required("AEAT_TEST_NIF");
  const name = required("AEAT_TEST_NAME");
  const passphrase = required("AEAT_TEST_P12_PASSWORD");
  const kind = certificateKind();
  const endpoint = (kind === "sello" ? SOAP_ENDPOINTS_SELLO : SOAP_ENDPOINTS).preproduction;
  const sendToAeat = certificateFetch(endpoint, await loadCertificate(), passphrase);
  let lastRawReply;
  let lastRawRequest;
  const client = createClient({
    endpoint,
    fetch: async (url, init) => {
      lastRawReply = undefined;
      lastRawRequest = init.body;
      const response = await sendToAeat(url, init);
      lastRawReply = await response.clone().text();
      return response;
    },
  });
  const obligadoEmision = { NombreRazon: name, NIF: nif };
  const consultaCabecera = issuerConsultaHeader(obligadoEmision);
  const consultaRepresentante = representativeConsultaHeader(obligadoEmision);
  const consultaDestinatario = recipientConsultaHeader(obligadoEmision);
  const now = new Date();
  const { year, month } = madridClock(now);

  if (mode === "consult") {
    const result = await withLiveStage("consult-only issuer consulta", () =>
      client.consultar(consultaCabecera, {
        Ejercicio: year,
        Periodo: month,
        NumSerieFactura: `CI-CHECK-${year}${month}`,
      }),
    );
    assertConsultation(result);
    process.stdout.write(`AEAT preproduction consulta succeeded: ${result.ResultadoConsulta}\n`);
    return;
  }

  if (mode === "name-check") {
    if ((process.env.GITHUB_RUN_ATTEMPT ?? "1") !== "1")
      throw new Error("This run was already tried once, so nothing was sent");
    const answered = await runNameCheck({
      endpoint,
      nif,
      name,
      now,
      fetch: sendToAeat,
      print: (line) => process.stdout.write(`AEAT name-check ${line}\n`),
    });
    if (!answered) process.exitCode = 1;
    return;
  }

  if (mode === "unicode-dates") {
    const evidence = await consultUnicodeDateProbe(client, consultaCabecera, {
      runId: required("AEAT_TEST_EXISTING_RUN_ID"),
      issueDate: required("AEAT_TEST_EXISTING_ISSUE_DATE"),
    });
    process.stdout.write(`AEAT Unicode-date consulta response: ${JSON.stringify(evidence)}\n`);
    return;
  }

  const recipient = {
    NombreRazon: required("AEAT_TEST_RECIPIENT_NAME"),
    NIF: required("AEAT_TEST_RECIPIENT_NIF"),
  };
  const cabecera = submissionHeader(obligadoEmision);
  const runId = liveRunId(process.env, now);

  if (mode === "early-resend") {
    const options = {
      nif,
      name,
      runId,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
    };
    let previous;
    let wait;
    let received;
    for (const position of [1, 2, 3]) {
      if (position === 3) await waitForNextSubmission(wait);
      const record = successorProbeAlta(
        { ...options, now: new Date() },
        "wait",
        position,
        previous,
      );
      assertValid(record);
      const elapsedMs = received === undefined ? null : Date.now() - received;
      if (position === 2 && elapsedMs >= wait * 1000)
        throw new Error("Early submission window missed");
      let reply;
      try {
        reply = await client.submit(cabecera, [{ RegistroAlta: record }]);
      } catch (error) {
        if (position !== 2 || !["soap", "http"].includes(error.kind)) throw error;
        console.log(
          JSON.stringify({
            position,
            elapsedMs,
            status: error.status,
            faultCode: error.faultCode ?? null,
            detail:
              error.faultCode || error.faultReason
                ? error.bodyExcerpt?.replace(/\b[A-Z0-9]{9}\b/g, "[NIF]")
                : undefined,
            message: error.message.replace(/\b[A-Z0-9]{9}\b/g, "[NIF]"),
            TiempoEsperaEnvio: null,
          }),
        );
        received = Date.now();
        continue;
      }
      received = Date.now();
      const { EstadoEnvio, EstadoRegistro, CodigoErrorRegistro, DescripcionErrorRegistro } =
        stateSubmissionEvidence(reply, record);
      console.log(
        JSON.stringify({
          position,
          elapsedMs,
          EstadoEnvio: EstadoEnvio ?? null,
          EstadoRegistro: EstadoRegistro ?? null,
          CodigoErrorRegistro: CodigoErrorRegistro ?? null,
          DescripcionErrorRegistro:
            DescripcionErrorRegistro?.replace(/\b[A-Z0-9]{9}\b/g, "[NIF]") ?? null,
          TiempoEsperaEnvio: reply.TiempoEsperaEnvioRaw ?? null,
        }),
      );
      if (position !== 2) assertSubmission(reply, record);
      if (position === 1) {
        wait = reply.TiempoEsperaEnvio;
        if (!isSubmissionWait(wait) || !wait) throw new Error("No positive submission wait");
      }
      if (position === 2 && isSubmissionWait(reply.TiempoEsperaEnvio))
        wait = Math.max(wait, reply.TiempoEsperaEnvio);
      if (EstadoRegistro === "Correcto" || EstadoRegistro === "AceptadoConErrores")
        previous = record;
    }
    return;
  }

  if (mode === "handover-tail") {
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    process.stdout.write(
      "AEAT handover-tail failure criteria: A1,A2,A3,B1,B2,A4,B3,A5 must each return one matching Correcto line and Correcto batch without an error; each installation's successor must retain its own predecessor. A3Replay must be the original bytes and return Incorrecto/3000 with stored state Correcta. Expanded issuer lookup must find exactly one A3 with the original identity, fingerprint and generating software NIF/system/installation, state Correcto. Any refusal, warning, unexpected reply, failed wait or transport/lookup error stops the probe. Preproduction only; no legal or fencing conclusion.\n",
    );
    const evidence = await submitHandoverTailProbe(client, cabecera, probeOptions, {
      rawReply: () => lastRawReply,
      clearRawReply: () => {
        lastRawReply = undefined;
      },
      report: (stage, entry) =>
        process.stdout.write(
          `AEAT handover-tail ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        ),
    });
    process.stdout.write(
      `AEAT handover-tail complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "replacement-after-credit") {
    process.stdout.write(
      "AEAT replacement-after-credit expectation: each receipt dated tomorrow (cases 1-3 and 5) Incorrecto with 1112; every R5 Correcto, case 5's refund naming the date fix included; case 4's receipt dated today Correcto. Exit 0 only when every record matches and every lookup answers: each record answered Correcto found once, Correcto, with the hash sent, and each refused record not found; any other result exits 1 for the owner to read. An R5 Incorrecto while case 4 is Correcto is the finding Waitron needs: read its CodigoErrorRegistro. Each case chains every record to the one before it, a refused one included. Test service only; results do not establish production behaviour.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitReplacementAfterCreditProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT replacement-after-credit ${stage} result: ${outageFlagEvidenceJson(replacementAfterCreditSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT replacement-after-credit ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT replacement-after-credit ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT replacement-after-credit complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!replacementAfterCreditPassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "full-invoice-changes") {
    process.stdout.write(
      `AEAT full-invoice-changes expectation: every record Correcto${fullInvoicePart === "part-a" ? ", part A's cases alone" : fullInvoicePart === "b6" ? ", case B6 alone" : " except B1, B3 and B4's full invoices and B4's R1 \"S\", which are reported only"}. Each case is its own installation and chain, one record per request, all dated today; each case but B6 begins with a full invoice (F1) of 34.10 to customer A's tax number, 22.00 at 10% and 12.10 at 21%, and every corrective names a customer and none is an R5. Part A cancels or splits an invoice: (A1) an R4 "I" to zero, customer A as sent; (A2) the same as an R1 "I"; (A3) an R1 "I" of one dish, -11.00, then an R4 "I" of the rest, -23.10, both naming the invoice; (A4) an R1 "S" restating it one dish lower, to 23.10, then an R4 "I" of -23.10 naming the R1 "S". Part B changes the customer. In B1, B3 and B4 the full invoice carries customer A's tax number under its registered name with two neighbouring letters swapped: (B1) then an R4 "S" with the same figures, rectified 30.00 + 4.10, under the registered name; (B2) the same with an unchanged full invoice and customer A as sent; (B3) an R1 "S" one dish lower under the registered name; (B4) an R1 "S" one dish lower still misspelt, then an R4 "S" naming it with its figures, rectified 20.00 + 3.10, under the registered name; (B5) an R4 "I" to zero, then a full invoice to customer B carrying FechaOperacion yesterday; (B6) the same as B5, but its full invoice and the reissue to customer B are 90.00, 120.00 at 10% and an opposite-sign group of -30.00 at 21% (an advance taken off), and its R4 "I" reverses both groups to zero. A refusal of a reported-only record does not stop its case. Exit 0 only when every record with an expectation is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup gets a readable answer; any other result exits 1 for the owner to read: for a record answered otherwise, read its EstadoRegistro and CodigoErrorRegistro. If a record with an expectation is answered otherwise, nothing more in its case is sent, and the next case begins; if the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. A run of all cases, or of B6 alone, refuses before sending anything if customer B's tax number (AEAT_TEST_SECOND_CUSTOMER_NIF) is missing, fails the library's tax-number check, or is the issuer's or customer A's; a run of all cases also refuses if customer A's name has no two neighbouring different letters to swap. Test service only; results do not establish production behaviour.\n`,
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      ...fullInvoiceChangesCustomerB(process.env, fullInvoicePart),
      runId,
      part: fullInvoicePart,
    };
    const identities = fullInvoiceChangesIdentities(probeOptions);
    const evidence = await submitFullInvoiceChangesProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT full-invoice-changes ${stage} result: ${outageFlagEvidenceJson(fullInvoiceChangesSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT full-invoice-changes ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT full-invoice-changes ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT full-invoice-changes complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!fullInvoiceChangesPassed(evidence, fullInvoicePart)) process.exitCode = 1;
    return;
  }

  if (mode === "restatement-corrections") {
    process.stdout.write(
      'AEAT restatement-corrections expectation: cases (a) to (g) every record Correcto; cases (i) and (j) their receipt dated tomorrow Incorrecto with 1112 and every R5 Correcto; case (k) its full invoice dated tomorrow Incorrecto with 1112 and its R1 and R4 Correcto; case (h) reported only. A restatement is a correction by substitution (TipoRectificativa "S"): it states the corrected invoice. Each case is its own installation and chain, one record per request; (b) and (e) continue (a)\'s chain. (a) is a receipt of 9.00 then an R5 "S" restating it to 6.00, ImporteRectificacion 8.18 + 0.82; (b) restates (a)\'s R5 to 3.00, rectified 5.45 + 0.55; (e) corrects (b)\'s R5 by differences, -3.00; (c) is a full invoice dated yesterday then its R1 "S" today, restated to 60.50 and carrying FechaOperacion; (d), the control, is a receipt then its R5 "I" to zero; (f) restates a receipt of two rates to its 10% rate alone, the 21% rate left out of Desglose and counted in ImporteRectificacion 8.45 + 1.18; (g) is a receipt dated yesterday then its R5 "S" today carrying FechaOperacion; (i) is a receipt AEAT refuses for its date, its replacement (R5 "S", rectified 0.00) and a restatement naming the replacement; (h) is a receipt dated tomorrow then a restatement naming it, with no replacement between, and the decisions line\'s receiptRefused says whether AEAT refused that receipt; (j) is a receipt AEAT refuses for its date, a restatement to 6.00 naming it, then its replacement (R5 "S", rectified 0.00) and a correction of -1.00 by differences naming the replacement; (k) is (j) for a full invoice to a recipient: a full invoice of 12.10 at 21% AEAT refuses for its date, a restatement to 6.05 naming it (R1 "S", rectified 10.00 + 2.10), then its replacement (R4 "S", 12.10, rectified 0.00 + 0.00) and a correction of -1.21 by differences naming the replacement (R1 "I"), each to the same recipient. Cases (c) and (g) show whether the test service accepts FechaOperacion on a restatement, case (h) whether it accepts a restatement naming a refused receipt, and case (j) whether it accepts that restatement, then the receipt\'s replacement and a correction by differences naming the replacement, in that order, and case (k) the same for a full invoice to a recipient; the decisions line repeats their answers. Exit 0 only when every record of (a) to (g) and (i) to (k) is answered as stated and its lookup agrees (a record answered Correcto is found once, Correcto, with the hash sent; a refused record is not found), and every request and lookup, case (h)\'s included, gets a readable answer; any other result exits 1 for the owner to read: for a required record answered otherwise, read its EstadoRegistro and CodigoErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitRestatementProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT restatement-corrections ${stage} result: ${outageFlagEvidenceJson(restatementSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT restatement-corrections ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT restatement-corrections ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT restatement-corrections decisions: ${outageFlagEvidenceJson(restatementDecisions(evidence), identities)}\n`,
    );
    process.stdout.write(
      `AEAT restatement-corrections complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!restatementPassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "advance-back-out") {
    process.stdout.write(
      'AEAT advance-back-out expectation: cases A to D and F to H every record Correcto; case E\'s first two records Correcto and its two corrections of 0.00 reported only. Each case is its own installation and chain, one record per request, at 10% unless a rate is named; a receipt (F2), called a ticket below, or a full invoice (F1) comes first and each correction names the one stated. A is a deposit receipt of 22.00 (20.00 + 2.00) and the table\'s ticket of 49.50 (45.00 + 4.50), then the deposit backed out by an R5 "I" of -22.00 and the ticket restated by an R5 "S" to 16.50 (15.00 + 1.50), rectified 45.00 + 4.50. B is a ticket of 20.00 (18.18 + 1.82) restated upwards by an R5 "S" to 90.00 (81.82 + 8.18), rectified 18.18 + 1.82. C is a ticket of 49.50, an R5 "I" of -49.50, then an R5 "I" of +16.50 (15.00 + 1.50). D is a ticket of 50.00 holding a negative 10% line (-27.27 - 2.73) and 21% 66.12 + 13.88, restated by an R5 "S" to 40.00 (10% 18.18 + 1.82, 21% 16.53 + 3.47), rectified 38.85 + 11.15. E is a ticket of 49.50 and an R5 "I" of -49.50, then an R5 "I" of 0.00 (10% 0.00 + 0.00) and an R5 "I" of 0.00 (10% +45.45 + 4.55, 21% -41.32 - 8.68); the decisions line\'s ticketAndCorrectionToZeroVerified says whether the ticket and the R5 "I" of -49.50 were both Correcto and each found once by its lookup, Correcto, with the hash sent; it then repeats each 0.00 correction\'s answer and what its lookup found: whether it found the record once, its EstadoRegistro, and whether it holds the hash sent. F is a full invoice of 22.00 (20.00 + 2.00) to the recipient, then an R4 "I" of -22.00 to the same recipient. G is a ticket of 50.00 as in D, an R5 "I" of -50.00 at 21% (-41.32 - 8.68), then an R5 "I" of +40.00 (10% +45.45 + 4.55, 21% -8.27 - 1.73). H is a full invoice of 20.00 (18.18 + 1.82) to the recipient, then an R1 "I" of +70.00 (63.64 + 6.36) to the same recipient; the R1 "S" restated to 90.00 that follows once Waitron #5305 has landed is left out of this run. Exit 0 only when every required record is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup, case E\'s included, gets a readable answer; any other result exits 1 for the owner to read: for a required record answered otherwise, read its EstadoRegistro and CodigoErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitBackOutProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT advance-back-out ${stage} result: ${outageFlagEvidenceJson(backOutSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT advance-back-out ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT advance-back-out ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT advance-back-out decisions: ${outageFlagEvidenceJson(backOutDecisions(evidence), identities)}\n`,
    );
    process.stdout.write(
      `AEAT advance-back-out complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!backOutPassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "reopen-increases") {
    process.stdout.write(
      'AEAT reopen-increases expectation: every record Correcto. A restatement is a correction by substitution (TipoRectificativa "S"): it states the corrected whole invoice in Desglose and ImporteTotal, and the figures of the version it replaces in ImporteRectificacion. Each case is its own installation and chain, one record per request, every record dated today; a receipt (F2) or a full invoice (F1) comes first and the restatement names it. A is a receipt of 16.50 (15.00 + 1.50 at 10%) restated upwards by an R5 "S" to 18.70 (17.00 + 1.70), rectified 15.00 + 1.50. B is a receipt of 16.50 (15.00 + 1.50 at 10%) restated by an R5 "S" adding a new rate, to 18.92 (10% 15.00 + 1.50, 21% 2.00 + 0.42), rectified 15.00 + 1.50. C is a full invoice of 121.00 (100.00 + 21.00 at 21%) to the recipient restated upwards by an R1 "S" to 145.20 (120.00 + 25.20), rectified 100.00 + 21.00, to the same recipient. D is a full invoice of 121.00 (100.00 + 21.00 at 21%) to the recipient restated by an R1 "S" adding a new rate, to 143.00 (21% 100.00 + 21.00, 10% 20.00 + 2.00), rectified 100.00 + 21.00, to the same recipient. E is a receipt of 11.06 (10.05 + 1.01 at 10%) restated upwards by an R5 "S" to 14.41 (13.10 + 1.31), rectified 10.05 + 1.01. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup gets a readable answer; any other result exits 1 for the owner to read: for a record answered otherwise, read its EstadoRegistro and CodigoErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitReopenIncreaseProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT reopen-increases ${stage} result: ${outageFlagEvidenceJson(reopenIncreaseSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT reopen-increases ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT reopen-increases ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT reopen-increases complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!reopenIncreasePassed(evidence)) process.exitCode = 1;
    return;
  }

  const runStagedProbe = async (probe, customerB = () => ({})) => {
    const parties = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
    };
    Object.assign(parties, customerB(parties));
    const probeOptions = { ...parties, runId };
    const print = (label, value) =>
      process.stdout.write(
        `AEAT ${mode} ${label}: ${outageFlagEvidenceJson(value, Object.values(parties))}\n`,
      );
    const evidence = await submitStagedProbe(probe, client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          print(`${stage} result`, stagedSummary(probe, stage, entry));
        }
        print(request.stages.join("+"), request);
      },
      reportConsulta: (stage, entry) => print(`${stage} consulta`, entry),
    });
    print("complete", evidence);
    for (const finding of stagedFindings(probe, evidence)) print("finding", finding);
    if (!stagedPassed(probe, evidence)) process.exitCode = 1;
    return { evidence, print };
  };

  if (mode === "one-cent-remainder") {
    process.stdout.write(
      'AEAT one-cent-remainder expectation: every record Correcto except case F\'s last record and case G, which are reported only. Each case is its own installation and chain, one record per request, every record dated today. A is a full invoice of 37.00 (33.64 + 3.36 at 10%) to customer A, its R1 "I" by differences of -33.60 + -3.35 naming it, an R1 "I" crediting the rest, -0.04 + -0.01, naming it, then a new full invoice of 0.04 + 0.01 at 10% to customer B. B is a receipt of 0.31 (0.30 + 0.01 at 4%) and its R5 "I" by differences of -0.14 + 0.00 naming it. C is a receipt of 37.00 (33.64 + 3.36 at 10%) and an R5 "S" restating it to 0.04 + 0.01, rectified 33.64 + 3.36. D is a receipt of 0.05 + 0.00 at 10%: AEAT accepted it as Correcto in run 48279123349, though 0.05 at 10% rounds to 0.01 of VAT. E is a receipt of ten 1.00 lines at 21%, stored line by line as 8.30 + 1.70, its R5 "I" by differences of -8.07 + -1.69 (a give-back of 9.76) naming it, its R5 "I" by differences of -0.01 + 0.00 (a give-back of 0.01) naming it, then an R5 "S" restating it to what is left, 0.22 + 0.01, rectified 8.30 + 1.70. F is an advance receipt of 1.18 (1.13 + 0.05 at 4%), then the final receipt of five 0.37 dishes less the advance, 0.67 (0.64 + 0.03 at 4%), its R5 "I" by differences of -0.51 + -0.02 (a give-back of 0.53) naming it, then its R5 "I" by differences of 0.00 + -0.01 (a give-back of 0.01) naming it. G is a receipt of 40.00 + 0.00 at 21%, a zero VAT where 40.00 at 21% is 8.40, inside AEAT\'s 10.00 tolerance. AEAT accepted F\'s last record as Correcto in run 48279123349 and has not been asked about G; for both, read EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro, and what its lookup found. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. The run refuses before sending anything if customer B\'s tax number (AEAT_TEST_SECOND_CUSTOMER_NIF) is missing, fails the library\'s tax-number check, or is the issuer\'s or customer A\'s. Exit 0 only when every record but F\'s last and G is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup, F\'s last and G included, gets a readable answer; any other result exits 1 for the owner to read: for each record read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(ONE_CENT_REMAINDER, oneCentRemainderCustomerB);
    return;
  }

  if (mode === "small-substitutions") {
    process.stdout.write(
      "AEAT small-substitutions expectation: every record Correcto except case C's, which is reported only. Each case is its own installation and chain, one record per request, every record dated today. A is a receipt of three 3.00 beers, 9.00, stored line by line as 8.19 + 0.81 at 10%, and an R5 \"S\" naming it and restating it to 0.05 + 0.00, rectified 8.19 + 0.81. B is a receipt of two 18.00 cakes, 36.00, stored line by line as 32.72 + 3.28 at 10%, and an R5 \"S\" naming it and restating it to 0.00 + 0.01, rectified 32.72 + 3.28. C is the final receipt of seven 0.50 dishes less an advance of 3.46 (3.15 + 0.31 at 10%), leaving 0.04 (0.00 + 0.04 at 10%); the advance's own receipt is not sent. C asks whether AEAT takes a receipt with VAT on a 0.00 base; a refusal does not fail the run, so whatever the exit status read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro, and what its lookup found. If A's or B's receipt is answered anything but Correcto, its correction is not sent, its result line says \"not sent\", and the next case begins; if the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record but C's is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup, C's included, gets a readable answer; any other result exits 1 for the owner to read: for each record read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. Test service only; results do not establish production behaviour.\n",
    );
    await runStagedProbe(SMALL_SUBSTITUTIONS);
    return;
  }

  if (mode === "advance-small-give-backs") {
    process.stdout.write(
      'AEAT advance-small-give-backs expectation: every record Correcto. Each case is its own installation and chain, one record per request, every record dated today. Both cases start with the final receipt of twelve 5.00 dishes less an advance of 59.50, leaving 0.50, 0.45 + 0.05 at 10%; the advance\'s own receipt is not sent. A then sends an R5 "S" naming that receipt and restating it to 0.49, 0.45 + 0.04 at 10%, rectified 0.45 + 0.05: a give-back of 0.01. B then sends an R5 "S" naming that receipt and restating it to 0.46, 0.45 + 0.01 at 10%, rectified 0.45 + 0.05: a give-back of 0.04. If a case\'s receipt is answered anything but Correcto, its correction is not sent, its result line says "not sent", and the next case begins; if the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup gets a readable answer; any other result exits 1 for the owner to read: for each record read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(ADVANCE_SMALL_GIVE_BACKS);
    return;
  }

  if (mode === "reopen-splits") {
    process.stdout.write(
      'AEAT reopen-splits expectation: cases (a), (b), (l), (n) and (o) every record Correcto; case (m) reported only, though Correcto is expected. Each case is its own installation and chain, one record per request, every record dated today. (a) is a full invoice (F1) of 34.10, 22.00 at 10% and 12.10 at 21%, to customer A\'s tax number under its registered name, then an R4 "S" naming it and restating it one dish lower, to 23.10 (11.00 at 10% and 12.10 at 21%), rectified 30.00 + 4.10, to the same customer: a split alone on a reopened full invoice. (b) is the same full invoice, then an R4 "S" naming it and restating it to the 21% dish alone, 12.10, after two dishes moved off: the 10% rate is left out of Desglose and counted in the rectified 30.00 + 4.10, to the same customer. (l) is a receipt (F2) of 14.00, 12.73 + 1.27 at 10%, then an R5 "S" naming it with the receipt\'s own figures, rectified 12.73 + 1.27: a set-menu dish leaving a reopened bill at an unchanged price. (m) is the same receipt, an R5 "I" of -3.00 by differences (-2.73 + -0.27 at 10%) naming it, then an R5 "I" by differences naming the receipt whose only group is 0.00 + 0.00 at 10%: it shows whether AEAT accepts a correction of nothing. (n) is the same full invoice as (a), then an R1 "S" naming it and restating it lower with an amount changed, one 11.00 dish\'s price lowered to 5.50, to 28.60 (16.50 at 10% and 12.10 at 21%), rectified 30.00 + 4.10, to the same customer: a split with an amount changed. (o) is the same full invoice, then an R4 "I" by differences naming it and taking it to zero, every group negated (-20.00 + -2.00 at 10% and -10.00 + -2.10 at 21%), then two new full invoices (F1) to the same customer whose totals add up to the original: 23.10 (11.00 at 10% and 12.10 at 21%) and 11.00 (10.00 + 1.00 at 10%). If an (a), (b), (l), (n) or (o) record is answered anything but Correcto, its case sends nothing more, its result line says "not sent", and the next case begins; if the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record of (a), (b), (l), (n) and (o) is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup, (m)\'s included, gets a readable answer; any other result exits 1 for the owner to read: for each record read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(REOPEN_SPLITS);
    return;
  }

  if (mode === "refused-correction-replacement") {
    process.stdout.write(
      'AEAT refused-correction-replacement expectation: AEAT refused a correction dated in the future (1112) and holds nothing of it; which new correction dated today does it accept? Cases (a) to (l) ask about three forms: (A) the change alone, an "S" of the negative amount rectified 0.00 + 0.00, naming the refused correction; (B) the refused correction repeated with its own figures, naming the refused correction; (C) the same, naming the original. Case (m) asks a separate question: does it accept a correction "I" of 0.00 whose base is +0.01 and whose VAT is -0.01? Cases (n) and (o) ask whether form B is still accepted once a second correction of the same bill has been filed. Fifteen cases, each its own installation and chain, one record per request, all at 10%; in (a) to (l), (n) and (o) every bill is 25.95 dated today. Cases (a) to (f) give ten back: forms A, B and C, each for a receipt (F2, corrected by R5) and then a full invoice to customer A (F1, corrected by R1, form A\'s new one an R4). Each sends the original, a correction "S" to 15.95 dated tomorrow with FechaOperacion today, the form\'s new correction, then a later correction to 13.95 rectified 14.50 + 1.45, naming the refused correction in form A and the new one in forms B and C. Cases (g) to (l) give everything back, in the same order: the original, a correction "I" of -25.95 dated tomorrow (R5, or R4 for the full invoice), then the form\'s new correction. Case (m) is a 20.00 bill paid entirely in advance, with 4.00 of food then cancelled, every record dated today: the advance receipt (F2) of 20.00, 18.18 + 1.82; the final receipt (F2) of 0.00; the advance\'s correction (R5 "I") of -4.00, -3.64 - 0.36; then the final receipt\'s correction (R5 "I") of 0.00, +0.01 - 0.01. Cases (n), a receipt (R5), and (o), a full invoice to customer A (R1), begin like (a) and (b): the original, then the correction "S" to 15.95 dated tomorrow. Then come two corrections "S" dated today, both to 10.95 (9.95 + 1.00) and both naming the refused one: a second correction taking 5.00 more off, rectified 14.50 + 1.45; then the refused one said again (form B) with the bill\'s standing figures, rectified 19.04 + 1.91, which is those figures without its own 10.00 off. Set-up records: every original must be Correcto, every correction dated tomorrow Incorrecto with 1112, and the first three records of (m) Correcto; if one is not, the rest of its case is not sent, its lines say "not sent", and the next case begins. The new and later corrections of (a) to (l), the last record of (m) and the last two of (n) and (o) are the questions: each "finding" line at the end gives AEAT\'s answer, and Correcto, AceptadoConErrores or Incorrecto is a finding, not a failure. A later correction is sent even when the new one is refused; in forms B and C it then names a refused one. The last record of (n) and (o) is sent even when the second correction is refused. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every set-up record is answered and looked up as expected and every finding is clear: its reply was read and its lookup agrees with it. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(REFUSED_CORRECTION_REPLACEMENT);
    return;
  }

  if (mode === "refused-correction-bare-change") {
    process.stdout.write(
      'AEAT refused-correction-bare-change expectation: AEAT refused a correction dated in the future (1112), and Waitron issues it again dated today as the change alone, by differences (I), naming the refused correction. Does AEAT accept that in the four situations below? Five cases, (a) to (e), each its own installation and chain, all at 10%, every bill 25.95 (23.59 + 2.36); (a), (c) and (d) begin with a receipt (F2, corrected by R5), (b) and (e) with a full invoice to customer A (F1, corrected by R1). Every record is dated today unless it says tomorrow. (a) and (b), the bill was refused too and put right first: the bill and its correction "S" to 15.95, both dated tomorrow and sent in one request; the bill issued again, 25.95 rectified 0.00 + 0.00 naming the refused bill (R5 S, or R4 S for the full invoice); the change alone, -10.00; then a later correction of -2.00 (I) naming the bill issued again. (c), the receipt was made a full invoice in between: the receipt; its correction "S" to 15.95 dated tomorrow with FechaOperacion today; a credit of -15.95 (F2) and a full invoice of 15.95 (F1) in one request; the change alone, -10.00 (R5 I); then a later correction of the full invoice to 13.95 (R1 S). (d) and (e) ask about two situations in one chain. First, the amount replaced would be below zero: the bill; a correction "S" to 36.95, 11.00 added, dated tomorrow with FechaOperacion today; a correction "S" to 3.95, 33.00 taken off, rectified 33.59 + 3.36 and naming the refused one; the change alone, +11.00. Then, an earlier correction of the bill already carried only the change: a correction of -2.00 (I) dated tomorrow, naming the correction to 3.95; the change alone, -2.00, naming that refused one; then a later correction of -1.00 (I) naming the correction to 3.95. Set-up records: every record dated tomorrow must be Incorrecto with 1112, and the bills dated today, the bills issued again, the credit, the full invoice and the corrections to 3.95 must be Correcto; if one is not, the rest of its case is not sent, its lines say "not sent", and the next case begins. The changes alone and the later corrections are the questions: each "finding" line at the end gives AEAT\'s answer, and Correcto, AceptadoConErrores or Incorrecto is a finding, not a failure, and stops nothing. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every set-up record is answered and looked up as expected and every finding is clear: its reply was read and its lookup agrees with it. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(REFUSED_CORRECTION_BARE_CHANGE);
    return;
  }

  if (mode === "difference-date") {
    process.stdout.write(
      'AEAT difference-date expectation: every record Correcto. May a correction by differences (TipoRectificativa "I") carry FechaOperacion, the day of the original, when it is issued on a later day? Six cases, (a) to (f), each its own installation and chain, one record per request, all at 10%. Each begins with an original of 25.95 (23.59 + 2.36) dated yesterday; everything after it is dated today, and FechaOperacion, where carried, is yesterday. (a) is a receipt (F2), then an R5 "I" of -10.00 (-9.09 - 0.91) with FechaOperacion; (b) is the same without it. (c) is a full invoice to customer A (F1), then an R1 "I" of -10.00 with FechaOperacion; (d) is the same without it. (e) is a receipt, an R5 "S" restating it to 15.95 (14.50 + 1.45), rectified 23.59 + 2.36, with FechaOperacion, then an R5 "I" of -15.95 naming that R5 and taking it to zero, with FechaOperacion. (f) is a full invoice to customer A, then an R4 "I" of -25.95 taking it to zero, with FechaOperacion. Each "result" line gives AEAT\'s state for that record, and its code and text when it gives them; each "finding" line at the end repeats them for one correction by differences. AceptadoConErrores is a warning, not a pass: it fails the run, as Incorrecto does. If a record is answered anything but Correcto, the rest of its case is not sent, its lines say "not sent", and the next case begins. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record is Correcto and its lookup finds it once, Correcto, with the hash sent. Test service only; results do not establish production behaviour.\n',
    );
    await runStagedProbe(DIFFERENCE_DATE);
    return;
  }

  if (mode === "difference-date-2") {
    process.stdout.write(
      'AEAT difference-date-2 expectation: every record Correcto. Four more cases for difference-date, (g) to (j), each its own installation and chain, one record per request, all at 10%. Every correction is an R5 by differences (TipoRectificativa "I") dated today that names its receipt (F2) and carries that receipt\'s day as FechaOperacion. (g) is a receipt of 25.95 (23.59 + 2.36) dated yesterday and never corrected, then a refund of all of it in one step, -25.95 (-23.59 - 2.36). (h) and (i) copy what Waitron files for a bill of ten 5.00 dishes and one of 20.00, with 60.00 paid in advance and 10.00 in cash, that is then brought below its advance; the advance\'s own receipt is not sent. Both begin with the final receipt of 10.00 (9.13 + 0.87) dated yesterday. (h) then sends -10.00 (-9.08 - 0.92): receipt and correction come to 0.00, with +0.05 base and -0.05 VAT left. (i) sends -10.00 (-9.09 - 0.91), then a correction whose own total is 0.00, -0.06 base and +0.06 VAT. (j) is (g) with the receipt dated the last day of last month, so that FechaOperacion and the issue date fall in different months. Each "result" line gives AEAT\'s state for that record, and its code and text when it gives them; each "finding" line at the end repeats them for one correction. Each "months" line says whether the lookup finds a refund, (g)\'s and (j)\'s, under the month of its FechaOperacion and, where the refund was issued in another month, under that month too; which months find it is a finding, but not being found under the month of FechaOperacion fails the run. AceptadoConErrores is a warning, not a pass: it fails the run, as Incorrecto does. If a record is answered anything but Correcto, the rest of its case is not sent, its lines say "not sent", and the next case begins. If the Madrid day changes within (g), (h) or (i), or the month within (j), or a request gets no readable answer, no more records are sent at all. Exit 0 only when every record is Correcto and its lookup, under the month of FechaOperacion where it carries one, finds it once, Correcto, with the hash sent, and every months lookup gets a clear answer. Test service only; results do not establish production behaviour.\n',
    );
    const { evidence, print } = await runStagedProbe(DIFFERENCE_DATE_2);
    for (const stage of ["caseGRefund", "caseJRefund"]) {
      const months = await lookupRefundMonths(client, consultaCabecera, evidence, stage);
      print(`${stage} months`, months);
      if (!months.clear) process.exitCode = 1;
    }
    return;
  }

  if (mode === "difference-date-2-lookup") {
    process.stdout.write(
      'AEAT difference-date-2-lookup: sends no record. It looks up the four records of cases (g) and (j) that an earlier difference-date-2 run sent, each under the month they were issued in and the month before. Each "lookup" line says which month returned that record and what AEAT\'s reply states: "not in the reply" means the reply has no such field. The two receipts were sent without FechaOperacion and the two refunds with it. AEAT\'s reply itself is printed for each record found. Whether FechaOperacion is there is a finding; a record found under neither month, or a lookup without a clear answer, exits 1. Test service only; results do not establish production behaviour.\n',
    );
    const identities = [
      nif,
      name,
      required("AEAT_TEST_SYSTEM_NIF"),
      required("AEAT_TEST_SYSTEM_NAME"),
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const print = (label, value) =>
      process.stdout.write(`AEAT ${mode} ${label}: ${outageFlagEvidenceJson(value, identities)}\n`);
    const clear = await lookUpDifferenceDate2(
      client,
      consultaCabecera,
      nif,
      differenceDate2Run(process.env),
      (stage, part, value) => {
        if (part === "lookup") print(`${stage} lookup`, value);
        else if (value.answer !== "not found") print(`${stage} ${part} reply`, lastRawReply);
      },
    );
    if (!clear) process.exitCode = 1;
    return;
  }

  if (mode === "second-cancellation") {
    process.stdout.write(
      'AEAT second-cancellation question: what does AEAT answer to a second cancellation (RegistroAnulacion) of one receipt, sent from another box? Two cases, eight records, one per request, all dated today; each box is its own installation with its own chain. (K) box 1 issues a receipt of 25.00 and cancels it, box 2 cancels the same receipt, then box 2 issues a receipt of 5.00 chained onto that second cancellation. (L) box 1 issues a receipt of 25.00, box 2 cancels it, box 1 cancels it too, then box 1 issues a receipt of 5.00 chained onto its own cancellation. The second cancellation is an ordinary one, without SinRegistroPrevio or RechazoPrevio. Its answer is the finding: a refusal does not fail the run, and the 5.00 is still sent. Read EstadoRegistro, CodigoErrorRegistro, DescripcionErrorRegistro and RegistroDuplicado in each "result" line. The run stops and exits 1 when a receipt of 25.00 or a first cancellation is not accepted, or an answer is unclear; it also exits 1 when a receipt of 5.00 is refused or a lookup does not find a receipt. The four receipts are looked up at the end. Test service only; results do not establish production behaviour.\n',
    );
    const parties = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
    };
    const print = (label, value) =>
      process.stdout.write(
        `AEAT ${mode} ${label}: ${outageFlagEvidenceJson(value, Object.values(parties))}\n`,
      );
    const evidence = await submitSecondCancellationProbe(
      client,
      cabecera,
      { ...parties, runId },
      (stage, { lines, ...answer }) => {
        const { box, says } = SECOND_CANCELLATION_STAGES[stage];
        print(`${stage} result`, { case: stage[4], box, record: says, ...answer, ...lines?.[0] });
        print(`${stage} exchange`, { request: lastRawRequest, reply: lastRawReply });
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      (stage, entry) => print(`${stage} lookup`, entry),
    );
    print("complete", evidence);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (refusedCases !== undefined) {
    process.stdout.write(
      mode === "resend-refused"
        ? 'AEAT resend-refused question: what does AEAT answer when an invoice record is sent again as a new record with Subsanacion=S and RechazoPrevio=X, and to a customer number it does not know? Four independent cases, eight records, one per request, all dated today; each case is its own installation with its own chain. (A) a receipt of 42.00; a correction of -42.00 with a deliberate fault, RechazoPrevio=S without Subsanacion, expected refused with 1161; another receipt of 42.00 chained behind it; then the correction again with S and X, unchanged except for the fault. (B) a receipt of 42.00, then the same receipt again with S and X though it was accepted: is it refused, and with which code? (C) a full invoice (F1) of 42.00 to a Spanish number: refused with 1109, 1110 or 1193, or accepted with 2001? (D) a full invoice of 42.00 to a German VAT number: 1121? The customer numbers in (C) and (D), 98765432M and DE987654328, are invented: the digits 98765432 with the check letter or digit they require. Whether anybody holds them was not looked up. A request that gets a web page or no answer is sent once more, the same record, after the service\'s normal wait; if that fails too, the rest of its case is not sent and the next case is. Both receipts and the correction are then looked up. Read EstadoRegistro, CodigoErrorRegistro, DescripcionErrorRegistro and RegistroDuplicado in each "result" line; the "exchange" line has AEAT\'s exact words. Exit 0 when every case got an answer, whatever it was; exit 1 when one got none. Test service only; results do not establish production behaviour.\n'
        : 'AEAT replace-refused question: after AEAT refuses a full invoice (F1) for its customer\'s number, does it accept an R4 by substitution (TipoRectificativa "S") that states the whole 42.00 to the right customer, replaces 0.00 + 0.00 (ImporteRectificacion) and names the refused invoice? Three independent cases, nine records, one per request, all dated today and all at 10%; each case is its own installation with its own chain. (A) a full invoice of 42.00 to an invented number, expected refused with 1239; then the R4 S of 42.00 to the configured customer. (B) a receipt (F2) of 42.00; its credit, an F2 of -42.00; a full invoice of 42.00 to the invented number, expected refused with 1239; then the same R4 S. (C) as (A), but the first R4 S goes to a second invented number, expected refused with 1239; then a second R4 S to the configured customer, naming the first R4. The invented numbers are 98765432M and 98765431G: eight digits with the check letter they require. Whether anybody holds them was not looked up. If a record before the last of its case is not answered as expected, accepted or refused, an "unexpected" line says so, the rest of its case is not sent, and the case does not answer its question; another refusal code than 1239 is still a refusal, so read it. A request that gets a web page or no answer is sent once more, the same record, after the service\'s normal wait; if that fails too, the rest of its case is not sent and the next case is. The receipt, its credit and the last R4 of each case are then looked up. Read EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro in each "result" line; the "exchange" line has AEAT\'s exact words. Exit 0 when every case reached its last R4 and got an answer to it, whatever it was; exit 1 otherwise. Test service only; results do not establish production behaviour.\n',
    );
    const parties = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
    };
    const print = (label, value) =>
      process.stdout.write(
        `AEAT ${mode} ${label}: ${outageFlagEvidenceJson(value, Object.values(parties))}\n`,
      );
    const evidence = await submitRefusedRecordProbe(
      REFUSED_RECORD_PROBES[mode],
      client,
      cabecera,
      { ...parties, runId },
      refusedCases,
      (stage, { says }, attempt, { lines, ...answer }) => {
        print(`${stage} result`, {
          case: stage[4],
          record: says,
          attempt,
          ...answer,
          ...lines?.[0],
        });
        print(`${stage} exchange`, { request: lastRawRequest, reply: lastRawReply });
      },
      (stage, entry) => print(`${stage} lookup`, entry),
      (stage, message) => print(`${stage} unexpected`, message),
    );
    print("complete", evidence);
    if (evidence.withoutAnswer.length > 0 || evidence.questionNotAnswered) process.exitCode = 1;
    return;
  }

  if (unchangedCases !== undefined) {
    process.stdout.write(
      "AEAT resend-unchanged question: (a) when AEAT refuses a record and the same record is sent again, byte for byte, is it judged afresh or answered as a duplicate (3000)? (b) What does AEAT answer to a record that arrives after its successors in the chain, and do they change? (c) Which code answers a record that names a wrong producer of the invoicing program, and is it the same the second time? (d) Is a right record refused when the heading misspells the business's name (4104)? (e) Are two chained records accepted in one sending when they carry different business names? Eight independent cases, seventeen records in twenty-one requests, each case its own installation and chain, every amount 42.00 at 10%. (A) four receipts chained in order; the second is dated tomorrow, expected refused with 1112, and is sent again unchanged at 00:11 Madrid time, when its date is no longer in the future. (B) a receipt and its correction (Subsanacion S), the correction sent first, expected refused with 3002; then the receipt, then the correction again. (C) the same with a cancellation. (D) a full invoice to an invented number, expected refused with 1239, twice. (E) four receipts chained in order, sent first, third, fourth, second. (F) a right receipt under a heading whose business name has two neighbouring letters swapped. (G) two chained receipts in one request under the right heading, the first with that misspelt name inside, the second with the right one. (H) a receipt whose invoicing program has an invented producer; sent again if refused. F, G and H are sent last, after (A) has ended. The invented number, for the customer and the producer, is 98765432M: eight digits with the check letter they require. Whether anybody holds it was not looked up. After each record, its case's invoices are looked up: holds names the record whose fingerprint AEAT returns. A request without a reply, or refused whole except in (F), is sent again after the service's normal wait, up to three times in all, five for the last of (A). PROVISIONAL lines, printed before the wait for midnight, repeat the answers so far. Read the RESULT line of each question; one that says NOT ANSWERED makes the run exit 1. Test service only; results do not establish production behaviour.\n",
    );
    const parties = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
    };
    const misspelt = ["f", "g"].some((each) => unchangedCases.includes(each))
      ? [misspeltName(name)]
      : [];
    const print = (label, value) => {
      const marked = JSON.parse(outageFlagEvidenceJson(value, misspelt, "[misspelt identity]"));
      const named = JSON.parse(outageFlagEvidenceJson(marked, Object.values(parties)));
      const shown = JSON.stringify(named, (key, each) =>
        typeof each === "string" && key !== "request"
          ? each.replace(SPANISH_TAX_NUMBER, "[NIF]")
          : each,
      );
      process.stdout.write(`AEAT ${mode} ${label}: ${shown}\n`);
    };
    const results = await submitUnchangedResendProbe(
      client,
      cabecera,
      { ...parties, runId },
      unchangedCases,
      {
        report: (stage, attempt, { lines, ...answer }) => {
          print(`${stage} result`, {
            case: stage[4],
            record: RESEND_UNCHANGED_STEPS[stage].says,
            attempt,
            ...answer,
            ...(lines?.length > 1 ? { lines } : lines?.[0]),
          });
          print(`${stage} exchange`, { request: lastRawRequest, reply: lastRawReply });
        },
        reportLookup: (stage, after, entry) => print(`${stage} lookup`, { after, ...entry }),
        reportNotSent: (stage, message) => print(`${stage} unexpected`, message),
        reportSoFar: (soFar) => {
          for (const { question, text } of soFar)
            print(`PROVISIONAL before midnight: ${question}`, text);
        },
        rawRequest: () => lastRawRequest,
        rawReply: () => lastRawReply,
      },
    );
    for (const { question, text } of results) print(`RESULT ${question}`, text);
    const notAnswered = results.filter(({ answered }) => !answered);
    print("complete", { notAnswered: notAnswered.map(({ question }) => question) });
    if (notAnswered.length > 0) process.exitCode = 1;
    return;
  }

  if (mode === "credit-then-full-invoice") {
    process.stdout.write(
      "AEAT credit-then-full-invoice expectation: cases (a) and (b) every record Correcto; cases (c), (d) and (e) reported only. Each case is its own installation and chain, one record per request. Case (a) is a receipt (F2) of 9.00 dated today, then a credit (F2 of -9.00) dated today, then a full invoice (F1) of 9.00 to the recipient dated today; case (b) is a receipt of 12.00 at 10% and 21% dated yesterday, then its credit dated today carrying FechaOperacion yesterday, then a full invoice dated today carrying FechaOperacion yesterday. In (a) and (b) the credit and the full invoice carry the same FechaHoraHusoGenRegistro, as Waitron writes them; the run stops before sending a full invoice whose shared time is over 200 seconds old, since AEAT allows 240 seconds. Case (c) is a credit dated today carrying FechaOperacion tomorrow, expected refused: its answer shows whether the test service reads FechaOperacion on these records. Case (d) is a full invoice like (b)'s, alone in its own chain, then an R4 S replacing it with the same figures, rectified 0.00 + 0.00; case (e) is a credit like (b)'s, alone in its own chain with no receipt before it, then an R5 S replacing it with the same negative figures, rectified 0.00 + 0.00. (d)'s and (e)'s originals are ordinary records, so if AEAT accepts them the replacements show its answer to an R4 S or R5 S at 0.00 replacing an accepted record, not a refused one: read their EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. Exit 0 only when every record of (a) and (b) is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup of (c), (d) and (e) gets a readable answer; any other result exits 1 for the owner to read: for an (a) or (b) record Incorrecto, read its CodigoErrorRegistro. Test service only; results do not establish production behaviour.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitCreditThenFullInvoiceProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT credit-then-full-invoice ${stage} result: ${outageFlagEvidenceJson(creditThenFullInvoiceSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT credit-then-full-invoice ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT credit-then-full-invoice ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT credit-then-full-invoice complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!creditThenFullInvoicePassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "refused-credit-replacement") {
    process.stdout.write(
      'AEAT refused-credit-replacement expectation: in cases (a) and (b) the receipt Correcto and its credit Incorrecto with 1112; the replacement and the full invoice reported only. Each case is its own installation and chain, one record per request. Case (a) is a receipt (F2) of 9.00 at 10% dated today, then its credit (F2 of -9.00) dated tomorrow, then an R5 "S" dated today replacing the credit with the same negative figures, rectified 0.00 + 0.00 and naming the credit\'s number and date, then a full invoice (F1) of 9.00 to the recipient dated today; case (b) is a receipt of 12.00 at 10% and 21% dated yesterday, then its credit dated tomorrow, the R5 "S" and the full invoice dated today, all three carrying FechaOperacion yesterday. The credits are dated tomorrow so AEAT refuses them as dated in the future, as a box whose clock ran ahead would see; the R5 "S" asks whether AEAT accepts a negative replacement for a refused credit, and the full invoice whether it accepts the full invoice after it. The full invoice follows the R5 "S" in its chain, not the credit as Waitron chains it, so its answer is for that order. Read their EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro: an accepted or refused replacement is the result, not a failure. Exit 0 only when each receipt is Correcto and its lookup finds it once, Correcto, with the hash sent, each credit is Incorrecto with 1112 and its lookup finds nothing, and every request and lookup gets a readable answer. A receipt or credit answered otherwise stops its case and the run exits 1; a credit answered otherwise means its case did not test a refused credit\'s replacement. If the Madrid day changes within a case, or a request gets no readable answer, no more records are sent at all. Test service only; results do not establish production behaviour.\n',
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitRefusedCreditReplacementProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT refused-credit-replacement ${stage} result: ${outageFlagEvidenceJson(refusedCreditReplacementSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT refused-credit-replacement ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT refused-credit-replacement ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    for (const stage of ["caseACredit", "caseBCredit"]) {
      if (evidence[stage]?.line !== undefined && evidence[stage].matchesExpectation !== true) {
        process.stdout.write(
          `AEAT refused-credit-replacement case (${stage[4].toLowerCase()}) did not test what it is for: its credit was not answered Incorrecto with 1112\n`,
        );
      }
    }
    process.stdout.write(
      `AEAT refused-credit-replacement complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!refusedCreditReplacementPassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "refused-reissue-repair") {
    process.stdout.write(
      'AEAT refused-reissue-repair expectation: in cases (a) and (b) the receipt Correcto, its credit and the full invoice Incorrecto with 1112, then the full invoice\'s replacement (R4 "S") and the credit\'s replacement (R5 "S") Correcto. Each case is its own installation and chain, in the order receipt, credit, full invoice, R4 "S", R5 "S", each record chained to the one before it; the credit and the full invoice go in one request, every other record in a request of its own. Case (a) is a receipt (F2) of 9.00 at 10% dated today; then its credit (F2 of -9.00) and a full invoice (F1) of 9.00 to the recipient, both dated tomorrow; then an R4 "S" dated today replacing the full invoice with the same figures to the same recipient, rectified 0.00 + 0.00 and naming the full invoice\'s number and date; then an R5 "S" dated today replacing the credit with its same negative figures, rectified 0.00 + 0.00 and naming the credit\'s number and date. Case (b) is the same from a receipt of 12.00 at 10% and 21% dated yesterday, with the credit, the full invoice and both replacements carrying FechaOperacion yesterday. The credit and the full invoice are dated tomorrow so AEAT refuses them as dated in the future, as a box whose clock ran ahead would see; the replacements ask whether AEAT accepts the fix Waitron plans for that. Exit 0 only when, in both cases, the receipt, the R4 "S" and the R5 "S" are each Correcto and their lookups find each once, Correcto, with the hash sent, the credit and the full invoice are each Incorrecto with 1112 and their lookups find nothing, and every request and lookup gets a readable answer. A receipt, credit or full invoice answered otherwise stops its case and the run exits 1; a credit or full invoice answered otherwise means its case did not test what it is for. Waitron\'s planned fix offers the credit\'s replacement only once AEAT holds the full invoice, answered Correcto or AceptadoConErrores: so an R4 "S" answered AceptadoConErrores still lets its case send the R5 "S", and the run exits 1; an R4 "S" answered any other way stops its case before the R5 "S", and the run exits 1. For an R4 "S" or an R5 "S" answered otherwise, read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro. If the Madrid day changes within a case, or a request gets no readable answer (a reply whose TiempoEsperaEnvio is missing or not a whole number of seconds from 0 to 9999 counts as unreadable), no more records are sent at all. Test service only; results do not establish production behaviour.\n',
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitRefusedReissueRepairProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT refused-reissue-repair ${stage} result: ${outageFlagEvidenceJson(refusedReissueRepairSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT refused-reissue-repair ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT refused-reissue-repair ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    for (const letter of ["A", "B"]) {
      const refused = [`case${letter}Credit`, `case${letter}Invoice`].filter(
        (stage) =>
          evidence[stage]?.line !== undefined && evidence[stage].matchesExpectation !== true,
      );
      if (refused.length > 0) {
        process.stdout.write(
          `AEAT refused-reissue-repair case (${letter.toLowerCase()}) did not test what it is for: its ${refused.map((stage) => (stage.endsWith("Credit") ? "credit" : "full invoice")).join(" and ")} ${refused.length === 1 ? "was" : "were"} not answered Incorrecto with 1112\n`,
        );
      }
      const replacement = evidence[`case${letter}InvoiceReplacement`];
      if (
        replacement?.line !== undefined &&
        replacement.matchesExpectation !== true &&
        evidence[`case${letter}CreditReplacement`]?.notSent !== undefined
      ) {
        process.stdout.write(
          `AEAT refused-reissue-repair case (${letter.toLowerCase()}) stopped before the credit's replacement: AEAT answered the full invoice's replacement (R4 "S") ${replacement.line.EstadoRegistro}${replacement.line.CodigoErrorRegistro === undefined ? "" : ` with ${replacement.line.CodigoErrorRegistro}`}\n`,
        );
      }
    }
    process.stdout.write(
      `AEAT refused-reissue-repair complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (!refusedReissueRepairPassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "canje") {
    process.stdout.write(
      "AEAT canje expectation: cases (a) and (b) every record Correcto; case (c) reported only. Case (a) is a receipt (F2) dated today then the full invoice replacing it (F3) dated today; case (b) is a receipt dated yesterday then its F3 dated today carrying FechaOperacion, the receipt's date; case (c) is an F3 naming a receipt never sent, alone in its chain: read its EstadoRegistro, CodigoErrorRegistro and DescripcionErrorRegistro; an Incorrecto or AceptadoConErrores whose description is about the replaced invoice suggests the test service checks that the receipt exists; a Correcto, that it did not object to a missing one at filing. Exit 0 only when every record of (a) and (b) is Correcto and its lookup finds it once, Correcto, with the hash sent, and every request and lookup, case (c)'s included, gets a readable answer; any other result exits 1 for the owner to read: for an (a) or (b) record Incorrecto, read its CodigoErrorRegistro. Test service only; results do not establish production behaviour.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitCanjeProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (request, entries) => {
        for (const [stage, entry] of entries) {
          process.stdout.write(
            `AEAT canje ${stage} result: ${outageFlagEvidenceJson(canjeSummary(stage, entry), identities)}\n`,
          );
        }
        process.stdout.write(
          `AEAT canje ${request.stages.join("+")}: ${outageFlagEvidenceJson(request, identities)}\n`,
        );
      },
      reportConsulta: (stage, entry) => {
        process.stdout.write(
          `AEAT canje ${stage} consulta: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(`AEAT canje complete: ${outageFlagEvidenceJson(evidence, identities)}\n`);
    if (!canjePassed(evidence)) process.exitCode = 1;
    return;
  }

  if (mode === "advance-rest") {
    process.stdout.write(
      "AEAT advance-rest expectation: every rest record (cases 1-4) Correcto means the feature may land; any rest record Incorrecto while the positive-lines control (case 5) is Correcto means stop for the owner; case 4's control Incorrecto means stop at once, whatever the rest records show; any other result exits 1 for the owner to read. Test service only; results do not establish production behaviour.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitAdvanceRestProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (stage, entry) => {
        process.stdout.write(
          `AEAT advance-rest ${stage} result: ${outageFlagEvidenceJson(advanceRestSummary(stage, entry), identities)}\n`,
        );
        process.stdout.write(
          `AEAT advance-rest ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        );
      },
    });
    process.stdout.write(
      `AEAT advance-rest complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (
      evidence.incomplete ||
      Object.values(evidence).some((entry) => entry && entry.matchesExpectation === false)
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (mode === "final-cent-correction") {
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitFinalCentCorrectionProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (stage, entry) =>
        process.stdout.write(
          `AEAT final-cent-correction ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        ),
    });
    process.stdout.write(
      `AEAT final-cent-correction complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "double-correction") {
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitDoubleCorrectionProbe(client, cabecera, probeOptions, {
      rawExchange: () => ({ request: lastRawRequest, reply: lastRawReply }),
      clearRawExchange: () => {
        lastRawRequest = undefined;
        lastRawReply = undefined;
      },
      report: (stage, entry) =>
        process.stdout.write(
          `AEAT double-correction ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        ),
    });
    process.stdout.write(
      `AEAT double-correction complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "four-behaviours") {
    process.stdout.write(
      "AEAT four-behaviours expectation: original and cancellation Correcto; identical cancellation retry duplicate 3000/Anulada; zero F2 and valid-hash control Correcto; corrupted fingerprint AceptadoConErrores/2000. Cancellation replies expected to name the cancelled invoice. Test service only; no production inference or Waitron policy change.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitFourBehaviourProbe(client, cabecera, probeOptions, {
      rawReply: () => lastRawReply,
      clearRawReply: () => {
        lastRawReply = undefined;
      },
      report: (stage, entry) =>
        process.stdout.write(
          `AEAT four-behaviours ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        ),
    });
    process.stdout.write(
      `AEAT four-behaviours complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (
      evidence.incomplete ||
      Object.values(evidence).some((entry) => entry?.matchesExpectation === false)
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (mode === "outage-flag") {
    process.stdout.write(
      "AEAT outage-flag expectation: fresh flagged alta, fresh unflagged control and fresh flagged cancellation Correcto; six-minute-held flagged alta AceptadoConErrores with code 2004. Test service only; results do not establish production behaviour.\n",
    );
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId,
    };
    const identities = [
      nif,
      name,
      probeOptions.systemNif,
      probeOptions.systemName,
      recipient.NIF,
      recipient.NombreRazon,
    ];
    const evidence = await submitOutageFlagProbe(client, cabecera, probeOptions, {
      rawReply: () => lastRawReply,
      report: (stage, entry) =>
        process.stdout.write(
          `AEAT outage-flag ${stage}: ${outageFlagEvidenceJson(entry, identities)}\n`,
        ),
    });
    process.stdout.write(
      `AEAT outage-flag complete: ${outageFlagEvidenceJson(evidence, identities)}\n`,
    );
    if (
      evidence.incomplete ||
      Object.values(evidence).some((entry) => entry && entry.matchesExpectation === false)
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (mode === "conflict-successors" || mode === "held-cancellation-successors") {
    const options = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    };
    const buildRecords =
      mode === "conflict-successors"
        ? buildConflictSuccessorProbeRecords
        : buildHeldCancellationSuccessorProbeRecords;
    const records = buildRecords(options);
    const prepareChain = (kind, stage) => {
      prepareSuccessorProbeChain(records, kind, buildRecords, options, new Date(), stage);
      process.stdout.write(
        `AEAT ${mode} ${kind} plan: ${JSON.stringify(
          Object.fromEntries(
            [[kind, records[kind]]].map(([kind, entries]) => [
              kind,
              Object.fromEntries(
                Object.entries(entries).map(([position, record]) => [
                  position,
                  {
                    NumSerieFactura: recordSerial(record),
                    Huella: record.Huella,
                    FechaExpedicionFactura: successorRecordKey(record).FechaExpedicionFactura,
                    NumeroInstalacion: record.SistemaInformatico.NumeroInstalacion,
                    RegistroAnterior: record.Encadenamiento.RegistroAnterior && {
                      NumSerieFactura: record.Encadenamiento.RegistroAnterior.NumSerieFactura,
                      Huella: record.Encadenamiento.RegistroAnterior.Huella,
                    },
                  },
                ]),
              ),
            ]),
          ),
        )}\n`,
      );
    };
    const submit =
      mode === "conflict-successors"
        ? submitConflictSuccessorProbe
        : submitHeldCancellationSuccessorProbe;
    const evidence = await submit(
      client,
      cabecera,
      records,
      (stage, entry) => process.stdout.write(`AEAT ${mode} ${stage}: ${JSON.stringify(entry)}\n`),
      waitForNextSubmission,
      prepareChain,
    );
    process.stdout.write(`AEAT ${mode} complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "rejected-invoice-credit") {
    const records = buildRejectedInvoiceCreditProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT rejected-invoice credit plan: ${JSON.stringify({
        controlOriginal: records.control.original.IDFactura.NumSerieFactura,
        controlCredit: records.control.credit.IDFactura.NumSerieFactura,
        rejectedOriginal: records.rejected.original.IDFactura.NumSerieFactura,
        rejectedCredit: records.rejected.credit.IDFactura.NumSerieFactura,
        rejectedHash: records.rejected.original.Huella,
        creditPreviousHash: records.rejected.credit.Encadenamiento.RegistroAnterior.Huella,
      })}\n`,
    );
    const evidence = await submitRejectedInvoiceCreditProbe(
      client,
      cabecera,
      records,
      (stage, entry) =>
        process.stdout.write(`AEAT rejected-invoice credit ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT rejected-invoice credit complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "registered-name-mismatch") {
    const records = buildRegisteredNameMismatchProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT registered-name plan: ${JSON.stringify({
        control: records.control.IDFactura.NumSerieFactura,
        mismatch: records.mismatch.IDFactura.NumSerieFactura,
        mismatchName: records.mismatch.NombreRazonEmisor,
      })}\n`,
    );
    const evidence = await submitRegisteredNameMismatchProbe(
      client,
      cabecera,
      records,
      (stage, entry) =>
        process.stdout.write(`AEAT registered-name ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT registered-name complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "fresh-installation") {
    const records = buildFreshInstallationProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT fresh-installation plan: ${JSON.stringify({
        existing: records.existing.IDFactura.NumSerieFactura,
        fresh: records.fresh.IDFactura.NumSerieFactura,
        softwareId: records.fresh.SistemaInformatico.IdSistemaInformatico,
        existingInstallation: records.existing.SistemaInformatico.NumeroInstalacion,
        freshInstallation: records.fresh.SistemaInformatico.NumeroInstalacion,
      })}\n`,
    );
    const evidence = await submitFreshInstallationProbe(client, cabecera, records, (stage, entry) =>
      process.stdout.write(`AEAT fresh-installation ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT fresh-installation complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "changed-duplicate") {
    const records = buildChangedDuplicateProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT changed-duplicate plan: ${JSON.stringify({
        control: records.control.IDFactura.NumSerieFactura,
        original: records.original.IDFactura.NumSerieFactura,
        originalHash: records.original.Huella,
        changedHash: records.changed.Huella,
        originalTotal: records.original.ImporteTotal,
        changedTotal: records.changed.ImporteTotal,
      })}\n`,
    );
    const evidence = await submitChangedDuplicateProbe(client, cabecera, records, (stage, entry) =>
      process.stdout.write(`AEAT changed-duplicate ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT changed-duplicate complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "cancellation-comparison") {
    const records = buildAbsentOriginalCancellationProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT cancellation comparison plan: ${JSON.stringify({
        ordinary: records.ordinary.alta.IDFactura.NumSerieFactura,
        absent: records.absent.cancellation.IDFactura.NumSerieFacturaAnulada,
        absentSinRegistroPrevio: records.absent.cancellation.SinRegistroPrevio,
      })}\n`,
    );
    const evidence = await submitCancellationComparisonProbe(
      client,
      cabecera,
      records,
      (stage, entry) =>
        process.stdout.write(`AEAT cancellation comparison ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT cancellation comparison complete: ${JSON.stringify(evidence)}\n`);
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "reply-order") {
    const envios = REPLY_ORDER_PLAN.map(([size, refusedAt]) =>
      buildReplyOrderProbeRecords(
        {
          nif,
          name,
          systemNif: required("AEAT_TEST_SYSTEM_NIF"),
          systemName: required("AEAT_TEST_SYSTEM_NAME"),
          recipientNif: recipient.NIF,
          recipientName: recipient.NombreRazon,
          now,
          runId,
        },
        size,
        { refusedAt },
      ),
    );
    process.stdout.write(
      `AEAT reply-order plan: ${JSON.stringify(
        envios.map((records) => ({
          size: records.length,
          first: records[0].IDFactura.NumSerieFactura,
          refusedAtPosition:
            records.findIndex((record) => record.RechazoPrevio === "S") + 1 || null,
          issueDates:
            records.length <= 5
              ? records.map((r) => r.IDFactura.FechaExpedicionFactura)
              : undefined,
          generated:
            records.length <= 5 ? records.map((r) => r.FechaHoraHusoGenRegistro) : undefined,
        })),
      )}\n`,
    );
    const evidence = await submitReplyOrderProbe(
      client,
      cabecera,
      envios,
      () => lastRawReply,
      (stage, entry) =>
        process.stdout.write(`AEAT reply-order ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(
      `AEAT reply-order complete: ${JSON.stringify({
        incomplete: evidence.incomplete,
        anyDifferent: evidence.anyDifferent,
        sizes: evidence.envios.map(({ size, sameOrder, answeredEach }) => ({
          size,
          sameOrder,
          answeredEach,
        })),
      })}\n`,
    );
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (
    mode === "rejected-predecessor" ||
    mode === "rejected-predecessor-large" ||
    mode === "rejected-predecessor-later"
  ) {
    const count = mode === "rejected-predecessor-large" ? 1000 : 3;
    const batches = buildRejectedPredecessorProbeRecords(
      {
        nif,
        name,
        systemNif: required("AEAT_TEST_SYSTEM_NIF"),
        systemName: required("AEAT_TEST_SYSTEM_NAME"),
        recipientNif: recipient.NIF,
        recipientName: recipient.NombreRazon,
        now,
        runId,
      },
      count,
    );
    process.stdout.write(
      `AEAT rejected-predecessor plan: ${JSON.stringify({
        count,
        controlFirst: batches.control[0].IDFactura.NumSerieFactura,
        rejectedFirst: batches.rejected[0].IDFactura.NumSerieFactura,
        rejectedFirstHash: batches.rejected[0].Huella,
        firstSuccessorPreviousHash: batches.rejected[1].Encadenamiento.RegistroAnterior.Huella,
      })}\n`,
    );
    const submitProbe =
      mode === "rejected-predecessor-later"
        ? submitRejectedPredecessorLaterBatchProbe
        : submitRejectedPredecessorProbe;
    const evidence = await submitProbe(client, cabecera, batches, (stage, entry) =>
      process.stdout.write(`AEAT ${mode} ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(
      `AEAT rejected-predecessor complete: ${JSON.stringify({
        incomplete: evidence.incomplete,
        count,
      })}\n`,
    );
    if (evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "first-record") {
    const probeOptions = {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    };
    const records = buildFirstRecordProbeRecords(probeOptions);
    const summarize = (record) => ({
      NumSerieFactura: record.IDFactura.NumSerieFactura,
      Huella: record.Huella,
      IdSistemaInformatico: record.SistemaInformatico.IdSistemaInformatico,
      NumeroInstalacion: record.SistemaInformatico.NumeroInstalacion,
      FechaHoraHusoGenRegistro: record.FechaHoraHusoGenRegistro,
      PrimerRegistro: record.Encadenamiento.PrimerRegistro,
      RegistroAnterior: record.Encadenamiento.RegistroAnterior?.NumSerieFactura,
      Subsanacion: record.Subsanacion,
      RechazoPrevio: record.RechazoPrevio,
    });
    process.stdout.write(
      `AEAT first-record plan: ${JSON.stringify({
        repeated: Object.fromEntries(
          Object.entries(records.repeated).map(([key, record]) => [key, summarize(record)]),
        ),
        chained: Object.fromEntries(
          Object.entries(records.chained).map(([key, record]) => [key, summarize(record)]),
        ),
      })}\n`,
    );
    const refreshCorrection = () => {
      const correction = buildFirstRecordProbeRecords({
        ...probeOptions,
        generatedAt: new Date(),
      }).correction;
      process.stdout.write(
        "AEAT first-record correction plan: " +
          JSON.stringify(
            Object.fromEntries(
              Object.entries(correction).map(([key, record]) => [key, summarize(record)]),
            ),
          ) +
          "\n",
      );
      return correction;
    };
    const refreshFinalCorrection = (record) => {
      const corrected = refreshProbeRecordGeneration(record, new Date());
      process.stdout.write(
        "AEAT first-record final correction plan: " + JSON.stringify(summarize(corrected)) + "\n",
      );
      return corrected;
    };
    const evidence = await submitFirstRecordProbe(
      client,
      cabecera,
      consultaCabecera,
      records,
      year,
      month,
      (stage, entry) =>
        process.stdout.write(`AEAT first-record ${stage}: ${JSON.stringify(entry)}\n`),
      waitForNextSubmission,
      refreshCorrection,
      refreshFinalCorrection,
    );
    process.stdout.write(`AEAT first-record response: ${JSON.stringify(evidence)}\n`);
    if (evidence.stoppedAfter || evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "state-transitions") {
    const records = buildStateTransitionProbeRecords({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    process.stdout.write(
      `AEAT state-transition plan: ${JSON.stringify({
        accepted: {
          NumSerieFactura: records.accepted.IDFactura.NumSerieFactura,
          Huella: records.accepted.Huella,
        },
        rejected: {
          NumSerieFactura: records.rejected.IDFactura.NumSerieFactura,
          Huella: records.rejected.Huella,
          RechazoPrevio: records.rejected.RechazoPrevio,
        },
        correction: {
          NumSerieFactura: records.correction.IDFactura.NumSerieFactura,
          Huella: records.correction.Huella,
          Subsanacion: records.correction.Subsanacion,
          RechazoPrevio: records.correction.RechazoPrevio,
        },
      })}\n`,
    );
    const evidence = await submitStateTransitionProbe(
      client,
      cabecera,
      consultaCabecera,
      records,
      year,
      month,
      (stage, entry) =>
        process.stdout.write(`AEAT state-transition ${stage}: ${JSON.stringify(entry)}\n`),
    );
    process.stdout.write(`AEAT state-transition response: ${JSON.stringify(evidence)}\n`);
    if (evidence.stoppedAfter || evidence.incomplete) process.exitCode = 1;
    return;
  }

  if (mode === "text-trim" || mode === "long-reference") {
    const long = mode === "long-reference";
    const probes = buildTextTrimProbeRecords(
      {
        nif,
        name,
        systemNif: required("AEAT_TEST_SYSTEM_NIF"),
        systemName: required("AEAT_TEST_SYSTEM_NAME"),
        recipientNif: recipient.NIF,
        recipientName: recipient.NombreRazon,
        now,
        runId,
      },
      long ? [["LONG", `${randomUUID()}/${randomUUID().slice(15)}`]] : undefined,
    );
    const evidence = await submitTextTrimProbe(
      client,
      cabecera,
      consultaCabecera,
      probes,
      year,
      month,
      mode,
      long
        ? (error) => ({
            registros: [],
            unanswered: error.message.replace(/\b[A-Z0-9]{9}\b/g, "[NIF]"),
          })
        : undefined,
    );
    process.stdout.write(`AEAT ${mode} response: ${JSON.stringify(evidence)}\n`);
    if (long) {
      const verdict = longReferenceVerdict(evidence[0]);
      process.stdout.write(`AEAT long-reference verdict: ${JSON.stringify(verdict)}\n`);
      if (!verdict.passed) process.exitCode = 1;
    }
    return;
  }

  if (mode === "mixed-regime-consult") {
    const excludedRegime = process.env.AEAT_TEST_EXCLUDED_REGIME ?? "03";
    const evidence = await consultStoredMixedRegimeProbe(client, {
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      runId: required("AEAT_TEST_EXISTING_RUN_ID"),
      issueDate: required("AEAT_TEST_EXISTING_ISSUE_DATE"),
      excludedRegime,
      legacyPrefix: process.env.AEAT_TEST_LEGACY_MIXED_PREFIX === "true",
    });
    process.stdout.write(`AEAT stored mixed-regime record: ${JSON.stringify(evidence)}\n`);
    assertStoredMixedRegimeEvidence(evidence);
    return;
  }

  if (mode === "mixed-regime") {
    const excludedRegime = process.env.AEAT_TEST_EXCLUDED_REGIME ?? "03";
    const record = buildMixedRegimeTestRecord({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
      excludedRegime,
    });
    const evidence = await submitMixedRegimeProbe(client, cabecera, record);
    process.stdout.write(
      `Mixed-regime probe ${excludedRegime}: CuotaTotal and ImporteTotal differ by more than 10.00 under all-line and regime-01-only scopes.\n`,
    );
    process.stdout.write(`AEAT mixed-regime response: ${JSON.stringify(evidence)}\n`);
    return;
  }

  if (mode === "decimal-variant") {
    const record = buildDecimalVariantTestRecord({
      nif,
      name,
      systemNif: required("AEAT_TEST_SYSTEM_NIF"),
      systemName: required("AEAT_TEST_SYSTEM_NAME"),
      recipientNif: recipient.NIF,
      recipientName: recipient.NombreRazon,
      now,
      runId,
    });
    const evidence = await submitDecimalVariantProbe(
      client,
      cabecera,
      consultaCabecera,
      record,
      year,
      month,
    );
    process.stdout.write(`AEAT decimal-variant response: ${JSON.stringify(evidence)}\n`);
    return;
  }

  const record = buildTestRecord({
    nif,
    name,
    systemNif: required("AEAT_TEST_SYSTEM_NIF"),
    systemName: required("AEAT_TEST_SYSTEM_NAME"),
    recipientNif: recipient.NIF,
    recipientName: recipient.NombreRazon,
    now,
    runId,
  });
  assertValid(record);
  const submitted = await withLiveStage("alta submission", () =>
    client.submit(cabecera, [{ RegistroAlta: record }]),
  );
  assertSubmission(submitted, record);
  const consulted = await withLiveStage("minimal issuer consulta", () =>
    client.consultar(consultaCabecera, minimalIssuerConsultaFilter(record, year, month)),
  );
  assertConsultation(consulted);
  assertStoredRecordAt("minimal issuer consulta", consulted, record);

  const filtered = await withLiveStage("issuer exact-date and counterparty consulta", () =>
    client.consultar(consultaCabecera, issuerFilteredConsultaFilter(record, year, month)),
  );
  assertConsultation(filtered);
  assertStoredRecordAt("issuer exact-date and counterparty consulta", filtered, record);

  const asRepresentative = await withLiveStage("representative consulta", () =>
    client.consultar(consultaRepresentante, {
      Ejercicio: year,
      Periodo: month,
      NumSerieFactura: record.IDFactura.NumSerieFactura,
    }),
  );
  assertConsultation(asRepresentative);
  process.stdout.write(`${describeRepresentativeConsulta(asRepresentative, record)}\n`);

  const expanded = await withLiveStage("expanded issuer consulta", () =>
    client.consultar(consultaCabecera, expandedIssuerConsultaFilter(record, year, month)),
  );
  assertConsultation(expanded);
  assertExpandedStoredRecord(expanded, record);

  const asRecipient = await withLiveStage("recipient consulta", () =>
    client.consultar(consultaDestinatario, {
      Ejercicio: year,
      Periodo: month,
      NumSerieFactura: record.IDFactura.NumSerieFactura,
      Contraparte: cabecera.ObligadoEmision,
      FechaExpedicionFactura: record.IDFactura.FechaExpedicionFactura,
      DatosAdicionalesRespuesta: {
        MostrarNombreRazonEmisor: "S",
        MostrarSistemaInformatico: "N",
      },
    }),
  );
  assertConsultation(asRecipient);
  process.stdout.write(`${describeRecipientConsulta(asRecipient, record)}\n`);

  const afterCursor = await withLiveStage("cursor pagination consulta", () =>
    client.consultar(consultaCabecera, {
      Ejercicio: year,
      Periodo: month,
      NumSerieFactura: record.IDFactura.NumSerieFactura,
      ClavePaginacion: record.IDFactura,
    }),
  );
  assertPaginationAdvanced(afterCursor, record);

  await withLiveStage("QR lookup", () => checkQrLookup(record));

  await waitForNextSubmission(submitted.TiempoEsperaEnvio);
  const cancellation = buildTestCancellation({ record, issuedAt: now, now: new Date() });
  assertValid(cancellation);
  const cancelled = await withLiveStage("anulación submission", () =>
    client.submit(cabecera, [{ RegistroAnulacion: cancellation }]),
  );
  assertSubmission(cancelled, cancellation, "anulación");
  const afterCancellation = await withLiveStage("final cancelled-record consulta", () =>
    client.consultar(consultaCabecera, {
      Ejercicio: year,
      Periodo: month,
      NumSerieFactura: record.IDFactura.NumSerieFactura,
      FechaExpedicionFactura: record.IDFactura.FechaExpedicionFactura,
    }),
  );
  assertConsultation(afterCancellation);
  assertStoredRecordAt(
    "final cancelled-record consulta",
    afterCancellation,
    cancellation,
    "Anulado",
  );
  process.stdout.write(
    "AEAT preproduction alta, all consulta filters, representative and recipient consultas, pagination, QR lookup, anulación, and final consulta succeeded; stored cancellation hash matches.\n",
  );
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) ===
    fileURLToPath(new URL(process.argv[1], `file://${process.cwd()}/`))
) {
  try {
    await main();
  } catch (error) {
    const details =
      error instanceof Error ? error.message.replace(/\b[A-Z0-9]{9}\b/g, "[NIF]") : String(error);
    process.stderr.write(`AEAT preproduction check failed: ${details}\n`);
    process.exitCode = 1;
  }
}

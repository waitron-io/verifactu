import { describe, expect, it } from "vitest";
import { createFakeAeat, keyOf } from "./fake-aeat.js";
import { createClient } from "../client.js";
import { parseRespuestaSuministro, resolveEstadoEfectivo } from "../xml/parse-suministro.js";
import type { IDFactura, RegistroAlta, RegistroAnulacion } from "../types.js";
import { serializeConsulta, serializeEnvio } from "../xml/serialize.js";
import { parseEnvio } from "../xml/parse-request.js";
import { withoutNif } from "../../test/fixtures.js";

const cabecera = { ObligadoEmision: { NombreRazon: "Waitron SL", NIF: "89890001K" } };

const SISTEMA = {
  NombreRazon: "Waitron SL",
  NIF: "89890001K",
  NombreSistemaInformatico: "Waitron POS",
  IdSistemaInformatico: "77",
  Version: "0.0.0",
  NumeroInstalacion: "1",
  TipoUsoPosibleSoloVerifactu: "S" as const,
  TipoUsoPosibleMultiOT: "S" as const,
  IndicadorMultiplesOT: "N" as const,
};

function altaFixture(numSerie: string, fecha = "20-07-2026", refExterna?: string): RegistroAlta {
  return {
    IDVersion: "1.0",
    IDFactura: {
      IDEmisorFactura: "89890001K",
      NumSerieFactura: numSerie,
      FechaExpedicionFactura: fecha,
    },
    ...(refExterna !== undefined ? { RefExterna: refExterna } : {}),
    NombreRazonEmisor: "Waitron SL",
    TipoFactura: "F2",
    DescripcionOperacion: "Venta",
    Desglose: [
      {
        CalificacionOperacion: "S1",
        TipoImpositivo: "21",
        BaseImponibleOimporteNoSujeto: "100.00",
        CuotaRepercutida: "21.00",
      },
    ],
    CuotaTotal: "21.00",
    ImporteTotal: "121.00",
    Encadenamiento: { PrimerRegistro: "S" },
    SistemaInformatico: SISTEMA,
    FechaHoraHusoGenRegistro: "2026-07-20T19:20:30+02:00",
    TipoHuella: "01",
    Huella: "H-" + numSerie,
  };
}

// A RegistroAnulacion's own IDFactura identifies the SAME invoice its alta did, just spelled with
// the ...Anulada field names — this fixture cancels whatever alta was filed under `numSerie`.
function anulacionFixture(
  numSerie: string,
  fecha = "20-07-2026",
  refExterna?: string,
): RegistroAnulacion {
  return {
    IDVersion: "1.0",
    IDFactura: {
      IDEmisorFacturaAnulada: "89890001K",
      NumSerieFacturaAnulada: numSerie,
      FechaExpedicionFacturaAnulada: fecha,
    },
    ...(refExterna !== undefined ? { RefExterna: refExterna } : {}),
    Encadenamiento: {
      RegistroAnterior: {
        IDEmisorFactura: "89890001K",
        NumSerieFactura: numSerie,
        FechaExpedicionFactura: fecha,
        Huella: "H-" + numSerie,
      },
    },
    SistemaInformatico: SISTEMA,
    FechaHoraHusoGenRegistro: "2026-07-20T19:25:00+02:00",
    TipoHuella: "01",
    Huella: "H-ANUL-" + numSerie,
  };
}

describe("fake AEAT — submit", () => {
  it("stores a repeated first-record claim as 2007 under the same issuer and software system", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const first = altaFixture("A/FIRST-1");
    const repeated = altaFixture("A/FIRST-2");

    expect((await client.submit(cabecera, [{ RegistroAlta: first }])).EstadoEnvio).toBe("Correcto");
    const response = await client.submit(cabecera, [{ RegistroAlta: repeated }]);

    expect(response.EstadoEnvio).toBe("ParcialmenteCorrecto");
    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "AceptadoConErrores",
      CodigoErrorRegistro: 2007,
      DescripcionErrorRegistro:
        "No debe informarse como primer registro, existen facturas emitidas con el obligado emisión y el sistema informático actual.",
    });
    const consulted = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/FIRST-2",
    });
    expect(consulted.registros[0]).toMatchObject({
      EstadoRegistro: "AceptadoConErrores",
      CodigoErrorRegistro: 2007,
      DatosRegistroFacturacion: { Huella: repeated.Huella },
    });

    const otherSystem = {
      ...altaFixture("A/FIRST-OTHER"),
      SistemaInformatico: { ...SISTEMA, IdSistemaInformatico: "78", NumeroInstalacion: "2" },
    };
    expect((await client.submit(cabecera, [{ RegistroAlta: otherSystem }])).EstadoEnvio).toBe(
      "Correcto",
    );

    const otherIssuer = {
      ...altaFixture("A/FIRST-OTHER-ISSUER"),
      IDFactura: {
        ...first.IDFactura,
        IDEmisorFactura: "11111111H",
        NumSerieFactura: "A/FIRST-OTHER-ISSUER",
      },
      NombreRazonEmisor: "Other SL",
    };
    const otherHeader = { ObligadoEmision: { NombreRazon: "Other SL", NIF: "11111111H" } };
    expect((await client.submit(otherHeader, [{ RegistroAlta: otherIssuer }])).EstadoEnvio).toBe(
      "Correcto",
    );
  });

  it("accepts a correctly chained second alta and its rejected-alta correction", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const first = altaFixture("A/CHAIN-1");
    const predecessor = {
      IDEmisorFactura: first.IDFactura.IDEmisorFactura,
      NumSerieFactura: first.IDFactura.NumSerieFactura,
      FechaExpedicionFactura: first.IDFactura.FechaExpedicionFactura,
      Huella: first.Huella,
    };
    const chained = {
      ...altaFixture("A/CHAIN-2"),
      Encadenamiento: { RegistroAnterior: predecessor },
    };

    expect((await client.submit(cabecera, [{ RegistroAlta: first }])).EstadoEnvio).toBe("Correcto");
    expect((await client.submit(cabecera, [{ RegistroAlta: chained }])).EstadoEnvio).toBe(
      "Correcto",
    );

    const rejected = {
      ...altaFixture("A/CHAIN-3"),
      Encadenamiento: {
        RegistroAnterior: {
          ...predecessor,
          NumSerieFactura: chained.IDFactura.NumSerieFactura,
          Huella: chained.Huella,
        },
      },
      RechazoPrevio: "S" as const,
    };
    const refusal = await client.submit(cabecera, [{ RegistroAlta: rejected }]);
    expect(refusal.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1161,
    });
    const before = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: rejected.IDFactura.NumSerieFactura,
    });
    expect(before.ResultadoConsulta).toBe("SinDatos");

    const corrected = {
      ...rejected,
      Huella: "H-A/CHAIN-3-CORRECTED",
      Subsanacion: "S" as const,
      RechazoPrevio: "X" as const,
    };
    const accepted = await client.submit(cabecera, [{ RegistroAlta: corrected }]);
    expect(accepted.EstadoEnvio).toBe("Correcto");
    expect(accepted.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Correcto",
      Operacion: { TipoOperacion: "Alta", Subsanacion: "S", RechazoPrevio: "X" },
    });
    const after = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: corrected.IDFactura.NumSerieFactura,
    });
    expect(after.registros[0]).toMatchObject({
      EstadoRegistro: "Correcto",
      DatosRegistroFacturacion: {
        Huella: corrected.Huella,
        Subsanacion: "S",
        RechazoPrevio: "X",
      },
    });
  });

  it("accepts a clean alta, issues a CSV, and stores it with its huella", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const respuesta = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);

    expect(respuesta.EstadoEnvio).toBe("Correcto");
    expect(respuesta.CSV).toMatch(/./);
    expect(respuesta.TiempoEsperaEnvio).toBe(60);
    expect(respuesta.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(respuesta.RespuestaLinea[0]?.Operacion).toEqual({ TipoOperacion: "Alta" });
    expect(aeat.stored()).toEqual([
      {
        key: keyOf(altaFixture("A/1")),
        huella: "H-A/1",
        estado: "Correcto",
        tipo: "alta",
        refExterna: undefined,
      },
    ]);
  });

  it("echoes correction indicators in the structured operation on both record kinds", async () => {
    const aeat = createFakeAeat();
    const alta = { ...altaFixture("A/2"), Subsanacion: "S" as const, RechazoPrevio: "X" as const };
    const accepted = await aeat.client().submit(cabecera, [{ RegistroAlta: alta }]);
    expect(accepted.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]?.key).toBe(keyOf(alta));
    expect(accepted.RespuestaLinea[0]?.Operacion).toEqual({
      TipoOperacion: "Alta",
      Subsanacion: "S",
      RechazoPrevio: "X",
    });

    const anulacion = {
      ...anulacionFixture("A/2"),
      RechazoPrevio: "S" as const,
      SinRegistroPrevio: "N" as const,
    };
    const cancelled = await aeat.client().submit(cabecera, [{ RegistroAnulacion: anulacion }]);
    expect(cancelled.RespuestaLinea[0]?.Operacion).toEqual({
      TipoOperacion: "Anulacion",
      RechazoPrevio: "S",
      SinRegistroPrevio: "N",
    });
  });

  it("emits operation children in response-XSD order", async () => {
    const aeat = createFakeAeat();
    let wireResponse = "";
    const client = createClient({
      endpoint: "https://example.test/Verifactu",
      fetch: async (input, init) => {
        const response = await aeat.fetch(input, init);
        wireResponse = await response.clone().text();
        return response;
      },
    });
    await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/ORDER"),
          Subsanacion: "S",
          RechazoPrevio: "X",
        },
      },
    ]);
    expect(wireResponse).toContain(
      "<sfR:Operacion><sf:TipoOperacion>Alta</sf:TipoOperacion><sf:Subsanacion>S</sf:Subsanacion><sf:RechazoPrevio>X</sf:RechazoPrevio></sfR:Operacion>",
    );
  });

  it("rejects a record on the configured reject list, marking the envío ParcialmenteCorrecto", async () => {
    const aeat = createFakeAeat();
    aeat.reject(keyOf(altaFixture("A/9")), 1100, "Campo obligatorio ausente");
    const r = await aeat
      .client()
      .submit(cabecera, [
        { RegistroAlta: altaFixture("A/1") },
        { RegistroAlta: altaFixture("A/9") },
      ]);
    expect(r.EstadoEnvio).toBe("ParcialmenteCorrecto");
    expect(r.CSV).toMatch(/./);
    expect(r.RespuestaLinea[1]?.EstadoRegistro).toBe("Incorrecto");
    expect(r.RespuestaLinea[1]?.Operacion).toEqual({ TipoOperacion: "Alta" });
    expect(r.RespuestaLinea[1]?.CodigoErrorRegistro).toBe(1100);
    expect(aeat.stored().map((s) => s.key)).toEqual([keyOf(altaFixture("A/1"))]); // rejected one not stored
  });

  it("flags a future-dated record with 2004 (AceptadoConErrores) without rejecting it", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-20T00:00:00Z") });
    const client = aeat.client();
    const record = {
      ...altaFixture("A/1", "20-07-2026"),
      FechaHoraHusoGenRegistro: "2026-07-21T00:00:01+00:00",
    };
    const r = await client.submit(cabecera, [{ RegistroAlta: record }]);
    expect(r.EstadoEnvio).toBe("ParcialmenteCorrecto");
    expect(r.CSV).toMatch(/./);
    expect(r.RespuestaLinea[0]?.EstadoRegistro).toBe("AceptadoConErrores");
    expect(r.RespuestaLinea[0]?.Operacion).toEqual({ TipoOperacion: "Alta" });
    expect(r.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(2004);
    expect(aeat.stored()[0]?.estado).toBe("AceptadoConErrores");

    const duplicate = await client.submit(cabecera, [{ RegistroAlta: record }]);
    expect(duplicate.RespuestaLinea[0]?.Operacion).toEqual({ TipoOperacion: "Alta" });
    expect(duplicate.RespuestaLinea[0]?.RegistroDuplicado?.EstadoRegistroDuplicado).toBe(
      "AceptadaConErrores",
    );
  });

  it("uses FechaHoraHusoGenRegistro, not the invoice date, for admissible error 2004", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const record = {
      ...altaFixture("A/FUTURE-GENERATED", "20-07-2026"),
      FechaHoraHusoGenRegistro: "2026-07-22T00:00:01+00:00",
    };

    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: record }]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "AceptadoConErrores",
      CodigoErrorRegistro: 2004,
      DescripcionErrorRegistro:
        "El valor del campo FechaHoraHusoGenRegistro debe ser la fecha actual del sistema de la AEAT, admitiéndose un margen de error de:",
    });
    expect(aeat.stored()[0]).toMatchObject({ estado: "AceptadoConErrores", tipo: "alta" });
  });

  it("rejects a future invoice date with 1112 instead of reporting admissible error 2004", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const record = altaFixture("A/FUTURE-INVOICE", "22-07-2026");

    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: record }]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1112,
      DescripcionErrorRegistro: "El campo FechaExpedicionFactura es superior a la fecha actual.",
    });
    expect(response.EstadoEnvio).toBe("Incorrecto");
    expect(aeat.stored()).toEqual([]);
  });

  async function lineFor(serverNow: Date, record: RegistroAlta) {
    const aeat = createFakeAeat({ serverNow });
    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: record }]);
    return { line: response.RespuestaLinea[0], stored: aeat.stored() };
  }

  it("judges a future invoice date by AEAT's Madrid calendar date, not midnight UTC", async () => {
    const serverNow = new Date("2026-11-27T23:10:13Z");
    const generated = "2026-11-28T00:10:00+01:00";
    const today = {
      ...altaFixture("A/MADRID-TODAY", "28-11-2026"),
      FechaHoraHusoGenRegistro: generated,
    };
    const todayWrittenInUtc = {
      ...altaFixture("A/MADRID-TODAY-UTC", "28-11-2026"),
      FechaHoraHusoGenRegistro: "2026-11-27T23:10:13+00:00",
    };
    const tomorrow = {
      ...altaFixture("A/MADRID-TOMORROW", "29-11-2026"),
      FechaHoraHusoGenRegistro: generated,
    };

    expect((await lineFor(serverNow, today)).line?.EstadoRegistro).toBe("Correcto");
    expect((await lineFor(serverNow, todayWrittenInUtc)).line?.EstadoRegistro).toBe("Correcto");
    expect((await lineFor(serverNow, tomorrow)).line).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1112,
    });
  });

  it("refuses Madrid's tomorrow in winter while UTC+2 has already reached it", async () => {
    const { line } = await lineFor(
      new Date("2026-11-27T22:50:00Z"),
      altaFixture("A/MADRID-WINTER-EVE", "28-11-2026"),
    );

    expect(line).toMatchObject({ EstadoRegistro: "Incorrecto", CodigoErrorRegistro: 1112 });
  });

  it("judges Madrid's calendar date with summer time's two-hour offset", async () => {
    const record = altaFixture("A/MADRID-SUMMER", "21-07-2026");

    const afterMidnight = await lineFor(new Date("2026-07-20T22:10:00Z"), record);
    const beforeMidnight = await lineFor(new Date("2026-07-20T21:50:00Z"), record);

    expect(afterMidnight.line?.EstadoRegistro).toBe("Correcto");
    expect(beforeMidnight.line).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1112,
    });
  });

  it("does not judge an invoice date written in non-ASCII digits as future", async () => {
    const { line, stored } = await lineFor(
      new Date("2026-07-21T00:00:00Z"),
      altaFixture("A/ARABIC-INDIC-DATE", "٢٢-٠٧-٢٠٢٦"),
    );

    expect(line?.EstadoRegistro).toBe("Correcto");
    expect(stored).toHaveLength(1);
  });

  it.each(["20-13-2026", "32-07-2026", "00-08-2026", "21-00-2027"])(
    "does not judge the impossible invoice date %s as future",
    async (fecha) => {
      const { line, stored } = await lineFor(
        new Date("2026-07-21T00:00:00Z"),
        altaFixture("A/IMPOSSIBLE-DATE", fecha),
      );

      expect(line?.EstadoRegistro).toBe("Correcto");
      expect(stored).toHaveLength(1);
    },
  );

  it.each(["122-07-2026", "22-07-20266"])(
    "does not judge the malformed invoice date %s, sent as raw XML, as future",
    async (fecha) => {
      const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
      const xml = serializeEnvio(cabecera, [
        { RegistroAlta: altaFixture("A/MALFORMED-DATE", "22-07-2026") },
      ]).replace(
        "<sf:FechaExpedicionFactura>22-07-2026</sf:FechaExpedicionFactura>",
        `<sf:FechaExpedicionFactura>${fecha}</sf:FechaExpedicionFactura>`,
      );
      const wireResponse = await aeat.fetch("https://example.test/Verifactu", {
        method: "POST",
        headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: '""' },
        body: xml,
      });
      // The client's response parser refuses the echoed date, so read the wire text.
      const wireText = await wireResponse.text();

      expect(wireText).toContain("<sfR:EstadoRegistro>Correcto</sfR:EstadoRegistro>");
      expect(aeat.stored()).toHaveLength(1);
    },
  );

  it("compares calendar years of any width as numbers", async () => {
    const generated = { FechaHoraHusoGenRegistro: "0999-07-20T12:00:00+00:00" };
    const threeDigitYear = await lineFor(new Date("0999-07-20T12:00:00Z"), {
      ...altaFixture("A/YEAR-999", "21-07-0999"),
      ...generated,
    });
    const fiveDigitYear = await lineFor(
      new Date("+010000-01-01T12:00:00Z"),
      altaFixture("A/YEAR-10000", "31-12-9999"),
    );

    expect(threeDigitYear.line).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1112,
    });
    expect(fiveDigitYear.line?.EstadoRegistro).toBe("Correcto");
  });

  it("judges no invoice date future on an invalid clock", async () => {
    const { line, stored } = await lineFor(new Date(Number.NaN), altaFixture("A/INVALID-CLOCK"));

    expect(line?.EstadoRegistro).toBe("Correcto");
    expect(stored).toHaveLength(1);
  });

  it("marks an all-rejected batch Incorrecto without issuing a CSV", async () => {
    const aeat = createFakeAeat();
    const first = altaFixture("A/91");
    const second = altaFixture("A/92");
    aeat.reject(keyOf(first), 1100, "Campo obligatorio ausente");
    aeat.reject(keyOf(second), 1100, "Campo obligatorio ausente");

    const response = await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: first }, { RegistroAlta: second }]);

    expect(response.RespuestaLinea.map((line) => line.EstadoRegistro)).toEqual([
      "Incorrecto",
      "Incorrecto",
    ]);
    expect(response.EstadoEnvio).toBe("Incorrecto");
    expect(response.CSV).toBeUndefined();
    expect(aeat.stored()).toEqual([]);
  });

  it("marks a duplicate-only retry Incorrecto without a CSV while preserving its stored success", async () => {
    const aeat = createFakeAeat();
    const record = altaFixture("A/93");
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: record }]);

    let wireResponse = "";
    const retryClient = createClient({
      endpoint: "https://example.test/Verifactu",
      fetch: async (input, init) => {
        const response = await aeat.fetch(input, init);
        wireResponse = await response.clone().text();
        return response;
      },
    });
    const retry = await retryClient.submit(cabecera, [{ RegistroAlta: record }]);

    expect(retry.EstadoEnvio).toBe("Incorrecto");
    expect(retry.CSV).toBeUndefined();
    expect(wireResponse).not.toContain("<sfR:CSV>");
    expect(retry.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(resolveEstadoEfectivo(retry.RespuestaLinea[0]!)).toBe("accepted");
    expect(aeat.stored()).toHaveLength(1);
  });

  it("accepts an alta subsanación and replaces the stored record", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/SUB", "20-07-2026", "old-ref") },
    ]);

    const correction = {
      ...altaFixture("A/SUB", "20-07-2026", "new-ref"),
      Subsanacion: "S" as const,
      Huella: "H-CORRECTED",
    };
    const response = await client.submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.EstadoEnvio).toBe("Correcto");
    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Correcto",
      Operacion: { TipoOperacion: "Alta", Subsanacion: "S" },
    });
    expect(aeat.stored()).toEqual([
      {
        key: keyOf(correction),
        huella: "H-CORRECTED",
        estado: "Correcto",
        tipo: "alta",
        refExterna: "new-ref",
      },
    ]);
  });

  it("reactivates an annulled invoice with an alta subsanación", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/REACT") }]);
    await client.submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/REACT") }]);

    const correction = {
      ...altaFixture("A/REACT"),
      Subsanacion: "S" as const,
      Huella: "H-REACTIVATED",
    };
    const response = await client.submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({
      key: keyOf(correction),
      huella: "H-REACTIVATED",
      estado: "Correcto",
      tipo: "alta",
    });
  });

  it("reactivates a stored cancellation made without a prior alta", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const cancellation = { ...anulacionFixture("A/NO-ALTA"), SinRegistroPrevio: "S" as const };
    await client.submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    const correction = {
      ...altaFixture("A/NO-ALTA"),
      Subsanacion: "S" as const,
      Huella: "H-NEW-ALTA",
    };
    const response = await client.submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({
      key: keyOf(correction),
      huella: "H-NEW-ALTA",
      estado: "Correcto",
      tipo: "alta",
    });
  });

  it("accepts explicit RechazoPrevio N on a normal alta subsanación", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/EXPLICIT-N") }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/EXPLICIT-N"),
          Subsanacion: "S",
          RechazoPrevio: "N",
          Huella: "H-EXPLICIT-N",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]?.huella).toBe("H-EXPLICIT-N");
  });

  it("rejects a subsanación without a prior record unless marked as a prior rejection", async () => {
    const aeat = createFakeAeat();
    const correction = { ...altaFixture("A/MISSING"), Subsanacion: "S" as const };

    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 3002,
    });
    expect(response.EstadoEnvio).toBe("Incorrecto");
    expect(response.CSV).toBeUndefined();
    expect(aeat.stored()).toEqual([]);
  });

  it("rejects RechazoPrevio S when there is no existing record to correct", async () => {
    const aeat = createFakeAeat();
    const correction = {
      ...altaFixture("A/MISSING-S"),
      Subsanacion: "S" as const,
      RechazoPrevio: "S" as const,
    };

    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 3002,
    });
    expect(aeat.stored()).toEqual([]);
  });

  it("accepts RechazoPrevio S for an alta only after a prior subsanación was rejected", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/REJECTED-SUB") }]);

    const rejected = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/REJECTED-SUB"),
          Subsanacion: "S",
          RechazoPrevio: "X",
          Huella: "H-REJECTED-SUB",
        },
      },
    ]);
    expect(rejected.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");

    const retried = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/REJECTED-SUB"),
          Subsanacion: "S",
          RechazoPrevio: "S",
          Huella: "H-RETRIED-SUB",
        },
      },
    ]);

    expect(retried.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({ tipo: "alta", huella: "H-RETRIED-SUB" });

    const staleRetry = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/REJECTED-SUB"),
          Subsanacion: "S",
          RechazoPrevio: "S",
          Huella: "H-STALE-RETRY",
        },
      },
    ]);
    expect(staleRetry.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");
    expect(aeat.stored()[0]?.huella).toBe("H-RETRIED-SUB");
  });

  it("consumes rejected alta history when an ordinary subsanación succeeds", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/ORDINARY-SUB-CONSUMES") }]);
    await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/ORDINARY-SUB-CONSUMES"),
          Subsanacion: "S",
          RechazoPrevio: "X",
        },
      },
    ]);

    const ordinary = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/ORDINARY-SUB-CONSUMES"),
          Subsanacion: "S",
          RechazoPrevio: "N",
          Huella: "H-ORDINARY-SUB",
        },
      },
    ]);
    expect(ordinary.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");

    const stale = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/ORDINARY-SUB-CONSUMES"),
          Subsanacion: "S",
          RechazoPrevio: "S",
          Huella: "H-STALE-SUB",
        },
      },
    ]);
    expect(stale.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(aeat.stored()[0]?.huella).toBe("H-ORDINARY-SUB");
  });

  it("keeps rejected alta history scoped to its invoice identity", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/HISTORY-A") },
      { RegistroAlta: altaFixture("A/HISTORY-B") },
    ]);
    await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/HISTORY-A"),
          Subsanacion: "S",
          RechazoPrevio: "X",
        },
      },
    ]);

    const otherInvoice = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/HISTORY-B"),
          Subsanacion: "S",
          RechazoPrevio: "S",
          Huella: "H-HISTORY-B",
        },
      },
    ]);

    expect(otherInvoice.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(
      aeat.stored().find((record) => record.key === keyOf(altaFixture("A/HISTORY-B")))?.huella,
    ).toBe("H-A/HISTORY-B");
  });

  it("uses 1161 when RechazoPrevio S appears on an alta without Subsanacion S", async () => {
    const aeat = createFakeAeat();
    const response = await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/INVALID-RECHAZO-PREVIO"),
          RechazoPrevio: "S",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1161,
    });
    expect(aeat.stored()).toEqual([]);
  });

  it("keeps a forced rejection ahead of the no-prior subsanación check", async () => {
    const aeat = createFakeAeat();
    const correction = { ...altaFixture("A/FORCED"), Subsanacion: "S" as const };
    aeat.reject(keyOf(correction), 1100, "Forced test rejection");

    const response = await aeat.client().submit(cabecera, [{ RegistroAlta: correction }]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1100,
    });
    expect(aeat.stored()).toEqual([]);
  });

  it("does not carry an omitted external reference into the replacement alta", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/NO-REF", "20-07-2026", "obsolete-ref") },
    ]);

    await client.submit(cabecera, [
      { RegistroAlta: { ...altaFixture("A/NO-REF"), Subsanacion: "S" } },
    ]);

    expect(aeat.stored()[0]?.refExterna).toBeUndefined();
  });

  it("replaces the recipient used by consulta when an alta is corrected", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const oldRecipient = { NombreRazon: "Old Buyer", NIF: "11111111H" };
    const newRecipient = { NombreRazon: "New Buyer", NIF: "22222222J" };
    const original = {
      ...altaFixture("A/BUYER"),
      TipoFactura: "F1" as const,
      Destinatarios: { IDDestinatario: [oldRecipient] },
    };
    await client.submit(cabecera, [{ RegistroAlta: original }]);
    await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...original,
          Subsanacion: "S",
          Destinatarios: { IDDestinatario: [newRecipient] },
        },
      },
    ]);

    const filtro = { Ejercicio: "2026", Periodo: "07" };
    const oldResults = await client.consultar(cabecera, { ...filtro, Contraparte: oldRecipient });
    const newResults = await client.consultar(cabecera, { ...filtro, Contraparte: newRecipient });
    expect(oldResults.registros).toHaveLength(0);
    expect(newResults.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/BUYER",
    ]);
  });

  it("does not replace an existing alta when a correction claims no prior record", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/EXISTS") }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/EXISTS"),
          Subsanacion: "S",
          RechazoPrevio: "X",
          Huella: "H-SHOULD-NOT-STORE",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");
    expect(aeat.stored()[0]?.huella).toBe("H-A/EXISTS");
  });

  it("decreases TiempoEsperaEnvio on each response", async () => {
    const aeat = createFakeAeat();
    const first = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const second = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/2") }]);
    expect(first.TiempoEsperaEnvio).toBeDefined();
    expect(second.TiempoEsperaEnvio).toBeDefined();
    expect(second.TiempoEsperaEnvio!).toBeLessThan(first.TiempoEsperaEnvio!);
  });

  // --- beyond the brief's four cases: closing gaps found in self-review ---

  it("marks a clean anulación's consulta state Anulado, tagged tipo anulacion", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const cancellation = { ...anulacionFixture("A/1"), SinRegistroPrevio: "S" as const };
    const r = await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    expect(r.EstadoEnvio).toBe("Correcto");
    expect(r.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()).toEqual([
      {
        key: keyOf(anulacionFixture("A/1")),
        huella: "H-ANUL-A/1",
        estado: "Anulado",
        tipo: "anulacion",
        refExterna: undefined,
      },
    ]);
  });

  it.each([undefined, "N"] as const)(
    "rejects an anulación without a prior record when SinRegistroPrevio is %s",
    async (sinRegistroPrevio) => {
      const aeat = createFakeAeat();
      const cancellation = {
        ...anulacionFixture("A/MISSING-ANUL"),
        ...(sinRegistroPrevio === undefined ? {} : { SinRegistroPrevio: sinRegistroPrevio }),
      };

      const response = await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);

      expect(response.RespuestaLinea[0]).toMatchObject({
        EstadoRegistro: "Incorrecto",
        CodigoErrorRegistro: 3002,
      });
      expect(response.EstadoEnvio).toBe("Incorrecto");
      expect(response.CSV).toBeUndefined();
      expect(aeat.stored()).toEqual([]);
    },
  );

  it("processes a cancellation before its matching alta in submission order", async () => {
    const aeat = createFakeAeat();
    const response = await aeat
      .client()
      .submit(cabecera, [
        { RegistroAnulacion: anulacionFixture("A/ORDERED-ANUL") },
        { RegistroAlta: altaFixture("A/ORDERED-ANUL") },
      ]);

    expect(response.EstadoEnvio).toBe("ParcialmenteCorrecto");
    expect(
      response.RespuestaLinea.map((line) => [line.EstadoRegistro, line.CodigoErrorRegistro]),
    ).toEqual([
      ["Incorrecto", 3002],
      ["Correcto", undefined],
    ]);
    expect(aeat.stored()[0]).toMatchObject({ tipo: "alta", estado: "Correcto" });
  });

  it("accepts an anulación marked SinRegistroPrevio S when AEAT has no record", async () => {
    const aeat = createFakeAeat();
    const cancellation = { ...anulacionFixture("A/NO-PRIOR"), SinRegistroPrevio: "S" as const };

    const response = await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({
      key: keyOf(cancellation),
      tipo: "anulacion",
      estado: "Anulado",
    });
  });

  it("keeps forced rejection ahead of a missing-prior cancellation check", async () => {
    const aeat = createFakeAeat();
    const cancellation = anulacionFixture("A/FORCED-ANUL");
    aeat.reject(keyOf(cancellation), 1100, "Forced test rejection");

    const response = await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    expect(response.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(1100);
    expect(aeat.stored()).toEqual([]);
  });

  it("accepts explicit SinRegistroPrevio N for a stored alta", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/EXPLICIT-N-ANUL") }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/EXPLICIT-N-ANUL"),
          SinRegistroPrevio: "N",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({ tipo: "anulacion", estado: "Anulado" });
  });

  it("rejects SinRegistroPrevio S when an alta already exists", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const alta = altaFixture("A/EXISTING-ANUL");
    await client.submit(cabecera, [{ RegistroAlta: alta }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/EXISTING-ANUL"),
          SinRegistroPrevio: "S",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 3000,
    });
    expect(response.RespuestaLinea[0]?.RegistroDuplicado).toBeUndefined();
    expect(resolveEstadoEfectivo(response.RespuestaLinea[0]!)).toBe("duplicate_unknown");
    expect(aeat.stored()[0]).toMatchObject({ tipo: "alta", estado: "Correcto" });
  });

  it("rejects SinRegistroPrevio S when a cancellation already exists", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const cancellation = {
      ...anulacionFixture("A/EXISTING-ANUL"),
      SinRegistroPrevio: "S" as const,
    };
    await client.submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAnulacion: { ...cancellation, Huella: "H-SHOULD-NOT-STORE" },
      },
    ]);

    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 3000,
    });
    expect(response.RespuestaLinea[0]?.RegistroDuplicado).toBeUndefined();
    expect(resolveEstadoEfectivo(response.RespuestaLinea[0]!)).toBe("duplicate_unknown");
    expect(aeat.stored()[0]).toMatchObject({
      tipo: "anulacion",
      huella: cancellation.Huella,
    });
  });

  it.each(["X", "s", ""])(
    "rejects an out-of-domain SinRegistroPrevio value %s instead of treating it as N",
    async (value) => {
      const aeat = createFakeAeat();
      const cancellation = {
        ...anulacionFixture("A/INVALID-SIN-PREVIO"),
        SinRegistroPrevio: "N" as const,
      };
      const validXml = serializeEnvio(cabecera, [{ RegistroAnulacion: cancellation }]);
      const invalidXml = validXml.replace(
        "<sf:SinRegistroPrevio>N</sf:SinRegistroPrevio>",
        `<sf:SinRegistroPrevio>${value}</sf:SinRegistroPrevio>`,
      );
      const wireResponse = await aeat.fetch("https://example.test/Verifactu", {
        method: "POST",
        headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: '""' },
        body: invalidXml,
      });
      const response = parseRespuestaSuministro(await wireResponse.text());

      expect(response.RespuestaLinea[0]).toMatchObject({
        EstadoRegistro: "Incorrecto",
        CodigoErrorRegistro: 1276,
      });
      expect(response.EstadoEnvio).toBe("Incorrecto");
      expect(aeat.stored()).toEqual([]);
    },
  );

  it("accepts an anulación of a stored alta, then treats its resubmission as a duplicate", async () => {
    const aeat = createFakeAeat();
    await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "20-07-2026", "alta-ref") }]);

    const cancelled = await aeat
      .client()
      .submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/1") }]);
    expect(cancelled.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(cancelled.RespuestaLinea[0]?.Operacion).toEqual({ TipoOperacion: "Anulacion" });
    expect(aeat.stored()[0]).toMatchObject({
      key: keyOf(altaFixture("A/1")),
      estado: "Anulado",
      tipo: "anulacion",
      huella: "H-ANUL-A/1",
      refExterna: "alta-ref",
    });
    const consulted = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "20-07-2026",
    });
    expect(consulted.registros[0]?.DatosRegistroFacturacion.Huella).toBe("H-ANUL-A/1");
    expect(consulted.registros[0]?.EstadoRegistro).toBe("Anulado");
    const byAltaReference = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "alta-ref",
    });
    expect(byAltaReference.registros).toHaveLength(1);

    const repeated = await aeat
      .client()
      .submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/1") }]);
    expect(repeated.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(repeated.RespuestaLinea[0]?.RegistroDuplicado?.EstadoRegistroDuplicado).toBe("Anulada");
    expect(repeated.RespuestaLinea[0]?.RegistroDuplicado?.IdPeticionRegistroDuplicado).toBe(
      "PET-00000002",
    );
  });

  it("an anulación's own external reference replaces the alta reference", async () => {
    const aeat = createFakeAeat();
    await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "20-07-2026", "alta-ref") }]);
    await aeat
      .client()
      .submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/1", "20-07-2026", "anul-ref") }]);

    expect(aeat.stored()[0]?.refExterna).toBe("anul-ref");
    const oldReference = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "alta-ref",
    });
    const newReference = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "anul-ref",
    });
    expect(oldReference.ResultadoConsulta).toBe("SinDatos");
    expect(newReference.registros).toHaveLength(1);
  });

  it("reports anulación after direct annul as a duplicate without replacing the alta", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    aeat.annul(keyOf(altaFixture("A/1")));

    const response = await aeat
      .client()
      .submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/1") }]);
    expect(response.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(aeat.stored()[0]).toMatchObject({ estado: "Anulado", tipo: "alta", huella: "H-A/1" });
  });

  it("reports a second standalone anulación as a duplicate", async () => {
    const aeat = createFakeAeat();
    const cancellation = { ...anulacionFixture("A/1"), SinRegistroPrevio: "S" as const };
    await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);

    const response = await aeat.client().submit(cabecera, [{ RegistroAnulacion: cancellation }]);
    expect(response.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(aeat.stored()[0]).toMatchObject({ tipo: "anulacion", huella: "H-ANUL-A/1" });
  });

  it("replaces a stored cancellation with new hash, reference, petition and system data", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/REPLACE-ANUL") }]);
    await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/REPLACE-ANUL", "20-07-2026", "old-ref") },
    ]);

    const replacement = {
      ...anulacionFixture("A/REPLACE-ANUL", "20-07-2026", "new-ref"),
      Huella: "H-NEW-ANUL",
      SistemaInformatico: { ...SISTEMA, IdSistemaInformatico: "78" },
    };
    const response = await client.submit(cabecera, [{ RegistroAnulacion: replacement }]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(response.RespuestaLinea[0]?.RegistroDuplicado).toBeUndefined();
    expect(aeat.stored()[0]).toMatchObject({
      tipo: "anulacion",
      estado: "Anulado",
      huella: "H-NEW-ANUL",
      refExterna: "new-ref",
    });
    const oldReference = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "old-ref",
    });
    expect(oldReference.ResultadoConsulta).toBe("SinDatos");
    const consulted = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "new-ref",
      DatosAdicionalesRespuesta: { MostrarSistemaInformatico: "S" },
    });
    expect(consulted.registros[0]?.DatosRegistroFacturacion).toMatchObject({
      Huella: "H-NEW-ANUL",
      SistemaInformatico: { IdSistemaInformatico: "78" },
    });

    const retry = await client.submit(cabecera, [{ RegistroAnulacion: replacement }]);
    expect(retry.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(retry.RespuestaLinea[0]?.RegistroDuplicado?.IdPeticionRegistroDuplicado).toBe(
      "PET-00000003",
    );
  });

  it("keeps an alta recipient visible after its cancellation is replaced", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const buyer = { NombreRazon: "Invoice Buyer", NIF: "11111111H" };
    await client.submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/BUYER-ANUL"),
          TipoFactura: "F1",
          Destinatarios: { IDDestinatario: [buyer] },
        },
      },
    ]);
    await client.submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/BUYER-ANUL") }]);
    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/BUYER-ANUL"),
          Huella: "H-REPLACED-BUYER-ANUL",
        },
      },
    ]);

    const issued = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      Contraparte: buyer,
    });
    expect(issued.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/BUYER-ANUL",
    ]);
    const received = await client.consultar(
      { Destinatario: buyer },
      { Ejercicio: "2026", Periodo: "07", Contraparte: cabecera.ObligadoEmision },
    );
    expect(received.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/BUYER-ANUL",
    ]);
  });

  it("reports each accepted cancellation's software system consistently", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/SIF-ANUL") }]);
    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/SIF-ANUL"),
          SistemaInformatico: { ...SISTEMA, IdSistemaInformatico: "78" },
        },
      },
    ]);
    const filtro = {
      Ejercicio: "2026",
      Periodo: "07",
      DatosAdicionalesRespuesta: { MostrarSistemaInformatico: "S" as const },
    };
    const first = await client.consultar(cabecera, filtro);
    expect(first.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toMatchObject({
      IdSistemaInformatico: "78",
    });

    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/SIF-ANUL"),
          Huella: "H-REPLACED-SIF-ANUL",
          SistemaInformatico: { ...SISTEMA, IdSistemaInformatico: "79" },
        },
      },
    ]);
    const second = await client.consultar(cabecera, filtro);
    expect(second.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toMatchObject({
      IdSistemaInformatico: "79",
    });
  });

  it("replaces a stored no-prior cancellation through the normal cancellation path", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/NO-PRIOR-REPLACED"),
          SinRegistroPrevio: "S",
        },
      },
    ]);

    const replacement = {
      ...anulacionFixture("A/NO-PRIOR-REPLACED"),
      SinRegistroPrevio: "N" as const,
      Huella: "H-NORMAL-ANUL",
    };
    const response = await client.submit(cabecera, [{ RegistroAnulacion: replacement }]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({ tipo: "anulacion", huella: "H-NORMAL-ANUL" });
  });

  it("replaces a stored cancellation when only its external reference changes", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/REF-ONLY-ANUL") }]);
    await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/REF-ONLY-ANUL", "20-07-2026", "old-ref") },
    ]);

    const response = await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/REF-ONLY-ANUL", "20-07-2026", "new-ref") },
    ]);

    expect(response.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(aeat.stored()[0]).toMatchObject({
      huella: "H-ANUL-A/REF-ONLY-ANUL",
      refExterna: "new-ref",
    });
  });

  it("treats an omitted reference on an exact cancellation retry as a duplicate", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/DROP-REF-ANUL") }]);
    await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/DROP-REF-ANUL", "20-07-2026", "old-ref") },
    ]);

    const retry = await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/DROP-REF-ANUL") },
    ]);

    expect(retry.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(aeat.stored()[0]?.refExterna).toBe("old-ref");
  });

  it("does not treat RechazoPrevio S as a normal cancellation replacement", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/REJECT-HISTORY") }]);
    await client.submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/REJECT-HISTORY") }]);

    const response = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/REJECT-HISTORY"),
          RechazoPrevio: "S",
          Huella: "H-UNVERIFIED-HISTORY",
        },
      },
    ]);

    expect(response.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(1275);
    expect(aeat.stored()[0]?.huella).toBe("H-ANUL-A/REJECT-HISTORY");
  });

  it("accepts RechazoPrevio S for a cancellation only after a prior cancellation was rejected", async () => {
    const withoutHistory = createFakeAeat();
    await withoutHistory
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/ANUL-NO-HISTORY") }]);
    const premature = await withoutHistory.client().submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ANUL-NO-HISTORY"),
          RechazoPrevio: "S",
        },
      },
    ]);
    expect(premature.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(withoutHistory.stored()[0]).toMatchObject({ tipo: "alta" });

    const withHistory = createFakeAeat();
    const client = withHistory.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/ANUL-WITH-HISTORY") }]);
    const rejected = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ANUL-WITH-HISTORY"),
          SinRegistroPrevio: "S",
        },
      },
    ]);
    expect(rejected.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");

    const retried = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ANUL-WITH-HISTORY"),
          RechazoPrevio: "S",
          Huella: "H-RETRIED-ANUL",
        },
      },
    ]);
    expect(retried.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(withHistory.stored()[0]).toMatchObject({
      tipo: "anulacion",
      huella: "H-RETRIED-ANUL",
    });

    const staleRetry = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ANUL-WITH-HISTORY"),
          RechazoPrevio: "S",
          Huella: "H-STALE-ANUL-RETRY",
        },
      },
    ]);
    expect(staleRetry.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");
    expect(withHistory.stored()[0]?.huella).toBe("H-RETRIED-ANUL");
  });

  it("consumes rejected cancellation history when an ordinary cancellation succeeds", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/ORDINARY-ANUL-CONSUMES") }]);
    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ORDINARY-ANUL-CONSUMES"),
          SinRegistroPrevio: "S",
        },
      },
    ]);

    const ordinary = await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/ORDINARY-ANUL-CONSUMES") },
    ]);
    expect(ordinary.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");

    const stale = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/ORDINARY-ANUL-CONSUMES"),
          RechazoPrevio: "S",
          Huella: "H-STALE-ANUL",
        },
      },
    ]);
    expect(stale.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(aeat.stored()[0]?.huella).toBe("H-ANUL-A/ORDINARY-ANUL-CONSUMES");
  });

  it("requires a rejected ordinary cancellation before the no-prior RechazoPrevio S path", async () => {
    const withoutHistory = createFakeAeat();
    const premature = await withoutHistory.client().submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/NO-PRIOR-NO-HISTORY"),
          SinRegistroPrevio: "S",
          RechazoPrevio: "S",
        },
      },
    ]);
    expect(premature.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(withoutHistory.stored()).toEqual([]);

    const withHistory = createFakeAeat();
    const client = withHistory.client();
    const rejected = await client.submit(cabecera, [
      { RegistroAnulacion: anulacionFixture("A/NO-PRIOR-WITH-HISTORY") },
    ]);
    expect(rejected.RespuestaLinea[0]?.EstadoRegistro).toBe("Incorrecto");

    const retried = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/NO-PRIOR-WITH-HISTORY"),
          SinRegistroPrevio: "S",
          RechazoPrevio: "S",
        },
      },
    ]);
    expect(retried.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");
    expect(withHistory.stored()[0]).toMatchObject({ tipo: "anulacion" });
  });

  it("forget removes rejected-operation history with the stored invoice trace", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const alta = altaFixture("A/FORGET-HISTORY");
    await client.submit(cabecera, [{ RegistroAlta: alta }]);
    await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/FORGET-HISTORY"),
          SinRegistroPrevio: "S",
        },
      },
    ]);
    aeat.forget(keyOf(alta));

    const stale = await client.submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/FORGET-HISTORY"),
          SinRegistroPrevio: "S",
          RechazoPrevio: "S",
        },
      },
    ]);

    expect(stale.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 1275,
    });
    expect(aeat.stored()).toEqual([]);
  });

  it("keeps duplicate state details ahead of a future-date check on a stored invoice", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const client = aeat.client();
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/FUTURE-DUP", "20-07-2026") }]);
    aeat.setServerNow(new Date("2026-07-19T00:00:00Z"));

    const duplicate = await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/FUTURE-DUP", "20-07-2026") },
    ]);

    expect(duplicate.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "Incorrecto",
      CodigoErrorRegistro: 3000,
      RegistroDuplicado: {
        EstadoRegistroDuplicado: "Correcta",
        IdPeticionRegistroDuplicado: "PET-00000001",
      },
    });
  });

  it("marks an accepted future-dated cancellation Anulado with its cancellation hash", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-20T00:00:00Z") });
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "20-07-2026") }]);

    const response = await aeat.client().submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/1", "20-07-2026"),
          FechaHoraHusoGenRegistro: "2026-07-21T00:00:01+00:00",
        },
      },
    ]);
    expect(response.RespuestaLinea[0]).toMatchObject({
      EstadoRegistro: "AceptadoConErrores",
      CodigoErrorRegistro: 2004,
    });
    expect(aeat.stored()[0]).toMatchObject({
      estado: "Anulado",
      tipo: "anulacion",
      huella: "H-ANUL-A/1",
    });
  });

  it("round-trips RefExterna onto the response line and the stored record", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-21T00:00:00Z") });
    const r = await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "20-07-2026", "ext-ref-1") }]);
    expect(r.RespuestaLinea[0]?.RefExterna).toBe("ext-ref-1");
    expect(aeat.stored()[0]?.refExterna).toBe("ext-ref-1");
  });

  it("setServerNow changes what counts as future-dated for later submissions", async () => {
    const aeat = createFakeAeat({ serverNow: new Date("2026-07-25T00:00:00Z") });
    const before = await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "19-07-2026") }]);
    expect(before.RespuestaLinea[0]?.EstadoRegistro).toBe("Correcto");

    aeat.setServerNow(new Date("2026-07-19T00:00:00Z"));
    const after = await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/2", "19-07-2026") }]);
    expect(after.RespuestaLinea[0]?.EstadoRegistro).toBe("AceptadoConErrores");
    expect(after.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(2004);
  });

  it("never reports TiempoEsperaEnvio below 1", async () => {
    const aeat = createFakeAeat({ tiempoEsperaInicial: 1 });
    const first = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const second = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/2") }]);
    expect(first.TiempoEsperaEnvio).toBe(1);
    expect(second.TiempoEsperaEnvio).toBe(1);
  });

  // Distinct from the test above: `tiempoEsperaInicial: 1` already sits above the floor, so it
  // never exercises the INITIAL clamp — only the decrement's own `Math.max(1, …)`. A caller
  // passing 0 (or negative) hits the initial clamp specifically: without `Math.max(1, …)` on
  // construction, this FIRST response (before any decrement runs) would report 0, contradicting
  // the schema (a real AEAT wait is always >= 1).
  it("clamps an out-of-domain tiempoEsperaInicial of 0 (or negative) up to 1 on the very first response", async () => {
    const zero = createFakeAeat({ tiempoEsperaInicial: 0 });
    const first = await zero.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    expect(first.TiempoEsperaEnvio).toBe(1);

    const negative = createFakeAeat({ tiempoEsperaInicial: -5 });
    const firstNegative = await negative
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    expect(firstNegative.TiempoEsperaEnvio).toBe(1);
  });
});

describe("fake AEAT — resubmit (error 3000) and consulta", () => {
  it("returns error 3000 with the stored state on a resubmit of the same identity", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const again = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const linea = again.RespuestaLinea[0];
    expect(linea.EstadoRegistro).toBe("Incorrecto");
    expect(linea.CodigoErrorRegistro).toBe(3000);
    expect(linea.RegistroDuplicado?.EstadoRegistroDuplicado).toBe("Correcta");
  });

  it("consultar returns the stored record with its huella", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "20-07-2026",
    });
    expect(r.ResultadoConsulta).toBe("ConDatos");
    expect(r.registros[0].DatosRegistroFacturacion.Huella).toBe("H-A/1");
    expect(r.registros[0].EstadoRegistro).toBe("Correcto");
  });

  it("finds an ASCII-dated record with Arabic-Indic consulta year and exact date", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const client = aeat.client();
    const ascii = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "20-07-2026",
    });
    const arabicIndic = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٦",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "٢٠-٠٧-٢٠٢٦",
    });
    expect(arabicIndic.ResultadoConsulta).toBe("ConDatos");
    expect(arabicIndic.registros.map((entry) => entry.IDFactura)).toEqual(
      ascii.registros.map((entry) => entry.IDFactura),
    );
    expect(arabicIndic.registros[0]?.EstadoRegistro).toBe("Correcto");

    const wrongDate = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٦",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "٢١-٠٧-٢٠٢٦",
    });
    const wrongYear = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٥",
      Periodo: "07",
      NumSerieFactura: "A/1",
    });
    expect(wrongDate.ResultadoConsulta).toBe("SinDatos");
    expect(wrongYear.ResultadoConsulta).toBe("SinDatos");
  });

  it("applies Arabic-Indic date bounds and pagination cursors to ASCII-dated records", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 1 });
    for (const serial of ["A/1", "A/2"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(serial) }]);
    }
    const client = aeat.client();
    const page1 = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٦",
      Periodo: "07",
      RangoFechaExpedicion: { Desde: "١٩-٠٧-٢٠٢٦", Hasta: "٢١-٠٧-٢٠٢٦" },
    });
    expect(page1.IndicadorPaginacion).toBe("S");
    expect(page1.registros[0]?.IDFactura.NumSerieFactura).toBe("A/1");
    const page2 = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٦",
      Periodo: "07",
      RangoFechaExpedicion: { Desde: "١٩-٠٧-٢٠٢٦", Hasta: "٢١-٠٧-٢٠٢٦" },
      ClavePaginacion: {
        ...page1.ClavePaginacion!,
        FechaExpedicionFactura: "٢٠-٠٧-٢٠٢٦",
      },
    });
    expect(page2.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual(["A/2"]);
    const outside = await client.consultar(cabecera, {
      Ejercicio: "٢٠٢٦",
      Periodo: "07",
      RangoFechaExpedicion: { Hasta: "١٩-٠٧-٢٠٢٦" },
    });
    expect(outside.ResultadoConsulta).toBe("SinDatos");
  });

  it("narrows consulta by external reference, counterpart, and software identity", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 10 });
    const foreignSystemCommon = withoutNif(SISTEMA);
    const first: RegistroAlta = {
      ...altaFixture("A/1", "20-07-2026", "ref-one"),
      Destinatarios: { IDDestinatario: [{ NombreRazon: "Buyer One", NIF: "11111111H" }] },
    };
    const second: RegistroAlta = {
      ...altaFixture("A/2", "20-07-2026", "ref-two"),
      Destinatarios: {
        IDDestinatario: [
          { NombreRazon: "Buyer Two", IDOtro: { CodigoPais: "FR", IDType: "02", ID: "FR123" } },
        ],
      },
      SistemaInformatico: {
        ...foreignSystemCommon,
        NombreRazon: "Foreign Software",
        IDOtro: { CodigoPais: "FR", IDType: "02", ID: "FR12345678901" },
        NumeroInstalacion: "2",
      },
    };
    await aeat.client().submit(cabecera, [{ RegistroAlta: first }, { RegistroAlta: second }]);
    const base = { Ejercicio: "2026", Periodo: "07" };
    const serials = async (filter: Parameters<ReturnType<typeof aeat.client>["consultar"]>[1]) =>
      (await aeat.client().consultar(cabecera, filter)).registros.map(
        (entry) => entry.IDFactura.NumSerieFactura,
      );
    expect(await serials({ ...base, RefExterna: "ref-one" })).toEqual(["A/1"]);
    expect(
      await serials({ ...base, Contraparte: { NombreRazon: "Buyer One", NIF: "11111111H" } }),
    ).toEqual(["A/1"]);
    expect(
      await serials({
        ...base,
        Contraparte: {
          NombreRazon: "Buyer Two",
          IDOtro: { CodigoPais: "FR", IDType: "02", ID: "FR123" },
        },
      }),
    ).toEqual(["A/2"]);
    expect(
      await serials({
        ...base,
        SistemaInformatico: {
          NombreRazon: "Waitron SL",
          NIF: "89890001K",
          IdSistemaInformatico: "77",
          NumeroInstalacion: "1",
        },
      }),
    ).toEqual(["A/1"]);
    const foreignFilter = {
      NombreRazon: "Foreign Software",
      IDOtro: { CodigoPais: "FR", IDType: "02", ID: "FR12345678901" },
      IdSistemaInformatico: "77",
      NumeroInstalacion: "2",
    } as const;
    expect(await serials({ ...base, SistemaInformatico: foreignFilter })).toEqual(["A/2"]);

    const nonmatchingForeignFilters = [
      { ...foreignFilter, NombreRazon: "Other producer" },
      { ...foreignFilter, IDOtro: { ...foreignFilter.IDOtro, CodigoPais: "DE" } },
      { ...foreignFilter, IDOtro: { ...foreignFilter.IDOtro, IDType: "03" } },
      { ...foreignFilter, IDOtro: { ...foreignFilter.IDOtro, ID: "FR00000000000" } },
      { ...foreignFilter, IdSistemaInformatico: "XX" },
      { ...foreignFilter, NumeroInstalacion: "other" },
      { ...foreignFilter, NombreSistemaInformatico: "Other POS" },
      { ...foreignFilter, Version: "other" },
      { ...foreignFilter, TipoUsoPosibleSoloVerifactu: "N" as const },
      { ...foreignFilter, TipoUsoPosibleMultiOT: "N" as const },
      { ...foreignFilter, IndicadorMultiplesOT: "S" as const },
    ];
    for (const SistemaInformatico of nonmatchingForeignFilters) {
      expect(await serials({ ...base, SistemaInformatico })).toEqual([]);
    }
    expect(
      await serials({
        ...base,
        SistemaInformatico: {
          NombreRazon: "Waitron SL",
          NIF: "B12345674",
          IdSistemaInformatico: "77",
          NumeroInstalacion: "1",
        },
      }),
    ).toEqual([]);
    expect(
      await serials({
        ...base,
        SistemaInformatico: {
          NombreRazon: "Foreign Software",
          NIF: "89890001K",
          IdSistemaInformatico: "77",
          NumeroInstalacion: "2",
        },
      }),
    ).toEqual([]);
    expect(
      await serials({
        ...base,
        SistemaInformatico: {
          NombreRazon: "Foreign Software",
          IDOtro: foreignFilter.IDOtro,
          IdSistemaInformatico: "77",
          NumeroInstalacion: "2",
          NombreSistemaInformatico: second.SistemaInformatico.NombreSistemaInformatico,
          Version: second.SistemaInformatico.Version,
          TipoUsoPosibleSoloVerifactu: second.SistemaInformatico.TipoUsoPosibleSoloVerifactu,
          TipoUsoPosibleMultiOT: second.SistemaInformatico.TipoUsoPosibleMultiOT,
          IndicadorMultiplesOT: second.SistemaInformatico.IndicadorMultiplesOT,
        },
      }),
    ).toEqual(["A/2"]);

    const foreignExpanded = await aeat.client().consultar(cabecera, {
      ...base,
      SistemaInformatico: foreignFilter,
      DatosAdicionalesRespuesta: { MostrarSistemaInformatico: "S" },
    });
    expect(foreignExpanded.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toEqual(
      second.SistemaInformatico,
    );

    const noCountrySystem = {
      ...foreignSystemCommon,
      NombreRazon: "No-country Software",
      IDOtro: { IDType: "03", ID: "NO-COUNTRY-ID" },
      NumeroInstalacion: "3",
    };
    await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/3", "20-07-2026", "ref-three"),
          SistemaInformatico: noCountrySystem,
        },
      },
    ]);
    const noCountryExpanded = await aeat.client().consultar(cabecera, {
      ...base,
      SistemaInformatico: {
        NombreRazon: noCountrySystem.NombreRazon,
        IDOtro: noCountrySystem.IDOtro,
        IdSistemaInformatico: noCountrySystem.IdSistemaInformatico,
        NumeroInstalacion: noCountrySystem.NumeroInstalacion,
      },
      DatosAdicionalesRespuesta: { MostrarSistemaInformatico: "S" },
    });
    expect(noCountryExpanded.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toEqual(
      noCountrySystem,
    );
  });

  it("includes extra response fields only when the consulta requests them", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    const base = { Ejercicio: "2026", Periodo: "07" };
    const normal = await aeat.client().consultar(cabecera, base);
    expect(normal.registros[0]?.DatosRegistroFacturacion.NombreRazonEmisor).toBeUndefined();
    expect(normal.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toBeUndefined();
    const expanded = await aeat.client().consultar(cabecera, {
      ...base,
      DatosAdicionalesRespuesta: {
        MostrarNombreRazonEmisor: "S",
        MostrarSistemaInformatico: "S",
      },
    });
    expect(expanded.registros[0]?.DatosRegistroFacturacion.NombreRazonEmisor).toBe("Waitron SL");
    expect(expanded.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toMatchObject(
      SISTEMA,
    );
    const suppressed = await aeat.client().consultar(cabecera, {
      ...base,
      DatosAdicionalesRespuesta: {
        MostrarNombreRazonEmisor: "N",
        MostrarSistemaInformatico: "N",
      },
    });
    expect(suppressed.registros[0]?.DatosRegistroFacturacion.NombreRazonEmisor).toBeUndefined();
    expect(suppressed.registros[0]?.DatosRegistroFacturacion.SistemaInformatico).toBeUndefined();
    const request = serializeConsulta(cabecera, {
      ...base,
      DatosAdicionalesRespuesta: {
        MostrarNombreRazonEmisor: "S",
        MostrarSistemaInformatico: "S",
      },
    });
    const raw = await (await aeat.fetch("https://fake.aeat.test/soap", { body: request })).text();
    expect(raw).toContain("<sfRC:NombreRazonEmisor>Waitron SL</sfRC:NombreRazonEmisor>");
    expect(raw).toContain("<sfRC:SistemaInformatico><sf:NombreRazon>Waitron SL</sf:NombreRazon>");
  });

  it("escapes software text in an expanded fake consulta response", async () => {
    const aeat = createFakeAeat();
    const record = altaFixture("A/1");
    record.SistemaInformatico = { ...SISTEMA, NombreSistemaInformatico: "Waitron <&" };
    await aeat.client().submit(cabecera, [{ RegistroAlta: record }]);
    const request = serializeConsulta(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      DatosAdicionalesRespuesta: { MostrarSistemaInformatico: "S" },
    });
    const raw = await (await aeat.fetch("https://fake.aeat.test/soap", { body: request })).text();
    expect(raw).toContain(
      "<sf:NombreSistemaInformatico>Waitron &lt;&amp;</sf:NombreSistemaInformatico>",
    );
  });

  // handleConsulta must match the FULL identity (obligado NIF + NumSerieFactura +
  // FechaExpedicionFactura), not NumSerieFactura alone — otherwise a targeted Route B consulta can
  // return the wrong record, or several, when two different obligados (or two different
  // expedition dates) happen to reuse the same série.
  it("a targeted consulta matches on the full identity, not NumSerieFactura alone", async () => {
    const aeat = createFakeAeat();
    const otherCabecera = { ObligadoEmision: { NombreRazon: "Otro SL", NIF: "B99999997" } };
    // Three near-misses, each sharing exactly two of the three identity fields with the target
    // (NIF "89890001K" | "A/1" | "20-07-2026") — proving all three fields are actually compared,
    // not just a subset: a different obligado NIF, a different expedition date, and (this one)
    // the SAME NIF/fecha but a different NumSerieFactura.
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    await aeat.client().submit(otherCabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/1"),
          IDFactura: {
            IDEmisorFactura: "B99999997",
            NumSerieFactura: "A/1",
            FechaExpedicionFactura: "20-07-2026",
          },
          Huella: "H-OTHER-NIF",
        },
      },
    ]);
    await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/1", "21-07-2026"),
          Huella: "H-OTHER-FECHA",
        },
      },
    ]);
    await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/2"),
          Huella: "H-OTHER-SERIE",
        },
      },
    ]);

    const r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
      FechaExpedicionFactura: "20-07-2026",
    });
    expect(r.registros).toHaveLength(1);
    expect(r.registros[0]?.DatosRegistroFacturacion.Huella).toBe("H-A/1");
  });

  it("omits the optional duplicate-detail block in the duplicate_unknown case", async () => {
    const aeat = createFakeAeat();
    let wireResponse = "";
    const client = createClient({
      endpoint: "https://example.test/Verifactu",
      fetch: async (input, init) => {
        const response = await aeat.fetch(input, init);
        wireResponse = await response.clone().text();
        return response;
      },
    });
    await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    aeat.dropRegistroDuplicadoDetail(keyOf(altaFixture("A/1")));
    const again = await client.submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    expect(again.RespuestaLinea[0].CodigoErrorRegistro).toBe(3000);
    expect(again.RespuestaLinea[0].RegistroDuplicado).toBeUndefined();
    expect(wireResponse).not.toContain("<sfR:RegistroDuplicado>");
  });

  it("emits XSD-ordered duplicate details with a stable petition ID", async () => {
    const aeat = createFakeAeat();
    const wireResponses: string[] = [];
    const client = createClient({
      endpoint: "https://example.test/Verifactu",
      fetch: async (input, init) => {
        const response = await aeat.fetch(input, init);
        wireResponses.push(await response.clone().text());
        return response;
      },
    });
    const record = { RegistroAlta: altaFixture("A/DUP") };
    await client.submit(cabecera, [record]);
    const firstDuplicate = await client.submit(cabecera, [record]);
    const secondDuplicate = await client.submit(cabecera, [record]);

    const firstId =
      firstDuplicate.RespuestaLinea[0]?.RegistroDuplicado?.IdPeticionRegistroDuplicado;
    expect(firstId).toMatch(/^PET-\d{8}$/);
    expect(secondDuplicate.RespuestaLinea[0]?.RegistroDuplicado?.IdPeticionRegistroDuplicado).toBe(
      firstId,
    );
    expect(wireResponses[1]).toContain(
      `<sfR:RegistroDuplicado><sf:IdPeticionRegistroDuplicado>${firstId}</sf:IdPeticionRegistroDuplicado><sf:EstadoRegistroDuplicado>Correcta</sf:EstadoRegistroDuplicado></sfR:RegistroDuplicado>`,
    );
  });

  it("reports an annulled stored record as Anulada on resubmit", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    aeat.annul(keyOf(altaFixture("A/1")));
    const again = await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    expect(again.RespuestaLinea[0].RegistroDuplicado?.EstadoRegistroDuplicado).toBe("Anulada");
    expect(again.RespuestaLinea[0].RegistroDuplicado?.IdPeticionRegistroDuplicado).toBe(
      "PET-00000001",
    );
    expect(aeat.stored()[0]).toMatchObject({ tipo: "alta", huella: "H-A/1" });
  });
});

describe("fake AEAT — consulta imputation period", () => {
  it("filters the imputation period by operation date and falls back to issue date", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/OPERATION-DATE", "20-07-2026"),
          FechaOperacion: "30-06-2026",
        },
      },
      { RegistroAlta: altaFixture("A/ISSUE-DATE", "20-07-2026") },
    ]);

    const june = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "06",
    });
    expect(june.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/OPERATION-DATE",
    ]);

    const july = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
    });
    expect(july.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/ISSUE-DATE",
    ]);
  });

  it("keeps an accepted cancellation in the alta operation period", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/CANCELLED-PERIOD", "20-07-2026"),
          FechaOperacion: "30-06-2026",
        },
      },
    ]);
    await aeat
      .client()
      .submit(cabecera, [{ RegistroAnulacion: anulacionFixture("A/CANCELLED-PERIOD") }]);

    const june = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "06",
    });
    expect(june.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/CANCELLED-PERIOD",
    ]);
    expect(june.registros[0]?.EstadoRegistro).toBe("Anulado");

    const july = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
    });
    expect(july.ResultadoConsulta).toBe("SinDatos");
  });

  it("uses the cancelled invoice issue period when no alta is stored", async () => {
    const aeat = createFakeAeat();
    const response = await aeat.client().submit(cabecera, [
      {
        RegistroAnulacion: {
          ...anulacionFixture("A/NO-PRIOR", "20-07-2026"),
          SinRegistroPrevio: "S",
        },
      },
    ]);
    expect(response.EstadoEnvio).toBe("Correcto");

    const july = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
    });
    expect(july.registros.map((record) => record.IDFactura.NumSerieFactura)).toEqual([
      "A/NO-PRIOR",
    ]);
    expect(july.registros[0]?.EstadoRegistro).toBe("Anulado");
  });
});

describe("fake AEAT — consulta pagination + RefExterna echo + state hooks", () => {
  it("stores and echoes AEAT's observed reference trim while preserving U+00A0", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const space = " \t\nref inner space\n\t ";
    const nbsp = "\u00a0ref inner space\u00a0";
    const sent = [
      altaFixture("A/TRIM", "20-07-2026", space),
      altaFixture("A/NBSP", "20-07-2026", nbsp),
    ];
    const response = await client.submit(
      cabecera,
      sent.map((RegistroAlta) => ({ RegistroAlta })),
    );

    expect(response.RespuestaLinea.map((line) => line.RefExterna)).toEqual([
      "ref inner space",
      nbsp,
    ]);
    expect(aeat.stored().map((entry) => entry.refExterna)).toEqual(["ref inner space", nbsp]);
    const byReference = async (RefExterna: string) =>
      (await client.consultar(cabecera, { Ejercicio: "2026", Periodo: "07", RefExterna }))
        .registros;
    expect((await byReference(space)).map((entry) => entry.IDFactura.NumSerieFactura)).toEqual([
      "A/TRIM",
    ]);
    expect(
      (await byReference("ref inner space")).map((entry) => entry.IDFactura.NumSerieFactura),
    ).toEqual(["A/TRIM"]);
    expect((await byReference(nbsp)).map((entry) => entry.IDFactura.NumSerieFactura)).toEqual([
      "A/NBSP",
    ]);
    expect((await byReference("\u00a0ref inner space")).length).toBe(0);
    const consulted = await client.consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(consulted.registros.map((entry) => entry.DatosRegistroFacturacion.RefExterna)).toEqual([
      "ref inner space",
      nbsp,
    ]);

    const parsed = parseEnvio(serializeEnvio(cabecera, [{ RegistroAlta: sent[0]! }]));
    expect(parsed.registros[0]).toMatchObject({ RegistroAlta: { RefExterna: space } });
  });

  it("keeps a present all-whitespace reference distinct from an omitted reference", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    const response = await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/BLANK", "20-07-2026", " \t\n ") },
      { RegistroAlta: altaFixture("A/ABSENT") },
    ]);
    expect(response.RespuestaLinea.map((line) => line.RefExterna)).toEqual(["", undefined]);
    expect(aeat.stored().map((entry) => entry.refExterna)).toEqual(["", undefined]);
    const matched = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: " ",
    });
    expect(matched.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual(["A/BLANK"]);
    expect(matched.registros[0]?.DatosRegistroFacturacion.RefExterna).toBe("");
  });

  it("compares normalized cancellation references before deciding duplicate or replacement", async () => {
    const aeat = createFakeAeat();
    const client = aeat.client();
    await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/CANCEL-TRIM", "20-07-2026", " alta ") },
    ]);
    const cancellation = anulacionFixture("A/CANCEL-TRIM", "20-07-2026", "\t cancel \n");
    const first = await client.submit(cabecera, [{ RegistroAnulacion: cancellation }]);
    expect(first.RespuestaLinea[0]?.RefExterna).toBe("cancel");
    expect(aeat.stored()[0]).toMatchObject({ tipo: "anulacion", refExterna: "cancel" });

    const retry = await client.submit(cabecera, [
      { RegistroAnulacion: { ...cancellation, RefExterna: " cancel " } },
    ]);
    expect(retry.RespuestaLinea[0]?.CodigoErrorRegistro).toBe(3000);
    expect(retry.RespuestaLinea[0]?.RefExterna).toBe("cancel");
    expect(aeat.stored()[0]?.refExterna).toBe("cancel");
    const old = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: " alta ",
    });
    const current = await client.consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RefExterna: "\t cancel \n",
    });
    expect(old.ResultadoConsulta).toBe("SinDatos");
    expect(current.registros[0]?.DatosRegistroFacturacion.RefExterna).toBe("cancel");
  });

  it("paginates records after normalizing the reference filter", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 1 });
    const client = aeat.client();
    await client.submit(cabecera, [
      { RegistroAlta: altaFixture("A/PAGE-1", "20-07-2026", " shared ") },
      { RegistroAlta: altaFixture("A/PAGE-2", "20-07-2026", "\tshared\n") },
      { RegistroAlta: altaFixture("A/PAGE-3", "20-07-2026", "other") },
    ]);
    const filter = { Ejercicio: "2026", Periodo: "07", RefExterna: "\n shared \t" };
    const first = await client.consultar(cabecera, filter);
    expect(first.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual(["A/PAGE-1"]);
    expect(first.IndicadorPaginacion).toBe("S");
    const second = await client.consultar(cabecera, {
      ...filter,
      ClavePaginacion: first.ClavePaginacion,
    });
    expect(second.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual(["A/PAGE-2"]);
    expect(second.IndicadorPaginacion).toBe("N");
  });
  it("supports issuer date ranges and recipient-side consultas", async () => {
    const aeat = createFakeAeat();
    const recipient = { NombreRazon: "Cliente Uno", NIF: "11111111H" };
    const otherRecipient = { NombreRazon: "Cliente Dos", NIF: "22222222J" };
    const record = {
      ...altaFixture("A/1", "20-07-2026"),
      TipoFactura: "F1" as const,
      Destinatarios: { IDDestinatario: [recipient] },
    };
    const outsideRange = {
      ...altaFixture("A/2", "18-07-2026"),
      TipoFactura: "F1" as const,
      Destinatarios: { IDDestinatario: [recipient] },
    };
    const otherRecipientRecord = {
      ...altaFixture("A/3", "20-07-2026"),
      TipoFactura: "F1" as const,
      Destinatarios: { IDDestinatario: [otherRecipient] },
    };
    await aeat
      .client()
      .submit(cabecera, [
        { RegistroAlta: record },
        { RegistroAlta: outsideRange },
        { RegistroAlta: otherRecipientRecord },
      ]);

    const byRange = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      RangoFechaExpedicion: { Desde: "19-07-2026", Hasta: "21-07-2026" },
    });
    expect(byRange.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual([
      "A/1",
      "A/3",
    ]);

    const asRecipient = await aeat
      .client()
      .consultar(
        { Destinatario: recipient },
        { Ejercicio: "2026", Periodo: "07", Contraparte: cabecera.ObligadoEmision },
      );
    expect(asRecipient.registros.map((entry) => entry.IDFactura.NumSerieFactura)).toEqual([
      "A/1",
      "A/2",
    ]);
  });

  it("paginates consulta results via ClavePaginacion, ordered by insertion (presentation-date stand-in)", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 2 });
    for (const numSerie of ["A/1", "A/2", "A/3"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }

    const page1 = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(page1.registros).toHaveLength(2);
    expect(page1.IndicadorPaginacion).toBe("S");
    expect(page1.ClavePaginacion).toBeDefined();

    const page2 = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      ClavePaginacion: page1.ClavePaginacion,
    });
    expect(page2.registros).toHaveLength(1);
    expect(page2.IndicadorPaginacion).toBe("N");
    expect(page2.ClavePaginacion).toBeUndefined();
  });

  it("sweeps every page when a page ends on a record whose state is unknown", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 2 });
    for (const numSerie of ["A/1", "A/2", "A/3"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }
    aeat.annul(keyOf(altaFixture("A/2")));
    const client = createClient({
      endpoint: "https://fake.test/soap",
      fetch: async (url, init) => {
        const reply = await (await aeat.fetch(url, init)).text();
        return new Response(reply.replace(">Anulado<", ">Bloqueado<"));
      },
    });

    const read: string[] = [];
    const unread: (string | undefined)[] = [];
    let cursor: IDFactura | undefined;
    do {
      const page = await client.consultar(cabecera, {
        Ejercicio: "2026",
        Periodo: "07",
        ClavePaginacion: cursor,
      });
      read.push(...page.registros.map((r) => r.IDFactura.NumSerieFactura));
      unread.push(...page.registrosNoLeidos.map((r) => r.NumSerieFactura));
      cursor = page.ClavePaginacion;
    } while (cursor !== undefined);
    expect(read).toEqual(["A/1", "A/3"]);
    expect(unread).toEqual(["A/2"]);
  });

  it("reports no further pages when the filtered set exactly fills one page", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 2 });
    for (const numSerie of ["A/1", "A/2"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }
    const r = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(r.registros).toHaveLength(2);
    expect(r.IndicadorPaginacion).toBe("N");
    expect(r.ClavePaginacion).toBeUndefined();
  });

  // The ClavePaginacion cursor found at index 0 of the filtered set is the edge case that
  // distinguishes `idx >= 0` from an off-by-one `idx > 0`: both agree once idx is 1 or more.
  it("continues correctly when the ClavePaginacion cursor matches the very first record in the filtered set", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 1 });
    for (const numSerie of ["A/1", "A/2", "A/3"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }
    const page1 = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(page1.registros[0]?.IDFactura.NumSerieFactura).toBe("A/1");

    const page2 = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      ClavePaginacion: page1.ClavePaginacion,
    });
    expect(page2.registros[0]?.IDFactura.NumSerieFactura).toBe("A/2");
  });

  // Distinct from the pagination tests above (which all pin an explicit consultaPageSize): this
  // one exercises the UNSET-option default itself, so a mutant changing the `?? 2` fallback to
  // some other N is caught even though no test ever asserts the literal default value directly.
  it("defaults consultaPageSize to 2 when the option is not given", async () => {
    const aeat = createFakeAeat();
    for (const numSerie of ["A/1", "A/2", "A/3"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }
    const page1 = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(page1.registros).toHaveLength(2);
    expect(page1.IndicadorPaginacion).toBe("S");
  });

  it("falls back to the full filtered set when a ClavePaginacion cursor's record has since been forgotten", async () => {
    const aeat = createFakeAeat({ consultaPageSize: 2 });
    for (const numSerie of ["A/1", "A/2", "A/3"]) {
      await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture(numSerie) }]);
    }
    const page1 = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });

    aeat.forget(keyOf(altaFixture("A/2")));
    const page2 = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      ClavePaginacion: page1.ClavePaginacion,
    });
    expect(page2.registros.map((r) => r.IDFactura.NumSerieFactura)).toEqual(["A/1", "A/3"]);
  });

  it("a full-period sweep only returns records under the queried obligado's NIF", async () => {
    const aeat = createFakeAeat();
    const otherCabecera = { ObligadoEmision: { NombreRazon: "Otro SL", NIF: "B99999997" } };
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);
    await aeat.client().submit(otherCabecera, [
      {
        RegistroAlta: {
          ...altaFixture("A/2"),
          IDFactura: {
            IDEmisorFactura: "B99999997",
            NumSerieFactura: "A/2",
            FechaExpedicionFactura: "20-07-2026",
          },
          Huella: "H-OTHER-NIF",
        },
      },
    ]);

    const r = await aeat.client().consultar(cabecera, { Ejercicio: "2026", Periodo: "07" });
    expect(r.registros).toHaveLength(1);
    expect(r.registros[0]?.IDFactura.NumSerieFactura).toBe("A/1");
  });

  it("echoes RefExterna in the consulta DatosRegistroFacturacion", async () => {
    const aeat = createFakeAeat();
    await aeat
      .client()
      .submit(cabecera, [{ RegistroAlta: altaFixture("A/1", "20-07-2026", "reg-uuid-1") }]);

    const r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
    });
    // Exact-shape equality (not just a `.RefExterna` property check) also pins that no stray
    // content lands in DatosRegistroFacturacion alongside it.
    expect(r.registros[0]?.DatosRegistroFacturacion).toEqual({
      RefExterna: "reg-uuid-1",
      Huella: "H-A/1",
      TipoHuella: "01",
    });
  });

  it("omits RefExterna from DatosRegistroFacturacion when the record has none", async () => {
    const aeat = createFakeAeat();
    await aeat.client().submit(cabecera, [{ RegistroAlta: altaFixture("A/1") }]);

    const r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
    });
    // Exact-shape equality: no RefExterna key at all, and nothing else sneaks in either.
    expect(r.registros[0]?.DatosRegistroFacturacion).toEqual({
      Huella: "H-A/1",
      TipoHuella: "01",
    });
  });

  it("setConsultaState/forget drive the drift and no-trace cases", async () => {
    const aeat = createFakeAeat();
    const alta = altaFixture("A/1", "20-07-2026", "reg-uuid-1");
    await aeat.client().submit(cabecera, [{ RegistroAlta: alta }]);

    aeat.setConsultaState(keyOf(alta), "AceptadoConErrores");
    let r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
    });
    expect(r.registros[0]?.EstadoRegistro).toBe("AceptadoConErrores");

    aeat.forget(keyOf(alta));
    r = await aeat.client().consultar(cabecera, {
      Ejercicio: "2026",
      Periodo: "07",
      NumSerieFactura: "A/1",
    });
    expect(r.ResultadoConsulta).toBe("SinDatos");
    expect(r.registros).toHaveLength(0);
  });

  it("setConsultaState and forget are no-ops for a key that was never stored", async () => {
    const aeat = createFakeAeat();
    expect(() =>
      aeat.setConsultaState("89890001K|A/9|20-07-2026", "AceptadoConErrores"),
    ).not.toThrow();
    expect(() => aeat.forget("89890001K|A/9|20-07-2026")).not.toThrow();
    expect(aeat.stored()).toEqual([]);
  });

  it("rejects an obsolete consulta state supplied by untyped JavaScript", async () => {
    const aeat = createFakeAeat();
    const alta = altaFixture("A/1");
    await aeat.client().submit(cabecera, [{ RegistroAlta: alta }]);
    expect(() => aeat.setConsultaState(keyOf(alta), "Correcta" as never)).toThrow(
      "Invalid consulta record state: Correcta",
    );
  });
});

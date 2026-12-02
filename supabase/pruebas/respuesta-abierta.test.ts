// Pruebas de la pregunta abierta final (etapa "abierta", entre "exposicion" y "resultado"): validación
// (TextoAbierto y ValidadorDeRespuesta), guardado en perfil_participante.respuesta_abierta sin tocar otras
// columnas, flujo de etapas y que el texto nunca salga en logs ni en errores. responder-etapa y avanzar-etapa
// se prueban de punta a punta con un pase real y PostgREST simulado con un fetch falso.
// Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/respuesta-abierta.test.ts
import assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno = { serve: () => {} };
const { TextoAbierto, ValidadorDeRespuesta, SIGUIENTE_ETAPA } = await import("../functions/_shared/respuestas.ts");
const { ETAPAS } = await import("../functions/_shared/progreso.ts");
const { PaseParticipante } = await import("../functions/_shared/pase.ts");
const responder = (await import("../functions/responder-etapa/index.ts")).manejar;
const avanzar = (await import("../functions/avanzar-etapa/index.ts")).manejar;
const { ContenidoDeEtapa } = await import("../functions/contenido-etapa/index.ts");
const { ClienteRest } = await import("../functions/_shared/supabase.ts");

const ORIGEN = "https://ejemplo.github.io";
const SECRETO = "s".repeat(40);
const CODIGO = "P-AAAAAAAA";
const SECRETO_ESCRITO = "Me fijé en la voz robótica de Lupita";

type Fila = Record<string, unknown>;
let perfil: Fila, progreso: Fila, parches: { tabla: string; filtros: Record<string, string>; cuerpo: Fila }[], fallarPerfil: boolean;
function reiniciar(etapa = "abierta") {
  perfil = { codigo_participante: CODIGO, carrera: "TI", edad: 22, semestre: 9, deepfakes_previos: true, respuesta_abierta: null };
  progreso = { etapa, orden_ciego: ["a1111111-1111-4111-8111-111111111111"], posicion_ciega: 1, orden_evaluacion: null, posicion_evaluacion: 0, actualizado_en: new Date(0).toISOString() };
  parches = []; fallarPerfil = false;
}

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  const metodo = init?.method ?? "GET";
  const tabla = url.pathname.replace("/rest/v1/", "");
  const filtros = Object.fromEntries(url.searchParams);
  if (metodo === "GET") {
    if (tabla === "config_acceso") return Response.json([{ sesiones_validas_desde: new Date(0).toISOString() }]);
    if (tabla === "sesiones_activas") return Response.json([{ numero: 7, registrada_en: new Date(0).toISOString() }]);
    if (tabla === "participantes") return Response.json([{ codigo_participante: CODIGO }]);
    if (tabla === "progreso_participante") return Response.json([progreso]);
  }
  if (metodo === "PATCH") {
    const cuerpo = JSON.parse(String(init!.body));
    parches.push({ tabla, filtros, cuerpo });
    if (tabla === "perfil_participante") {
      if (fallarPerfil) return new Response(`{"message":"falla con ${cuerpo.respuesta_abierta}"}`, { status: 500 });
      if (filtros.codigo_participante !== `eq.${CODIGO}`) return Response.json([]);
      Object.assign(perfil, cuerpo);
      return Response.json([{ codigo_participante: CODIGO }]);
    }
    if (tabla === "progreso_participante") {
      if (filtros.etapa !== `eq.${progreso.etapa}`) return Response.json([]);
      Object.assign(progreso, cuerpo);
      return Response.json([{ etapa: progreso.etapa }]);
    }
  }
  throw new Error("no simulado " + metodo + " " + url.pathname);
}) as typeof fetch;

const entorno: Record<string, string> = {
  ORIGEN_PERMITIDO: ORIGEN, SUPABASE_URL: "https://proyecto.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "eyJservicio.falso.x", TOKEN_SECRETO: SECRETO,
};
const pase = (await new PaseParticipante(SECRETO).emitir()).token;
async function pedir(manejar: typeof responder, funcion: string, cuerpo: unknown) {
  const r = await manejar(new Request(`https://proyecto.supabase.co/functions/v1/${funcion}`, {
    method: "POST", body: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo),
    headers: { Origin: ORIGEN, "Content-Type": "application/json", Authorization: `Bearer ${pase}` },
  }), (n) => entorno[n]);
  return { estado: r.status, texto: await r.text() };
}
const contestar = (cuerpo: unknown) => pedir(responder, "responder-etapa", cuerpo);

// Todo lo que las funciones escriben en consola, para comprobar que el texto nunca aparece.
const registros: string[] = [];
const errorOriginal = console.error;
console.error = (...a: unknown[]) => { registros.push(a.map(String).join(" ")); };

let fallas = 0;
async function prueba(nombre: string, fn: () => Promise<void>) {
  reiniciar();
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("TextoAbierto: recorta, vacío o solo espacios → null, 500 caracteres sí y 501 no", async () => {
  assert.deepEqual(TextoAbierto.normalizar("  hola \n"), { texto: "hola" });
  assert.deepEqual(TextoAbierto.normalizar(" \n\t "), { texto: null });
  assert.deepEqual(TextoAbierto.normalizar(""), { texto: null });
  assert.deepEqual(TextoAbierto.normalizar(null), { texto: null });
  assert.equal(TextoAbierto.normalizar("x".repeat(500))!.texto!.length, 500);
  assert.equal(TextoAbierto.normalizar("x".repeat(501)), null);
  assert.deepEqual(TextoAbierto.normalizar(`   ${"x".repeat(500)}   `), { texto: "x".repeat(500) }, "los espacios recortados no cuentan");
  // Se cuentan caracteres (como char_length de Postgres), no unidades UTF-16: 500 emojis caben.
  assert.ok(TextoAbierto.normalizar("😀".repeat(500)));
  assert.equal(TextoAbierto.normalizar("😀".repeat(501)), null);
  assert.equal(TextoAbierto.normalizar("a\u0000b"), null, "NUL no cabe en text");
  for (const malo of [5, true, ["x"], { t: "x" }, undefined]) assert.equal(TextoAbierto.normalizar(malo), null);
});

await prueba("ValidadorDeRespuesta: en «abierta» exactamente { etapa, texto }", async () => {
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "abierta", texto: " voz " }, "abierta")!.texto, "voz");
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "abierta", texto: "" }, "abierta")!.texto, null);
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "abierta" }, "abierta"), null);
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "abierta", texto: "x", si: true }, "abierta"), null);
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "abierta", texto: "x" }, "resultado"), null, "solo en su etapa");
  assert.equal(ValidadorDeRespuesta.validar({ etapa: "exposicion", si: true }, "abierta"), null);
});

await prueba("flujo: exposicion → abierta → resultado; abierta está antes del resultado en ETAPAS", async () => {
  assert.equal(SIGUIENTE_ETAPA.exposicion, "abierta");
  assert.equal(SIGUIENTE_ETAPA.abierta, "resultado");
  assert.ok(ETAPAS.indexOf("exposicion") < ETAPAS.indexOf("abierta") && ETAPAS.indexOf("abierta") < ETAPAS.indexOf("resultado"));
  reiniciar("exposicion");
  perfil.deepfakes_previos = null;
  const r = await contestar({ etapa: "exposicion", si: false });
  assert.deepEqual([r.estado, JSON.parse(r.texto)], [200, { etapa: "abierta" }], "deepfakes previos ya no lleva al resultado");
  assert.equal(progreso.etapa, "abierta");
});

await prueba("contenido-etapa en «abierta» no calcula ni manda el resultado (solo { etapa })", async () => {
  const p = { etapa: "abierta", orden: [], posicion: 0, ordenEvaluacion: ["a1111111-1111-4111-8111-111111111111"], posicionEvaluacion: 1, actualizadoEnMs: 0 };
  const r = await new ContenidoDeEtapa(new ClienteRest("https://proyecto.supabase.co", "eyJservicio.falso.x")).de(CODIGO, p as never, 0);
  assert.deepEqual(r, { etapa: "abierta" });
});

await prueba("guarda el texto recortado solo en respuesta_abierta de su código y pasa a «resultado»", async () => {
  const r = await contestar({ etapa: "abierta", texto: `  ${SECRETO_ESCRITO}\n` });
  assert.deepEqual([r.estado, JSON.parse(r.texto)], [200, { etapa: "resultado" }]);
  assert.equal(perfil.respuesta_abierta, SECRETO_ESCRITO);
  const p = parches.find((x) => x.tabla === "perfil_participante")!;
  assert.deepEqual(Object.keys(p.cuerpo), ["respuesta_abierta"], "no pisa otras columnas");
  assert.equal(p.filtros.codigo_participante, `eq.${CODIGO}`);
  assert.deepEqual([perfil.carrera, perfil.edad, perfil.deepfakes_previos], ["TI", 22, true]);
  assert.equal(progreso.etapa, "resultado");
  assert.ok(!r.texto.includes("Lupita"));
});

await prueba("vacío o solo espacios: guarda NULL y avanza (la pregunta es opcional)", async () => {
  perfil.respuesta_abierta = "de un intento anterior";
  const r = await contestar({ etapa: "abierta", texto: "   \n " });
  assert.equal(r.estado, 200);
  assert.equal(perfil.respuesta_abierta, null);
  assert.equal(progreso.etapa, "resultado");
});

await prueba("más de 500 caracteres: 400, no guarda ni avanza", async () => {
  const r = await contestar({ etapa: "abierta", texto: "x".repeat(501) });
  assert.deepEqual([r.estado, JSON.parse(r.texto)], [400, { error: "solicitud_invalida" }]);
  assert.equal(parches.length, 0);
  assert.equal(progreso.etapa, "abierta");
});

await prueba("no se salta ni se repite: desde otra etapa, o ya contestada, 400 sin guardar", async () => {
  reiniciar("exposicion");
  assert.equal((await contestar({ etapa: "abierta", texto: "x" })).estado, 400);
  reiniciar("resultado");
  assert.equal((await contestar({ etapa: "abierta", texto: "x" })).estado, 400);
  assert.equal(parches.length, 0);
});

await prueba("avanzar-etapa no permite saltarse la pregunta abierta ni volver atrás", async () => {
  for (const etapa of ["exposicion", "abierta", "resultado"]) {
    reiniciar(etapa);
    for (const cuerpo of [{ accion: "comenzar" }, { accion: "avanzar" }, { etapa: "resultado" }]) {
      assert.equal((await pedir(avanzar, "avanzar-etapa", cuerpo)).estado, 400);
    }
    assert.equal(progreso.etapa, etapa);
    assert.equal(parches.length, 0);
  }
});

await prueba("el texto nunca sale en logs ni en la respuesta, aunque falle la base", async () => {
  registros.length = 0;
  fallarPerfil = true;
  const r = await contestar({ etapa: "abierta", texto: SECRETO_ESCRITO });
  assert.equal(r.estado, 503);
  assert.equal(progreso.etapa, "abierta", "sin guardar no avanza");
  assert.ok(registros.length > 0, "el error sí se registra (con etiqueta fija)");
  assert.ok(registros.every((l) => !l.includes("Lupita") && !l.includes("voz")), registros.join("\n"));
  assert.ok(!r.texto.includes("Lupita"));
  // Ni con una petición de más de 500 caracteres ni con JSON roto.
  await contestar({ etapa: "abierta", texto: `${SECRETO_ESCRITO} ${"x".repeat(600)}` });
  await contestar(`{"etapa":"abierta","texto":"${SECRETO_ESCRITO}`);
  assert.ok(registros.every((l) => !l.includes("Lupita")));
});

console.error = errorOriginal;
console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

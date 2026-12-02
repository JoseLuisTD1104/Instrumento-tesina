// Pruebas de lo que el servidor deja precargar: "video-firmado" firma solo el actual, el N+1 y el N+2 del
// propio orden del participante (nunca uno pasado, el N+3 ni uno ajeno), y "feed-videos" manda del N+2 solo
// { id }. Pase real; PostgREST y Storage se simulan con un fetch falso.
// Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/precarga-videos.test.ts
import assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno = { serve: () => {} };
const { PaseParticipante } = await import("../functions/_shared/pase.ts");
const { FaseDeVideos } = await import("../functions/_shared/progreso.ts");
const firmar = (await import("../functions/video-firmado/index.ts")).manejar;
const feed = (await import("../functions/feed-videos/index.ts")).manejar;

const ORIGEN = "https://ejemplo.github.io";
const SECRETO = "s".repeat(40);
const V = [0, 1, 2, 3, 4, 5].map((n) => `a${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`);
const AJENO = "b0000000-0000-4000-8000-000000000000";

type Fila = Record<string, unknown>;
let progreso: Fila, publicados: Set<string>, firmadas: string[];
function reiniciar(etapa = "ciega", posicion = 1) {
  progreso = {
    etapa, orden_ciego: V, posicion_ciega: etapa === "ciega" ? posicion : V.length,
    orden_evaluacion: etapa === "evaluacion" ? [...V].reverse() : null, posicion_evaluacion: etapa === "evaluacion" ? posicion : 0,
    actualizado_en: new Date(0).toISOString(),
  };
  publicados = new Set([...V, AJENO]);
  firmadas = [];
}

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  const tabla = url.pathname.replace("/rest/v1/", "");
  if (url.pathname.startsWith("/storage/v1/object/sign/videos/")) {
    const ruta = decodeURIComponent(url.pathname.replace("/storage/v1/object/sign/videos/", ""));
    firmadas.push(ruta);
    return Response.json({ signedURL: `/object/sign/videos/${ruta}?token=t` });
  }
  if ((init?.method ?? "GET") !== "GET") throw new Error("no simulado");
  if (tabla === "config_acceso") return Response.json([{ sesiones_validas_desde: new Date(0).toISOString() }]);
  if (tabla === "sesiones_activas") return Response.json([{ numero: 3, registrada_en: new Date(0).toISOString() }]);
  if (tabla === "participantes") return Response.json([{ codigo_participante: "P-AAAAAAAA" }]);
  if (tabla === "progreso_participante") return Response.json([progreso]);
  if (tabla === "comentarios") return Response.json([]);
  if (tabla === "videos") {
    const f = url.searchParams.get("id")!;
    const ids = f.startsWith("in.(") ? f.slice(4, -1).split(",") : [f.slice(3)];
    const columnas = url.searchParams.get("select")!.split(",");
    const fila = (i: string): Fila => ({ id: i, ruta_archivo: `${i}.mp4`, usuario: "x", descripcion: "d" });
    // Como PostgREST: solo las columnas pedidas.
    return Response.json(ids.filter((i) => publicados.has(i)).map((i) => Object.fromEntries(columnas.map((c) => [c, fila(i)[c] ?? null]))));
  }
  throw new Error("no simulado " + url.pathname);
}) as typeof fetch;

const entorno: Record<string, string> = {
  ORIGEN_PERMITIDO: ORIGEN, SUPABASE_URL: "https://proyecto.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "eyJservicio.falso.x", TOKEN_SECRETO: SECRETO,
};
const pase = (await new PaseParticipante(SECRETO).emitir()).token;
const cabeceras = { Origin: ORIGEN, "Content-Type": "application/json", Authorization: `Bearer ${pase}` };
const pedirFirma = async (id: string) => (await firmar(new Request("https://p/functions/v1/video-firmado", {
  method: "POST", headers: cabeceras, body: JSON.stringify({ id }),
}), (n) => entorno[n])).status;
const pedirFeed = async () => {
  const r = await feed(new Request("https://p/functions/v1/feed-videos", { headers: cabeceras }), (n) => entorno[n]);
  return await r.json() as { videos: Fila[]; precarga: Fila[]; posicion: number };
};

let fallas = 0;
async function prueba(nombre: string, fn: () => Promise<void>) {
  reiniciar();
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("FaseDeVideos: visibles = actual y N+1; precargables suma solo el N+2", async () => {
  const p = { etapa: "ciega", orden: V, posicion: 1, ordenEvaluacion: null, posicionEvaluacion: 0, actualizadoEnMs: 0 };
  assert.deepEqual(FaseDeVideos.CIEGA.visibles(p as never), [V[1], V[2]]);
  assert.deepEqual(FaseDeVideos.CIEGA.precargables(p as never), [V[1], V[2], V[3]]);
  assert.deepEqual(FaseDeVideos.CIEGA.soloPrecarga(p as never), [V[3]]);
  assert.deepEqual(FaseDeVideos.CIEGA.precargables({ ...p, etapa: "conoce" } as never), []);
  assert.deepEqual(FaseDeVideos.CIEGA.soloPrecarga({ ...p, posicion: 4 } as never), [], "al final no hay N+2");
});

await prueba("video-firmado: firma actual, N+1 y N+2; rechaza el ya visto, el N+3 y uno ajeno", async () => {
  assert.deepEqual(await Promise.all([V[1], V[2], V[3]].map(pedirFirma)), [200, 200, 200]);
  assert.deepEqual(await Promise.all([V[0], V[4], V[5], AJENO].map(pedirFirma)), [400, 400, 400, 400]);
  assert.deepEqual(firmadas.sort(), [V[1], V[2], V[3]].map((i) => `${i}.mp4`).sort());
});

await prueba("video-firmado: el N+2 sin publicar no se firma; fuera de las fases de video, nada", async () => {
  publicados.delete(V[3]);
  assert.equal(await pedirFirma(V[3]), 400);
  reiniciar("conoce");
  assert.equal(await pedirFirma(V[1]), 400);
  assert.equal(firmadas.length, 0);
});

await prueba("feed-videos: videos = actual y N+1 con sus datos; precarga = solo { id } del N+2", async () => {
  const r = await pedirFeed();
  assert.deepEqual(r.videos.map((v) => v.id), [V[1], V[2]]);
  assert.deepEqual(r.precarga, [{ id: V[3] }], "sin descripción, usuario ni ruta");
  assert.ok(!JSON.stringify(r).includes(".mp4"), "nunca la ruta del archivo");
});

await prueba("feed-videos: al final del orden o con el N+2 sin publicar, precarga vacía", async () => {
  reiniciar("ciega", 4);
  assert.deepEqual((await pedirFeed()).precarga, []);
  reiniciar();
  publicados.delete(V[3]);
  assert.deepEqual((await pedirFeed()).precarga, []);
});

await prueba("evaluación: precarga del N+2 de orden_evaluacion; el orden ciego no cambia", async () => {
  reiniciar("evaluacion", 0);
  const ordenCiego = [...(progreso.orden_ciego as string[])];
  const r = await pedirFeed();
  const ev = [...V].reverse();
  assert.deepEqual(r.videos, [{ id: ev[0] }, { id: ev[1] }]);
  assert.deepEqual(r.precarga, [{ id: ev[2] }]);
  assert.equal(await pedirFirma(ev[2]), 200);
  assert.equal(await pedirFirma(ev[3]), 400);
  assert.deepEqual(progreso.orden_ciego, ordenCiego);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

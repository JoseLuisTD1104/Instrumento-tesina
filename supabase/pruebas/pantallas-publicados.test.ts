// Pruebas de la regla de "¿conoces?", "¿harías?" y "¿deepfake?": una tarjeta por cada video PUBLICADO, con la
// miniatura de su fotograma; uno no publicado no sale en ninguna. contenido-etapa (lo que se ve) y
// responder-etapa (lo que se guarda) usan el mismo conjunto. PostgREST y Storage se simulan con un fetch falso.
// Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/pantallas-publicados.test.ts
import assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno = { serve: () => {} };
const { ContenidoDeEtapa } = await import("../functions/contenido-etapa/index.ts");
const { ContestadorDeEtapa } = await import("../functions/responder-etapa/index.ts");
const { PantallasDeVideos, clasificarConoce } = await import("../functions/_shared/reconocimiento.ts");
const { ClienteRest } = await import("../functions/_shared/supabase.ts");

const id = (n: number, p: string) => `${p}${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
const V = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => id(n, "a")); // V[0]..V[8]
const A = V.map((_, i) => id(i + 1, "b"));
const mini = (i: number) => `miniaturas/${id(i + 1, "c")}.jpg`;
const CODIGO = "P-AAAAAAAA";

type Fila = Record<string, unknown>;
let videos: Fila[], firmaFalla: Set<string>, firmados: string[], insertados: { tabla: string; filas: Fila[] }[], etapa: string;
/** 8 publicados (V0..V7) con miniatura y actor interno; V8 sin publicar. */
function reiniciar() {
  videos = V.map((v, i) => ({ id: v, actor_id: A[i], miniatura_ruta: mini(i), publicado: i < 8 }));
  firmaFalla = new Set(); firmados = []; insertados = []; etapa = "conoce";
}

function coincide(f: Fila, p: URLSearchParams) {
  for (const [k, v] of p) {
    if (["select", "order", "limit"].includes(k)) continue;
    if (v.startsWith("eq.")) { if (String(f[k]) !== v.slice(3)) return false; }
    else if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(f[k]))) return false; }
    else throw new Error("filtro no simulado " + v);
  }
  return true;
}

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  const metodo = init?.method ?? "GET";
  if (url.pathname === "/storage/v1/object/sign/reconocimiento") {
    const { paths } = JSON.parse(String(init!.body));
    firmados.push(...paths);
    // Storage responde por objeto: uno inexistente trae error y sin signedURL.
    return Response.json(paths.map((p: string) => firmaFalla.has(p)
      ? { path: p, error: "Object not found", signedURL: null }
      : { path: p, signedURL: `/object/sign/reconocimiento/${p}?token=t` }));
  }
  const tabla = url.pathname.replace("/rest/v1/", "");
  if (tabla === "videos" && metodo === "GET") return Response.json(videos.filter((f) => coincide(f, url.searchParams)));
  if (metodo === "POST") { insertados.push({ tabla, filas: JSON.parse(String(init!.body)) }); return new Response(null, { status: 201 }); }
  if (tabla === "progreso_participante" && metodo === "PATCH") return Response.json([{ etapa }]);
  throw new Error("no simulado " + metodo + " " + url.pathname);
}) as typeof fetch;

const servicio = new ClienteRest("https://proyecto.supabase.co", "eyJservicio.falso.x");
const progreso = (e: string, orden: string[]) => ({ etapa: e, orden, posicion: orden.length, ordenEvaluacion: null, posicionEvaluacion: 0, actualizadoEnMs: 0 });
const avisos: string[] = [];
const contenido = new ContenidoDeEtapa(servicio, (e: string) => avisos.push(e));
const ver = async (e: string, orden: string[]) => await contenido.de(CODIGO, progreso(e, orden) as never, 0) as Record<string, { id: string; cara_url?: string | null; miniatura_url?: string | null }[]>;
const contestar = (e: string, orden: string[], marcados: string[]) =>
  new ContestadorDeEtapa(servicio).contestar({ codigo: CODIGO, progreso: progreso(e, orden) } as never,
    { etapa: e, marcados, ninguno: marcados.length === 0, si: null } as never, 0);

let fallas = 0;
async function prueba(nombre: string, fn: () => Promise<void>) {
  reiniciar();
  avisos.length = 0;
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

// Causa de "menos de 8 tarjetas": antes el conjunto era el orden_ciego del participante, una foto fija de los
// videos publicados AL REGISTRARSE. Un participante registrado con 5 publicados veía 5 aunque hoy haya 8.
const ORDEN_VIEJO = [V[4], V[0], V[2], V[1], V[3]];

await prueba("8 publicados → 8 tarjetas en «¿conoces?» aunque el participante se registró con 5", async () => {
  const r = await ver("conoce", ORDEN_VIEJO);
  assert.equal(r.actores.length, 8);
  assert.deepEqual(r.actores.map((t) => t.id).sort(), A.slice(0, 8).sort());
  assert.ok(r.actores.every((t) => t.cara_url!.includes("/sign/reconocimiento/miniaturas/")), "miniatura del fotograma, nunca caras/");
  assert.ok(!firmados.some((p) => p.startsWith("caras/")));
  assert.deepEqual(avisos, []);
});

for (const e of ["convencio", "memoria"]) {
  await prueba(`«${e}»: los 8 publicados, primero los de su orden_ciego y luego los nuevos; nunca el no publicado`, async () => {
    const r = await ver(e, ORDEN_VIEJO);
    assert.equal(r.videos.length, 8);
    assert.deepEqual(r.videos.slice(0, 5).map((v) => v.id), ORDEN_VIEJO);
    assert.ok(!r.videos.some((v) => v.id === V[8]));
    assert.ok(r.videos.every((v) => v.miniatura_url!.includes("/miniaturas/")));
    // Orden estable: recargar da lo mismo.
    assert.deepEqual((await ver(e, ORDEN_VIEJO)).videos.map((v) => v.id), r.videos.map((v) => v.id));
  });
}

await prueba("despublicar quita el video de las tres pantallas y conserva su actor; republicar no duplica", async () => {
  videos[2].publicado = false;
  const antes = { actor: videos[2].actor_id, mini: videos[2].miniatura_ruta };
  assert.ok(!(await ver("conoce", ORDEN_VIEJO)).actores.some((t) => t.id === A[2]));
  for (const e of ["convencio", "memoria"]) assert.ok(!(await ver(e, ORDEN_VIEJO)).videos.some((v) => v.id === V[2]));
  assert.equal(videos[2].actor_id, antes.actor);
  videos[2].publicado = true;
  const r = await ver("conoce", ORDEN_VIEJO);
  assert.equal(r.actores.length, 8);
  assert.equal(new Set(r.actores.map((t) => t.id)).size, 8, "sin tarjetas repetidas");
  assert.deepEqual({ actor: videos[2].actor_id, mini: videos[2].miniatura_ruta }, antes);
});

await prueba("firma fallida de una miniatura: las demás siguen, esa va con URL null y queda registrada", async () => {
  firmaFalla.add(mini(3));
  const r = await ver("conoce", ORDEN_VIEJO);
  assert.equal(r.actores.length, 8, "no se pierde ninguna tarjeta");
  assert.equal(r.actores.find((t) => t.id === A[3])!.cara_url, null);
  assert.equal(r.actores.filter((t) => t.cara_url).length, 7);
  assert.deepEqual(avisos, ["miniaturas_sin_firma_1"]);
  const g = await ver("memoria", ORDEN_VIEJO);
  assert.equal(g.videos.find((v) => v.id === V[3])!.miniatura_url, null);
});

await prueba("publicado sin actor o sin miniatura: no se oculta en silencio (aviso); sin actor no puede tener tarjeta", async () => {
  videos[5].actor_id = null;
  videos[6].miniatura_ruta = null;
  const r = await ver("conoce", ORDEN_VIEJO);
  assert.equal(r.actores.length, 7);
  assert.equal(r.actores.find((t) => t.id === A[6])!.cara_url, null);
  assert.ok(avisos.includes("conoce_videos_publicados_sin_actor_1"));
  assert.ok(avisos.includes("videos_publicados_sin_miniatura_1"));
  const g = await ver("convencio", ORDEN_VIEJO);
  assert.equal(g.videos.length, 8, "en las cuadrículas ningún publicado se quita");
});

await prueba("dos videos con el mismo actor: una tarjeta y aviso de repetido", async () => {
  const c = clasificarConoce([
    { id: V[0], actor_id: A[0], miniatura_ruta: mini(0) }, { id: V[1], actor_id: A[0], miniatura_ruta: mini(1) },
  ] as never);
  assert.equal(c.tarjetas.length, 1);
  assert.equal(c.repetidos, 1);
});

await prueba("PantallasDeVideos.ordenar: sin repetidos aunque orden_ciego repita o traiga borrados", async () => {
  const pub = videos.filter((v) => v.publicado) as never[];
  const r = await PantallasDeVideos.ordenar(CODIGO, [V[1], V[1], id(77, "a"), V[8]], pub);
  assert.equal(r.length, 8);
  assert.equal(r[0].id, V[1]);
  assert.equal(new Set(r.map((v: { id: string }) => v.id)).size, 8);
});

await prueba("responder «conoce»: guarda una fila por cada uno de los 8 actores mostrados; rechaza el no publicado", async () => {
  etapa = "convencio";
  assert.equal(await contestar("conoce", ORDEN_VIEJO, [A[7]]), "convencio");
  const filas = insertados[0].filas;
  assert.equal(filas.length, 8);
  assert.equal(filas.find((f) => f.actor_id === A[7])!.conoce, true);
  insertados.length = 0;
  assert.equal(await contestar("conoce", ORDEN_VIEJO, [A[8]]), null, "actor de un video no publicado");
  assert.equal(insertados.length, 0);
});

await prueba("responder «convencio»/«memoria»: una fila por cada publicado, posición = lugar en la cuadrícula", async () => {
  etapa = "revelacion";
  assert.equal(await contestar("convencio", ORDEN_VIEJO, [V[6]]), "revelacion");
  const filas = insertados[0].filas;
  const vistos = (await ver("convencio", ORDEN_VIEJO)).videos.map((v) => v.id);
  assert.deepEqual(filas.map((f) => f.video_id), vistos);
  assert.deepEqual(filas.map((f) => f.posicion), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(filas.find((f) => f.video_id === V[6])!.marcado, true);
  insertados.length = 0;
  assert.equal(await contestar("memoria", ORDEN_VIEJO, [V[8]]), null, "video no publicado");
  assert.equal(insertados.length, 0);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

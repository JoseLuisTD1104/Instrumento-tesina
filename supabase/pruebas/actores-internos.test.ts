// Pruebas de revisar_actores y reemplazar_actores (actores-internos.ts) con datos inventados. PostgREST y
// Storage se simulan con un fetch falso, incluida la llave foránea videos.actor_id → actores (409 al borrar
// un actor todavía enlazado). Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/actores-internos.test.ts
import assert from "node:assert/strict";

const { ReemplazoDeActores, PlanDeActores } = await import("../functions/_shared/actores-internos.ts");
const { aliasInterno } = await import("../functions/_shared/reconocimiento.ts");
const { ClienteRest } = await import("../functions/_shared/supabase.ts");

const u = (p: string, n: number) => `${p}${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
const [V1, V2, V3, V4, V_BORRADO] = [1, 2, 3, 4, 9].map((n) => u("a", n));
const [A, B, C, I3, I9] = [1, 2, 3, 4, 5].map((n) => u("b", n));
const cara = (id: string) => `caras/${id.replace("b", "c")}.jpg`;
const mini = (id: string) => `miniaturas/${id.replace("a", "d")}.jpg`;

type Fila = Record<string, unknown>;
let actores: Fila[], videos: Fila[], conoce: Fila[], copiados: string[][], borradosStorage: string[];
function reiniciar() {
  actores = [
    { id: A, alias: "Actor A", cara_ruta: cara(A) }, // manual, en V1
    { id: B, alias: "Actor B", cara_ruta: cara(B) }, // manual, en V2 (sin miniatura)
    { id: C, alias: "Actor C", cara_ruta: cara(C) }, // manual, sin video
    { id: I3, alias: aliasInterno(V3), cara_ruta: cara(I3) }, // interno correcto de V3
    { id: I9, alias: aliasInterno(V_BORRADO), cara_ruta: cara(I9) }, // interno de un video borrado
  ];
  videos = [
    { id: V1, actor_id: A, miniatura_ruta: mini(V1) },
    { id: V2, actor_id: B, miniatura_ruta: null },
    { id: V3, actor_id: I3, miniatura_ruta: mini(V3) },
    { id: V4, actor_id: null, miniatura_ruta: mini(V4) },
  ];
  conoce = [
    { codigo_participante: "P-AAAAAAAA", actor_id: A, conoce: true },
    { codigo_participante: "P-AAAAAAAB", actor_id: A, conoce: false },
    { codigo_participante: "P-AAAAAAAA", actor_id: C, conoce: false },
    { codigo_participante: "P-AAAAAAAA", actor_id: I3, conoce: true },
    { codigo_participante: "P-AAAAAAAA", actor_id: I9, conoce: false },
  ];
  copiados = []; borradosStorage = [];
}

function coincide(f: Fila, p: URLSearchParams) {
  for (const [k, v] of p) {
    if (["select", "order", "limit"].includes(k)) continue;
    if (v === "is.null") { if (f[k] != null) return false; }
    else if (v.startsWith("eq.")) { if (String(f[k]) !== v.slice(3)) return false; }
    else if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(f[k]))) return false; }
    else throw new Error("filtro no simulado " + v);
  }
  return true;
}

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  const metodo = init?.method ?? "GET";
  const cuerpo = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.pathname === "/storage/v1/object/copy") { copiados.push([cuerpo.sourceKey, cuerpo.destinationKey]); return Response.json({}); }
  if (url.pathname === "/storage/v1/object/reconocimiento" && metodo === "DELETE") { borradosStorage.push(...cuerpo.prefixes); return Response.json([]); }
  const tabla = url.pathname.replace("/rest/v1/", "");
  const filas = { actores, videos, respuestas_conoce: conoce }[tabla]!;
  const sel = filas.filter((f) => coincide(f, url.searchParams));
  if (metodo === "GET") {
    if (new Headers(init?.headers).get("Prefer") === "count=exact") {
      return new Response("[]", { headers: { "Content-Range": `0-0/${sel.length}` } });
    }
    return Response.json(sel);
  }
  if (metodo === "PATCH") { for (const f of sel) Object.assign(f, cuerpo); return Response.json(sel.map((f) => ({ id: f.id }))); }
  if (metodo === "POST") { filas.push(cuerpo); return new Response(null, { status: 201 }); }
  if (metodo === "DELETE") {
    // Llave foránea: no se puede borrar un actor que un video todavía usa.
    if (tabla === "actores" && sel.some((a) => videos.some((v) => v.actor_id === a.id))) return new Response("{}", { status: 409 });
    filas.splice(0, filas.length, ...filas.filter((f) => !sel.includes(f)));
    return new Response(null, { status: 204 });
  }
  throw new Error("no simulado " + metodo + " " + url.pathname);
}) as typeof fetch;

const servicio = new ClienteRest("https://proyecto.supabase.co", "eyJservicio.falso.x");
let fallas = 0;
async function prueba(nombre: string, fn: () => Promise<void>) {
  reiniciar();
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("plan: viejos = manuales y sueltos; interno correcto se conserva", async () => {
  const p = new PlanDeActores(actores as never, videos as never);
  assert.deepEqual(p.viejos.map((a: { id: string }) => a.id), [A, B, C, I9]);
  assert.deepEqual(p.porCrear.map((v: { id: string }) => v.id), [V1, V4]);
  assert.deepEqual(p.sinMiniatura.map((v: { id: string }) => v.id), [V2]);
});

await prueba("revisar: dice qué se pierde y no cambia nada", async () => {
  const antes = JSON.stringify({ actores, videos, conoce });
  const r = await new ReemplazoDeActores(servicio).revisar();
  assert.deepEqual(r, {
    actores_viejos: [{ alias: "Actor A", videos: 1 }, { alias: "Actor B", videos: 1 }, { alias: "Actor C", videos: 0 }, { alias: aliasInterno(V_BORRADO), videos: 0 }],
    respuestas_conoce: 4, videos_con_actor_viejo: 2, videos_sin_miniatura: 1, actores_internos_a_crear: 2,
  });
  assert.equal(JSON.stringify({ actores, videos, conoce }), antes);
  assert.equal(copiados.length + borradosStorage.length, 0);
});

await prueba("reemplazar: borra viejos (filas, fotos y respuestas) y crea un interno por video con miniatura", async () => {
  const r = await new ReemplazoDeActores(servicio).reemplazar();
  assert.deepEqual(r, {
    enlaces_quitados: 2, respuestas_conoce_borradas: 4, actores_borrados: 4, caras_borradas: 4,
    actores_internos_creados: 2, videos_sin_miniatura: 1, fallas: [],
  });
  // Fotos viejas fuera de Storage; ninguna miniatura borrada.
  assert.deepEqual(borradosStorage.sort(), [cara(A), cara(B), cara(C), cara(I9)].sort());
  // Solo queda la respuesta del interno correcto.
  assert.deepEqual(conoce.map((f) => f.actor_id), [I3]);
  // V1 y V4: actor interno con alias propio y cara = copia de SU miniatura; V3 intacto; V2 sin actor.
  const porVideo = (id: string) => actores.find((a) => a.id === videos.find((v) => v.id === id)!.actor_id);
  for (const v of [V1, V4]) {
    assert.equal(porVideo(v)!.alias, aliasInterno(v));
    assert.ok(copiados.some(([o, d]) => o === mini(v) && d === porVideo(v)!.cara_ruta));
  }
  assert.equal(videos.find((v) => v.id === V3)!.actor_id, I3);
  assert.equal(videos.find((v) => v.id === V2)!.actor_id, null);
  assert.equal(actores.length, 3);
});

await prueba("reemplazar es repetible: la segunda vez no hay nada que hacer", async () => {
  await new ReemplazoDeActores(servicio).reemplazar();
  const r = await new ReemplazoDeActores(servicio).revisar();
  assert.deepEqual(r.actores_viejos, []);
  assert.equal(r.actores_internos_a_crear, 0);
  const otra = await new ReemplazoDeActores(servicio).reemplazar();
  assert.equal(otra.actores_borrados + otra.actores_internos_creados + otra.enlaces_quitados, 0);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

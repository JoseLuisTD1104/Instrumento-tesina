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
let actores: Fila[], videos: Fila[], conoce: Fila[], copiados: string[][], borradosStorage: string[], fallarCopia: boolean;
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
  copiados = []; borradosStorage = []; fallarCopia = false;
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
  if (url.pathname === "/storage/v1/object/copy" && fallarCopia) return new Response("{}", { status: 500 });
  if (url.pathname === "/storage/v1/object/copy") { copiados.push([cuerpo.sourceKey, cuerpo.destinationKey]); return Response.json({}); }
  if (url.pathname === "/storage/v1/object/reconocimiento" && metodo === "DELETE") { borradosStorage.push(...cuerpo.prefixes); return Response.json([]); }
  const tabla = url.pathname.replace("/rest/v1/", "");
  const filas = { actores, videos, respuestas_conoce: conoce }[tabla]!;
  if (metodo === "POST" && tabla === "actores" && actores.some((a) => a.alias === cuerpo.alias)) return new Response("{}", { status: 409 });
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
    enlaces_quitados: 1, respuestas_conoce_borradas: 4, actores_borrados: 4, caras_borradas: 4,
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

await prueba("caso real: videos 5–7 con Actor A/B/C pasan a auto-… con copia de su miniatura; 8 y 9 intactos", async () => {
  const [V5, V6, V7, V8, V9] = [5, 6, 7, 8, 9].map((n) => u("e", n));
  const [I8, I9b] = [8, 9].map((n) => u("f", n));
  actores = [
    { id: A, alias: "Actor A", cara_ruta: "caras/7371e7a2-c338-4801-931b-55753be92bb4.jpg" },
    { id: B, alias: "Actor B", cara_ruta: "caras/f1030887-8529-4b52-9d47-590ca8c7cf0b.jpg" },
    { id: C, alias: "Actor C", cara_ruta: "caras/c0665cbd-36d8-4b2d-908a-365d558115a9.jpg" },
    { id: I8, alias: aliasInterno(V8), cara_ruta: cara(I8) },
    { id: I9b, alias: aliasInterno(V9), cara_ruta: cara(I9b) },
  ];
  videos = [
    { id: V5, actor_id: C, miniatura_ruta: mini(V5) }, { id: V6, actor_id: B, miniatura_ruta: mini(V6) },
    { id: V7, actor_id: A, miniatura_ruta: mini(V7) }, { id: V8, actor_id: I8, miniatura_ruta: mini(V8) },
    { id: V9, actor_id: I9b, miniatura_ruta: mini(V9) },
  ];
  conoce = [{ actor_id: A }, { actor_id: B }, { actor_id: C }, { actor_id: I8 }];
  const r = await new ReemplazoDeActores(servicio).reemplazar();
  assert.equal(r.actores_internos_creados, 3);
  assert.equal(r.actores_borrados, 3);
  assert.equal(r.respuestas_conoce_borradas, 3);
  assert.deepEqual(r.fallas, []);
  assert.deepEqual(borradosStorage.sort(), [
    "caras/7371e7a2-c338-4801-931b-55753be92bb4.jpg", "caras/c0665cbd-36d8-4b2d-908a-365d558115a9.jpg",
    "caras/f1030887-8529-4b52-9d47-590ca8c7cf0b.jpg",
  ]);
  for (const v of videos) {
    const a = actores.find((x) => x.id === v.actor_id)!;
    assert.equal(a.alias, aliasInterno(v.id as string));
    assert.match(String(a.cara_ruta), /^caras\/[0-9a-f-]{36}\.jpg$/);
  }
  assert.equal(videos.find((v) => v.id === V8)!.actor_id, I8);
  assert.deepEqual(copiados.map(([o]) => o).sort(), [mini(V5), mini(V6), mini(V7)].sort());
  assert.deepEqual(conoce.map((f) => f.actor_id), [I8]);
});

await prueba("si no se puede copiar la miniatura, el video conserva su actor viejo y este no se borra", async () => {
  fallarCopia = true;
  const r = await new ReemplazoDeActores(servicio).reemplazar();
  assert.ok(r.fallas.includes("actor_interno_no_creado"));
  assert.ok(r.fallas.includes("actor_en_uso"));
  assert.equal(videos.find((v) => v.id === V1)!.actor_id, A, "nunca queda sin actor a la mitad");
  assert.ok(actores.some((a) => a.id === A));
  assert.ok(conoce.some((f) => f.actor_id === A), "las respuestas de un actor en uso no se tocan");
});

await prueba("un interno suelto con el mismo alias se borra antes de crear el nuevo", async () => {
  const suelto = u("b", 7);
  actores.push({ id: suelto, alias: aliasInterno(V1), cara_ruta: cara(suelto) });
  const r = await new ReemplazoDeActores(servicio).reemplazar();
  assert.deepEqual(r.fallas, []);
  const a = actores.find((x) => x.id === videos.find((v) => v.id === V1)!.actor_id)!;
  assert.equal(a.alias, aliasInterno(V1));
  assert.notEqual(a.id, suelto);
});

await prueba("asegurarInterno + borrarSiViejo: cambia un video y borra su viejo solo si quedó libre", async () => {
  const rem = new ReemplazoDeActores(servicio);
  const v1 = videos.find((v) => v.id === V1)!;
  assert.equal(await rem.asegurarInterno({ ...v1 } as never), "creado");
  assert.equal(await rem.borrarSiViejo(A), true);
  assert.ok(!actores.some((a) => a.id === A));
  assert.ok(!conoce.some((f) => f.actor_id === A));
  assert.deepEqual(borradosStorage, [cara(A)]);
  // Un interno en uso no se borra; tampoco se vuelve a crear.
  const nuevo = v1.actor_id as string;
  assert.equal(await rem.borrarSiViejo(nuevo), false);
  assert.equal(await rem.asegurarInterno({ ...v1 } as never), "existente");
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

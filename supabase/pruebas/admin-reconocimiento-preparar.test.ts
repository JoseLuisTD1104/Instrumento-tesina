// Pruebas de la acción preparar_video de admin-reconocimiento con datos inventados. PostgREST, Auth y Storage
// se simulan con un fetch falso. Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/admin-reconocimiento-preparar.test.ts
import assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno = { serve: () => {} };
const { manejar } = await import("../functions/admin-reconocimiento/index.ts");

const ORIGEN = "https://ejemplo.github.io";
const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const V_NUEVO = "a1111111-1111-4111-8111-111111111111";
const V_LISTO = "a2222222-2222-4222-8222-222222222222";
const V_SOLO_ACTOR = "a3333333-3333-4333-8333-333333333333";
const A_EXISTENTE = "b1111111-1111-4111-8111-111111111111";
const M_EXISTENTE = "miniaturas/c1111111-1111-4111-8111-111111111111.jpg";
// JPEG mínimo: firma ff d8 ff y relleno.
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)));

type Fila = Record<string, unknown>;
const A_VIEJO = A_EXISTENTE.replace("b1", "b2");
const CARA_VIEJA = "caras/7371e7a2-c338-4801-931b-55753be92bb4.jpg";
let videos: Fila[], actores: Fila[], conoce: Fila[], subidos: string[], borrados: string[], copiados: string[][], usuario: string, ganarCarrera: boolean;
function reiniciar() {
  videos = [
    { id: V_NUEVO, actor_id: null, miniatura_ruta: null },
    { id: V_LISTO, actor_id: A_EXISTENTE, miniatura_ruta: M_EXISTENTE },
    { id: V_SOLO_ACTOR, actor_id: A_VIEJO, miniatura_ruta: null },
  ];
  // V_LISTO ya tiene su actor interno; V_SOLO_ACTOR tiene un actor viejo (manual, con foto de cuerpo completo).
  actores = [
    { id: A_EXISTENTE, alias: "auto-a22222222222", cara_ruta: "caras/c2222222-2222-4222-8222-222222222222.jpg" },
    { id: A_VIEJO, alias: "Actor A", cara_ruta: CARA_VIEJA },
  ];
  conoce = [{ codigo_participante: "P-AAAAAAAA", actor_id: A_VIEJO, conoce: true }];
  subidos = []; borrados = []; copiados = []; usuario = ADMIN; ganarCarrera = false;
}

function coincide(f: Fila, p: URLSearchParams) {
  for (const [k, v] of p) {
    if (["select", "order", "limit"].includes(k)) continue;
    if (v === "is.null") { if (f[k] != null) return false; } else if (v.startsWith("eq.")) { if (String(f[k]) !== v.slice(3)) return false; } else if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(f[k]))) return false; } else throw new Error("filtro " + v);
  }
  return true;
}

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  const metodo = init?.method ?? "GET";
  if (url.pathname === "/auth/v1/user") return Response.json({ id: usuario });
  if (url.pathname.startsWith("/storage/v1/object/reconocimiento/") && metodo === "POST") {
    subidos.push(decodeURIComponent(url.pathname.replace("/storage/v1/object/reconocimiento/", "")));
    return Response.json({});
  }
  if (url.pathname === "/storage/v1/object/copy" && metodo === "POST") {
    const { bucketId, sourceKey, destinationKey } = JSON.parse(String(init!.body));
    assert.equal(bucketId, "reconocimiento");
    copiados.push([sourceKey, destinationKey]);
    return Response.json({ Key: destinationKey });
  }
  if (url.pathname === "/storage/v1/object/reconocimiento" && metodo === "DELETE") {
    borrados.push(...JSON.parse(String(init!.body)).prefixes);
    return Response.json([]);
  }
  const tabla = url.pathname.replace("/rest/v1/", "");
  const filas = { videos, actores, respuestas_conoce: conoce }[tabla]!;
  if (metodo === "GET") {
    const sel = filas.filter((f) => coincide(f, url.searchParams));
    if (new Headers(init?.headers).get("Prefer") === "count=exact") return new Response("[]", { headers: { "Content-Range": `0-0/${sel.length}` } });
    return Response.json(sel);
  }
  if (metodo === "POST") { actores.push(JSON.parse(String(init!.body))); return new Response(null, { status: 201 }); }
  if (metodo === "DELETE") {
    const sel = filas.filter((f) => coincide(f, url.searchParams));
    if (tabla === "actores" && sel.some((a) => videos.some((v) => v.actor_id === a.id))) return new Response("{}", { status: 409 });
    filas.splice(0, filas.length, ...filas.filter((f) => !sel.includes(f)));
    return new Response(null, { status: 204 });
  }
  if (metodo === "PATCH") {
    if (ganarCarrera && "actor_id" in JSON.parse(String(init!.body))) {
      // Otra petición enlazó un actor justo antes: la condición actor_id=is.null ya no se cumple.
      videos.find((v) => v.id === url.searchParams.get("id")!.slice(3))!.actor_id = A_EXISTENTE;
    }
    const sel = filas.filter((f) => coincide(f, url.searchParams));
    for (const f of sel) Object.assign(f, JSON.parse(String(init!.body)));
    return Response.json(sel.map((f) => ({ id: f.id })));
  }
  throw new Error("no simulado " + metodo + " " + url.pathname);
}) as typeof fetch;

const entorno: Record<string, string> = {
  ORIGEN_PERMITIDO: ORIGEN, SUPABASE_URL: "https://proyecto.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "eyJservicio.falso.x", ADMIN_UID: ADMIN,
};
async function pedir(cuerpo: unknown) {
  const r = await manejar(new Request("https://proyecto.supabase.co/functions/v1/admin-reconocimiento", {
    method: "POST", body: JSON.stringify(cuerpo),
    headers: { Origin: ORIGEN, "Content-Type": "application/json", apikey: "sb_publishable_falsa", Authorization: "Bearer eyJtoken.del.administrador" },
  }), (n) => entorno[n]);
  return { estado: r.status, cuerpo: await r.json() };
}

let fallas = 0;
async function prueba(nombre: string, fn: () => Promise<void>) {
  reiniciar();
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("video sin nada: crea miniatura y actor interno con una copia de la miniatura y lo enlaza", async () => {
  const r = await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG });
  assert.deepEqual(r, { estado: 200, cuerpo: { ok: true, miniatura: "creada", actor: "creado" } });
  const v = videos.find((x) => x.id === V_NUEVO)!;
  assert.match(String(v.miniatura_ruta), /^miniaturas\/.+\.jpg$/);
  assert.equal(actores.length, 3);
  const nuevo = actores.at(-1)!;
  assert.equal(v.actor_id, nuevo.id);
  assert.equal(nuevo.alias, "auto-a11111111111");
  assert.match(String(nuevo.cara_ruta), /^caras\/.+\.jpg$/);
  assert.equal(subidos.length, 1, "solo se sube la miniatura");
  assert.deepEqual(copiados, [[v.miniatura_ruta, nuevo.cara_ruta]], "la cara es copia de la miniatura");
  assert.equal(borrados.length, 0);
});

await prueba("video ya preparado: no sube ni cambia nada", async () => {
  const r = await pedir({ accion: "preparar_video", video_id: V_LISTO, imagen: JPEG });
  assert.deepEqual(r.cuerpo, { ok: true, miniatura: "existente", actor: "existente" });
  assert.equal(subidos.length, 0);
  assert.equal(actores.length, 2);
  assert.equal(videos[1].actor_id, A_EXISTENTE);
  assert.equal(videos[1].miniatura_ruta, M_EXISTENTE);
});

await prueba("video con actor viejo: lo cambia por su actor interno y borra el viejo, su foto y sus respuestas", async () => {
  const r = await pedir({ accion: "preparar_video", video_id: V_SOLO_ACTOR, imagen: JPEG });
  assert.deepEqual(r.cuerpo, { ok: true, miniatura: "creada", actor: "creado" });
  const nuevo = actores.find((a) => a.id === videos[2].actor_id)!;
  assert.equal(nuevo.alias, "auto-a33333333333");
  assert.deepEqual(copiados, [[videos[2].miniatura_ruta, nuevo.cara_ruta]]);
  assert.ok(!actores.some((a) => a.id === A_VIEJO));
  assert.deepEqual(borrados, [CARA_VIEJA]);
  assert.equal(conoce.length, 0);
});

await prueba("un actor viejo que comparte otro video no se borra hasta quedar libre", async () => {
  videos.push({ id: "a4444444-4444-4444-8444-444444444444", actor_id: A_VIEJO, miniatura_ruta: null });
  const r = await pedir({ accion: "preparar_video", video_id: V_SOLO_ACTOR, imagen: JPEG });
  assert.equal(r.cuerpo.actor, "creado");
  assert.ok(actores.some((a) => a.id === A_VIEJO));
  assert.equal(conoce.length, 1);
  assert.equal(borrados.length, 0);
});

await prueba("si otro enlazó un actor a la vez, se borra el actor y la cara recién creados", async () => {
  ganarCarrera = true;
  const r = await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG });
  assert.equal(r.cuerpo.actor, "existente");
  assert.equal(videos[0].actor_id, A_EXISTENTE);
  assert.equal(actores.length, 2);
  assert.ok(borrados.some((b) => b.startsWith("caras/")));
});

await prueba("rechaza imagen no válida, video inexistente, campos de más y a quien no es administrador", async () => {
  assert.equal((await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: btoa("no es imagen ni jpeg") })).estado, 400);
  assert.equal((await pedir({ accion: "preparar_video", video_id: "a9999999-1111-4111-8111-111111111111", imagen: JPEG })).estado, 404);
  assert.equal((await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG, actor_id: A_EXISTENTE })).estado, 400);
  usuario = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  assert.equal((await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG })).estado, 401);
  assert.equal(subidos.length, 0);
});

await prueba("respaldo: video sin miniatura recibe miniaturas/respaldo/ y su actor interno ligado a ella", async () => {
  const r = await pedir({ accion: "respaldar_miniatura", video_id: V_NUEVO, imagen: JPEG });
  assert.deepEqual(r, { estado: 200, cuerpo: { ok: true, miniatura: "creada", actor: "creado" } });
  assert.match(String(videos[0].miniatura_ruta), /^miniaturas\/respaldo\/[0-9a-f-]{36}\.jpg$/);
  assert.equal(actores.find((a) => a.id === videos[0].actor_id)!.alias, "auto-a11111111111");
  assert.deepEqual(copiados.map(([o]) => o), [videos[0].miniatura_ruta]);
});

await prueba("respaldo: nunca pisa una miniatura existente", async () => {
  const r = await pedir({ accion: "respaldar_miniatura", video_id: V_LISTO, imagen: JPEG });
  assert.deepEqual(r.cuerpo, { ok: true, miniatura: "existente", actor: "existente" });
  assert.equal(videos[1].miniatura_ruta, M_EXISTENTE);
  assert.equal(subidos.length, 0);
});

await prueba("el fotograma reemplaza la miniatura de respaldo, borra la anterior y conserva el actor interno", async () => {
  await pedir({ accion: "respaldar_miniatura", video_id: V_NUEVO, imagen: JPEG });
  const respaldo = String(videos[0].miniatura_ruta);
  const actor = videos[0].actor_id;
  const r = await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG });
  assert.deepEqual(r.cuerpo, { ok: true, miniatura: "reemplazada", actor: "existente" });
  assert.match(String(videos[0].miniatura_ruta), /^miniaturas\/[0-9a-f-]{36}\.jpg$/);
  assert.ok(borrados.includes(respaldo));
  assert.equal(videos[0].actor_id, actor, "el actor sigue: en «¿conoces?» se ve la miniatura nueva");
});

await prueba("asegurar_actor: video publicado con miniatura y sin actor recibe su actor interno sin imagen nueva", async () => {
  videos[0].miniatura_ruta = M_EXISTENTE.replace("c1111111", "c9999999");
  const r = await pedir({ accion: "asegurar_actor", video_id: V_NUEVO });
  assert.deepEqual(r, { estado: 200, cuerpo: { ok: true, actor: "creado", miniatura: true } });
  assert.equal(actores.find((a) => a.id === videos[0].actor_id)!.alias, "auto-a11111111111");
  assert.equal(subidos.length, 0, "no sube nada: copia la miniatura que ya tiene");
  assert.deepEqual(copiados.map(([o]) => o), [videos[0].miniatura_ruta]);
});

await prueba("asegurar_actor: sin miniatura no crea nada y lo dice; 404 y 400 como las demás", async () => {
  assert.deepEqual((await pedir({ accion: "asegurar_actor", video_id: V_NUEVO })).cuerpo, { ok: true, actor: "existente", miniatura: false });
  assert.equal(actores.length, 2);
  assert.equal((await pedir({ accion: "asegurar_actor", video_id: "a9999999-1111-4111-8111-111111111111" })).estado, 404);
  assert.equal((await pedir({ accion: "asegurar_actor", video_id: V_NUEVO, imagen: JPEG })).estado, 400);
});

await prueba("subir → preparar; quitar y volver a publicar → preparar otra vez: sin actores ni miniaturas duplicados", async () => {
  await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG });
  const despues = { actores: actores.length, mini: videos[0].miniatura_ruta, actor: videos[0].actor_id, subidos: subidos.length };
  for (let i = 0; i < 3; i++) {
    assert.deepEqual((await pedir({ accion: "preparar_video", video_id: V_NUEVO, imagen: JPEG })).cuerpo,
      { ok: true, miniatura: "existente", actor: "existente" });
    assert.deepEqual((await pedir({ accion: "asegurar_actor", video_id: V_NUEVO })).cuerpo, { ok: true, actor: "existente", miniatura: true });
  }
  assert.deepEqual({ actores: actores.length, mini: videos[0].miniatura_ruta, actor: videos[0].actor_id, subidos: subidos.length }, despues);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

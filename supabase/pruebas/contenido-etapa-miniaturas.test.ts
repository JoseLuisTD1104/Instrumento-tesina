// Pruebas de las cuadrículas "convencio" y "memoria" de contenido-etapa con datos inventados: cada video lleva
// su miniatura firmada; sin miniatura, la cara de su actor; sin ninguna, null (ningún video se quita).
// Ejecutar desde la raíz del repositorio:
//   node --experimental-strip-types --no-warnings supabase/pruebas/contenido-etapa-miniaturas.test.ts
import assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno = { serve: () => {} };
const { ContenidoDeEtapa } = await import("../functions/contenido-etapa/index.ts");
const { ClienteRest } = await import("../functions/_shared/supabase.ts");

const URL_PROYECTO = "https://proyecto.supabase.co";
const id = (n: number, p = "a") => `${p}${n}${"0".repeat(7 - String(n).length)}-0000-4000-8000-000000000000`;
const V1 = id(1), V2 = id(2), V3 = id(3), V4 = id(4), V5 = id(5), A2 = id(2, "b"), A3 = id(3, "b"), A4 = id(4, "b");
const videos = [
  { id: V1, actor_id: null, miniatura_ruta: `miniaturas/${id(9, "c")}.jpg` },
  { id: V2, actor_id: A2, miniatura_ruta: null }, // sin miniatura, con actor interno
  { id: V3, actor_id: null, miniatura_ruta: null }, // sin nada
  { id: V4, actor_id: A3, miniatura_ruta: `miniaturas/${id(6, "c")}.jpg` }, // actor interno y miniatura
  { id: V5, actor_id: A4, miniatura_ruta: `miniaturas/respaldo/${id(5, "c")}.jpg` }, // con miniatura de respaldo
];
const actores = [{ id: A2, alias: "auto-x", cara_ruta: `caras/${id(8, "c")}.jpg` }, { id: A3, alias: "auto-y", cara_ruta: `caras/${id(7, "c")}.jpg` }];
const firmados: string[][] = [];

globalThis.fetch = (async (entrada: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(entrada));
  if (url.pathname === "/storage/v1/object/sign/reconocimiento") {
    const { paths } = JSON.parse(String(init!.body));
    firmados.push(paths);
    return Response.json(paths.map((p: string) => ({ path: p, signedURL: `/object/sign/reconocimiento/${p}?token=t` })));
  }
  const tabla = url.pathname.replace("/rest/v1/", "");
  const ids = (url.searchParams.get("id") ?? "").replace(/^in\.\(|\)$/g, "").split(",");
  const filas = (tabla === "videos" ? videos : actores).filter((f) => ids.includes(f.id));
  return Response.json(filas);
}) as typeof fetch;

const contenido = new ContenidoDeEtapa(new ClienteRest(URL_PROYECTO, "eyJservicio.falso.x"));
const progreso = (etapa: string) => ({ etapa, orden: [V3, V1, V2], posicion: 3, ordenEvaluacion: null, posicionEvaluacion: 0, actualizadoEnMs: 0 });

let fallas = 0;
const { tarjetasConoce, actoresVisiblesDe } = await import("../functions/_shared/reconocimiento.ts");
try {
  firmados.length = 0;
  const orden = [V1, V2, V3, V4, V5];
  const r = await contenido.de("P-AAAAAAAA", { ...progreso("conoce"), orden } as never, 0) as { actores: { id: string; cara_url: string }[] };
  // Una tarjeta por video con actor Y miniatura; su imagen es la miniatura del video, nunca una cara.
  assert.deepEqual(r.actores.map((a) => a.id).sort(), [A3, A4].sort());
  assert.ok(r.actores.every((a) => a.cara_url.includes("/sign/reconocimiento/miniaturas/")));
  const porActor = new Map(r.actores.map((a) => [a.id, a.cara_url]));
  assert.ok(porActor.get(A3)!.endsWith(`miniaturas/${id(6, "c")}.jpg?token=t`));
  assert.ok(porActor.get(A4)!.includes("/miniaturas/respaldo/"));
  assert.ok(!firmados.flat().some((p) => p.startsWith("caras/")), "nunca firma fotos de actores");
  // responder-etapa valida y guarda con el mismo conjunto que se mostró.
  const vids = orden.map((i) => videos.find((v) => v.id === i)!);
  assert.deepEqual(actoresVisiblesDe(vids as never).sort(), [A3, A4].sort());
  assert.deepEqual(tarjetasConoce(vids as never).map((t: { actor_id: string }) => t.actor_id), [A3, A4]);
  console.log("ok    conoce: miniaturas de los videos, sin fotos de actores ni videos sin miniatura");
} catch (e) {
  fallas++;
  console.log("FALLA conoce\n", e);
}
for (const etapa of ["convencio", "memoria"]) {
  try {
    firmados.length = 0;
    const r = await contenido.de("P-AAAAAAAA", progreso(etapa) as never, 0) as { videos: { id: string; miniatura_url: string | null }[] };
    assert.deepEqual(r.videos.map((v) => v.id), [V3, V1, V2], "mismo orden y ningún video quitado");
    const [v3, v1, v2] = r.videos;
    assert.ok(v1.miniatura_url?.includes(`/sign/reconocimiento/miniaturas/`), "miniatura propia firmada");
    assert.ok(v2.miniatura_url?.includes(`/sign/reconocimiento/caras/`), "sin miniatura: cara de su actor");
    assert.equal(v3.miniatura_url, null, "sin miniatura ni actor: null");
    assert.ok(!firmados.flat().some((p) => p.includes(id(7, "c"))), "no firma caras de actores ajenos al orden");
    console.log("ok   ", etapa);
  } catch (e) {
    fallas++;
    console.log("FALLA", etapa, "\n", e);
  }
}
console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) throw new Error("pruebas fallidas");

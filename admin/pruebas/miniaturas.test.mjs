// Pruebas de la lógica de miniaturas del panel (admin/js/miniaturas.js) con datos inventados. Carga los
// scripts del panel en un contexto aislado de Node; el navegador, Storage y el servidor se simulan.
// Ejecutar desde la raíz del repositorio:
//   node admin/pruebas/miniaturas.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const contexto = vm.createContext({ console, URL, Blob, TextDecoder, btoa, atob, setTimeout, clearTimeout });
for (const archivo of ["videos.js", "formulario-video.js", "reconocimiento.js", "miniaturas.js"]) {
  vm.runInContext(readFileSync(new URL(`../js/${archivo}`, import.meta.url), "utf8"), contexto, { filename: archivo });
}
const C = (nombre) => vm.runInContext(nombre, contexto);
const { LectorDeCodec, GeneradorDeMiniatura, ErrorDeCaptura, FallaDeMiniatura, ServicioDeMiniaturas, InformeDeMiniaturas } = Object.fromEntries(
  ["LectorDeCodec", "GeneradorDeMiniatura", "ErrorDeCaptura", "FallaDeMiniatura", "ServicioDeMiniaturas", "InformeDeMiniaturas"].map((n) => [n, C(n)]),
);

/** Bytes de un MP4 mínimo inventado: ftyp con marca "avc1" (no es el códec) y una caja stsd con `codigo`. */
function mp4(codigo) {
  const ascii = (t) => [...t].map((c) => c.charCodeAt(0));
  return new Uint8Array([
    0, 0, 0, 24, ...ascii("ftypisom"), 0, 0, 2, 0, ...ascii("isomavc1"),
    0, 0, 0, 40, ...ascii("stsd"), 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 24, ...ascii(codigo), ...new Array(16).fill(0),
  ]);
}
const ascii = (t) => new Uint8Array([...t].map((c) => c.charCodeAt(0)));

let fallas = 0;
async function prueba(nombre, fn) {
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("reintentos: 1 s, luego 0.5 s, 2 s y 0.1 s; en un video corto, su mitad", () => {
  assert.deepEqual([...GeneradorDeMiniatura.INSTANTES], [1, 0.5, 2, 0.1]);
  assert.equal(GeneradorDeMiniatura.instante(1, 10), 1);
  assert.equal(GeneradorDeMiniatura.instante(2, 1.5), 0.75);
  assert.equal(GeneradorDeMiniatura.instante(1, NaN), 0);
});

await prueba("error del <video>: nombre, código y mensaje exactos", () => {
  assert.equal(GeneradorDeMiniatura.describirError({ code: 4, message: "DEMUXER_ERROR_NO_SUPPORTED_STREAMS" }),
    "MEDIA_ERR_SRC_NOT_SUPPORTED (4): DEMUXER_ERROR_NO_SUPPORTED_STREAMS");
  assert.equal(GeneradorDeMiniatura.describirError({ code: 3, message: "" }), "MEDIA_ERR_DECODE (3)");
  assert.equal(GeneradorDeMiniatura.describirError(null), null);
});

await prueba("códec: lee stsd (no la marca de ftyp), WebM y desconocido", () => {
  assert.equal(LectorDeCodec.desdeBytes(mp4("hvc1")).nombre, "H.265/HEVC");
  assert.equal(LectorDeCodec.desdeBytes(mp4("apcn")).codigo, "apcn");
  assert.equal(LectorDeCodec.desdeBytes(mp4("avc1")).nombre, "H.264/AVC");
  assert.equal(LectorDeCodec.desdeBytes(ascii("\x1aE\xdf\xa3....V_VP9....")).nombre, "VP9");
  assert.equal(LectorDeCodec.desdeBytes(ascii("ftypisomavc1 sin stsd")), null, "la marca avc1 de ftyp no es el códec");
});

await prueba("códec: soporte del navegador y texto para el informe", () => {
  const hevc = LectorDeCodec.desdeBytes(mp4("hvc1"));
  assert.equal(LectorDeCodec.soporte(hevc, { canPlayType: () => "" }), "no");
  assert.equal(LectorDeCodec.soporte(hevc, { canPlayType: () => "probably" }), "sí");
  assert.equal(LectorDeCodec.soporte(LectorDeCodec.desdeBytes(mp4("apch")), { canPlayType: () => "probably" }), "no");
  assert.equal(LectorDeCodec.describir(hevc, "no"), "códec: H.265/HEVC (hvc1) · este navegador: no lo reproduce");
  assert.equal(LectorDeCodec.describir(null, "desconocido", "Storage respondió 403"), "códec: no se pudo leer (Storage respondió 403)");
});

await prueba("avance y cierre del informe", () => {
  assert.equal(InformeDeMiniaturas.textoAvance(3, 6), "3/6 listas");
  assert.equal(InformeDeMiniaturas.textoFinal(4, 6, 2), "Terminado: 4/6 listas. 2 sin fotograma (detalle abajo).");
  assert.equal(InformeDeMiniaturas.textoFinal(6, 6, 0), "Terminado: 6/6 listas. Ninguno quedó sin fotograma.");
  assert.equal(InformeDeMiniaturas.nombre({ numero_video: 9, titulo: "Prueba" }), "N.º 9 «Prueba»");
});

await prueba("Forzar: TODOS los que no tienen miniatura, publicados o no, y los de respaldo", () => {
  const videos = [
    { id: "1", publicado: true, miniatura_ruta: null },
    { id: "2", publicado: false, miniatura_ruta: null },
    { id: "3", publicado: true, miniatura_ruta: "miniaturas/respaldo/x.jpg" },
    { id: "4", publicado: true, miniatura_ruta: "miniaturas/x.jpg" },
  ];
  assert.deepEqual(videos.filter((v) => ServicioDeMiniaturas.sinFotograma(v)).map((v) => v.id), ["1", "2", "3"]);
});

/** Servicio con generador, servidor y Storage falsos. */
function servicio({ captura, guardar, bytes }) {
  const llamadas = [];
  contexto.fetch = async (url, init) => {
    llamadas.push(["fetch", init?.headers?.Range ?? null]);
    let entregado = false;
    const body = { getReader: () => ({
      read: async () => (entregado ? { done: true } : (entregado = true, { done: false, value: bytes })),
      cancel: async () => {},
    }) };
    return { ok: true, body, arrayBuffer: async () => bytes.buffer };
  };
  const generador = { desdeUrl: captura, liberar: () => {} };
  const cliente = { prepararVideo: async (id, b64) => { llamadas.push(["preparar", id, b64]); return guardar(); } };
  const repo = { urlVideo: async (ruta) => `https://proyecto.supabase.co/storage/v1/object/sign/videos/${ruta}?token=t` };
  return { s: new ServicioDeMiniaturas(generador, cliente, repo), llamadas };
}
const video = { id: "v6", numero_video: 6, titulo: "Seis", ruta_archivo: "a.mp4", miniatura_ruta: null };

await prueba("Forzar: fotograma listo → se guarda por preparar_video y dice el instante", async () => {
  const { s, llamadas } = servicio({ captura: async () => ({ base64: "QUJD", vista: "blob:x", instante: 0.5 }), guardar: async () => ({}), bytes: mp4("avc1") });
  assert.equal(JSON.stringify(await s.forzar(video)), JSON.stringify({ instante: 0.5 }));
  assert.deepEqual(llamadas, [["preparar", "v6", "QUJD"]]);
});

await prueba("Forzar: el navegador no puede → motivo exacto, los 4 intentos y el códec, sin guardar nada", async () => {
  const intentos = [1, 0.5, 2, 0.1].map((instante) => ({ instante, motivo: "MEDIA_ERR_SRC_NOT_SUPPORTED (4)" }));
  const { s, llamadas } = servicio({
    captura: async () => { throw new ErrorDeCaptura("No se pudo sacar el fotograma en 4 intentos.", { intentos, medio: "MEDIA_ERR_SRC_NOT_SUPPORTED (4): DEMUXER_ERROR" }); },
    guardar: async () => assert.fail("no debe guardar"), bytes: mp4("hvc1"),
  });
  contexto.document = { createElement: () => ({ canPlayType: () => "" }) };
  const falla = await s.forzar(video).then(() => null, (e) => e);
  assert.ok(falla instanceof FallaDeMiniatura);
  assert.equal(falla.captura, true);
  const detalle = falla.detalle();
  assert.match(detalle[0], /4 intentos.*DEMUXER_ERROR/);
  assert.equal(detalle.filter((l) => l.startsWith("Intento en ")).length, 4);
  assert.equal(detalle.at(-1), "códec: H.265/HEVC (hvc1) · este navegador: no lo reproduce");
  assert.ok(!llamadas.some((l) => l[0] === "preparar"));
});

await prueba("Forzar: el servidor no guarda → se dice, no se confunde con falla del navegador", async () => {
  const { s } = servicio({
    captura: async () => ({ base64: "QUJD", vista: "blob:x", instante: 1 }),
    guardar: async () => { throw new (C("ErrorPanel"))("La función admin-reconocimiento no está desplegada en Supabase."); },
    bytes: mp4("avc1"),
  });
  const falla = await s.forzar(video).then(() => null, (e) => e);
  assert.equal(falla.captura, false);
  assert.match(falla.message, /no lo guardó: La función admin-reconocimiento no está desplegada/);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

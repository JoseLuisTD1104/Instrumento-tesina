// Pruebas de la precarga de videos del feed (feed.js): PoliticaDePrecarga, AlmacenDeVideos, FuenteDeVideos y
// la lectura de "precarga" en FeedRepositorio. Red, firmas y URLs blob: se simulan.
// Ejecutar desde la raíz del repositorio:
//   node feed/pruebas/precarga.test.mjs
import assert from "node:assert/strict";
import vm from "node:vm";
const { cargarFeed } = await import("./dom-falso.mjs");
const { contexto } = cargarFeed();
const [PoliticaDePrecarga, AlmacenDeVideos, FuenteDeVideos, FeedRepositorio] =
  vm.runInContext("[PoliticaDePrecarga, AlmacenDeVideos, FuenteDeVideos, FeedRepositorio]", contexto);

const id = (n) => `a${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
const [V0, V1, V2, V3, V9] = [0, 1, 2, 3, 9].map(id);
const espera = () => new Promise((r) => setTimeout(r, 0));
const hasta = async (cond) => { for (let i = 0; i < 50 && !cond(); i++) await espera(); };

/** Red falsa: cada URL firmada responde un "blob" del tamaño pedido; se puede hacer fallar o colgar. */
function red({ tam = 1000, fallar = new Set(), colgar = new Set(), largo = null } = {}) {
  const pedidos = [];
  const pedir = (url, opciones) => {
    pedidos.push({ url, opciones });
    const vid = url.split("/").pop().split("?")[0];
    if (fallar.has(vid)) return Promise.reject(new TypeError("red"));
    return new Promise((resolver, rechazar) => {
      const responder = () => resolver({
        ok: true, headers: { get: (h) => (h === "Content-Length" && largo !== null ? String(largo) : null) },
        body: { cancel() {} }, blob: async () => ({ size: tam, vid }),
      });
      opciones.signal.addEventListener("abort", () => rechazar(new Error("AbortError")));
      if (!colgar.has(vid)) responder(); else colgar.get?.(vid);
    });
  };
  return { pedir, pedidos };
}
function almacenCon(r) {
  const vivas = new Set();
  let n = 0;
  const almacen = new AlmacenDeVideos({
    pedir: r.pedir, crearUrl: (b) => { const u = `blob:local/${b.vid}/${n++}`; vivas.add(u); return u; }, soltarUrl: (u) => vivas.delete(u),
  });
  return { almacen, vivas };
}
/** Repo falso: firma solo los ids que el servidor permite (actual, N+1, N+2). */
function repoCon(permitidos) {
  const firmados = [];
  return {
    firmados,
    urlVideo: async (vid) => {
      firmados.push(vid);
      if (!permitidos.has(vid)) throw new Error("rechazo");
      return { url: `https://proyecto.supabase.co/storage/v1/object/sign/videos/${vid}?token=${firmados.length}`, venceEn: Date.now() + 180_000 };
    },
  };
}
const buena = new PoliticaDePrecarga({ effectiveType: "4g", downlink: 10 });
const lenta = new PoliticaDePrecarga({ effectiveType: "3g", downlink: 1 });

let fallas = 0;
async function prueba(nombre, fn) {
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("política: 2 por delante con buena conexión o sin la API; 1 si es lenta o con ahorro de datos", async () => {
  assert.equal(new PoliticaDePrecarga(null).adelante, 2);
  assert.equal(buena.adelante, 2);
  assert.equal(lenta.adelante, 1);
  assert.equal(new PoliticaDePrecarga({ effectiveType: "4g", saveData: true }).adelante, 1);
  assert.equal(new PoliticaDePrecarga({ effectiveType: "4g", downlink: 1.2 }).adelante, 1);
  assert.equal(new PoliticaDePrecarga({ effectiveType: "slow-2g" }).lenta, true);
});

await prueba("almacén: una sola descarga por video, sin caché de disco ni cookies, y el mismo archivo", async () => {
  const r = red();
  const { almacen } = almacenCon(r);
  const [a, b] = await Promise.all([almacen.descargar(V1, `https://x/${V1}`), almacen.descargar(V1, `https://x/${V1}`)]);
  assert.deepEqual([a, b], [true, true]);
  assert.equal(r.pedidos.length, 1);
  assert.equal(r.pedidos[0].opciones.cache, "no-store");
  assert.equal(r.pedidos[0].opciones.credentials, "omit");
  assert.match(almacen.url(V1), new RegExp(`^blob:local/${V1}/`));
  assert.equal(almacen.bytes, 1000);
});

await prueba("almacén: si la descarga falla o es demasiado grande no queda copia ni lanza", async () => {
  const { almacen } = almacenCon(red({ fallar: new Set([V1]) }));
  assert.equal(await almacen.descargar(V1, `https://x/${V1}`), false);
  assert.equal(almacen.url(V1), null);
  const grande = almacenCon(red({ largo: AlmacenDeVideos.MAX_BYTES_VIDEO + 1 })).almacen;
  assert.equal(await grande.descargar(V2, `https://x/${V2}`), false);
  assert.equal(grande.tiene(V2), false);
});

await prueba("almacén: con el tope de memoria suelta la copia más antigua; vaciar suelta todas las URL blob:", async () => {
  const antes = AlmacenDeVideos.MAX_BYTES_TOTAL;
  AlmacenDeVideos.MAX_BYTES_TOTAL = 2500;
  try {
    const { almacen, vivas } = almacenCon(red());
    for (const v of [V0, V1, V2]) await almacen.descargar(v, `https://x/${v}`);
    assert.deepEqual([almacen.tiene(V0), almacen.tiene(V1), almacen.tiene(V2)], [false, true, true]);
    assert.equal(vivas.size, 2);
    almacen.vaciar();
    assert.equal(vivas.size, 0);
    assert.equal(almacen.bytes, 0);
  } finally { AlmacenDeVideos.MAX_BYTES_TOTAL = antes; }
});

await prueba("fuente: con buena conexión precarga N+1, N+2 y al final el actual, de uno en uno", async () => {
  const r = red();
  const { almacen } = almacenCon(r);
  const repo = repoCon(new Set([V0, V1, V2]));
  const fuente = new FuenteDeVideos(repo, almacen, buena);
  fuente.programar([V1, V2], V0);
  await hasta(() => almacen.tiene(V0));
  assert.deepEqual(r.pedidos.map((p) => p.url.split("/").pop().split("?")[0]), [V1, V2, V0]);
  assert.deepEqual(repo.firmados, [V1, V2, V0]);
});

await prueba("fuente: con conexión lenta solo precarga uno (N+1), ni N+2 ni el actual", async () => {
  const r = red();
  const { almacen } = almacenCon(r);
  const fuente = new FuenteDeVideos(repoCon(new Set([V0, V1, V2])), almacen, lenta);
  fuente.programar([V1, V2], V0);
  await hasta(() => almacen.tiene(V1));
  await espera(); await espera();
  assert.equal(r.pedidos.length, 1);
  assert.deepEqual([almacen.tiene(V1), almacen.tiene(V2), almacen.tiene(V0)], [true, false, false]);
});

await prueba("fuente: reproduce la copia local sin red; si no hay copia, la URL firmada (streaming)", async () => {
  const r = red();
  const { almacen } = almacenCon(r);
  const repo = repoCon(new Set([V0, V1]));
  const fuente = new FuenteDeVideos(repo, almacen, buena);
  fuente.programar([V1]);
  await hasta(() => almacen.tiene(V1));
  const firmasAntes = repo.firmados.length;
  const local = await fuente.paraReproducir(V1);
  assert.equal(local.local, true);
  assert.match(local.url, /^blob:local\//);
  assert.equal(repo.firmados.length, firmasAntes, "no pide firma ni descarga de nuevo");
  const remota = await fuente.paraReproducir(V0);
  assert.equal(remota.local, false);
  assert.match(remota.url, /\/sign\/videos\//);
});

await prueba("evaluación: el mismo video ya visto no se vuelve a descargar en esta sesión", async () => {
  const r = red();
  const { almacen } = almacenCon(r);
  const fuente = new FuenteDeVideos(repoCon(new Set([V0, V1, V2])), almacen, buena);
  fuente.programar([V1, V2], V0); // fase a ciegas
  await hasta(() => almacen.tiene(V0));
  const descargas = r.pedidos.length;
  fuente.pausar(); // termina la fase a ciegas
  // Evaluación, otro orden (orden_evaluacion): todo sale de memoria.
  fuente.programar([V0, V1], V2);
  for (const v of [V2, V0, V1]) assert.equal((await fuente.paraReproducir(v)).local, true);
  await espera();
  assert.equal(r.pedidos.length, descargas, "cero descargas en la segunda pasada");
});

await prueba("si falla la precarga (firma o red) el video se carga al momento con su URL firmada", async () => {
  const r = red({ fallar: new Set([V1]) });
  const { almacen } = almacenCon(r);
  const fuente = new FuenteDeVideos(repoCon(new Set([V0, V1])), almacen, buena);
  fuente.programar([V1, V9], V0); // V9: el servidor no lo firma
  await hasta(() => almacen.tiene(V0));
  assert.equal(almacen.tiene(V1), false);
  const f = await fuente.paraReproducir(V1);
  assert.equal(f.local, false);
  assert.match(f.url, /\/sign\/videos\//);
});

await prueba("copia local que no se reproduce: se descarta y ese video vuelve a la URL firmada", async () => {
  const { almacen, vivas } = almacenCon(red());
  const fuente = new FuenteDeVideos(repoCon(new Set([V1])), almacen, buena);
  fuente.programar([V1]);
  await hasta(() => almacen.tiene(V1));
  fuente.descartarCopia(V1);
  assert.equal(vivas.size, 0);
  assert.equal((await fuente.paraReproducir(V1)).local, false);
});

await prueba("conexión lenta: al empezar a ver un video se cancela su descarga en segundo plano", async () => {
  const colgar = new Set([V1]);
  const r = red({ colgar });
  const { almacen } = almacenCon(r);
  const fuente = new FuenteDeVideos(repoCon(new Set([V1])), almacen, lenta);
  fuente.programar([V1]);
  await hasta(() => almacen.descargando(V1));
  const f = await fuente.paraReproducir(V1);
  assert.equal(f.local, false);
  assert.equal(almacen.descargando(V1), false);
  await espera();
  assert.equal(almacen.tiene(V1), false);
});

await prueba("cerrar la sesión suelta todo y lo que estaba en vuelo ya no guarda copia", async () => {
  const colgar = new Set([V2]);
  const r = red({ colgar });
  const { almacen, vivas } = almacenCon(r);
  const fuente = new FuenteDeVideos(repoCon(new Set([V1, V2])), almacen, buena);
  fuente.programar([V1, V2]);
  await hasta(() => almacen.descargando(V2));
  fuente.cerrar();
  await espera(); await espera();
  assert.equal(vivas.size, 0);
  assert.deepEqual([almacen.tiene(V1), almacen.tiene(V2)], [false, false]);
});

await prueba("solo se precargan ids que mandó el servidor: «precarga» mal formada se ignora sin romper", async () => {
  const datos = { etapa: "ciega", posicion: 0, total: 5, videos: [{ id: V0 }, { id: V1 }] };
  const leer = async (precarga) => new FeedRepositorio({ origen: "https://p", llamar: async () => ({ ...datos, precarga }) }, "pase").estado();
  assert.deepEqual([...(await leer([{ id: V2.toUpperCase() }])).precarga], [V2]);
  assert.deepEqual([...(await leer(undefined)).precarga], []);
  assert.deepEqual([...(await leer([{ id: "../otro" }])).precarga], []);
  assert.deepEqual([...(await leer([{ id: V2 }, { id: V3 }])).precarga], [], "más de uno: ignorado");
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

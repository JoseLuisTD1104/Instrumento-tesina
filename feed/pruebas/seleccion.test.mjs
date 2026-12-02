// Pruebas de "¿conoces?", "¿harías?" y "¿deepfake?" en el feed (feed.js) con un DOM mínimo simulado:
// FeedRepositorio acepta tarjetas con URL null en las tres pantallas (no se pierde ninguna) y PantallaDeSeleccion
// pinta una tarjeta por elemento; si una URL firmada falta o no carga, lo escribe en consola (sin ids ni URLs).
// Ejecutar desde la raíz del repositorio:
//   node feed/pruebas/seleccion.test.mjs
import assert from "node:assert/strict";
import vm from "node:vm";

const { cargarFeed } = await import("./dom-falso.mjs");
const { contexto, documento, consola } = cargarFeed();
const [FeedRepositorio, PantallaDeSeleccion] = vm.runInContext("[FeedRepositorio, PantallaDeSeleccion]", contexto);

const ORIGEN = "https://proyecto.supabase.co";
const firmada = (n) => `${ORIGEN}/storage/v1/object/sign/reconocimiento/miniaturas/${n}.jpg?token=t`;
const id = (n) => `b${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
const repoCon = (datos) => new FeedRepositorio({ origen: ORIGEN, llamar: async () => datos }, "pase");

let fallas = 0;
async function prueba(nombre, fn) {
  consola.length = 0;
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("«¿conoces?» con 8 tarjetas, una sin URL: llegan las 8 (antes una URL null tumbaba la pantalla)", async () => {
  const actores = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: id(n), cara_url: n === 4 ? null : firmada(n) }));
  const r = await repoCon({ etapa: "conoce", actores }).contenidoEtapa();
  assert.equal(r.elementos.length, 8);
  assert.equal(r.elementos[3].url, null);
});

await prueba("rechaza una URL que no es firma del bucket reconocimiento", async () => {
  await assert.rejects(repoCon({ etapa: "conoce", actores: [{ id: id(1), cara_url: "https://otro.sitio/x.jpg" }] }).contenidoEtapa());
});

for (const etapa of ["conoce", "convencio", "memoria"]) {
  await prueba(`«${etapa}»: una tarjeta por elemento; sin URL o si no carga → cuadro gris y error en consola`, async () => {
    const pantalla = new PantallaDeSeleccion(() => {});
    const elementos = [1, 2, 3].map((n) => ({ id: id(n), url: n === 2 ? null : firmada(n) }));
    pantalla.mostrar(etapa, elementos);
    const rejilla = documento.getElementById("seleccion-rejilla");
    assert.equal(rejilla.hijos.length, 3);
    assert.equal(consola.length, 1);
    assert.match(consola[0], new RegExp(`^\\[feed\\] «${etapa}» · \\S+ 2: el servidor no envió URL firmada`));
    // La imagen de la tercera falla al cargar (firma vencida, objeto borrado): se ve el error y queda gris.
    const imagen = rejilla.hijos[2].hijos[0];
    assert.equal(imagen.tag, "img");
    imagen.disparar("error");
    assert.equal(consola.length, 2);
    assert.match(consola[1], /3: la URL firmada no cargó/);
    assert.equal(rejilla.hijos[2].hijos[0].className, "opcion-sin-imagen");
    assert.ok(consola.every((m) => !m.includes("token") && !m.includes(id(3))), "sin ids ni URLs en consola");
  });
}

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

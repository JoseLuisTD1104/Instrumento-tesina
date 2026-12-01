// Pruebas de lo que hace el panel al publicar (pestanas-videos.js y miniaturas.js), con datos inventados:
// un video publicado al que le falta miniatura o actor interno se repara solo y nunca queda oculto en silencio.
// Ejecutar desde la raíz del repositorio:
//   node admin/pruebas/publicacion.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const contexto = vm.createContext({ console, URL, setTimeout, clearTimeout });
for (const archivo of ["videos.js", "formulario-video.js", "reconocimiento.js", "miniaturas.js", "pestanas-videos.js"]) {
  vm.runInContext(readFileSync(new URL(`../js/${archivo}`, import.meta.url), "utf8"), contexto, { filename: archivo });
}
const [PestanaAdministrar, ServicioDeMiniaturas] = vm.runInContext("[PestanaAdministrar, ServicioDeMiniaturas]", contexto);

const completo = { id: "v1", titulo: "Uno", numero_video: 1, publicado: true, miniatura_ruta: "miniaturas/a.jpg", actor_id: "a1", ruta_archivo: "x.mp4" };

/** Servicio con generador, cliente y repo falsos que anotan cada llamada. */
function servicio({ capturaFalla = false } = {}) {
  const llamadas = [];
  const generador = {
    desdeUrl: async () => { llamadas.push("abrir_video"); if (capturaFalla) throw new Error("no"); return { base64: "AAAA", vista: null, instante: 1 }; },
    liberar: () => {},
  };
  const cliente = {
    asegurarActor: async (id) => { llamadas.push(`asegurar_actor:${id}`); return { actor: "creado", miniatura: true }; },
    prepararVideo: async (id) => { llamadas.push(`preparar_video:${id}`); return { miniatura: "creada", actor: "creado" }; },
  };
  const repo = { urlVideo: async () => "https://firmada/video" };
  return { s: new ServicioDeMiniaturas(generador, cliente, repo), llamadas };
}

let fallas = 0;
async function prueba(nombre, fn) {
  try { await fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

await prueba("faltantes: miniatura y/o actor interno", async () => {
  assert.deepEqual([...ServicioDeMiniaturas.faltantes(completo)], []);
  assert.deepEqual([...ServicioDeMiniaturas.faltantes({ ...completo, actor_id: null })], ["actor interno"]);
  assert.deepEqual([...ServicioDeMiniaturas.faltantes({ ...completo, miniatura_ruta: null, actor_id: null })], ["miniatura", "actor interno"]);
});

await prueba("al publicar un video completo no se repara nada ni se abre el video", async () => {
  const { s, llamadas } = servicio();
  assert.equal((await s.reparar(completo)).estado, "completo");
  assert.deepEqual(llamadas, []);
});

await prueba("con miniatura y sin actor: solo asegurar_actor, sin abrir el video", async () => {
  const { s, llamadas } = servicio();
  assert.equal((await s.reparar({ ...completo, actor_id: null })).estado, "actor");
  assert.deepEqual(llamadas, ["asegurar_actor:v1"]);
});

await prueba("sin miniatura (subida vieja): saca el fotograma y preparar_video crea miniatura y actor", async () => {
  const { s, llamadas } = servicio();
  assert.equal((await s.reparar({ ...completo, miniatura_ruta: null, actor_id: null })).estado, "fotograma");
  assert.deepEqual(llamadas, ["abrir_video", "preparar_video:v1"]);
});

await prueba("los textos de la reparación dicen qué faltaba y marcan error si no quedó el fotograma", async () => {
  const ok = PestanaAdministrar.textoReparacion(["actor interno"], { estado: "actor" });
  assert.equal(ok.error, false);
  assert.match(ok.texto, /Le faltaba actor interno: se creó su actor interno con su miniatura\./);
  assert.equal(PestanaAdministrar.textoReparacion(["miniatura"], { estado: "respaldo" }).error, true);
  assert.equal(PestanaAdministrar.textoReparacion([], { estado: "completo" }).texto, "");
});

await prueba("aviso fijo: lista solo los PUBLICADOS incompletos, con número y lo que falta", async () => {
  const texto = PestanaAdministrar.textoPublicadosIncompletos([
    completo,
    { ...completo, id: "v2", titulo: "Dos", numero_video: 2, actor_id: null },
    { ...completo, id: "v3", titulo: "Tres", numero_video: 3, miniatura_ruta: null, actor_id: null },
    { ...completo, id: "v4", titulo: "Cuatro", numero_video: 4, publicado: false, miniatura_ruta: null }, // no publicado: no avisa
  ]);
  assert.match(texto, /^Atención: 2 video\(s\) publicado\(s\) incompletos/);
  assert.match(texto, /«Dos» \(N\.º 2\): falta actor interno/);
  assert.match(texto, /«Tres» \(N\.º 3\): falta miniatura y actor interno/);
  assert.doesNotMatch(texto, /Cuatro/);
  assert.equal(PestanaAdministrar.textoPublicadosIncompletos([completo]), "");
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

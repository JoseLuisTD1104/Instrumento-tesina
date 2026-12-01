// Pruebas de los textos de "Reemplazar actores viejos" en Administrar videos (pestanas-videos.js), con datos
// inventados: la confirmación debe decir todo lo que se pierde antes de borrar.
// Ejecutar desde la raíz del repositorio:
//   node admin/pruebas/actores.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const contexto = vm.createContext({ console, URL, setTimeout, clearTimeout });
for (const archivo of ["videos.js", "formulario-video.js", "reconocimiento.js", "miniaturas.js", "pestanas-videos.js"]) {
  vm.runInContext(readFileSync(new URL(`../js/${archivo}`, import.meta.url), "utf8"), contexto, { filename: archivo });
}
const PestanaAdministrar = vm.runInContext("PestanaAdministrar", contexto);

let fallas = 0;
function prueba(nombre, fn) {
  try { fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

prueba("la confirmación nombra los actores, las respuestas que se borran y los videos sin miniatura", () => {
  const texto = PestanaAdministrar.textoRevision({
    actores_viejos: [{ alias: "Actor A", videos: 1 }, { alias: "Actor C", videos: 0 }],
    respuestas_conoce: 7, videos_con_actor_viejo: 1, videos_sin_miniatura: 2, actores_internos_a_crear: 3,
  });
  assert.match(texto, /Se borrarán 2 actor\(es\) viejo\(s\) con sus fotos: «Actor A», «Actor C» \(sin video\)\./);
  assert.match(texto, /Se borrarán 7 respuesta\(s\) de «¿conoces\?»/);
  assert.match(texto, /1 video\(s\) cambiarán su actor viejo por su actor interno/);
  assert.match(texto, /Se crearán 3 actor\(es\) interno\(s\)/);
  assert.match(texto, /2 video\(s\) no tienen miniatura: no saldrán en «¿conoces\?»\./);
  assert.match(texto, /No se puede deshacer\.$/);
});

prueba("sin nada que hacer no pide confirmación", () => {
  assert.equal(PestanaAdministrar.textoRevision({
    actores_viejos: [], respuestas_conoce: 0, videos_con_actor_viejo: 0, videos_sin_miniatura: 1, actores_internos_a_crear: 0,
  }), "");
});

prueba("el resultado dice qué se borró y las fallas, sin ocultarlas", () => {
  const ok = PestanaAdministrar.textoResultado({
    actores_borrados: 4, caras_borradas: 4, respuestas_conoce_borradas: 7, actores_internos_creados: 3, videos_sin_miniatura: 0, fallas: [],
  });
  assert.equal(ok, "Listo: 4 actor(es) viejo(s) y 4 foto(s) borradas, 7 respuesta(s) de «¿conoces?» borradas, 3 actor(es) interno(s) creados.");
  const mal = PestanaAdministrar.textoResultado({
    actores_borrados: 3, caras_borradas: 0, respuestas_conoce_borradas: 7, actores_internos_creados: 2, videos_sin_miniatura: 1,
    fallas: ["caras_no_borradas", "actor_en_uso", "actor_en_uso"],
  });
  assert.match(mal, /1 video\(s\) sin miniatura no salen en «¿conoces\?»\./);
  assert.match(mal, /Fallas: caras_no_borradas, actor_en_uso\. Vuelve a pulsar el botón/);
});

prueba("«Forzar miniaturas» solo avisa del reemplazo de actores si hubo algo", () => {
  const nada = { actores_borrados: 0, caras_borradas: 0, respuestas_conoce_borradas: 0, actores_internos_creados: 0, enlaces_quitados: 0, videos_sin_miniatura: 2, fallas: [] };
  assert.equal(PestanaAdministrar.huboCambios(nada), false);
  assert.equal(PestanaAdministrar.huboCambios({ ...nada, actores_internos_creados: 3 }), true);
  assert.equal(PestanaAdministrar.huboCambios({ ...nada, fallas: ["actor_en_uso"] }), true);
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

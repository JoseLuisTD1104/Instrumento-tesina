// Pruebas de la pregunta abierta en el feed (PantallaAbierta y TextoAbierto de feed.js) con un DOM simulado:
// opcional, recorta, vacío → null, máximo 500 caracteres con contador, y el texto no va a la consola.
// Ejecutar desde la raíz del repositorio:
//   node feed/pruebas/abierta.test.mjs
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const { cargarFeed } = await import("./dom-falso.mjs");
const { contexto, documento, consola } = cargarFeed();
const [PantallaAbierta, TextoAbierto, AppFeed] = vm.runInContext("[PantallaAbierta, TextoAbierto, AppFeed]", contexto);
const $ = (id) => documento.getElementById(id);

let fallas = 0;
function prueba(nombre, fn) {
  try { fn(); console.log("ok   ", nombre); } catch (e) { fallas++; console.log("FALLA", nombre, "\n", e); }
}

const enviados = [];
const pantalla = new PantallaAbierta((cuerpo) => enviados.push(cuerpo));
const escribir = (texto) => { $("abierta-texto").value = texto; $("abierta-texto").disparar("input"); };

prueba("TextoAbierto del cliente: mismas reglas que el servidor", () => {
  assert.equal(TextoAbierto.normalizar("  voz \n").texto, "voz");
  assert.equal(TextoAbierto.normalizar("   ").texto, null);
  assert.equal(TextoAbierto.normalizar("😀".repeat(500)).texto.length, 1000);
  assert.equal(TextoAbierto.normalizar("x".repeat(501)), null);
});

prueba("al mostrarse: campo vacío, contador 0/500 y «Continuar» habilitado", () => {
  pantalla.mostrar();
  assert.equal($("abierta").hidden, false);
  assert.equal($("abierta-texto").value, "");
  assert.equal($("abierta-contador").textContent, "0/500");
  assert.equal($("abierta-continuar").disabled, false);
});

prueba("«Continuar» con el campo vacío manda texto null", () => {
  enviados.length = 0;
  $("abierta-continuar").disparar("click");
  assert.deepEqual(JSON.parse(JSON.stringify(enviados)), [{ etapa: "abierta", texto: null }]);
});

prueba("el contador cuenta caracteres al escribir y se envía el texto recortado", () => {
  enviados.length = 0;
  escribir("  la voz sonaba rara  ");
  assert.equal($("abierta-contador").textContent, "22/500");
  $("abierta-continuar").disparar("click");
  assert.equal(enviados[0].texto, "la voz sonaba rara");
});

prueba("más de 500: no envía y muestra el error; al corregir se quita", () => {
  enviados.length = 0;
  escribir("x".repeat(501));
  assert.equal($("abierta-contador").dataset.lleno, "true");
  $("abierta-continuar").disparar("click");
  assert.equal(enviados.length, 0);
  assert.equal($("abierta-error").hidden, false);
  escribir("x".repeat(500));
  assert.equal($("abierta-error").hidden, true);
});

prueba("ocupada: no envía dos veces; al ocultarse borra lo escrito; nada en consola", () => {
  enviados.length = 0;
  escribir("Lupita");
  pantalla.ocupado(true);
  assert.equal($("abierta-continuar").disabled, true);
  $("abierta-continuar").disparar("click");
  assert.equal(enviados.length, 0);
  pantalla.ocultar();
  assert.equal($("abierta-texto").value, "");
  assert.ok(consola.every((l) => !l.includes("Lupita")));
});

prueba("la app la trata como etapa con contenido (pasa por el servidor, sin resultado antes)", () => {
  assert.ok(AppFeed.ETAPAS_CON_CONTENIDO.has("abierta"));
});

prueba("index.html: pregunta exacta, varias líneas, máximo 500, aviso y botón Continuar", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes("¿En qué te fijaste para decidir si un video era real o hecho con IA? Escribe lo que recuerdes (la voz, la cara, lo que decía, cómo se veía…)."));
  assert.match(html, /<textarea id="abierta-texto"[^>]*maxlength="500"/);
  assert.ok(html.includes("No escribas nombres ni datos personales."));
  assert.match(html, /id="abierta-continuar"[^>]*>Continuar</);
  assert.ok(html.indexOf('id="exposicion"') < html.indexOf('id="abierta"') && html.indexOf('id="abierta"') < html.indexOf('id="resultado"'));
});

console.log(fallas ? `\n${fallas} prueba(s) fallaron` : "\nTodas las pruebas pasaron");
if (fallas) process.exit(1);

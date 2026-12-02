// DOM mínimo simulado para cargar feed.js en una VM de Node sin arrancar la app (window.top ≠ window.self).
// Lo usan las pruebas del feed. console.error se guarda en `consola` para revisarlo.
import { readFileSync } from "node:fs";
import vm from "node:vm";

/** Elemento falso: lo justo para lo que usan las pantallas del feed. */
export class Nodo {
  constructor(tag = "div") {
    this.tag = tag; this.hijos = []; this.atributos = {}; this.dataset = {}; this.oyentes = {};
    this.hidden = false; this.disabled = false; this.textContent = ""; this.className = ""; this.value = "";
  }
  addEventListener(tipo, fn) { (this.oyentes[tipo] ??= []).push(fn); }
  disparar(tipo) { for (const fn of this.oyentes[tipo] ?? []) fn(); }
  setAttribute(k, v) { this.atributos[k] = String(v); }
  getAttribute(k) { return this.atributos[k] ?? null; }
  append(...n) { for (const x of n) { x.padre = this; this.hijos.push(x); } }
  replaceChildren(...n) { this.hijos = []; this.append(...n); }
  replaceWith(otro) { const i = this.padre.hijos.indexOf(this); otro.padre = this.padre; this.padre.hijos[i] = otro; }
  focus() {}
  querySelector() { return new Nodo(); }
  get classList() { return { toggle() {}, add() {}, remove() {} }; }
}

export function cargarFeed() {
  const porId = new Map();
  const consola = [];
  const documento = {
    documentElement: new Nodo("html"),
    getElementById: (id) => { if (!porId.has(id)) porId.set(id, new Nodo()); return porId.get(id); },
    createElement: (t) => new Nodo(t),
    createElementNS: (_, t) => new Nodo(t),
    addEventListener() {},
  };
  const contexto = vm.createContext({
    window: { top: {}, self: {} }, document: documento, URL, setTimeout, clearTimeout, AbortController,
    console: { ...console, error: (m) => consola.push(String(m)), log: (m) => consola.push(String(m)) },
  });
  vm.runInContext(readFileSync(new URL("../feed.js", import.meta.url), "utf8"), contexto, { filename: "feed.js" });
  return { contexto, documento, consola };
}

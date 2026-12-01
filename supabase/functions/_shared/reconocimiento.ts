// Material de reconocimiento: actores (public.actores), sus caras y las miniaturas de los videos, guardadas
// en el bucket privado "reconocimiento". Solo la clave de servicio escribe y firma. Las rutas siempre las
// genera el servidor (caras/<uuid>.<ext> o miniaturas/<uuid>.<ext>); nunca se aceptan del cliente.
// Ningún id, alias ni ruta va a los logs.
import { ErrorControlado } from "./entorno.ts";
import { PATRON_UUID } from "./progreso.ts";
import { ClienteRest } from "./supabase.ts";

export const BUCKET_RECONOCIMIENTO = "reconocimiento";
export const SEGUNDOS_FIRMA = 600; // 10 minutos

export type Carpeta = "caras" | "miniaturas";
export type Imagen = { bytes: Uint8Array; ext: "jpg" | "png" | "webp"; tipo: string };
export type Actor = { id: string; alias: string; cara_ruta: string };
export type VideoDeReconocimiento = { id: string; actor_id: string | null; miniatura_ruta: string | null };

const PATRON_RUTA: Record<Carpeta, RegExp> = {
  caras: /^caras\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/,
  // miniaturas/respaldo/…: miniatura de respaldo (foto de perfil) de un video cuyo fotograma no se pudo sacar.
  miniaturas: /^miniaturas\/(respaldo\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/,
};

export const CARPETA_RESPALDO = "miniaturas/respaldo/";

/** true si la miniatura es de respaldo (no es el fotograma del video). */
export function esRespaldo(ruta: string | null): boolean {
  return typeof ruta === "string" && ruta.startsWith(CARPETA_RESPALDO);
}

/** Ruta del bucket con el formato que genera el servidor, o null. */
export function rutaValida(carpeta: Carpeta, ruta: unknown): string | null {
  return typeof ruta === "string" && PATRON_RUTA[carpeta].test(ruta) ? ruta : null;
}

/** Imagen en base64: el tipo se decide por los bytes iniciales, nunca por la extensión ni lo declarado. */
export class ValidadorDeImagen {
  static MAX_BYTES = 400 * 1024;
  static MAX_BASE64 = Math.ceil(ValidadorDeImagen.MAX_BYTES / 3) * 4;
  static PATRON_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

  static validar(texto: unknown): Imagen | null {
    if (typeof texto !== "string" || texto.length < 16 || texto.length > ValidadorDeImagen.MAX_BASE64) return null;
    if (texto.length % 4 !== 0 || !ValidadorDeImagen.PATRON_BASE64.test(texto)) return null;
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(texto), (c) => c.charCodeAt(0));
    } catch {
      return null;
    }
    if (bytes.length > ValidadorDeImagen.MAX_BYTES) return null;
    const b = bytes;
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { bytes, ext: "jpg", tipo: "image/jpeg" };
    if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return { bytes, ext: "png", tipo: "image/png" };
    const riff = b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46;
    const webp = b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
    if (riff && webp) return { bytes, ext: "webp", tipo: "image/webp" };
    return null;
  }
}

/** Objetos del bucket "reconocimiento". */
export class AlmacenDeReconocimiento {
  #servicio: ClienteRest;

  constructor(servicio: ClienteRest) {
    this.#servicio = servicio;
  }

  /** Sube la imagen con una ruta nueva generada aquí y la devuelve. respaldo: solo para miniaturas de respaldo. */
  async subir(carpeta: Carpeta, imagen: Imagen, { respaldo = false } = {}): Promise<string> {
    if (respaldo && carpeta !== "miniaturas") throw new ErrorControlado("respaldo_fuera_de_miniaturas");
    const ruta = `${respaldo ? CARPETA_RESPALDO.slice(0, -1) : carpeta}/${crypto.randomUUID()}.${imagen.ext}`;
    await this.#servicio.subirObjeto(BUCKET_RECONOCIMIENTO, ruta, imagen.bytes, imagen.tipo);
    return ruta;
  }

  /** Borra objetos; solo rutas con el formato del servidor. Si falla, lanza. */
  async borrar(carpeta: Carpeta, rutas: (string | null)[]): Promise<void> {
    const validas = rutas.map((r) => rutaValida(carpeta, r)).filter((r): r is string => r !== null);
    await this.#servicio.borrarObjetos(BUCKET_RECONOCIMIENTO, validas);
  }

  /** Copia una miniatura como cara nueva (caras/<uuid>.<ext>) y devuelve la ruta nueva. */
  async copiarComoCara(miniatura: string): Promise<string> {
    const origen = rutaValida("miniaturas", miniatura);
    if (!origen) throw new ErrorControlado("ruta_reconocimiento_ilegible");
    const destino = `caras/${crypto.randomUUID()}.${origen.split(".").pop()}`;
    await this.#servicio.copiarObjeto(BUCKET_RECONOCIMIENTO, origen, destino);
    return destino;
  }

  /**
   * Como firmar(), pero una ruta que Storage no firmó (p. ej., el objeto no existe) no tumba a las demás:
   * va en `fallidas`. Lanza si alguna ruta no tiene el formato del servidor o Storage no responde.
   */
  async firmarDisponibles(carpeta: Carpeta, rutas: string[]): Promise<{ urls: Map<string, string>; fallidas: string[] }> {
    if (!rutas.every((r) => rutaValida(carpeta, r))) throw new ErrorControlado("ruta_reconocimiento_ilegible");
    const urls = await this.#servicio.firmarVarias(BUCKET_RECONOCIMIENTO, rutas, SEGUNDOS_FIRMA, { parcial: true });
    return { urls, fallidas: [...new Set(rutas)].filter((r) => !urls.has(r)) };
  }

  /** URLs firmadas de 10 minutos, Map(ruta → url). Lanza si alguna ruta no es válida o no se firmó. */
  async firmar(carpeta: Carpeta, rutas: string[]): Promise<Map<string, string>> {
    if (!rutas.every((r) => rutaValida(carpeta, r))) throw new ErrorControlado("ruta_reconocimiento_ilegible");
    return await this.#servicio.firmarVarias(BUCKET_RECONOCIMIENTO, rutas, SEGUNDOS_FIRMA);
  }
}

/**
 * Alias del actor interno que se crea solo para cada video: "auto-" + los primeros 12 hex del id del video.
 * Solo lo ve el panel (el feed nunca recibe alias); cabe en los 30 caracteres y no lleva < > " &.
 */
export function aliasInterno(videoId: string): string {
  return `auto-${videoId.replace(/-/g, "").slice(0, 12)}`;
}

/** Tabla public.actores (solo clave de servicio). */
export class RegistroDeActores {
  #servicio: ClienteRest;

  constructor(servicio: ClienteRest) {
    this.#servicio = servicio;
  }

  static #interpretar(f: Record<string, unknown>): Actor {
    const id = typeof f.id === "string" && PATRON_UUID.test(f.id) ? f.id.toLowerCase() : null;
    const cara = rutaValida("caras", f.cara_ruta);
    if (!id || typeof f.alias !== "string" || !cara) throw new ErrorControlado("actor_ilegible");
    return { id, alias: f.alias, cara_ruta: cara };
  }

  async listar(): Promise<Actor[]> {
    const filas = await this.#servicio.consultar("actores", { select: "id,alias,cara_ruta", order: "alias.asc,id.asc" });
    return filas.map(RegistroDeActores.#interpretar);
  }

  async leer(id: string): Promise<Actor | null> {
    const filas = await this.#servicio.consultar("actores", { select: "id,alias,cara_ruta", id: `eq.${id}`, limit: "1" });
    return filas.length === 1 ? RegistroDeActores.#interpretar(filas[0]) : null;
  }

  /** Lanza ErrorConflicto si el alias ya existe. */
  async crear(alias: string, caraRuta: string): Promise<string> {
    const id = crypto.randomUUID();
    await this.#servicio.insertar("actores", { id, alias, cara_ruta: caraRuta });
    return id;
  }

  /** La llave foránea (restrict) impide borrar un actor con videos: en ese caso lanza ErrorConflicto. */
  async borrar(id: string): Promise<void> {
    await this.#servicio.borrar("actores", { id: `eq.${id}` });
  }
}

/** Columnas de reconocimiento de public.videos. */
export class VideosDeReconocimiento {
  #servicio: ClienteRest;

  constructor(servicio: ClienteRest) {
    this.#servicio = servicio;
  }

  static #interpretar(f: Record<string, unknown>): VideoDeReconocimiento {
    const id = typeof f.id === "string" && PATRON_UUID.test(f.id) ? f.id.toLowerCase() : null;
    if (!id) throw new ErrorControlado("video_ilegible");
    const actor = typeof f.actor_id === "string" && PATRON_UUID.test(f.actor_id) ? f.actor_id.toLowerCase() : null;
    if (f.actor_id != null && !actor) throw new ErrorControlado("video_actor_ilegible");
    const miniatura = rutaValida("miniaturas", f.miniatura_ruta);
    if (f.miniatura_ruta != null && !miniatura) throw new ErrorControlado("video_miniatura_ilegible");
    return { id, actor_id: actor, miniatura_ruta: miniatura };
  }

  async leer(id: string): Promise<VideoDeReconocimiento | null> {
    const filas = await this.#servicio.consultar("videos", { select: "id,actor_id,miniatura_ruta", id: `eq.${id}`, limit: "1" });
    return filas.length === 1 ? VideosDeReconocimiento.#interpretar(filas[0]) : null;
  }

  /** Los videos con publicado = true (los del feed), en orden de id. */
  async publicados(): Promise<VideoDeReconocimiento[]> {
    const filas = await this.#servicio.consultar("videos", { select: "id,actor_id,miniatura_ruta", publicado: "eq.true", order: "id.asc" });
    return filas.map(VideosDeReconocimiento.#interpretar);
  }

  async todos(): Promise<VideoDeReconocimiento[]> {
    const filas = await this.#servicio.consultar("videos", { select: "id,actor_id,miniatura_ruta", order: "id.asc" });
    return filas.map(VideosDeReconocimiento.#interpretar);
  }

  /** Cambia la miniatura solo si sigue siendo la `anterior`. */
  async cambiarMiniatura(id: string, anterior: string | null, nueva: string): Promise<boolean> {
    const filas = await this.#servicio.actualizar("videos",
      { id: `eq.${id}`, miniatura_ruta: anterior === null ? "is.null" : `eq.${anterior}`, select: "id" }, { miniatura_ruta: nueva });
    return filas.length === 1;
  }

  /**
   * Cambia videos.actor_id de `anterior` (null = sin actor) a `nuevo` solo si sigue siendo `anterior`: no pisa
   * un cambio simultáneo. true si lo cambió. Lanza ErrorConflicto si `nuevo` ya está en otro video (índice único).
   */
  async cambiarActorSi(id: string, anterior: string | null, nuevo: string | null): Promise<boolean> {
    const filas = await this.#servicio.actualizar("videos",
      { id: `eq.${id}`, actor_id: anterior === null ? "is.null" : `eq.${anterior}`, select: "id" }, { actor_id: nuevo });
    return filas.length === 1;
  }

  /** Quita el actor solo si sigue siendo `actorId`. true si lo quitó. */
  async quitarActorSi(id: string, actorId: string): Promise<boolean> {
    return await this.cambiarActorSi(id, actorId, null);
  }
}

/** Orden pseudoaleatorio estable por participante: por SHA-256(código + ":" + id). No cambia al recargar. */
export class OrdenEstable {
  static async ordenar(codigo: string, ids: string[]): Promise<string[]> {
    const conClave = await Promise.all(ids.map(async (id) => {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${codigo}:${id}`)));
      return { id, clave: Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") };
    }));
    return conClave.sort((a, b) => (a.clave < b.clave ? -1 : a.clave > b.clave ? 1 : 0)).map((x) => x.id);
  }
}

/**
 * Videos de las pantallas "¿conoces?", "¿harías?" y "¿deepfake?": TODOS los publicados en este momento
 * (publicado = true); uno no publicado no sale en ninguna. Orden: primero los del orden_ciego del participante,
 * en ese orden; después los publicados tras su registro, en orden estable por participante (OrdenEstable).
 * contenido-etapa (lo que se ve) y responder-etapa (lo que se guarda) usan esta misma clase.
 */
export class PantallasDeVideos {
  #videos: VideosDeReconocimiento;

  constructor(servicio: ClienteRest) {
    this.#videos = new VideosDeReconocimiento(servicio);
  }

  async de(codigo: string, ordenCiego: string[]): Promise<VideoDeReconocimiento[]> {
    return await PantallasDeVideos.ordenar(codigo, ordenCiego, await this.#videos.publicados());
  }

  static async ordenar(codigo: string, ordenCiego: string[], publicados: VideoDeReconocimiento[]): Promise<VideoDeReconocimiento[]> {
    const porId = new Map(publicados.map((v) => [v.id, v]));
    const vistos = ordenCiego.filter((id) => porId.has(id));
    const enCiego = new Set(vistos);
    const nuevos = await OrdenEstable.ordenar(codigo, publicados.map((v) => v.id).filter((id) => !enCiego.has(id)));
    return [...new Set([...vistos, ...nuevos])].map((id) => porId.get(id)!);
  }
}

export type TarjetaConoce = { actor_id: string; miniatura_ruta: string | null };

/**
 * Tarjetas de "¿conoces?": una por video con actor interno, en el orden de los videos. El id de la tarjeta es
 * el actor (respuestas_conoce guarda actor_id) y la imagen, la miniatura del video (null si no tiene: el feed
 * pinta un cuadro gris y lo registra en consola). Un video sin actor no puede tener tarjeta y va en `sinTarjeta`
 * para registrarlo (nunca se oculta en silencio); el panel lo avisa y lo repara al publicarlo.
 */
export function tarjetasConoce(videos: VideoDeReconocimiento[]): TarjetaConoce[] {
  return clasificarConoce(videos).tarjetas;
}

export function clasificarConoce(videos: VideoDeReconocimiento[]): { tarjetas: TarjetaConoce[]; sinTarjeta: number; repetidos: number } {
  const vistos = new Set<string>();
  const tarjetas: TarjetaConoce[] = [];
  let sinTarjeta = 0, repetidos = 0;
  for (const v of videos) {
    if (!v.actor_id) { sinTarjeta++; continue; }
    if (vistos.has(v.actor_id)) { repetidos++; continue; } // dos videos con el mismo actor: una sola tarjeta
    vistos.add(v.actor_id);
    tarjetas.push({ actor_id: v.actor_id, miniatura_ruta: v.miniatura_ruta });
  }
  return { tarjetas, sinTarjeta, repetidos };
}

/** Ids de actor de las tarjetas de "¿conoces?" (ver tarjetasConoce). */
export function actoresVisiblesDe(videos: VideoDeReconocimiento[]): string[] {
  return tarjetasConoce(videos).map((t) => t.actor_id);
}

// Actor interno de cada video: un actor cuyo alias es aliasInterno(id del video) y cuya cara es una copia de la
// miniatura del video (caras/<uuid>.<ext>, mismo bucket "reconocimiento"). Solo la clave de servicio, desde
// admin-reconocimiento.
//
// Un actor es "interno" si su alias es aliasInterno(id del video al que está enlazado). Todos los demás (los
// manuales A–D, o internos de videos borrados que quedaron sueltos) son "viejos" y se borran.
//
// asegurarInterno(video): si el video tiene miniatura y su actor no es su interno (no tiene, o tiene uno viejo),
// crea el interno y cambia el enlace en una sola actualización condicionada al actor anterior. El video nunca
// queda sin actor a la mitad: si algo falla, conserva el que tenía. Lo usan la subida, «Forzar miniaturas» y
// «Reemplazar actores viejos», así que cualquier video nuevo queda bien solo.
//
// reemplazar(), en este orden (repetible: si algo falla, volver a ejecutarlo termina lo que falte):
//   1. Borra los actores viejos que ningún video usa (incluye internos sueltos, que bloquearían el alias).
//   2. A cada video con miniatura le asegura su actor interno (cambia el enlace del viejo al nuevo).
//   3. A los videos sin miniatura con actor viejo les quita el enlace (sin miniatura no hay interno posible).
//   4. Borra los actores viejos que quedaron libres.
// "Borrar" un actor viejo = sus filas de respuestas_conoce (respuestas de prueba), su fila y su cara en Storage.
// Ningún id, alias ni ruta va a logs.
import { ErrorConflicto } from "./entorno.ts";
import { type Actor, aliasInterno, AlmacenDeReconocimiento, RegistroDeActores, type VideoDeReconocimiento, VideosDeReconocimiento } from "./reconocimiento.ts";
import { ClienteRest } from "./supabase.ts";

export type Revision = {
  actores_viejos: { alias: string; videos: number }[];
  respuestas_conoce: number;
  videos_con_actor_viejo: number;
  videos_sin_miniatura: number;
  actores_internos_a_crear: number;
};

export type ResultadoReemplazo = {
  enlaces_quitados: number; // videos sin miniatura que tenían actor viejo
  respuestas_conoce_borradas: number;
  actores_borrados: number;
  caras_borradas: number;
  actores_internos_creados: number;
  videos_sin_miniatura: number;
  fallas: string[]; // etiquetas fijas, sin datos
};

/** Qué es viejo y qué falta, calculado solo con las filas (sin efectos). */
export class PlanDeActores {
  readonly viejos: Actor[];
  /** Viejos que ningún video usa: se pueden borrar ya. */
  readonly libres: Actor[];
  readonly videosConActorViejo: VideoDeReconocimiento[];
  readonly sinMiniatura: VideoDeReconocimiento[];
  /** Videos con miniatura sin su actor interno (sin actor o con uno viejo). */
  readonly porCrear: VideoDeReconocimiento[];

  constructor(actores: Actor[], videos: VideoDeReconocimiento[]) {
    const porId = new Map(actores.map((a) => [a.id, a]));
    const internos = new Set(videos.filter((v) => PlanDeActores.esSuInterno(v, porId.get(v.actor_id ?? ""))).map((v) => v.actor_id as string));
    this.viejos = actores.filter((a) => !internos.has(a.id));
    const viejos = new Set(this.viejos.map((a) => a.id));
    const usados = new Set(videos.map((v) => v.actor_id).filter(Boolean));
    this.libres = this.viejos.filter((a) => !usados.has(a.id));
    this.videosConActorViejo = videos.filter((v) => v.actor_id && viejos.has(v.actor_id));
    this.sinMiniatura = videos.filter((v) => !v.miniatura_ruta);
    this.porCrear = videos.filter((v) => v.miniatura_ruta && (!v.actor_id || viejos.has(v.actor_id)));
  }

  /** true si `actor` es el actor interno de `video`. */
  static esSuInterno(video: VideoDeReconocimiento, actor: Actor | null | undefined): boolean {
    return Boolean(actor && video.actor_id === actor.id && actor.alias === aliasInterno(video.id));
  }
}

/** Conteos de un borrado de actores viejos. */
type Borrado = { respuestas: number; actores: number; caras: number; fallas: string[] };

export class ReemplazoDeActores {
  static IDS_POR_CONSULTA = 50;

  #servicio: ClienteRest;
  #actores: RegistroDeActores;
  #videos: VideosDeReconocimiento;
  #almacen: AlmacenDeReconocimiento;
  #alError: (e: unknown) => void;

  /** alError: registra un error sin datos (no detiene el resto). */
  constructor(servicio: ClienteRest, alError: (e: unknown) => void = () => {}) {
    this.#servicio = servicio;
    this.#actores = new RegistroDeActores(servicio);
    this.#videos = new VideosDeReconocimiento(servicio);
    this.#almacen = new AlmacenDeReconocimiento(servicio);
    this.#alError = alError;
  }

  async #plan(): Promise<PlanDeActores> {
    const [actores, videos] = await Promise.all([this.#actores.listar(), this.#videos.todos()]);
    return new PlanDeActores(actores, videos);
  }

  static #grupos(ids: string[]): string[][] {
    const grupos: string[][] = [];
    for (let i = 0; i < ids.length; i += ReemplazoDeActores.IDS_POR_CONSULTA) grupos.push(ids.slice(i, i + ReemplazoDeActores.IDS_POR_CONSULTA));
    return grupos;
  }

  /** Cuántas filas de respuestas_conoce apuntan a esos actores. */
  async #contarRespuestas(ids: string[]): Promise<number> {
    let total = 0;
    for (const grupo of ReemplazoDeActores.#grupos(ids)) {
      total += await this.#servicio.contar("respuestas_conoce", { actor_id: `in.(${grupo.join(",")})` }, "actor_id");
    }
    return total;
  }

  /** Vista previa: qué se perdería. No cambia nada. */
  async revisar(): Promise<Revision> {
    const plan = await this.#plan();
    const videosDe = (id: string) => plan.videosConActorViejo.filter((v) => v.actor_id === id).length;
    return {
      actores_viejos: plan.viejos.map((a) => ({ alias: a.alias, videos: videosDe(a.id) })),
      respuestas_conoce: await this.#contarRespuestas(plan.viejos.map((a) => a.id)),
      videos_con_actor_viejo: plan.videosConActorViejo.length,
      videos_sin_miniatura: plan.sinMiniatura.length,
      actores_internos_a_crear: plan.porCrear.length,
    };
  }

  async reemplazar(): Promise<ResultadoReemplazo> {
    const r: ResultadoReemplazo = {
      enlaces_quitados: 0, respuestas_conoce_borradas: 0, actores_borrados: 0, caras_borradas: 0,
      actores_internos_creados: 0, videos_sin_miniatura: 0, fallas: [],
    };
    const sumar = (b: Borrado) => {
      r.respuestas_conoce_borradas += b.respuestas;
      r.actores_borrados += b.actores;
      r.caras_borradas += b.caras;
      r.fallas.push(...b.fallas);
    };
    // 1. Viejos que nadie usa.
    sumar(await this.#borrar((await this.#plan()).libres));
    // 2. Actor interno de cada video con miniatura (cambia el enlace del viejo, o de null, al interno).
    for (const v of (await this.#plan()).porCrear) {
      try {
        if (await this.asegurarInterno(v) === "creado") r.actores_internos_creados++;
      } catch (e) {
        this.#alError(e);
        r.fallas.push(e instanceof ErrorConflicto ? "alias_repetido" : "actor_interno_no_creado");
      }
    }
    // 3. Sin miniatura no hay actor interno: se quita el viejo.
    const plan = await this.#plan();
    for (const v of plan.videosConActorViejo.filter((x) => !x.miniatura_ruta)) {
      if (await this.#videos.quitarActorSi(v.id, v.actor_id as string)) r.enlaces_quitados++;
    }
    // 4. Viejos que quedaron libres.
    const final = await this.#plan();
    sumar(await this.#borrar(final.libres));
    if (final.viejos.length > final.libres.length) r.fallas.push("actor_en_uso"); // algún video lo sigue usando
    r.videos_sin_miniatura = final.sinMiniatura.length;
    return r;
  }

  /**
   * Deja el video con su actor interno: si tiene miniatura y su actor no es su interno, crea uno (cara = copia
   * de la miniatura, mismo bucket) y cambia videos.actor_id del anterior al nuevo, condicionado al anterior.
   * "existente" si ya lo tenía, si no tiene miniatura o si otro cambió el enlace a la vez (se deshace lo creado).
   * No borra el actor anterior: eso es borrarSiViejo().
   */
  async asegurarInterno(video: VideoDeReconocimiento): Promise<"creado" | "existente"> {
    if (!video.miniatura_ruta) return "existente";
    const anterior = video.actor_id;
    if (anterior && PlanDeActores.esSuInterno(video, await this.#actores.leer(anterior))) return "existente";

    const cara = await this.#almacen.copiarComoCara(video.miniatura_ruta);
    let actorId: string;
    try {
      actorId = await this.#actores.crear(aliasInterno(video.id), cara);
    } catch (e) {
      await this.#almacen.borrar("caras", [cara]).catch(this.#alError);
      throw e;
    }
    let enlazado = false;
    try {
      enlazado = await this.#videos.cambiarActorSi(video.id, anterior, actorId);
    } finally {
      if (!enlazado) {
        await this.#actores.borrar(actorId).catch(this.#alError);
        await this.#almacen.borrar("caras", [cara]).catch(this.#alError);
      }
    }
    return enlazado ? "creado" : "existente";
  }

  /** Borra ese actor (respuestas, fila y cara) solo si es viejo y ningún video lo usa. true si lo borró. */
  async borrarSiViejo(actorId: string): Promise<boolean> {
    const actor = (await this.#plan()).libres.find((a) => a.id === actorId);
    return actor ? (await this.#borrar([actor])).actores === 1 : false;
  }

  /** Respuestas de "¿conoces?", filas y, solo de las filas borradas, sus caras. */
  async #borrar(actores: Actor[]): Promise<Borrado> {
    const b: Borrado = { respuestas: 0, actores: 0, caras: 0, fallas: [] };
    if (!actores.length) return b;
    const ids = actores.map((a) => a.id);
    b.respuestas = await this.#contarRespuestas(ids);
    for (const grupo of ReemplazoDeActores.#grupos(ids)) {
      await this.#servicio.borrar("respuestas_conoce", { actor_id: `in.(${grupo.join(",")})` });
    }
    const borrados: Actor[] = [];
    for (const a of actores) {
      try {
        await this.#actores.borrar(a.id);
        borrados.push(a);
      } catch (e) {
        // Llave foránea: algo lo volvió a usar mientras tanto. Se deja y se informa.
        if (!(e instanceof ErrorConflicto)) throw e;
        b.fallas.push("actor_en_uso");
      }
    }
    b.actores = borrados.length;
    try {
      await this.#almacen.borrar("caras", borrados.map((a) => a.cara_ruta));
      b.caras = borrados.length;
    } catch (e) {
      this.#alError(e);
      b.fallas.push("caras_no_borradas");
    }
    return b;
  }
}

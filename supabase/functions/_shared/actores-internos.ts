// Reemplazo de los actores viejos (los que se crearon a mano con su foto) por el actor interno de cada video,
// cuya cara es una copia de la miniatura del video. Solo la clave de servicio, desde admin-reconocimiento.
//
// Un actor es "interno" si su alias es aliasInterno(id del video al que está enlazado). Todos los demás
// (los manuales A–D, o internos de videos borrados que quedaron sueltos) son "viejos" y se borran.
// revisar() solo cuenta (no cambia nada); reemplazar() hace, en este orden:
//   1. Quita el enlace videos.actor_id de los videos con actor viejo (condicionado al mismo actor).
//   2. Borra las filas de respuestas_conoce de los actores viejos (respuestas de prueba ya descartadas).
//   3. Borra las filas de actores viejos y luego sus archivos de cara en Storage.
//   4. A cada video con miniatura y sin actor le crea su actor interno (cara = copia de la miniatura) y lo
//      enlaza. Los videos sin miniatura quedan sin actor: no salen en "¿conoces?" y el panel lo avisa.
// Es repetible: si algo falla a la mitad, volver a ejecutarlo termina lo que falte. Ningún id ni alias va a logs.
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
  enlaces_quitados: number;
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
  readonly videosConActorViejo: VideoDeReconocimiento[];
  readonly sinMiniatura: VideoDeReconocimiento[];
  /** Videos con miniatura que quedarán sin actor interno (hoy sin actor o con uno viejo). */
  readonly porCrear: VideoDeReconocimiento[];

  constructor(actores: Actor[], videos: VideoDeReconocimiento[]) {
    const porId = new Map(actores.map((a) => [a.id, a]));
    const internos = new Set(videos.filter((v) => v.actor_id && porId.get(v.actor_id)?.alias === aliasInterno(v.id)).map((v) => v.actor_id as string));
    this.viejos = actores.filter((a) => !internos.has(a.id));
    const viejos = new Set(this.viejos.map((a) => a.id));
    this.videosConActorViejo = videos.filter((v) => v.actor_id && viejos.has(v.actor_id));
    this.sinMiniatura = videos.filter((v) => !v.miniatura_ruta);
    this.porCrear = videos.filter((v) => v.miniatura_ruta && (!v.actor_id || viejos.has(v.actor_id)));
  }
}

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

  async #plan(): Promise<{ plan: PlanDeActores; videos: VideoDeReconocimiento[] }> {
    const [actores, videos] = await Promise.all([this.#actores.listar(), this.#videos.todos()]);
    return { plan: new PlanDeActores(actores, videos), videos };
  }

  /** Cuántas filas de respuestas_conoce apuntan a esos actores. */
  async #contarRespuestas(ids: string[]): Promise<number> {
    let total = 0;
    for (const grupo of ReemplazoDeActores.#grupos(ids)) {
      total += await this.#servicio.contar("respuestas_conoce", { actor_id: `in.(${grupo.join(",")})` }, "actor_id");
    }
    return total;
  }

  static #grupos(ids: string[]): string[][] {
    const grupos: string[][] = [];
    for (let i = 0; i < ids.length; i += ReemplazoDeActores.IDS_POR_CONSULTA) grupos.push(ids.slice(i, i + ReemplazoDeActores.IDS_POR_CONSULTA));
    return grupos;
  }

  /** Vista previa: qué se perdería. No cambia nada. */
  async revisar(): Promise<Revision> {
    const { plan } = await this.#plan();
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
    const { plan } = await this.#plan();
    const r: ResultadoReemplazo = {
      enlaces_quitados: 0, respuestas_conoce_borradas: 0, actores_borrados: 0, caras_borradas: 0,
      actores_internos_creados: 0, videos_sin_miniatura: plan.sinMiniatura.length, fallas: [],
    };
    // 1. Enlaces de los videos con actor viejo.
    for (const v of plan.videosConActorViejo) {
      if (await this.#videos.quitarActorSi(v.id, v.actor_id as string)) r.enlaces_quitados++;
    }
    // 2. Respuestas de "¿conoces?" de los actores viejos.
    const ids = plan.viejos.map((a) => a.id);
    r.respuestas_conoce_borradas = await this.#contarRespuestas(ids);
    for (const grupo of ReemplazoDeActores.#grupos(ids)) {
      await this.#servicio.borrar("respuestas_conoce", { actor_id: `in.(${grupo.join(",")})` });
    }
    // 3. Filas de actores viejos y, solo de las borradas, sus caras.
    const borrados: Actor[] = [];
    for (const a of plan.viejos) {
      try {
        await this.#actores.borrar(a.id);
        borrados.push(a);
      } catch (e) {
        // Llave foránea: algo lo volvió a usar mientras tanto. Se deja y se informa.
        if (!(e instanceof ErrorConflicto)) throw e;
        r.fallas.push("actor_en_uso");
      }
    }
    r.actores_borrados = borrados.length;
    try {
      await this.#almacen.borrar("caras", borrados.map((a) => a.cara_ruta));
      r.caras_borradas = borrados.length;
    } catch (e) {
      this.#alError(e);
      r.fallas.push("caras_no_borradas");
    }
    // 4. Actor interno de cada video con miniatura y sin actor (se vuelve a leer: el paso 1 cambió los enlaces).
    const videos = await this.#videos.todos();
    for (const v of videos.filter((x) => x.miniatura_ruta && !x.actor_id)) {
      try {
        if (await this.crearInterno(v)) r.actores_internos_creados++;
      } catch (e) {
        this.#alError(e);
        r.fallas.push(e instanceof ErrorConflicto ? "alias_repetido" : "actor_interno_no_creado");
      }
    }
    return r;
  }

  /** Crea el actor interno del video con su miniatura como cara y lo enlaza. false si otro lo enlazó antes. */
  async crearInterno(video: VideoDeReconocimiento): Promise<boolean> {
    const cara = await this.#almacen.copiarComoCara(video.miniatura_ruta as string);
    let actorId: string;
    try {
      actorId = await this.#actores.crear(aliasInterno(video.id), cara);
    } catch (e) {
      await this.#almacen.borrar("caras", [cara]).catch(this.#alError);
      throw e;
    }
    let enlazado = false;
    try {
      enlazado = await this.#videos.asignarActorSiFalta(video.id, actorId);
    } finally {
      if (!enlazado) {
        await this.#actores.borrar(actorId).catch(this.#alError);
        await this.#almacen.borrar("caras", [cara]).catch(this.#alError);
      }
    }
    return enlazado;
  }
}

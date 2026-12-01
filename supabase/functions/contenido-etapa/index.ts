// Edge Function "contenido-etapa" (pública con pase). Solo GET, con el pase en Authorization, verificado
// igual que feed-videos (401 pase_invalido; 403 falta_registro). Según la etapa del participante devuelve:
// - "conoce": { etapa, actores: [{ id, cara_url }] }, una tarjeta por video de su orden_ciego que tenga
//   actor interno y miniatura (tarjetasConoce): id es el actor (lo que guarda respuestas_conoce) y cara_url es
//   la URL firmada de la MINIATURA del video, nunca una foto de actor. Orden pseudoaleatorio estable por
//   participante (SHA-256 de código + id de actor). Los videos sin miniatura no salen; si ninguno, va vacía.
// - "convencio" y "memoria": { etapa, videos: [{ id, miniatura_url }] } en el orden de su orden_ciego.
//   Un video sin miniatura usa la cara de su actor (el mismo fotograma en los actores internos); solo si no
//   tiene ninguna de las dos va con miniatura_url null (el feed pinta un cuadro gris). Nunca se quita un
//   video de la cuadrícula: su respuesta se guarda igual en respuestas_video.
// - "revelacion": { etapa, segundos_transcurridos } desde que entró a la etapa (actualizado_en).
// - "resultado": { etapa, aciertos, total }, calculado aquí con respuestas_evaluacion y clasificacion_videos
//   (ver CalculadoraDeResultado). Nunca el detalle por video, el origen ni el tipo.
// - Cualquier otra etapa (incluida "exposicion"): { etapa }.
// Las URLs son firmadas de 10 minutos del bucket privado "reconocimiento". Nunca devuelve el código, el
// número de video, el origen de los videos ni nada que revele cuáles son de IA.
import { Entorno, type LectorEntorno } from "../_shared/entorno.ts";
import { CanalHttp } from "../_shared/http.ts";
import { ParticipanteActual } from "../_shared/participante-actual.ts";
import { type Progreso } from "../_shared/progreso.ts";
import {
  AlmacenDeReconocimiento, OrdenEstable, RegistroDeActores, tarjetasConoce, VideosDeReconocimiento,
} from "../_shared/reconocimiento.ts";
import { RegistroDeClasificacion } from "../_shared/clasificacion.ts";
import { CalculadoraDeResultado, RegistroDeEvaluaciones } from "../_shared/evaluaciones.ts";
import { ClienteRest } from "../_shared/supabase.ts";
import { servir } from "../_shared/servidor.ts";

const FUNCION = "contenido-etapa";

/** Arma el contenido de cada etapa. Cada método devuelve solo lo que esa pantalla necesita. */
export class ContenidoDeEtapa {
  #videos: VideosDeReconocimiento;
  #actores: RegistroDeActores;
  #almacen: AlmacenDeReconocimiento;
  #evaluaciones: RegistroDeEvaluaciones;
  #clasificacion: RegistroDeClasificacion;

  constructor(servicio: ClienteRest) {
    this.#videos = new VideosDeReconocimiento(servicio);
    this.#actores = new RegistroDeActores(servicio);
    this.#almacen = new AlmacenDeReconocimiento(servicio);
    this.#evaluaciones = new RegistroDeEvaluaciones(servicio);
    this.#clasificacion = new RegistroDeClasificacion(servicio);
  }

  async de(codigo: string, progreso: Progreso, ahoraMs: number): Promise<Record<string, unknown>> {
    const { etapa } = progreso;
    if (etapa === "conoce") return { etapa, actores: await this.#caras(codigo, progreso.orden) };
    if (etapa === "convencio" || etapa === "memoria") return { etapa, videos: await this.#miniaturas(progreso.orden) };
    if (etapa === "revelacion") {
      return { etapa, segundos_transcurridos: Math.max(0, Math.floor((ahoraMs - progreso.actualizadoEnMs) / 1000)) };
    }
    if (etapa === "resultado") return { etapa, ...await this.#resultado(codigo, progreso.ordenEvaluacion ?? []) };
    return { etapa };
  }

  /** Solo los dos números: aciertos y total de videos con clasificación. */
  async #resultado(codigo: string, orden: string[]): Promise<{ aciertos: number; total: number }> {
    const [respuestas, origenes] = await Promise.all([this.#evaluaciones.respuestas(codigo), this.#clasificacion.origenes(orden)]);
    return CalculadoraDeResultado.calcular(orden, respuestas, origenes);
  }

  async #caras(codigo: string, orden: string[]): Promise<{ id: string; cara_url: string }[]> {
    const tarjetas = tarjetasConoce(await this.#videos.enOrden(orden));
    const miniaturaDe = new Map(tarjetas.map((t) => [t.actor_id, t.miniatura_ruta]));
    const ids = await OrdenEstable.ordenar(codigo, [...miniaturaDe.keys()]);
    const urls = await this.#almacen.firmar("miniaturas", [...miniaturaDe.values()]);
    return ids.map((id) => ({ id, cara_url: urls.get(miniaturaDe.get(id)!)! }));
  }

  async #miniaturas(orden: string[]): Promise<{ id: string; miniatura_url: string | null }[]> {
    const videos = await this.#videos.enOrden(orden);
    const rutas = videos.map((v) => v.miniatura_ruta).filter((r): r is string => r !== null);
    // Respaldo: la cara del actor de los videos que aún no tienen miniatura.
    const sinMiniatura = videos.filter((v) => !v.miniatura_ruta && v.actor_id).map((v) => v.actor_id as string);
    const actores = await this.#actores.enOrden([...new Set(sinMiniatura)]);
    const caraDe = new Map(actores.map((a) => [a.id, a.cara_ruta]));
    const [urls, caras] = await Promise.all([
      this.#almacen.firmar("miniaturas", rutas),
      this.#almacen.firmar("caras", [...caraDe.values()]),
    ]);
    return videos.map((v) => {
      if (v.miniatura_ruta) return { id: v.id, miniatura_url: urls.get(v.miniatura_ruta)! };
      const cara = v.actor_id ? caraDe.get(v.actor_id) : undefined;
      return { id: v.id, miniatura_url: cara ? caras.get(cara)! : null };
    });
  }
}

export async function manejar(peticion: Request, leer: LectorEntorno): Promise<Response> {
  const entorno = new Entorno(leer);
  let canal: CanalHttp;
  try {
    canal = new CanalHttp(entorno.requerido("ORIGEN_PERMITIDO"), ["GET"]);
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    return new Response(null, { status: 500 });
  }
  const corte = canal.filtrar(peticion);
  if (corte) return corte;

  try {
    if ([...new URL(peticion.url).searchParams.keys()].length) return canal.rechazo();
    const servicio = ClienteRest.deServicio(entorno);
    const participante = await new ParticipanteActual(entorno, servicio).abrir(CanalHttp.bearer(peticion));
    if ("rechazo" in participante) return canal.json(participante.rechazo.estado, { error: participante.rechazo.error });
    return canal.json(200, await new ContenidoDeEtapa(servicio).de(participante.codigo, participante.progreso, Date.now()));
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    return canal.json(503, { error: "servicio_no_disponible" });
  }
}

servir(manejar);

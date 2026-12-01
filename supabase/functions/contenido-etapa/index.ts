// Edge Function "contenido-etapa" (pública con pase). Solo GET, con el pase en Authorization, verificado
// igual que feed-videos (401 pase_invalido; 403 falta_registro). Según la etapa del participante devuelve:
// - "conoce", "convencio" y "memoria" trabajan sobre los videos PUBLICADOS en este momento (PantallasDeVideos):
//   primero los de su orden_ciego, en ese orden, y luego los publicados después de su registro. Un video no
//   publicado no sale en ninguna. (Antes salían solo los de orden_ciego, una foto fija tomada al registrarse:
//   por eso un participante registrado con menos videos publicados veía menos tarjetas.)
// - "conoce": { etapa, actores: [{ id, cara_url }] }, una tarjeta por video con actor interno (tarjetasConoce):
//   id es el actor (lo que guarda respuestas_conoce) y cara_url, la URL firmada de la MINIATURA del video, nunca
//   una foto de actor. Orden pseudoaleatorio estable por participante (SHA-256 de código + id de actor).
// - "convencio" y "memoria": { etapa, videos: [{ id, miniatura_url }] } en ese orden.
// - En las tres, una miniatura que falta o cuya firma falló va con URL null (el feed pinta un cuadro gris y lo
//   escribe en consola) y queda registrada aquí con una etiqueta fija; un video publicado sin actor también.
// - "revelacion": { etapa, segundos_transcurridos } desde que entró a la etapa (actualizado_en).
// - "resultado": { etapa, aciertos, total }, calculado aquí con respuestas_evaluacion y clasificacion_videos
//   (ver CalculadoraDeResultado). Nunca el detalle por video, el origen ni el tipo.
// - Cualquier otra etapa (incluida "exposicion"): { etapa }.
// Las URLs son firmadas de 10 minutos del bucket privado "reconocimiento". Nunca devuelve el código, el
// número de video, el origen de los videos ni nada que revele cuáles son de IA.
import { Entorno, ErrorControlado, type LectorEntorno } from "../_shared/entorno.ts";
import { CanalHttp } from "../_shared/http.ts";
import { ParticipanteActual } from "../_shared/participante-actual.ts";
import { type Progreso } from "../_shared/progreso.ts";
import {
  AlmacenDeReconocimiento, clasificarConoce, OrdenEstable, PantallasDeVideos, type VideoDeReconocimiento,
} from "../_shared/reconocimiento.ts";
import { RegistroDeClasificacion } from "../_shared/clasificacion.ts";
import { CalculadoraDeResultado, RegistroDeEvaluaciones } from "../_shared/evaluaciones.ts";
import { ClienteRest } from "../_shared/supabase.ts";
import { servir } from "../_shared/servidor.ts";

const FUNCION = "contenido-etapa";

/** Arma el contenido de cada etapa. Cada método devuelve solo lo que esa pantalla necesita. */
export class ContenidoDeEtapa {
  #pantallas: PantallasDeVideos;
  #almacen: AlmacenDeReconocimiento;
  #evaluaciones: RegistroDeEvaluaciones;
  #clasificacion: RegistroDeClasificacion;
  #avisar: (etiqueta: string) => void;

  /** avisar: registra una etiqueta fija (sin datos) de lo que no se pudo mostrar completo. */
  constructor(servicio: ClienteRest, avisar: (etiqueta: string) => void = () => {}) {
    this.#pantallas = new PantallasDeVideos(servicio);
    this.#almacen = new AlmacenDeReconocimiento(servicio);
    this.#evaluaciones = new RegistroDeEvaluaciones(servicio);
    this.#clasificacion = new RegistroDeClasificacion(servicio);
    this.#avisar = avisar;
  }

  async de(codigo: string, progreso: Progreso, ahoraMs: number): Promise<Record<string, unknown>> {
    const { etapa } = progreso;
    if (etapa === "conoce") return { etapa, actores: await this.#tarjetas(codigo, await this.#pantallas.de(codigo, progreso.orden)) };
    if (etapa === "convencio" || etapa === "memoria") {
      return { etapa, videos: await this.#miniaturas(await this.#pantallas.de(codigo, progreso.orden)) };
    }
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

  async #tarjetas(codigo: string, videos: VideoDeReconocimiento[]): Promise<{ id: string; cara_url: string | null }[]> {
    const { tarjetas, sinTarjeta, repetidos } = clasificarConoce(videos);
    if (sinTarjeta) this.#avisar(`conoce_videos_publicados_sin_actor_${sinTarjeta}`);
    if (repetidos) this.#avisar(`conoce_actores_repetidos_${repetidos}`);
    const miniaturaDe = new Map(tarjetas.map((t) => [t.actor_id, t.miniatura_ruta]));
    const [ids, urls] = await Promise.all([OrdenEstable.ordenar(codigo, [...miniaturaDe.keys()]), this.#firmar([...miniaturaDe.values()])]);
    return ids.map((id) => ({ id, cara_url: urls.get(miniaturaDe.get(id) ?? "") ?? null }));
  }

  async #miniaturas(videos: VideoDeReconocimiento[]): Promise<{ id: string; miniatura_url: string | null }[]> {
    const urls = await this.#firmar(videos.map((v) => v.miniatura_ruta));
    return videos.map((v) => ({ id: v.id, miniatura_url: urls.get(v.miniatura_ruta ?? "") ?? null }));
  }

  /** Firma las miniaturas que existan; las que faltan o no se firmaron quedan fuera del mapa y se registran. */
  async #firmar(rutas: (string | null)[]): Promise<Map<string, string>> {
    const conRuta = rutas.filter((r): r is string => r !== null);
    if (conRuta.length < rutas.length) this.#avisar(`videos_publicados_sin_miniatura_${rutas.length - conRuta.length}`);
    if (!conRuta.length) return new Map();
    const { urls, fallidas } = await this.#almacen.firmarDisponibles("miniaturas", conRuta);
    if (fallidas.length) this.#avisar(`miniaturas_sin_firma_${fallidas.length}`);
    return urls;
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
    const avisar = (etiqueta: string) => CanalHttp.registrarError(FUNCION, new ErrorControlado(etiqueta));
    const participante = await new ParticipanteActual(entorno, servicio).abrir(CanalHttp.bearer(peticion));
    if ("rechazo" in participante) return canal.json(participante.rechazo.estado, { error: participante.rechazo.error });
    return canal.json(200, await new ContenidoDeEtapa(servicio, avisar).de(participante.codigo, participante.progreso, Date.now()));
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    return canal.json(503, { error: "servicio_no_disponible" });
  }
}

servir(manejar);

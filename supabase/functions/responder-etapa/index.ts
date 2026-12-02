// Edge Function "responder-etapa" (pública con pase). Solo POST con JSON de máx. 4 KB y el pase, verificado
// igual que feed-videos (401 / 403 falta_registro). Cuerpo { etapa, marcados: [uuid], ninguno: boolean }
// (en "revelacion", solo { etapa }; en "exposicion", { etapa, si }; en "abierta", { etapa, texto }). Solo vale si etapa es la etapa actual del participante:
// "conoce", "convencio" y "memoria" validan y guardan con los mismos videos que mostró contenido-etapa: los
// publicados en este momento (PantallasDeVideos), nunca uno no publicado.
// - "conoce": marcados ⊆ actores de esos videos; una fila por actor en respuestas_conoce → "convencio".
// - "convencio": marcados ⊆ esos videos; una fila por video en respuestas_video (pregunta "haria",
//   posicion = lugar en la cuadrícula desde 1) → "revelacion".
// - "revelacion": solo si pasaron al menos 10 s desde que entró (actualizado_en); guarda
//   revelacion_aceptada_en → "memoria".
// - "memoria": igual que "convencio" con pregunta "deepfake" → "evaluacion". En la misma actualización
//   guarda orden_evaluacion (los ids de orden_ciego mezclados con Fisher-Yates y crypto.getRandomValues,
//   repetido hasta que difiera de orden_ciego si hay 2 o más) y posicion_evaluacion = 0.
// - "exposicion": cuerpo { etapa, si: boolean }; guarda deepfakes_previos en perfil_participante (solo si
//   seguía sin responder) → "abierta".
// - "abierta": cuerpo { etapa, texto: string | null }; pregunta abierta opcional (TextoAbierto): se recorta,
//   vacío → NULL, más de 500 caracteres → 400. Guarda solo perfil_participante.respuesta_abierta de su código
//   → "resultado". El resultado individual solo se calcula en "resultado": no se ve antes de contestar esto.
//   El texto nunca va a logs ni a respuestas de error.
// Sin duplicados; marcados vacío ⇔ ninguno true. Las filas se insertan en una sola sentencia (la clave
// primaria impide una segunda inserción) y la etapa avanza con una actualización condicionada a la etapa
// anterior; si no avanza, se borran las filas insertadas. Cualquier otra cosa: rechazo genérico.
// Responde 200 con { etapa } (la nueva) y nada más. Nunca registra pases, códigos ni ids.
import { Entorno, ErrorConflicto, type LectorEntorno } from "../_shared/entorno.ts";
import { CanalHttp } from "../_shared/http.ts";
import { type Participante, ParticipanteActual } from "../_shared/participante-actual.ts";
import { type Etapa, MezcladorSinSesgo, RegistroDeProgreso } from "../_shared/progreso.ts";
import { RegistroDePerfil } from "../_shared/perfil.ts";
import { actoresVisiblesDe, PantallasDeVideos } from "../_shared/reconocimiento.ts";
import {
  PREGUNTA_DE_ETAPA, RegistroDeRespuestas, type Respuesta, SIGUIENTE_ETAPA, ValidadorDeRespuesta,
} from "../_shared/respuestas.ts";
import { ClienteRest } from "../_shared/supabase.ts";
import { servir } from "../_shared/servidor.ts";

const FUNCION = "responder-etapa";
const MAX_CUERPO_BYTES = 4096;
const MIN_REVELACION_MS = 10_000;

/** Guarda la respuesta de la etapa actual y avanza. Devuelve la etapa nueva, o null si se rechaza. */
export class ContestadorDeEtapa {
  #servicio: ClienteRest;
  #progreso: RegistroDeProgreso;
  #respuestas: RegistroDeRespuestas;

  constructor(servicio: ClienteRest) {
    this.#servicio = servicio;
    this.#progreso = new RegistroDeProgreso(servicio);
    this.#respuestas = new RegistroDeRespuestas(servicio);
  }

  async contestar({ codigo, progreso }: Participante, respuesta: Respuesta, ahoraMs: number): Promise<Etapa | null> {
    const desde = progreso.etapa;
    const hacia = SIGUIENTE_ETAPA[desde];
    if (!hacia) return null;

    if (desde === "revelacion") {
      // La condición de tiempo también va en la actualización: la base decide con su propio actualizado_en.
      if (ahoraMs - progreso.actualizadoEnMs < MIN_REVELACION_MS) return null;
      const limite = new Date(ahoraMs - MIN_REVELACION_MS).toISOString();
      const cambio = await this.#progreso.cambiarEtapa(codigo, desde, hacia, ahoraMs, {
        condiciones: { actualizado_en: `lte.${limite}` }, extra: { revelacion_aceptada_en: new Date(ahoraMs).toISOString() },
      });
      return cambio ? hacia : null;
    }

    let insertar: () => Promise<void>;
    let deshacer: () => Promise<void>;
    let extra: Record<string, unknown> = {};
    if (desde === "exposicion") {
      const si = respuesta.si;
      if (si === null) return null;
      const perfil = new RegistroDePerfil(this.#servicio);
      insertar = async () => {
        // Ya respondida (p. ej., dos peticiones a la vez): se trata igual que una fila repetida.
        if (!(await perfil.guardarDeepfakesPrevios(codigo, si))) throw new ErrorConflicto("deepfakes_previos_respondido");
      };
      deshacer = () => perfil.borrarDeepfakesPrevios(codigo);
    } else if (desde === "abierta") {
      const perfil = new RegistroDePerfil(this.#servicio);
      insertar = () => perfil.guardarRespuestaAbierta(codigo, respuesta.texto);
      // No se deshace: si la etapa no avanzó porque otra petición simultánea ya lo hizo, borrar pisaría la suya;
      // si falló por la red, el participante sigue en "abierta" y su siguiente envío la sobrescribe.
      deshacer = async () => {};
    } else if (desde === "conoce") {
      // Las mismas tarjetas que mostró contenido-etapa (videos publicados con actor): nada que no se vio.
      const actores = actoresVisiblesDe(await new PantallasDeVideos(this.#servicio).de(codigo, progreso.orden));
      if (!ValidadorDeRespuesta.pertenecen(respuesta.marcados, actores)) return null;
      insertar = () => this.#respuestas.insertarConoce(codigo, actores, respuesta.marcados, ahoraMs);
      deshacer = () => this.#respuestas.borrarConoce(codigo);
    } else {
      const pregunta = PREGUNTA_DE_ETAPA[desde];
      if (!pregunta) return null;
      const videos = (await new PantallasDeVideos(this.#servicio).de(codigo, progreso.orden)).map((v) => v.id);
      if (!videos.length || !ValidadorDeRespuesta.pertenecen(respuesta.marcados, videos)) return null;
      insertar = () => this.#respuestas.insertarVideos(codigo, videos, respuesta.marcados, pregunta, ahoraMs);
      deshacer = () => this.#respuestas.borrarVideos(codigo, pregunta);
      if (desde === "memoria") {
        extra = { orden_evaluacion: MezcladorSinSesgo.mezclarDistinto(progreso.orden), posicion_evaluacion: 0 };
      }
    }

    try {
      await insertar();
    } catch (e) {
      if (e instanceof ErrorConflicto) return null; // ya contestó (p. ej., dos peticiones a la vez)
      throw e;
    }
    let cambio: boolean;
    try {
      cambio = await this.#progreso.cambiarEtapa(codigo, desde, hacia, ahoraMs, { extra });
    } catch (e) {
      // No se sabe si la actualización llegó a la base: se vuelve a leer antes de borrar nada.
      const actual = await this.#progreso.leer(codigo).catch(() => null);
      if (actual?.etapa === hacia) return hacia;
      if (actual?.etapa === desde) await deshacer().catch((e2) => CanalHttp.registrarError(FUNCION, e2));
      throw e;
    }
    if (!cambio) await deshacer().catch((e) => CanalHttp.registrarError(FUNCION, e));
    return cambio ? hacia : null;
  }
}

export async function manejar(peticion: Request, leer: LectorEntorno): Promise<Response> {
  const entorno = new Entorno(leer);
  let canal: CanalHttp;
  try {
    canal = new CanalHttp(entorno.requerido("ORIGEN_PERMITIDO"), ["POST"]);
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    return new Response(null, { status: 500 });
  }
  const corte = canal.filtrar(peticion);
  if (corte) return corte;

  try {
    // 1) Pase válido, sesión vigente y registrada.
    const servicio = ClienteRest.deServicio(entorno);
    const participante = await new ParticipanteActual(entorno, servicio).abrir(CanalHttp.bearer(peticion));
    if ("rechazo" in participante) return canal.json(participante.rechazo.estado, { error: participante.rechazo.error });

    // 2) Cuerpo exacto para la etapa actual.
    let cuerpo: unknown;
    try {
      cuerpo = await CanalHttp.leerJson(peticion, MAX_CUERPO_BYTES);
    } catch {
      return canal.rechazo();
    }
    const respuesta = ValidadorDeRespuesta.validar(cuerpo, participante.progreso.etapa);
    if (!respuesta) return canal.rechazo();

    // 3) Guardar y avanzar.
    const nueva = await new ContestadorDeEtapa(servicio).contestar(participante, respuesta, Date.now());
    return nueva ? canal.json(200, { etapa: nueva }) : canal.rechazo();
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    return canal.json(503, { error: "servicio_no_disponible" });
  }
}

servir(manejar);

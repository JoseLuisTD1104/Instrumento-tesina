// Edge Function "admin-reconocimiento" (solo administrador). Verifica la sesión igual que codigo-actual
// (JWT verificado por Supabase Auth y comparado con ADMIN_UID; falla cerrada). Solo POST con JSON de
// máx. 700 KB y { accion, ... }:
// - listar_miniaturas: { miniaturas: [{ video_id, miniatura_url }] } para la vista previa del panel.
// - preparar_video { video_id, imagen }: con el fotograma del video (generado en el panel) completa lo que
//   falte: la miniatura (si miniatura_ruta es null, o la reemplaza si es de respaldo) y el actor interno con
//   una copia de la miniatura como cara (caras/<uuid>), enlazado en videos.actor_id. Si el video tenía un actor
//   viejo (no "auto-…"), lo cambia por el interno y borra el viejo (respuestas_conoce, fila y cara). Nunca
//   reemplaza un fotograma ni un actor interno existentes. Responde { ok, miniatura: "creada"|"reemplazada"|"existente",
//   actor: "creado"|"existente" }; 404 si el video no existe.
// - respaldar_miniatura { video_id, imagen }: si el video no tiene miniatura y su fotograma no se pudo sacar,
//   guarda la imagen (su foto de perfil, preparada en el panel) en miniaturas/respaldo/ y, si no tiene su
//   actor interno, lo crea igual que preparar_video. Responde { ok, miniatura: "creada"|"existente", actor: "creado"|"existente" }.
// - asegurar_actor { video_id }: si el video ya tiene miniatura, le asegura su actor interno sin imagen nueva
//   (igual que preparar_video). Lo usa el panel al publicar un video al que le falta el actor. Responde
//   { ok, actor: "creado"|"existente", miniatura: boolean } (miniatura false: falta el fotograma; el panel lo
//   saca con preparar_video). 404 si el video no existe.
// - revisar_actores: vista previa, sin cambios: { actores_viejos: [{ alias, videos }], respuestas_conoce,
//   videos_con_actor_viejo, videos_sin_miniatura, actores_internos_a_crear } (ver actores-internos.ts).
// - reemplazar_actores: liga cada video con miniatura a su actor interno (nuevo, con copia de la miniatura) y
//   luego borra los actores viejos (respuestas_conoce, filas y caras). { ok, enlaces_quitados, respuestas_conoce_borradas, actores_borrados,
//   caras_borradas, actores_internos_creados, videos_sin_miniatura, fallas }.
// - listar_clasificacion: { clasificacion: [{ video_id, origen, tipo }] } de los videos ya clasificados.
// - fijar_clasificacion { video_id, origen: "real" | "ia", tipo: "ingenieria_social" | "normal" }: inserta o
//   actualiza la clasificación (404 si el video no existe). Solo pasa por aquí: el panel nunca la lee directo.
// imagen va en base64; el tipo (jpeg, png o webp) se decide por los bytes iniciales y no puede pasar de
// 400 KB ya decodificada. La ruta la genera el servidor; al reemplazar una imagen se borra la anterior.
// Errores con etiquetas fijas, sin datos. Nunca registra ids, alias, rutas ni tokens.
import { Entorno, ErrorConflicto, type LectorEntorno } from "../_shared/entorno.ts";
import { CanalHttp } from "../_shared/http.ts";
import { VerificadorDeAdministrador } from "../_shared/administrador.ts";
import { PATRON_UUID } from "../_shared/progreso.ts";
import {
  AlmacenDeReconocimiento, type Carpeta, esRespaldo, ValidadorDeImagen, VideosDeReconocimiento,
} from "../_shared/reconocimiento.ts";
import { ReemplazoDeActores } from "../_shared/actores-internos.ts";
import { RegistroDeClasificacion, ValidadorDeClasificacion } from "../_shared/clasificacion.ts";
import { ClienteRest } from "../_shared/supabase.ts";
import { servir } from "../_shared/servidor.ts";

const FUNCION = "admin-reconocimiento";
const MAX_CUERPO_BYTES = 700 * 1024;

/** Campos que acepta cada acción (además de "accion"); cualquier otro invalida la petición. */
const CAMPOS: Record<string, string[]> = {
  listar_miniaturas: [],
  asegurar_actor: ["video_id"],
  revisar_actores: [],
  reemplazar_actores: [],
  listar_clasificacion: [],
  fijar_clasificacion: ["video_id", "origen", "tipo"],
  preparar_video: ["video_id", "imagen"],
  respaldar_miniatura: ["video_id", "imagen"],
};

/** Resultado de una acción: estado HTTP y cuerpo. */
type Resultado = [number, Record<string, unknown>];
const INVALIDA: Resultado = [400, { error: "solicitud_invalida" }];
const IMAGEN_INVALIDA: Resultado = [400, { error: "imagen_invalida" }];
const NO_ENCONTRADO: Resultado = [404, { error: "no_encontrado" }];
const OK: Resultado = [200, { ok: true }];

function uuid(valor: unknown): string | null {
  return typeof valor === "string" && PATRON_UUID.test(valor) ? valor.toLowerCase() : null;
}

/** Cada acción del panel sobre miniaturas, actores internos y la clasificación de los videos. */
class AccionesDeReconocimiento {
  #videos: VideosDeReconocimiento;
  #almacen: AlmacenDeReconocimiento;
  #clasificacion: RegistroDeClasificacion;
  #reemplazo: ReemplazoDeActores;

  constructor(servicio: ClienteRest) {
    this.#reemplazo = new ReemplazoDeActores(servicio, (e) => CanalHttp.registrarError(FUNCION, e));
    this.#videos = new VideosDeReconocimiento(servicio);
    this.#almacen = new AlmacenDeReconocimiento(servicio);
    this.#clasificacion = new RegistroDeClasificacion(servicio);
  }

  async ejecutar(accion: string, c: Record<string, unknown>): Promise<Resultado> {
    switch (accion) {
      case "listar_miniaturas": return await this.#listarMiniaturas();
      case "asegurar_actor": return await this.#asegurarActor(c.video_id);
      case "revisar_actores": return [200, await this.#reemplazo.revisar()];
      case "reemplazar_actores": return [200, { ok: true, ...await this.#reemplazo.reemplazar() }];
      case "listar_clasificacion": return [200, { clasificacion: await this.#clasificacion.listar() }];
      case "fijar_clasificacion": return await this.#fijarClasificacion(c.video_id, c.origen, c.tipo);
      case "preparar_video": return await this.#prepararVideo(c.video_id, c.imagen);
      case "respaldar_miniatura": return await this.#respaldarMiniatura(c.video_id, c.imagen);
      default: return INVALIDA;
    }
  }

  async #listarMiniaturas(): Promise<Resultado> {
    const videos = (await this.#videos.todos()).filter((v) => v.miniatura_ruta);
    const urls = await this.#almacen.firmar("miniaturas", videos.map((v) => v.miniatura_ruta as string));
    return [200, { miniaturas: videos.map((v) => ({ video_id: v.id, miniatura_url: urls.get(v.miniatura_ruta as string)! })) }];
  }

  async #fijarClasificacion(videoRecibido: unknown, origen: unknown, tipo: unknown): Promise<Resultado> {
    const clasificacion = ValidadorDeClasificacion.validar(videoRecibido, origen, tipo);
    if (!clasificacion) return INVALIDA;
    if (!(await this.#videos.leer(clasificacion.video_id))) return NO_ENCONTRADO; // la tabla no tiene llave foránea
    await this.#clasificacion.fijar(clasificacion, Date.now());
    return OK;
  }

  /** Completa miniatura y actor interno, sin tocar lo que ya existe. 409 alias_repetido si quedó un actor suelto. */
  async #prepararVideo(videoRecibido: unknown, imagenRecibida: unknown): Promise<Resultado> {
    const id = uuid(videoRecibido);
    if (!id) return INVALIDA;
    const imagen = ValidadorDeImagen.validar(imagenRecibida);
    if (!imagen) return IMAGEN_INVALIDA;
    const video = await this.#videos.leer(id);
    if (!video) return NO_ENCONTRADO;

    let miniatura = "existente";
    const anterior = video.miniatura_ruta;
    if (!anterior || esRespaldo(anterior)) {
      const nueva = await this.#almacen.subir("miniaturas", imagen);
      // Si otra petición la cambió mientras tanto, se conserva la suya y se borra la recién subida.
      if (await this.#reemplazar("miniaturas", nueva, () => this.#videos.cambiarMiniatura(id, anterior, nueva))) {
        miniatura = anterior ? "reemplazada" : "creada";
        if (anterior) await this.#borrarSilencioso("miniaturas", anterior);
      }
    }

    const actor = await this.#actorInterno(id);
    return [200, { ok: true, miniatura, actor }];
  }

  /** Actor interno con la miniatura que ya tiene el video (sin imagen nueva). */
  async #asegurarActor(videoRecibido: unknown): Promise<Resultado> {
    const id = uuid(videoRecibido);
    if (!id) return INVALIDA;
    const video = await this.#videos.leer(id);
    if (!video) return NO_ENCONTRADO;
    return [200, { ok: true, actor: await this.#actorInterno(id), miniatura: Boolean(video.miniatura_ruta) }];
  }

  /** Miniatura de respaldo: solo si el video no tiene ninguna. Asegura su actor interno. */
  async #respaldarMiniatura(videoRecibido: unknown, imagenRecibida: unknown): Promise<Resultado> {
    const id = uuid(videoRecibido);
    if (!id) return INVALIDA;
    const imagen = ValidadorDeImagen.validar(imagenRecibida);
    if (!imagen) return IMAGEN_INVALIDA;
    const video = await this.#videos.leer(id);
    if (!video) return NO_ENCONTRADO;
    if (video.miniatura_ruta) return [200, { ok: true, miniatura: "existente", actor: await this.#actorInterno(id) }];
    const nueva = await this.#almacen.subir("miniaturas", imagen, { respaldo: true });
    const guardada = await this.#reemplazar("miniaturas", nueva, () => this.#videos.cambiarMiniatura(id, null, nueva));
    const actor = await this.#actorInterno(id);
    return [200, { ok: true, miniatura: guardada ? "creada" : "existente", actor }];
  }

  /**
   * Deja el video con su actor interno (cara = copia de su miniatura) si tiene miniatura. Si tenía un actor viejo
   * (manual o de otro video), cambia el enlace al interno y borra el viejo con sus respuestas de «¿conoces?» y su
   * cara si ningún otro video lo usa. Devuelve "creado" o "existente" (ya lo tenía, no tiene miniatura, u otro
   * cambió el enlace a la vez). Un viejo que no se pudo borrar no falla la petición: lo termina reemplazar_actores.
   */
  async #actorInterno(id: string): Promise<"creado" | "existente"> {
    const video = await this.#videos.leer(id);
    if (!video) return "existente";
    const estado = await this.#reemplazo.asegurarInterno(video);
    if (estado === "creado" && video.actor_id) {
      await this.#reemplazo.borrarSiViejo(video.actor_id).catch((e) => CanalHttp.registrarError(FUNCION, e));
    }
    return estado;
  }

  /** Guarda la ruta nueva; si no se pudo (o falló), borra el objeto recién subido. */
  async #reemplazar(carpeta: Carpeta, nueva: string, guardar: () => Promise<boolean>): Promise<boolean> {
    let guardado = false;
    try {
      guardado = await guardar();
    } finally {
      if (!guardado) await this.#borrarSilencioso(carpeta, nueva);
    }
    return guardado;
  }

  /** Un objeto que no se pudo borrar no detiene la operación: queda huérfano, sin datos en el log. */
  async #borrarSilencioso(carpeta: Carpeta, ruta: string): Promise<void> {
    await this.#almacen.borrar(carpeta, [ruta]).catch((e) => CanalHttp.registrarError(FUNCION, e));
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
    // 1) Solo el administrador.
    if (!(await new VerificadorDeAdministrador(entorno).verificar(peticion))) return canal.json(401, { error: "no_autorizado" });

    // 2) Acción y campos exactos.
    let cuerpo: unknown;
    try {
      cuerpo = await CanalHttp.leerJson(peticion, MAX_CUERPO_BYTES);
    } catch {
      return canal.rechazo();
    }
    if (typeof cuerpo !== "object" || cuerpo === null || Array.isArray(cuerpo)) return canal.rechazo();
    const c = cuerpo as Record<string, unknown>;
    const accion = c.accion;
    const permitidos = typeof accion === "string" && Object.hasOwn(CAMPOS, accion) ? CAMPOS[accion] : null;
    const claves = Object.keys(c).filter((k) => k !== "accion");
    if (!permitidos || claves.length !== permitidos.length || !permitidos.every((k) => claves.includes(k))) return canal.rechazo();

    // 3) La acción, con la clave de servicio (ya se verificó al administrador).
    const [estado, respuesta] = await new AccionesDeReconocimiento(ClienteRest.deServicio(entorno)).ejecutar(accion as string, c);
    return canal.json(estado, respuesta);
  } catch (e) {
    CanalHttp.registrarError(FUNCION, e);
    // Un actor interno suelto con el mismo alias impide crear el del video: "Reemplazar actores viejos" lo limpia.
    if (e instanceof ErrorConflicto) return canal.json(409, { error: "alias_repetido" });
    return canal.json(503, { error: "servicio_no_disponible" });
  }
}

servir(manejar);

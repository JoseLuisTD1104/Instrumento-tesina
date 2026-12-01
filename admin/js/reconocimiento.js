"use strict";

/**
 * Material de reconocimiento de cada video: su miniatura y su actor interno. Ninguno se crea a mano: los dos
 * salen del fotograma del segundo 1 del video (miniaturas.js) y se guardan con la acción preparar_video de la
 * Edge Function "admin-reconocimiento" (solo administrador), que crea un actor por video con esa imagen como
 * cara y lo enlaza en videos.actor_id. El panel nunca escribe directo en Storage ni en la tabla actores.
 * Todo texto se pinta con textContent.
 */

/** Llamadas a "admin-reconocimiento" con mensajes claros para el administrador (sin datos internos). */
class ClienteReconocimiento {
  static FUNCION = "admin-reconocimiento";
  static MENSAJES = Object.freeze({
    imagen_invalida: "El servidor rechazó el fotograma: debe ser JPEG y pesar como máximo 400 KB.",
    alias_repetido: "Ya existe un actor interno para ese video, pero no está enlazado. Revisa la tabla actores.",
    no_encontrado: "El video ya no existe. Recarga la lista.",
    actor_ya_asignado: "Otro video ya tiene ese actor. Recarga e intenta de nuevo.",
    // Una versión vieja de la función no conoce preparar_video ni respaldar_miniatura y responde esto.
    solicitud_invalida: "La función admin-reconocimiento rechazó la acción: probablemente no está desplegada su última versión.",
  });

  #cliente;

  constructor(clienteSupabase) {
    this.#cliente = clienteSupabase;
  }

  async #invocar(accion, datos = {}) {
    let respuesta;
    try {
      respuesta = await this.#cliente.functions.invoke(ClienteReconocimiento.FUNCION, { body: { accion, ...datos } });
    } catch {
      throw new ErrorPanel("No hay conexión con el servidor.");
    }
    const { data, error } = respuesta;
    if (error) {
      const estado = error.context?.status;
      if (estado === 401) throw new ErrorPanel("El servidor no reconoce tu sesión de administrador. Vuelve a iniciar sesión.");
      const cuerpo = await error.context?.json?.().catch(() => null);
      if (estado === 404 && !cuerpo?.error) throw new ErrorPanel("La función admin-reconocimiento no está desplegada en Supabase.");
      throw new ErrorPanel(ClienteReconocimiento.MENSAJES[cuerpo?.error]
        ?? `El servidor no pudo completar la operación${estado ? ` (HTTP ${estado}${cuerpo?.error ? `, ${cuerpo.error}` : ""})` : ""}.`);
    }
    return data;
  }

  /** Map(video_id → URL firmada de la miniatura) */
  async listarMiniaturas() {
    const datos = await this.#invocar("listar_miniaturas");
    if (!Array.isArray(datos?.miniaturas)) throw new ErrorPanel("No se pudieron leer las miniaturas.");
    return new Map(datos.miniaturas.map((m) => [m.video_id, m.miniatura_url]));
  }

  /** Completa la miniatura y el actor interno que le falten al video. { miniatura, actor }: "creada"/"creado" o "existente". */
  async prepararVideo(videoId, imagen) {
    const datos = await this.#invocar("preparar_video", { video_id: videoId, imagen });
    if (datos?.ok !== true) throw new ErrorPanel("El servidor no confirmó la preparación del video.");
    return { miniatura: datos.miniatura, actor: datos.actor };
  }

  /** Miniatura de respaldo (foto de perfil) de un video sin miniatura cuyo fotograma no se pudo sacar. */
  async respaldarMiniatura(videoId, imagen) {
    const datos = await this.#invocar("respaldar_miniatura", { video_id: videoId, imagen });
    if (datos?.ok !== true) throw new ErrorPanel("El servidor no confirmó la miniatura de respaldo.");
    return datos.miniatura;
  }

  /** Actor interno con la miniatura que el video ya tiene. { actor: "creado"|"existente", miniatura: boolean }. */
  async asegurarActor(videoId) {
    const datos = await this.#invocar("asegurar_actor", { video_id: videoId });
    if (datos?.ok !== true) throw new ErrorPanel("El servidor no confirmó el actor interno del video.");
    return { actor: datos.actor, miniatura: datos.miniatura === true };
  }

  /** Vista previa sin cambios de "Reemplazar actores viejos": qué se borraría y qué se crearía. */
  async revisarActores() {
    const d = await this.#invocar("revisar_actores");
    if (!Array.isArray(d?.actores_viejos) || !Number.isInteger(d?.respuestas_conoce)) throw new ErrorPanel("No se pudo revisar los actores.");
    return d;
  }

  /** Borra los actores viejos y crea el actor interno de cada video con miniatura. Devuelve los conteos. */
  async reemplazarActores() {
    const d = await this.#invocar("reemplazar_actores");
    if (d?.ok !== true) throw new ErrorPanel("El servidor no confirmó el reemplazo de actores.");
    return d;
  }

  /** Map(video_id → { origen, tipo }) de los videos ya clasificados. */
  async listarClasificacion() {
    const datos = await this.#invocar("listar_clasificacion");
    if (!Array.isArray(datos?.clasificacion)) throw new ErrorPanel("No se pudo leer la clasificación de los videos.");
    return new Map(datos.clasificacion.map((c) => [c.video_id, { origen: c.origen, tipo: c.tipo }]));
  }

  fijarClasificacion(videoId, origen, tipo) { return this.#invocar("fijar_clasificacion", { video_id: videoId, origen, tipo }); }
}

/**
 * Convierte un lienzo a JPEG con calidad 0.8. Devuelve el base64 (sin prefijo) y una URL local (blob:) para la
 * vista previa, que hay que liberar con liberar().
 */
class CodificadorJpeg {
  static CALIDAD = 0.8;

  static async codificar(lienzo) {
    const blob = await new Promise((resolver) => lienzo.toBlob(resolver, "image/jpeg", CodificadorJpeg.CALIDAD));
    if (!blob) throw new ErrorPanel("No se pudo convertir la imagen.");
    return { base64: await CodificadorJpeg.#base64(blob), vista: URL.createObjectURL(blob) };
  }

  static liberar(vista) {
    if (vista?.startsWith("blob:")) URL.revokeObjectURL(vista);
  }

  static async #base64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binario = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binario += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binario);
  }
}

/**
 * Controles de reconocimiento de cada fila de "Administrar videos": número permanente ("N.º 7"), la miniatura
 * generada desde el video (o la etiqueta "miniatura de respaldo" si salió de la foto de perfil) y el origen y
 * el tipo (ControlesDeClasificacion). El actor no se ve ni se elige: es interno y lo crean la subida o la
 * preparación automática de "Administrar videos".
 */
class ControlesDeReconocimiento {
  #clasificacion;
  #cliente;
  #miniaturas = new Map();

  constructor(cliente) {
    this.#cliente = cliente;
    this.#clasificacion = new ControlesDeClasificacion(cliente);
  }

  async cargar() {
    const [miniaturas] = await Promise.all([this.#cliente.listarMiniaturas(), this.#clasificacion.cargar()]);
    this.#miniaturas = miniaturas;
  }

  conectar(fila, video) {
    const numero = fila.querySelector("[data-numero]");
    numero.textContent = Number.isInteger(video.numero_video) ? `N.º ${video.numero_video}` : "N.º —";
    const caja = fila.querySelector("[data-miniatura-caja]");
    const previa = fila.querySelector("[data-miniatura-previa]");
    const url = this.#miniaturas.get(video.id) ?? null;
    caja.hidden = !url;
    previa.alt = `Miniatura de «${video.titulo}»`;
    if (url) previa.src = url;
    fila.querySelector("[data-respaldo]").hidden = !ServicioDeMiniaturas.esRespaldo(video);
    // Sin miniatura no hay tarjeta en "¿conoces?" (ni actor interno): que se vea.
    fila.querySelector("[data-sin-miniatura]").hidden = Boolean(video.miniatura_ruta);
    this.#clasificacion.conectar(fila, video);
  }
}

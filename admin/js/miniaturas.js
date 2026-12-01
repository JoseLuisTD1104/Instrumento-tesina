"use strict";

/**
 * Miniaturas generadas desde el propio video, en el navegador: un <video> oculto se lleva al mismo instante
 * (SEGUNDO) y ese fotograma se dibuja en un lienzo de 360 × 640 (9:16), recortado al centro como en el feed, y
 * se convierte a JPEG con CodificadorJpeg. Todos los videos usan el mismo instante, tamaño, proporción y
 * calidad, para que la miniatura no delate si un video es real o hecho con IA. Se guarda con la acción
 * preparar_video de "admin-reconocimiento" como miniatura y como cara del actor interno del video.
 *
 * Fuentes: el archivo local recién elegido (URL blob:, nunca contamina el lienzo) o la URL firmada del bucket
 * privado "videos" con crossOrigin="anonymous". Storage responde con Access-Control-Allow-Origin, así que el
 * lienzo queda legible; si no lo hiciera, toBlob lanza SecurityError y se informa sin subir nada.
 *
 * Respaldo: si el navegador no puede abrir el video (ErrorDeCaptura), la miniatura sale de la foto de perfil
 * del video (bucket público "imagenes"), con el mismo tamaño, recorte y calidad, y se guarda aparte
 * (miniaturas/respaldo/) para que el panel la marque. Nunca se usa como cara del actor interno.
 */

/** El navegador no pudo abrir el video o leer su fotograma (no es una falla del servidor). */
class ErrorDeCaptura extends ErrorPanel {}

class GeneradorDeMiniatura {
  static ANCHO = 360;
  static ALTO = 640;
  static SEGUNDO = 1;
  static ESPERA_MS = 20_000;
  static TOLERANCIA_S = 0.05;

  /** { base64, vista } desde un File de video. */
  async desdeArchivo(archivo) {
    const url = URL.createObjectURL(archivo);
    try {
      return await this.#capturar(url, false);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** { base64, vista } desde una URL firmada de Storage. */
  async desdeUrl(url) {
    return await this.#capturar(url, true);
  }

  /** { base64, vista } desde una imagen pública (la foto de perfil), con el mismo tamaño y recorte. */
  async desdeImagen(url) {
    const imagen = new Image();
    imagen.crossOrigin = "anonymous";
    imagen.src = url;
    try {
      await imagen.decode();
    } catch {
      throw new ErrorPanel("No se pudo abrir la foto de perfil para la miniatura de respaldo.");
    }
    return await this.#codificar(this.#dibujar(imagen, imagen.naturalWidth, imagen.naturalHeight), "la foto de perfil");
  }

  liberar(vista) { CodificadorJpeg.liberar(vista); }

  /** Instante a capturar: SEGUNDO, o la mitad del video si dura menos (siempre la misma regla). */
  static instante(duracion) {
    if (!Number.isFinite(duracion) || duracion <= 0) return 0;
    return duracion > GeneradorDeMiniatura.SEGUNDO ? GeneradorDeMiniatura.SEGUNDO : duracion / 2;
  }

  async #capturar(src, remoto) {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    if (remoto) video.crossOrigin = "anonymous";
    try {
      await this.#esperar(video, "loadeddata", () => { video.src = src; });
      const objetivo = GeneradorDeMiniatura.instante(video.duration);
      await this.#esperar(video, "seeked", () => { video.currentTime = objetivo; });
      // Si el servidor no permite saltar dentro del video, se quedaría en otro fotograma: mejor no guardar nada.
      if (Math.abs(video.currentTime - objetivo) > GeneradorDeMiniatura.TOLERANCIA_S) {
        throw new ErrorDeCaptura("No se pudo llevar el video al instante de la miniatura.");
      }
      await this.#fotogramaListo(video);
      if (!video.videoWidth || !video.videoHeight) throw new ErrorDeCaptura("El navegador no pudo leer la imagen del video.");
      return await this.#codificar(this.#dibujar(video, video.videoWidth, video.videoHeight), "el video");
    } finally {
      video.removeAttribute("src");
      video.load();
    }
  }

  /** Tras el salto, espera a que el fotograma esté pintado (requestVideoFrameCallback, con tope de 500 ms). */
  #fotogramaListo(video) {
    if (typeof video.requestVideoFrameCallback !== "function") return Promise.resolve();
    return new Promise((resolver) => {
      const reloj = setTimeout(resolver, 500);
      video.requestVideoFrameCallback(() => { clearTimeout(reloj); resolver(); });
    });
  }

  /** JPEG del lienzo; si el lienzo quedó contaminado (CORS), lo dice sin subir nada. */
  async #codificar(lienzo, origen) {
    try {
      return await CodificadorJpeg.codificar(lienzo);
    } catch (e) {
      if (e?.name === "SecurityError") {
        const Clase = origen === "el video" ? ErrorDeCaptura : ErrorPanel;
        throw new Clase(`Storage no permitió leer ${origen} desde el panel (CORS): no se generó la miniatura.`);
      }
      throw e;
    }
  }

  /** Recorte al centro (como object-fit: cover) sobre fondo negro. */
  #dibujar(fuente, anchoFuente, altoFuente) {
    const { ANCHO, ALTO } = GeneradorDeMiniatura;
    const lienzo = document.createElement("canvas");
    lienzo.width = ANCHO;
    lienzo.height = ALTO;
    const ctx = lienzo.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, ANCHO, ALTO);
    const escala = Math.max(ANCHO / anchoFuente, ALTO / altoFuente);
    const ancho = anchoFuente * escala;
    const alto = altoFuente * escala;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(fuente, (ANCHO - ancho) / 2, (ALTO - alto) / 2, ancho, alto);
    return lienzo;
  }

  /** Ejecuta accion() y espera el evento; falla con error del video o tras ESPERA_MS. */
  #esperar(video, evento, accion) {
    return new Promise((resolver, rechazar) => {
      const limpiar = () => {
        clearTimeout(reloj);
        video.removeEventListener(evento, listo);
        video.removeEventListener("error", fallo);
      };
      const listo = () => { limpiar(); resolver(); };
      const fallo = () => {
        limpiar();
        rechazar(new ErrorDeCaptura(video.crossOrigin
          ? "No se pudo abrir el video desde Storage para sacar la miniatura (permiso CORS o enlace vencido)."
          : "El navegador no pudo abrir el video para sacar la miniatura."));
      };
      const reloj = setTimeout(() => { limpiar(); rechazar(new ErrorDeCaptura("El video tardó demasiado en cargar para sacar la miniatura.")); },
        GeneradorDeMiniatura.ESPERA_MS);
      video.addEventListener(evento, listo, { once: true });
      video.addEventListener("error", fallo, { once: true });
      accion();
    });
  }
}

/**
 * Completa la miniatura y el actor interno de los videos ya registrados. Primero el fotograma (acción
 * preparar_video, que también reemplaza una miniatura de respaldo); si el navegador no puede abrir el video y
 * este no tiene miniatura, usa la foto de perfil como respaldo (acción respaldar_miniatura, sin actor).
 */
class ServicioDeMiniaturas {
  /** Prefijo de miniatura_ruta de las miniaturas de respaldo (el mismo que usa el servidor). */
  static PREFIJO_RESPALDO = "miniaturas/respaldo/";

  #generador;
  #cliente;
  #repo;

  /** cliente: ClienteReconocimiento; repo: VideoRepositorio (URL firmada del video y URL de la foto). */
  constructor(generador, cliente, repo) {
    this.#generador = generador;
    this.#cliente = cliente;
    this.#repo = repo;
  }

  static esRespaldo(video) {
    return typeof video.miniatura_ruta === "string" && video.miniatura_ruta.startsWith(ServicioDeMiniaturas.PREFIJO_RESPALDO);
  }

  /** Hay que intentarlo: sin miniatura, con miniatura de respaldo o sin actor interno. */
  static pendiente(video) {
    return !video.miniatura_ruta || !video.actor_id || ServicioDeMiniaturas.esRespaldo(video);
  }

  /** Captura sin subir (para hacerla antes de subir el video y no dejarlo a medias). */
  capturarDeArchivo(archivo) { return this.#generador.desdeArchivo(archivo); }

  /** Guarda una captura ya hecha del video. Devuelve { miniatura, actor }. */
  async preparar(videoId, captura) {
    try {
      return await this.#cliente.prepararVideo(videoId, captura.base64);
    } finally {
      this.#generador.liberar(captura.vista);
    }
  }

  /**
   * Intenta el fotograma desde Storage; si el navegador no puede abrir el video y no hay miniatura, pone la de
   * respaldo. Devuelve "fotograma", "respaldo" o "sin_fotograma" (ya tenía miniatura: se conserva como está).
   * Lanza si falla el servidor o si tampoco hay foto de perfil utilizable.
   */
  async completar(video) {
    const url = await this.#repo.urlVideo(video.ruta_archivo);
    let captura;
    try {
      captura = await this.#generador.desdeUrl(url);
    } catch (e) {
      if (!(e instanceof ErrorDeCaptura)) throw e;
      if (video.miniatura_ruta) return "sin_fotograma";
      await this.#respaldar(video);
      return "respaldo";
    }
    await this.preparar(video.id, captura);
    return "fotograma";
  }

  async #respaldar(video) {
    const urlFoto = this.#repo.urlImagen(video.foto_perfil_ruta);
    if (!urlFoto) throw new ErrorPanel("El video no se pudo abrir y no tiene foto de perfil para la miniatura de respaldo.");
    const captura = await this.#generador.desdeImagen(urlFoto);
    try {
      await this.#cliente.respaldarMiniatura(video.id, captura.base64);
    } finally {
      this.#generador.liberar(captura.vista);
    }
  }
}

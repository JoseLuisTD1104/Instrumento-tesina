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
 */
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
        throw new ErrorPanel("No se pudo llevar el video al instante de la miniatura.");
      }
      await this.#fotogramaListo(video);
      if (!video.videoWidth || !video.videoHeight) throw new ErrorPanel("El navegador no pudo leer la imagen del video.");
      const lienzo = this.#dibujar(video);
      try {
        return await CodificadorJpeg.codificar(lienzo);
      } catch (e) {
        if (e?.name === "SecurityError") {
          throw new ErrorPanel("Storage no permitió leer el video desde el panel (CORS): no se generó la miniatura.");
        }
        throw e;
      }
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

  /** Recorte al centro (como object-fit: cover) sobre fondo negro. */
  #dibujar(video) {
    const { ANCHO, ALTO } = GeneradorDeMiniatura;
    const lienzo = document.createElement("canvas");
    lienzo.width = ANCHO;
    lienzo.height = ALTO;
    const ctx = lienzo.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, ANCHO, ALTO);
    const escala = Math.max(ANCHO / video.videoWidth, ALTO / video.videoHeight);
    const ancho = video.videoWidth * escala;
    const alto = video.videoHeight * escala;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(video, (ANCHO - ancho) / 2, (ALTO - alto) / 2, ancho, alto);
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
        rechazar(new ErrorPanel(video.crossOrigin
          ? "No se pudo abrir el video desde Storage para sacar la miniatura (permiso CORS o enlace vencido)."
          : "El navegador no pudo abrir el video para sacar la miniatura."));
      };
      const reloj = setTimeout(() => { limpiar(); rechazar(new ErrorPanel("El video tardó demasiado en cargar para sacar la miniatura.")); },
        GeneradorDeMiniatura.ESPERA_MS);
      video.addEventListener(evento, listo, { once: true });
      video.addEventListener("error", fallo, { once: true });
      accion();
    });
  }
}

/**
 * Prepara un video ya registrado: con su fotograma completa la miniatura y el actor interno que le falten
 * (acción preparar_video). La misma imagen sirve de miniatura y de cara del actor.
 */
class ServicioDeMiniaturas {
  #generador;
  #cliente;
  #repo;

  /** cliente: ClienteReconocimiento; repo: VideoRepositorio (URL firmada del video). */
  constructor(generador, cliente, repo) {
    this.#generador = generador;
    this.#cliente = cliente;
    this.#repo = repo;
  }

  /** Captura sin subir (para hacerla antes de subir el video y no dejarlo a medias). */
  capturarDeArchivo(archivo) { return this.#generador.desdeArchivo(archivo); }

  /** Guarda una captura ya hecha. Devuelve { miniatura, actor } ("creada"/"creado" o "existente"). */
  async preparar(videoId, captura) {
    try {
      return await this.#cliente.prepararVideo(videoId, captura.base64);
    } finally {
      this.#generador.liberar(captura.vista);
    }
  }

  /** Genera el fotograma desde Storage y prepara el video. */
  async prepararDesdeStorage(video) {
    const url = await this.#repo.urlVideo(video.ruta_archivo);
    return await this.preparar(video.id, await this.#generador.desdeUrl(url));
  }
}

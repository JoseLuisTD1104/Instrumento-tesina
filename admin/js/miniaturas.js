"use strict";

/**
 * Miniaturas generadas desde el propio video, en el navegador: un <video> oculto se lleva al segundo 1 (o, si
 * falla, a 0.5 s, 2 s o 0.1 s) y ese fotograma se dibuja en un lienzo de 360 × 640 (9:16), recortado al centro como en el feed, y
 * se convierte a JPEG con CodificadorJpeg. Todos los videos usan el mismo tamaño, proporción y calidad (y el
 * mismo instante salvo que el segundo 1 falle), para que la miniatura no delate si un video es real o hecho con IA. Se guarda con la acción
 * preparar_video de "admin-reconocimiento" como miniatura y como cara del actor interno del video.
 *
 * Fuentes: el archivo local recién elegido (URL blob:, nunca contamina el lienzo) o la URL firmada del bucket
 * privado "videos" con crossOrigin="anonymous". Storage responde con Access-Control-Allow-Origin, así que el
 * lienzo queda legible; si no lo hiciera, toBlob lanza SecurityError y se informa sin subir nada.
 *
 * Respaldo: si el navegador no puede abrir el video (ErrorDeCaptura), la miniatura sale de la foto de perfil
 * del video (bucket público "imagenes"), con el mismo tamaño, recorte y calidad, y se guarda aparte
 * (miniaturas/respaldo/) para que el panel la marque. Como toda miniatura, es la imagen de su video en «¿conoces?».
 */

/**
 * El navegador no pudo abrir el video o leer su fotograma (no es una falla del servidor). intentos: [{ instante,
 * motivo }] de cada tiempo probado; medio: el error exacto del elemento <video> (código y mensaje), si lo hubo.
 */
class ErrorDeCaptura extends ErrorPanel {
  constructor(mensaje, { intentos = [], medio = null } = {}) {
    super(mensaje);
    this.intentos = intentos;
    this.medio = medio;
  }
}

/**
 * Códec de video leído de los primeros bytes del archivo (o de los últimos, si el MP4 guarda su índice al
 * final): el tipo de la primera entrada de vídeo de cada caja "stsd" (MP4/MOV) o el CodecID (WebM). Sirve para
 * explicar por qué el navegador no abre un video (p. ej., H.265 o ProRes). Solo diagnóstico: no decide nada.
 */
class LectorDeCodec {
  static BYTES = 256 * 1024;
  /** fourcc o CodecID → [nombre, tipo MIME para canPlayType o null si no hay uno estándar]. */
  static CODECS = Object.freeze({
    avc1: ["H.264/AVC", 'video/mp4; codecs="avc1.42E01E"'],
    avc3: ["H.264/AVC", 'video/mp4; codecs="avc3.42E01E"'],
    hvc1: ["H.265/HEVC", 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
    hev1: ["H.265/HEVC", 'video/mp4; codecs="hev1.1.6.L93.B0"'],
    av01: ["AV1", 'video/mp4; codecs="av01.0.05M.08"'],
    vp09: ["VP9", 'video/mp4; codecs="vp09.00.10.08"'],
    mp4v: ["MPEG-4 Part 2", 'video/mp4; codecs="mp4v.20.9"'],
    apch: ["Apple ProRes 422 HQ", null], apcn: ["Apple ProRes 422", null], apcs: ["Apple ProRes 422 LT", null],
    apco: ["Apple ProRes 422 Proxy", null], ap4h: ["Apple ProRes 4444", null],
    V_VP8: ["VP8", 'video/webm; codecs="vp8"'],
    V_VP9: ["VP9", 'video/webm; codecs="vp9"'],
    V_AV1: ["AV1", 'video/webm; codecs="av01.0.05M.08"'],
    "V_MPEG4/ISO/AVC": ["H.264/AVC", 'video/webm; codecs="avc1.42E01E"'],
  });

  /** { codigo, nombre, tipo } del primer códec de video reconocido en los bytes, o null. */
  static desdeBytes(bytes) {
    const texto = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
    // MP4/MOV: dentro de "stsd", el tipo de la entrada está 12 bytes después de la etiqueta.
    for (let i = texto.indexOf("stsd"); i !== -1; i = texto.indexOf("stsd", i + 4)) {
      const codigo = texto.slice(i + 16, i + 20);
      if (Object.hasOwn(LectorDeCodec.CODECS, codigo)) return LectorDeCodec.#info(codigo);
    }
    // WebM/Matroska: el CodecID va en texto.
    for (const codigo of ["V_MPEG4/ISO/AVC", "V_VP9", "V_VP8", "V_AV1"]) {
      if (texto.includes(codigo)) return LectorDeCodec.#info(codigo);
    }
    return null;
  }

  static #info(codigo) {
    const [nombre, tipo] = LectorDeCodec.CODECS[codigo];
    return { codigo, nombre, tipo };
  }

  /** "sí", "quizá", "no" o "desconocido", según canPlayType de este navegador. */
  static soporte(info, video = document.createElement("video")) {
    if (!info) return "desconocido";
    if (!info.tipo) return "no";
    const r = video.canPlayType(info.tipo);
    return r === "probably" ? "sí" : r === "maybe" ? "quizá" : "no";
  }

  /** Texto para el informe: "H.265/HEVC (hvc1) · este navegador: no lo reproduce". */
  static describir(info, soporte, motivo = "") {
    if (!info) return `códec: no se pudo leer${motivo ? ` (${motivo})` : ""}`;
    const frase = { "sí": "sí lo reproduce", "quizá": "quizá lo reproduce", "no": "no lo reproduce", desconocido: "sin dato" }[soporte];
    return `códec: ${info.nombre} (${info.codigo}) · este navegador: ${frase}`;
  }

  static async desdeArchivo(archivo) {
    const inicio = new Uint8Array(await archivo.slice(0, LectorDeCodec.BYTES).arrayBuffer());
    const final = new Uint8Array(await archivo.slice(Math.max(0, archivo.size - LectorDeCodec.BYTES)).arrayBuffer());
    return LectorDeCodec.desdeBytes(inicio) ?? LectorDeCodec.desdeBytes(final);
  }

  /**
   * Lee el inicio en flujo, sin cabeceras extra (no hay preflight de CORS), y corta a los BYTES. Si ahí no está
   * el índice (MP4 con "moov" al final), intenta el final con un rango; si Storage no lo deja, devuelve null.
   */
  static async desdeUrl(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok || !r.body) throw new Error(`Storage respondió ${r.status}`);
    const lector = r.body.getReader();
    const inicio = new Uint8Array(LectorDeCodec.BYTES);
    let leidos = 0;
    while (leidos < LectorDeCodec.BYTES) {
      const { done, value } = await lector.read();
      if (done) break;
      const parte = value.subarray(0, LectorDeCodec.BYTES - leidos);
      inicio.set(parte, leidos);
      leidos += parte.length;
    }
    await lector.cancel().catch(() => {});
    const delInicio = LectorDeCodec.desdeBytes(inicio.subarray(0, leidos));
    if (delInicio) return delInicio;
    try {
      const final = await fetch(url, { headers: { Range: `bytes=-${LectorDeCodec.BYTES}` }, cache: "no-store" });
      if (!final.ok) return null;
      return LectorDeCodec.desdeBytes(new Uint8Array(await final.arrayBuffer()).slice(-LectorDeCodec.BYTES));
    } catch {
      return null; // el índice está al final y Storage no dejó leerlo: queda como "no se pudo leer"
    }
  }
}

/**
 * Miniatura desde el propio video: video oculto (crossOrigin="anonymous", muted, playsInline, preload="auto")
 * → loadeddata → salto al instante → seeked → lienzo de 360 × 640 → JPEG. Primero el segundo 1; si falla, otro
 * video nuevo prueba 0.5 s, 2 s y 0.1 s (INSTANTES). Si ninguno sale, ErrorDeCaptura con cada intento.
 */
class GeneradorDeMiniatura {
  static ANCHO = 360;
  static ALTO = 640;
  static INSTANTES = Object.freeze([1, 0.5, 2, 0.1]);
  static ESPERA_MS = 20_000;
  static TOLERANCIA_S = 0.05;
  static ERRORES_MEDIO = Object.freeze({
    1: "MEDIA_ERR_ABORTED", 2: "MEDIA_ERR_NETWORK", 3: "MEDIA_ERR_DECODE", 4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
  });

  /** { base64, vista, instante } desde un File de video. */
  async desdeArchivo(archivo) {
    const url = URL.createObjectURL(archivo);
    try {
      return await this.#conReintentos(url, false);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** { base64, vista, instante } desde una URL firmada de Storage. */
  async desdeUrl(url) {
    return await this.#conReintentos(url, true);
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

  /** El instante pedido si cabe en el video; si el video es más corto, su mitad. */
  static instante(objetivo, duracion) {
    if (!Number.isFinite(duracion) || duracion <= 0) return 0;
    return objetivo < duracion ? objetivo : duracion / 2;
  }

  /** "MEDIA_ERR_DECODE (3): mensaje del navegador", o null si el video no tiene error. */
  static describirError(error) {
    if (!error) return null;
    const nombre = GeneradorDeMiniatura.ERRORES_MEDIO[error.code] ?? "MEDIA_ERR_DESCONOCIDO";
    return `${nombre} (${error.code})${error.message ? `: ${error.message}` : ""}`;
  }

  async #conReintentos(src, remoto) {
    const intentos = [];
    let medio = null;
    for (const objetivo of GeneradorDeMiniatura.INSTANTES) {
      try {
        return await this.#capturar(src, remoto, objetivo);
      } catch (e) {
        if (!(e instanceof ErrorDeCaptura)) throw e;
        intentos.push({ instante: objetivo, motivo: e.message });
        medio ??= e.medio;
      }
    }
    throw new ErrorDeCaptura(`No se pudo sacar el fotograma en ${intentos.length} intentos.`, { intentos, medio });
  }

  async #capturar(src, remoto, objetivo) {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    if (remoto) video.crossOrigin = "anonymous";
    try {
      await this.#esperar(video, "loadeddata", () => { video.src = src; });
      const instante = GeneradorDeMiniatura.instante(objetivo, video.duration);
      await this.#esperar(video, "seeked", () => { video.currentTime = instante; });
      // Si el servidor no permite saltar dentro del video, se quedaría en otro fotograma: mejor no guardar nada.
      if (Math.abs(video.currentTime - instante) > GeneradorDeMiniatura.TOLERANCIA_S) {
        throw new ErrorDeCaptura(`El video no llegó al segundo ${instante} (se quedó en ${video.currentTime.toFixed(2)}).`);
      }
      await this.#fotogramaListo(video);
      if (!video.videoWidth || !video.videoHeight) throw new ErrorDeCaptura("El video no tiene imagen legible (ancho o alto 0).");
      const captura = await this.#codificar(this.#dibujar(video, video.videoWidth, video.videoHeight), "el video");
      return { ...captura, instante };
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
        const medio = GeneradorDeMiniatura.describirError(video.error);
        const base = video.crossOrigin
          ? "No se pudo abrir el video desde Storage (permiso CORS, enlace vencido o formato)"
          : "El navegador no pudo abrir el video";
        rechazar(new ErrorDeCaptura(`${base}${medio ? `: ${medio}` : ""}.`, { medio }));
      };
      const reloj = setTimeout(() => {
        limpiar();
        rechazar(new ErrorDeCaptura(`El video tardó más de ${GeneradorDeMiniatura.ESPERA_MS / 1000} s en el paso "${evento}".`));
      }, GeneradorDeMiniatura.ESPERA_MS);
      video.addEventListener(evento, listo, { once: true });
      video.addEventListener("error", fallo, { once: true });
      accion();
    });
  }
}

/**
 * Por qué un video se quedó sin fotograma, con todo lo que se sabe: el motivo, cada instante probado y su
 * error, y el códec leído del archivo. captura: true si falló el navegador (no el servidor).
 */
class FallaDeMiniatura extends ErrorPanel {
  constructor(motivo, { intentos = [], codec = null, captura = false } = {}) {
    super(motivo);
    this.intentos = intentos;
    this.codec = codec;
    this.captura = captura;
  }

  /** Líneas para mostrar en pantalla, sin ocultar nada. */
  detalle() {
    const lineas = [`Motivo: ${this.message}`];
    for (const i of this.intentos) {
      lineas.push(`${typeof i.instante === "number" ? `Intento en ${i.instante} s` : "Respaldo"}: ${i.motivo}`);
    }
    if (this.codec) lineas.push(this.codec);
    return lineas;
  }

  /** Arma la falla de una ErrorDeCaptura, leyendo el códec con lector() (lanza → "no se pudo leer"). */
  static async deCaptura(error, lector) {
    let codec;
    try {
      const info = await lector();
      codec = LectorDeCodec.describir(info, LectorDeCodec.soporte(info), info ? "" : "no está en el inicio ni en el final");
    } catch (e) {
      codec = LectorDeCodec.describir(null, "desconocido", e?.message ?? "error al leer el archivo");
    }
    return new FallaDeMiniatura(error.medio ? `${error.message} Error del video: ${error.medio}.` : error.message,
      { intentos: error.intentos, codec, captura: true });
  }
}

/**
 * Miniatura y actor interno de los videos ya registrados, siempre por la acción preparar_video de
 * "admin-reconocimiento" (bucket privado "reconocimiento", columna videos.miniatura_ruta y actor interno).
 * - forzar(video): fotograma con reintentos; si no sale, FallaDeMiniatura con motivo, intentos y códec.
 * - completar(video): lo mismo, pero si el navegador no puede abrir el video y este no tiene miniatura, pone la
 *   foto de perfil como respaldo (respaldar_miniatura, que también crea el actor interno) y devuelve también la falla para mostrarla.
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

  /** Para la preparación automática: sin miniatura, con miniatura de respaldo o sin actor interno. */
  static pendiente(video) {
    return !video.miniatura_ruta || !video.actor_id || ServicioDeMiniaturas.esRespaldo(video);
  }

  /** Lo que le falta para tener tarjeta en «¿conoces?», «¿harías?» y «¿deepfake?»: [] si nada. */
  static faltantes(video) {
    const f = [];
    if (!video.miniatura_ruta) f.push("miniatura");
    if (!video.actor_id) f.push("actor interno");
    return f;
  }

  /** Para "Forzar miniaturas": sin miniatura (publicado o no) o con miniatura de respaldo. */
  static sinFotograma(video) {
    return !video.miniatura_ruta || ServicioDeMiniaturas.esRespaldo(video);
  }

  /** Captura de un archivo local (al subir). Si falla, FallaDeMiniatura con el códec del archivo. */
  async capturarDeArchivo(archivo) {
    try {
      return await this.#generador.desdeArchivo(archivo);
    } catch (e) {
      if (!(e instanceof ErrorDeCaptura)) throw e;
      throw await FallaDeMiniatura.deCaptura(e, () => LectorDeCodec.desdeArchivo(archivo));
    }
  }

  /** Guarda una captura ya hecha del video. Devuelve { miniatura, actor }. */
  async preparar(videoId, captura) {
    try {
      return await this.#cliente.prepararVideo(videoId, captura.base64);
    } finally {
      this.#generador.liberar(captura.vista);
    }
  }

  /** Fotograma desde Storage con reintentos y guardado. Devuelve { instante }; si no, lanza FallaDeMiniatura. */
  async forzar(video) {
    let url;
    try {
      url = await this.#repo.urlVideo(video.ruta_archivo);
    } catch (e) {
      throw new FallaDeMiniatura(`No se pudo pedir la URL firmada del video: ${PanelFormato.errorVisible(e, "error de Storage")}`);
    }
    let captura;
    try {
      captura = await this.#generador.desdeUrl(url);
    } catch (e) {
      if (!(e instanceof ErrorDeCaptura)) throw e;
      throw await FallaDeMiniatura.deCaptura(e, () => LectorDeCodec.desdeUrl(url));
    }
    try {
      await this.preparar(video.id, captura);
    } catch (e) {
      throw new FallaDeMiniatura(`El fotograma salió, pero el servidor no lo guardó: ${PanelFormato.errorVisible(e, "error desconocido")}`);
    }
    return { instante: captura.instante };
  }

  /**
   * forzar() y, si el navegador no pudo, respaldo con la foto de perfil (solo si no tenía miniatura).
   * Devuelve { estado: "fotograma"|"respaldo"|"sin_fotograma", instante?, falla? }. Lanza FallaDeMiniatura si
   * no queda ninguna miniatura (falla del servidor, o sin foto de perfil utilizable).
   */
  async completar(video) {
    try {
      return { estado: "fotograma", ...(await this.forzar(video)) };
    } catch (falla) {
      if (!(falla instanceof FallaDeMiniatura) || !falla.captura) throw falla;
      if (video.miniatura_ruta) return { estado: "sin_fotograma", falla };
      try {
        await this.#respaldar(video);
      } catch (e) {
        falla.intentos.push({ instante: "respaldo", motivo: PanelFormato.errorVisible(e, "no se pudo poner la foto de perfil") });
        throw falla;
      }
      return { estado: "respaldo", falla };
    }
  }

  /**
   * Al publicar: completa lo que falte sin botón manual. Con miniatura de fotograma y sin actor, solo pide el
   * actor al servidor (asegurar_actor, sin abrir el video); si falta la miniatura o es de respaldo, completar().
   * Devuelve { estado: "completo"|"actor"|"fotograma"|"respaldo"|"sin_fotograma", falla? }; lanza si no quedó
   * ninguna miniatura.
   */
  async reparar(video) {
    if (!ServicioDeMiniaturas.pendiente(video)) return { estado: "completo" };
    if (video.miniatura_ruta && !ServicioDeMiniaturas.esRespaldo(video)) {
      await this.#cliente.asegurarActor(video.id);
      return { estado: "actor" };
    }
    return await this.completar(video);
  }

  async #respaldar(video) {
    const urlFoto = this.#repo.urlImagen(video.foto_perfil_ruta);
    if (!urlFoto) throw new ErrorPanel("El video no tiene foto de perfil para la miniatura de respaldo.");
    const captura = await this.#generador.desdeImagen(urlFoto);
    try {
      await this.#cliente.respaldarMiniatura(video.id, captura.base64);
    } finally {
      this.#generador.liberar(captura.vista);
    }
  }
}

/**
 * Informe en vivo de la preparación de miniaturas en "Administrar videos": avance "3/6 listas" y, al terminar,
 * la lista de los que quedaron sin fotograma con su motivo, cada intento y el códec. Nada se oculta: los
 * videos con miniatura de respaldo también aparecen, con su falla. Todo texto con textContent.
 */
class InformeDeMiniaturas {
  #raiz;
  #avance;
  #lista;
  #total = 0;
  #listas = 0;
  #titulo = "";

  constructor(raiz) {
    this.#raiz = raiz;
    this.#avance = raiz.querySelector("[data-informe-avance]");
    this.#lista = raiz.querySelector("[data-informe-lista]");
  }

  static textoAvance(listas, total) { return `${listas}/${total} listas`; }

  /** "N.º 6 «Título»" o solo «Título» si aún no tiene número. */
  static nombre(video) {
    return Number.isInteger(video.numero_video) ? `N.º ${video.numero_video} «${video.titulo}»` : `«${video.titulo}»`;
  }

  static textoFinal(listas, total, sinFotograma) {
    if (!total) return "Todos los videos tienen miniatura.";
    const base = `Terminado: ${InformeDeMiniaturas.textoAvance(listas, total)}.`;
    return sinFotograma ? `${base} ${sinFotograma} sin fotograma (detalle abajo).` : `${base} Ninguno quedó sin fotograma.`;
  }

  iniciar(total, titulo) {
    this.#total = total;
    this.#listas = 0;
    this.#lista.replaceChildren();
    this.#raiz.hidden = false;
    this.#avance.textContent = `${titulo}: ${InformeDeMiniaturas.textoAvance(0, total)}`;
    this.#titulo = titulo;
  }

  lista() {
    this.#listas++;
    this.#avance.textContent = `${this.#titulo}: ${InformeDeMiniaturas.textoAvance(this.#listas, this.#total)}`;
  }

  /** Un video sin fotograma. nota: qué quedó (p. ej., "Quedó con miniatura de respaldo"). */
  falla(video, falla, nota) {
    const item = document.createElement("li");
    const titulo = document.createElement("strong");
    titulo.textContent = `${InformeDeMiniaturas.nombre(video)} — ${nota}`;
    const detalle = document.createElement("ul");
    const lineas = falla instanceof FallaDeMiniatura ? falla.detalle() : [`Motivo: ${PanelFormato.errorVisible(falla, "error inesperado")}`];
    detalle.append(...lineas.map((texto) => Object.assign(document.createElement("li"), { textContent: texto })));
    item.append(titulo, detalle);
    this.#lista.append(item);
  }

  terminar() {
    const sinFotograma = this.#lista.children.length;
    this.#avance.textContent = InformeDeMiniaturas.textoFinal(this.#listas, this.#total, sinFotograma);
    if (!this.#total) this.#lista.replaceChildren();
  }
}

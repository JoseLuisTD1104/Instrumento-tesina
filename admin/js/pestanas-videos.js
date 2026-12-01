"use strict";

/** Sube las imágenes nuevas del formulario y devuelve las columnas de imagen para la fila. */
async function subirImagenesDelFormulario(repo, imagenes, subidos, alProgreso) {
  const columnas = {};
  for (const [clave, { columna, carpeta }] of Object.entries(FormularioVideo.IMAGENES)) {
    const { ruta, archivo } = imagenes[clave];
    if (archivo) {
      const ext = await ValidadorVideo.validarImagen(archivo);
      const nueva = repo.nuevaRuta(carpeta, ext);
      await repo.subirArchivo("imagenes", nueva, archivo, (n) => alProgreso(archivo, n));
      subidos.push(["imagenes", nueva]);
      columnas[columna] = nueva;
    } else {
      columnas[columna] = ruta ?? null;
    }
  }
  return columnas;
}

/** Pestaña "Subir videos": elegir archivo, llenar datos, subir. La miniatura sale del propio video. */
class PestanaSubir {
  #repo;
  #dialogos;
  #miniaturas;
  #reconocimientoCliente;
  #form;
  #archivo = null;
  #enviando = false;
  #alSubir = () => {};

  #inicio = document.getElementById("subir-inicio");
  #seccionForm = document.getElementById("subir-formulario");
  #zona = document.getElementById("dropzone");
  #selector = document.getElementById("selector");
  #nombreArchivo = document.getElementById("subir-archivo");
  #progreso = document.getElementById("subir-progreso");
  #mensaje = document.getElementById("subir-mensaje");
  #resultado = document.getElementById("subir-resultado");
  #botonEnviar = document.getElementById("subir-enviar");
  #botonCancelar = document.getElementById("subir-cancelar");
  #botonDuplicar = document.getElementById("subir-duplicar");

  /** miniaturas: ServicioDeMiniaturas (miniaturas.js). */
  constructor(repo, dialogos, miniaturas) {
    this.#repo = repo;
    this.#dialogos = dialogos;
    this.#miniaturas = miniaturas;
    this.#form = new FormularioVideo(document.getElementById("subir-campos"), repo, "subir");
  }

  alSubir(callback) { this.#alSubir = callback; }

  iniciar() {
    this.#zona.addEventListener("dblclick", () => this.#selector.click());
    this.#zona.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.#selector.click(); }
    });
    this.#selector.addEventListener("change", () => {
      const archivos = this.#selector.files;
      this.#elegirVideo(archivos);
      this.#selector.value = "";
    });

    ["dragenter", "dragover"].forEach((ev) => this.#zona.addEventListener(ev, (e) => { e.preventDefault(); this.#zona.classList.add("over"); }));
    this.#zona.addEventListener("dragleave", (e) => { e.preventDefault(); this.#zona.classList.remove("over"); });
    this.#zona.addEventListener("drop", (e) => {
      e.preventDefault();
      this.#zona.classList.remove("over");
      this.#elegirVideo(e.dataTransfer?.files);
    });
    // Evitar que el navegador abra un archivo soltado fuera del área y salga del panel
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", (e) => e.preventDefault());

    this.#botonCancelar.addEventListener("click", () => this.#cancelar());
    this.#botonDuplicar.addEventListener("click", () => this.#duplicar());
    this.#botonEnviar.addEventListener("click", () => this.#enviar());
  }

  async #elegirVideo(lista) {
    if (this.#enviando || !lista?.length) return;
    const archivo = lista[0];
    PanelFormato.mensaje(this.#resultado, "");
    try {
      await ValidadorVideo.validarVideo(archivo);
    } catch (e) {
      PanelFormato.mensaje(this.#resultado, PanelFormato.errorVisible(e, "No se pudo leer el archivo."), "error");
      return;
    }
    this.#archivo = archivo;
    this.#nombreArchivo.textContent = `${archivo.name} · ${ValidadorVideo.tamano(archivo.size)}`;
    this.#form.llenar({});
    PanelFormato.mensaje(this.#mensaje, lista.length > 1 ? "Se eligió solo el primer video: los videos se suben de uno en uno." : "");
    this.#mostrarProgreso(null);
    this.#inicio.hidden = true;
    this.#seccionForm.hidden = false;
    this.#form.enfocar();
  }

  async #duplicar() {
    if (this.#enviando) return;
    this.#botonDuplicar.disabled = true;
    try {
      const videos = await this.#repo.listar();
      const elegido = await this.#dialogos.elegirVideo(videos);
      if (elegido) {
        // Copia todos los campos menos el archivo de video; las imágenes conservan su ruta.
        const { id, ruta_archivo, creado_en, publicado, publicado_en, ...datos } = elegido;
        this.#form.llenar(datos);
        PanelFormato.mensaje(this.#mensaje, `Datos copiados de «${elegido.titulo}». Cambia solo lo necesario.`, "info");
      }
    } catch (e) {
      PanelFormato.mensaje(this.#mensaje, PanelFormato.errorVisible(e, "No se pudo cargar la lista de videos."), "error");
    } finally {
      this.#botonDuplicar.disabled = false;
    }
  }

  async #cancelar() {
    if (this.#enviando) return;
    if (this.#form.haCambiado() && !(await this.#dialogos.confirmar("Hay datos escritos. ¿Descartar este video sin subirlo?", "Descartar"))) return;
    this.#volverAlInicio();
  }

  #volverAlInicio() {
    this.#archivo = null;
    this.#form.llenar({});
    this.#seccionForm.hidden = true;
    this.#inicio.hidden = false;
    this.#mostrarProgreso(null);
    PanelFormato.mensaje(this.#mensaje, "");
  }

  async #enviar() {
    if (this.#enviando || !this.#archivo) return;
    PanelFormato.mensaje(this.#mensaje, "");
    if (!this.#form.validar()) {
      PanelFormato.mensaje(this.#mensaje, "Revisa los campos marcados.", "error");
      return;
    }
    const { textos, imagenes, enlace } = this.#form.leer();
    const video = this.#archivo;

    this.#bloquear(true);
    const subidos = [];
    const archivos = [video, imagenes.foto.archivo, imagenes.portada.archivo].filter(Boolean);
    const total = archivos.reduce((s, a) => s + a.size, 0);
    const cargado = new Map();
    const progreso = (archivo, n) => {
      cargado.set(archivo, n);
      const suma = [...cargado.values()].reduce((s, x) => s + x, 0);
      this.#mostrarProgreso(Math.min(99, Math.round((suma / total) * 100)));
    };
    this.#mostrarProgreso(0);

    // La miniatura se captura antes de subir nada: si el navegador no puede leer el video, no se sube.
    let captura;
    try {
      captura = await this.#miniaturas.capturarDeArchivo(video);
    } catch (e) {
      this.#mostrarProgreso(null);
      const detalle = e instanceof FallaDeMiniatura ? e.detalle().join(" · ") : PanelFormato.errorVisible(e, "No se pudo sacar la miniatura.");
      PanelFormato.mensaje(this.#mensaje, `No se subió el video porque no se pudo sacar su miniatura. ${detalle}`, "error");
      this.#bloquear(false);
      return;
    }

    try {
      const ext = await ValidadorVideo.validarVideo(video);
      const rutaVideo = this.#repo.nuevaRuta("", ext);
      await this.#repo.subirArchivo("videos", rutaVideo, video, (n) => progreso(video, n));
      subidos.push(["videos", rutaVideo]);

      const columnasImagen = await subirImagenesDelFormulario(this.#repo, imagenes, subidos, progreso);
      const creado = await this.#repo.crear({ ...textos, ...columnasImagen, ...enlace, ruta_archivo: rutaVideo });

      // El video ya quedó guardado: miniatura y actor interno se crean aquí solos (con un reintento). Si aun así
      // fallan, se reparan solos al abrir "Administrar videos" o al publicarlo.
      const preparar = () => this.#miniaturas.preparar(creado.id, captura).then(() => false, () => true);
      const sinPreparar = (await preparar()) && (await preparar());
      captura = null;
      this.#mostrarProgreso(100);
      this.#volverAlInicio();
      PanelFormato.mensaje(this.#resultado, sinPreparar
        ? `Se subió «${textos.titulo}», pero no se guardó su fotograma. Se reparará solo al abrir "Administrar videos" o al publicarlo.`
        : `Se subió «${textos.titulo}» con su fotograma y su actor interno. Ya aparece en "Administrar videos".`, sinPreparar ? "error" : "exito");
      this.#alSubir();
    } catch (e) {
      if (captura) CodificadorJpeg.liberar(captura.vista);
      // Si algo falla, se borran los archivos que sí alcanzaron a subirse.
      for (const [bucket, ruta] of subidos) await this.#repo.borrarArchivos(bucket, [ruta]);
      this.#mostrarProgreso(null);
      PanelFormato.mensaje(this.#mensaje, `No se subió el video. ${PanelFormato.errorVisible(e, "Ocurrió un error inesperado.")}`, "error");
    } finally {
      this.#bloquear(false);
    }
  }

  #bloquear(si) {
    this.#enviando = si;
    this.#form.deshabilitar(si);
    this.#botonEnviar.disabled = si;
    this.#botonCancelar.disabled = si;
    this.#botonDuplicar.disabled = si;
    this.#botonEnviar.textContent = si ? "Subiendo…" : "Subir video";
  }

  #mostrarProgreso(porcentaje) {
    this.#progreso.hidden = porcentaje === null;
    if (porcentaje === null) return;
    this.#progreso.querySelector("progress").value = porcentaje;
    this.#progreso.querySelector("[data-porcentaje]").textContent = `${porcentaje}%`;
  }
}

/** Pestaña "Administrar videos": lista, editar y borrar; miniatura y clasificación de cada video. */
class PestanaAdministrar {
  #repo;
  #dialogos;
  #reconocimiento;
  #miniaturas;
  #reconocimientoCliente;
  #form;
  #videos = [];
  #editando = null;
  #desactualizada = true;
  #ocupado = false;
  #turnoRender = 0;
  #reintentoVista = null;

  #vistaLista = document.getElementById("admin-lista");
  #vistaEditar = document.getElementById("admin-editar");
  #filas = document.getElementById("admin-filas");
  #conteo = document.getElementById("admin-conteo");
  #vacio = document.getElementById("admin-vacio");
  #mensajeLista = document.getElementById("admin-mensaje");
  #avisoPublicados = document.getElementById("admin-aviso-publicados");
  #mensajeEditar = document.getElementById("editar-mensaje");
  #botonGuardar = document.getElementById("editar-guardar");
  #botonDeshacer = document.getElementById("editar-deshacer");
  #botonVolver = document.getElementById("editar-volver");
  #botonRecargar = document.getElementById("admin-recargar");
  #botonForzar = document.getElementById("admin-forzar");
  #botonActores = document.getElementById("admin-actores");
  #informe = new InformeDeMiniaturas(document.getElementById("admin-informe"));
  #video = document.getElementById("editar-video");

  /**
   * reconocimiento: ControlesDeReconocimiento (miniatura y clasificación por video, vía admin-reconocimiento).
   * miniaturas: ServicioDeMiniaturas: al cargar la lista completa solo la miniatura y el actor interno que falten.
   * reconocimientoCliente: ClienteReconocimiento, para "Reemplazar actores viejos".
   */
  constructor(repo, dialogos, reconocimiento, miniaturas, reconocimientoCliente) {
    this.#repo = repo;
    this.#dialogos = dialogos;
    this.#reconocimiento = reconocimiento;
    this.#miniaturas = miniaturas;
    this.#reconocimientoCliente = reconocimientoCliente;
    this.#form = new FormularioVideo(document.getElementById("editar-campos"), repo, "editar");
    this.#form.alCambiar(() => this.#actualizarBotones());
  }

  iniciar() {
    this.#botonGuardar.addEventListener("click", () => this.#guardar());
    this.#botonDeshacer.addEventListener("click", () => { this.#form.restaurar(); PanelFormato.mensaje(this.#mensajeEditar, ""); });
    this.#botonVolver.addEventListener("click", () => this.#volver());
    this.#botonRecargar.addEventListener("click", () => this.#cargar());
    this.#botonForzar.addEventListener("click", () => this.#forzarMiniaturas());
    this.#botonActores.addEventListener("click", () => this.#reemplazarActores());
    // La vista previa usa una URL firmada de 10 minutos: si caduca, se pide otra una vez.
    this.#video.addEventListener("error", () => {
      const video = this.#editando;
      if (!video || this.#reintentoVista === video.id) return;
      this.#reintentoVista = video.id;
      const segundo = this.#video.currentTime;
      this.#repo.urlVideo(video.ruta_archivo).then((url) => {
        if (this.#editando?.id !== video.id) return;
        this.#video.src = url;
        this.#video.currentTime = segundo;
      }).catch(() => {});
    });
  }

  marcarDesactualizada() { this.#desactualizada = true; }

  async mostrar() {
    if (this.#desactualizada && !this.#editando) await this.#cargar();
  }

  /** completar: después de pintar la lista, prepara solos los videos pendientes (ver #completarPendientes). */
  async #cargar({ completar = true } = {}) {
    PanelFormato.mensaje(this.#mensajeLista, "Cargando videos…");
    this.#botonRecargar.disabled = true;
    let listo = false;
    try {
      this.#videos = await this.#repo.listar();
      PanelFormato.mensaje(this.#mensajeLista, "");
      try {
        await this.#reconocimiento.cargar();
        this.#desactualizada = false;
        listo = true;
      } catch (e) {
        PanelFormato.mensaje(this.#mensajeLista,
          `No se cargaron las miniaturas ni la clasificación. ${PanelFormato.errorVisible(e, "Intenta recargar.")}`, "error");
      }
      await this.#render();
    } catch (e) {
      PanelFormato.mensaje(this.#mensajeLista, PanelFormato.errorVisible(e, "No se pudo cargar la lista de videos."), "error");
    } finally {
      this.#botonRecargar.disabled = false;
    }
    if (listo && completar) await this.#completarPendientes();
  }

  async #render() {
    const turno = ++this.#turnoRender;
    const urls = await this.#repo.urlsVideos(this.#videos.map((v) => v.ruta_archivo)).catch(() => new Map());
    if (turno !== this.#turnoRender) return; // llegó un render más nuevo
    this.#filas.replaceChildren(...this.#videos.map((v) => this.#fila(v, urls.get(v.ruta_archivo))));
    this.#vacio.hidden = this.#videos.length > 0;
    this.#conteo.textContent = this.#videos.length === 1 ? "1 video" : `${this.#videos.length} videos`;
    PanelFormato.mensaje(this.#avisoPublicados, PestanaAdministrar.textoPublicadosIncompletos(this.#videos), "error");
  }

  /** Aviso fijo de los videos publicados a los que les falta miniatura o actor interno; "" si ninguno. */
  static textoPublicadosIncompletos(videos) {
    const incompletos = videos.filter((v) => v.publicado && ServicioDeMiniaturas.faltantes(v).length);
    if (!incompletos.length) return "";
    const lista = incompletos.map((v) => {
      const numero = Number.isInteger(v.numero_video) ? `N.º ${v.numero_video}` : "sin número";
      return `«${v.titulo}» (${numero}): falta ${ServicioDeMiniaturas.faltantes(v).join(" y ")}`;
    }).join("; ");
    return `Atención: ${incompletos.length} video(s) publicado(s) incompletos, sin tarjeta completa en «¿conoces?», `
      + `«¿harías?» y «¿deepfake?»: ${lista}. Se reparan solos al publicarlos o con «Forzar miniaturas».`;
  }

  #fila(video, urlFirmada) {
    const fila = document.getElementById("tpl-fila").content.firstElementChild.cloneNode(true);
    const miniatura = fila.querySelector("[data-miniatura]");
    if (urlFirmada) miniatura.src = `${urlFirmada}#t=0.5`;
    const estado = fila.querySelector("[data-estado-pub]");
    estado.textContent = video.publicado ? `Publicado · ${PanelFormato.fecha(video.publicado_en)}` : "Sin publicar";
    estado.dataset.publicado = String(Boolean(video.publicado));
    fila.querySelector("[data-titulo]").textContent = video.titulo;
    fila.querySelector("[data-descripcion]").textContent = video.descripcion ?? "Sin descripción";
    fila.querySelector("[data-usuario]").textContent = video.usuario ? `@${video.usuario}` : "—";
    fila.querySelector("[data-fecha]").textContent = PanelFormato.fecha(video.creado_en);
    const editar = fila.querySelector("[data-editar]");
    const borrar = fila.querySelector("[data-borrar]");
    const publicar = fila.querySelector("[data-publicar]");
    publicar.textContent = video.publicado ? "Quitar del feed" : "Publicar";
    publicar.classList.toggle("btn-pri", !video.publicado);
    publicar.classList.toggle("btn-sec", Boolean(video.publicado));
    publicar.setAttribute("aria-label", `${video.publicado ? "Quitar del feed" : "Publicar"} «${video.titulo}»`);
    publicar.addEventListener("click", () => this.#alternarPublicacion(video, publicar));
    editar.setAttribute("aria-label", `Editar «${video.titulo}»`);
    borrar.setAttribute("aria-label", `Borrar «${video.titulo}»`);
    editar.addEventListener("click", () => this.#abrirEditor(video));
    borrar.addEventListener("click", () => this.#borrar(video));
    this.#reconocimiento.conectar(fila, video);
    return fila;
  }

  /**
   * Sin pulsar nada (al cargar la lista): cada video sin miniatura, con miniatura de respaldo o sin actor interno
   * intenta su fotograma; si el navegador no puede abrirlo y no tiene miniatura, queda con la foto de perfil como
   * respaldo. Todo lo que no salió como fotograma se lista en el informe con su motivo y su códec.
   */
  async #completarPendientes() {
    const pendientes = this.#videos.filter((v) => ServicioDeMiniaturas.pendiente(v));
    if (!pendientes.length) return;
    await this.#procesar(pendientes, "Preparando miniaturas", async (video) => {
      const r = await this.#miniaturas.completar(video);
      if (r.estado === "respaldo") return { falla: r.falla, nota: "quedó con miniatura de respaldo (foto de perfil)", cambio: true };
      if (r.estado === "sin_fotograma") return { falla: r.falla, nota: "conserva su miniatura actual, sin fotograma nuevo" };
      return {};
    });
  }

  /**
   * "Forzar miniaturas": TODOS los videos sin miniatura (publicados o no) y los que tienen miniatura de respaldo
   * intentan su fotograma con reintentos (1 s, 0.5 s, 2 s, 0.1 s). Sin respaldo: el que no sale se lista.
   * Después, cada video con miniatura queda ligado a su actor interno «auto-…» y se borran los actores viejos
   * (#ligarActoresInternos).
   */
  async #forzarMiniaturas() {
    if (this.#ocupado) return;
    const objetivo = this.#videos.filter((v) => ServicioDeMiniaturas.sinFotograma(v));
    if (objetivo.length) {
      await this.#procesar(objetivo, "Forzar miniaturas", async (video) => {
        await this.#miniaturas.forzar(video);
        return {};
      });
    } else {
      this.#informe.iniciar(0, "Forzar miniaturas");
      this.#informe.terminar();
    }
    await this.#ligarActoresInternos();
  }

  /**
   * Sin confirmación (los actores viejos son de prueba): el servidor liga cada video con miniatura a su actor
   * interno (cara = copia de la miniatura) y borra los actores viejos con sus fotos y sus respuestas de
   * «¿conoces?». Si no había nada que hacer, no dice nada.
   */
  async #ligarActoresInternos() {
    if (this.#ocupado) return;
    this.#ocupado = true;
    this.#botonForzar.disabled = true;
    this.#botonActores.disabled = true;
    let hecho;
    try {
      hecho = await this.#reconocimientoCliente.reemplazarActores();
    } catch (e) {
      PanelFormato.mensaje(this.#mensajeLista, PanelFormato.errorVisible(e, "No se pudo ligar los videos a sus actores internos."), "error");
      return;
    } finally {
      this.#ocupado = false;
      this.#botonForzar.disabled = false;
      this.#botonActores.disabled = false;
    }
    if (!PestanaAdministrar.huboCambios(hecho)) return;
    await this.#cargar({ completar: false });
    PanelFormato.mensaje(this.#mensajeLista, PestanaAdministrar.textoResultado(hecho), hecho.fallas.length ? "error" : "exito");
  }

  /** true si reemplazar_actores cambió o intentó algo que haya que mostrar. */
  static huboCambios(h) {
    return Boolean(h.actores_borrados || h.actores_internos_creados || h.enlaces_quitados || h.respuestas_conoce_borradas || h.fallas.length);
  }

  /**
   * "Reemplazar actores viejos": primero muestra qué se perdería (vista previa del servidor), pide confirmación
   * y solo entonces liga cada video con miniatura a su actor interno y borra los actores viejos.
   */
  async #reemplazarActores() {
    if (this.#ocupado) return;
    this.#ocupado = true;
    this.#botonActores.disabled = true;
    try {
      PanelFormato.mensaje(this.#mensajeLista, "Revisando actores…");
      const r = await this.#reconocimientoCliente.revisarActores();
      const texto = PestanaAdministrar.textoRevision(r);
      if (!texto) {
        PanelFormato.mensaje(this.#mensajeLista, "No hay actores viejos ni actores internos por crear.", "exito");
        return;
      }
      PanelFormato.mensaje(this.#mensajeLista, "");
      if (!(await this.#dialogos.confirmar(texto, "Borrar y reemplazar"))) return;
      PanelFormato.mensaje(this.#mensajeLista, "Reemplazando actores…");
      const hecho = await this.#reconocimientoCliente.reemplazarActores();
      this.#ocupado = false;
      await this.#cargar({ completar: false });
      PanelFormato.mensaje(this.#mensajeLista, PestanaAdministrar.textoResultado(hecho), hecho.fallas.length ? "error" : "exito");
    } catch (e) {
      PanelFormato.mensaje(this.#mensajeLista, PanelFormato.errorVisible(e, "No se pudo reemplazar los actores."), "error");
    } finally {
      this.#ocupado = false;
      this.#botonActores.disabled = false;
    }
  }

  /** Texto de confirmación con todo lo que se pierde; "" si no hay nada que hacer. */
  static textoRevision(r) {
    if (!r.actores_viejos.length && !r.actores_internos_a_crear) return "";
    const partes = [];
    if (r.actores_viejos.length) {
      const nombres = r.actores_viejos.map((a) => `«${a.alias}»${a.videos ? "" : " (sin video)"}`).join(", ");
      partes.push(`Se borrarán ${r.actores_viejos.length} actor(es) viejo(s) con sus fotos: ${nombres}.`);
      partes.push(`Se borrarán ${r.respuestas_conoce} respuesta(s) de «¿conoces?» que apuntan a ellos.`);
      partes.push(`${r.videos_con_actor_viejo} video(s) cambiarán su actor viejo por su actor interno (los que no tengan miniatura quedarán sin actor).`);
    }
    partes.push(`Se crearán ${r.actores_internos_a_crear} actor(es) interno(s), uno por video, con su miniatura.`);
    if (r.videos_sin_miniatura) partes.push(`${r.videos_sin_miniatura} video(s) no tienen miniatura: no saldrán en «¿conoces?».`);
    partes.push("No se puede deshacer.");
    return partes.join(" ");
  }

  static textoResultado(h) {
    const base = `Listo: ${h.actores_borrados} actor(es) viejo(s) y ${h.caras_borradas} foto(s) borradas, `
      + `${h.respuestas_conoce_borradas} respuesta(s) de «¿conoces?» borradas, ${h.actores_internos_creados} actor(es) interno(s) creados.`;
    const sin = h.videos_sin_miniatura ? ` ${h.videos_sin_miniatura} video(s) sin miniatura no salen en «¿conoces?».` : "";
    const fallas = h.fallas.length ? ` Fallas: ${[...new Set(h.fallas)].join(", ")}. Vuelve a pulsar el botón para terminar.` : "";
    return base + sin + fallas;
  }

  /**
   * Procesa los videos de uno en uno con el avance en vivo. tarea(video) devuelve {} si quedó con fotograma o
   * { falla, nota, cambio? } si quedó otra cosa (cambio: se guardó algo, p. ej., el respaldo); si lanza, el video
   * queda sin miniatura y se lista. Ninguno se salta.
   */
  async #procesar(videos, titulo, tarea) {
    if (this.#ocupado) return;
    this.#ocupado = true;
    this.#botonRecargar.disabled = true;
    this.#botonForzar.disabled = true;
    this.#informe.iniciar(videos.length, titulo);
    let cambios = false;
    try {
      for (const video of videos) {
        try {
          const { falla, nota, cambio = false } = await tarea(video);
          if (falla) this.#informe.falla(video, falla, nota); else this.#informe.lista();
          cambios ||= !falla || cambio;
        } catch (e) {
          this.#informe.falla(video, e, "quedó SIN miniatura");
        }
      }
    } finally {
      this.#ocupado = false;
      this.#botonRecargar.disabled = false;
      this.#botonForzar.disabled = false;
    }
    if (cambios) await this.#cargar({ completar: false });
    this.#informe.terminar();
  }

  /**
   * Publicar o quitar del feed. Solo cambia "publicado": el actor interno y la miniatura se conservan, así que
   * quitar y volver a publicar no duplica nada. Al publicar, si le falta miniatura o actor (p. ej., una subida
   * vieja), se repara solo (#repararAlPublicar) y el resultado se avisa.
   */
  async #alternarPublicacion(video, boton) {
    if (this.#ocupado) return;
    if (video.publicado && !(await this.#dialogos.confirmar(
      `¿Quitar «${video.titulo}» del feed? Dejará de verse al recargar el feed.`, "Quitar del feed"))) return;
    this.#ocupado = true;
    boton.disabled = true;
    try {
      const actualizado = video.publicado ? await this.#repo.quitarDelFeed(video.id) : await this.#repo.publicar(video.id);
      this.#videos = this.#videos.map((v) => (v.id === actualizado.id ? actualizado : v));
      if (!actualizado.publicado) {
        PanelFormato.mensaje(this.#mensajeLista, `«${actualizado.titulo}» se quitó del feed. Su actor y su miniatura se conservan.`, "exito");
        await this.#render();
        return;
      }
      const reparacion = await this.#repararAlPublicar(actualizado);
      await this.#cargar({ completar: false });
      PanelFormato.mensaje(this.#mensajeLista, `«${actualizado.titulo}» ya está en el feed, al final de la cola.${reparacion.texto}`,
        reparacion.error ? "error" : "exito");
    } catch (e) {
      boton.disabled = false;
      PanelFormato.mensaje(this.#mensajeLista, PanelFormato.errorVisible(e, "No se pudo cambiar la publicación."), "error");
    } finally {
      this.#ocupado = false;
    }
  }

  /** { texto, error }: qué se reparó del video recién publicado ("" si no le faltaba nada). Nunca lanza. */
  async #repararAlPublicar(video) {
    const faltaba = ServicioDeMiniaturas.faltantes(video);
    if (!ServicioDeMiniaturas.pendiente(video)) return { texto: "", error: false };
    PanelFormato.mensaje(this.#mensajeLista, `Publicado. Reparando «${video.titulo}»…`);
    try {
      const r = await this.#miniaturas.reparar(video);
      return PestanaAdministrar.textoReparacion(faltaba, r);
    } catch (e) {
      const detalle = e instanceof FallaDeMiniatura ? e.detalle().join(" · ") : PanelFormato.errorVisible(e, "error desconocido");
      return { texto: ` No se pudo reparar (faltaba ${faltaba.join(" y ") || "el fotograma"}): ${detalle}`, error: true };
    }
  }

  static textoReparacion(faltaba, r) {
    const antes = faltaba.length ? `Le faltaba ${faltaba.join(" y ")}: ` : "Tenía miniatura de respaldo: ";
    if (r.estado === "actor") return { texto: ` ${antes}se creó su actor interno con su miniatura.`, error: false };
    if (r.estado === "fotograma") return { texto: ` ${antes}se sacó su fotograma y se creó lo que faltaba.`, error: false };
    if (r.estado === "respaldo") return { texto: ` ${antes}quedó con la foto de perfil como miniatura de respaldo.`, error: true };
    if (r.estado === "sin_fotograma") return { texto: ` ${antes}no se pudo sacar el fotograma; conserva su miniatura de respaldo.`, error: true };
    return { texto: "", error: false };
  }

  async #abrirEditor(video) {
    this.#editando = video;
    this.#reintentoVista = null;
    this.#form.llenar(video);
    this.#video.removeAttribute("src");
    this.#repo.urlVideo(video.ruta_archivo)
      .then((url) => { if (this.#editando?.id === video.id) this.#video.src = url; })
      .catch((e) => PanelFormato.mensaje(this.#mensajeEditar, PanelFormato.errorVisible(e, "No se pudo cargar la vista previa."), "error"));
    document.getElementById("editar-ruta").textContent = video.ruta_archivo;
    document.getElementById("editar-fecha").textContent = PanelFormato.fecha(video.creado_en);
    PanelFormato.mensaje(this.#mensajeEditar, "");
    this.#vistaLista.hidden = true;
    this.#vistaEditar.hidden = false;
    this.#form.enfocar();
  }

  async #volver() {
    if (this.#ocupado) return;
    if (this.#form.haCambiado() && !(await this.#dialogos.confirmar("Tienes cambios sin guardar. ¿Salir sin guardarlos?", "Salir sin guardar"))) return;
    this.#editando = null;
    this.#video.pause();
    this.#video.removeAttribute("src");
    this.#video.load();
    this.#vistaEditar.hidden = true;
    this.#vistaLista.hidden = false;
    if (this.#desactualizada) await this.#cargar(); else await this.#render();
  }

  async #guardar() {
    if (this.#ocupado || !this.#editando || !this.#form.haCambiado()) return;
    PanelFormato.mensaje(this.#mensajeEditar, "");
    if (!this.#form.validar()) {
      PanelFormato.mensaje(this.#mensajeEditar, "Revisa los campos marcados.", "error");
      return;
    }
    const original = this.#editando;
    const { textos, imagenes, enlace } = this.#form.leer();
    this.#ocupado = true;
    this.#form.deshabilitar(true);
    this.#actualizarBotones();
    PanelFormato.mensaje(this.#mensajeEditar, "Guardando…");
    const subidos = [];
    try {
      const columnasImagen = await subirImagenesDelFormulario(this.#repo, imagenes, subidos, () => {});
      const actualizado = await this.#repo.actualizar(original.id, { ...textos, ...columnasImagen, ...enlace });

      // Imágenes reemplazadas o quitadas: se borran solo si ningún otro video las usa.
      let pendientes = 0;
      for (const { columna } of Object.values(FormularioVideo.IMAGENES)) {
        const anterior = original[columna];
        if (anterior && anterior !== actualizado[columna] && !(await this.#repo.imagenEnUso(anterior))) {
          if (!(await this.#repo.borrarArchivos("imagenes", [anterior]))) pendientes++;
        }
      }

      this.#videos = this.#videos.map((v) => (v.id === actualizado.id ? actualizado : v));
      this.#editando = actualizado;
      this.#form.llenar(actualizado);
      PanelFormato.mensaje(this.#mensajeEditar, pendientes
        ? "Cambios guardados, pero una imagen anterior no se pudo borrar de Storage."
        : "Cambios guardados.", pendientes ? "error" : "exito");
    } catch (e) {
      for (const [bucket, ruta] of subidos) await this.#repo.borrarArchivos(bucket, [ruta]);
      PanelFormato.mensaje(this.#mensajeEditar, `No se guardaron los cambios. ${PanelFormato.errorVisible(e, "Ocurrió un error inesperado.")}`, "error");
    } finally {
      this.#ocupado = false;
      this.#form.deshabilitar(false);
      this.#actualizarBotones();
    }
  }

  async #borrar(video) {
    if (this.#ocupado) return;
    const ok = await this.#dialogos.confirmar(
      `¿Borrar «${video.titulo}»? Se eliminan el registro y su video. Las imágenes se borran solo si ningún otro video las usa. No se puede deshacer.`,
      "Borrar video",
    );
    if (!ok) return;
    this.#ocupado = true;
    PanelFormato.mensaje(this.#mensajeLista, "Borrando…");
    try {
      const pendientes = await this.#repo.borrarVideo(video);
      this.#videos = this.#videos.filter((v) => v.id !== video.id);
      await this.#render();
      PanelFormato.mensaje(this.#mensajeLista, pendientes
        ? `Se borró «${video.titulo}», pero ${pendientes} archivo(s) no se pudieron eliminar de Storage.`
        : `Se borró «${video.titulo}».`, pendientes ? "error" : "exito");
    } catch (e) {
      PanelFormato.mensaje(this.#mensajeLista, PanelFormato.errorVisible(e, "No se pudo borrar el video."), "error");
    } finally {
      this.#ocupado = false;
    }
  }

  #actualizarBotones() {
    const cambios = this.#form.haCambiado();
    this.#botonGuardar.disabled = this.#ocupado || !cambios;
    this.#botonDeshacer.disabled = this.#ocupado || !cambios;
  }
}

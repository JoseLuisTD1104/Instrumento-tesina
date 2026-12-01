"use strict";

/** Pantalla del panel: solo se muestra con sesión válida. */
class PanelPage {
  #auth;
  #guardia = null;
  #administrar = null;
  #actores = null;
  #comentarios = null;
  #autenticacion = null;
  #datos = null;

  constructor(auth) {
    this.#auth = auth;
  }

  async iniciar() {
    const estado = await this.#auth.verificarSesion();
    if (estado !== AdminLogin.ESTADOS_SESION.VALIDA) {
      // Si había una sesión y se rechazó, siempre con el mensaje de seguridad; si nunca hubo, al login sin más.
      window.location.replace(estado === AdminLogin.ESTADOS_SESION.RECHAZADA ? GuardiaDeSesion.DESTINO_CIERRE : "./");
      return;
    }
    const subidas = new MonitorDeSubidas();
    this.#guardia = new GuardiaDeSesion(this.#auth, subidas, new AvisoDeSesion(document.getElementById("dialogo-sesion")));
    const repo = new VideoRepositorio(this.#auth.clienteSupabase(), window.CORTO_CONFIG, subidas);
    const dialogos = new Dialogos();
    const reconocimiento = new ClienteReconocimiento(this.#auth.clienteSupabase());
    const miniaturas = new ServicioDeMiniaturas(new GeneradorDeMiniatura(), reconocimiento, repo);
    const subir = new PestanaSubir(repo, dialogos, miniaturas);
    const controles = new ControlesDeReconocimiento(reconocimiento);
    this.#administrar = new PestanaAdministrar(repo, dialogos, controles, miniaturas);
    const recortador = new RecortadorDeCara(document.getElementById("dialogo-recorte"));
    this.#actores = new PestanaActores(reconocimiento, recortador, dialogos);
    subir.alSubir(() => this.#administrar.marcarDesactualizada());
    controles.alCambiarAsignaciones(() => this.#actores.marcarDesactualizada());
    this.#actores.alCambiarActores(() => this.#administrar.marcarDesactualizada());
    this.#comentarios = new PestanaComentarios(repo, new ComentarioRepositorio(this.#auth.clienteSupabase(), repo), dialogos);
    subir.iniciar();
    this.#administrar.iniciar();
    this.#actores.iniciar();
    this.#comentarios.iniciar();
    const datos = document.getElementById("datos-interacciones");
    this.#datos = new PestanaDatos({ interacciones: new SubseccionInteracciones(new ClienteDatos(this.#auth.clienteSupabase()), datos) });
    this.#datos.iniciar();
    const clienteCodigo = new ClienteCodigoActual(this.#auth.clienteSupabase());
    this.#autenticacion = new PestanaAutenticacion(new ProveedorDeCodigo(clienteCodigo), dialogos);
    new VentanaSesionesActivas(new RepositorioDeSesiones(clienteCodigo)).iniciar(document.getElementById("auth-sesiones-activas"));
    this.#autenticacion.iniciar();

    document.body.classList.remove("verificando");
    // Si Supabase termina la sesión por su cuenta (token revocado o vencido), también se sale.
    this.#auth.alCerrarseSesion(() => {
      if (!this.#guardia.cerrando) window.location.replace(GuardiaDeSesion.DESTINO_CIERRE);
    });
    this.#activarPestanas();
    document.getElementById("cerrar-sesion").addEventListener("click", (e) => {
      e.currentTarget.disabled = true;
      this.#guardia.cerrar();
    });
    this.#guardia.iniciar();
  }

  // ---- Cambio de pestañas (incluye flechas del teclado) ----
  #activarPestanas() {
    // Solo las pestañas principales: dentro de "Datos" hay otras listas de pestañas (subsecciones y vistas)
    // que maneja PestanaDatos.
    const tabs = [...document.querySelectorAll('.tabs > [role="tab"]')];
    const activar = (tab) => {
      tabs.forEach((t) => {
        const activa = t === tab;
        t.setAttribute("aria-selected", String(activa));
        t.tabIndex = activa ? 0 : -1;
        document.getElementById(t.getAttribute("aria-controls")).hidden = !activa;
      });
      tab.focus();
      if (tab.id === "tab-administrar") this.#administrar.mostrar();
      if (tab.id === "tab-actores") this.#actores.mostrar();
      if (tab.id === "tab-comentarios") this.#comentarios.mostrar();
      if (tab.id === "tab-datos") this.#datos.mostrar();
      // Autenticación se proyecta sin que nadie toque el equipo: pausa la inactividad mientras se ve.
      if (tab.id === "tab-autenticacion") {
        this.#guardia.pausarInactividad();
        this.#autenticacion.mostrar();
      } else {
        this.#autenticacion.ocultar();
        this.#guardia.reanudarInactividad();
      }
    };
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => activar(tab));
      tab.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight") activar(tabs[(i + 1) % tabs.length]);
        if (e.key === "ArrowLeft") activar(tabs[(i - 1 + tabs.length) % tabs.length]);
      });
    });
  }
}

protegerContraIframe();
try {
  new PanelPage(AdminLogin.desdeConfig()).iniciar().catch(() => window.location.replace("./"));
} catch {
  // No se pudo arrancar: no se muestra el panel; el login explica la causa.
  window.location.replace("./");
}

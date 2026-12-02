// Datos de la prueba que da el participante (tabla public.perfil_participante): carrera, edad, semestre y si
// antes había visto o escuchado deepfakes (deepfakes_previos) y la respuesta abierta final (respuesta_abierta),
// ligados solo al código anónimo, separados de la identidad. Solo la clave de servicio accede a la tabla.
// Ningún valor se devuelve ni se registra en logs.
import { ErrorControlado } from "./entorno.ts";
import { ClienteRest } from "./supabase.ts";

export type DatosPerfil = { carrera: string; edad: number; semestre: number };

export class RegistroDePerfil {
  #servicio: ClienteRest;

  constructor(servicio: ClienteRest) {
    this.#servicio = servicio;
  }

  async crear(codigo: string, datos: DatosPerfil): Promise<void> {
    await this.#servicio.insertar("perfil_participante", {
      codigo_participante: codigo, carrera: datos.carrera, edad: datos.edad, semestre: datos.semestre,
    });
  }

  /** Guarda deepfakes_previos solo si aún no se había respondido (actualización condicionada). true si se guardó. */
  async guardarDeepfakesPrevios(codigo: string, si: boolean): Promise<boolean> {
    const filas = await this.#servicio.actualizar("perfil_participante",
      { codigo_participante: `eq.${codigo}`, deepfakes_previos: "is.null", select: "codigo_participante" }, { deepfakes_previos: si });
    return filas.length === 1;
  }

  /** Deshace la respuesta si después no se pudo avanzar la etapa. */
  async borrarDeepfakesPrevios(codigo: string): Promise<void> {
    await this.#servicio.actualizar("perfil_participante",
      { codigo_participante: `eq.${codigo}`, select: "codigo_participante" }, { deepfakes_previos: null });
  }

  /**
   * Guarda la respuesta abierta (ya normalizada; null = sin respuesta). Solo toca la columna respuesta_abierta
   * de la fila de ese código. Lanza si la fila no existe (todo participante registrado tiene perfil).
   */
  async guardarRespuestaAbierta(codigo: string, texto: string | null): Promise<void> {
    const filas = await this.#servicio.actualizar("perfil_participante",
      { codigo_participante: `eq.${codigo}`, select: "codigo_participante" }, { respuesta_abierta: texto });
    if (filas.length !== 1) throw new ErrorControlado("perfil_ausente");
  }

  async borrar(codigo: string): Promise<void> {
    await this.#servicio.borrar("perfil_participante", { codigo_participante: `eq.${codigo}` });
  }
}

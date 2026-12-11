/* El estado de cuenta que se manda con liga (0.118.0).
 *
 * Mike, 11-dic-2026: «cuando abra un estado de cuenta, en el PDF, quiero poder
 * tener la opción de enviar estado de cuenta con link. Y se genera un link del
 * PDF del estado de cuenta de ese momento en esa fecha. Y que ese link tenga
 * todos los rastreos posibles para revisar que ya lo hayan revisado o abierto y
 * quién lo abrió y cuándo. Y que si lo reenvían, pueda ir rastreando quien lo
 * ve», y «Quiero un reporte de quién y cuándo abre el link y también quiero
 * saber cuando descargan el PDF (…) cuándo y en dónde». Con botones decidió que
 * al reenviarlo no se pida nada: se cuentan aperturas, horas, dispositivos y
 * ciudades, sin nombres.
 *
 * Tres reglas que no se negocian:
 *   · El envío CONGELA los números: `snapshot` es lo que daba el estado de
 *     cuenta en ese segundo, del mismo resolvedor que la pantalla y peek101.
 *   · `envio_aperturas` sólo crece. Ninguna operación de aquí la edita.
 *   · La IP no se guarda: llega ya convertida en `huella` (HMAC en la ruta).
 *
 * Mismo molde que MotorFiscal y MotorInversion: la base y la transacción las
 * presta OrgDB, y sólo lo que está en su lista de operaciones se puede llamar. */

import { ahora, ulid } from './lib';

type Fila = Record<string, any>;
type Falla = { error: string; detalle?: unknown };

export interface CtxEnvios {
  sql: SqlStorage;
  tx: <T>(fn: () => T) => T;
  estadoDelProyecto: (id: string) => Fila | null;
  estadoDeCuenta: (cliente_id: string) => Fila | null;
}

export type TipoEvento = 'peticion' | 'vista' | 'imprimio' | 'tiempo';
const EVENTOS: readonly TipoEvento[] = ['peticion', 'vista', 'imprimio', 'tiempo'];

/** Lo que trae cada apertura, ya sin IP. */
export interface Visita {
  huella: string;
  origen?: string;
  ciudad?: string | null;
  region?: string | null;
  pais?: string | null;
  navegador?: string | null;
  sistema?: string | null;
  es_movil?: boolean;
  segundos?: number | null;
  nombre?: string | null;
  correo?: string | null;
}

/** Más de esto por dispositivo y por minuto en una liga se contesta «espera». */
const TOPE_POR_MINUTO = 30;
const texto = (v: unknown, max = 200): string | null => {
  const s = v == null ? '' : String(v).trim();
  return s ? s.slice(0, max) : null;
};

export class MotorEnvios {
  constructor(private readonly e: CtxEnvios) {}

  private todas(q: string, ...a: unknown[]): Fila[] { return this.e.sql.exec(q, ...a).toArray() as Fila[]; }
  private una(q: string, ...a: unknown[]): Fila | null { return (this.e.sql.exec(q, ...a).toArray()[0] as Fila | undefined) ?? null; }

  /** Congela el estado de cuenta y guarda la liga. El token lo inventa la ruta
   *  (y lo apunta en D1 para saber de qué empresa es). */
  crear(a: {
    token: string; tipo: 'proyecto' | 'cliente'; ref_id: string; contrato: string; creado_por: string;
    destinatario_nombre?: unknown; destinatario_correo?: unknown; asunto?: unknown; mensaje?: unknown;
  }): Fila | Falla {
    if (!/^[A-Za-z0-9]{22}$/.test(a.token)) return { error: 'token_invalido' };
    let snapshot: Fila;
    if (a.tipo === 'proyecto') {
      const estado = this.e.estadoDelProyecto(a.ref_id);
      if (!estado) return { error: 'no_encontrado', detalle: { que: 'proyecto', id: a.ref_id } };
      snapshot = { estado };
    } else {
      const cliente = this.e.estadoDeCuenta(a.ref_id);
      if (!cliente) return { error: 'no_encontrado', detalle: { que: 'cliente', id: a.ref_id } };
      const proyectos = (cliente.proyectos as Fila[] ?? []).map((p) => this.e.estadoDelProyecto(String(p.id))).filter(Boolean);
      snapshot = { cliente, proyectos };
    }
    const id = ulid();
    this.e.sql.exec(
      `INSERT INTO envios (id, token, tipo, proyecto_id, cliente_id, snapshot, contrato_api, destinatario_nombre, destinatario_correo, asunto, mensaje, pide_identidad, creado_por, creado_en)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
      id, a.token, a.tipo, a.tipo === 'proyecto' ? a.ref_id : null,
      a.tipo === 'cliente' ? a.ref_id : String((snapshot.estado as Fila)?.proyecto?.cliente_id ?? '') || null,
      JSON.stringify(snapshot), a.contrato, texto(a.destinatario_nombre), texto(a.destinatario_correo), texto(a.asunto), texto(a.mensaje, 2000),
      a.creado_por, ahora(),
    );
    return this.forma(this.una(`SELECT * FROM envios WHERE id = ?`, id)!);
  }

  /** Las ligas de un proyecto o de un cliente, la más nueva arriba, cada una
   *  con su resumen: vistas, dispositivos, impresiones, ciudades. */
  lista(a: { proyecto_id?: string | null; cliente_id?: string | null }): Fila[] {
    const filas = a.proyecto_id
      ? this.todas(`SELECT * FROM envios WHERE proyecto_id = ? ORDER BY creado_en DESC`, a.proyecto_id)
      : a.cliente_id
        ? this.todas(`SELECT * FROM envios WHERE cliente_id = ? AND tipo = 'cliente' ORDER BY creado_en DESC`, a.cliente_id)
        : [];
    return filas.map((f) => ({ ...this.forma(f), ...this.resumen(String(f.id)) }));
  }

  /** Una liga con su bitácora completa, la más nueva arriba. Una `peticion`
   *  que no siguió de una `vista` del mismo dispositivo se marca `robot`: los
   *  antivirus de correo abren las ligas antes que la persona. */
  detalle(id: string): Fila | Falla {
    const f = this.una(`SELECT * FROM envios WHERE id = ?`, id);
    if (!f) return { error: 'no_encontrado', detalle: { que: 'envio', id } };
    const eventos = this.todas(`SELECT * FROM envio_aperturas WHERE envio_id = ? ORDER BY en DESC, id DESC`, id);
    const vistas = eventos.filter((x) => x.tipo_evento === 'vista');
    const aperturas = eventos.map((x) => ({
      ...x,
      huella_nueva: !!x.huella_nueva,
      es_movil: !!x.es_movil,
      robot: x.tipo_evento === 'peticion' && !vistas.some((v) => v.huella === x.huella && v.en >= x.en),
    }));
    return { ...this.forma(f), ...this.resumen(id), aperturas };
  }

  revocar(id: string): Fila | Falla {
    const f = this.una(`SELECT * FROM envios WHERE id = ?`, id);
    if (!f) return { error: 'no_encontrado', detalle: { que: 'envio', id } };
    if (!f.revocado_en) this.e.sql.exec(`UPDATE envios SET revocado_en = ? WHERE id = ?`, ahora(), id);
    return this.forma(this.una(`SELECT * FROM envios WHERE id = ?`, id)!);
  }

  /** Lo que ve quien abre la liga, y se anota la `peticion`. Revocada o
   *  caducada: se dice, sin enseñar los números. */
  abrir(token: string, v: Visita): Fila | Falla {
    const f = this.una(`SELECT * FROM envios WHERE token = ?`, token);
    if (!f) return { error: 'no_encontrado' };
    if (f.revocado_en) return { error: 'liga_revocada', detalle: { desde: f.revocado_en } };
    if (f.caduca_en && String(f.caduca_en) <= ahora()) return { error: 'liga_caducada', detalle: { desde: f.caduca_en } };
    const r = this.anotar(f, 'peticion', v);
    if ('error' in r) return r;
    /* `pide_identidad` (0 por omisión): si un día se prende, pide nombre sólo
     * a un dispositivo NUEVO en una liga que ya vio otro, que es quien llegó
     * por un reenvío; el primero se asume el destinatario. */
    const otro = this.una(`SELECT 1 AS x FROM envio_aperturas WHERE envio_id = ? AND tipo_evento = 'vista' AND huella <> ?`, f.id, v.huella);
    return {
      tipo: f.tipo, creado_en: f.creado_en, contrato_api: f.contrato_api,
      snapshot: JSON.parse(String(f.snapshot)),
      pedir_identidad: !!f.pide_identidad && r.huella_nueva && !!otro,
    };
  }

  /** `vista`, `imprimio` o `tiempo`, desde la página. */
  evento(token: string, tipo: unknown, v: Visita): { ok: true } | Falla {
    if (!EVENTOS.includes(tipo as TipoEvento) || tipo === 'peticion') return { error: 'evento_invalido', detalle: { acepta: ['vista', 'imprimio', 'tiempo'] } };
    const f = this.una(`SELECT * FROM envios WHERE token = ?`, token);
    if (!f || f.revocado_en) return { error: 'no_encontrado' };
    const r = this.anotar(f, tipo as TipoEvento, v);
    return 'error' in r ? r : { ok: true };
  }

  private anotar(f: Fila, tipo: TipoEvento, v: Visita): { huella_nueva: boolean } | Falla {
    const en = ahora();
    const haceUnMinuto = new Date(Date.now() - 60_000).toISOString();
    const recientes = Number((this.una(`SELECT COUNT(*) AS n FROM envio_aperturas WHERE envio_id = ? AND huella = ? AND en >= ?`, f.id, v.huella, haceUnMinuto) as Fila).n);
    if (recientes >= TOPE_POR_MINUTO) return { error: 'demasiados' };
    const huella_nueva = !this.una(`SELECT 1 AS x FROM envio_aperturas WHERE envio_id = ? AND huella = ?`, f.id, v.huella);
    const segundos = tipo === 'tiempo' || tipo === 'vista'
      ? Math.max(0, Math.min(86_400, Math.round(Number(v.segundos ?? 0)) || 0)) : null;
    const pide = !!f.pide_identidad;
    this.e.tx(() => {
      this.e.sql.exec(
        `INSERT INTO envio_aperturas (id, envio_id, en, tipo_evento, origen, huella, huella_nueva, ciudad, region, pais, navegador, sistema, es_movil, segundos_visible, visto_nombre, visto_correo)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ulid(), f.id, en, tipo, v.origen === 'pdf' ? 'pdf' : 'liga', v.huella, huella_nueva ? 1 : 0,
        texto(v.ciudad, 80), texto(v.region, 80), texto(v.pais, 8), texto(v.navegador, 40), texto(v.sistema, 40), v.es_movil ? 1 : 0,
        segundos, pide ? texto(v.nombre) : null, pide ? texto(v.correo) : null,
      );
      if (tipo === 'vista') {
        this.e.sql.exec(
          `UPDATE envios SET n_vistas = n_vistas + 1, primera_vista = COALESCE(primera_vista, ?), ultima_vista = ? WHERE id = ?`,
          en, en, f.id,
        );
      }
    });
    return { huella_nueva };
  }

  private resumen(id: string): Fila {
    const r = this.una(
      `SELECT COUNT(DISTINCT CASE WHEN tipo_evento = 'vista' THEN huella END) AS dispositivos,
              SUM(CASE WHEN tipo_evento = 'imprimio' THEN 1 ELSE 0 END) AS impresiones,
              SUM(CASE WHEN tipo_evento = 'vista' AND origen = 'pdf' THEN 1 ELSE 0 END) AS desde_pdf,
              COALESCE(SUM(CASE WHEN tipo_evento = 'tiempo' THEN segundos_visible END), 0) AS segundos
         FROM envio_aperturas WHERE envio_id = ?`, id,
    ) ?? {};
    const ciudades = this.todas(
      `SELECT DISTINCT ciudad FROM envio_aperturas WHERE envio_id = ? AND tipo_evento = 'vista' AND ciudad IS NOT NULL ORDER BY ciudad`, id,
    ).map((x) => String(x.ciudad));
    return {
      dispositivos: Number(r.dispositivos || 0), impresiones: Number(r.impresiones || 0),
      desde_pdf: Number(r.desde_pdf || 0), segundos: Number(r.segundos || 0), ciudades,
    };
  }

  /** Hacia afuera, sin el snapshot (pesa y la lista no lo necesita). */
  private forma(f: Fila): Fila {
    const { snapshot: _s, pide_identidad, ...resto } = f;
    return { ...resto, pide_identidad: !!pide_identidad };
  }
}

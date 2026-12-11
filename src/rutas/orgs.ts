/* Todo lo que cuelga de /orgs/:o. Una petición pasa por cuatro puertas antes
 * de tocar el SQLite de la empresa:
 *
 *   1. ¿hay sesión?
 *   2. ¿quién es en ESTA empresa: miembro, personal o cliente?
 *   3. ¿la app que dice ser (X-App) está activa para la empresa?
 *   4. ¿esa app puede escribir esos campos? (permisos.ts, §7)
 *
 * La cuarta es la que más importa y la que hay que probar que dice que NO.
 */

import { Hono } from 'hono';
import { DEFS, columnasDinero, esTabla } from '../tablas';
import type { ApiOrgDB, LineaAprobada } from '../org-db';
import { APPEND_ONLY, POR_SU_RUTA, revisarEscritura } from '../permisos';
import { acceso, accesoDe, accesoInversion, miembro, org, orgYMiembro, ponerAcceso, quitarAcceso, usuarioPorCorreo, usuarioPorId } from '../maestro';
import { invitarClienteEnSuite } from '../clientes';
import { crearUsuario } from '../maestro';
import { guardarPin, normalizaCorreo, pinAceptable, ulid } from '../lib';
import { TIPO_XLSX, xlsx, type Celda } from '../xlsx';
import { libroDelGenerador } from '../generador-xlsx';
import { empresaDe } from '../empresa';
import { tituloDeLiga, urlPermitida } from '../titulo';
import { ESTADOS_PRODUCTO, TIPOS_COSTO, hoyMx, limpiarMiembros } from '../costos';
import { montarOrdenes } from './ordenes';
import { montarEnvios } from './envios';
import { montarObras } from './obras';
import { montarNomina } from './nomina';
import { montarInversion } from './inversion';
import { montarFiscal } from './fiscal';
import { err, ok, type Ctx, type Quien, type Vars } from '../http';
import type { Env } from '../entorno';
import { APPS, LLAVE_APP, type App, type Tabla, TIPOS_PROVEEDOR, type TipoProveedor } from '../../schema/tipos';

const rutas = new Hono<{ Bindings: Env; Variables: Vars }>();

/** Tablas con dinero que el personal sin `ve_dinero` no abre. */
const TABLAS_DINERO: Tabla[] = ['movimientos', 'cuentas', 'opex', 'cotizaciones', 'partidas', 'conciliaciones', 'conciliacion_cuentas', 'accionistas', 'conceptos', 'plan_pagos', 'plantillas_presupuesto'];

const stub = (c: Ctx): ApiOrgDB => c.env.ORG.get(c.env.ORG.idFromName(c.get('org_id'))) as unknown as ApiOrgDB;

/** Cuánto es lo más que una lista devuelve de una vez, cuando se pide con
 *  `?limite=`. Sin parámetro se quedan las 500 de siempre: ninguna pantalla
 *  que ya funciona cambia de comportamiento. */
const TOPE_MAXIMO = 5000;

/** Lee `?limite=`. Lo que no sea un entero positivo se ignora —vale más
 *  contestar el tope de siempre que un 400 por un parámetro de adorno—, y lo
 *  que se pase de TOPE_MAXIMO se recorta ahí. */
function topeDe(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return Math.min(n, TOPE_MAXIMO);
}

/** `negocio_id` ya no existe (0.63.0). Una app que todavía lo mande al crear
 *  o al editar no se lleva un 403 campo_no_permitido: se le quita aquí,
 *  antes de revisar permisos, y lo demás sigue su camino. Es compatibilidad;
 *  se va cuando ninguna app lo mande. */
function sinNegocio(datos: Record<string, unknown>): Record<string, unknown> {
  if (!datos || typeof datos !== 'object' || !('negocio_id' in datos)) return datos;
  const { negocio_id: _fuera, ...resto } = datos;
  return resto;
}

/** Los paneles de control: no aparecen en `orgs.apps` ni en `miembros.apps`. */
const PANELES: ReadonlySet<App> = new Set<App>(['master101', 'workshop101', 'suite101']);

/* ─────────────── las cuatro puertas ─────────────── */

rutas.use('/:o/*', async (c, next) => {
  const s = c.get('sesion');
  if (!s) return err(c, 'sin_sesion', 401);

  const nombreApp = c.req.header('X-App');
  if (!nombreApp) return err(c, 'sin_app', 400, { manda: `X-App: ${APPS.join('|')}` });
  if (!(APPS as readonly string[]).includes(nombreApp)) return err(c, 'app_desconocida', 400, { recibido: nombreApp, apps: APPS });
  const app = nombreApp as App;

  const org_id = c.req.param('o')!;
  /* 2-oct · quien entra por dash.acme.com sólo alcanza a acme: el dominio
   * acota, aunque la cuenta sea miembro de otra empresa también. */
  const dom = c.get('dominio');
  if (dom && dom.org_id !== org_id) return err(c, 'otra_empresa', 403, { dominio: dom.dominio, empresa_del_dominio: dom.org_id, pedida: org_id });
  // La empresa y el miembro en un solo viaje al D1 (16-oct-2026).
  const { empresa, m } = await orgYMiembro(c.env, org_id, s.usuario_id);
  if (!empresa) return err(c, 'org_desconocida', 404, { org: org_id });
  if (!empresa.activa) return err(c, 'org_inactiva', 403);

  // master101, workshop101 y suite101 son paneles de control: no se apagan
  // desde `apps` ni se reparten por persona.
  const esPanel = PANELES.has(app);

  // 0.14.0 · una empresa pagada hasta un día vence sola al terminar ese día.
  // Las apps se cierran; los paneles siguen abriendo para poder arreglarlo.
  if (!esPanel && !empresa.vigente) {
    return err(c, 'org_sin_pago', 402, { paga_hasta: empresa.paga_hasta, mensaje: 'La suscripción de la empresa venció. Avísale a quien la administra.' });
  }
  if (!esPanel && empresa.apps[LLAVE_APP[app]] !== true) {
    return err(c, 'app_inactiva', 403, { app, activas: Object.entries(empresa.apps).filter(([, v]) => v).map(([k]) => k) });
  }

  let quien: Quien | null = null;
  if (m) {
    quien = {
      clase: 'miembro',
      usuario_id: s.usuario_id,
      rol: m.rol,
      ve_dinero: true,
      ve_costos: m.rol === 'owner' || m.rol === 'admin' || m.rol === 'socio',
    };
  } else if (s.superadmin) {
    quien = { clase: 'miembro', usuario_id: s.usuario_id, rol: 'owner', ve_dinero: true, ve_costos: true };
  } else {
    const a = await acceso(c.env, s.usuario_id);
    if (a && a.org_id === org_id) {
      if (a.tipo === 'cliente') {
        quien = { clase: 'cliente', usuario_id: s.usuario_id, ref_id: a.ref_id, ve_dinero: false, ve_costos: false };
      } else {
        const persona = (await stubDe(c, org_id).obtener('personal', a.ref_id)) as Record<string, unknown> | null;
        quien = {
          clase: 'personal',
          usuario_id: s.usuario_id,
          ref_id: a.ref_id,
          ve_dinero: !!persona?.ve_dinero,
          ve_costos: false,
        };
      }
    }
  }
  /* 0.82.0 · El inversionista. No es miembro, cliente ni personal: es alguien
   * de afuera que le presta a la empresa, y sólo existe para investor101. Su
   * clase es nueva y casi ninguna ruta de este archivo la conoce —muchas
   * sólo dicen «un cliente no»—, así que NO se confía en que cada una lo
   * rechace: se le cierra aquí todo lo que no sea /orgs/:o/inversion/*. Una
   * ruta que mañana se olvide de él sigue cerrada. */
  /* 0.84.0 · DEFECTO. Mike, 8-oct: «si el usuario entra con su correo dice que
   * no está dado de alta (…) deberían estar autorizados y dados de alta en
   * automático cuando yo los registro como inversionistas». El alta sí daba
   * el permiso, pero esto sólo lo miraba cuando la persona no era NADA más en
   * la empresa: a quien ya era su cliente (peek101) o su personal
   * (roster101) le ganaba esa otra clase, y la portada de inversión le
   * contestaba 403. En investor101 quien presta es inversionista, sea además
   * cliente o trabajador. Al miembro no se le cambia la clase: quien dirige
   * sigue dirigiendo, y al socio o al de oficina que presta lo resuelve
   * `papelDe` en rutas/inversion.ts. */
  if (app === 'investor101' && (!quien || quien.clase === 'cliente' || quien.clase === 'personal')) {
    const inv = await accesoInversion(c.env, org_id, s.usuario_id);
    if (inv) quien = { clase: 'inversionista', usuario_id: s.usuario_id, ref_id: inv.ref_id, ve_dinero: false, ve_costos: false };
  }
  if (!quien) return err(c, 'sin_permiso', 403, { org: org_id });
  if (quien.clase === 'inversionista') {
    const partes = new URL(c.req.url).pathname.split('/').filter(Boolean); // ['orgs', ':o', 'inversion', …]
    if (partes[partes.indexOf('orgs') + 2] !== 'inversion') return err(c, 'sin_permiso', 403, { motivo: 'un inversionista sólo abre /inversion' });
  }

  // Contrato 0.6.0: la lista de apps por persona (`miembros.apps`, vacía =
  // todas las de la empresa) se aplica aquí. Antes se guardaba y no se leía.
  if (m && !esPanel && m.apps.length > 0 && !m.apps.includes(LLAVE_APP[app])) {
    /* 0.47.0 · supply101 es la excepción: sin la llave `supply` la puerta
     * NO se cierra, se entra sólo para reembolsos. Mike, 28-sep: «si el
     * usuario no está autorizado para compras, que solo le diga “tu usuario
     * no está autorizado para compras” y solo le permita ingresar un
     * reembolso». Lo aplica POST /orgs/:o/ordenes por tipo. */
    if (app !== 'supply101') return err(c, 'app_no_permitida', 403, { app, permitidas: m.apps });
    quien.sin_compras = true;
  }
  // workshop101 es el panel del administrador de la empresa: entra el dueño,
  // la administración y el superadmin; un socio o alguien de oficina, no.
  if (app === 'workshop101' && !(quien.clase === 'miembro' && (quien.rol === 'owner' || quien.rol === 'admin'))) {
    return err(c, 'sin_permiso', 403, { motivo: 'solo_administra', org: org_id });
  }

  c.set('app', app);
  c.set('org_id', org_id);
  c.set('quien', quien);
  await next();
});

const stubDe = (c: Ctx, org_id: string): ApiOrgDB => c.env.ORG.get(c.env.ORG.idFromName(org_id)) as unknown as ApiOrgDB;

/* ─────────────── la empresa y su pool ─────────────── */

rutas.get('/:o', async (c) => {
  const empresa = await org(c.env, c.get('org_id'));
  return ok(c, { id: empresa!.id, nombre: empresa!.nombre, apps: empresa!.apps, moneda: empresa!.moneda });
});

rutas.get('/:o/pool', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403);
  return ok(c, await stub(c).pool());
});

/* ─────────────── /peek — el cliente ve lo suyo ───────────────
 * Los totales vienen calculados en la misma respuesta que la lista, para que
 * el KPI y la tabla no se puedan contradecir. */

rutas.get('/:o/peek', async (c) => {
  const quien = c.get('quien');
  const cliente_id = quien.clase === 'cliente' ? quien.ref_id! : c.req.query('cliente_id');
  if (!cliente_id) return err(c, 'datos_invalidos', 400, { falta: 'cliente_id' });
  if (quien.clase === 'personal') return err(c, 'sin_permiso', 403);
  let datos = await stub(c).peek(cliente_id);
  /* 0.64.3 · El acceso apunta a un cliente que ya no está (Mike, 4-oct: «No
   * podemos entrar en Peek como cliente y ya está invitado»). Pasaba al
   * fusionar dos clientes: el que se queda heredaba el `usuario_id`, pero el
   * `accesos.ref_id` de la base maestra se quedaba en el que se borró. Ahora
   * fusionar lo re-apunta; y si una cuenta ya venía chueca de antes, aquí se
   * busca el cliente por su usuario y se repara el acceso al pasar. */
  if (!datos && quien.clase === 'cliente') {
    /* 0.64.4 · Y si ningún cliente trae su usuario (Mike, 4-oct, segundo
     * intento: el cliente se borró o se volvió a capturar sin la liga), se
     * busca por el correo de la sesión, que es el mismo con el que se
     * invitó, y se le vuelve a colgar el usuario. */
    const correo = c.get('sesion')?.correo ?? '';
    const mio = (await stub(c).clientePorUsuario(quien.usuario_id)) ?? (correo ? await stub(c).clientePorCorreo(correo) : null);
    if (mio) {
      datos = await stub(c).peek(String(mio.id));
      if (datos) {
        await ponerAcceso(c.env, { usuario_id: quien.usuario_id, org_id: c.get('org_id'), tipo: 'cliente', ref_id: String(mio.id) });
        if (mio.usuario_id !== quien.usuario_id) await stub(c).actualizar('clientes', String(mio.id), { usuario_id: quien.usuario_id, portal_activo: true }, { app: c.get('app'), usuario_id: 'sistema' });
      }
    }
  }
  if (!datos) return err(c, 'no_encontrado', 404);
  return ok(c, datos);
});

/* ─────────────── ítems: etapa, exportar, vender ─────────────── */

rutas.post('/:o/items/:id/etapa', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403);

  const cuerpo = await c.req.json<{ etapa?: number; nota?: string; foto?: string }>().catch(() => ({}) as never);
  if (cuerpo.etapa === undefined) return err(c, 'datos_invalidos', 400, { falta: 'etapa' });

  // El instalador no puede marcar «anticipo pagado»: lo dice
  // personal.etapas_permitidas y lo valida la API, no la pantalla.
  let permitidas: number[] | null = null;
  let persona_id: string | null = null;
  if (quien.clase === 'personal') {
    persona_id = quien.ref_id!;
    const persona = (await stub(c).obtener('personal', persona_id)) as Record<string, unknown> | null;
    const lista = (persona?.etapas_permitidas as number[] | undefined) ?? [];
    permitidas = lista.map(Number);
  }

  const r = await stub(c).moverEtapa({
    item_id: c.req.param('id')!,
    etapa: Number(cuerpo.etapa),
    nota: cuerpo.nota ?? null,
    foto: cuerpo.foto ?? null,
    usuario_id: quien.usuario_id,
    persona_id,
    etapas_permitidas: permitidas,
  });
  if (!r.ok) return err(c, r.error, r.error === 'no_encontrado' ? 404 : r.error === 'etapa_no_permitida' ? 403 : 400, r.detalle);
  return ok(c, { item: r.item, avance: r.avance });
});

rutas.post('/:o/items/exportar', async (c) => {
  const app = c.get('app');
  const permiso = revisarEscritura('items', app, ['nombre', 'monto', 'cantidad', 'estado', 'origen']);
  if (!permiso.ok) return err(c, permiso.error, 403, permiso.detalle);

  const cuerpo = await c.req.json<{ cotizacion_id?: string; lineas?: Array<Record<string, unknown>>; cliente_id?: string }>().catch(() => ({}) as never);
  if (!cuerpo.lineas?.length) return err(c, 'datos_invalidos', 400, { falta: 'lineas' });
  for (const l of cuerpo.lineas) {
    if (l.monto !== undefined && !Number.isInteger(Number(l.monto))) {
      return err(c, 'dinero_no_entero', 400, { monto: l.monto, regla: 'centavos, INTEGER' });
    }
  }
  const r = await stub(c).exportarItems({
    cotizacion_id: cuerpo.cotizacion_id ?? '',
    lineas: cuerpo.lineas,
    cliente_id: cuerpo.cliente_id ?? '',
    usuario_id: c.get('quien').usuario_id,
  });
  return ok(c, r, 201);
});

/** POST /orgs/:o/cotizaciones/:id/aprobar {proyecto_id, lineas[], partida?} (0.46.0, 0.49.0)
 *
 *  Mike, 23-sep: los ítems de una cotización se crean AL APROBARLA. Crea una
 *  pieza vendida por cada unidad de cada línea, en el proyecto, amarradas por
 *  su producto cuando son varias (ver `aprobarCotizacion`). La cotización
 *  queda `aceptada` y ya no se edita: lo aprobado es lo que se vendió.
 *
 *  0.49.0: las piezas nacen en la partida `partida` o, sin ella, en la del
 *  nombre de la cotización (cada cotización aprobada es una pestaña en
 *  dash101). Una línea con `item_id` no crea nada: aprueba ese ítem —el
 *  requerimiento que cayó en el borrador— con su tipo, su precio y su código
 *  nuevos. */
rutas.post('/:o/cotizaciones/:id/aprobar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'aprobar una cotización lo hace quien es de la empresa' });
  const app = c.get('app');
  const permiso = revisarEscritura('items', app, ['nombre', 'monto', 'cantidad', 'estado', 'proyecto_id', 'origen', 'partida']);
  if (!permiso.ok) return err(c, permiso.error, 403, permiso.detalle);
  const cuerpo = await c.req.json<{ proyecto_id?: string; lineas?: LineaAprobada[]; partida?: string | null }>().catch(() => ({}) as never);
  if (!cuerpo.proyecto_id) return err(c, 'datos_invalidos', 400, { falta: 'proyecto_id' });
  if (!Array.isArray(cuerpo.lineas) || !cuerpo.lineas.length) return err(c, 'datos_invalidos', 400, { falta: 'lineas' });
  const r = await stub(c).aprobarCotizacion({
    cotizacion_id: c.req.param('id')!, proyecto_id: cuerpo.proyecto_id, lineas: cuerpo.lineas,
    usuario_id: quien.usuario_id, app, partida: cuerpo.partida ?? null, correo: c.get('sesion')?.correo ?? null,
  });
  if (!r.ok) {
    const estado = r.error === 'no_encontrado' ? 404 : r.error === 'ya_aprobada' ? 409 : 400;
    return err(c, r.error, estado, r.detalle);
  }
  return ok(c, { cotizacion: r.cotizacion, proyecto: r.proyecto, items: r.items, productos_nuevos: r.productos_nuevos }, 201);
});

rutas.post('/:o/items/vender', async (c) => {
  const app = c.get('app');
  const permiso = revisarEscritura('items', app, ['estado', 'proyecto_id']);
  if (!permiso.ok) return err(c, permiso.error, 403, permiso.detalle);

  const cuerpo = await c.req.json<{ item_ids?: string[]; proyecto_id?: string; nombre_proyecto?: string }>().catch(() => ({}) as never);
  if (!cuerpo.item_ids?.length) return err(c, 'datos_invalidos', 400, { falta: 'item_ids' });
  const r = await stub(c).venderItems({
    item_ids: cuerpo.item_ids,
    proyecto_id: cuerpo.proyecto_id ?? null,
    nombre_proyecto: cuerpo.nombre_proyecto,
    app,
    usuario_id: c.get('quien').usuario_id,
    correo: c.get('sesion')?.correo ?? null,
  });
  if (!r.ok) return err(c, r.error, 404, r.detalle);
  return ok(c, { proyecto: r.proyecto, items: r.items });
});

/* ─────────────── dar acceso a un cliente o a una persona ───────────────
 * dash101 activa el portal de un cliente; roster101 el de una persona. La API
 * crea el usuario y el acceso en D1 y marca `usuario_id` dentro del DO: son
 * dos bases distintas y por eso esto no lo puede hacer una app sola. */

for (const par of [
  { tabla: 'clientes' as Tabla, tipo: 'cliente' as const, app: 'dash101' as App },
  { tabla: 'personal' as Tabla, tipo: 'personal' as const, app: 'roster101' as App },
]) {
  rutas.post(`/:o/${par.tabla}/:id/acceso`, async (c) => {
    const quien = c.get('quien');
    if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403);
    const cuerpo = await c.req.json<{ correo?: string; pin?: string }>().catch(() => ({}) as never);
    const correo = normalizaCorreo(cuerpo.correo);
    const pin = String(cuerpo.pin || '').replace(/\D/g, '');
    if (!correo) return err(c, 'datos_invalidos', 400, { falta: 'correo' });
    if (!pinAceptable(pin)) return err(c, 'datos_invalidos', 400, { pin: 'seis dígitos, y no una escalera ni seis iguales' });

    const fila = (await stub(c).obtener(par.tabla, c.req.param('id')!)) as Record<string, unknown> | null;
    if (!fila) return err(c, 'no_encontrado', 404);

    const yaEs = await usuarioPorCorreo(c.env, correo);
    const usuario = yaEs ?? (await crearUsuario(c.env, correo, String(fila.nombre ?? '')));
    await c.env.MASTER.prepare(`UPDATE usuarios SET pin_hash = ? WHERE id = ?`).bind(await guardarPin(pin), usuario.id).run();
    await ponerAcceso(c.env, { usuario_id: usuario.id, org_id: c.get('org_id'), tipo: par.tipo, ref_id: String(fila.id) });
    await stub(c).actualizar(par.tabla, String(fila.id), par.tipo === 'cliente' ? { usuario_id: usuario.id, portal_activo: true } : { usuario_id: usuario.id });

    return ok(c, { usuario_id: usuario.id, correo, tipo: par.tipo, ref_id: fila.id }, 201);
  });

  /* Apagar el acceso. El usuario y su PIN se quedan en el D1: volver a hacer
   * POST …/acceso lo prende con el PIN que traiga. Sin esto, «desactivar» en
   * dash101 solo cambiaría una bandera y el cliente seguiría entrando. */
  rutas.delete(`/:o/${par.tabla}/:id/acceso`, async (c) => {
    const quien = c.get('quien');
    if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403);
    const fila = (await stub(c).obtener(par.tabla, c.req.param('id')!)) as Record<string, unknown> | null;
    if (!fila) return err(c, 'no_encontrado', 404);

    const a = await accesoDe(c.env, c.get('org_id'), par.tipo, String(fila.id));
    if (a) await quitarAcceso(c.env, a.usuario_id);
    if (par.tipo === 'cliente') await stub(c).actualizar('clientes', String(fila.id), { portal_activo: false });

    return ok(c, { quitado: !!a, usuario_id: a?.usuario_id ?? null, ref_id: fila.id });
  });
}

/* ─────────────── invitar a un cliente desde una app (0.15.0) ───────────────
 * quell101 (y cualquier app con base propia) le abre la puerta de la suite a
 * un cliente del taller sin pasar por dash101: si no hay cliente con ese
 * correo en la base de la empresa se crea; si la persona no existe en la
 * suite se crea; y queda con acceso tipo `cliente`. SIN PIN: entra con el
 * código al correo y ahí pone su contraseña, como cualquiera. La app que
 * invita manda su propio correo de invitación (sabe a qué obra); aquí no se
 * manda nada.
 *
 * Un miembro de la empresa no se vuelve cliente (409 es_miembro), y una
 * persona que ya es cliente de OTRA empresa tampoco (409 en_uso): `accesos`
 * lleva una fila por usuario. */
rutas.post('/:o/clientes/invitar', async (c) => {
  const cuerpo = await c.req.json<{ correo?: string; nombre?: string; usar_existente?: boolean }>().catch(() => ({}) as never);
  const r = await invitarClienteEnSuite(c.env, c.get('org_id'), c.get('quien'), stub(c), c.get('app'), cuerpo.correo, cuerpo.nombre, cuerpo.usar_existente === true);
  return r.ok ? ok(c, r.data, 201) : err(c, r.error, r.estado, r.detalle);
});

/* ─────────────── el cliente es uno solo en las tres apps (0.23.0) ───────────────
 *
 * Mike, 20-sep: «cuando creas un nuevo cliente en quote101, es lo mismo que
 * cuando haces uno en quell101 o en dash. […] Si por cualquier cosa se crean
 * en 2 apps diferentes con un nombre diferente, debería haber manera de
 * ligarlo y fusionar los 2 clientes en uno mismo. Y si se quiere crear un
 * cliente con el nombre ya existente, preguntar si no te estás refiriendo a X
 * cliente.»
 *
 * Vivir en la misma tabla ya vivían: `clientes` es de la empresa, no de una
 * app. Lo que faltaba es avisar del parecido ANTES de crear y juntar los dos
 * que ya se crearon. Las dos rutas van antes del CRUD genérico o `/:o/:tabla`
 * se tragaría `clientes/parecidos` como si fuera una tabla llamada así. */

/** GET /orgs/:o/titulo-de-liga?url= (0.79.0) — el título de la página a la
 *  que apunta una liga, para las notas internas de quote101. Sólo quien es
 *  de la empresa; `titulo: null` si no se pudo leer (la pantalla enseña el
 *  dominio). Ver src/titulo.ts. */
rutas.get('/:o/titulo-de-liga', async (c) => {
  if (c.get('quien').clase !== 'miembro') return err(c, 'sin_permiso', 403);
  const u = urlPermitida(c.req.query('url') || '');
  if (!u) return err(c, 'datos_invalidos', 400, { url: c.req.query('url') ?? null, regla: 'http(s) a un sitio público' });
  return ok(c, { url: u.toString(), dominio: u.hostname.replace(/^www\./, ''), titulo: await tituloDeLiga(u) });
});

/** GET /orgs/:o/clientes/parecidos?nombre= — «¿no te refieres a…?»
 *
 *  La regla vive en el servidor, y por eso la contesta la API y no cada
 *  pantalla: tres apps con tres ideas de qué se parece a qué es tener tres
 *  reglas, y la que falle va a ser justo la que nadie probó. */
rutas.get('/:o/clientes/parecidos', async (c) => {
  const permiso = puedeLeer(c, 'clientes');
  if (permiso) return permiso;
  const nombre = c.req.query('nombre') || '';
  const filas = nombre ? await stub(c).clientesParecidos(nombre) : [];
  /* 0.65.0 · `?correo=` contesta además `por_correo`: el cliente que YA tiene
   * ese correo, si lo hay (Mike, 4-oct: «avisar que ya existe un cliente,
   * presentar su info y preguntar si es ese»). Las pantallas lo usan antes
   * de guardar; la regla dura vive en POST/PATCH (409 correo_en_uso). */
  const correo = normalizaCorreo(c.req.query('correo') || '');
  const por_correo = correo ? resumenCliente(await stub(c).clientePorCorreo(correo)) : null;
  return ok(c, { parecidos: filas, por_correo });
});

/** Lo que se le enseña a quien va a crear un cliente que ya existe: lo justo
 *  para reconocerlo. Nunca `usuario_id` ni notas. */
export function resumenCliente(f: Record<string, unknown> | null): { id: string; nombre: string; correo: string | null; telefono: string | null; rfc: string | null; portal_activo: boolean } | null {
  if (!f) return null;
  return { id: String(f.id), nombre: String(f.nombre ?? ''), correo: (f.correo as string) ?? null, telefono: (f.telefono as string) ?? null, rfc: (f.rfc as string) ?? null, portal_activo: !!f.portal_activo };
}

/** 0.65.0 · El correo es de UN cliente (Mike, 4-oct: «en caso de querer
 *  generar un nuevo cliente con el email de otro que ya existe, avisar que
 *  ya existe un cliente, presentar su info y preguntar si es ese cliente
 *  (…) o si quieres crear uno nuevo con otro email»). Al crear o al cambiar
 *  el correo, si otro cliente ya lo tiene se contesta 409 `correo_en_uso`
 *  con el resumen de ése, para que la pantalla lo enseñe y pregunte. */
async function correoDeOtroCliente(c: Ctx, datos: Record<string, unknown>, salvo: string | null): Promise<Response | null> {
  const correo = normalizaCorreo(datos.correo);
  if (!correo) return null;
  const otro = await stub(c).clientePorCorreo(correo);
  if (!otro || (salvo && String(otro.id) === salvo)) return null;
  return err(c, 'correo_en_uso', 409, { motivo: 'ese correo ya es de otro cliente', cliente: resumenCliente(otro) });
}

/** 0.70.0 · Lo que de un pago le toca a un ítem (Mike, 6-oct: «a la hora de
 *  registrar un pago, se debe poder alocar cantidades a cada ítem»). Cuadra o
 *  no entra: el movimiento existe y es un INGRESO; el ítem existe y es del
 *  mismo proyecto que el movimiento; el monto es mayor que cero; y la suma
 *  de lo repartido de ese movimiento no pasa de su monto. `proyecto_id` lo
 *  pone esto con el del movimiento: ninguna app lo escribe. Al corregir
 *  (`salvo`), el renglón que se corrige no se cuenta dos veces. */
async function anticipoQueNoCuadra(c: Ctx, datos: Record<string, unknown>, salvo: string | null): Promise<Response | null> {
  const previo = salvo ? await stub(c).obtener('movimiento_items', salvo) : null;
  if (salvo && !previo) return err(c, 'no_encontrado', 404);
  const movimiento_id = String(datos.movimiento_id ?? previo?.movimiento_id ?? '');
  const item_id = String(datos.item_id ?? previo?.item_id ?? '');
  const monto = datos.monto === undefined ? Number(previo?.monto ?? 0) : Number(datos.monto);
  const errores: Record<string, string> = {};
  const mov = movimiento_id ? await stub(c).obtener('movimientos', movimiento_id) : null;
  if (!mov) errores.movimiento_id = 'Ese pago no existe.';
  else if (mov.tipo !== 'ingreso') errores.movimiento_id = 'El anticipo se reparte de un ingreso, no de un egreso.';
  const item = item_id ? await stub(c).obtener('items', item_id) : null;
  if (!item) errores.item_id = 'Ese ítem no existe.';
  else if (mov && String(item.proyecto_id ?? '') !== String(mov.proyecto_id ?? '')) errores.item_id = 'El ítem no es del proyecto de ese pago.';
  if (!Number.isInteger(monto) || monto <= 0) errores.monto = 'El monto son centavos enteros, mayor que cero.';
  if (mov && Number.isInteger(monto) && monto > 0) {
    const { filas } = await stub(c).listar('movimiento_items', { movimiento_id });
    const repartido = filas.filter((f) => String(f.id) !== salvo).reduce((s, f) => s + Number(f.monto || 0), 0);
    if (repartido + monto > Number(mov.monto)) {
      errores.monto = `Repartido ${repartido + monto} de ${mov.monto}: el pago no alcanza para eso.`;
    }
  }
  if (Object.keys(errores).length) return err(c, 'datos_invalidos', 400, { errores });
  datos.proyecto_id = mov!.proyecto_id ?? null;
  return null;
}

/** 0.73.0 · Una partida que nace de una fase del cronograma se edita y se
 *  quita en el cronograma de quell101, no aquí: si dash101 la cambiara, el
 *  siguiente guardado del cronograma la pisaría y nadie sabría cuál vale. */
async function partidaDelCronograma(c: Ctx, id: string): Promise<Response | null> {
  const fila = await stub(c).obtener('partidas', id);
  if (fila && fila.tarea_id) return err(c, 'del_cronograma', 409, { motivo: 'esta partida nace de una fase del cronograma de quell101: el costo, el responsable y la fecha se cambian ahí', tarea_id: fila.tarea_id, obra_id: fila.obra_id ?? null });
  return null;
}

/** 0.72.0 · Una parcialidad del plan de pagos (Mike, 6-oct, con botones:
 *  «plan de pagos por proyecto»). Lo que se revisa: que el proyecto exista,
 *  que la fecha sea un día de verdad, que el monto sean centavos enteros
 *  mayores que cero y que el concepto quepa. No se compara contra
 *  `precio_venta` a propósito: el plan puede capturarse antes de que haya
 *  ítems, y un plan que suma de más se ve en la pantalla, no se prohíbe. */
async function parcialidadQueNoCuadra(c: Ctx, datos: Record<string, unknown>, salvo: string | null): Promise<Response | null> {
  const previo = salvo ? await stub(c).obtener('plan_pagos', salvo) : null;
  if (salvo && !previo) return err(c, 'no_encontrado', 404);
  const proyecto_id = String(datos.proyecto_id ?? previo?.proyecto_id ?? '');
  const fecha = String(datos.fecha ?? previo?.fecha ?? '');
  const monto = datos.monto === undefined ? Number(previo?.monto ?? 0) : Number(datos.monto);
  const concepto = datos.concepto === undefined ? String(previo?.concepto ?? '') : String(datos.concepto ?? '');
  const errores: Record<string, string> = {};
  if (!proyecto_id || !(await stub(c).obtener('proyectos', proyecto_id))) errores.proyecto_id = 'Ese proyecto no existe.';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fecha);
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!m || !d || d.toISOString().slice(0, 10) !== fecha) errores.fecha = 'La fecha va como AAAA-MM-DD y tiene que ser un día de verdad.';
  if (!Number.isInteger(monto) || monto <= 0) errores.monto = 'El monto son centavos enteros, mayor que cero.';
  if (concepto.length > 80) errores.concepto = 'El concepto cabe en 80 letras.';
  if (Object.keys(errores).length) return err(c, 'datos_invalidos', 400, { errores });
  if (datos.concepto !== undefined) datos.concepto = concepto.trim();
  if (previo) datos.actualizado_at = new Date().toISOString();
  return null;
}

/** 0.66.0 · El cliente abre SU estado de cuenta general (Mike, 4-oct: «que
 *  cuando el cliente entre en Peek pueda ver estados de cuentas (general y de
 *  proyectos)»). Sólo el suyo: el id de la ruta tiene que ser el de su acceso.
 *  Para cualquier otro id sigue siendo de la empresa. */
const esSuPropioEstado = (c: Ctx) => {
  const quien = c.get('quien');
  return quien.clase === 'cliente' && String(quien.ref_id ?? '') === String(c.req.param('id'));
};

/** GET /orgs/:o/clientes/:id/estado-de-cuenta — qué se le vendió, qué pagó y
 *  qué debe. Global y por proyecto.
 *
 *  Mike, 20-sep: «necesito poder ver por cliente su estado de cuenta general.
 *  Saldo global, y por proyecto, y poder exportarlo en un PDF para enviar
 *  reportes».
 *
 *  No es `/peek`: aquél es lo que el cliente ve de sí mismo, y sus pagos
 *  salen de un JOIN contra proyectos —un anticipo suelto ahí no aparece—.
 *  Aquí todo sale de una sola lista de cobros y los totales se suman de ella,
 *  así el saldo global es por construcción la suma de lo que se enseña.
 *
 *  Lo abre quien es de la empresa. Un cliente no: él ve lo suyo por /peek,
 *  que recorta lo que enseña; esto trae la cuenta completa. */
rutas.get('/:o/clientes/:id/estado-de-cuenta', async (c) => {
  const propio = esSuPropioEstado(c);
  if (!propio) {
    const permiso = puedeLeer(c, 'clientes');
    if (permiso) return permiso;
    if (c.get('quien').clase !== 'miembro') {
      return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta completo es de la empresa; un cliente abre el suyo por peek101' });
    }
  }
  const r = await stub(c).estadoDeCuenta(c.req.param('id'));
  if (!r) return err(c, 'no_encontrado', 404, { que: 'cliente', id: c.req.param('id') });
  return ok(c, r);
});

/** GET /orgs/:o/clientes/:id/estado.xlsx — el estado de cuenta completo del
 *  cliente, en Excel (0.60.0).
 *
 *  Mike, 1-oct: «debo poder exportar su estado de cuenta general y por
 *  proyecto». El de cada proyecto ya existe (`/proyectos/:id/estado.xlsx`);
 *  éste es el general: una hoja con el saldo de cada proyecto y otra con
 *  todos los cobros del cliente, los de sus proyectos y los que trajeron su
 *  nombre sin proyecto. Los números son los mismos de `estado-de-cuenta`,
 *  porque salen de la misma función; en PESOS y como NÚMERO, por lo mismo
 *  que el de proyecto. */
rutas.get('/:o/clientes/:id/estado.xlsx', async (c) => {
  const propio = esSuPropioEstado(c);
  if (!propio) {
    const permiso = puedeLeer(c, 'clientes');
    if (permiso) return permiso;
    if (c.get('quien').clase !== 'miembro') {
      return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta completo es de la empresa; un cliente abre el suyo por peek101' });
    }
  }
  const r = await stub(c).estadoDeCuenta(c.req.param('id'));
  if (!r) return err(c, 'no_encontrado', 404, { que: 'cliente', id: c.req.param('id') });

  const pesos = (centavos: unknown) => Math.round(Number(centavos ?? 0)) / 100;
  const dia = new Date().toISOString().slice(0, 10);
  const nombres = new Map((r.proyectos as Array<Record<string, unknown>>).map((p) => [String(p.id), String(p.nombre ?? '')]));
  const encabezado: Celda[][] = [
    ['Estado de cuenta'],
    ['Cliente', String(r.cliente.nombre ?? '')],
    ['RFC', String(r.cliente.rfc ?? '')],
    ['Generado el', dia],
    [],
  ];
  const t = r.totales;
  const cobros = [
    ...(r.proyectos as Array<Record<string, unknown>>).flatMap((p) => (p.pagos as Array<Record<string, unknown>>)),
    ...(r.otros_pagos as Array<Record<string, unknown>>),
  ].sort((a, b) => String(a.fecha ?? '').localeCompare(String(b.fecha ?? '')));

  type P = Record<string, unknown>;
  const saldoDe = (p: P): Celda => (p.precio_por_cargar ? 'Precio por cargar' : pesos(p.saldo));
  /* 0.105.0 · Lo cotizado de cada proyecto, concepto por concepto y
   * agrupado por cotización (Mike, 18-nov-2026: «un estado de cuenta por
   * cliente (incluyendo todos sus proyectos (cotización y pagos) global»). */
  const cotizado: Celda[][] = [];
  for (const p of r.proyectos as P[]) {
    cotizado.push([String(p.nombre ?? '')]);
    const grupos = (p.grupos as Array<{ cotizacion_id: string | null; folio: string | null; nombre: string; numero: number | null; importe: number; conceptos: P[] }>) ?? [];
    if (!grupos.length) cotizado.push(['', 'Precio por cargar']);
    for (const g of grupos) {
      cotizado.push(['', g.cotizacion_id ? `Cotización ${g.numero}${g.folio ? ' · ' + g.folio : ''}${g.nombre ? ' · ' + g.nombre : ''}` : g.nombre]);
      for (const co of g.conceptos) cotizado.push(['', String(co.nombre ?? ''), String(co.descripcion ?? ''), Number(co.cantidad ?? 1), pesos(co.precio_unitario), pesos(co.monto)]);
    }
    if (grupos.length) cotizado.push(['', '', '', '', 'Precio (sin IVA)', pesos(p.subtotal)]);
    cotizado.push([]);
  }

  const libro = xlsx([
    {
      nombre: 'Por proyecto',
      filas: [
        ...encabezado,
        /* 0.107.0 · todo SIN IVA (Mike, 18-nov-2026); el IVA cobrado aparte. */
        ['Proyecto', 'Estado', 'Desde', 'Precio (sin IVA)', 'Cobrado (sin IVA)', 'Saldo (sin IVA)', 'IVA cobrado'],
        ...(r.proyectos as P[]).map((p): Celda[] => [
          String(p.nombre ?? ''), String(p.estado ?? ''), String(p.fecha_inicio ?? ''),
          p.precio_por_cargar ? 'Precio por cargar' : pesos(p.total), pesos(p.cobrado), saldoDe(p), pesos(p.iva_cobrado),
        ]),
        ...(t.sin_proyecto ? [['Cobros sin proyecto', '', '', 0, pesos(t.sin_proyecto), -pesos(t.sin_proyecto)] as Celda[]] : []),
        [],
        ['', '', '', 'Total cotizado (sin IVA)', pesos(t.total)],
        ['', '', '', 'Cobrado (sin IVA)', pesos(t.cobrado)],
        ['', '', '', 'Saldo (sin IVA)', pesos(t.saldo)],
        ['', '', '', 'IVA cobrado, aparte', pesos(t.iva_cobrado)],
        ...(t.por_cargar ? [['', '', '', 'Proyectos con precio por cargar', t.por_cargar] as Celda[]] : []),
      ],
    },
    {
      nombre: 'Cotizado',
      filas: [
        ...encabezado,
        ['Proyecto', 'Producto', 'Descripción', 'Cantidad', 'Precio unitario', 'Importe'],
        ...cotizado,
      ],
    },
    {
      nombre: 'Cobros',
      filas: [
        ...encabezado,
        ['Fecha', 'Proyecto', 'Concepto', 'Cuenta', 'Facturado', 'Sin IVA', 'IVA', 'Monto (banco)'],
        ...cobros.map((m): Celda[] => [
          String(m.fecha ?? ''), nombres.get(String(m.proyecto_id ?? '')) ?? '', String(m.descripcion ?? ''),
          String(m.cuenta_nombre ?? ''), m.facturado ? 'sí' : 'no', pesos(m.sin_iva), pesos(m.iva), pesos(m.monto),
        ]),
        [],
        ['', '', '', '', 'Cobrado', pesos(t.cobrado), pesos(t.iva_cobrado)],
        ['', '', '', '', 'Saldo (sin IVA)', pesos(t.saldo)],
      ],
    },
  ]);

  const limpio = String(r.cliente.nombre ?? 'cliente')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'cliente';

  return new Response(libro as unknown as BodyInit, {
    headers: {
      'content-type': TIPO_XLSX,
      'content-disposition': `attachment; filename="estado-${limpio}-${dia}.xlsx"`,
      'cache-control': 'no-store',
    },
  });
});

/** GET /orgs/:o/accionistas/de-roster — quién hay en roster101, para darlo
 *  de alta como accionista sin teclearlo otra vez (0.60.0).
 *
 *  Va ANTES de `/:o/:tabla/:id`, que si no se lo come como «el accionista
 *  con id de-roster». Lo lee quien lee accionistas: es la misma pantalla. */
rutas.get('/:o/accionistas/de-roster', async (c) => {
  const permiso = puedeLeer(c, 'accionistas');
  if (permiso) return permiso;
  return ok(c, { personas: await stub(c).accionistasDeRoster() });
});

/** POST /orgs/:o/clientes/:id/fusionar {se_va_id} — los dos son el mismo.
 *
 *  `:id` es el que se queda; `se_va_id` desaparece y le deja todo: proyectos,
 *  ítems, cotizaciones, movimientos, y los datos que al que se queda le
 *  falten. Es irreversible, así que la hace quien dirige la empresa. */
rutas.post('/:o/clientes/:id/fusionar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || (quien.rol !== 'owner' && quien.rol !== 'admin')) {
    return err(c, 'sin_permiso', 403, { motivo: 'fusionar dos clientes no se puede deshacer: lo hacen el dueño y la administración' });
  }
  const b = await c.req.json<{ se_va_id?: string }>().catch(() => ({}) as { se_va_id?: string });
  if (!b.se_va_id) return err(c, 'datos_invalidos', 400, { falta: 'se_va_id' });
  const r = await stub(c).fusionarClientes(c.req.param('id'), b.se_va_id);
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 400, r.detalle);
  /* 0.64.3 · Si el que se va tenía acceso al portal, el acceso (base maestra)
   * sigue al que se queda: fusionar no deja al cliente sin poder entrar a
   * peek101. El DO no puede tocar la maestra; se hace aquí. */
  const portal = await accesoDe(c.env, c.get('org_id'), 'cliente', b.se_va_id);
  if (portal) await ponerAcceso(c.env, { usuario_id: portal.usuario_id, org_id: c.get('org_id'), tipo: 'cliente', ref_id: c.req.param('id') });
  return ok(c, { cliente: r.cliente, movidos: r.movidos });
});

/** POST /orgs/:o/proyectos/:id/fusionar {se_va_id, seco?} — los dos son el mismo proyecto (0.52.0).
 *
 *  Mike, 29-sep: «No puedo fusionar el proyecto, solo el cliente. Y quiero
 *  fusionar proyectos.» `:id` es el que se queda; `se_va_id` desaparece y le
 *  deja ítems, partidas, dinero, órdenes, cotizaciones, archivos y su obra
 *  de quell si el que se queda no tenía. Con `seco` sólo cuenta. Como con
 *  los clientes, no se deshace: la hacen el dueño y la administración. */
rutas.post('/:o/proyectos/:id/fusionar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || (quien.rol !== 'owner' && quien.rol !== 'admin')) {
    return err(c, 'sin_permiso', 403, { motivo: 'fusionar dos proyectos no se puede deshacer: lo hacen el dueño y la administración' });
  }
  const b = await c.req.json<{ se_va_id?: string; seco?: boolean }>().catch(() => ({}) as { se_va_id?: string; seco?: boolean });
  if (!b.se_va_id) return err(c, 'datos_invalidos', 400, { falta: 'se_va_id' });
  const r = await stub(c).fusionarProyectos(c.req.param('id'), b.se_va_id, b.seco === true);
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 400, r.detalle);
  return ok(c, r);
});

/** POST /orgs/:o/clientes/:id/borrar {modo?} y POST /orgs/:o/proyectos/:id/borrar {modo?} (0.51.0)
 *
 *  Mike, 29-sep: «no puedo borrar clientes de quote101». Borrar CON TODO lo
 *  suyo, o decir por qué no: 409 `tiene_dinero` (hay movimientos) o 409
 *  `tiene_historia` (ítems con avances, archivos o compromisos). Con
 *  `modo: 'seco'` sólo cuenta. Lo abre cualquiera de la empresa, como el
 *  DELETE de siempre; lo que cambia es que éste sí se lleva lo que cuelga y
 *  explica cuando no puede. Al borrar un cliente se le quita el acceso al
 *  portal, si lo tenía. */
async function borrarConTodo(c: Ctx, que: 'cliente' | 'proyecto') {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403);
  const b = await c.req.json<{ modo?: string }>().catch(() => ({}) as { modo?: string });
  const modo = b.modo === 'seco' ? 'seco' : 'borrar';
  const id = c.req.param('id')!;
  const r = que === 'cliente' ? await stub(c).borrarClienteConTodo(id, modo) : await stub(c).borrarProyectoConTodo(id, modo);
  if ('error' in r) {
    const estado = r.error === 'no_encontrado' ? 404 : r.error === 'tiene_dinero' || r.error === 'tiene_historia' ? 409 : 400;
    return err(c, r.error, estado, r.detalle);
  }
  if (que === 'cliente' && modo === 'borrar') {
    await c.env.MASTER.prepare(`DELETE FROM accesos WHERE org_id = ? AND tipo = 'cliente' AND ref_id = ?`).bind(c.get('org_id'), id).run();
  }
  return ok(c, r);
}
rutas.post('/:o/clientes/:id/borrar', (c) => borrarConTodo(c, 'cliente'));
rutas.post('/:o/proyectos/:id/borrar', (c) => borrarConTodo(c, 'proyecto'));

/* ─────────────── agregar al alcance y sacar del alcance (§106 → 0.64.0) ───────────────
 *
 * Mike, 20-sep: «se debe poder cancelar algún ítem ya sea desde quell o
 * desde dash, y se refleja en los 2». Mike, 2-oct: ya no hay «cancelado»; un
 * ítem está en alcance o fuera, y la historia va en la bitácora.
 *
 * Las rutas las abren dash101 y quell101 por igual —es el mismo ítem en la
 * misma base—, y el permiso se revisa por campo, contra `estado`, que es lo
 * que de verdad se está cambiando.
 */

/** Quién mueve el alcance, para la bitácora: app, usuario y su correo. */
const quienMueve = (c: Ctx) => ({ app: c.get('app'), usuario_id: c.get('quien').usuario_id, correo: c.get('sesion')?.correo ?? null });

/** POST /orgs/:o/items/:id/aprobar — se agrega al alcance y desde ahí suma
 *  en el proyecto. */
rutas.post('/:o/items/:id/aprobar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'agregar un ítem al alcance lo hace quien es de la empresa' });
  const veredicto = revisarEscritura('items', c.get('app'), ['estado']);
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);
  const r = await stub(c).aprobarItem(c.req.param('id'), quienMueve(c));
  if ('error' in r) return err(c, r.error, 404, r.detalle);
  return ok(c, { item: r.item, era: r.era, alcance: 'dentro' });
});

/** POST /orgs/:o/items/:id/sacar {motivo?} — se saca del alcance. Contesta
 *  `alcance: 'fuera'`, que es lo único que puede quedar. `/cancelar` es el
 *  mismo camino con el nombre de antes: se queda para quien ya lo llama. */
async function sacarDelAlcance(c: Ctx) {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'sacar un ítem del alcance lo hace quien es de la empresa' });
  const veredicto = revisarEscritura('items', c.get('app'), ['estado']);
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);
  const b = await c.req.json<{ motivo?: string }>().catch(() => ({}) as { motivo?: string });
  const r = await stub(c).cancelarItem(c.req.param('id')!, { motivo: b.motivo }, quienMueve(c));
  if ('error' in r) return err(c, r.error, 404, r.detalle);
  return ok(c, { item: r.item, alcance: r.alcance });
}
rutas.post('/:o/items/:id/sacar', sacarDelAlcance);
rutas.post('/:o/items/:id/cancelar', sacarDelAlcance);

/** GET /orgs/:o/items/:id/alcance — en qué está y su bitácora: cada entrada
 *  y salida con fecha, quién, desde qué app y por qué. */
rutas.get('/:o/items/:id/alcance', async (c) => {
  const permiso = puedeLeer(c, 'items');
  if (permiso) return permiso;
  const r = await stub(c).bitacoraAlcance(c.req.param('id'));
  if ('error' in r) return err(c, r.error, 404, r.detalle);
  return ok(c, { item_id: r.item.id, alcance: r.item.alcance, movimientos: r.movimientos });
});

/* ─────────────── varios ítems iguales, un solo concepto (§98) ───────────────
 *
 * Mike, 20-sep: «necesito poder agrupar varios ítems en un solo concepto.
 * Son varias puertas iguales en diferente ubicación —quell las ubica en plano
 * y cada una tiene su seguimiento— pero el producto es el mismo y no tiene
 * caso tener 21 ítems idénticos enlistados en dash».
 *
 * Dos rutas y el mismo reparto de siempre: una PROPONE y no toca nada, la
 * otra aplica lo que alguien escogió. Las piezas del plano no se tocan: las
 * 21 puertas siguen siendo 21 en quell101, con su ubicación y su bitácora;
 * lo que se junta es el renglón que se cobra.
 */

/** GET /orgs/:o/proyectos/:id/agrupables — qué renglones son el mismo
 *  producto capturado varias veces. Propone; no junta. */
rutas.get('/:o/proyectos/:id/agrupables', async (c) => {
  const permiso = puedeLeer(c, 'items');
  if (permiso) return permiso;
  const r = await stub(c).gruposDeItems(c.req.param('id'));
  if ('error' in r) return err(c, r.error, 404, r.detalle);
  return ok(c, { proyecto: r.proyecto, grupos: r.grupos });
});

/** POST /orgs/:o/proyectos/:id/agrupar {items[], nombre?, codigo?, precio?} —
 *  que sean el mismo producto del catálogo.
 *
 *  ANTES esto FUSIONABA: los renglones que se iban se borraban y no había
 *  vuelta atrás. Ya no. Mike, 20-sep: «debe poder moverse de grupo de
 *  producto un ítem ya agrupado», y un renglón borrado no se puede mover.
 *  Escogió con botones que el grupo de producto reemplace a la fusión.
 *
 *  Ahora escribe un producto y le apunta las piezas. Cada pieza sigue
 *  existiendo, con su código de obra, su lugar en el plano y su bitácora;
 *  lo que se comparte es el modelo y su precio. Se deshace sacando la pieza
 *  del grupo, que es lo que antes no se podía.
 *
 *  Como ya no destruye nada, deja de estar reservado a quien dirige la
 *  empresa: lo hace cualquier miembro, igual que capturar un ítem.
 *
 *  Con `producto_id` las piezas entran a un modelo QUE YA EXISTE en vez de
 *  escribir uno nuevo, y adoptan su precio. Mike, 20-sep: «donde dice
 *  nombre del modelo debería poderse hacer uno nuevo, o seleccionar agregar
 *  a alguno ya existente. Al asignarlo a un producto existente, adopta en
 *  automático el precio del producto al que se agrupa». En ese camino el
 *  `nombre` y el `precio` del cuerpo se ignoran: el modelo ya tiene los
 *  suyos, y cambiárselos desde aquí movería el importe de piezas de OTRAS
 *  obras sin que nadie lo pidiera.
 *
 *  El precio de venta del proyecto SÍ se puede mover, porque las piezas
 *  heredan el precio del producto. Por eso devuelve el antes y el después:
 *  la pantalla lo enseña y quien agrupó ve lo que hizo. */
rutas.post('/:o/proyectos/:id/agrupar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'agrupar ítems lo hace quien es de la empresa' });
  type Cuerpo = { items?: string[]; nombre?: string; codigo?: string; precio?: number; producto_id?: string };
  const b = await c.req.json<Cuerpo>().catch(() => ({}) as Cuerpo);
  if (!Array.isArray(b.items)) return err(c, 'datos_invalidos', 400, { motivo: '`items` es la lista de ids que son el mismo producto' });
  const r = await stub(c).agruparItems(
    c.req.param('id'),
    { items: b.items, nombre: b.nombre, codigo: b.codigo, precio: b.precio, producto_id: b.producto_id },
    { usuario_id: quien.usuario_id },
  );
  if ('error' in r) {
    return err(c, r.error, r.error === 'no_encontrado' ? 404 : r.error === 'datos_invalidos' ? 400 : r.error === 'sin_permiso' ? 403 : 409, r.detalle);
  }
  return ok(c, { producto: r.producto, items: r.items, nuevo: r.nuevo, venta_antes: r.venta_antes, venta_despues: r.venta_despues });
});

/* ────────── el producto de cada ítem: escogerlo y cambiarlo (§111) ──────────
 *
 * Mike, 20-sep: «todos los ítems, aparte del tipo de ítem, deberían tener un
 * dropdown para seleccionar qué producto es, o nuevo si el ítem es su mismo
 * producto único. A lo mejor un ítem pasó de ser modelo A a modelo B y sólo
 * se cambia de grupo. El dropdown debe tener 1) los ítems que son únicos en
 * el proyecto 2) los productos que ya tienen varios ítems agrupados».
 */

/** GET /orgs/:o/proyectos/:id/productos — lo que va en ese dropdown: los
 *  productos que ya se usan en la obra y los ítems que todavía son su
 *  propio producto único. No toca nada. */
rutas.get('/:o/proyectos/:id/productos', async (c) => {
  const permiso = puedeLeer(c, 'items');
  if (permiso) return permiso;
  const r = await stub(c).productosDelProyecto(c.req.param('id'));
  if ('error' in r) return err(c, r.error, 404, r.detalle);
  return ok(c, { proyecto: r.proyecto, productos: r.productos, unicos: r.unicos });
});

/** POST /orgs/:o/items/:id/producto {producto_id|desde_item|solo} — cambiar
 *  de grupo.
 *
 *  Al entrar a un producto, el ítem HEREDA SU PRECIO: Mike lo pidió con
 *  todas sus letras, «el ítem adquiere en automático ese costo». Eso mueve
 *  el precio de venta del proyecto, así que la respuesta trae el antes y el
 *  después para que la pantalla lo diga y nadie se entere por el total del
 *  mes. Al salirse (`solo`) el precio NO se le quita: la pieza se queda con
 *  el que ya tenía. */
rutas.post('/:o/items/:id/producto', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'cambiar un ítem de producto lo hace quien es de la empresa' });
  type Cuerpo = { producto_id?: string; desde_item?: string; solo?: boolean };
  const b = await c.req.json<Cuerpo>().catch(() => ({}) as Cuerpo);
  const r = await stub(c).asignarProducto(
    c.req.param('id'),
    { producto_id: b.producto_id, desde_item: b.desde_item, solo: b.solo },
    { usuario_id: quien.usuario_id },
  );
  if ('error' in r) {
    return err(c, r.error, r.error === 'no_encontrado' ? 404 : r.error === 'datos_invalidos' ? 400 : r.error === 'sin_permiso' ? 403 : 409, r.detalle);
  }
  return ok(c, { item: r.item, producto: r.producto, venta_antes: r.venta_antes, venta_despues: r.venta_despues });
});

/* ────────── separar: deshacer el grupo, y rescatar lo fusionado ──────────
 *
 * Mike, 20-sep, con HOLCIM enfrente: «ya se hizo un desastre con todos los
 * cambios y ahora no puedo separar los ítems para agruparlos en otro
 * producto. O mejor sepárame todos los ítems de puertas otra vez».
 *
 * Dos cosas distintas se ven igual desde la pantalla: un ítem metido en un
 * producto —sacarlo de uno en uno son 29 clics— y un renglón que viene de la
 * FUSIÓN del contrato 0.30.0, que borraba los renglones que absorbía y por
 * eso no se puede partir. Estas dos rutas atienden las dos.
 *
 * El dinero no se mueve: lo que se le resta al que sobrevivió es lo que se
 * les pone a los reconstruidos. Si no cuadra, no se escribe nada.
 */

/** POST /orgs/:o/items/:id/separar — sacar UN ítem de su producto y, si es
 *  un renglón fusionado, devolver los renglones que se tragó. */
rutas.post('/:o/items/:id/separar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'separar un ítem lo hace quien es de la empresa' });
  const r = await stub(c).separarItem(c.req.param('id'), { usuario_id: quien.usuario_id });
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 409, r.detalle);
  return ok(c, {
    item: r.item, salio_de: r.salio_de, reconstruidos: r.reconstruidos,
    piezas_repartidas: r.piezas_repartidas, venta_antes: r.venta_antes, venta_despues: r.venta_despues,
  });
});

/** POST /orgs/:o/proyectos/:id/separar {producto_id} — separar TODAS las
 *  piezas de un producto de una obra, de un golpe.
 *
 *  Va en un solo envío por lo mismo que acomodar: 29 llamadas donde la
 *  número 12 puede fallar dejan la lista a medio separar. */
rutas.post('/:o/proyectos/:id/separar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'separar los ítems lo hace quien es de la empresa' });
  const b = await c.req.json<{ producto_id?: string }>().catch(() => ({}) as { producto_id?: string });
  if (!b.producto_id) return err(c, 'datos_invalidos', 400, { falta: 'producto_id' });
  const r = await stub(c).separarProducto(c.req.param('id'), b.producto_id, { usuario_id: quien.usuario_id });
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 409, r.detalle);
  return ok(c, {
    separados: r.separados, reconstruidos: r.reconstruidos, piezas_repartidas: r.piezas_repartidas,
    venta_antes: r.venta_antes, venta_despues: r.venta_despues,
  });
});

/** GET /orgs/:o/proyectos/:id/estado — el estado de cuenta de una obra.
 *
 *  Mike, 21-sep: «necesito poder exportar un estado de cuenta en pdf y un
 *  excel con lo siguiente de cada proyecto: saldo general, lista de
 *  productos en proyecto, subtotal, IVA y total de proyecto completo,
 *  movimientos de proyecto (pagos), fecha del día que se genera el status.
 *  Creo que esto es lo mismo que el cliente podría descargar desde peek101».
 *
 *  UNA SOLA RUTA para los dos, y ésta es la segunda excepción a «un cliente
 *  sólo abre /peek», con la misma razón que la primera: lo que ve está
 *  recortado EN EL SERVIDOR y probado. El cliente sólo abre el estado de SU
 *  proyecto —se compara contra la sesión, no contra lo que diga la
 *  dirección— y el documento no trae un solo egreso, así que lo que le pagas
 *  a tus proveedores no viaja.
 *
 *  Que sea una y no dos es el punto: el día que los totales de la empresa y
 *  los del cliente se calculen en dos lugares, el que va a notar que no
 *  cuadran es el cliente. */
/** GET /orgs/:o/pagos-pendientes[?proyecto_id=] — 0.105.0 · lo que se les
 *  debe a contratistas y proveedores, por proyecto (Mike, 18-nov-2026: «poner
 *  en dash los pagos pendientes de cada proyecto a cada contratista»). Son
 *  costos: los ve quien ve las partidas. */
/** GET /orgs/:o/proveedores/saldos — 0.116.0 · lo que se le debe a cada
 *  proveedor (acordado − pagado de sus proyectos), para la lista. Costos. */
rutas.get('/:o/proveedores/saldos', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || !quien.ve_costos) return err(c, 'sin_permiso', 403, { motivo: 'lo que se les debe a los proveedores son costos: solo owner, admin y socio' });
  return ok(c, { saldos: await stub(c).saldosDeProveedores() });
});

/** GET /orgs/:o/proveedores/:id/estado-de-cuenta — 0.116.0 · por proyecto,
 *  sus cuentas por pagar (partidas) y los pagos que se le han hecho. Mike,
 *  21-nov-2026: «similar a la de proyectos (…) solo que aquí es de
 *  proveedores y proyectos y los conceptos son cuentas por pagar». */
rutas.get('/:o/proveedores/:id/estado-de-cuenta', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || !quien.ve_costos) return err(c, 'sin_permiso', 403, { motivo: 'lo que se le debe a un proveedor son costos: solo owner, admin y socio' });
  const r = await stub(c).estadoDeCuentaProveedor(c.req.param('id'));
  if (!r) return err(c, 'no_encontrado', 404, { que: 'proveedor', id: c.req.param('id') });
  return ok(c, r);
});

rutas.get('/:o/pagos-pendientes', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || !quien.ve_costos) return err(c, 'sin_permiso', 403, { motivo: 'lo que se les debe a los contratistas son costos: solo owner, admin y socio' });
  return ok(c, await stub(c).pagosPendientes(c.req.query('proyecto_id') || null));
});

/* ────────── los conceptos de cobro: importar de quote101 (0.105.0) ──────────
 *
 * Mike, 18-nov-2026, con botones: «Conceptos de cobro con opción a importar
 * de las cotizaciones del proyecto de quote» y «Un concepto por renglón. Si
 * se importa una segunda cotización del mismo proyecto, se debe ver que es
 * una segunda cotización pero suma». Lo hace dash101, quien es de la empresa
 * y ve dinero; los conceptos sueltos van por el CRUD genérico `/conceptos`. */
function puedeCargarConceptos(c: Ctx) {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro' || !quien.ve_dinero) return err(c, 'sin_permiso', 403, { motivo: 'los conceptos de cobro los carga quien es de la empresa y ve dinero' });
  if (c.get('app') !== 'dash101') return err(c, 'sin_permiso', 403, { motivo: 'los conceptos de cobro se cargan desde dash101', app: c.get('app') });
  return null;
}

/** GET /orgs/:o/proyectos/:id/conceptos/cotizaciones — las cotizaciones del
 *  proyecto, cuánto suman y si ya se importaron. No toca nada. */
rutas.get('/:o/proyectos/:id/conceptos/cotizaciones', async (c) => {
  const no = puedeCargarConceptos(c); if (no) return no;
  const r = await stub(c).cotizacionesParaConceptos(c.req.param('id')!);
  if (!r) return err(c, 'no_encontrado', 404, { que: 'proyecto', id: c.req.param('id') });
  return ok(c, { cotizaciones: r });
});

/** POST /orgs/:o/proyectos/:id/conceptos/importar {cotizacion_id, reemplazar?}
 *  — un concepto por renglón, con el folio de la cotización. */
rutas.post('/:o/proyectos/:id/conceptos/importar', async (c) => {
  const no = puedeCargarConceptos(c); if (no) return no;
  const b = await c.req.json<{ cotizacion_id?: string; reemplazar?: boolean }>().catch(() => ({}) as { cotizacion_id?: string; reemplazar?: boolean });
  if (!b.cotizacion_id) return err(c, 'datos_invalidos', 400, { falta: ['cotizacion_id'] });
  const quien = c.get('quien');
  const r = await stub(c).importarConceptos({
    proyecto_id: c.req.param('id')!, cotizacion_id: String(b.cotizacion_id), reemplazar: b.reemplazar === true,
    app: c.get('app'), usuario_id: quien.usuario_id,
  });
  if (!r.ok) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 409, r.detalle);
  return ok(c, { fuente: r.fuente, conceptos: r.conceptos, reemplazados: r.reemplazados, proyecto: podar(quien, 'proyectos', r.proyecto) }, 201);
});

/* ────────── la hoja del presupuesto (0.106.0) ──────────
 *
 * Mike, 18-nov-2026, con botones: «Hoja dentro de dash». Los renglones se
 * revisan aquí, todos antes de tocar nada: un renglón malo regresa 400 con su
 * número y la hoja no se guarda a medias. */
const TOPE_RENGLONES = 500;
export function renglonesQueNoCuadran(lista: unknown, conId: boolean): Record<string, unknown> | null {
  if (!Array.isArray(lista)) return { campo: 'renglones', regla: 'una lista' };
  if (lista.length > TOPE_RENGLONES) return { campo: 'renglones', regla: `a lo más ${TOPE_RENGLONES} renglones`, recibidos: lista.length };
  for (const [i, r] of lista.entries()) {
    const n = i + 1;
    if (!r || typeof r !== 'object') return { renglon: n, regla: 'cada renglón es {nombre?, descripcion, cantidad, precio_unitario}' };
    const x = r as Record<string, unknown>;
    // 0.108.0 · producto aparte; al menos uno de los dos dice qué se cobra.
    if (x.nombre !== undefined && x.nombre !== null && typeof x.nombre !== 'string') return { renglon: n, campo: 'nombre', regla: 'texto' };
    if (typeof x.nombre === 'string' && x.nombre.trim().length > 200) return { renglon: n, campo: 'nombre', regla: 'a lo más 200 letras' };
    if (x.seccion !== undefined && x.seccion !== null && (typeof x.seccion !== 'string' || x.seccion.trim().length > 60)) return { renglon: n, campo: 'seccion', regla: 'texto de a lo más 60 letras' };
    if (x.cotizacion_id !== undefined && x.cotizacion_id !== null && typeof x.cotizacion_id !== 'string') return { renglon: n, campo: 'cotizacion_id', regla: 'texto o nada' };
    if (x.descripcion === undefined || x.descripcion === null) x.descripcion = '';
    if (typeof x.descripcion !== 'string') return { renglon: n, campo: 'descripcion', regla: 'texto' };
    if (!x.descripcion.trim() && !String(x.nombre ?? '').trim()) return { renglon: n, campo: 'descripcion', regla: 'qué se cobra: producto o descripción, no vacíos los dos' };
    if (x.descripcion.trim().length > 2000) return { renglon: n, campo: 'descripcion', regla: 'a lo más 2000 letras' };
    const cant = Number(x.cantidad);
    if (typeof x.cantidad !== 'number' || !Number.isFinite(cant) || cant <= 0) return { renglon: n, campo: 'cantidad', recibido: x.cantidad, regla: 'número mayor que cero' };
    if (typeof x.precio_unitario !== 'number' || !Number.isSafeInteger(x.precio_unitario)) return { renglon: n, campo: 'precio_unitario', recibido: x.precio_unitario, regla: 'centavos, entero' };
    if (conId && x.id != null && typeof x.id !== 'string') return { renglon: n, campo: 'id', regla: 'texto o nada' };
    if (!conId && x.id !== undefined) return { renglon: n, campo: 'id', regla: 'una plantilla no lleva ids' };
  }
  return null;
}

/** PUT /orgs/:o/proyectos/:id/conceptos {renglones: [{id?, descripcion,
 *  cantidad, precio_unitario}]} — la hoja completa, en su orden. Los que no
 *  vienen se quitan. Contesta los conceptos como quedaron y el proyecto. */
rutas.put('/:o/proyectos/:id/conceptos', async (c) => {
  const no = puedeCargarConceptos(c); if (no) return no;
  const b = await c.req.json<{ renglones?: unknown }>().catch(() => ({}) as { renglones?: unknown });
  const mal = renglonesQueNoCuadran(b.renglones, true);
  if (mal) return err(c, 'datos_invalidos', 400, mal);
  const renglones = (b.renglones as Array<Record<string, any>>).map((r) => ({
    id: r.id ?? null, nombre: r.nombre === undefined || r.nombre === null ? undefined : String(r.nombre).trim(),
    seccion: r.seccion === undefined || r.seccion === null ? undefined : String(r.seccion).trim(),
    cotizacion_id: r.cotizacion_id === undefined ? undefined : r.cotizacion_id === null || r.cotizacion_id === '' ? null : String(r.cotizacion_id), descripcion: String(r.descripcion ?? '').trim(), cantidad: Number(r.cantidad), precio_unitario: Number(r.precio_unitario),
  }));
  const quien = c.get('quien');
  const r = await stub(c).guardarHojaDeConceptos({ proyecto_id: c.req.param('id')!, renglones, app: c.get('app') });
  if (!r.ok) return err(c, r.error, r.error === 'no_encontrado' ? 404 : r.error === 'otro_proyecto' ? 409 : 400, r.detalle);
  return ok(c, { conceptos: r.conceptos, creados: r.creados, cambiados: r.cambiados, quitados: r.quitados, proyecto: podar(quien, 'proyectos', r.proyecto) });
});

/** 0.106.0 · Una plantilla: nombre no vacío y renglones que cuadren. */
function plantillaQueNoCuadra(c: Ctx, datos: Record<string, unknown>) {
  if (datos.nombre !== undefined && !String(datos.nombre ?? '').trim()) return err(c, 'datos_invalidos', 400, { falta: ['nombre'] });
  if (datos.renglones !== undefined) {
    const mal = renglonesQueNoCuadran(datos.renglones, false);
    if (mal) return err(c, 'datos_invalidos', 400, mal);
  }
  return null;
}

rutas.get('/:o/proyectos/:id/estado', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'personal') return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
  const r = await stub(c).estadoDelProyecto(c.req.param('id'));
  if (!r) return err(c, 'no_encontrado', 404, { que: 'proyecto', id: c.req.param('id') });
  if (quien.clase === 'cliente' && String(r.proyecto.cliente_id ?? '') !== String(quien.ref_id ?? '')) {
    return err(c, 'sin_permiso', 403, { motivo: 'ese proyecto no es suyo' });
  }
  return ok(c, r);
});

/** GET /orgs/:o/proyectos/:id/estado.xlsx — el mismo estado de cuenta, en
 *  Excel.
 *
 *  Lo arma la API y no cada pantalla por la misma razón que los totales: el
 *  archivo lo bajan dash101 y peek101, y dos armadores es la manera segura
 *  de que un día no digan lo mismo. Además peek101 no tiene empaquetador:
 *  una copia allá sería una copia de verdad.
 *
 *  DOS HOJAS, no una: los ítems y los pagos son dos tablas, y pegadas en un
 *  CSV con renglones en blanco en medio es donde Excel empieza a adivinar
 *  tipos y las fechas se vuelven números.
 *
 *  Los importes van en PESOS y como NÚMERO. Un «$1,234.00» es texto para
 *  Excel: la suma da cero y quien lo abra va a creer que no le deben nada.
 *  El formato lo pone quien lo abre; el dato lo ponemos nosotros. */
rutas.get('/:o/proyectos/:id/estado.xlsx', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'personal') return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
  const r = await stub(c).estadoDelProyecto(c.req.param('id'));
  if (!r) return err(c, 'no_encontrado', 404, { que: 'proyecto', id: c.req.param('id') });
  if (quien.clase === 'cliente' && String(r.proyecto.cliente_id ?? '') !== String(quien.ref_id ?? '')) {
    return err(c, 'sin_permiso', 403, { motivo: 'ese proyecto no es suyo' });
  }

  const pesos = (centavos: unknown) => Math.round(Number(centavos ?? 0)) / 100;
  const dia = String(r.generado_at).slice(0, 10);
  const encabezado: Celda[][] = [
    ['Estado de cuenta'],
    ['Proyecto', String(r.proyecto.nombre ?? '')],
    ['Cliente', String(r.cliente?.nombre ?? '')],
    ['Generado el', dia],
    [],
  ];
  const t = r.totales;

  /* 0.105.0 · Los conceptos de cobro, agrupados por cotización (Mike,
   * 18-nov-2026: «se debe ver que es una segunda cotización pero suma»).
   * Con el precio por cargar no hay saldo: se dice con letras. */
  const saldo: Celda = t.precio_por_cargar || t.saldo === null ? 'Precio por cargar' : pesos(t.saldo);
  const filasConceptos: Celda[][] = [];
  for (const g of r.grupos) {
    const titulo = g.cotizacion_id
      ? `Cotización ${g.numero}${g.folio ? ' · ' + g.folio : ''}${g.nombre ? ' · ' + g.nombre : ''}`
      : g.nombre;
    filasConceptos.push([titulo]);
    let seccion = '';
    for (const co of g.conceptos) {
      // 0.109.0 · Cada sección (N01, MEZZANINE…) con su subtítulo.
      if (String(co.seccion ?? '') && String(co.seccion ?? '') !== seccion) { seccion = String(co.seccion); filasConceptos.push([`  ${seccion}`]); }
      // 0.108.0 · Producto y descripción en su columna, como el PDF.
      filasConceptos.push([String(co.nombre ?? ''), String(co.descripcion ?? ''), Number(co.cantidad ?? 1), pesos(co.precio_unitario), pesos(co.monto)]);
    }
    filasConceptos.push(['', '', '', `Suma ${g.cotizacion_id ? 'de la cotización ' + g.numero : 'de otros conceptos'}`, pesos(g.importe)]);
    filasConceptos.push([]);
  }

  const libro = xlsx([
    {
      nombre: 'Conceptos',
      filas: [
        ...encabezado,
        ['Producto', 'Descripción', 'Cantidad', 'Precio unitario', 'Importe'],
        ...(filasConceptos.length ? filasConceptos : [['Precio por cargar'], []]),
        /* 0.107.0 · SIN IVA (Mike, 18-nov-2026): el precio son los conceptos,
         * lo pagado son los subtotales, y el IVA cobrado va aparte. */
        ['', '', '', 'Precio (sin IVA)', pesos(t.subtotal)],
        ['', '', '', 'Pagado (sin IVA)', pesos(t.cobrado)],
        ['', '', '', 'Saldo (sin IVA)', saldo],
        [],
        ['', '', '', 'IVA cobrado, aparte', pesos(t.iva_cobrado)],
      ],
    },
    {
      nombre: 'Pagos',
      filas: [
        ...encabezado,
        ['Fecha', 'Concepto', 'Cuenta', 'Factura', 'Sin IVA', 'IVA', 'Monto (banco)'],
        ...r.movimientos.map((m): Celda[] => [
          String(m.fecha ?? ''), String(m.descripcion ?? ''), String(m.cuenta_nombre ?? ''),
          ((m.facturas as Array<Record<string, unknown>> | undefined) ?? []).map((f) => [f.serie, f.folio].filter(Boolean).join('-') || String(f.uuid ?? '').slice(0, 8)).join(', '),
          pesos(m.sin_iva), pesos(m.iva), pesos(m.monto),
        ]),
        [],
        ['', '', '', 'Pagado', pesos(t.cobrado), pesos(t.iva_cobrado), pesos(t.cobrado_con_iva)],
        ['', '', '', 'Saldo (sin IVA)', saldo],
      ],
    },
  ]);

  /* El nombre del archivo sin acentos ni espacios: viaja por una cabecera y
   * ahí los acentos se vuelven signos raros en algunos navegadores. */
  const limpio = String(r.proyecto.nombre ?? 'proyecto')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'proyecto';

  return new Response(libro as unknown as BodyInit, {
    headers: {
      'content-type': TIPO_XLSX,
      'content-disposition': `attachment; filename="estado-${limpio}-${dia}.xlsx"`,
      'cache-control': 'no-store',
    },
  });
});

/** POST /orgs/:o/proyectos/:id/borrar-cancelados {modo:'seco'|'borrar'} —
 *  limpiar de un proyecto los ítems que se cancelaron.
 *
 *  Mike, 21-sep: «ya todo lo cancelado lo puedes eliminar por completo».
 *
 *  Dos modos, y el seco es el que importa: contesta el censo EXACTO —cuáles
 *  se van, cuáles se quedan y qué los detiene— sin escribir una sola fila.
 *  Borrar 96 renglones no se deshace, así que la pantalla enseña primero lo
 *  que va a pasar y quien decide ve el número antes.
 *
 *  Lo que trae dinero (un cobro), historia de obra (un avance), un
 *  compromiso con proveedor o un papel NO se borra: se queda y se dice por
 *  qué. Eso no es un candado tímido, es la regla: borrar el ítem dejaría un
 *  cobro sin dueño, y decidir eso no le toca a una ruta.
 *
 *  Va por el dueño y la administración, como cancelar: es de las pocas
 *  operaciones de esta API que no tienen vuelta. */
rutas.post('/:o/proyectos/:id/borrar-cancelados', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'borrar ítems lo hace quien es de la empresa' });
  const b = await c.req.json<{ modo?: string; ids?: unknown; soltar?: unknown }>().catch(() => ({}) as { modo?: string; ids?: unknown; soltar?: unknown });
  const modo = b.modo === 'borrar' ? 'borrar' : 'seco';
  /* `ids` (0.80.0): el «Borrar» de un renglón. Sin `ids`, todo el proyecto,
   * como siempre; `soltar` sólo vale con `ids`. */
  let ids: string[] | undefined;
  if (b.ids !== undefined) {
    if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 200 || b.ids.some((x) => typeof x !== 'string')) {
      return err(c, 'datos_invalidos', 400, { campo: 'ids', motivo: 'una lista de ids de ítem' });
    }
    ids = b.ids as string[];
  }
  if (modo === 'borrar' && quien.rol !== 'owner' && quien.rol !== 'admin') {
    return err(c, 'sin_permiso', 403, { motivo: 'borrar de verdad lo hacen el dueño o la administración' });
  }
  const r = await stub(c).borrarCancelados(c.req.param('id'), { modo, ids, soltar: b.soltar === true }, { usuario_id: quien.usuario_id });
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 409, r.detalle);
  return ok(c, r);
});

/** POST /orgs/:o/proyectos/:id/acomodar {items:[{id, partida?, orden?}]} — la
 *  partida de cada ítem y el lugar que ocupa dentro de ella (§102).
 *
 *  Mike, 20-sep: «quiero también poder ordenar los ítems y agrupar por
 *  partidas. Incluso podría ser por pestañas (como folders)».
 *
 *  Va en un solo envío: acomodar 21 renglones de uno en uno son 21 idas y
 *  vueltas, y la que falle deja la lista a medio acomodar. Lo que no venga
 *  en la lista no se mueve, así que renombrar una partida es mandar sus
 *  ítems con el nombre nuevo.
 *
 *  OJO con la palabra: esta `partida` es el capítulo de la cotización
 *  —Cocina, Recámaras—, no la tabla `partidas`, que son los compromisos con
 *  proveedores. La migración 0015 cuenta por qué conviven. */
rutas.post('/:o/proyectos/:id/acomodar', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  /* Se revisa contra los permisos de campo, no contra el rol: acomodar es
   * escribir `partida` y `orden` de un ítem, y quién puede escribir qué
   * campo de qué tabla se decide en UN solo lugar (src/permisos.ts). Una
   * ruta que se inventa su propia regla es la que se olvida de actualizar. */
  const veredicto = revisarEscritura('items', c.get('app'), ['partida', 'orden']);
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);
  type Cuerpo = { items?: Array<{ id: string; partida?: string; orden?: number }> };
  const b = await c.req.json<Cuerpo>().catch(() => ({}) as Cuerpo);
  if (!Array.isArray(b.items)) return err(c, 'datos_invalidos', 400, { motivo: '`items` es una lista de {id, partida?, orden?}' });
  const r = await stub(c).acomodarItems(c.req.param('id'), b.items);
  if ('error' in r) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 400, r.detalle);
  return ok(c, { acomodados: r.acomodados });
});

/* ─────────────── quell101: la bitácora de obra, dentro de la empresa (0.16.0) ───────────────
 *
 * Desde el 19-sep quell101 no tiene base propia: sus tablas viven en el
 * OrgDB (migración 0006) y su motor —el mismo código que corría en su Worker—
 * corre dentro del Durable Object (src/quell/motor.js). Esta ruta es la
 * puerta: la sesión, la empresa, la app prendida y quién viene ya los resolvió
 * el middleware de arriba; aquí se le pasan al motor en cabeceras y se le
 * reenvía la petición tal cual (formularios con fotos incluidos).
 *
 * Un cliente (`quien.clase === 'cliente'`) sí pasa por aquí: es la cara de
 * cliente de quell101, y el recorte de lo que ve lo hace el motor, en el
 * servidor. Es la excepción a «un cliente sólo abre /peek», y es una sola:
 * lo que el motor le da a un cliente está probado renglón por renglón.
 *
 * Los archivos (planos y fotos) se sirven desde aquí, no desde el objeto:
 * bytes de R2 bajo `orgs/{org}/quell/`, sólo para quien ya pasó la puerta. */

const quellPuedeAbrir = (c: Ctx) => c.get('quien').clase === 'miembro' || c.get('quien').clase === 'cliente';

rutas.get('/:o/quell/files/*', async (c) => {
  if (!quellPuedeAbrir(c)) return err(c, 'sin_permiso', 403);
  const llave = decodeURIComponent(c.req.path.replace(/^\/orgs\/[^/]+\/quell\/files\//, ''));
  // Sólo lo de ESTA empresa: la llave lleva la empresa adentro y aquí se
  // comprueba contra la de la sesión, no contra lo que diga la dirección.
  if (!llave.startsWith(`orgs/${c.get('org_id')}/quell/`)) return err(c, 'sin_permiso', 403, { motivo: 'ese archivo no es de esta empresa' });
  const obj = await c.env.ARCHIVOS.get(llave);
  if (!obj) return err(c, 'no_encontrado', 404);
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set('etag', obj.httpEtag);
  h.set('cache-control', 'private, max-age=31536000, immutable');
  return new Response(obj.body, { headers: h });
});

rutas.all('/:o/quell/*', async (c) => {
  if (!quellPuedeAbrir(c)) return err(c, 'sin_permiso', 403);
  const s = c.get('sesion');
  const quien = c.get('quien');
  const org_id = c.get('org_id');
  const entrada = new URL(c.req.url);
  const resto = entrada.pathname.replace(/^\/orgs\/[^/]+\/quell/, '') || '/';
  const interna = new URL(`https://quell.local/quell${resto}${entrada.search}`);

  const cabeceras = new Headers();
  for (const nombre of ['content-type', 'content-length']) {
    const v = c.req.header(nombre);
    if (v) cabeceras.set(nombre, v);
  }
  cabeceras.set('x-org', org_id);
  cabeceras.set('x-sitio', c.req.header('X-Sitio') || '');
  // El nombre ya viene con la sesión (16-oct-2026); sólo si no, se busca.
  const nombre = s.nombre !== undefined ? s.nombre : (await usuarioPorId(c.env, s.usuario_id))?.nombre ?? null;
  // Codificada: una cabecera sólo lleva ASCII, y un nombre con ñ o acento la
  // rompe en el navegador y saca un aviso en workerd. El objeto la decodifica.
  cabeceras.set('x-sesion', encodeURIComponent(JSON.stringify({
    correo: s.correo, nombre, superadmin: s.superadmin,
    // 0.66.0 · `ref_id`: el cliente de la suite, para que el motor le abra la
    // obra ligada a su proyecto sin invitación aparte.
    quien: { clase: quien.clase, rol: quien.rol, usuario_id: quien.usuario_id, ref_id: quien.ref_id ?? null },
  })));

  // El cuerpo se lee entero antes de pasarlo: si el motor contesta sin leer
  // (un 403 temprano), un flujo a medias deja «can't read from request
  // stream» en el registro. Un plano son unos MB; cabe.
  const cuerpo = c.req.method === 'GET' || c.req.method === 'HEAD' ? null : await c.req.raw.arrayBuffer();
  const peticion = new Request(interna.toString(), { method: c.req.method, headers: cabeceras, body: cuerpo });
  // La respuesta se vuelve a envolver antes de salir: la que viene del objeto
  // trae las cabeceras inmutables, y el CORS de la entrada (index.ts) le pone
  // las suyas cuando la petición trajo `Origin` —que el navegador manda en
  // todo POST, aunque sea al mismo origen—. Sin esto, la duda quedaba escrita
  // y la pantalla recibía un 500 «Can't modify immutable headers» (lo vio el
  // corredor de peek101 el 5-oct-2026; con curl, sin Origin, no se veía).
  const respuesta = await stub(c).fetch(peticion);
  return new Response(respuesta.body, respuesta);
});

/* ─────────────── consecutivos por serie ───────────────
 *
 * El folio de la cotización lo pone la suite desde el contrato 0.9.0. Esto es
 * lo mismo para cualquier otro consecutivo: los recibos de quote101, que hasta
 * hoy se numeraban en el navegador —leer el contador de Firestore, sumarle uno
 * y guardarlo—. Ahí, dos personas guardando a la vez se llevan el mismo
 * número, y en un recibo eso no es un detalle.
 *
 * `POST` aparta el siguiente y lo consume. `GET` lo mira sin consumirlo, que
 * es lo que necesita una pantalla para enseñar el número antes de que alguien
 * confirme: si se apartara al abrir, cada vez que alguien se asomara y cerrara
 * se iría un número.
 *
 * Un número apartado no se devuelve si el recibo no se acaba imprimiendo. Eso
 * deja huecos, y es lo correcto: un consecutivo que reusa números es uno que
 * puede repetir. Un hueco se explica; dos recibos con el mismo número, no.
 *
 * La serie se acota a propósito: letras, números y guiones, hasta 16. Es la
 * llave primaria de una tabla, y una serie libre dejaría que cualquier app se
 * inventara contadores sin que nadie los vea.
 */

const SERIE_OK = /^[A-Z0-9-]{1,16}$/;

const serieDe = (c: Ctx) => {
  const s = String(c.req.param('serie') ?? '').trim().toUpperCase();
  return SERIE_OK.test(s) ? s : null;
};

rutas.get('/:o/folios/:serie', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  const serie = serieDe(c);
  if (!serie) return err(c, 'datos_invalidos', 400, { serie: 'letras, números y guiones, hasta 16' });
  return ok(c, { serie, siguiente: await stub(c).verNumero(serie) });
});

rutas.post('/:o/folios/:serie', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  const serie = serieDe(c);
  if (!serie) return err(c, 'datos_invalidos', 400, { serie: 'letras, números y guiones, hasta 16' });
  // `COT` no se aparta por aquí: ése lo pone la propia creación de la
  // cotización, y dejar que una app se lleve números de esa serie por su
  // cuenta abriría huecos en la numeración de las cotizaciones sin motivo.
  if (serie === 'COT') {
    return err(c, 'sin_permiso', 403, { motivo: 'el folio de la cotización lo pone POST /orgs/:o/cotizaciones' });
  }
  return ok(c, { serie, numero: await stub(c).apartarNumero(serie) }, 201);
});

/* ─────────────── archivos (R2) ───────────────
 * El documento decía «redirige a URL firmada de R2». Con el binding de R2 no
 * hay manera de firmar una URL —eso pide credenciales de S3, que el Worker no
 * tiene—, así que el archivo se sirve por la API, que además es donde ya se
 * resolvieron los permisos. Queda anotado en CONTINUAR.md. */

rutas.post('/:o/archivos', async (c) => {
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403);
  const forma = await c.req.formData().catch(() => null);
  const archivo = forma?.get('archivo');
  const de_tabla = String(forma?.get('de_tabla') ?? '');
  const de_id = String(forma?.get('de_id') ?? '');
  if (!(archivo instanceof File) || !de_tabla || !de_id) {
    return err(c, 'datos_invalidos', 400, { falta: 'archivo, de_tabla, de_id' });
  }
  const id = ulid();
  const r2_key = `orgs/${c.get('org_id')}/${de_tabla}/${de_id}/${id}-${archivo.name}`;
  await c.env.ARCHIVOS.put(r2_key, await archivo.arrayBuffer(), { httpMetadata: { contentType: archivo.type } });
  const fila = await stub(c).registrarArchivo({
    id, r2_key, nombre: archivo.name, mime: archivo.type || null, bytes: archivo.size,
    de_tabla, de_id, subido_por: quien.usuario_id,
  });
  return ok(c, fila, 201);
});

rutas.get('/:o/archivos/:id', async (c) => {
  // Misma regla que puedeLeer(): un cliente sólo abre /peek. Esta ruta no
  // pasa por ahí porque devuelve bytes, no JSON, y se le había escapado: un
  // cliente con el id de cualquier archivo de la empresa se lo bajaba.
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  const fila = (await stub(c).obtener('archivos', c.req.param('id')!)) as Record<string, unknown> | null;
  if (!fila) return err(c, 'no_encontrado', 404);
  const obj = await c.env.ARCHIVOS.get(String(fila.r2_key));
  if (!obj) return err(c, 'no_encontrado', 404, { r2: 'la llave no existe en el bucket' });
  return new Response(obj.body, {
    headers: {
      'Content-Type': String(fila.mime || 'application/octet-stream'),
      'Content-Disposition': `inline; filename="${String(fila.nombre).replace(/"/g, '')}"`,
      'Cache-Control': 'private, max-age=600',
    },
  });
});

/* 0.55.0 · Quitar un archivo: el objeto de R2 y la fila, en ese orden (si el
 * bucket falla, la fila sigue apuntando a algo que existe; al revés quedaría
 * un objeto huérfano que nadie encuentra). Nació para los documentos del
 * proveedor (una carátula que se subió por error), pero es de cualquier
 * archivo de la empresa. Un cliente no borra nada. */
rutas.delete('/:o/archivos/:id', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  const fila = (await stub(c).obtener('archivos', c.req.param('id')!)) as Record<string, unknown> | null;
  if (!fila) return err(c, 'no_encontrado', 404);
  await c.env.ARCHIVOS.delete(String(fila.r2_key));
  await stub(c).borrar('archivos', c.req.param('id')!);
  return ok(c, { borrado: true, id: c.req.param('id') });
});

/* ─────────────── WebSocket (§8) ─────────────── */

rutas.get('/:o/ws', async (c) => {
  if (c.req.header('Upgrade') !== 'websocket') return err(c, 'datos_invalidos', 426, { falta: 'Upgrade: websocket' });
  const quien = c.get('quien');
  // Quien no puede leer dinero por REST tampoco lo recibe por aquí: el filtro
  // es el mismo, no uno paralelo que se pueda separar.
  const ve = quien.ve_dinero ? 'todos' : 'limitado';
  const url = new URL(c.req.url);
  url.searchParams.set('ve', ve);
  return stub(c).fetch(new Request(url.toString(), c.req.raw));
});

/* ─────────────── la conciliación semanal (B1) ───────────────
 * Una vez por semana alguien captura el saldo real de cada cuenta. La API
 * calcula el registrado, guarda la diferencia y crea los ajustes: todo en una
 * transacción, para que no quede una conciliación sin sus ajustes ni al revés.
 *
 * Van antes del CRUD genérico a propósito: si no, `/conciliaciones/estadistica`
 * caería en `/:o/:tabla/:id` con id = «estadistica». */

rutas.post('/:o/conciliaciones', async (c) => {
  const quien = c.get('quien');
  // Decisión 4 de Mike: concilian el owner y el admin, nadie más. Y se
  // comprueba aquí, en el servidor, no en la pantalla.
  if (quien.clase !== 'miembro' || (quien.rol !== 'owner' && quien.rol !== 'admin')) {
    return err(c, 'sin_permiso', 403, { motivo: 'sólo owner y admin concilian' });
  }
  const permiso = revisarEscritura('conciliaciones', c.get('app'), ['corte_at']);
  if (!permiso.ok) return err(c, permiso.error, 403, permiso.detalle);

  // `negocio_id` ya no existe (0.63.0): si una pantalla vieja lo manda, se ignora.
  const cuerpo = await c.req
    .json<{ corte_at?: string; saldos?: Array<{ cuenta_id?: string; saldo_real?: unknown }> }>()
    .catch(() => ({}) as never);
  if (!Array.isArray(cuerpo.saldos) || !cuerpo.saldos.length) return err(c, 'datos_invalidos', 400, { falta: 'saldos' });

  const saldos: Array<{ cuenta_id: string; saldo_real: number }> = [];
  for (const s of cuerpo.saldos) {
    if (!s?.cuenta_id) return err(c, 'datos_invalidos', 400, { falta: 'cuenta_id en saldos' });
    if (typeof s.saldo_real !== 'number' || !Number.isInteger(s.saldo_real)) {
      return err(c, 'dinero_no_entero', 400, { campo: 'saldo_real', cuenta_id: s.cuenta_id, recibido: s.saldo_real, regla: 'centavos, INTEGER. $150,000.00 es 15000000' });
    }
    saldos.push({ cuenta_id: s.cuenta_id, saldo_real: s.saldo_real });
  }

  const r = await stub(c).conciliar({
    corte_at: cuerpo.corte_at || new Date().toISOString(),
    usuario_id: quien.usuario_id,
    saldos,
  });
  if (!r.ok) return err(c, r.error, r.error === 'no_encontrado' ? 404 : 400, r.detalle);
  return ok(c, { conciliacion: r.conciliacion, cuentas: r.cuentas, diferencia_total: r.diferencia_total }, 201);
});

rutas.get('/:o/conciliaciones/estadistica', async (c) => {
  const permiso = puedeLeer(c, 'conciliaciones');
  if (permiso) return permiso;
  return ok(c, await stub(c).estadisticaConciliacion());
});

/* ─────────────── CRUD genérico ─────────────── */

/* Órdenes de compra y contabilidad fiscal (0.21.0). Se montan AQUÍ, antes
 * del CRUD genérico: si fueran después, `/:o/:tabla` se tragaría
 * `/:o/ordenes` como si «ordenes» fuera el nombre de una tabla. */
/** LA EMPRESA (0.62.0; tabla `empresa` desde 0.63.0): nombre, RFC, moneda
 *  y día de conciliación.
 *
 *  Mike, 1-oct: «Sólo es una empresa/negocio todo». Esto es lo que las
 *  pantallas leen y editan. Es el único renglón de `empresa` (migración
 *  0027), con id 'empresa'; si la org es nueva y todavía no lo tiene, se
 *  crea con su nombre del D1. GET lo abre quien es de la empresa o su
 *  personal; PATCH, quien la dirige. */
function formaDeEmpresa(e: Record<string, unknown>, org_id?: string): Record<string, unknown> {
  const texto = (k: string) => ((e[k] as string | null | undefined) ?? null) || null;
  return {
    id: String(e.id ?? 'empresa'), nombre: String(e.nombre ?? ''), rfc: (e.rfc as string | null) ?? null,
    moneda: String(e.moneda ?? 'MXN'), dia_conciliacion: Number(e.dia_conciliacion ?? 1),
    /* 0.80.0 · Lo que sale en los documentos (Mike, 7-oct: «info que se
     * configura desde director101, no debería poder editarse aquí»). La ruta
     * del logotipo es relativa a la API: cada app le pone su /s101. `?v=`
     * cambia con cada logotipo nuevo, así que el navegador no se queda con el
     * viejo. */
    correo: texto('correo'), telefono: texto('telefono'), sitio_web: texto('sitio_web'), direccion: texto('direccion'),
    logo_ruta: e.logo_llave && org_id ? `/orgs/${org_id}/empresa/logo?v=${encodeURIComponent(String(e.logo_at ?? ''))}` : null,
  };
}

/** Lo que una pantalla puede cambiar de la empresa, ya revisado: nombre con
 *  algo, RFC en mayúsculas o nulo, moneda MXN|USD, día 0-6. Lo usan
 *  `PATCH /empresa` y el compat `PATCH /negocios/:id`. */
function datosDeEmpresa(b: Record<string, unknown>): { ok: true; datos: Record<string, unknown> } | { ok: false; error: string; detalle: Record<string, unknown> } {
  const datos: Record<string, unknown> = {};
  if (b.nombre !== undefined) {
    const nombre = String(b.nombre).trim();
    if (!nombre) return { ok: false, error: 'datos_invalidos', detalle: { falta: 'nombre' } };
    datos.nombre = nombre;
  }
  if (b.rfc !== undefined) datos.rfc = b.rfc === null || String(b.rfc).trim() === '' ? null : String(b.rfc).trim().toUpperCase();
  // 0.80.0 · los datos de contacto que salen en los documentos. Vacío es null.
  for (const [k, tope] of [['correo', 120], ['telefono', 60], ['sitio_web', 120], ['direccion', 300]] as const) {
    if (b[k] === undefined) continue;
    const v = b[k] === null ? '' : String(b[k]).trim();
    if (v.length > tope) return { ok: false, error: 'datos_invalidos', detalle: { campo: k, maximo: tope } };
    datos[k] = v || null;
  }
  if (b.moneda !== undefined) {
    if (b.moneda !== 'MXN' && b.moneda !== 'USD') return { ok: false, error: 'datos_invalidos', detalle: { campo: 'moneda', permitidas: ['MXN', 'USD'] } };
    datos.moneda = b.moneda;
  }
  if (b.dia_conciliacion !== undefined) {
    const dia = Number(b.dia_conciliacion);
    if (!Number.isInteger(dia) || dia < 0 || dia > 6) return { ok: false, error: 'datos_invalidos', detalle: { campo: 'dia_conciliacion', regla: '0 domingo … 6 sábado' } };
    datos.dia_conciliacion = dia;
  }
  return { ok: true, datos };
}

const dirige = (c: Ctx): boolean => {
  const quien = c.get('quien');
  return quien.clase === 'miembro' && (quien.rol === 'owner' || quien.rol === 'admin');
};

rutas.get('/:o/empresa', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  return ok(c, formaDeEmpresa(await empresaDe(c), c.get('org_id')));
});

rutas.patch('/:o/empresa', async (c) => {
  if (!dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'los datos de la empresa los cambia quien la dirige' });
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const r = datosDeEmpresa(b);
  if (!r.ok) return err(c, r.error, 400, r.detalle);
  await empresaDe(c); // que exista, con el nombre de la org, antes de tocarla
  if (Object.keys(r.datos).length) await stub(c).actualizarEmpresa(r.datos);
  return ok(c, formaDeEmpresa(await empresaDe(c), c.get('org_id')));
});

/* ─────────────── el logotipo de la empresa (0.80.0) ───────────────
 *
 * Mike, 7-oct: «yo debo subir en la configuración de la empresa (en
 * director) el logotipo en PNG en una buena resolución y que ese sea el que
 * se ocupe para todos los documentos que se generan en suite101».
 *
 * PUT con la imagen tal cual en el cuerpo (PNG o JPG, hasta 5 MB; se revisa
 * la firma del archivo, no sólo lo que dice el encabezado). Cada logotipo
 * nuevo es un archivo nuevo en R2 y el anterior se borra: la dirección
 * cambia, y nadie se queda viendo el viejo de caché. GET lo sirve a
 * cualquiera con sesión en la empresa, cliente incluido: un logotipo va en
 * los documentos que el cliente recibe, no es un secreto. */
const LOGO_MAX = 5 * 1024 * 1024;
function tipoDeImagen(b: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

rutas.put('/:o/empresa/logo', async (c) => {
  if (!dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'el logotipo lo cambia quien dirige la empresa' });
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) return err(c, 'datos_invalidos', 400, { falta: 'imagen' });
  if (bytes.length > LOGO_MAX) return err(c, 'datos_invalidos', 400, { campo: 'imagen', maximo_bytes: LOGO_MAX });
  const tipo = tipoDeImagen(bytes);
  if (!tipo) return err(c, 'datos_invalidos', 400, { campo: 'imagen', permitidos: ['image/png', 'image/jpeg'] });
  const antes = await empresaDe(c);
  const at = new Date().toISOString();
  const llave = `orgs/${c.get('org_id')}/empresa/logo-${at.replace(/[^0-9]/g, '')}.${tipo === 'image/png' ? 'png' : 'jpg'}`;
  await c.env.ARCHIVOS.put(llave, bytes, { httpMetadata: { contentType: tipo } });
  await stub(c).actualizarEmpresa({ logo_llave: llave, logo_at: at });
  if (antes.logo_llave && antes.logo_llave !== llave) await c.env.ARCHIVOS.delete(String(antes.logo_llave)).catch(() => {});
  return ok(c, formaDeEmpresa(await empresaDe(c), c.get('org_id')));
});

rutas.delete('/:o/empresa/logo', async (c) => {
  if (!dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'el logotipo lo cambia quien dirige la empresa' });
  const antes = await empresaDe(c);
  if (antes.logo_llave) {
    await stub(c).actualizarEmpresa({ logo_llave: null, logo_at: null });
    await c.env.ARCHIVOS.delete(String(antes.logo_llave)).catch(() => {});
  }
  return ok(c, formaDeEmpresa(await empresaDe(c), c.get('org_id')));
});

rutas.get('/:o/empresa/logo', async (c) => {
  const e = await empresaDe(c);
  if (!e.logo_llave) return err(c, 'no_encontrado', 404, { que: 'logotipo' });
  const obj = await c.env.ARCHIVOS.get(String(e.logo_llave));
  if (!obj) return err(c, 'no_encontrado', 404, { que: 'logotipo' });
  return new Response(obj.body, { headers: {
    'Content-Type': obj.httpMetadata?.contentType || 'image/png',
    // La dirección cambia con cada logotipo (?v=), así que se puede guardar mucho.
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  } });
});

/* ─────────────── COMPATIBILIDAD: /negocios (0.63.0) ───────────────
 *
 * La tabla `negocios` ya no existe; la empresa es una. Estas cuatro rutas
 * contestan la empresa CON LA FORMA DE NEGOCIO —id, nombre, rfc, moneda,
 * dia_conciliacion, creado_at— para que una pantalla que todavía liste
 * `GET /negocios` y tome `filas[0]` siga encontrando el mismo registro que
 * antes. SE VAN CUANDO NINGUNA PRUEBA LO PIDA. Van antes del CRUD genérico,
 * que ya no conoce `negocios` y contestaría 404 tabla_desconocida. */
/* La forma vieja de negocio, tal cual: lo que 0.80.0 le sumó a la empresa
 * (contacto y logotipo) no viaja por una ruta que ya va de salida. */
const formaDeNegocio = (e: Record<string, unknown>): Record<string, unknown> => {
  const { id, nombre, rfc, moneda, dia_conciliacion } = formaDeEmpresa(e);
  return { id, nombre, rfc, moneda, dia_conciliacion, creado_at: String(e.creado_at ?? '') };
};

rutas.get('/:o/negocios', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  return ok(c, { total: 1, filas: [formaDeNegocio(await empresaDe(c))] });
});

rutas.post('/:o/negocios', async (c) => {
  /* Antes creaba un negocio; ahora contesta la empresa. El cuerpo se ignora,
   * salvo nombre y moneda si la empresa todavía no existía: así una app
   * vieja que «crea su negocio» al arrancar deja la empresa con ese nombre
   * y no con el id de la org. */
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const enD1 = await org(c.env, c.get('org_id'));
  const nombre = String(b.nombre ?? '').trim() || enD1?.nombre || c.get('org_id');
  const moneda = b.moneda === 'USD' ? 'USD' : 'MXN';
  // `empresa()` sólo usa nombre y moneda si todavía no hay renglón.
  return ok(c, formaDeNegocio(await stub(c).empresa(nombre, moneda)), 201);
});

rutas.get('/:o/negocios/:id', async (c) => {
  if (c.get('quien').clase === 'cliente') return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  const e = await empresaDe(c);
  if (c.req.param('id') !== String(e.id)) return err(c, 'no_encontrado', 404);
  return ok(c, formaDeNegocio(e));
});

rutas.patch('/:o/negocios/:id', async (c) => {
  if (!dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'los datos de la empresa los cambia quien la dirige' });
  const e = await empresaDe(c);
  if (c.req.param('id') !== String(e.id)) return err(c, 'no_encontrado', 404);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const r = datosDeEmpresa(b);
  if (!r.ok) return err(c, r.error, 400, r.detalle);
  if (Object.keys(r.datos).length) await stub(c).actualizarEmpresa(r.datos);
  return ok(c, formaDeNegocio(await empresaDe(c)));
});

montarOrdenes(rutas);
montarEnvios(rutas);
// Ojo con el orden: POST /:o/fiscal/cfdi/:id/cancelar vive en las dos (la de
// la 0009 aquí, la del PAC en montarFiscal → montarFiscalPac). La de aquí deja
// pasar con next() lo timbrado por Facturama; para eso ésta va PRIMERO.
montarObras(rutas);
montarNomina(rutas);
montarInversion(rutas);
montarFiscal(rutas);

/* ─────────────── cost101: costos base, cuadrillas y productos (0.81.0) ───────────────
 *
 * Mike, 7-oct-2026: «una base de datos de los costos base, la cual puedo
 * editar (…) de ahí se generan los productos (…) Quote debe poder leer los
 * precios base y el catálogo de productos».
 *
 * Las tres tablas salen por el CRUD genérico de abajo; aquí sólo están las
 * dos rutas que no son de una tabla: leerlo todo de una vez, y cargarlo en
 * bloque. Van ANTES del CRUD porque `/:o/costos` también cabe en `/:o/:tabla`. */

/** Las apps que abren los costos: quien los arma y quien cotiza con ellos. */
const APPS_DE_COSTOS: ReadonlySet<App> = new Set<App>(['cost101', 'cotizador101']);

/** GET /orgs/:o/costos — todo lo que cost101 necesita para pintar, de una:
 *  si fueran tres peticiones, entre una y otra podría cambiar un precio y la
 *  pantalla sumaría renglones de dos momentos distintos. */
rutas.get('/:o/costos', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'los costos los ven los miembros de la empresa' });
  if (!APPS_DE_COSTOS.has(c.get('app'))) return err(c, 'sin_permiso', 403, { motivo: 'los costos se leen desde cost101 o quote101', app: c.get('app') });
  const sujeto = { usuario_id: quien.usuario_id, clase: quien.clase, ref_id: quien.ref_id, ve_dinero: quien.ve_dinero };
  const [costos, cuadrillas, productos] = await Promise.all([
    stub(c).listar('costos_base', {}, sujeto, TOPE_MAXIMO),
    stub(c).listar('cuadrillas', {}, sujeto, TOPE_MAXIMO),
    stub(c).listar('productos', {}, sujeto, TOPE_MAXIMO),
  ]);
  return ok(c, {
    costos_base: costos.filas,
    cuadrillas: cuadrillas.filas,
    // Sólo los que se arman con receta: los productos de siempre (un modelo
    // de puerta con su precio escrito en dash101) no son de cost101.
    productos: productos.filas.filter((p) => p.apu),
    puede_aprobar: dirige(c),
    rol: quien.rol ?? null,
    iva: 0.16,
  });
});

/** GET /orgs/:o/productos/:id/xlsx — el generador de una partida en Excel
 *  (Mike, 11-oct-2026: «exportar el generador del producto del catálogo en
 *  cost101 en formato PDF y excel»). Lo mismo que puede leer /costos. */
rutas.get('/:o/productos/:id/xlsx', async (c) => {
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'los costos los ven los miembros de la empresa' });
  if (!APPS_DE_COSTOS.has(c.get('app'))) return err(c, 'sin_permiso', 403, { motivo: 'los costos se leen desde cost101 o quote101', app: c.get('app') });
  const sujeto = { usuario_id: quien.usuario_id, clase: quien.clase, ref_id: quien.ref_id, ve_dinero: quien.ve_dinero };
  const [costos, cuadrillas, productos] = await Promise.all([
    stub(c).listar('costos_base', {}, sujeto, TOPE_MAXIMO),
    stub(c).listar('cuadrillas', {}, sujeto, TOPE_MAXIMO),
    stub(c).listar('productos', {}, sujeto, TOPE_MAXIMO),
  ]);
  const producto = productos.filas.find((p) => p.id === c.req.param('id'));
  if (!producto) return err(c, 'no_encontrado', 404);
  if (!producto.apu) return err(c, 'sin_receta', 409, { motivo: 'ese producto no se arma en cost101: no tiene generador' });
  const libro = xlsx(libroDelGenerador(producto, costos.filas, cuadrillas.filas, productos.filas));
  const limpio = String(producto.codigo || producto.nombre || 'partida')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'partida';
  return new Response(libro as unknown as BodyInit, {
    headers: {
      'content-type': TIPO_XLSX,
      'content-disposition': `attachment; filename="generador-${limpio}-${hoyMx()}.xlsx"`,
      'cache-control': 'no-store',
    },
  });
});

/** POST /orgs/:o/costos/importar — la carga en bloque (la semilla de
 *  cost101). Idempotente por clave: lo que ya está no se duplica ni se pisa.
 *  Sólo quien dirige: es poblar el catálogo de la empresa de un golpe. */
rutas.post('/:o/costos/importar', async (c) => {
  if (c.get('app') !== 'cost101') return err(c, 'sin_permiso', 403, { motivo: 'la carga de costos es de cost101' });
  if (!dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'la carga de costos la hace quien dirige la empresa' });
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const lista = (k: string) => (Array.isArray(b[k]) ? (b[k] as Array<Record<string, unknown>>) : []);
  const costos = lista('costos'), cuadrillas = lista('cuadrillas'), productos = lista('productos');
  if (!costos.length && !cuadrillas.length && !productos.length) return err(c, 'datos_invalidos', 400, { falta: 'costos, cuadrillas o productos' });
  if (costos.length + cuadrillas.length + productos.length > 5000) return err(c, 'datos_invalidos', 400, { motivo: 'máximo 5000 renglones por carga' });
  for (const x of costos) {
    if (!String(x.nombre ?? '').trim() || !String(x.ref ?? '').trim()) return err(c, 'datos_invalidos', 400, { falta: 'ref y nombre en cada costo' });
    if (typeof x.precio !== 'number' || !Number.isInteger(x.precio) || x.precio < 0) return err(c, 'dinero_no_entero', 400, { campo: 'precio', recibido: x.precio, de: x.ref, regla: 'centavos, INTEGER' });
  }
  for (const x of [...cuadrillas, ...productos]) {
    if (!String(x.nombre ?? '').trim() || !String(x.ref ?? '').trim()) return err(c, 'datos_invalidos', 400, { falta: 'ref y nombre en cada renglón' });
  }
  const r = await stub(c).importarCostos({
    costos: costos as never, cuadrillas: cuadrillas as never, productos: productos as never, usuario_id: c.get('quien').usuario_id,
  });
  if (!r.ok) return err(c, r.error, 400, r.detalle as Record<string, unknown>);
  return ok(c, { nuevos: r.nuevos, ya_estaban: r.ya_estaban }, 201);
});

/** Lo que el CRUD genérico revisa de más cuando la tabla es de cost101.
 *  Devuelve la respuesta de error, o null si todo pasa. Limpia `datos` en el
 *  sitio (la receta y los miembros quedan como se van a guardar). */
async function revisarCostos(c: Ctx, tabla: Tabla, datos: Record<string, unknown>, id: string | null) {
  if (tabla !== 'costos_base' && tabla !== 'cuadrillas' && tabla !== 'productos') return null;
  const quien = c.get('quien');
  if (tabla !== 'productos' && quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'los costos son de los miembros de la empresa' });

  const texto = (k: string) => { if (datos[k] !== undefined && datos[k] !== null) datos[k] = String(datos[k]).trim(); };
  const errores: Record<string, string> = {};

  if (tabla === 'costos_base') {
    for (const k of ['clave', 'nombre', 'unidad', 'categoria', 'tipo']) texto(k);
    if (datos.nombre !== undefined && !datos.nombre) errores.nombre = 'Escribe la descripción del insumo.';
    if (datos.tipo !== undefined && !(TIPOS_COSTO as readonly string[]).includes(String(datos.tipo))) errores.tipo = 'El tipo es material, mo (mano de obra), equipo o comprado (artículo comprado).';
    if (datos.precio !== undefined && (typeof datos.precio !== 'number' || datos.precio < 0)) errores.precio = 'El precio va en centavos, cero o más.';
    /* 0.95.0 · El tipo se corrige (Mike, 11-oct: «me equivoqué en el tipo
     * (…) no hay manera de editarlo»). Las partidas que lo usan se recalculan
     * solas con el tipo nuevo. Lo único que no se puede: sacar de la mano de
     * obra a un oficio que está en una cuadrilla, porque una cuadrilla se arma
     * con oficios. */
    if (id && datos.tipo !== undefined) {
      const antes = await stub(c).obtener('costos_base', id);
      if (antes && antes.tipo === 'mo' && datos.tipo !== 'mo' && (await stub(c).usosEnCostos('costos_base', id)).some((u) => u.que === 'cuadrilla')) {
        errores.tipo = 'Está en una cuadrilla: sácalo de la cuadrilla antes de cambiarlo de tipo.';
      }
    }
    /* 8-oct-2026 · el equipo va por hora; un oficio que está en una cuadrilla
     * no deja de ser por hora (su jornada es precio × horas). */
    if (id && datos.unidad !== undefined) {
      const antes = await stub(c).obtener('costos_base', id);
      const tipo = String(datos.tipo ?? antes?.tipo ?? '');
      if (tipo === 'equipo' && datos.unidad !== 'h') errores.unidad = 'El equipo va por hora.';
      else if (tipo === 'mo' && datos.unidad !== 'h' && (await stub(c).usosEnCostos('costos_base', id)).some((u) => u.que === 'cuadrilla')) errores.unidad = 'Está en una cuadrilla: sólo va por hora.';
    }
  }
  if (tabla === 'cuadrillas') {
    for (const k of ['clave', 'nombre', 'categoria']) texto(k);
    if (datos.nombre !== undefined && !datos.nombre) errores.nombre = 'Ponle nombre a la cuadrilla.';
    if (datos.horas !== undefined) {
      const h = Number(datos.horas);
      if (!Number.isFinite(h) || h <= 0 || h > 24) errores.horas = 'La jornada es de más de 0 y hasta 24 horas.'; else datos.horas = h;
    }
    if (datos.miembros !== undefined) {
      const m = limpiarMiembros(datos.miembros);
      if (!m.ok) Object.assign(errores, m.errores);
      else {
        const mal = await stub(c).revisarMiembros(m.miembros);
        if (mal) Object.assign(errores, mal); else datos.miembros = m.miembros;
      }
    }
  }
  if (tabla === 'productos') {
    const deCost = c.get('app') === 'cost101';
    const actual = id ? await stub(c).obtener('productos', id) : null;
    const conReceta = datos.apu !== undefined ? !!datos.apu : !!actual?.apu;
    if (deCost) {
      if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'los productos de cost101 los arman los miembros de la empresa' });
      /* cost101 sólo toca productos con receta: los de siempre (un modelo
       * con precio escrito en dash101) no son suyos. */
      if (id && actual && !actual.apu) return err(c, 'sin_permiso', 403, { motivo: 'ese producto no se armó en cost101: su precio se escribe en dash101' });
      if (!id && !datos.apu) errores.apu = 'Falta la receta del producto.';
      for (const k of ['codigo', 'nombre', 'unidad', 'categoria', 'descripcion', 'tipo']) texto(k);
      if (datos.nombre !== undefined && !datos.nombre) errores.nombre = 'Escribe la descripción de la partida.';
      if (datos.estado !== undefined && !(ESTADOS_PRODUCTO as readonly string[]).includes(String(datos.estado))) errores.estado = 'El estado es borrador o aprobado.';
      /* Aprobar es de quien dirige. Lo que guarda cualquier otro queda en
       * borrador —también si estaba aprobado: lo que cambió ya no es lo que
       * se aprobó—. Se decide aquí y no en la pantalla. */
      if (!dirige(c)) datos.estado = 'borrador';
      if (datos.apu !== undefined && datos.apu !== null) {
        const r = await stub(c).revisarApu(datos.apu, id);
        if (!r.ok) Object.assign(errores, r.errores); else datos.apu = r.apu;
      }
      if (id && datos.apu === null) errores.apu = 'A un producto de cost101 no se le quita la receta; se borra.';
    } else if (conReceta && datos.precio !== undefined) {
      // dash101 no le pone precio a mano a un producto que lo saca de su receta.
      return err(c, 'campo_no_permitido', 403, { campo: 'precio', motivo: 'este producto se arma en cost101: su precio sale de sus costos' });
    }
  }
  if (Object.keys(errores).length) return err(c, 'datos_invalidos', 400, { errores });

  const clave = tabla === 'productos' ? datos.codigo : datos.clave;
  if (clave && (await stub(c).claveOcupada(tabla, String(clave), id))) {
    return err(c, 'clave_repetida', 409, { clave, motivo: 'esa clave ya es de otro renglón' });
  }
  return null;
}

rutas.get('/:o/:tabla', async (c) => {
  const tabla = c.req.param('tabla')!;
  const permiso = puedeLeer(c, tabla);
  if (permiso) return permiso;

  const filtros: Record<string, string> = {};
  for (const [k, v] of new URL(c.req.url).searchParams) filtros[k] = v;
  // Los ajustes de una app no los lista otra. El filtro se SOBRESCRIBE con la
  // cabecera X-App: aceptarlo del que pregunta sería ofrecer `?app=cotizador101`
  // como manera de abrir la lista de precios desde cualquier otra app.
  if (tabla === 'ajustes') filtros.app = c.get('app');
  const quien = c.get('quien');
  /* Hasta 0.62.0 aquí se rellenaba `negocio_id` con el del que pregunta
   * («un negocio a la vez»). Ya no hay negocios: un `?negocio_id=` que
   * llegue no está en los filtros de ninguna tabla y `listar` lo ignora. */

  /* El tope. Toda lista viene topada, y `total` dice cuántas hay de verdad:
   * quien lo ignore se lleva una respuesta 200 con menos renglones y ninguna
   * seña de que faltan. Eso ya costó un defecto —dash101 pedía los ítems de
   * un proyecto sin filtrar, los cancelados viejos llenaban las 500 y los
   * vivos recientes se caían de la vista: la pantalla decía «sin ítems»
   * mientras el precio de venta, que la API suma en la base, seguía en su
   * cifra correcta—.
   *
   * Desde 0.24.2 se puede pedir más con `?limite=`, hasta TOPE_MAXIMO. No se
   * quita el tope: una lista sin techo es una manera de tumbar el Durable
   * Object desde una pantalla. Lo que se quita es la obligación de adivinar
   * que faltaban filas. */
  const limite = topeDe(filtros.limite);
  delete filtros.limite;
  // La puerta ya no deja llegar aquí a un inversionista; esto es el cinturón.
  if (quien.clase === 'inversionista') return err(c, 'sin_permiso', 403);

  const r = await stub(c).listar(tabla as Tabla, filtros, {
    usuario_id: quien.usuario_id,
    clase: quien.clase,
    ref_id: quien.ref_id,
    ve_dinero: quien.ve_dinero,
  }, limite);
  return ok(c, { total: r.total, filas: r.filas.map((f) => podar(quien, tabla as Tabla, f)) });
});

rutas.get('/:o/:tabla/:id', async (c) => {
  const tabla = c.req.param('tabla')!;
  const permiso = puedeLeer(c, tabla);
  if (permiso) return permiso;
  const ajeno = ajusteAjeno(c, tabla, c.req.param('id')!);
  if (ajeno) return ajeno;
  const fila = await stub(c).obtener(tabla as Tabla, c.req.param('id')!);
  if (!fila) return err(c, 'no_encontrado', 404);
  const quien = c.get('quien');
  if (quien.clase === 'cliente' && String(fila.cliente_id ?? fila.id) !== quien.ref_id) return err(c, 'sin_permiso', 403);
  return ok(c, podar(quien, tabla as Tabla, fila));
});

rutas.post('/:o/:tabla', async (c) => {
  const tabla = c.req.param('tabla')!;
  if (!esTabla(tabla)) return err(c, 'tabla_desconocida', 404, { tabla, tablas: Object.keys(DEFS) });
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403);
  if ((APPEND_ONLY as string[]).includes(tabla)) {
    return err(c, 'sin_permiso', 403, { motivo: `${tabla} se escribe con ${POR_SU_RUTA[tabla as Tabla]}` });
  }
  // Los ajustes son configuración de la app: los toca quien es de la empresa,
  // no el personal de piso ni un cliente. La lectura lo pide igual (puedeLeer).
  if (tabla === 'ajustes' && quien.clase !== 'miembro') {
    return err(c, 'sin_permiso', 403, { motivo: 'los ajustes son configuracion de la app: solo miembros de la empresa' });
  }

  const datos = sinNegocio(await c.req.json<Record<string, unknown>>().catch(() => ({}) as never));
  const campos = Object.keys(datos);

  const veredicto = revisarEscritura(tabla, c.get('app'), campos);
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);

  const falta = DEFS[tabla].requeridos.filter((r) => datos[r] === undefined || datos[r] === null || datos[r] === '');
  if (falta.length) return err(c, 'datos_invalidos', 400, { falta });

  const malDinero = revisarDinero(tabla, datos);
  if (malDinero) return err(c, 'dinero_no_entero', 400, malDinero);

  const malProveedor = tabla === 'proveedores' ? revisarProveedor(datos) : tabla === 'proveedor_cuentas' ? revisarCuenta(datos) : tabla === 'accionistas' ? revisarAccionista(datos) : null;
  if (malProveedor) return err(c, 'datos_invalidos', 400, { errores: malProveedor });
  if (tabla === 'clientes') { const repetido = await correoDeOtroCliente(c, datos, null); if (repetido) return repetido; }
  if (tabla === 'movimiento_items') { const mal = await anticipoQueNoCuadra(c, datos, null); if (mal) return mal; }
  if (tabla === 'plan_pagos') { const mal = await parcialidadQueNoCuadra(c, datos, null); if (mal) return mal; }
  if (tabla === 'conceptos') { const mal = await conceptoQueNoCuadra(c, datos, true); if (mal) return mal; }
  if (tabla === 'plantillas_presupuesto') { const mal = plantillaQueNoCuadra(c, datos); if (mal) return mal; }
  if (tabla === 'movimientos') { const mal = await desgloseQueNoCuadra(c, datos, null); if (mal) return mal; }
  { const mal = await revisarCostos(c, tabla, datos, null); if (mal) return mal; }

  const fila = await stub(c).crear(tabla, datos, { app: c.get('app'), usuario_id: quien.usuario_id, correo: c.get('sesion')?.correo ?? null });
  return ok(c, podar(quien, tabla, fila), 201);
});

/** 0.117.0 · Un monto nuevo en un pago facturado: si tiene UNA factura, se
 *  cambia aquí con su liga y su IVA (`cambiarMontoFacturado`) y el resto del
 *  cambio sigue sin el monto ni el desglose; con varias, o pasando del total
 *  de la factura, se dice por qué no. Sin ligas, como siempre. */
async function montoDeUnFacturado(c: Ctx, datos: Record<string, unknown>, id: string) {
  if (datos.monto === undefined || datos.monto === null) return null;
  const previo = await stub(c).obtener('movimientos', id);
  if (!previo || !(previo.facturado === true || previo.facturado === 1) || Number(datos.monto) === Number(previo.monto)) return null;
  const r = await stub(c).cambiarMontoFacturado(id, Math.round(Number(datos.monto)));
  if ('sin_ligas' in r) return null;
  if ('error' in r) return err(c, r.error, 409, r.detalle);
  for (const k of ['monto', 'subtotal', 'iva', 'retenciones', 'tasa_iva']) delete datos[k];
  return null;
}

/* 0.105.0 · Un concepto de cobro (Mike, 18-nov-2026): de un proyecto que
 * existe, con descripción, y una cantidad que sea un número mayor que cero.
 * El precio unitario ya lo revisó `revisarDinero` (centavos, entero); puede
 * ser negativo: un descuento también es un concepto. */
/* 0.107.0 · El desglose de un movimiento CUADRA: `subtotal + iva −
 * retenciones = monto`. Lo pidió dash101 en el muro (18-nov-2026) después de
 * encontrar en HOLCIM dos parcialidades que cargaban cada una el IVA completo
 * de su factura. Sin factura no hay desglose: el subtotal es el monto y el
 * IVA cero, y eso lo pone la API (la regla de `desglosar` desde la 0009).
 * Sólo se revisa cuando la escritura toca el dinero: cambiar la descripción
 * de un movimiento viejo que no cuadra no lo bloquea. */
async function desgloseQueNoCuadra(c: Ctx, datos: Record<string, unknown>, id: string | null) {
  if (!['monto', 'subtotal', 'iva', 'retenciones', 'facturado'].some((k) => datos[k] !== undefined)) return null;
  const previo = id ? ((await stub(c).obtener('movimientos', id)) ?? {}) : {};
  const m = { ...previo, ...datos } as Record<string, unknown>;
  const facturado = m.facturado === true || m.facturado === 1;
  if (!facturado) {
    if (m.monto !== undefined && m.monto !== null) Object.assign(datos, { subtotal: Number(m.monto), iva: 0, retenciones: 0, tasa_iva: 0 });
    return null;
  }
  if ((m.subtotal === undefined || m.subtotal === null) && (m.iva === undefined || m.iva === null)) return null;
  const [monto, subtotal, iva, retenciones] = [m.monto, m.subtotal, m.iva, m.retenciones].map((x) => Math.round(Number(x ?? 0)));
  if (subtotal + iva - retenciones !== monto) {
    return err(c, 'desglose_no_cuadra', 400, { monto, subtotal, iva, retenciones, regla: 'subtotal + iva − retenciones = monto' });
  }
  return null;
}

async function conceptoQueNoCuadra(c: Ctx, datos: Record<string, unknown>, nuevo: boolean) {
  if (datos.cantidad !== undefined) {
    const n = Number(datos.cantidad);
    if (!Number.isFinite(n) || n <= 0) return err(c, 'datos_invalidos', 400, { campo: 'cantidad', recibido: datos.cantidad, regla: 'número mayor que cero' });
  }
  // 0.108.0 · Producto O descripción: un concepto sin ninguno no dice qué se cobra.
  const vacio = (k: string) => !String(datos[k] ?? '').trim();
  if (nuevo ? vacio('nombre') && vacio('descripcion')
    : datos.descripcion !== undefined && datos.nombre !== undefined && vacio('nombre') && vacio('descripcion')) {
    return err(c, 'datos_invalidos', 400, { falta: ['nombre o descripcion'] });
  }
  if (!nuevo && datos.descripcion !== undefined && datos.nombre === undefined && vacio('descripcion')) {
    const id = c.req.param('id');
    const antes = id ? await stub(c).obtener('conceptos', id) : null;
    if (antes && !String(antes.nombre ?? '').trim()) return err(c, 'datos_invalidos', 400, { falta: ['nombre o descripcion'] });
  }
  if (datos.nombre !== undefined && String(datos.nombre ?? '').trim().length > 200) {
    return err(c, 'datos_invalidos', 400, { campo: 'nombre', regla: 'a lo más 200 letras' });
  }
  if (nuevo) {
    const p = await stub(c).obtener('proyectos', String(datos.proyecto_id));
    if (!p) return err(c, 'no_encontrado', 404, { proyecto_id: datos.proyecto_id });
  }
  return null;
}

/* 0.54.0 · Los datos con los que se le PAGA a un proveedor se revisan al
 * escribirlos, no cuando ya rebotó la transferencia. La CLABE lleva su dígito
 * verificador (pesos 3, 7, 1); el RFC son 12 (moral) o 13 (física); el correo
 * tiene arroba y punto. Vacío se acepta: son opcionales. Se normalizan (sin
 * espacios; RFC en mayúsculas) para que dos altas del mismo proveedor no
 * difieran por un espacio. */
export function clabeValida(c: string): boolean {
  if (!/^\d{18}$/.test(c)) return false;
  const pesos = [3, 7, 1];
  let suma = 0;
  for (let i = 0; i < 17; i++) suma += (Number(c[i]) * pesos[i % 3]) % 10;
  return (10 - (suma % 10)) % 10 === Number(c[17]);
}
/* 0.55.0 · Una cuenta del proveedor (0023): la CLABE se normaliza y se revisa
 * igual que en `proveedores`; el alias no va vacío. */
export function revisarCuenta(datos: Record<string, unknown>): Record<string, string> | null {
  const errores: Record<string, string> = {};
  if (datos.clabe !== undefined && datos.clabe !== null) {
    const c = String(datos.clabe).replace(/[\s-]/g, '');
    datos.clabe = c;
    if (!clabeValida(c)) errores.clabe = 'La CLABE no cuadra: son 18 dígitos y el último los verifica.';
  }
  if (datos.alias !== undefined && datos.alias !== null) {
    const a = String(datos.alias).trim().slice(0, 60);
    datos.alias = a;
    if (!a) errores.alias = 'Ponle un alias a la cuenta para saber cuál es.';
  }
  return Object.keys(errores).length ? errores : null;
}

export function revisarProveedor(datos: Record<string, unknown>): Record<string, string> | null {
  const errores: Record<string, string> = {};
  const texto = (k: string) => (datos[k] === undefined || datos[k] === null ? undefined : String(datos[k]).trim());
  const clabe = texto('clabe');
  if (clabe !== undefined) {
    const limpia = clabe.replace(/[\s-]/g, '');
    if (limpia && !clabeValida(limpia)) errores.clabe = 'La CLABE son 18 dígitos y no cuadra su dígito verificador.';
    datos.clabe = limpia || null;
  }
  const rfc = texto('rfc');
  if (rfc !== undefined) {
    const limpio = rfc.toUpperCase().replace(/[\s-]/g, '');
    if (limpio && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(limpio)) errores.rfc = 'El RFC son 12 o 13 caracteres: letras, fecha y homoclave.';
    datos.rfc = limpio || null;
  }
  const correo = texto('correo');
  if (correo !== undefined) {
    const limpio = correo.toLowerCase();
    if (limpio && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(limpio)) errores.correo = 'Escribe un correo válido.';
    datos.correo = limpio || null;
  }
  const maps = texto('maps_url');
  if (maps !== undefined) {
    if (maps && !/^https:\/\/(www\.google\.[a-z.]+\/maps|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl\/maps|www\.waze\.com)/i.test(maps)) errores.maps_url = 'Pega la liga que comparte Google Maps (empieza con https://maps.app.goo.gl o https://www.google.com/maps).';
    datos.maps_url = maps || null;
  }
  for (const k of ['banco', 'beneficiario', 'direccion', 'telefono', 'nombre']) {
    const v = texto(k);
    if (v !== undefined) datos[k] = v || (k === 'nombre' ? v : null);
  }
  /* 0.68.0 · El tipo es uno de dos (Mike, 5-oct: «en proveedores hay 2 tipos:
   * 1. materiales 2. servicios»). Un contratista es un proveedor de servicios. */
  const tipo = texto('tipo');
  if (tipo !== undefined) {
    const limpio = tipo.toLowerCase();
    if (limpio && !TIPOS_PROVEEDOR.includes(limpio as TipoProveedor)) errores.tipo = 'El tipo del proveedor es «materiales» o «servicios».';
    datos.tipo = limpio || 'materiales';
  }
  return Object.keys(errores).length ? errores : null;
}

/** 0.57.0 · Un accionista: nombre con algo, participación entre 0 y 100 si
 *  viene, y RFC y correo con la misma vara que un proveedor. Normaliza igual
 *  (RFC en mayúsculas, correo en minúsculas, vacíos a NULL). */
export function revisarAccionista(datos: Record<string, unknown>): Record<string, string> | null {
  const errores = revisarProveedor(datos) ?? {};
  if (datos.nombre !== undefined && !String(datos.nombre).trim()) errores.nombre = 'Escribe el nombre del accionista.';
  if (datos.porcentaje !== undefined && datos.porcentaje !== null && datos.porcentaje !== '') {
    const n = Number(datos.porcentaje);
    if (!Number.isFinite(n) || n < 0 || n > 100) errores.porcentaje = 'La participación es un número entre 0 y 100.';
    else datos.porcentaje = n;
  } else if (datos.porcentaje === '') datos.porcentaje = null;
  return Object.keys(errores).length ? errores : null;
}

rutas.patch('/:o/:tabla/:id', async (c) => {
  const tabla = c.req.param('tabla')!;
  if (!esTabla(tabla)) return err(c, 'tabla_desconocida', 404, { tabla });
  const quien = c.get('quien');
  if (quien.clase === 'cliente') return err(c, 'sin_permiso', 403);
  if ((APPEND_ONLY as string[]).includes(tabla)) return err(c, 'sin_permiso', 403, { motivo: `${tabla} es append-only` });
  // Los ajustes son configuración de la app: los toca quien es de la empresa,
  // no el personal de piso ni un cliente. La lectura lo pide igual (puedeLeer).
  if (tabla === 'ajustes' && quien.clase !== 'miembro') {
    return err(c, 'sin_permiso', 403, { motivo: 'los ajustes son configuracion de la app: solo miembros de la empresa' });
  }
  const ajeno = ajusteAjeno(c, tabla, c.req.param('id')!);
  if (ajeno) return ajeno;
  if (tabla === 'partidas') { const del = await partidaDelCronograma(c, c.req.param('id')!); if (del) return del; }

  const datos = sinNegocio(await c.req.json<Record<string, unknown>>().catch(() => ({}) as never));
  const veredicto = revisarEscritura(tabla, c.get('app'), Object.keys(datos));
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);

  const malDinero = revisarDinero(tabla, datos);
  if (malDinero) return err(c, 'dinero_no_entero', 400, malDinero);

  const malProveedor = tabla === 'proveedores' ? revisarProveedor(datos) : tabla === 'proveedor_cuentas' ? revisarCuenta(datos) : tabla === 'accionistas' ? revisarAccionista(datos) : null;
  if (malProveedor) return err(c, 'datos_invalidos', 400, { errores: malProveedor });
  if (tabla === 'clientes') { const repetido = await correoDeOtroCliente(c, datos, c.req.param('id')!); if (repetido) return repetido; }
  if (tabla === 'movimiento_items') { const mal = await anticipoQueNoCuadra(c, datos, c.req.param('id')!); if (mal) return mal; }
  if (tabla === 'plan_pagos') { const mal = await parcialidadQueNoCuadra(c, datos, c.req.param('id')!); if (mal) return mal; }
  if (tabla === 'conceptos') { const mal = await conceptoQueNoCuadra(c, datos, false); if (mal) return mal; }
  if (tabla === 'plantillas_presupuesto') { const mal = plantillaQueNoCuadra(c, datos); if (mal) return mal; }
  if (tabla === 'movimientos') { const mal = await montoDeUnFacturado(c, datos, c.req.param('id')!); if (mal) return mal; }
  if (tabla === 'movimientos') { const mal = await desgloseQueNoCuadra(c, datos, c.req.param('id')!); if (mal) return mal; }
  { const mal = await revisarCostos(c, tabla, datos, c.req.param('id')!); if (mal) return mal; }

  /* 0.46.0 · Una cotización aprobada es lo que se vendió: sus piezas ya están
   * en el proyecto. Si se pudiera seguir editando, el papel y la obra dirían
   * cosas distintas. Para cambiarla se hace otra corrida. Y `aceptada` sólo
   * la pone la aprobación, que es la que crea las piezas. */
  if (tabla === 'cotizaciones') {
    const actual = await stub(c).obtener('cotizaciones', c.req.param('id')!);
    if (actual?.estado === 'aceptada') {
      return err(c, 'ya_aprobada', 409, { motivo: 'una cotización aprobada ya no se edita; para cambiarla se hace otra corrida' });
    }
    if (datos.estado === 'aceptada') {
      return err(c, 'datos_invalidos', 400, { estado: 'aceptada solo la pone POST /orgs/:o/cotizaciones/:id/aprobar' });
    }
  }

  const fila = await stub(c).actualizar(tabla, c.req.param('id')!, datos, { app: c.get('app'), usuario_id: quien.usuario_id, correo: c.get('sesion')?.correo ?? null });
  if (!fila) return err(c, 'no_encontrado', 404);
  return ok(c, podar(quien, tabla, fila));
});

rutas.delete('/:o/:tabla/:id', async (c) => {
  const tabla = c.req.param('tabla')!;
  if (!esTabla(tabla)) return err(c, 'tabla_desconocida', 404, { tabla });
  const quien = c.get('quien');
  if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403);
  // Un ítem no se borra: se cancela. Si se borrara, el historial y el saldo
  // dejarían de cuadrar y nadie sabría por qué.
  if (tabla === 'items') return err(c, 'items_nunca_se_borran', 403, { en_su_lugar: 'POST /orgs/:o/items/:id/sacar' });
  if ((APPEND_ONLY as string[]).includes(tabla)) return err(c, 'sin_permiso', 403, { motivo: `${tabla} es append-only` });
  const ajeno = ajusteAjeno(c, tabla, c.req.param('id')!);
  if (ajeno) return ajeno;
  if (tabla === 'partidas') { const del = await partidaDelCronograma(c, c.req.param('id')!); if (del) return del; }

  const veredicto = revisarEscritura(tabla, c.get('app'), []);
  if (!veredicto.ok) return err(c, veredicto.error, 403, veredicto.detalle);

  /* 0.81.0 · Lo de cost101 dice QUIÉN lo usa, para que la pantalla lo pueda
   * explicar: «se usa en Muro de tablaroca y 3 más». Y cost101 sólo borra
   * productos que él armó. */
  if (tabla === 'costos_base' || tabla === 'cuadrillas' || tabla === 'productos') {
    if (tabla === 'productos' && c.get('app') === 'cost101') {
      const p = await stub(c).obtener('productos', c.req.param('id')!);
      if (p && !p.apu) return err(c, 'sin_permiso', 403, { motivo: 'ese producto no se armó en cost101' });
      if (p && p.estado === 'aprobado' && !dirige(c)) return err(c, 'sin_permiso', 403, { motivo: 'un producto aprobado lo borra quien dirige la empresa' });
    }
    const usos = await stub(c).usosEnCostos(tabla, c.req.param('id')!);
    if (usos.length) return err(c, 'en_uso', 409, { tabla, usado_en: usos, motivo: 'otra receta lo usa; primero se quita de ahí' });
  }

  // Las llaves foráneas del OrgDB se aplican: un proyecto con ítems o
  // movimientos no se va. Eso es un 409 que la app puede explicar, no un 500.
  const fue = await stub(c).borrar(tabla, c.req.param('id')!);
  if (fue === 'en_uso') return err(c, 'en_uso', 409, { tabla, motivo: 'otras filas apuntan a esta; primero se quitan o se cancelan ellas' });
  if (!fue) return err(c, 'no_encontrado', 404);
  return ok(c, { borrado: true });
});

/* ─────────────── ayudas ─────────────── */

function puedeLeer(c: Ctx, tabla: string) {
  if (!esTabla(tabla)) return err(c, 'tabla_desconocida', 404, { tabla, tablas: Object.keys(DEFS) });
  const quien = c.get('quien');
  // Un cliente sólo abre /peek. Hasta el 12-sep aquí había una lista blanca
  // (items, proyectos, clientes, archivos) que la fase 1 dejó por si el
  // portal las pedía sueltas; el portal pide /peek y nada más, y `archivos`
  // ni siquiera se acotaba al cliente. Lo que un cliente puede ver ya viene
  // sumado y filtrado en /peek: abrir tablas sueltas es dar más de lo que se
  // enseña, y eso es lo que se cierra.
  if (quien.clase === 'cliente') {
    return err(c, 'sin_permiso', 403, { motivo: 'un cliente solo abre /peek' });
  }
  if (quien.clase === 'personal' && !quien.ve_dinero && (TABLAS_DINERO as string[]).includes(tabla)) {
    return err(c, 'sin_permiso', 403, { motivo: 'esta persona no ve dinero' });
  }
  // Las partidas son costos: lo acordado con cada proveedor. Las ven owner,
  // admin y socio; staff, personal y cliente no, ni por lista ni por id.
  if (tabla === 'partidas' && !quien.ve_costos) {
    return err(c, 'sin_permiso', 403, { motivo: 'las partidas son costos: solo owner, admin y socio' });
  }
  // Los ajustes son configuración de la app, y ahí vive la lista de precios de
  // quote101, que son costos. No es dato de piso: ni personal ni clientes.
  if (tabla === 'ajustes' && quien.clase !== 'miembro') {
    return err(c, 'sin_permiso', 403, { motivo: 'los ajustes son configuracion de la app: solo miembros de la empresa' });
  }
  // 0.81.0 · Los costos base y las cuadrillas son lo que la empresa paga:
  // sólo sus miembros, y sólo desde la app que los arma o la que cotiza.
  if (tabla === 'costos_base' || tabla === 'cuadrillas') {
    if (quien.clase !== 'miembro') return err(c, 'sin_permiso', 403, { motivo: 'los costos los ven los miembros de la empresa' });
    if (!APPS_DE_COSTOS.has(c.get('app'))) return err(c, 'sin_permiso', 403, { motivo: 'los costos se leen desde cost101 o quote101', app: c.get('app') });
  }
  return null;
}

/** Un ajuste sólo lo abre su propia app. El `id` es `app:clave` y lo armó la
 *  API al crearlo, así que el prefijo es prueba de quién es: no hay que
 *  consultar la fila para saberlo, y una fila que no existe no se distingue de
 *  una ajena —404 en los dos casos, que es lo que hay que contestar—. */
function ajusteAjeno(c: Ctx, tabla: string, id: string) {
  if (tabla !== 'ajustes') return null;
  if (id.startsWith(c.get('app') + ':')) return null;
  return err(c, 'no_encontrado', 404);
}

/** Quita de la fila lo que quien pregunta no tiene por qué ver. */
function podar(quien: Quien, tabla: Tabla, fila: Record<string, unknown>): Record<string, unknown> {
  const f = { ...fila };
  if (tabla === 'proyectos' && !quien.ve_costos) {
    delete f.pagado_prov;
    delete f.compromiso;
  }
  /* 0.81.0 · La receta y su desglose son costos (cuánto de material, cuánto
   * de mano de obra, qué utilidad): al personal de piso se le da el producto
   * y su precio, no cómo se forma. */
  if (tabla === 'productos' && quien.clase !== 'miembro') {
    delete f.apu;
    delete f.desglose;
    delete f.historial;
  }
  if (!quien.ve_dinero) {
    if (tabla === 'items') delete f.monto;
    if (tabla === 'proyectos') {
      delete f.precio_venta;
      delete f.cobrado;
    }
  }
  return f;
}

/** Dinero en centavos, INTEGER. Un flotante aquí se convierte, tarde, en la
 *  peor migración que hay: la de dinero ya guardado. */
function revisarDinero(tabla: Tabla, datos: Record<string, unknown>): Record<string, unknown> | null {
  for (const col of columnasDinero(tabla)) {
    const v = datos[col];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      return { campo: col, recibido: v, regla: 'centavos, INTEGER. $150,000.00 es 15000000' };
    }
  }
  return null;
}

export default rutas;

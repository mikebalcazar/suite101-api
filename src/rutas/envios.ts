/* El estado de cuenta con liga (0.118.0). Ver src/envios-db.ts.
 *
 *   POST /orgs/:o/proyectos/:id/envios   congela el estado de cuenta del proyecto y da la liga
 *   POST /orgs/:o/clientes/:id/envios    lo mismo, del estado de cuenta del cliente
 *   GET  /orgs/:o/proyectos/:id/envios   las ligas del proyecto, con su resumen
 *   GET  /orgs/:o/clientes/:id/envios    las del cliente
 *   GET  /orgs/:o/envios/:id             una liga con su bitácora
 *   POST /orgs/:o/envios/:id/revocar     la liga deja de abrir
 *
 *   GET  /publico/envios/:token          PÚBLICA: lo congelado, y se anota la petición
 *   POST /publico/envios/:token/evento   PÚBLICA: vista, imprimió o tiempo
 *
 * Las dos de /publico/ son la única puerta sin sesión que enseña datos de una
 * empresa: van bajo su propio prefijo para que se vean a simple vista y nadie
 * les cuelgue nada por descuido. Contestan igual a un token que no existe y a
 * uno de otra empresa, para no decir cuáles existen. */

import { Hono } from 'hono';
import { err, ok, type Ctx, type Vars } from '../http';
import type { Env } from '../entorno';
import type { ApiOrgDB } from '../org-db';
import { secretoDe } from '../maestro';
import { VERSION_CONTRATO } from '../../schema/tipos';
import type { Visita } from '../envios-db';

type App = Hono<{ Bindings: Env; Variables: Vars }>;
const stub = (c: Ctx): ApiOrgDB => c.env.ORG.get(c.env.ORG.idFromName(c.get('org_id'))) as unknown as ApiOrgDB;
const deOrg = (env: Env, org: string): ApiOrgDB => env.ORG.get(env.ORG.idFromName(org)) as unknown as ApiOrgDB;
const esFalla = (r: unknown): r is { error: string; detalle?: unknown } => !!r && typeof r === 'object' && 'error' in r;

/** 22 caracteres de 62: ≈ 131 bits. Se tira el byte que sesgaría (≥ 248). */
export function tokenNuevo(): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let t = '';
  while (t.length < 22) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 248 && t.length < 22) t += abc[b % 62];
    }
  }
  return t;
}

export function montarEnvios(rutas: App): void {
  // Quien ve el dinero de la empresa: el estado de cuenta lleva dinero.
  const puede = (c: Ctx) => c.get('quien').clase === 'miembro' && c.get('quien').ve_dinero;

  for (const tipo of ['proyecto', 'cliente'] as const) {
    const tabla = tipo === 'proyecto' ? 'proyectos' : 'clientes';
    rutas.post(`/:o/${tabla}/:id/envios`, async (c) => {
      if (!puede(c)) return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
      const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      const token = tokenNuevo();
      await c.env.MASTER.prepare(`INSERT INTO envio_tokens (token, org_id, creado_at) VALUES (?, ?, ?)`)
        .bind(token, c.get('org_id'), new Date().toISOString()).run();
      const r = await stub(c).envios('crear', [{
        token, tipo, ref_id: c.req.param('id'), contrato: VERSION_CONTRATO, creado_por: c.get('quien').usuario_id,
        destinatario_nombre: b.destinatario_nombre, destinatario_correo: b.destinatario_correo, asunto: b.asunto, mensaje: b.mensaje,
      }]);
      if (esFalla(r)) {
        await c.env.MASTER.prepare(`DELETE FROM envio_tokens WHERE token = ?`).bind(token).run();
        return err(c, r.error, r.error === 'no_encontrado' ? 404 : 400, r.detalle);
      }
      return ok(c, { ...r, ruta: `/v/${token}` }, 201);
    });
    rutas.get(`/:o/${tabla}/:id/envios`, async (c) => {
      if (!puede(c)) return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
      const filas = await stub(c).envios('lista', [{ [`${tipo}_id`]: c.req.param('id') }]);
      return ok(c, { filas });
    });
  }

  rutas.get('/:o/envios/:id', async (c) => {
    if (!puede(c)) return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
    const r = await stub(c).envios('detalle', [c.req.param('id')]);
    return esFalla(r) ? err(c, r.error, 404, r.detalle) : ok(c, r);
  });

  rutas.post('/:o/envios/:id/revocar', async (c) => {
    if (!puede(c)) return err(c, 'sin_permiso', 403, { motivo: 'el estado de cuenta lleva dinero' });
    const r = await stub(c).envios('revocar', [c.req.param('id')]);
    return esFalla(r) ? err(c, r.error, 404, r.detalle) : ok(c, r);
  });
}

/* ─────────────── la puerta pública ─────────────── */

/** Quién abre, sin guardar su IP: la huella es un HMAC de IP + navegador con
 *  el secreto de la suite. Ciudad, región y país: primero los `X-Visitante-*`
 *  que pone el proxy de dash101 con lo que Cloudflare sabe de quien abrió (por
 *  el service binding, el `cf` que llega aquí puede ser el del servidor, no el
 *  de la persona); si no vienen, los de Cloudflare. Quien llame a la API
 *  directo con esas cabeceras sólo puede falsear su propia línea. */
async function visitaDe(c: Ctx, extra: Record<string, unknown> = {}): Promise<Visita> {
  const h = (n: string) => c.req.header(n) ?? '';
  const cf = (c.req.raw as Request & { cf?: Record<string, unknown> }).cf;
  const ip = h('X-Visitante-Ip') || h('CF-Connecting-IP') || 'sin-ip';
  const ua = h('User-Agent');
  const llave = await crypto.subtle.importKey('raw', new TextEncoder().encode(await secretoDe(c.env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const firma = new Uint8Array(await crypto.subtle.sign('HMAC', llave, new TextEncoder().encode(`envios|${ip}|${ua}`)));
  const huella = [...firma.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const decod = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
  return {
    huella,
    origen: c.req.query('d') === 'pdf' || extra.origen === 'pdf' ? 'pdf' : 'liga',
    ciudad: decod(h('X-Visitante-Ciudad')) || (cf?.city as string) || null,
    region: decod(h('X-Visitante-Region')) || (cf?.region as string) || null,
    pais: h('X-Visitante-Pais') || (cf?.country as string) || null,
    ...delNavegador(ua),
    segundos: typeof extra.segundos === 'number' ? extra.segundos : null,
    nombre: typeof extra.nombre === 'string' ? extra.nombre : null,
    correo: typeof extra.correo === 'string' ? extra.correo : null,
  };
}

/** Navegador y sistema, en palabras, del User-Agent. */
export function delNavegador(ua: string): { navegador: string; sistema: string; es_movil: boolean } {
  const navegador = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Otro';
  const sistema = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Otro';
  return { navegador, sistema, es_movil: /Mobi|iPhone|Android/.test(ua) };
}

async function orgDelToken(env: Env, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9]{22}$/.test(token)) return null;
  const r = await env.MASTER.prepare(`SELECT org_id FROM envio_tokens WHERE token = ?`).bind(token).first<{ org_id: string }>();
  return r?.org_id ?? null;
}

const ESTADO: Record<string, number> = { no_encontrado: 404, liga_revocada: 410, liga_caducada: 410, demasiados: 429, evento_invalido: 400 };

export const publico: App = new Hono<{ Bindings: Env; Variables: Vars }>();

publico.get('/envios/:token', async (c) => {
  const token = c.req.param('token');
  const org = await orgDelToken(c.env, token);
  if (!org) return err(c, 'no_encontrado', 404);
  const r = await deOrg(c.env, org).envios('abrir', [token, await visitaDe(c)]);
  if (esFalla(r)) return err(c, r.error, ESTADO[r.error] ?? 400, r.detalle);
  c.header('Cache-Control', 'no-store');
  return ok(c, r);
});

publico.post('/envios/:token/evento', async (c) => {
  const token = c.req.param('token');
  const org = await orgDelToken(c.env, token);
  if (!org) return err(c, 'no_encontrado', 404);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const r = await deOrg(c.env, org).envios('evento', [token, b.tipo, await visitaDe(c, b)]);
  if (esFalla(r)) return err(c, r.error, ESTADO[r.error] ?? 400, r.detalle);
  return ok(c, r);
});

/* 0.118.0 · El estado de cuenta con liga.
 *
 * Mike, 11-dic-2026: «se genera un link del PDF del estado de cuenta de ese
 * momento en esa fecha. Y que ese link tenga todos los rastreos posibles para
 * revisar que ya lo hayan revisado o abierto y quién lo abrió y cuándo», y
 * «quiero saber cuando descargan el PDF (…) cuándo y en dónde». Lo que se
 * mide aquí es lo de §12 del encargo: los números congelados y los de la
 * pantalla dicen lo mismo, no se mueven después, cada dispositivo se cuenta
 * una vez, una petición sin vista no cuenta, imprimir se anota, una liga
 * revocada se niega con palabras, un token inventado no dice si existe, y la
 * bitácora no se edita por ningún lado. */

import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const CORREO = 'mike@forespot.com';
const ORG = 'envios-con-liga';
let galleta = '';

async function o(ruta: string, op: { method?: string; json?: unknown; sinSesion?: boolean; cabeceras?: Record<string, string> } = {}) {
  const h: Record<string, string> = { ...(op.cabeceras ?? {}) };
  if (!op.sinSesion) { h['X-App'] = 'dash101'; if (galleta) h.Cookie = galleta; }
  if (op.json !== undefined) h['Content-Type'] = 'application/json';
  const url = /^\/(auth|admin|publico)/.test(ruta) ? ruta : `/orgs/${ORG}${ruta}`;
  const r = await SELF.fetch(`https://api.local${url}`, { method: op.method ?? 'GET', headers: h, body: op.json === undefined ? undefined : JSON.stringify(op.json) });
  const puesta = r.headers.get('Set-Cookie');
  if (puesta && !op.sinSesion) galleta = puesta.split(';')[0];
  return { estado: r.status, ...(await r.json() as Record<string, any>) } as { estado: number; [k: string]: any };
}
async function crea(ruta: string, json: Record<string, unknown>) {
  const r = await o(ruta, { method: 'POST', json });
  expect(r.estado, `${ruta}: ${JSON.stringify(r)}`).toBe(201);
  return String(r.data.id);
}
/** Alguien abriendo la liga desde un navegador: sin sesión, sin X-App. */
const desde = (ua: string, ip: string, ciudad = 'Monterrey') => ({ 'User-Agent': ua, 'X-Visitante-Ip': ip, 'X-Visitante-Ciudad': encodeURIComponent(ciudad), 'X-Visitante-Pais': 'MX' });
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0';
const abrir = (token: string, cab: Record<string, string>, d = '') => o(`/publico/envios/${token}${d}`, { sinSesion: true, cabeceras: cab });
const evento = (token: string, cab: Record<string, string>, json: Record<string, unknown>) => o(`/publico/envios/${token}/evento`, { method: 'POST', sinSesion: true, cabeceras: cab, json });

let cliente = '', cuenta = '', obra = '', token = '', envio = '';

beforeAll(async () => {
  const c = await o('/auth/codigo', { method: 'POST', json: { correo: CORREO } });
  await o('/auth/entrar', { method: 'POST', json: { correo: CORREO, codigo: c.data.codigo_prueba } });
  const alta = await SELF.fetch('https://api.local/admin/orgs', { method: 'POST', headers: { 'X-App': 'master101', Cookie: galleta, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: ORG, nombre: 'Envíos con liga', plan: 'pro', duena_correo: CORREO }) });
  expect([201, 409]).toContain(alta.status);
  cliente = await crea('/clientes', { nombre: 'IMA Patrimonial', rfc: 'IPA150629LBA' });
  cuenta = await crea('/cuentas', { nombre: 'Banco', tipo: 'banco' });
  obra = await crea('/proyectos', { cliente_id: cliente, nombre: 'HOLCIM', estado: 'activo' });
  await crea('/conceptos', { proyecto_id: obra, descripcion: 'Muro de bienvenida', cantidad: 1, precio_unitario: 300_000_00 });
  await crea('/movimientos', { tipo: 'ingreso', monto: 116_000_00, fecha: '2026-11-20', cuenta_id: cuenta, proyecto_id: obra });
});

describe('la liga del estado de cuenta del proyecto', () => {
  it('congela lo mismo que dice la pantalla en ese segundo', async () => {
    const pantalla = (await o(`/proyectos/${obra}/estado`)).data;
    const r = await o(`/proyectos/${obra}/envios`, { method: 'POST', json: { destinatario_nombre: 'Contador de IMA', destinatario_correo: 'contador@ejemplo.mx' } });
    expect(r.estado, JSON.stringify(r)).toBe(201);
    token = r.data.token; envio = r.data.id;
    expect(token).toMatch(/^[A-Za-z0-9]{22}$/);
    expect(r.data.ruta).toBe(`/v/${token}`);
    expect(r.data).not.toHaveProperty('snapshot');
    const v = await abrir(token, desde(IPHONE, '10.0.0.1'));
    expect(v.estado, JSON.stringify(v)).toBe(200);
    const { generado_at: _a, ...congelado } = v.data.snapshot.estado;
    const { generado_at: _b, ...ahora } = pantalla;
    expect(congelado, 'renglón por renglón, lo mismo que la pantalla').toEqual(ahora);
    expect(v.data.snapshot.estado.totales.cobrado).toBe(pantalla.totales.cobrado);
  });

  it('meterle un pago al proyecto no mueve ni un centavo de la liga', async () => {
    const antes = (await abrir(token, desde(IPHONE, '10.0.0.1'))).data.snapshot.estado.totales;
    await crea('/movimientos', { tipo: 'ingreso', monto: 50_000_00, fecha: '2026-12-10', cuenta_id: cuenta, proyecto_id: obra });
    expect((await o(`/proyectos/${obra}/estado`)).data.totales.cobrado, 'la pantalla sí se movió').not.toBe(antes.cobrado);
    expect((await abrir(token, desde(IPHONE, '10.0.0.1'))).data.snapshot.estado.totales).toEqual(antes);
  });

  it('tres navegadores son tres dispositivos; una petición sin vista no cuenta', async () => {
    for (const [ua, ip, ciudad] of [[IPHONE, '10.0.0.1', 'Monterrey'], [MAC, '10.0.0.2', 'Ciudad de México'], [WIN, '10.0.0.3', 'Guadalajara']]) {
      expect((await abrir(token, desde(ua, ip, ciudad))).estado).toBe(200);
      expect((await evento(token, desde(ua, ip, ciudad), { tipo: 'vista', segundos: 3 })).estado).toBe(200);
    }
    // El antivirus del correo: pide la página y nunca la ve.
    expect((await abrir(token, desde('Mozilla/5.0 (compatible; Barracuda)', '10.9.9.9', 'Ashburn'))).estado).toBe(200);
    const d = (await o(`/envios/${envio}`)).data;
    expect(d).toMatchObject({ n_vistas: 3, dispositivos: 3 });
    expect(d.ciudades).toEqual(['Ciudad de México', 'Guadalajara', 'Monterrey']);
    const robots = d.aperturas.filter((x: any) => x.robot);
    expect(robots.map((x: any) => x.ciudad), 'sólo el antivirus queda como robot').toEqual(['Ashburn']);
    const iphone = d.aperturas.find((x: any) => x.tipo_evento === 'vista' && x.sistema === 'iPhone');
    expect(iphone).toMatchObject({ navegador: 'Safari', es_movil: true, pais: 'MX' });
    expect(JSON.stringify(d), 'la IP no se guarda').not.toContain('10.0.0.1');
  });

  it('imprimir o guardar el PDF se anota, y abrirla desde la liga del PDF guardado también', async () => {
    expect((await evento(token, desde(MAC, '10.0.0.2'), { tipo: 'imprimio' })).estado).toBe(200);
    expect((await abrir(token, desde(MAC, '10.0.0.2'), '?d=pdf')).estado).toBe(200);
    expect((await evento(token, desde(MAC, '10.0.0.2'), { tipo: 'vista', origen: 'pdf', segundos: 2 })).estado).toBe(200);
    expect((await evento(token, desde(MAC, '10.0.0.2'), { tipo: 'tiempo', segundos: 95 })).estado).toBe(200);
    const d = (await o(`/envios/${envio}`)).data;
    expect(d).toMatchObject({ impresiones: 1, desde_pdf: 1, segundos: 95 });
    expect((await evento(token, desde(MAC, '10.0.0.2'), { tipo: 'peticion' })).estado, 'la petición la anota sólo el servidor').toBe(400);
  });

  it('la lista del proyecto trae la liga con su resumen', async () => {
    const l = (await o(`/proyectos/${obra}/envios`)).data.filas;
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ id: envio, token, destinatario_nombre: 'Contador de IMA', dispositivos: 3, impresiones: 1 });
  });

  it('el estado de cuenta del cliente también se manda con liga', async () => {
    const r = await o(`/clientes/${cliente}/envios`, { method: 'POST', json: {} });
    expect(r.estado, JSON.stringify(r)).toBe(201);
    const v = await abrir(r.data.token, desde(IPHONE, '10.0.0.1'));
    expect(v.data.tipo).toBe('cliente');
    expect(v.data.snapshot.cliente.cliente.nombre ?? v.data.snapshot.cliente.nombre).toBeTruthy();
    expect(v.data.snapshot.proyectos.map((p: any) => p.proyecto.id)).toEqual([obra]);
    expect((await o(`/clientes/${cliente}/envios`)).data.filas).toHaveLength(1);
  });
});

describe('lo que no se puede', () => {
  it('una liga revocada se niega con palabras', async () => {
    expect((await o(`/envios/${envio}/revocar`, { method: 'POST' })).estado).toBe(200);
    const r = await abrir(token, desde(IPHONE, '10.0.0.1'));
    expect(r.estado).toBe(410);
    expect(r.error).toBe('liga_revocada');
    expect(r).not.toHaveProperty('data');
  });

  it('un token inventado no dice si existe', async () => {
    const a = await abrir('AAAAAAAAAAAAAAAAAAAAAA', desde(IPHONE, '10.0.0.1'));
    const b = await abrir('no-es-un-token', desde(IPHONE, '10.0.0.1'));
    expect([a.estado, b.estado]).toEqual([404, 404]);
    expect(a.error).toBe(b.error);
  });

  it('la bitácora no se edita ni se borra por el CRUD, y las ligas no se leen sin sesión', async () => {
    expect((await o('/envio_aperturas/cualquiera', { method: 'PATCH', json: { ciudad: 'Otra' } })).estado).toBe(404);
    expect((await o('/envio_aperturas/cualquiera', { method: 'DELETE' })).estado).toBe(404);
    expect((await o('/envios', { method: 'POST', json: { token: 'x' } })).estado).toBe(404);
    const sin = await o(`/proyectos/${obra}/envios`, { sinSesion: true });
    expect(sin.estado).toBeGreaterThanOrEqual(400);
  });

  it('demasiadas en un minuto desde el mismo dispositivo: espera', async () => {
    const r = await o(`/proyectos/${obra}/envios`, { method: 'POST', json: {} });
    const t = r.data.token;
    let ultimo = 0;
    for (let i = 0; i < 31; i++) ultimo = (await evento(t, desde(WIN, '10.0.0.7'), { tipo: 'vista', segundos: 2 })).estado;
    expect(ultimo).toBe(429);
  });
});

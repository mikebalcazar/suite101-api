/* 0.117.0 · Un pago por exactamente el SUBTOTAL de su factura se pregunta.
 *
 * Mike, 8-dic-2026: «revisa todos los lugares de donde se pueden ligar
 * facturas (…) Estoy viendo que algunas veces depende de en qué ventana lo
 * ingrese, los considera con IVA y a veces sin IVA (…) uno era de 75k más IVA
 * y lo tomó como 75k ya con IVA incluido». Las cinco pantallas de dash ligan
 * por `POST /fiscal/cfdi/:id/ligar`, y la regla es una: el monto del pago es
 * lo que entró, con IVA. Con $75,000 contra A-788 ($75,000 + IVA) se ligaba
 * callado como abono y el IVA salía de adentro de los $75,000. Con botones,
 * Mike escogió «Preguntar al ligar». */

import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const CORREO = 'mike@forespot.com';
const ORG = 'ligar-el-subtotal';
let galleta = '';

async function o(ruta: string, op: { method?: string; json?: unknown } = {}) {
  const h: Record<string, string> = { 'X-App': 'dash101' };
  if (galleta) h.Cookie = galleta;
  if (op.json !== undefined) h['Content-Type'] = 'application/json';
  const r = await SELF.fetch(`https://api.local${ruta.startsWith('/auth') || ruta.startsWith('/admin') ? ruta : `/orgs/${ORG}${ruta}`}`, {
    method: op.method ?? 'GET', headers: h, body: op.json === undefined ? undefined : JSON.stringify(op.json),
  });
  const puesta = r.headers.get('Set-Cookie');
  if (puesta) galleta = puesta.split(';')[0];
  return { estado: r.status, ...(await r.json() as Record<string, any>) } as { estado: number; [k: string]: any };
}
async function crea(ruta: string, json: Record<string, unknown>) {
  const r = await o(ruta, { method: 'POST', json });
  expect(r.estado, `${ruta}: ${JSON.stringify(r)}`).toBe(201);
  return String(r.data.id);
}

let cuenta = '', obra = '', n = 0;
/** Una factura de $75,000 + IVA = $87,000 y un cobro por `monto` en la obra. */
async function facturaYPago(monto: number) {
  n++;
  const f = await crea('/fiscal/cfdi', { tipo: 'ingreso', rfc: 'IPA150629LBA', uuid: `EEEEEEEE-0000-4000-8000-00000000078${n}`, subtotal: 75_000_00, iva: 12_000_00, total: 87_000_00, fecha: '2026-11-27' });
  const m = await crea('/movimientos', { tipo: 'ingreso', monto, fecha: '2026-12-07', cuenta_id: cuenta, proyecto_id: obra });
  return { f, m };
}
const ligar = (f: string, json: Record<string, unknown>) => o(`/fiscal/cfdi/${f}/ligar`, { method: 'POST', json });
const mov = async (id: string) => (await o(`/movimientos/${id}`)).data;

beforeAll(async () => {
  const c = await o('/auth/codigo', { method: 'POST', json: { correo: CORREO } });
  await o('/auth/entrar', { method: 'POST', json: { correo: CORREO, codigo: c.data.codigo_prueba } });
  const alta = await SELF.fetch('https://api.local/admin/orgs', { method: 'POST', headers: { 'X-App': 'master101', Cookie: galleta, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: ORG, nombre: 'Ligar el subtotal', plan: 'pro', duena_correo: CORREO }) });
  expect([201, 409]).toContain(alta.status);
  const cliente = await crea('/clientes', { nombre: 'IMA Patrimonial', rfc: 'IPA150629LBA' });
  cuenta = await crea('/cuentas', { nombre: 'EFECTIVO', tipo: 'caja' });
  obra = await crea('/proyectos', { cliente_id: cliente, nombre: 'Mondelez' });
});

describe('un cobro por el subtotal de su factura', () => {
  it('se pregunta, con lo que entraría con IVA, y no liga nada', async () => {
    const { f, m } = await facturaYPago(75_000_00);
    const r = await ligar(f, { movimiento_id: m });
    expect(r.estado, JSON.stringify(r)).toBe(409);
    expect(r.error).toBe('parece_sin_iva');
    expect(r.detalle).toMatchObject({ monto: 75_000_00, subtotal: 75_000_00, iva: 12_000_00, total: 87_000_00, con_iva: 87_000_00 });
    expect(await mov(m)).toMatchObject({ monto: 75_000_00, facturado: false });
    // Lo mismo cuando la pantalla manda el monto a aplicar (el estado de cuenta manda `aplica`).
    expect((await ligar(f, { movimiento_id: m, monto_aplicado: 75_000_00 })).error).toBe('parece_sin_iva');
  });

  it('«entraron $87,000»: el pago sube a con IVA y cubre la factura completa', async () => {
    const { f, m } = await facturaYPago(75_000_00);
    const r = await ligar(f, { movimiento_id: m, si_es_el_subtotal: 'con_iva' });
    expect(r.estado, JSON.stringify(r)).toBe(200);
    expect(r.aplicado_total ?? r.data?.aplicado_total).toBe(87_000_00);
    expect(await mov(m)).toMatchObject({ monto: 87_000_00, subtotal: 75_000_00, iva: 12_000_00, facturado: true });
    expect((await o(`/proyectos/${obra}`)).data.cobrado_sin_iva, 'la obra cuenta los $75,000 sin IVA').toBeGreaterThanOrEqual(75_000_00);
  });

  it('«fue un abono de $75,000»: se liga como hasta hoy y la factura queda con faltante', async () => {
    const { f, m } = await facturaYPago(75_000_00);
    const r = await ligar(f, { movimiento_id: m, si_es_el_subtotal: 'abono' });
    expect(r.estado, JSON.stringify(r)).toBe(200);
    expect(await mov(m)).toMatchObject({ monto: 75_000_00, iva: 10_344_83, subtotal: 64_655_17, facturado: true });
  });

  it('un cobro por el total no pregunta nada', async () => {
    const { f, m } = await facturaYPago(87_000_00);
    const r = await ligar(f, { movimiento_id: m });
    expect(r.estado, JSON.stringify(r)).toBe(200);
    expect(await mov(m)).toMatchObject({ monto: 87_000_00, subtotal: 75_000_00, iva: 12_000_00 });
  });

  it('un abono que no es el subtotal tampoco pregunta', async () => {
    const { f, m } = await facturaYPago(50_000_00);
    expect((await ligar(f, { movimiento_id: m })).estado).toBe(200);
    expect((await mov(m)).monto).toBe(50_000_00);
  });

  it('el segundo abono que completa la factura no pregunta aunque sea igual al subtotal de otra cosa', async () => {
    // Una factura de $75,000 + IVA con un abono previo de $12,000: los $75,000 que siguen completan el total.
    const { f, m } = await facturaYPago(12_000_00);
    expect((await ligar(f, { movimiento_id: m })).estado).toBe(200);
    const segundo = await crea('/movimientos', { tipo: 'ingreso', monto: 75_000_00, fecha: '2026-12-08', cuenta_id: cuenta, proyecto_id: obra });
    const r = await ligar(f, { movimiento_id: segundo });
    expect(r.estado, JSON.stringify(r)).toBe(200);
    expect((await mov(segundo)).monto).toBe(75_000_00);
  });
});

/* 0.117.0 · Mike, 8-dic-2026: «No me deja editar este movimiento. Hoy está
 * como 30,000 y en realidad deben ser $34,800 como en la factura (…) Me pide
 * que lo desligue, pero no aparece ligado a ninguna factura». */
describe('corregir el monto de un pago que ya tiene factura', () => {
  const patch = (id: string, json: Record<string, unknown>) => o(`/movimientos/${id}`, { method: 'PATCH', json });

  it('con una factura sube hasta su total y la liga y el IVA se mueven con él', async () => {
    const { f, m } = await facturaYPago(75_000_00);
    expect((await ligar(f, { movimiento_id: m, si_es_el_subtotal: 'abono' })).estado).toBe(200);
    const r = await patch(m, { monto: 87_000_00, descripcion: 'HOLCIM A-787' });
    expect(r.estado, JSON.stringify(r)).toBe(200);
    expect(await mov(m)).toMatchObject({ monto: 87_000_00, subtotal: 75_000_00, iva: 12_000_00, facturado: true, descripcion: 'HOLCIM A-787' });
    const fac = (await o(`/fiscal/cfdi/${f}`)).data;
    expect(JSON.stringify(fac)).toContain('8700000');
  });

  it('no pasa del total de su factura', async () => {
    const { f, m } = await facturaYPago(75_000_00);
    await ligar(f, { movimiento_id: m, si_es_el_subtotal: 'abono' });
    const r = await patch(m, { monto: 90_000_00 });
    expect(r.estado).toBe(409);
    expect(r).toMatchObject({ error: 'monto_pasa_la_factura', detalle: { maximo: 87_000_00 } });
    expect((await mov(m)).monto).toBe(75_000_00);
  });

  it('con dos facturas no se adivina: dice cuáles son', async () => {
    const a = await facturaYPago(50_000_00);
    const b = await facturaYPago(50_000_00);
    await ligar(a.f, { movimiento_id: a.m });
    await ligar(b.f, { movimiento_id: a.m, monto_aplicado: 10_000_00 });
    const r = await patch(a.m, { monto: 60_000_00 });
    expect(r.estado, JSON.stringify(r)).toBe(409);
    expect(r.error).toBe('monto_con_varias_facturas');
    expect(r.detalle.facturas).toHaveLength(2);
  });

  it('el mismo monto, o un pago sin factura, se guarda como siempre', async () => {
    const { m } = await facturaYPago(10_000_00);
    expect((await patch(m, { monto: 12_000_00 })).estado).toBe(200);
    expect(await mov(m)).toMatchObject({ monto: 12_000_00, subtotal: 12_000_00, iva: 0 });
  });
});

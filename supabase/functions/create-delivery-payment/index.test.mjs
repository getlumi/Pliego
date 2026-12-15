import assert from 'node:assert/strict'
import { handle, quoteDelivery, ALLOWED_SERVICE_TYPES } from './index.ts'
import * as shared from '../_shared/delivery_pricing.ts'

const U = '11111111-1111-4111-8111-111111111111', SHOP = '22222222-2222-4222-8222-222222222222', ADDR = '33333333-3333-4333-8333-333333333333'
const S1 = '44444444-4444-4444-8444-444444444444', S2 = '55555555-5555-4555-8555-555555555555', P1 = '66666666-6666-4666-8666-666666666666'
const SHOPLL = { latitude: 21.1619, longitude: -86.8515 }

function mkDb(over = {}) {
  const st = { checkouts: [], updates: [], rpcCalls: 0 }
  const db = {
    getUser: async t => t === 'good' ? { id: U } : null,
    getSettings: async () => ({ delivery_enabled: 'true' }),
    getUserRow: async () => ({ subscription_status: 'active', account_suspended: false }),
    getShop: async () => ({ id: SHOP, ...SHOPLL, is_available: true }),
    getPaymentAccount: async () => ({ stripe_account_id: 'acct_TEST', accepting_today: true }),
    shopEligible: async () => true,
    getAddress: async () => ({ id: ADDR, latitude: 21.17, longitude: -86.85 }),
    getServices: async () => [{ id: S1, service_type: 'bn_bond', price_per_sheet: 1.5, enabled: true }, { id: S2, service_type: 'color_bond', price_per_sheet: 5, enabled: true }],
    getProducts: async () => [{ id: P1, name: 'Folder', price: 8.5, enabled: true }],
    countOpenCheckouts: async () => 0,
    insertCheckout: async row => { st.checkouts.push(row); return { id: '77777777-7777-4777-8777-777777777777' } },
    updateCheckout: async (id, p) => { st.updates.push(p) },
    ...over,
  }
  return { db, st }
}
const okFetch = (log) => async (url, init) => {
  log.push({ url, init })
  return new Response(JSON.stringify({ id: 'pi_TEST', client_secret: 'pi_TEST_secret_x' }), { status: 200 })
}
const body = (o = {}) => ({ shop_id: SHOP, address_id: ADDR, file_url: `${U}/abc/doc.pdf`, file_name: 'doc.pdf', file_count: 1, copies: 2,
  paper_size: 'carta', color_mode: 'bn', orientation: 'vertical', lines: [{ service_id: S1, count: 4 }, { service_id: S2, count: 1 }],
  store_items: [{ product_id: P1, quantity: 2 }], expected_goods_cents: (150 * 4 + 500) * 2 + 850 * 2, ...o })
const call = async (b, { db, fetchFn, token = 'good' } = {}) => {
  const m = mkDb(); const log = []
  const r = await handle(new Request('http://x', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(b) }),
    { db: db ?? m.db, stripeKey: 'sk_test_x', fetchFn: fetchFn ?? okFetch(log) })
  return { status: r.status, json: await r.json(), m, log }
}
let n = 0; const t = async (name, f) => { await f(); n++; console.log('PASS', name) }

await t('el precio de entrega es idéntico al módulo compartido', () => {
  for (const p of [1, 100, 1234, 5000, 10000, 99999]) assert.deepEqual(quoteDelivery(p), shared.quoteDelivery(p))
})
await t('camino feliz: cobra impresión + productos + entrega y crea PaymentIntent en la cuenta de la papelería', async () => {
  const r = await call(body()); assert.equal(r.status, 200); assert.equal(r.json.ok, true)
  const goods = (150 * 4 + 500) * 2 + 850 * 2; assert.equal(goods, 3900)
  const q = quoteDelivery(goods)
  assert.equal(r.json.quote.total_cents, q.totalCents)
  const sent = new URLSearchParams(r.log[0].init.body)
  assert.equal(sent.get('amount'), String(q.totalCents)); assert.equal(sent.get('application_fee_amount'), String(q.feeCents))
  assert.equal(sent.get('currency'), 'mxn'); assert.deepEqual(sent.getAll('payment_method_types[]'), ['card'])
  assert.equal(r.log[0].init.headers['Stripe-Account'], 'acct_TEST')
  assert.equal(r.log[0].init.headers['Idempotency-Key'], 'delivery-checkout-77777777-7777-4777-8777-777777777777')
  assert.equal(r.json.client_secret, 'pi_TEST_secret_x'); assert.equal(JSON.stringify(r.json).includes('sk_test'), false)
})
await t('el checkout guardado separa impresión y productos', async () => {
  const m = mkDb(); await call(body(), { db: m.db })
  const c = m.st.checkouts[0]; assert.equal(c.print_amount, 22); assert.equal(c.draft.store_total, 17); assert.equal(c.status, undefined)
  assert.equal(c.total_amount * 100, quoteDelivery(3900).totalCents); assert.equal(c.application_fee_amount, 63.8)
  assert.equal(Math.round((c.total_amount - c.delivery_amount) * 100), 3900)
})
await t('el precio lo calcula el servidor: monto distinto → 409 y NO se llama a Stripe', async () => {
  const r = await call(body({ expected_goods_cents: 100 })); assert.equal(r.status, 409); assert.equal(r.json.code, 'precio_distinto'); assert.equal(r.log.length, 0); assert.equal(r.m.st.checkouts.length, 0)
})
await t('sin sesión / sesión inválida → 401', async () => {
  assert.equal((await call(body(), { token: '' })).status, 401); assert.equal((await call(body(), { token: 'mala' })).status, 401)
})
await t('interruptor apagado y usuario fuera del piloto → 403; dentro del piloto → pasa', async () => {
  const off = mkDb({ getSettings: async () => ({ delivery_enabled: 'false' }) }).db
  assert.equal((await call(body(), { db: off })).status, 403)
  const pilot = mkDb({ getSettings: async () => ({ delivery_enabled: 'false', delivery_pilot_user_ids: JSON.stringify([U]) }) }).db
  assert.equal((await call(body(), { db: pilot })).status, 200)
})
await t('valor del interruptor como texto con comillas ("true") también se entiende', async () => {
  assert.equal((await call(body(), { db: mkDb({ getSettings: async () => ({ delivery_enabled: '"true"' }) }).db })).status, 200)
})
await t('no suscriptor / suspendido → 403', async () => {
  const a = await call(body(), { db: mkDb({ getUserRow: async () => ({ subscription_status: 'none', account_suspended: false }) }).db }); assert.equal(a.json.code, 'solo_suscriptores')
  const b2 = await call(body(), { db: mkDb({ getUserRow: async () => ({ subscription_status: 'active', account_suspended: true }) }).db }); assert.equal(b2.json.code, 'cuenta_suspendida')
  const c = await call(body(), { db: mkDb({ getUserRow: async () => ({ subscription_status: 'exento', account_suspended: false }) }).db }); assert.equal(c.status, 200)
})
await t('papelería sin Connect / no elegible / no recibe hoy → 409', async () => {
  assert.equal((await call(body(), { db: mkDb({ getPaymentAccount: async () => null }).db })).json.code, 'tienda_sin_entregas')
  assert.equal((await call(body(), { db: mkDb({ shopEligible: async () => false }).db })).json.code, 'tienda_sin_entregas')
  assert.equal((await call(body(), { db: mkDb({ getPaymentAccount: async () => ({ stripe_account_id: 'acct_x', accepting_today: false }) }).db })).json.code, 'tienda_no_recibe_hoy')
})
await t('domicilio de otra persona o inexistente → 400; muy lejos → 409', async () => {
  assert.equal((await call(body(), { db: mkDb({ getAddress: async () => null }).db })).json.code, 'domicilio')
  assert.equal((await call(body(), { db: mkDb({ getAddress: async () => ({ id: ADDR, latitude: 21.30, longitude: -86.85 }) }).db })).json.code, 'muy_lejos')
})
await t('archivo fuera de la carpeta del usuario o con ".." → 400', async () => {
  assert.equal((await call(body({ file_url: 'otro/abc/x.pdf' }))).json.code, 'archivo')
  assert.equal((await call(body({ file_url: `${U}/../otro/x.pdf` }))).json.code, 'archivo')
})
await t('alcance v1: otro tamaño, fotográfico/personalizado, servicio apagado o ajeno → rechazo', async () => {
  assert.equal((await call(body({ paper_size: 'doble_carta' }))).json.code, 'tamano_no_disponible')
  const foto = mkDb({ getServices: async () => [{ id: S1, service_type: 'papel_fotografico', price_per_sheet: 9, enabled: true }, { id: S2, service_type: 'color_bond', price_per_sheet: 5, enabled: true }] }).db
  assert.equal((await call(body(), { db: foto })).json.code, 'servicio_no_disponible')
  const off = mkDb({ getServices: async () => [{ id: S1, service_type: 'bn_bond', price_per_sheet: 1.5, enabled: false }, { id: S2, service_type: 'color_bond', price_per_sheet: 5, enabled: true }] }).db
  assert.equal((await call(body(), { db: off })).json.code, 'servicio_no_disponible')
  const ajeno = mkDb({ getServices: async () => [] }).db   // service_id que no es de esta papelería
  assert.equal((await call(body(), { db: ajeno })).json.code, 'servicio_no_disponible')
})
await t('producto apagado o de otra papelería → 409', async () => {
  assert.equal((await call(body(), { db: mkDb({ getProducts: async () => [] }).db })).json.code, 'producto_no_disponible')
  assert.equal((await call(body(), { db: mkDb({ getProducts: async () => [{ id: P1, name: 'F', price: 8.5, enabled: false }] }).db })).json.code, 'producto_no_disponible')
})
await t('entradas absurdas: copias 0/999, conteo negativo, ids falsos, productos repetidos → 400', async () => {
  for (const o of [{ copies: 0 }, { copies: 999 }, { lines: [{ service_id: S1, count: -1 }] }, { lines: [{ service_id: 'x', count: 1 }] }, { lines: [] },
    { store_items: [{ product_id: P1, quantity: 1 }, { product_id: P1, quantity: 1 }] }, { expected_goods_cents: 'mucho' }, { shop_id: 'no' }]) {
    const r = await call(body(o)); assert.equal(r.status, 400, JSON.stringify(o)); assert.equal(r.log.length, 0)
  }
})
await t('demasiados checkouts abiertos → 429', async () => {
  assert.equal((await call(body(), { db: mkDb({ countOpenCheckouts: async () => 3 }).db })).status, 429)
})
await t('Stripe falla: el checkout queda "fallido" y se avisa que no se cobró nada', async () => {
  const m = mkDb()
  const r = await call(body(), { db: m.db, fetchFn: async () => new Response(JSON.stringify({ error: { message: 'x' } }), { status: 400 }) })
  assert.equal(r.status, 502); assert.equal(m.st.updates.at(-1).status, 'fallido'); assert.ok(r.json.message.includes('No se cobró nada'))
  const m2 = mkDb(); const r2 = await call(body(), { db: m2.db, fetchFn: async () => { throw new Error('red') } })
  assert.equal(r2.status, 502); assert.equal(m2.st.updates.at(-1).failure_reason, 'stripe_sin_conexion')
})
await t('el cliente NO puede fijar el monto de la entrega ni la comisión (se ignoran campos extra)', async () => {
  const m = mkDb(); const log = []
  await call(body({ total_cents: 1, application_fee_amount: 0, delivery_cents: 0, stripe_account_id: 'acct_ROBADA' }), { db: m.db, fetchFn: okFetch(log) })
  const sent = new URLSearchParams(log[0].init.body); assert.notEqual(sent.get('amount'), '1'); assert.notEqual(sent.get('application_fee_amount'), '0')
  assert.equal(log[0].init.headers['Stripe-Account'], 'acct_TEST')
})
console.log(`\n${n} pruebas OK`)

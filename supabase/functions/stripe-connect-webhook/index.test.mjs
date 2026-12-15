import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { handle, verifySignature } from './index.ts'
const CK = '77777777-7777-4777-8777-777777777777', SECRET = 'whsec_prueba', NOW = 1_800_000_000_000
const sign = (payload, t = Math.floor(NOW / 1000), secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`
const ck = (o = {}) => ({ id: CK, status: 'creado', order_id: null, stripe_payment_intent_id: 'pi_T', stripe_account_id: 'acct_T', ...o })
const piEv = (o = {}, evo = {}) => ({ type: 'payment_intent.succeeded', account: 'acct_T', data: { object: { id: 'pi_T', status: 'succeeded', amount: 17458, currency: 'mxn', application_fee_amount: 6380, metadata: { checkout_id: CK, kind: 'delivery' }, ...o } }, ...evo })
function setup({ checkout = ck(), confirmRes = { ok: true, order_id: 'o1' }, refundOk = true, dbFails = false } = {}) {
  const st = { confirms: [], marked: [], accts: [], refunds: 0, logs: [] }
  const db = {
    getCheckoutById: async id => { if (dbFails) throw new Error('db'); return id === CK ? checkout : null },
    confirm: async a => { st.confirms.push(a); return confirmRes }, markRefunded: async (i, r) => { st.marked.push([i, r]) },
    updatePaymentAccount: async (a, p) => { st.accts.push([a, p]) },
  }
  const fetchFn = async () => { st.refunds++; return refundOk ? new Response('{"id":"re_T"}', { status: 200 }) : new Response('{}', { status: 400 }) }
  const run = async (ev, { header, secret = SECRET, now = NOW } = {}) => {
    const payload = typeof ev === 'string' ? ev : JSON.stringify(ev)
    const r = await handle(new Request('http://x', { method: 'POST', headers: { 'stripe-signature': header ?? sign(payload, Math.floor(now / 1000), secret) }, body: payload }), { db, stripeKey: 'sk_test_x', webhookSecret: SECRET, fetchFn, now: () => NOW, log: (m, x) => st.logs.push(m) })
    return r.status
  }
  return { st, run }
}
let n = 0; const t = async (name, f) => { await f(); n++; console.log('PASS', name) }

await t('firma: válida, inválida, vencida, sin cabecera, secreto vacío', async () => {
  const p = '{"a":1}'
  assert.equal(await verifySignature(p, sign(p), SECRET, NOW), true)
  assert.equal(await verifySignature(p, sign(p, undefined, 'otro'), SECRET, NOW), false)
  assert.equal(await verifySignature(p, sign(p, Math.floor(NOW / 1000) - 400), SECRET, NOW), false)
  assert.equal(await verifySignature(p, null, SECRET, NOW), false)
  assert.equal(await verifySignature(p, sign(p), '', NOW), false)
  assert.equal(await verifySignature(p + ' ', sign(p), SECRET, NOW), false)
})
await t('sin firma válida → 400 y NO se toca nada', async () => {
  const { st, run } = setup(); assert.equal(await run(piEv(), { secret: 'falso' }), 400); assert.equal(st.confirms.length, 0)
})
await t('payment_intent.succeeded de entrega → confirma una vez con los datos del aviso', async () => {
  const { st, run } = setup(); assert.equal(await run(piEv()), 200)
  assert.equal(st.confirms.length, 1); assert.equal(st.confirms[0].p_amount_cents, 17458); assert.equal(st.confirms[0].p_account, 'acct_T')
})
await t('si el pedido ya estaba creado → 200 sin repetir (idempotente)', async () => {
  const { st, run } = setup({ checkout: ck({ status: 'pedido_creado', order_id: 'o1' }) }); assert.equal(await run(piEv()), 200); assert.equal(st.confirms.length, 0)
})
await t('cuenta o PaymentIntent distintos a lo guardado → se ignora (no confirma)', async () => {
  const a = setup(); assert.equal(await a.run(piEv({}, { account: 'acct_OTRA' })), 200); assert.equal(a.st.confirms.length, 0)
  const b = setup(); assert.equal(await b.run(piEv({ id: 'pi_OTRO' })), 200); assert.equal(b.st.confirms.length, 0)
})
await t('pago de otra cosa (suscripción, sin kind=delivery) → se ignora', async () => {
  const { st, run } = setup(); assert.equal(await run(piEv({ metadata: {} })), 200); assert.equal(st.confirms.length, 0)
})
await t('cobrado pero no se pudo crear → reembolso automático y 200', async () => {
  const { st, run } = setup({ confirmRes: { ok: false, reason: 'error_al_crear', needs_refund: true } }); assert.equal(await run(piEv()), 200)
  assert.equal(st.refunds, 1); assert.deepEqual(st.marked, [[CK, 're_T']])
})
await t('reembolso falla → 500 para que Stripe REINTENTE (no se pierde)', async () => {
  const { run } = setup({ confirmRes: { ok: false, reason: 'error_al_crear', needs_refund: true }, refundOk: false }); assert.equal(await run(piEv()), 500)
})
await t('error interno (base de datos) → 500 (Stripe reintenta)', async () => {
  const { run } = setup({ dbFails: true }); assert.equal(await run(piEv()), 500)
})
await t('account.updated → guarda si ya puede cobrar', async () => {
  const { st, run } = setup(); assert.equal(await run({ type: 'account.updated', data: { object: { id: 'acct_T', details_submitted: true, charges_enabled: true, payouts_enabled: false } } }), 200)
  assert.deepEqual(st.accts, [['acct_T', { details_submitted: true, charges_enabled: true, payouts_enabled: false }]])
})
await t('disputa → queda en el registro; evento desconocido → 200', async () => {
  const { st, run } = setup(); assert.equal(await run({ type: 'charge.dispute.created', account: 'acct_T', data: { object: { charge: 'ch_1', amount: 100 } } }), 200); assert.ok(st.logs.includes('DISPUTA'))
  assert.equal(await run({ type: 'otra.cosa', data: { object: {} } }), 200)
})
await t('JSON roto con firma válida → 400; método GET → 405', async () => {
  const { run } = setup(); assert.equal(await run('no es json'), 400)
  const r = await handle(new Request('http://x', { method: 'GET' }), { db: {}, stripeKey: '', webhookSecret: SECRET, fetchFn: fetch }); assert.equal(r.status, 405)
})
console.log(`\n${n} pruebas OK`)

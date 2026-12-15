import assert from 'node:assert/strict'
import { handle } from './index.ts'
const U = '11111111-1111-4111-8111-111111111111', CK = '77777777-7777-4777-8777-777777777777'
const mkCk = (o = {}) => ({ id: CK, user_id: U, status: 'creado', order_id: null, stripe_payment_intent_id: 'pi_T', stripe_account_id: 'acct_T', ...o })
const PI = (o = {}) => ({ id: 'pi_T', status: 'succeeded', amount: 17458, amount_received: 17458, currency: 'mxn', application_fee_amount: 6380, metadata: { checkout_id: CK }, ...o })
function setup({ ck = mkCk(), pi = PI(), confirmRes = { ok: true, order_id: 'ord1' }, refundOk = true, stripeDown = false } = {}) {
  const st = { confirmCalls: [], marked: [], fetches: [] }
  const db = {
    getUser: async t => t === 'good' ? { id: U } : null,
    getCheckout: async (id, uid) => (id === CK && uid === U && ck) ? ck : null,
    confirm: async a => { st.confirmCalls.push(a); return confirmRes },
    markRefunded: async (id, rid) => { st.marked.push([id, rid]) },
  }
  const fetchFn = async (url, init) => {
    st.fetches.push({ url, init })
    if (stripeDown) throw new Error('red')
    if (url.includes('/refunds')) return refundOk ? new Response(JSON.stringify({ id: 're_T' }), { status: 200 }) : new Response('{"error":{"code":"x"}}', { status: 400 })
    return new Response(JSON.stringify(pi), { status: 200 })
  }
  const run = async (body = { checkout_id: CK }, token = 'good') => { const r = await handle(new Request('http://x', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), { db, stripeKey: 'sk_test_x', fetchFn }); return { status: r.status, json: await r.json() } }
  return { st, run }
}
let n = 0; const t = async (name, f) => { await f(); n++; console.log('PASS', name) }

await t('pago real → confirma con los datos de STRIPE (no del navegador) y devuelve el pedido', async () => {
  const { st, run } = setup(); const r = await run()
  assert.equal(r.json.ok, true); assert.equal(r.json.order_id, 'ord1')
  assert.deepEqual(st.confirmCalls[0], { p_checkout_id: CK, p_payment_intent_id: 'pi_T', p_pi_status: 'succeeded', p_amount_cents: 17458, p_currency: 'mxn', p_account: 'acct_T', p_fee_cents: 6380 })
  assert.equal(st.fetches[0].init.headers['Stripe-Account'], 'acct_T')
})
await t('ya tiene pedido → responde sin tocar Stripe (idempotente)', async () => {
  const { st, run } = setup({ ck: mkCk({ status: 'pedido_creado', order_id: 'ord9' }) }); const r = await run()
  assert.equal(r.json.order_id, 'ord9'); assert.equal(st.fetches.length, 0); assert.equal(st.confirmCalls.length, 0)
})
await t('pago NO completado (procesando / requiere acción) → pendiente, NO crea pedido', async () => {
  for (const s of ['processing', 'requires_action', 'requires_confirmation', 'requires_payment_method']) {
    const { st, run } = setup({ pi: PI({ status: s }) }); const r = await run()
    assert.equal(r.json.ok, false); assert.equal(r.json.state, 'pendiente'); assert.equal(st.confirmCalls.length, 0, s)
  }
})
await t('tarjeta rechazada → mensaje claro "no se cobró nada"', async () => {
  const { run } = setup({ pi: PI({ status: 'requires_payment_method', last_payment_error: { code: 'card_declined' } }) }); const r = await run()
  assert.equal(r.json.state, 'rechazado'); assert.ok(r.json.message.includes('No se cobró nada'))
})
await t('Stripe no responde → pendiente (no inventa éxito ni fallo)', async () => {
  const { st, run } = setup({ stripeDown: true }); const r = await run(); assert.equal(r.json.state, 'pendiente'); assert.equal(st.confirmCalls.length, 0)
})
await t('cobrado pero el pedido no pudo crearse → REEMBOLSO automático con la comisión de Pliego y mensaje claro', async () => {
  for (const reason of ['error_al_crear', 'tienda_no_disponible', 'datos_de_pago_no_coinciden', 'pago_despues_de_expirar', 'direccion_no_valida']) {
    const { st, run } = setup({ confirmRes: { ok: false, reason, needs_refund: true } }); const r = await run()
    assert.equal(r.json.state, 'reembolsado', reason); assert.ok(r.json.message.includes('te devolvimos tu dinero'))
    const rf = st.fetches.find(f => f.url.includes('/refunds')); const body = new URLSearchParams(rf.init.body)
    assert.equal(body.get('refund_application_fee'), 'true'); assert.equal(body.get('payment_intent'), 'pi_T')
    assert.equal(rf.init.headers['Idempotency-Key'], `delivery-refund-${CK}`); assert.deepEqual(st.marked, [[CK, 're_T']])
  }
})
await t('el reembolso falla → estado "reembolso_pendiente" con promesa clara (nunca silencio) y no se marca reembolsado', async () => {
  const { st, run } = setup({ confirmRes: { ok: false, reason: 'error_al_crear', needs_refund: true }, refundOk: false }); const r = await run()
  assert.equal(r.json.state, 'reembolso_pendiente'); assert.ok(r.json.message.includes('se devolverá')); assert.equal(st.marked.length, 0)
})
await t('checkout ajeno / inexistente → 404; sin sesión → 401; cuerpo inválido → 400', async () => {
  const { run } = setup({ ck: null }); assert.equal((await run()).status, 404)
  const s2 = setup(); assert.equal((await s2.run({ checkout_id: CK }, 'mala')).status, 401); assert.equal((await s2.run({ checkout_id: 'x' })).status, 400)
})
await t('PaymentIntent de otro checkout (metadata distinta) → rechazado sin confirmar', async () => {
  const { st, run } = setup({ pi: PI({ metadata: { checkout_id: '88888888-8888-4888-8888-888888888888' } }) }); const r = await run()
  assert.equal(r.status, 409); assert.equal(st.confirmCalls.length, 0)
})
await t('checkout sin PaymentIntent todavía → pendiente sin llamar a Stripe', async () => {
  const { st, run } = setup({ ck: mkCk({ stripe_payment_intent_id: null }) }); const r = await run(); assert.equal(r.json.state, 'pendiente'); assert.equal(st.fetches.length, 0)
})
await t('ya reembolsado / expirado → se informa sin tocar Stripe', async () => {
  for (const [s, st2] of [['reembolsado', 'reembolsado'], ['expirado', 'expirado']]) { const { st, run } = setup({ ck: mkCk({ status: s }) }); const r = await run(); assert.equal(r.json.state, st2); assert.equal(st.fetches.length, 0) }
})
console.log(`\n${n} pruebas OK`)

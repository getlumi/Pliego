import assert from 'node:assert/strict'
import { handle, baseUrl, readAccountState } from './index.ts'
const U = '11111111-1111-4111-8111-111111111111', SHOP = '22222222-2222-4222-8222-222222222222'
function setup({ shop = { id: SHOP, name: 'Papelería Centro' }, acct = { printshop_id: SHOP, stripe_account_id: null, delivery_approved: true, accepting_today: false, charges_enabled: false, details_submitted: false }, settings = { app_base_url: 'https://pliego.live' }, stripe = {} } = {}) {
  const st = { requested: 0, savedId: null, status: null, accepting: null, calls: [] }
  const db = {
    getUser: async t => t === 'good' ? { id: U } : null, getShopByOwner: async () => shop, getAccount: async () => acct, getSettings: async () => settings,
    markRequested: async () => { st.requested++ }, saveAccountId: async (s, id) => { st.savedId = id }, saveStatus: async (s, p) => { st.status = p }, setAccepting: async (s, v) => { st.accepting = v },
  }
  const fetchFn = async (url, init) => {
    st.calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/v2/core/accounts') && stripe.createFail) return new Response('{}', { status: 400 })
    if (url.endsWith('/v2/core/accounts')) return new Response(JSON.stringify({ id: 'acct_NEW' }), { status: 200 })
    if (url.endsWith('/v2/core/account_links')) return stripe.linkFail ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ url: 'https://connect.stripe.com/setup/x' }), { status: 200 })
    if (url.includes('/v2/core/accounts/')) return stripe.getFail ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(stripe.account ?? {}), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const run = async (body, { token = 'good', origin = null } = {}) => { const r = await handle(new Request('http://x', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), { db, stripeKey: 'sk_test_x', fetchFn, origin }); return { status: r.status, json: await r.json() } }
  return { st, run }
}
let n = 0; const t = async (name, f) => { await f(); n++; console.log('PASS', name) }

await t('sin sesión → 401; sin papelería (un cliente) → 403 y no toca nada', async () => {
  const a = setup(); assert.equal((await a.run({ action: 'start' }, { token: 'mala' })).status, 401)
  const b = setup({ shop: null }); const r = await b.run({ action: 'start' }); assert.equal(r.status, 403); assert.equal(b.st.calls.length, 0)
})
await t('request: marca solicitud; si ya está habilitada lo dice', async () => {
  const a = setup({ acct: null }); const r = await a.run({ action: 'request' }); assert.equal(r.json.state, 'solicitud_enviada'); assert.equal(a.st.requested, 1)
  const b = setup(); assert.equal((await b.run({ action: 'request' })).json.state, 'habilitada'); assert.equal(b.st.requested, 0)
})
await t('start sin habilitación del admin → 403 y NO llama a Stripe', async () => {
  const a = setup({ acct: { printshop_id: SHOP, stripe_account_id: null, delivery_approved: false } }); const r = await a.run({ action: 'start' }); assert.equal(r.status, 403); assert.equal(a.st.calls.length, 0)
  const b = setup({ acct: null }); assert.equal((await b.run({ action: 'start' })).status, 403)
})
await t('start: crea cuenta v2 (Dashboard completo, MX, solo tarjeta) y devuelve enlace; guarda el id', async () => {
  const a = setup(); const r = await a.run({ action: 'start', contact_email: 'dueno@correo.com' }); assert.equal(r.json.ok, true); assert.ok(r.json.url.startsWith('https://connect.stripe.com'))
  const c = a.st.calls[0]; assert.ok(c.url.endsWith('/v2/core/accounts')); assert.equal(c.init.headers['Stripe-Version'], '2026-11-18.preview'); assert.equal(c.init.headers['Idempotency-Key'], `shop-account-${SHOP}`)
  assert.equal(c.body.dashboard, 'full'); assert.equal(c.body.identity.country, 'mx'); assert.equal(c.body.defaults.currency, 'mxn'); assert.equal(c.body.contact_email, 'dueno@correo.com')
  assert.deepEqual(c.body.defaults.responsibilities, { fees_collector: 'stripe', losses_collector: 'stripe' }); assert.equal(c.body.configuration.merchant.capabilities.card_payments.requested, true)
  assert.equal(a.st.savedId, 'acct_NEW'); const l = a.st.calls[1].body; assert.equal(l.account, 'acct_NEW'); assert.equal(l.use_case.account_onboarding.return_url, 'https://pliego.live/?stripe=return'); assert.equal(l.use_case.account_onboarding.refresh_url, 'https://pliego.live/?stripe=refresh')
  assert.equal(JSON.stringify(r.json).includes('sk_test'), false)
})
await t('start repetido (ya tiene cuenta): NO crea otra, solo un enlace nuevo; correo inválido se ignora', async () => {
  const a = setup({ acct: { printshop_id: SHOP, stripe_account_id: 'acct_OLD', delivery_approved: true } }); const r = await a.run({ action: 'start', contact_email: 'no-es-correo' })
  assert.equal(r.json.ok, true); assert.equal(a.st.calls.length, 1); assert.ok(a.st.calls[0].url.endsWith('/account_links')); assert.equal(a.st.calls[0].body.account, 'acct_OLD'); assert.equal(a.st.savedId, null)
  const b = setup(); await b.run({ action: 'start', contact_email: 'no-es-correo' }); assert.equal('contact_email' in b.st.calls[0].body, false)
})
await t('Stripe falla al crear cuenta / enlace → mensaje claro y "se puede repetir"', async () => {
  const a = setup({ stripe: { createFail: true } }); const r = await a.run({ action: 'start' }); assert.equal(r.status, 502); assert.equal(a.st.savedId, null); assert.ok(r.json.message.includes('no se cobró nada'))
  const b = setup({ stripe: { linkFail: true } }); const r2 = await b.run({ action: 'start' }); assert.equal(r2.status, 502); assert.ok(r2.json.message.includes('gratis')); assert.equal(b.st.savedId, 'acct_NEW')   // la cuenta ya creada se conserva
})
await t('URL de regreso: usa el ajuste; si no, el Origin de Pliego/Vercel; si no, rechaza (nunca un dominio ajeno)', async () => {
  assert.equal(baseUrl({ app_base_url: '"https://pliego.live"' }, null), 'https://pliego.live')
  assert.equal(baseUrl({}, 'https://pliego-git-entregas-v1-x.vercel.app'), 'https://pliego-git-entregas-v1-x.vercel.app')
  assert.equal(baseUrl({}, 'https://malo.com'), null); assert.equal(baseUrl({ app_base_url: 'http://malo.com' }, null), null); assert.equal(baseUrl({}, 'https://pliego.live.malo.com'), null)
  const a = setup({ settings: {} }); assert.equal((await a.run({ action: 'start' })).status, 500)
  const b = setup({ settings: {} }); assert.equal((await b.run({ action: 'start' }, { origin: 'https://malo.com' })).status, 500)
})
await t('lectura del estado de la cuenta v2', () => {
  assert.deepEqual(readAccountState({ configuration: { merchant: { capabilities: { card_payments: { status: 'active' } } } }, requirements: { entries: [] } }), { charges_enabled: true, details_submitted: true })
  assert.deepEqual(readAccountState({ configuration: { merchant: { capabilities: { card_payments: { status: 'pending' } } } }, requirements: { entries: [{ minimum_deadline: { status: 'currently_due' } }] } }), { charges_enabled: false, details_submitted: false })
  assert.deepEqual(readAccountState({}), { charges_enabled: false, details_submitted: true }); assert.deepEqual(readAccountState(null), { charges_enabled: false, details_submitted: true })
})
await t('status: consulta a Stripe, guarda y responde el estado; sin cuenta → sin_cuenta; Stripe caído → 502 sin cambiar nada', async () => {
  const ok = setup({ acct: { printshop_id: SHOP, stripe_account_id: 'acct_X', delivery_approved: true }, stripe: { account: { configuration: { merchant: { capabilities: { card_payments: { status: 'active' } } } }, requirements: { entries: [] } } } })
  const r = await ok.run({ action: 'status' }); assert.equal(r.json.state, 'activada'); assert.deepEqual(ok.st.status, { charges_enabled: true, details_submitted: true }); assert.ok(ok.st.calls[0].url.includes('include[]=requirements'))
  assert.equal((await setup().run({ action: 'status' })).json.state, 'sin_cuenta')
  const down = setup({ acct: { printshop_id: SHOP, stripe_account_id: 'acct_X', delivery_approved: true }, stripe: { getFail: true } }); assert.equal((await down.run({ action: 'status' })).status, 502); assert.equal(down.st.status, null)
  const rev = setup({ acct: { printshop_id: SHOP, stripe_account_id: 'acct_X', delivery_approved: true }, stripe: { account: { configuration: { merchant: { capabilities: { card_payments: { status: 'pending' } } } }, requirements: { entries: [] } } } }); assert.equal((await rev.run({ action: 'status' })).json.state, 'en_revision')
})
await t('set_today: solo si está habilitada y ya puede cobrar; apagar siempre se permite; valor no booleano → 400', async () => {
  const good = { printshop_id: SHOP, stripe_account_id: 'acct_X', delivery_approved: true, charges_enabled: true }
  const a = setup({ acct: good }); assert.equal((await a.run({ action: 'set_today', value: true })).json.accepting_today, true); assert.equal(a.st.accepting, true)
  const b = setup({ acct: { ...good, charges_enabled: false } }); assert.equal((await b.run({ action: 'set_today', value: true })).status, 409); assert.equal(b.st.accepting, null)
  const c = setup({ acct: { ...good, delivery_approved: false } }); assert.equal((await c.run({ action: 'set_today', value: true })).status, 409)
  const d = setup({ acct: { ...good, charges_enabled: false } }); assert.equal((await d.run({ action: 'set_today', value: false })).json.ok, true); assert.equal(d.st.accepting, false)
  assert.equal((await setup({ acct: good }).run({ action: 'set_today', value: 'si' })).status, 400); assert.equal((await setup().run({ action: 'borrar' })).status, 400)
})
console.log(`\n${n} pruebas OK`)

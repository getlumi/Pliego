// Pliego · stripe-connect-webhook
// Avisos de Stripe de las cuentas CONECTADAS (papelerías). Segunda vía (junto a confirm-delivery-payment) para que
// un pago cobrado SIEMPRE termine en pedido creado o en reembolso, aunque la app se cierre.
//  · payment_intent.succeeded  → misma operación atómica de confirmación (idempotente) + reembolso automático si falla.
//  · account.updated           → actualiza si la papelería ya puede cobrar (details_submitted / charges_enabled / payouts_enabled).
//  · charge.dispute.created    → solo queda en el registro (caso para el admin).
// Un solo archivo. Despliegue: Verify JWT = OFF (Stripe no manda sesión; la seguridad es la firma).
// Secreto propio: STRIPE_CONNECT_WEBHOOK_SECRET (el de "Eventos en cuentas conectadas"; NO es el del webhook de suscripciones).

export interface Checkout { id: string; status: string; order_id: string | null; stripe_payment_intent_id: string | null; stripe_account_id: string }
export interface Db {
  getCheckoutById(id: string): Promise<Checkout | null>
  confirm(args: { p_checkout_id: string; p_payment_intent_id: string; p_pi_status: string; p_amount_cents: number; p_currency: string; p_account: string; p_fee_cents: number }): Promise<any>
  markRefunded(checkoutId: string, refundId: string): Promise<void>
  updatePaymentAccount(stripeAccountId: string, patch: { details_submitted: boolean; charges_enabled: boolean; payouts_enabled: boolean }): Promise<void>
}
export interface Deps { db: Db; stripeKey: string; webhookSecret: string; fetchFn: typeof fetch; now?: () => number; log?: (m: string, x?: unknown) => void }

const enc = new TextEncoder()
const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
function safeEqual(a: string, b: string) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0 }

export async function verifySignature(payload: string, header: string | null, secret: string, nowMs: number, toleranceSec = 300): Promise<boolean> {
  if (!header || !secret) return false
  const parts = Object.fromEntries(header.split(',').map(p => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)] }))
  const sigs = header.split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3))
  const t = Number(parts['t'])
  if (!Number.isFinite(t) || sigs.length === 0) return false
  if (Math.abs(nowMs / 1000 - t) > toleranceSec) return false
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = toHex(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${payload}`)))
  return sigs.some(s => safeEqual(s, expected))
}

async function refund(deps: Deps, c: Checkout, piId: string): Promise<boolean> {
  const form = new URLSearchParams()
  form.set('payment_intent', piId); form.set('refund_application_fee', 'true'); form.set('metadata[checkout_id]', c.id)
  try {
    const res = await deps.fetchFn('https://api.stripe.com/v1/refunds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${deps.stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Account': c.stripe_account_id, 'Idempotency-Key': `delivery-refund-${c.id}` },
      body: form.toString(),
    })
    const r = await res.json().catch(() => null)
    if (res.ok && r?.id) { await deps.db.markRefunded(c.id, r.id); return true }
    deps.log?.('refund_failed', { checkout: c.id, status: res.status }); return false
  } catch { deps.log?.('refund_error', { checkout: c.id }); return false }
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== 'POST') return new Response('método no permitido', { status: 405 })
  const payload = await req.text()
  const ok = await verifySignature(payload, req.headers.get('stripe-signature'), deps.webhookSecret, (deps.now ?? Date.now)())
  if (!ok) return new Response('firma no válida', { status: 400 })
  let ev: any; try { ev = JSON.parse(payload) } catch { return new Response('json', { status: 400 }) }
  const obj = ev?.data?.object
  try {
    if (ev.type === 'account.updated' && obj?.id) {
      await deps.db.updatePaymentAccount(obj.id, { details_submitted: !!obj.details_submitted, charges_enabled: !!obj.charges_enabled, payouts_enabled: !!obj.payouts_enabled })
    } else if (ev.type === 'payment_intent.succeeded' && obj?.metadata?.kind === 'delivery') {
      const c = await deps.db.getCheckoutById(String(obj.metadata.checkout_id ?? ''))
      if (!c) { deps.log?.('checkout_desconocido', { pi: obj.id }); return new Response('ok', { status: 200 }) }
      // el aviso debe venir de la MISMA cuenta y del MISMO pago guardados
      if (ev.account !== c.stripe_account_id || obj.id !== c.stripe_payment_intent_id) { deps.log?.('aviso_no_coincide', { checkout: c.id }); return new Response('ok', { status: 200 }) }
      if (c.status !== 'pedido_creado') {
        const r = await deps.db.confirm({ p_checkout_id: c.id, p_payment_intent_id: obj.id, p_pi_status: obj.status, p_amount_cents: obj.amount_received ?? obj.amount, p_currency: obj.currency, p_account: c.stripe_account_id, p_fee_cents: obj.application_fee_amount ?? 0 })
        if (!r?.ok && r?.needs_refund) { const done = await refund(deps, c, obj.id); deps.log?.('webhook_reembolso', { checkout: c.id, reason: r.reason, done }); if (!done) return new Response('reembolso pendiente', { status: 500 }) }  // 500 → Stripe reintenta
      }
    } else if (ev.type === 'charge.dispute.created') {
      deps.log?.('DISPUTA', { charge: obj?.charge, account: ev.account, amount: obj?.amount })
    }
  } catch (e) {
    deps.log?.('error_interno', { type: ev?.type })
    return new Response('error', { status: 500 })      // Stripe reintenta: nada se pierde
  }
  return new Response('ok', { status: 200 })
}

// @ts-ignore Deno solo existe en Supabase
if (typeof Deno !== 'undefined') {
  // @ts-ignore
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2')
  // @ts-ignore
  const env = (k: string) => Deno.env.get(k) ?? ''
  const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'))
  const db: Db = {
    async getCheckoutById(id) { const { data } = await sb.from('delivery_checkouts').select('id,status,order_id,stripe_payment_intent_id,stripe_account_id').eq('id', id).maybeSingle(); return data },
    async confirm(args) { const { data, error } = await sb.rpc('confirm_delivery_checkout', args); if (error) throw error; return data },
    async markRefunded(id, refundId) { await sb.rpc('mark_delivery_checkout_refunded', { p_checkout_id: id, p_refund_id: refundId }) },
    async updatePaymentAccount(acct, patch) { await sb.from('printshop_payment_accounts').update({ ...patch, updated_at: new Date().toISOString() }).eq('stripe_account_id', acct) },
  }
  // @ts-ignore
  Deno.serve((req: Request) => handle(req, { db, stripeKey: env('STRIPE_SECRET_KEY'), webhookSecret: env('STRIPE_CONNECT_WEBHOOK_SECRET'), fetchFn: fetch, log: (m: string, x?: unknown) => console.log(m, JSON.stringify(x ?? {})) }))
}

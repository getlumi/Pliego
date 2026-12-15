// Pliego · confirm-delivery-payment
// La app la llama después de pagar (y al reabrir). SOLO el servidor decide si el pago es real: consulta a Stripe,
// compara con lo guardado y crea el pedido en UNA operación atómica (confirm_delivery_checkout). Es idempotente.
// Si el pago se cobró pero el pedido no pudo crearse, reembolsa solo (incluida la comisión de Pliego) y lo dice claro.
// Un solo archivo (para pegar en el panel). Despliegue: Verify JWT = ON.

export interface Checkout { id: string; user_id: string; status: string; order_id: string | null; stripe_payment_intent_id: string | null; stripe_account_id: string }
export interface Db {
  getUser(token: string): Promise<{ id: string } | null>
  getCheckout(id: string, userId: string): Promise<Checkout | null>
  confirm(args: { p_checkout_id: string; p_payment_intent_id: string; p_pi_status: string; p_amount_cents: number; p_currency: string; p_account: string; p_fee_cents: number }): Promise<any>
  markRefunded(checkoutId: string, refundId: string): Promise<void>
}
export interface Deps { db: Db; stripeKey: string; fetchFn: typeof fetch; log?: (msg: string, extra?: unknown) => void }

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const isUuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

// Mensajes claros para el cliente (nunca un fallo en silencio)
const MSG = {
  pending: 'Tu pago todavía se está procesando. No cierres Pliego; te avisamos en cuanto se confirme.',
  failed_refunded: 'No pudimos crear tu pedido de entrega, así que te devolvimos tu dinero completo. Puede tardar unos días en reflejarse en tu tarjeta.',
  failed_refund_pending: 'No pudimos crear tu pedido de entrega. Tu dinero se devolverá completo; si en 48 horas no lo ves, escríbenos desde Soporte.',
  expired: 'Este pago ya no está vigente.',
}

export async function refundPayment(deps: Deps, c: Pick<Checkout, 'id' | 'stripe_account_id'>, paymentIntentId: string): Promise<{ ok: boolean; refundId?: string }> {
  const form = new URLSearchParams()
  form.set('payment_intent', paymentIntentId)
  form.set('refund_application_fee', 'true')           // la comisión de Pliego también se devuelve al cliente
  form.set('metadata[checkout_id]', c.id)
  try {
    const res = await deps.fetchFn('https://api.stripe.com/v1/refunds', {
      method: 'POST',
      headers: { Authorization: `Bearer ${deps.stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Account': c.stripe_account_id, 'Idempotency-Key': `delivery-refund-${c.id}` },
      body: form.toString(),
    })
    const r = await res.json().catch(() => null)
    if (res.ok && r?.id) { await deps.db.markRefunded(c.id, r.id); return { ok: true, refundId: r.id } }
    deps.log?.('refund_failed', { checkout: c.id, status: res.status, code: r?.error?.code })
    return { ok: false }
  } catch (e) { deps.log?.('refund_error', { checkout: c.id }); return { ok: false } }
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ ok: false, code: 'metodo' }, 405)
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const user = token ? await deps.db.getUser(token) : null
  if (!user) return json({ ok: false, code: 'sin_sesion', message: 'Tu sesión venció. Entra de nuevo.' }, 401)
  let b: any; try { b = await req.json() } catch { return json({ ok: false, code: 'cuerpo' }, 400) }
  if (!isUuid(b?.checkout_id)) return json({ ok: false, code: 'cuerpo', message: 'Solicitud inválida.' }, 400)

  const c = await deps.db.getCheckout(b.checkout_id, user.id)           // solo checkouts del propio usuario
  if (!c) return json({ ok: false, code: 'no_encontrado', message: 'No encontramos ese pago.' }, 404)

  // Ya resuelto antes: responder lo mismo sin tocar Stripe (idempotente)
  if (c.status === 'pedido_creado') return json({ ok: true, state: 'pedido_creado', order_id: c.order_id })
  if (c.status === 'reembolsado') return json({ ok: false, state: 'reembolsado', message: MSG.failed_refunded })
  if (c.status === 'expirado') return json({ ok: false, state: 'expirado', message: MSG.expired })
  if (!c.stripe_payment_intent_id) return json({ ok: false, state: 'pendiente', message: MSG.pending })

  // Preguntar a Stripe (fuente de verdad)
  let pi: any
  try {
    const res = await deps.fetchFn(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(c.stripe_payment_intent_id)}`, {
      headers: { Authorization: `Bearer ${deps.stripeKey}`, 'Stripe-Account': c.stripe_account_id },
    })
    pi = await res.json()
    if (!res.ok || !pi?.id) throw new Error('stripe')
  } catch { return json({ ok: false, state: 'pendiente', message: MSG.pending }) }          // no inventar un resultado

  if (pi.metadata?.checkout_id !== c.id || pi.id !== c.stripe_payment_intent_id)
    return json({ ok: false, code: 'pago_no_corresponde', message: 'Ese pago no corresponde a este pedido.' }, 409)

  if (pi.status !== 'succeeded') {
    if (pi.status === 'requires_payment_method' && pi.last_payment_error)
      return json({ ok: false, state: 'rechazado', message: 'Tu tarjeta rechazó el pago. No se cobró nada. Prueba con otra tarjeta.' })
    if (pi.status === 'canceled') return json({ ok: false, state: 'cancelado', message: 'El pago fue cancelado. No se cobró nada.' })
    return json({ ok: false, state: 'pendiente', pi_status: pi.status, message: MSG.pending })
  }

  // Pago real: una sola operación atómica compara y crea el pedido
  const r = await deps.db.confirm({
    p_checkout_id: c.id, p_payment_intent_id: pi.id, p_pi_status: pi.status,
    p_amount_cents: pi.amount_received ?? pi.amount, p_currency: pi.currency, p_account: c.stripe_account_id,
    p_fee_cents: pi.application_fee_amount ?? 0,
  })
  if (r?.ok) return json({ ok: true, state: 'pedido_creado', order_id: r.order_id, already: !!r.already })
  if (r?.needs_refund) {
    const ref = await refundPayment(deps, c, pi.id)
    deps.log?.('checkout_needs_refund', { checkout: c.id, reason: r.reason, refunded: ref.ok })
    return json({ ok: false, state: ref.ok ? 'reembolsado' : 'reembolso_pendiente', reason: r.reason, message: ref.ok ? MSG.failed_refunded : MSG.failed_refund_pending })
  }
  if (r?.reason === 'ya_reembolsado') return json({ ok: false, state: 'reembolsado', message: MSG.failed_refunded })
  return json({ ok: false, state: 'pendiente', reason: r?.reason ?? 'desconocido', message: MSG.pending })
}

// @ts-ignore Deno solo existe en Supabase
if (typeof Deno !== 'undefined') {
  // @ts-ignore
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2')
  // @ts-ignore
  const env = (k: string) => Deno.env.get(k) ?? ''
  const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'))
  const db: Db = {
    async getUser(token) { const { data, error } = await sb.auth.getUser(token); return error || !data?.user ? null : { id: data.user.id } },
    async getCheckout(id, userId) { const { data } = await sb.from('delivery_checkouts').select('id,user_id,status,order_id,stripe_payment_intent_id,stripe_account_id').eq('id', id).eq('user_id', userId).maybeSingle(); return data },
    async confirm(args) { const { data, error } = await sb.rpc('confirm_delivery_checkout', args); if (error) throw error; return data },
    async markRefunded(id, refundId) { await sb.rpc('mark_delivery_checkout_refunded', { p_checkout_id: id, p_refund_id: refundId }) },
  }
  // @ts-ignore
  Deno.serve((req: Request) => handle(req, { db, stripeKey: env('STRIPE_SECRET_KEY'), fetchFn: fetch, log: (m: string, x?: unknown) => console.log(m, JSON.stringify(x ?? {})) }))
}

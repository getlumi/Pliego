// Pliego · stripe-shop-onboarding
// Registro de la papelería en Stripe para recibir ENTREGAS (Stripe Connect, Accounts v2, Dashboard completo, cargos directos).
// Acciones (POST {action: ...}) — todas exigen sesión y solo operan sobre la papelería DEL PROPIO usuario:
//   'request'    → la papelería pide recibir entregas (queda pendiente; el admin la habilita en delivery_approved).
//   'start'      → (solo si el admin la habilitó) crea su cuenta de Stripe si no existe y devuelve un enlace NUEVO de registro.
//                  Se puede pedir cuantas veces quiera sin costo: cada enlace es de un solo uso y dura minutos.
//   'status'     → pregunta a Stripe cómo va la cuenta y actualiza printshop_payment_accounts (no depende de avisos).
//   'set_today'  → enciende/apaga "Recibir entregas hoy" (solo si ya puede cobrar).
// Un solo archivo. Despliegue: Verify JWT = ON. Secreto: STRIPE_SECRET_KEY. Ajuste opcional: app_settings 'app_base_url'.
// NOTA: usa la API v2 de Stripe en versión PREVIEW (docs de 15-dic-2026): revisar la versión antes de producción.

const STRIPE_V2_VERSION = '2026-11-18.preview'
export interface Account { printshop_id: string; stripe_account_id: string | null; delivery_approved: boolean | null; accepting_today: boolean | null; charges_enabled: boolean | null; details_submitted: boolean | null }
export interface Shop { id: string; name: string }
export interface Db {
  getUser(token: string): Promise<{ id: string } | null>
  getShopByOwner(userId: string): Promise<Shop | null>
  getAccount(shopId: string): Promise<Account | null>
  getSettings(): Promise<Record<string, string>>
  markRequested(shopId: string): Promise<void>
  saveAccountId(shopId: string, stripeAccountId: string): Promise<void>
  saveStatus(shopId: string, patch: { charges_enabled: boolean; details_submitted: boolean }): Promise<void>
  setAccepting(shopId: string, value: boolean): Promise<void>
}
export interface Deps { db: Db; stripeKey: string; fetchFn: typeof fetch; origin?: string | null }

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const fail = (status: number, code: string, message: string, detail?: string) => json({ ok: false, code, message, ...(detail ? { detail } : {}) }, status)
// Motivo que devolvió Stripe (tipo, código y mensaje; sin llaves): ayuda a diagnosticar en pruebas y queda en los logs de la función.
function stripeDetail(r: { status: number; data: any }): string {
  const e = r.data?.error ?? r.data
  const txt = `HTTP ${r.status} ${e?.type ?? ''} ${e?.code ?? ''} ${e?.message ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 400)
  console.error('stripe-shop-onboarding stripe error:', txt)
  return txt
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export function baseUrl(settings: Record<string, string>, origin: string | null | undefined): string | null {
  const fromSetting = (settings['app_base_url'] ?? '').replace(/"/g, '').trim()
  if (/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(fromSetting)) return fromSetting
  if (origin && /^https:\/\/([a-z0-9-]+\.)*(pliego\.live|vercel\.app)$/i.test(origin)) return origin
  return null
}

async function stripeV2(deps: Deps, method: 'GET' | 'POST', path: string, body?: unknown, idem?: string): Promise<{ ok: boolean; status: number; data: any }> {
  try {
    const res = await deps.fetchFn(`https://api.stripe.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${deps.stripeKey}`, 'Stripe-Version': STRIPE_V2_VERSION, 'Content-Type': 'application/json', ...(idem ? { 'Idempotency-Key': idem } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) }
  } catch { return { ok: false, status: 0, data: null } }
}

// Interpreta la cuenta v2: ¿ya puede cobrar con tarjeta? ¿ya mandó todo lo que Stripe pide ahora?
export function readAccountState(acct: any): { charges_enabled: boolean; details_submitted: boolean } {
  const card = acct?.configuration?.merchant?.capabilities?.card_payments
  const charges_enabled = card?.status === 'active'
  const entries: any[] = Array.isArray(acct?.requirements?.entries) ? acct.requirements.entries : []
  const pending = entries.some(e => ['currently_due', 'past_due'].includes(e?.minimum_deadline?.status))
  return { charges_enabled, details_submitted: !pending }
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return fail(405, 'metodo', 'Método no permitido')
  const { db } = deps
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const user = token ? await db.getUser(token) : null
  if (!user) return fail(401, 'sin_sesion', 'Tu sesión venció. Entra de nuevo.')
  let b: any; try { b = await req.json() } catch { return fail(400, 'cuerpo', 'Solicitud inválida.') }
  const shop = await db.getShopByOwner(user.id)
  if (!shop) return fail(403, 'sin_papeleria', 'Esta cuenta no tiene una papelería.')       // un cliente jamás llega a operar nada
  const acct = await db.getAccount(shop.id)

  switch (b?.action) {
    case 'request': {
      if (acct?.delivery_approved) return json({ ok: true, state: 'habilitada' })
      await db.markRequested(shop.id)
      return json({ ok: true, state: 'solicitud_enviada', message: 'Recibimos tu solicitud. Te avisaremos cuando esté habilitada.' })
    }

    case 'start': {
      if (!acct?.delivery_approved) return fail(403, 'no_habilitada', 'Aún no te habilitamos para entregas. Envía tu solicitud y espera nuestro aviso.')
      const settings = await db.getSettings()
      const base = baseUrl(settings, deps.origin)
      if (!base) return fail(500, 'sin_url', 'No pudimos preparar el regreso a Pliego. Avísanos desde Soporte.')
      let accountId = acct.stripe_account_id
      if (!accountId) {
        const contact = typeof b.contact_email === 'string' && EMAIL.test(b.contact_email.trim()) ? b.contact_email.trim() : undefined
        const created = await stripeV2(deps, 'POST', '/v2/core/accounts', {
          display_name: shop.name.slice(0, 100),
          ...(contact ? { contact_email: contact } : {}),
          dashboard: 'full',
          identity: { country: 'mx' },
          configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
          defaults: { currency: 'mxn', responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' }, locales: ['es-419'] },
        }, `shop-account-${shop.id}`)
        if (!created.ok || !created.data?.id) return fail(502, 'stripe', 'No pudimos conectar con Stripe. Intenta de nuevo en unos minutos; no se cobró nada.', stripeDetail(created))
        accountId = created.data.id as string
        await db.saveAccountId(shop.id, accountId)
      }
      const link = await stripeV2(deps, 'POST', '/v2/core/account_links', {
        account: accountId,
        use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'eventually_due' }, return_url: `${base}/?stripe=return`, refresh_url: `${base}/?stripe=refresh` } },
      })
      if (!link.ok || !link.data?.url) return fail(502, 'stripe', 'No pudimos generar tu enlace de Stripe. Vuelve a intentarlo; es gratis y puedes repetirlo.', stripeDetail(link))
      return json({ ok: true, url: link.data.url })
    }

    case 'status': {
      if (!acct?.stripe_account_id) return json({ ok: true, state: acct?.delivery_approved ? 'sin_cuenta' : 'no_habilitada', charges_enabled: false })
      const r = await stripeV2(deps, 'GET', `/v2/core/accounts/${encodeURIComponent(acct.stripe_account_id)}?include[]=configuration.merchant&include[]=requirements`)
      if (!r.ok || !r.data) return fail(502, 'stripe', 'No pudimos consultar a Stripe ahora. Intenta de nuevo en un momento.', stripeDetail(r))
      const st = readAccountState(r.data)
      await db.saveStatus(shop.id, st)
      return json({ ok: true, state: st.charges_enabled ? 'activada' : (st.details_submitted ? 'en_revision' : 'falta_informacion'), ...st })
    }

    case 'set_today': {
      if (typeof b.value !== 'boolean') return fail(400, 'cuerpo', 'Valor no válido.')
      if (b.value && !(acct?.delivery_approved && acct.charges_enabled && acct.stripe_account_id))
        return fail(409, 'no_lista', 'Todavía no puedes recibir entregas: termina tu registro en Stripe primero.')
      await db.setAccepting(shop.id, b.value)
      return json({ ok: true, accepting_today: b.value })
    }
    default: return fail(400, 'accion', 'Acción no válida.')
  }
}

// @ts-ignore Deno solo existe en Supabase
if (typeof Deno !== 'undefined') {
  // @ts-ignore
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2')
  // @ts-ignore
  const env = (k: string) => Deno.env.get(k) ?? ''
  const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'))
  const now = () => new Date().toISOString()
  const db: Db = {
    async getUser(token) { const { data, error } = await sb.auth.getUser(token); return error || !data?.user ? null : { id: data.user.id } },
    async getShopByOwner(userId) { const { data } = await sb.from('printshops').select('id,name').eq('owner_id', userId).maybeSingle(); return data },
    async getAccount(shopId) { const { data } = await sb.from('printshop_payment_accounts').select('printshop_id,stripe_account_id,delivery_approved,accepting_today,charges_enabled,details_submitted').eq('printshop_id', shopId).maybeSingle(); return data },
    async getSettings() { const { data } = await sb.from('app_settings').select('key,value'); const o: Record<string, string> = {}; for (const r of data ?? []) o[r.key] = typeof r.value === 'string' ? r.value : JSON.stringify(r.value); return o },
    async markRequested(shopId) { await sb.from('printshop_payment_accounts').upsert({ printshop_id: shopId, delivery_requested_at: now(), updated_at: now() }, { onConflict: 'printshop_id', ignoreDuplicates: false }) },
    async saveAccountId(shopId, id) { await sb.from('printshop_payment_accounts').upsert({ printshop_id: shopId, stripe_account_id: id, updated_at: now() }, { onConflict: 'printshop_id' }) },
    async saveStatus(shopId, p) { await sb.from('printshop_payment_accounts').update({ ...p, updated_at: now() }).eq('printshop_id', shopId) },
    async setAccepting(shopId, v) { await sb.from('printshop_payment_accounts').update({ accepting_today: v, updated_at: now() }).eq('printshop_id', shopId) },
  }
  // @ts-ignore
  Deno.serve((req: Request) => handle(req, { db, stripeKey: env('STRIPE_SECRET_KEY'), fetchFn: fetch, origin: req.headers.get('Origin') }))
}

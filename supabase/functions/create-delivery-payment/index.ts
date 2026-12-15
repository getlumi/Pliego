// Pliego · create-delivery-payment
// Crea el checkout de una ENTREGA y el PaymentIntent en la cuenta Stripe de la papelería (Connect, cargo directo).
// Reglas: el precio lo decide SOLO el servidor con precios de la base de datos; el pedido NO existe hasta que
// el pago se confirme (eso lo hace confirm-delivery-payment). Nunca devuelve llaves secretas.
// Un solo archivo (para pegar en el panel de Supabase). Despliegue: Verify JWT = ON.

// ───────────── Precio de la entrega (copia de _shared/delivery_pricing.ts; las pruebas comparan ambas) ─────────────
interface Cfg { courierPayCents: number; pliegoCommissionCents: number; ivaRate: number; stripePct: number; stripeFixedCents: number }
const DEFAULT_CFG: Cfg = { courierPayCents: 4000, pliegoCommissionCents: 1500, ivaRate: 0.16, stripePct: 0.036, stripeFixedCents: 300 }
export function quoteDelivery(printCents: number, cfg: Cfg = DEFAULT_CFG) {
  if (!Number.isInteger(printCents) || printCents < 0) throw new Error('printCents inválido')
  const feeCents = Math.round((cfg.courierPayCents + cfg.pliegoCommissionCents) * (1 + cfg.ivaRate))
  const fixedIva = Math.round(cfg.stripeFixedCents * (1 + cfg.ivaRate))
  const pctIva = cfg.stripePct * (1 + cfg.ivaRate)
  const totalCents = Math.ceil((printCents + feeCents + fixedIva) / (1 - pctIva))
  return { printCents, feeCents, totalCents, deliveryCents: totalCents - printCents }
}
function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000, rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// ───────────── Reglas de alcance de entregas v1 (decisión del dueño, 12-dic-2026) ─────────────
// Solo Bond y Opalina, B/N o color, y los tamaños de imagen existentes. Sin fotográfico, sin doble carta, sin personalizados.
export const ALLOWED_SERVICE_TYPES = new Set([
  'bn_bond', 'color_bond', 'opalina_bn', 'opalina_color',
  'color_imagen_cuarto', 'color_imagen_medio', 'color_imagen_completa',
  'opalina_imagen_cuarto', 'opalina_imagen_medio', 'opalina_imagen_completa',
])
const ALLOWED_PAPER = new Set(['carta', 'oficio'])
const MAX_LINES = 20, MAX_COUNT = 500, MAX_COPIES = 50, MAX_PRODUCT_LINES = 10, MAX_QTY = 20
const MAX_OPEN_CHECKOUTS = 3

// ───────────── Acceso a datos (en pruebas se sustituye por una versión falsa) ─────────────
export interface Db {
  getUser(token: string): Promise<{ id: string } | null>
  getSettings(): Promise<Record<string, string>>
  getUserRow(id: string): Promise<{ subscription_status: string | null; account_suspended: boolean | null } | null>
  getShop(id: string): Promise<{ id: string; latitude: number; longitude: number; is_available: boolean | null } | null>
  getPaymentAccount(shopId: string): Promise<{ stripe_account_id: string | null; accepting_today: boolean | null } | null>
  shopEligible(shopId: string): Promise<boolean>
  getAddress(id: string, userId: string): Promise<{ id: string; latitude: number; longitude: number } | null>
  getServices(shopId: string, ids: string[]): Promise<{ id: string; service_type: string; price_per_sheet: number; enabled: boolean }[]>
  getProducts(shopId: string, ids: string[]): Promise<{ id: string; name: string; price: number; enabled: boolean }[]>
  countOpenCheckouts(userId: string): Promise<number>
  insertCheckout(row: Record<string, unknown>): Promise<{ id: string } | null>
  updateCheckout(id: string, patch: Record<string, unknown>): Promise<void>
}
export interface Deps { db: Db; stripeKey: string; fetchFn: typeof fetch }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const fail = (status: number, code: string, message: string) => json({ ok: false, code, message }, status)

const isInt = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max
const isUuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
const parseBool = (v: string | undefined) => (v ?? '').replace(/"/g, '').trim().toLowerCase() === 'true'
function parseJson<T>(v: string | undefined, fallback: T): T { try { return v ? JSON.parse(v) as T : fallback } catch { return fallback } }

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return fail(405, 'metodo', 'Método no permitido')
  const { db } = deps

  // 1. Sesión
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return fail(401, 'sin_sesion', 'Inicia sesión para continuar.')
  const user = await db.getUser(token)
  if (!user) return fail(401, 'sin_sesion', 'Tu sesión venció. Entra de nuevo.')

  // 2. Cuerpo
  let b: any
  try { b = await req.json() } catch { return fail(400, 'cuerpo', 'Solicitud inválida.') }
  if (!isUuid(b?.shop_id) || !isUuid(b?.address_id)) return fail(400, 'cuerpo', 'Falta la papelería o el domicilio.')
  if (typeof b.file_url !== 'string' || !b.file_url.startsWith(user.id + '/') || b.file_url.includes('..') || b.file_url.length > 300)
    return fail(400, 'archivo', 'El archivo del pedido no es válido.')
  if (!isInt(b.copies, 1, MAX_COPIES)) return fail(400, 'copias', 'Número de copias no válido.')
  if (!ALLOWED_PAPER.has(b.paper_size)) return fail(400, 'tamano_no_disponible', 'A domicilio solo está disponible en tamaño Carta u Oficio.')
  if (!['bn', 'color'].includes(b.color_mode)) return fail(400, 'cuerpo', 'Modo de color no válido.')
  if (!['vertical', 'horizontal'].includes(b.orientation ?? 'vertical')) return fail(400, 'cuerpo', 'Orientación no válida.')
  if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > MAX_LINES) return fail(400, 'cuerpo', 'El pedido no tiene hojas.')
  for (const l of b.lines) if (!isUuid(l?.service_id) || !isInt(l?.count, 1, MAX_COUNT)) return fail(400, 'cuerpo', 'Detalle de hojas no válido.')
  const storeReq: { product_id: string; quantity: number }[] = Array.isArray(b.store_items) ? b.store_items : []
  if (storeReq.length > MAX_PRODUCT_LINES) return fail(400, 'cuerpo', 'Demasiados productos.')
  for (const it of storeReq) if (!isUuid(it?.product_id) || !isInt(it?.quantity, 1, MAX_QTY)) return fail(400, 'cuerpo', 'Producto no válido.')
  if (new Set(storeReq.map(i => i.product_id)).size !== storeReq.length) return fail(400, 'cuerpo', 'Producto repetido.')
  if (!isInt(b.expected_goods_cents, 1, 10_000_00)) return fail(400, 'cuerpo', 'Falta el total esperado.')

  // 3. Interruptor y piloto
  const settings = await db.getSettings()
  const enabled = parseBool(settings['delivery_enabled'])
  const pilot = parseJson<string[]>(settings['delivery_pilot_user_ids'], [])
  if (!enabled && !pilot.includes(user.id)) return fail(403, 'no_disponible', 'Las entregas a domicilio aún no están disponibles para tu cuenta.')
  const cfg: Cfg = { ...DEFAULT_CFG, ...parseJson<Partial<Cfg>>(settings['delivery_pricing'], {}) }
  const maxRadius = Number(settings['delivery_max_radius_m']) > 0 ? Number(settings['delivery_max_radius_m']) : 6000

  // 4. Cliente: suscripción activa y cuenta sin suspender
  const u = await db.getUserRow(user.id)
  if (!u) return fail(403, 'cuenta', 'No encontramos tu cuenta.')
  if (u.account_suspended) return fail(403, 'cuenta_suspendida', 'Tu cuenta está suspendida.')
  if (!['active', 'exento'].includes(u.subscription_status ?? '')) return fail(403, 'solo_suscriptores', 'La entrega a domicilio es para suscriptores del Plan Ilimitado.')

  // 5. Papelería habilitada para entregas hoy
  const shop = await db.getShop(b.shop_id)
  if (!shop || shop.is_available === false) return fail(409, 'tienda_no_disponible', 'Esta papelería no está disponible ahora.')
  const acct = await db.getPaymentAccount(shop.id)
  if (!acct?.stripe_account_id || !(await db.shopEligible(shop.id))) return fail(409, 'tienda_sin_entregas', 'Esta papelería no hace entregas a domicilio.')
  if (!acct.accepting_today) return fail(409, 'tienda_no_recibe_hoy', 'Esta papelería no está recibiendo entregas hoy.')

  // 6. Domicilio del cliente y distancia
  const addr = await db.getAddress(b.address_id, user.id)
  if (!addr) return fail(400, 'domicilio', 'El domicilio no es válido.')
  const dist = distanceMeters(shop.latitude, shop.longitude, addr.latitude, addr.longitude)
  if (dist > maxRadius) return fail(409, 'muy_lejos', 'Tu domicilio queda fuera del área de entrega de esta papelería.')

  // 7. Límite de checkouts abiertos (anti abuso)
  if (await db.countOpenCheckouts(user.id) >= MAX_OPEN_CHECKOUTS) return fail(429, 'demasiados', 'Tienes pagos de entrega pendientes. Espera unos minutos.')

  // 8. Precio de la impresión: SOLO con precios de la base de datos
  const svcIds = [...new Set(b.lines.map((l: any) => l.service_id as string))]
  const svcs = await db.getServices(shop.id, svcIds)
  const svcById = new Map(svcs.map(s => [s.id, s]))
  let printCents = 0, totalPages = 0
  for (const l of b.lines as { service_id: string; count: number }[]) {
    const s = svcById.get(l.service_id)
    if (!s || !s.enabled) return fail(409, 'servicio_no_disponible', 'Un tipo de hoja de tu pedido ya no está disponible.')
    if (!ALLOWED_SERVICE_TYPES.has(s.service_type)) return fail(409, 'servicio_no_disponible', 'Ese tipo de hoja no está disponible a domicilio.')
    const unit = Math.round(Number(s.price_per_sheet) * 100)
    if (!Number.isFinite(unit) || unit < 0) return fail(409, 'precio_invalido', 'Precio de hoja no válido.')
    printCents += unit * l.count * b.copies
    totalPages += l.count
  }
  // 9. Productos de la tienda
  let storeCents = 0
  const storeSnapshot: { product_id: string; name: string; price: number; quantity: number }[] = []
  if (storeReq.length) {
    const prods = await db.getProducts(shop.id, storeReq.map(i => i.product_id))
    const pById = new Map(prods.map(p => [p.id, p]))
    for (const it of storeReq) {
      const p = pById.get(it.product_id)
      if (!p || !p.enabled) return fail(409, 'producto_no_disponible', 'Un producto de tu pedido ya no está disponible.')
      storeCents += Math.round(Number(p.price) * 100) * it.quantity
      storeSnapshot.push({ product_id: p.id, name: p.name, price: Number(p.price), quantity: it.quantity })
    }
  }
  const goodsCents = printCents + storeCents
  if (goodsCents <= 0) return fail(409, 'precio_invalido', 'El pedido no tiene un monto válido.')
  if (goodsCents !== b.expected_goods_cents) {
    // El precio que vio el cliente no coincide con el real: no se cobra; la app debe recargar los precios.
    return json({ ok: false, code: 'precio_distinto', message: 'Los precios cambiaron. Revisa tu pedido.', server_goods_cents: goodsCents }, 409)
  }
  const q = quoteDelivery(goodsCents, cfg)

  // 10. Checkout (todavía NO hay pedido)
  const draft = {
    file_url: b.file_url, file_name: String(b.file_name ?? '').slice(0, 200), file_count: isInt(b.file_count, 1, 50) ? b.file_count : 1,
    copies: b.copies, orientation: b.orientation ?? 'vertical', paper_size: b.paper_size, color_mode: b.color_mode,
    service_type: svcById.get((b.lines as any[])[0].service_id)!.service_type,
    special_instructions: String(b.special_instructions ?? '').slice(0, 500),
    image_items: Array.isArray(b.image_items) ? b.image_items : null,
    store_items: storeSnapshot.length ? storeSnapshot : null, store_total: storeCents / 100,
    user_name: typeof b.user_name === 'string' ? b.user_name.slice(0, 80) : null,
    lines: b.lines, total_pages: totalPages,
  }
  const row = await db.insertCheckout({
    user_id: user.id, printshop_id: shop.id, address_id: addr.id, draft,
    currency: 'mxn',
    print_amount: printCents / 100,                       // solo impresión (estimated_cost); los productos van en draft.store_total
    delivery_amount: q.deliveryCents / 100,
    total_amount: q.totalCents / 100,
    application_fee_amount: q.feeCents / 100,
    stripe_account_id: acct.stripe_account_id,
  })
  if (!row) return fail(500, 'checkout', 'No pudimos preparar el pago. Intenta de nuevo.')

  // 11. PaymentIntent en la cuenta de la papelería (cargo directo)
  const form = new URLSearchParams()
  form.set('amount', String(q.totalCents))
  form.set('currency', 'mxn')
  form.append('payment_method_types[]', 'card')
  form.set('application_fee_amount', String(q.feeCents))
  form.set('description', 'Pedido Pliego con entrega a domicilio')
  form.set('metadata[checkout_id]', row.id)
  form.set('metadata[user_id]', user.id)
  form.set('metadata[kind]', 'delivery')
  let res: Response
  try {
    res = await deps.fetchFn('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deps.stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Stripe-Account': acct.stripe_account_id,
        'Idempotency-Key': `delivery-checkout-${row.id}`,
      },
      body: form.toString(),
    })
  } catch {
    await db.updateCheckout(row.id, { status: 'fallido', failure_reason: 'stripe_sin_conexion' })
    return fail(502, 'stripe', 'No pudimos conectar con el pago. No se cobró nada. Intenta de nuevo.')
  }
  const pi = await res.json().catch(() => null)
  if (!res.ok || !pi?.id || !pi?.client_secret) {
    await db.updateCheckout(row.id, { status: 'fallido', failure_reason: 'stripe_no_creo_pago' })
    return fail(502, 'stripe', 'No pudimos preparar el pago. No se cobró nada. Intenta de nuevo.')
  }
  await db.updateCheckout(row.id, { stripe_payment_intent_id: pi.id })

  return json({
    ok: true, checkout_id: row.id, client_secret: pi.client_secret, stripe_account_id: acct.stripe_account_id,
    quote: { goods_cents: goodsCents, delivery_cents: q.deliveryCents, total_cents: q.totalCents },
  })
}

// ───────────── Arranque en Supabase (Deno) ─────────────
// @ts-ignore Deno solo existe en Supabase
if (typeof Deno !== 'undefined') {
  // @ts-ignore
  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2')
  // @ts-ignore
  const env = (k: string) => Deno.env.get(k) ?? ''
  const sb = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'))
  const db: Db = {
    async getUser(token) { const { data, error } = await sb.auth.getUser(token); return error || !data?.user ? null : { id: data.user.id } },
    async getSettings() { const { data } = await sb.from('app_settings').select('key,value'); const o: Record<string, string> = {}; for (const r of data ?? []) o[r.key] = typeof r.value === 'string' ? r.value : JSON.stringify(r.value); return o },
    async getUserRow(id) { const { data } = await sb.from('users').select('subscription_status,account_suspended').eq('id', id).maybeSingle(); return data },
    async getShop(id) { const { data } = await sb.from('printshops').select('id,latitude,longitude,is_available').eq('id', id).maybeSingle(); return data },
    async getPaymentAccount(id) { const { data } = await sb.from('printshop_payment_accounts').select('stripe_account_id,accepting_today').eq('printshop_id', id).maybeSingle(); return data },
    async shopEligible(id) { const { data } = await sb.rpc('delivery_shop_eligible', { p_printshop_id: id }); return data === true },
    async getAddress(id, userId) { const { data } = await sb.from('delivery_addresses').select('id,latitude,longitude').eq('id', id).eq('user_id', userId).maybeSingle(); return data },
    async getServices(shopId, ids) { const { data } = await sb.from('printshop_services').select('id,service_type,price_per_sheet,enabled').eq('printshop_id', shopId).in('id', ids); return data ?? [] },
    async getProducts(shopId, ids) { const { data } = await sb.from('printshop_products').select('id,name,price,enabled').eq('printshop_id', shopId).in('id', ids); return data ?? [] },
    async countOpenCheckouts(userId) { const { count } = await sb.from('delivery_checkouts').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('status', 'creado').gt('expires_at', new Date().toISOString()); return count ?? 0 },
    async insertCheckout(row) { const { data, error } = await sb.from('delivery_checkouts').insert(row).select('id').single(); return error ? null : data },
    async updateCheckout(id, patch) { await sb.from('delivery_checkouts').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id) },
  }
  // @ts-ignore
  Deno.serve((req: Request) => handle(req, { db, stripeKey: env('STRIPE_SECRET_KEY'), fetchFn: fetch }))
}

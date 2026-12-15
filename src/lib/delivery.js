// Pliego · Entrega a domicilio (cliente) — lógica pura, sin pantalla ni red, para poder probarla.
// El SERVIDOR vuelve a calcular todo con los precios de la base y exige que coincida con lo que aquí se manda;
// estas funciones solo arman la solicitud y traducen las respuestas a mensajes claros.

// Tipos permitidos en entregas v1 (espejo de create-delivery-payment; el servidor es quien manda).
const ALLOWED = new Set(['bn_bond', 'color_bond', 'opalina_bn', 'opalina_color',
  'color_imagen_cuarto', 'color_imagen_medio', 'color_imagen_completa',
  'opalina_imagen_cuarto', 'opalina_imagen_medio', 'opalina_imagen_completa'])

export const cents = (mxn) => Math.round((Number(mxn) || 0) * 100)
export const money = (c) => `$${(c / 100).toFixed(2)}`

// ¿Puede ESTE pedido ir a domicilio? → { ok:true } | { ok:false, reason }
export function deliveryEligibility({ items, services, orientation }) {
  if (!items?.length) return { ok: false, reason: 'Sube un documento para ver la opción a domicilio.' }
  const bad = []
  for (const it of items) {
    if (it.breakdown) {
      for (const l of it.breakdown.lines ?? []) if (!ALLOWED.has(l.service_type)) bad.push(l.service_type)
    } else if (!it.service || !ALLOWED.has(it.service.service_type)) bad.push(it.service?.service_type ?? 'sin_tipo')
  }
  if (bad.length) return { ok: false, reason: 'A domicilio solo hacemos hojas Bond y Opalina, en blanco y negro o color. Para este pedido usa "Recoger".' }
  if (orientation && !['vertical', 'horizontal'].includes(orientation)) return { ok: false, reason: 'Orientación no válida.' }
  return { ok: true }
}

// Agrupa las hojas por tipo de impresión: [{service_id, count}] (count = hojas POR copia; el servidor multiplica por copias).
export function buildLines({ items, services }) {
  const byId = new Map()
  const add = (id, n) => { if (id && n > 0) byId.set(id, (byId.get(id) ?? 0) + n) }
  for (const it of items) {
    if (it.breakdown) {
      for (const l of it.breakdown.lines ?? []) {
        const svc = services.find(s => s.service_type === l.service_type)
        add(svc?.id, l.count ?? l.pages ?? 0)
      }
    } else add(it.service?.id, it.pages)
  }
  return [...byId].map(([service_id, count]) => ({ service_id, count }))
}

// Lo que cuesta lo impreso según las líneas × precios × copias (en centavos) — debe coincidir con el total mostrado.
export function linesCents(lines, services, copies) {
  return lines.reduce((s, l) => s + cents(services.find(x => x.id === l.service_id)?.price_per_sheet) * l.count, 0) * (copies ?? 1)
}

export function colorModeOf(lines, services) {
  return lines.some(l => (services.find(s => s.id === l.service_id)?.service_type ?? '').includes('color')) ? 'color' : 'bn'
}

export function buildRequest({ shopId, addressId, fileUrl, fileName, fileCount, copies, orientation, paperSize, instructions, userName, lines, services, storeItems }) {
  const storeCents = (storeItems ?? []).reduce((s, i) => s + cents(i.price) * i.quantity, 0)
  return {
    shop_id: shopId, address_id: addressId, file_url: fileUrl, file_name: fileName, file_count: fileCount,
    copies, orientation: orientation ?? 'vertical', paper_size: paperSize, color_mode: colorModeOf(lines, services),
    special_instructions: instructions ?? '', user_name: userName ?? null, lines,
    store_items: (storeItems ?? []).map(i => ({ product_id: i.product_id ?? i.id, quantity: i.quantity })),
    expected_goods_cents: linesCents(lines, services, copies) + storeCents,
  }
}

// Ruta de subida: documents/<user_id>/<upload_id>/<nombre> — el servidor exige que empiece con "<user_id>/".
export function uploadPath(userId, uploadId, name) {
  const safe = String(name || 'documento').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.{2,}/g, '.').replace(/^\.+/, '').slice(0, 80) || 'documento'
  return `${userId}/${uploadId}/${safe}`
}

// Traduce la respuesta de create-delivery-payment. kind: 'ok' | 'price_changed' | 'error'
export function readCreateResult(status, body) {
  if (body?.ok && body.client_secret && body.checkout_id && body.stripe_account_id && body.quote) return { kind: 'ok', ...body }
  if (status === 409 && body?.code === 'precio_distinto') return { kind: 'price_changed', message: body.message ?? 'Los precios cambiaron. Revisa tu pedido.' }
  return { kind: 'error', message: body?.message ?? 'No pudimos preparar el pago. No se cobró nada. Intenta de nuevo.' }
}

// Traduce la respuesta de confirm-delivery-payment. Estados DESCONOCIDOS nunca se tratan como éxito.
export function readConfirmResult(status, body) {
  const st = body?.state
  if (body?.ok && st === 'pedido_creado' && body.order_id) return { kind: 'done', orderId: body.order_id }
  if (st === 'pendiente' || st === 'pending') return { kind: 'pending', message: body?.message ?? 'Tu banco aún está confirmando el pago. No vuelvas a pagar; se refleja en unos momentos.' }
  if (st === 'rechazado') return { kind: 'rejected', message: body?.message ?? 'Tu tarjeta rechazó el pago. No se cobró nada. Prueba con otra tarjeta.' }
  if (st === 'cancelado' || st === 'expirado') return { kind: 'expired', message: body?.message ?? 'Este pago ya no está vigente. No se cobró nada. Arma tu pedido de nuevo.' }
  if (st === 'reembolsado') return { kind: 'refunded', message: body?.message ?? 'No pudimos completar tu pedido y te devolvimos el pago completo.' }
  if (st === 'reembolso_pendiente') return { kind: 'refund_pending', message: body?.message ?? 'No pudimos completar tu pedido. Tu reembolso está en proceso; si no lo ves en unos días escríbenos a Soporte.' }
  return { kind: 'unknown', message: body?.message ?? 'No pudimos confirmar tu pago. NO vuelvas a pagar: revisa Historial o escríbenos a Soporte.' }
}

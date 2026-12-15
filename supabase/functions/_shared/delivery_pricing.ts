// Pliego · Precio de la ENTREGA (módulo puro, sin red ni base de datos; se prueba con Node).
// Todo en CENTAVOS ENTEROS para evitar errores de decimales.
//
// Modelo (decisiones del dueño, 12-dic-2026):
//  - al repartidor: $40 netos por entrega (courierPayCents)
//  - comisión de Pliego: $15 sin IVA (pliegoCommissionCents)
//  - IVA 16% sobre (repartidor + comisión)            -> A = application_fee (lo que retiene Pliego)
//  - Stripe 3.6% + $3 + IVA 16% sobre el TOTAL cobrado, trasladado al cliente para que la
//    papelería reciba EXACTAMENTE el valor de su impresión.
//  T = (P + A + fijoStripeConIVA) / (1 - pctStripeConIVA)   (se redondea hacia arriba al centavo)
// Los valores se leen de app_settings('delivery_pricing') y estos son solo los valores por defecto.

export interface DeliveryPricingConfig {
  courierPayCents: number          // 4000
  pliegoCommissionCents: number    // 1500
  ivaRate: number                  // 0.16
  stripePct: number                // 0.036
  stripeFixedCents: number         // 300
}

export const DEFAULT_PRICING: DeliveryPricingConfig = {
  courierPayCents: 4000,
  pliegoCommissionCents: 1500,
  ivaRate: 0.16,
  stripePct: 0.036,
  stripeFixedCents: 300,
}

export interface DeliveryQuote {
  printCents: number        // lo que recibe la papelería (valor de la impresión)
  feeCents: number          // application_fee_amount (retiene Pliego, IVA incluido)
  totalCents: number        // lo que paga el cliente
  deliveryCents: number     // envío mostrado = total - impresión
}

export function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0
}

export function quoteDelivery(printCents: number, cfg: DeliveryPricingConfig = DEFAULT_PRICING): DeliveryQuote {
  if (!Number.isInteger(printCents) || printCents < 0) throw new Error('printCents inválido')
  const feeCents = Math.round((cfg.courierPayCents + cfg.pliegoCommissionCents) * (1 + cfg.ivaRate))
  const stripeFixedWithIva = Math.round(cfg.stripeFixedCents * (1 + cfg.ivaRate))
  const stripePctWithIva = cfg.stripePct * (1 + cfg.ivaRate)
  const totalCents = Math.ceil((printCents + feeCents + stripeFixedWithIva) / (1 - stripePctWithIva))
  return { printCents, feeCents, totalCents, deliveryCents: totalCents - printCents }
}

// Cotización del REINTENTO (solo envío, sin impresión): se cobra en la cuenta de Pliego.
export function quoteRetry(cfg: DeliveryPricingConfig = DEFAULT_PRICING): DeliveryQuote {
  return quoteDelivery(0, cfg)
}

// Lo que le queda a la papelería tras la comisión de Stripe (para pruebas y para el admin).
export function stripeFeeCents(totalCents: number, cfg: DeliveryPricingConfig = DEFAULT_PRICING): number {
  return Math.round((totalCents * cfg.stripePct + cfg.stripeFixedCents) * (1 + cfg.ivaRate))
}

// ── Validación del precio de impresión que manda la app ─────────────────────
// El desglose por hoja (color/imágenes) se calcula en el teléfono; el servidor solo puede
// comprobar que el monto caiga dentro de lo posible con los precios REALES de la papelería.
export interface PriceBounds { minCents: number; maxCents: number }

export function printPriceBounds(totalPages: number, copies: number, enabledPricesPerSheet: number[]): PriceBounds | null {
  if (!isPositiveInt(totalPages) || !isPositiveInt(copies) || enabledPricesPerSheet.length === 0) return null
  const prices = enabledPricesPerSheet.filter(p => Number.isFinite(p) && p >= 0)
  if (prices.length === 0) return null
  const lo = Math.min(...prices), hi = Math.max(...prices)
  return {
    minCents: Math.round(lo * 100) * totalPages * copies,
    maxCents: Math.round(hi * 100) * totalPages * copies,
  }
}

export function printPriceWithinBounds(printCents: number, b: PriceBounds | null): boolean {
  return !!b && Number.isInteger(printCents) && printCents >= b.minCents && printCents <= b.maxCents && printCents > 0
}

// Distancia en metros (haversine) — para el radio máximo de entrega.
export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000, rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

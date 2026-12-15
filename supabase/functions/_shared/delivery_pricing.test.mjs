import assert from 'node:assert/strict'
import { quoteDelivery, quoteRetry, stripeFeeCents, printPriceBounds, printPriceWithinBounds, distanceMeters } from './delivery_pricing.ts'
const t = (n, f) => { f(); console.log('PASS', n) }

// Tabla del documento de tarifa (comisión $15, repartidor $40)
t('P=$50  -> total $122.40 / envío $72.40', () => { const q = quoteDelivery(5000);  assert.equal(q.totalCents, 12240); assert.equal(q.deliveryCents, 7240) })
t('P=$100 -> total $174.58 / envío $74.58', () => { const q = quoteDelivery(10000); assert.equal(q.totalCents, 17458); assert.equal(q.feeCents, 6380) })
t('P=$150 -> total $226.75', () => assert.equal(quoteDelivery(15000).totalCents, 22675))
t('P=$200 -> total $278.93', () => assert.equal(quoteDelivery(20000).totalCents, 27893))
t('Reintento solo envío -> $70.22', () => assert.equal(quoteRetry().totalCents, 7022))

// La papelería recibe al menos el valor de su impresión (tras Stripe y la comisión de Pliego)
for (const p of [100, 500, 1000, 2300, 5000, 10000, 20000, 77777]) {
  t(`papelería recibe >= impresión (P=${p}c)`, () => {
    const q = quoteDelivery(p)
    const shopNet = q.totalCents - stripeFeeCents(q.totalCents) - q.feeCents
    assert.ok(shopNet >= p - 1, `neto ${shopNet} < ${p}`)     // tolerancia de 1 centavo por redondeo de Stripe
  })
}
// Pliego conserva ~ $15: A - courier - IVA(A)  (sin mensajes)
t('margen de Pliego = $15', () => {
  const q = quoteDelivery(10000)
  const iva = q.feeCents - Math.round(q.feeCents / 1.16)
  assert.equal(q.feeCents - 4000 - iva, 1500)
})
t('entradas inválidas', () => { assert.throws(() => quoteDelivery(-1)); assert.throws(() => quoteDelivery(1.5)) })

// Límites del precio de impresión
t('límites: 3 hojas x 2 copias, precios 1..6', () => {
  const b = printPriceBounds(3, 2, [1, 6, 2])
  assert.deepEqual(b, { minCents: 600, maxCents: 3600 })
  assert.equal(printPriceWithinBounds(600, b), true)
  assert.equal(printPriceWithinBounds(599, b), false)
  assert.equal(printPriceWithinBounds(3601, b), false)
  assert.equal(printPriceWithinBounds(0, b), false)
  assert.equal(printPriceWithinBounds(1000.5, b), false)
})
t('límites: sin servicios o con datos raros -> null/rechazo', () => {
  assert.equal(printPriceBounds(0, 1, [1]), null)
  assert.equal(printPriceBounds(1, 1, []), null)
  assert.equal(printPriceWithinBounds(100, null), false)
})
t('distancia: ~1 km entre dos puntos de Cancún', () => {
  const d = distanceMeters(21.1619, -86.8515, 21.1709, -86.8515)
  assert.ok(d > 950 && d < 1050, String(d))
})

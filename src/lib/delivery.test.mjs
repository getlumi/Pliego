import assert from 'node:assert/strict'
import * as d from './delivery.js'
const svcs = [{ id: 's1', service_type: 'bn_bond', price_per_sheet: 1.5 }, { id: 's2', service_type: 'color_bond', price_per_sheet: 5 }, { id: 's3', service_type: 'cartulina', price_per_sheet: 9 }]
let n = 0; const t = (name, f) => { f(); n++; console.log('PASS', name) }
t('elegibilidad: bond ok; tipo raro bloquea; sin archivos bloquea', () => {
  assert.equal(d.deliveryEligibility({ items: [{ service: svcs[0], pages: 3 }] }).ok, true)
  assert.equal(d.deliveryEligibility({ items: [{ service: svcs[2], pages: 3 }] }).ok, false)
  assert.equal(d.deliveryEligibility({ items: [{ pages: 1 }] }).ok, false); assert.equal(d.deliveryEligibility({ items: [] }).ok, false)
  assert.equal(d.deliveryEligibility({ items: [{ breakdown: { lines: [{ service_type: 'bn_bond' }, { service_type: 'doble_carta' }] } }] }).ok, false)
})
t('líneas: agrupa por tipo y suma archivos; el desglose por hoja se respeta', () => {
  const l = d.buildLines({ items: [{ service: svcs[0], pages: 3 }, { service: svcs[0], pages: 2 }, { service: svcs[1], pages: 1 }], services: svcs })
  assert.deepEqual(l, [{ service_id: 's1', count: 5 }, { service_id: 's2', count: 1 }])
  const b = d.buildLines({ items: [{ service: svcs[0], pages: 4, breakdown: { lines: [{ service_type: 'bn_bond', count: 3 }, { service_type: 'color_bond', count: 1 }] } }], services: svcs })
  assert.deepEqual(b, [{ service_id: 's1', count: 3 }, { service_id: 's2', count: 1 }])
})
t('total esperado en centavos = lo impreso × copias + tienda, sin errores de decimales', () => {
  const lines = [{ service_id: 's1', count: 5 }, { service_id: 's2', count: 1 }]
  assert.equal(d.linesCents(lines, svcs, 2), (750 + 500) * 2)
  const r = d.buildRequest({ shopId: 'x', addressId: 'a', fileUrl: 'u/1/f.pdf', fileName: 'f.pdf', fileCount: 1, copies: 2, paperSize: 'carta', lines, services: svcs, storeItems: [{ id: 'p1', price: 12.1, quantity: 3 }] })
  assert.equal(r.expected_goods_cents, 2500 + 3630); assert.equal(r.color_mode, 'color'); assert.deepEqual(r.store_items, [{ product_id: 'p1', quantity: 3 }])
  assert.equal(d.buildRequest({ lines: [{ service_id: 's1', count: 1 }], services: svcs, copies: 1 }).color_mode, 'bn')
  assert.equal(d.cents(0.1 + 0.2), 30)
})
t('ruta de subida segura', () => {
  assert.equal(d.uploadPath('U', 'V', 'Tarea de Matemáticas (1).pdf'), 'U/V/Tarea_de_Matematicas_1_.pdf'); assert.ok(!d.uploadPath('U', 'V', '../../x').includes('..'))
})
t('resultado de crear: ok / precio distinto / error sin estado', () => {
  assert.equal(d.readCreateResult(200, { ok: true, client_secret: 'cs', checkout_id: 'c', stripe_account_id: 'acct', quote: {} }).kind, 'ok')
  assert.equal(d.readCreateResult(409, { ok: false, code: 'precio_distinto', message: 'x' }).kind, 'price_changed')
  assert.equal(d.readCreateResult(500, null).kind, 'error'); assert.equal(d.readCreateResult(200, { ok: true }).kind, 'error')
})
t('resultado de confirmar: solo pedido_creado es éxito; todo lo desconocido NO', () => {
  assert.equal(d.readConfirmResult(200, { ok: true, state: 'pedido_creado', order_id: 'o' }).kind, 'done')
  assert.equal(d.readConfirmResult(200, { ok: true, state: 'pedido_creado' }).kind, 'unknown')   // sin order_id no es éxito
  assert.equal(d.readConfirmResult(200, { ok: true, state: 'algo_nuevo' }).kind, 'unknown')
  assert.equal(d.readConfirmResult(500, null).kind, 'unknown')
  assert.equal(d.readConfirmResult(200, { state: 'reembolsado' }).kind, 'refunded'); assert.equal(d.readConfirmResult(200, { state: 'reembolso_pendiente' }).kind, 'refund_pending'); assert.equal(d.readConfirmResult(200, { state: 'pendiente' }).kind, 'pending')
})
t('rechazo, cancelado y expirado tienen mensaje propio (nunca éxito)', () => {
  assert.equal(d.readConfirmResult(200, { state: 'rechazado' }).kind, 'rejected'); assert.equal(d.readConfirmResult(200, { state: 'cancelado' }).kind, 'expired'); assert.equal(d.readConfirmResult(200, { state: 'expirado' }).kind, 'expired')
})
console.log(`\n${n} pruebas OK`)

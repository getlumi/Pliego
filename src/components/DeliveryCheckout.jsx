import React, { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { buildUploadFile } from '../lib/sendOrder'
import StripeCardForm from './StripeCardForm'
import LocationMapPicker from './LocationMapPicker'
import {
  buildLines, buildRequest, uploadPath, readCreateResult, readConfirmResult, money,
} from '../lib/delivery'

// "A domicilio" — pago COMPLETO dentro de Pliego (Stripe Payment Element, cargo directo a la papelería).
// Reglas: el pedido NO existe hasta que el servidor confirma el pago; un estado desconocido nunca cuenta como éxito;
// el precio final (impresión + envío) se ve ANTES del botón de pagar.
// Funciones (proyecto de PRUEBAS): crear = "swift-task", confirmar = "quick-worker" (los nombres de la URL los asignó el panel).
const FN_CREATE = import.meta.env.VITE_DELIVERY_CREATE_FN || 'swift-task'
const FN_CONFIRM = import.meta.env.VITE_DELIVERY_CONFIRM_FN || 'quick-worker'

async function callFn(name, body) {
  const { data: { session } } = await supabase.auth.getSession()
  try {
    const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}`, apikey: import.meta.env.VITE_SUPABASE_ANON_KEY },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  } catch { return { status: 0, body: null } }
}

const box = { background: 'var(--bg)', border: '1px solid var(--border-light)', borderRadius: 'var(--radius-md)', padding: '10px 12px', fontSize: 13 }
const Err = ({ children }) => (
  <div style={{ marginTop: 10, background: 'var(--red-light)', border: '1px solid #F09595', borderRadius: 'var(--radius-md)', padding: '8px 12px' }}>
    <p style={{ fontSize: 13, color: 'var(--red)' }}>{children}</p>
  </div>
)

export default function DeliveryCheckout({ session, user, shop, services, draft, pricing, storeItems, onClose, onDone }) {
  const [step, setStep] = useState('address')          // address | review | pay | result
  const [addresses, setAddresses] = useState(null)
  const [addressId, setAddressId] = useState(null)
  const [adding, setAdding] = useState(false)
  const [newAddr, setNewAddr] = useState({ line1: '', reference: '', label: '' })
  const [coords, setCoords] = useState(null)
  const [paper, setPaper] = useState('carta')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState(null)         // respuesta de crear (client_secret, quote, ...)
  const [upload, setUpload] = useState(null)           // { path, name } ya subido en este intento
  const [result, setResult] = useState(null)           // { kind, message, orderId? }

  const lines = buildLines({ items: pricing.items, services })

  useEffect(() => {
    let alive = true
    supabase.from('delivery_addresses').select('id,label,line1,reference').eq('user_id', session.user.id).order('created_at', { ascending: false })
      .then(({ data }) => { if (alive) { setAddresses(data ?? []); if (data?.[0]) setAddressId(data[0].id); else setAdding(true) } })
    return () => { alive = false }
  }, [session.user.id])

  useEffect(() => {
    if (adding && !coords && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        p => setCoords({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => setError('No pudimos ubicarte. Activa la ubicación del celular e intenta de nuevo.'),
        { enableHighAccuracy: true, timeout: 10000 })
    }
  }, [adding, coords])

  const saveAddress = async () => {
    if (!newAddr.line1.trim() || newAddr.line1.trim().length < 6) return setError('Escribe la calle, número y colonia.')
    if (!coords) return setError('Marca en el mapa dónde te entregamos.')
    setBusy(true); setError('')
    const { data, error: e } = await supabase.from('delivery_addresses').insert({
      user_id: session.user.id, line1: newAddr.line1.trim(), reference: newAddr.reference.trim() || null,
      label: newAddr.label.trim() || null, latitude: coords.lat, longitude: coords.lng,
    }).select('id,label,line1,reference').single()
    setBusy(false)
    if (e || !data) return setError('No se pudo guardar tu domicilio. Intenta de nuevo.')
    setAddresses(a => [data, ...(a ?? [])]); setAddressId(data.id); setAdding(false)
  }

  // Sube el archivo (si aún no) y pide a Pliego preparar el cobro. NO se cobra nada aquí.
  const prepare = async () => {
    setBusy(true); setError('')
    try {
      let up = upload
      if (!up) {
        const { blob, contentType } = await buildUploadFile(draft.files, draft.orientation)
        const name = draft.files.length === 1 ? draft.files[0].file.name : 'documento.pdf'
        const path = uploadPath(session.user.id, crypto.randomUUID(), name)
        const { error: upErr } = await supabase.storage.from('documents').upload(path, blob, { contentType, upsert: false })
        if (upErr) { setError('No se pudo subir tu documento. No se cobró nada. Intenta de nuevo.'); return }
        up = { path, name }; setUpload(up)
      }
      const req = buildRequest({
        shopId: shop.id, addressId, fileUrl: up.path, fileName: up.name, fileCount: draft.files.length, copies: draft.copies,
        orientation: draft.orientation, paperSize: paper, instructions: draft.instructions, userName: user?.name, lines, services, storeItems,
      })
      const r = readCreateResult(...Object.values(await callFn(FN_CREATE, req)))
      if (r.kind === 'ok') { setCreated(r); setStep('pay') }
      else setError(r.message)
    } catch { setError('No pudimos preparar el pago. No se cobró nada. Intenta de nuevo.') }
    finally { setBusy(false) }
  }

  // El cobro ya se hizo en Stripe: el SERVIDOR decide si hay pedido. Si tarda, reintenta unos segundos.
  const afterPayment = async () => {
    let last = null
    for (let i = 0; i < 6; i++) {
      const { status, body } = await callFn(FN_CONFIRM, { checkout_id: created.checkout_id })
      last = readConfirmResult(status, body)
      if (last.kind !== 'pending' && !(last.kind === 'unknown' && status === 0)) break
      await new Promise(r => setTimeout(r, 2000))
    }
    if (last.kind === 'rejected') { setError(last.message); return }   // sigue en el formulario: puede usar otra tarjeta
    setResult(last); setStep('result')
  }

  const goods = created?.quote
  const card = { padding: 16 }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 9000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }} onClick={() => !busy && step !== 'result' && onClose()}>
      <div onClick={e => e.stopPropagation()} style={{ background: '#fff', width: '100%', maxWidth: 480, maxHeight: '92vh', overflowY: 'auto', borderRadius: '20px 20px 0 0', padding: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <p style={{ fontSize: 16, fontWeight: 800 }}><i className="ti ti-motorbike" style={{ marginRight: 6 }} />A domicilio · {shop.name}</p>
          {step !== 'result' && <button onClick={onClose} disabled={busy} style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer' }} aria-label="Cerrar"><i className="ti ti-x" /></button>}
        </div>

        {step === 'address' && (
          <div style={card}>
            <p style={{ fontSize: 14, fontWeight: 800, marginBottom: 8 }}>¿Dónde te lo llevamos?</p>
            {addresses === null && <p style={{ fontSize: 13 }}>Cargando...</p>}
            {!adding && (addresses ?? []).map(a => (
              <button key={a.id} onClick={() => setAddressId(a.id)} style={{ ...box, width: '100%', textAlign: 'left', marginBottom: 8, cursor: 'pointer', border: addressId === a.id ? '1.5px solid var(--green)' : box.border }}>
                <strong>{a.label || 'Mi domicilio'}</strong><br />{a.line1}{a.reference ? ` · ${a.reference}` : ''}
              </button>
            ))}
            {!adding && addresses?.length > 0 && <button className="btn-outline" onClick={() => { setAdding(true); setError('') }} style={{ marginBottom: 10 }}>Agregar otro domicilio</button>}
            {adding && (
              <div>
                <input placeholder="Calle, número y colonia" value={newAddr.line1} onChange={e => setNewAddr({ ...newAddr, line1: e.target.value })} style={{ width: '100%', marginBottom: 8 }} />
                <input placeholder="Referencias (casa azul, portón negro...)" value={newAddr.reference} onChange={e => setNewAddr({ ...newAddr, reference: e.target.value })} style={{ width: '100%', marginBottom: 8 }} />
                <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Mueve el pin hasta tu puerta.</p>
                {coords ? <LocationMapPicker coords={coords} onChange={setCoords} height={220} /> : <p style={{ fontSize: 12 }}>Buscando tu ubicación...</p>}
                <button className="btn-primary" onClick={saveAddress} disabled={busy} style={{ marginTop: 10 }}>Guardar domicilio</button>
                {addresses?.length > 0 && <button onClick={() => { setAdding(false); setError('') }} style={{ width: '100%', marginTop: 6, background: 'none', border: 'none', fontSize: 12, color: 'var(--text-muted)' }}>Cancelar</button>}
              </div>
            )}
            {error && <Err>{error}</Err>}
            {!adding && addressId && <button className="btn-primary" style={{ marginTop: 6 }} onClick={() => { setError(''); setStep('review') }}>Continuar</button>}
          </div>
        )}

        {step === 'review' && (
          <div style={card}>
            <p style={{ fontSize: 14, fontWeight: 800, marginBottom: 8 }}>Tu pedido</p>
            <div style={box}>
              {draft.files.length} {draft.files.length === 1 ? 'archivo' : 'archivos'} · {pricing.totalPages} hojas · {draft.copies} {draft.copies === 1 ? 'copia' : 'copias'}<br />
              Impresión: <strong>${pricing.total.toFixed(2)}</strong>
              {storeItems.length > 0 && <><br />Productos: <strong>${storeItems.reduce((s, i) => s + i.price * i.quantity, 0).toFixed(2)}</strong></>}
            </div>
            <p style={{ fontSize: 13, fontWeight: 700, margin: '12px 0 6px' }}>Tamaño de hoja</p>
            <div style={{ display: 'flex', gap: 8 }}>
              {[['carta', 'Carta'], ['oficio', 'Oficio']].map(([v, l]) => (
                <button key={v} onClick={() => setPaper(v)} style={{ ...box, flex: 1, cursor: 'pointer', fontWeight: 700, border: paper === v ? '1.5px solid var(--green)' : box.border }}>{l}</button>
              ))}
            </div>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 10 }}>En el siguiente paso verás el total con envío, antes de pagar. Solo se cobra cuando tú tocas "Pagar".</p>
            {error && <Err>{error}</Err>}
            <button className="btn-primary" onClick={prepare} disabled={busy} style={{ marginTop: 10 }}>{busy ? 'Preparando...' : 'Ver total y pagar'}</button>
            <button onClick={() => { setStep('address'); setError('') }} disabled={busy} style={{ width: '100%', marginTop: 6, background: 'none', border: 'none', fontSize: 12, color: 'var(--text-muted)' }}>Cambiar domicilio</button>
          </div>
        )}

        {step === 'pay' && created && (
          <div>
            <div style={{ ...box, margin: '0 0 12px' }}>
              Impresión y productos: <strong>{money(goods.goods_cents)}</strong><br />
              Envío (repartidor y servicio): <strong>{money(goods.delivery_cents)}</strong><br />
              <span style={{ fontSize: 15 }}>Total a pagar ahora: <strong>{money(goods.total_cents)}</strong></span>
            </div>
            <StripeCardForm clientSecret={created.client_secret} stripeAccount={created.stripe_account_id}
              amount={(goods.total_cents / 100).toFixed(2)} label="Pago con tarjeta" onSuccess={afterPayment} />
            {error && <Err>{error}</Err>}
          </div>
        )}

        {step === 'result' && result && (
          <div style={card}>
            {result.kind === 'done' ? (
              <>
                <p style={{ fontSize: 16, fontWeight: 800, marginBottom: 6 }}>¡Pedido en camino a la papelería!</p>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Ya pagaste. Sigue el avance en Historial.</p>
                <button className="btn-primary" style={{ marginTop: 12 }} onClick={() => onDone(result.orderId)}>Ver en Historial</button>
              </>
            ) : (
              <>
                <p style={{ fontSize: 15, fontWeight: 800, marginBottom: 6 }}>
                  {result.kind === 'refunded' ? 'Te devolvimos tu pago' : result.kind === 'refund_pending' ? 'Tu reembolso está en proceso' : result.kind === 'expired' ? 'Pago no vigente' : 'Estamos confirmando tu pago'}
                </p>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{result.message}</p>
                <button className="btn-primary" style={{ marginTop: 12 }} onClick={onClose}>Entendido</button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

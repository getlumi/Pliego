import React, { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'

// Tarjeta "Entregas a domicilio" del panel de la papelería.
// Pasos: Solicitar → (Pliego habilita) → Registrar en Stripe → "Recibir entregas hoy".
// Nada aquí decide dinero: la función stripe-shop-onboarding hace todo en el servidor y Stripe es quien dice si la cuenta puede cobrar.
const FN = import.meta.env.VITE_ONBOARDING_FN || 'stripe-shop-onboarding'

async function call(body) {
  const { data: { session } } = await supabase.auth.getSession()
  try {
    const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${FN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token}`, apikey: import.meta.env.VITE_SUPABASE_ANON_KEY },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  } catch { return { status: 0, body: null } }
}

export default function ShopDeliveryCard({ shop, session }) {
  const [acct, setAcct] = useState(undefined)   // undefined = cargando; null = sin fila
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const load = useCallback(async () => {
    const { data } = await supabase.from('printshop_payment_accounts')
      .select('stripe_account_id,delivery_approved,delivery_requested_at,charges_enabled,details_submitted,accepting_today')
      .eq('printshop_id', shop.id).maybeSingle()
    setAcct(data ?? null)
    return data
  }, [shop.id])

  const refreshStatus = useCallback(async () => {
    setBusy(true); setMsg('')
    const { body } = await call({ action: 'status' })
    if (!body?.ok) setMsg(body?.message ?? 'No pudimos consultar a Stripe. Intenta de nuevo en un momento.')
    await load(); setBusy(false)
  }, [load])

  // newTab: se abre la pestaña EN EL MOMENTO del toque (así el navegador no la bloquea) y luego se le pone la dirección de Stripe.
  // Si el navegador la bloquea, se usa la misma pestaña como respaldo. Pliego queda abierto en la pestaña original.
  const start = useCallback(async (newTab = false) => {
    setBusy(true); setMsg('')
    const tab = newTab ? window.open('', '_blank') : null
    if (tab) { try { tab.document.title = 'Stripe · Pliego'; tab.document.body.innerText = 'Abriendo Stripe...' } catch {} }
    const { body } = await call({ action: 'start', contact_email: session?.user?.email && !session.user.email.endsWith('@pliego.com') ? session.user.email : undefined })
    if (body?.ok && body.url) {
      // Stripe aloja SOLO el registro de la papelería (datos fiscales y bancarios); el pago del cliente nunca sale de Pliego
      if (tab) { tab.location.href = body.url; setBusy(false); setMsg('¿Terminaste en la otra pestaña? Regresa aquí y se actualiza solo.'); return }
      window.location.href = body.url; return
    }
    if (tab) tab.close()
    setMsg((body?.message ?? 'No pudimos abrir Stripe. Intenta de nuevo.') + (body?.detail ? ` [${body.detail}]` : '')); setBusy(false)
  }, [session])

  useEffect(() => {
    (async () => {
      const data = await load()
      const q = new URLSearchParams(window.location.search).get('stripe')
      if (q) window.history.replaceState({}, '', window.location.pathname)
      if (q === 'refresh' && data?.delivery_approved) start()
      else if (data?.stripe_account_id) refreshStatus()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Al volver a esta pestaña desde la de Stripe, se pregunta el estado a Stripe (solo si ya hay cuenta y aún no está lista).
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible' && acct?.stripe_account_id && acct?.delivery_approved && !acct?.charges_enabled && !busy) refreshStatus() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [acct, busy, refreshStatus])

  const request = async () => {
    setBusy(true); setMsg('')
    const { body } = await call({ action: 'request' })
    setMsg(body?.message ?? (body?.ok ? '' : 'No pudimos enviar tu solicitud. Intenta de nuevo.'))
    await load(); setBusy(false)
  }
  const setToday = async (value) => {
    setBusy(true); setMsg('')
    const { body } = await call({ action: 'set_today', value })
    if (!body?.ok) setMsg(body?.message ?? 'No se pudo cambiar. Intenta de nuevo.')
    await load(); setBusy(false)
  }

  if (acct === undefined) return null
  const approved = !!acct?.delivery_approved
  const hasAccount = !!acct?.stripe_account_id
  const ready = approved && hasAccount && !!acct?.charges_enabled

  return (
    <div className="card" style={{ marginTop: 12 }}>
      <p style={{ fontSize: 14, fontWeight: 800, marginBottom: 4 }}><i className="ti ti-motorbike" style={{ marginRight: 6 }} />Entregas a domicilio</p>

      {!approved && !acct?.delivery_requested_at && (
        <>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 }}>Recibe pedidos de clientes suscriptores que pagan en la app y un repartidor los lleva a su casa. Tú cobras el precio de tu impresión completo.</p>
          <button className="btn-primary" onClick={request} disabled={busy}>Quiero recibir entregas</button>
        </>
      )}
      {!approved && acct?.delivery_requested_at && (
        <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}><i className="ti ti-clock" /> Solicitud enviada. Te avisamos cuando esté habilitada.</p>
      )}
      {approved && !ready && (
        <>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 }}>
            {!hasAccount ? 'Ya estás habilitada. Falta registrar tu cuenta para recibir tus pagos (Stripe te pide datos y cuenta bancaria una sola vez).'
              : acct?.details_submitted ? 'Stripe está revisando tus datos. Toca "Revisar estado" en unos minutos.'
              : 'Falta terminar tu registro en Stripe.'}
          </p>
          <button className="btn-primary" onClick={() => start(true)} disabled={busy}>{hasAccount ? 'Continuar registro en Stripe' : 'Registrarme en Stripe'}</button>
          {hasAccount && <button className="btn-outline" onClick={refreshStatus} disabled={busy} style={{ marginTop: 8 }}>Revisar estado</button>}
        </>
      )}
      {ready && (
        <>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 }}>Tu cuenta está lista. Enciende esto solo los días que quieras recibir entregas.</p>
          <button className="btn-primary" onClick={() => setToday(!acct.accepting_today)} disabled={busy}
            style={acct.accepting_today ? {} : { background: '#fff', color: 'var(--text-primary)', border: '1.5px solid var(--border)' }}>
            {acct.accepting_today ? 'Recibiendo entregas hoy · Apagar' : 'Recibir entregas hoy'}
          </button>
        </>
      )}
      {msg && <p style={{ fontSize: 12, color: 'var(--red)', marginTop: 8 }}>{msg}</p>}
    </div>
  )
}

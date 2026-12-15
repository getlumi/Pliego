import React, { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { isOpenNow, todayLabel } from '../lib/hours'
import { sendOrder } from '../lib/sendOrder'
import { calculateOrderTotal } from '../lib/pricing'
import { isImageFile } from '../lib/imageService'
import { serviceLabel } from '../lib/services'
import AppModal from '../components/AppModal'
import DeliveryCheckout from '../components/DeliveryCheckout'
import { deliveryEligibility } from '../lib/delivery'

export default function HomePage({ session, onNavigate, draft, onUpdateDraft, onClearDraft, onShowTutorial }) {
  const [shops,    setShops]    = useState([])
  const [loading,  setLoading]  = useState(true)
  const [userPos,  setUserPos]  = useState(null)
  const [user,     setUser]     = useState(null)
  const [showSelectPrompt, setShowSelectPrompt] = useState(false)
  const shopsRef = useRef(null)
  const topRef = useRef(null)
  const rawCoordsRef = useRef(null) // guarda pos.coords tal cual (con .latitude/.longitude) para reusar en el realtime de abajo

  // Cuando el usuario elige papelería, ocultamos el aviso.
  // Si estaba eligiendo productos de la Tienda de otra papelería, se
  // limpian — no tiene sentido llevarse productos de un negocio distinto.
  const handleSelectShop = (shopId) => {
    onUpdateDraft({ shopId, storeItems: [] })
    setShowSelectPrompt(false)
  }

  useEffect(() => {
    if (session) loadUser()
    navigator.geolocation?.getCurrentPosition(
      pos => { setUserPos({ lat: pos.coords.latitude, lng: pos.coords.longitude }); rawCoordsRef.current = pos.coords; loadShops(pos.coords) },
      ()  => loadShops(null),
      { enableHighAccuracy: true, timeout: 8000 }
    )

    // Realtime: actualiza saldo cuando cambia (ej. después de enviar pedido)
    const channel = supabase
      .channel(`users:${session?.user?.id}`)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'users',
        filter: `id=eq.${session?.user?.id}`,
      }, payload => {
        setUser(prev => ({ ...prev, ...payload.new }))
      })
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [session])

  // Realtime: cualquier cambio en papelerías (horarios, disponibilidad,
  // nueva aprobación, etc.) refresca la lista al instante — antes había
  // que salir y volver a entrar para ver el cambio.
  useEffect(() => {
    const channel = supabase
      .channel('printshops:list')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'printshops' }, () => {
        loadShops(rawCoordsRef.current)
      })
      .subscribe()
    return () => supabase.removeChannel(channel)
  }, [])

  const loadUser = async () => {
    let { data } = await supabase.from('users').select('name, credits_balance, avatar_url, subscription_status').eq('id', session.user.id).maybeSingle()
    if (!data) {
      const meta = session.user.user_metadata ?? {}
      // Intenta crear el perfil si aún no existe (insert ignorado si ya lo creó otra parte del flujo)
      await supabase.from('users').insert({
        id: session.user.id,
        name: meta.name ?? 'Usuario',
        phone: meta.phone ?? '',
        wallet_balance: 0,
        credits_balance: 0,
        privacy_accepted_at: new Date().toISOString(),
        onboarding_seen: true,
      })
      const retry = await supabase.from('users').select('name, credits_balance').eq('id', session.user.id).maybeSingle()
      data = retry.data
    }
    setUser(data)
  }

  const loadShops = async (coords) => {
    const { data } = await supabase.from('printshops').select('*, printshop_services(*)').order('rating_avg', { ascending: false })
    if (!data) { setLoading(false); return }
    let shops = data.filter(s => isOpenNow(s.hours) && s.verified === true)
    if (coords) {
      shops = shops.map(s => ({ ...s, dist: distKm(coords.latitude, coords.longitude, s.latitude, s.longitude) }))
      shops.sort((a, b) => a.dist - b.dist)
    }
    setShops(shops)
    setLoading(false)
    // La papelería elegida se coloca al frente en el render (ver sortedShops)
  }

  const distKm = (lat1, lon1, lat2, lon2) => {
    const R = 6371, dLat = (lat2-lat1)*Math.PI/180, dLon = (lon2-lon1)*Math.PI/180
    const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
  }

  const selectedShop = shops.find(s => s.id === draft.shopId)
  // Siempre mostrar la papelería elegida en primer lugar
  const sortedShops = selectedShop
    ? [selectedShop, ...shops.filter(s => s.id !== draft.shopId)]
    : shops

  const handleUploadTap = () => {
    if (!draft.shopId) {
      setShowSelectPrompt(true)
      shopsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    onNavigate('upload')
  }

  const serviceIcons = {
    bn_bond:               { icon: 'ti-file-text',  label: 'B/N' },
    color_bond:            { icon: 'ti-palette',    label: 'Color texto' },
    color_imagen_cuarto:   { icon: 'ti-photo',      label: 'Color 1/4 hoja' },
    color_imagen_medio:    { icon: 'ti-photo',      label: 'Color 1/2 hoja' },
    color_imagen_completa: { icon: 'ti-photo',      label: 'Color hoja completa' },
    opalina_bn:            { icon: 'ti-sparkles',   label: 'Opalina B/N' },
    opalina_color:         { icon: 'ti-sparkles',   label: 'Opalina Color' },
    doble_carta:           { icon: 'ti-files',      label: 'Doble carta' },
  }

  const Stars = ({ rating }) => (
    <span style={{ display:'inline-flex', gap:1 }}>
      {[1,2,3,4,5].map(i => {
        const fill = Math.min(1, Math.max(0, rating - (i - 1)))
        if (fill >= 1) {
          // Estrella completamente llena
          return <span key={i} style={{ fontSize:14, color:'#F59E0B', lineHeight:1 }}>★</span>
        } else if (fill <= 0) {
          // Estrella vacía
          return <span key={i} style={{ fontSize:14, color:'#E5E7EB', lineHeight:1 }}>★</span>
        } else {
          // Estrella parcial: gris de fondo, amarilla recortada encima
          return (
            <span key={i} style={{ position:'relative', display:'inline-block', fontSize:14, lineHeight:1 }}>
              <span style={{ color:'#E5E7EB' }}>★</span>
              <span style={{
                position:'absolute', left:0, top:0, overflow:'hidden',
                width:`${fill*100}%`, display:'inline-block', whiteSpace:'nowrap',
                color:'#F59E0B',
              }}>★</span>
            </span>
          )
        }
      })}
    </span>
  )

  // Scroll al top para que la papelería elegida (y el botón Enviar) sea lo primero visible
  React.useEffect(() => {
    if (draft.shopId && draft.files.length > 0) {
      setTimeout(() => topRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100)
    }
  }, [])

  return (
    <div className="page">
      {/* Header */}
      <div style={{
        background: 'var(--gradient-dark)', padding: '48px 20px 24px',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{
            width: 32, height: 32, borderRadius: 10,
            background: 'rgba(255,255,255,0.15)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <i className="ti ti-printer" style={{ fontSize: 18, color: '#fff' }} />
          </div>
          <p style={{ fontSize: 20, fontWeight: 900, color: '#fff' }}>Pliego</p>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <p style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)', fontWeight: 600 }}>
              Hola, {user?.name?.split(' ')[0] ?? ''}
            </p>
            <button onClick={() => onNavigate('profile')} aria-label="Ir a tu perfil" style={{
              width: 28, height: 28, borderRadius: '50%', overflow: 'hidden', flexShrink: 0,
              background: 'rgba(255,255,255,0.2)', border: 'none', cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 12, fontWeight: 900, color: '#fff',
            }}>
              {user?.avatar_url
                ? <img src={user.avatar_url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : (user?.name?.[0]?.toUpperCase() ?? '?')}
            </button>
          </div>
          <button onClick={() => onNavigate('wallet')} style={{
            background: 'rgba(255,255,255,0.15)',
            border: '1px solid rgba(255,255,255,0.25)',
            borderRadius: 12, padding: '8px 14px',
            display: 'flex', alignItems: 'center', gap: 6,
            color: '#fff', fontSize: 14, fontWeight: 700, cursor: 'pointer',
          }}>
            <i className="ti ti-wallet" style={{ fontSize: 16 }} />
            {user?.subscription_status === 'active' ? 'Ilimitado' : `${user?.credits_balance ?? 0} créditos`}
          </button>
        </div>
      </div>

      {/* Papelería elegida — siempre visible en el header */}
      {selectedShop && (
        <div style={{ background: 'var(--gradient-dark)', padding: '0 16px 14px' }}>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            background: 'rgba(255,255,255,0.12)', borderRadius: 12,
            padding: '10px 14px', border: '1px solid rgba(255,255,255,0.2)',
          }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: '#fff', display: 'flex', alignItems: 'center', gap: 6 }}>
              <i className="ti ti-circle-check-filled" style={{ fontSize: 16, color: '#4ade80' }} />
              {selectedShop.name}
            </span>
            <button
              onClick={() => shopsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
            >
              Cambiar
            </button>
          </div>
        </div>
      )}

      {/* Upload zone */}
      <div style={{ padding: '0 16px', marginTop: selectedShop ? 0 : -16 }}>
        <button onClick={handleUploadTap} style={{
          width: '100%', background: '#fff',
          border: '2px dashed var(--border)',
          borderRadius: 'var(--radius-lg)',
          padding: '24px 16px', textAlign: 'center',
          cursor: 'pointer', display: 'flex', flexDirection: 'column',
          alignItems: 'center', gap: 8, position: 'relative',
        }}>
          {draft?.files?.length > 0 && (
            <span
              onClick={(e) => {
                e.stopPropagation()
                if (window.confirm('¿Empezarás de cero? Se perderá el documento que estás editando.')) onClearDraft()
              }}
              role="button" aria-label="Cancelar documento en edición"
              style={{
                position: 'absolute', top: 10, right: 10,
                width: 24, height: 24, borderRadius: '50%',
                background: 'var(--bg)', border: '1px solid var(--border)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
              }}
            >
              <i className="ti ti-x" style={{ fontSize: 13, color: 'var(--text-secondary)' }} />
            </span>
          )}
          <div style={{
            width: 48, height: 48, borderRadius: 14,
            background: 'var(--green-light)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <i className={`ti ${draft?.files?.length > 0 ? 'ti-file-check' : 'ti-upload'}`} style={{ fontSize: 24, color: 'var(--green)' }} />
          </div>
          {draft?.files?.length > 0 ? (
            <>
              <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
                Continuar con tu documento ({draft.files.length})
              </p>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Toca para seguir editando</p>
            </>
          ) : (
            <>
              <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>Sube tu documento</p>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>PDF, Word o fotos · Toca para empezar</p>
            </>
          )}
        </button>
      </div>

      {/* Shops list */}
      <div className="scroll-content">
        <div ref={topRef} />
        <div ref={shopsRef} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <i className="ti ti-map-pin" style={{ fontSize: 16, color: 'var(--green)' }} />
          <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)' }}>
            Papelerías cerca de ti
          </p>
        </div>

        {showSelectPrompt && (
          <div style={{
            display: 'flex', gap: 8, alignItems: 'center',
            background: 'var(--amber-light)', border: '1px solid var(--amber)',
            borderRadius: 'var(--radius-md)', padding: '10px 12px',
          }}>
            <i className="ti ti-arrow-down" style={{ fontSize: 16, color: 'var(--amber)', flexShrink: 0 }} />
            <p style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 700 }}>
              Selecciona primero tu papelería con "Elegir" para continuar
            </p>
          </div>
        )}

        {loading ? (
          <p style={{ textAlign:'center', color:'var(--text-muted)', fontSize:14, padding:20 }}>Buscando...</p>
        ) : shops.length === 0 ? (
          <p style={{ textAlign:'center', color:'var(--text-muted)', fontSize:14, padding:20 }}>No hay papelerías disponibles en este momento</p>
        ) : sortedShops.map(shop => (
          <ShopCard key={shop.id} shop={shop} serviceIcons={serviceIcons} Stars={Stars}
            isSelected={draft.shopId === shop.id}
            onSelect={() => handleSelectShop(shop.id)}
            draft={draft} session={session} user={user} onClearDraft={onClearDraft} onNavigate={onNavigate}
            onUpdateDraft={onUpdateDraft}
          />
        ))}
      </div>

      {/* Privacy link */}
      <p style={{ textAlign:'center', fontSize:12, color:'var(--text-muted)', padding:'8px 0 4px' }}>
        <i className="ti ti-shield-check" style={{ fontSize:13, verticalAlign:-1 }} />{' '}
        <a href="/privacidad.html" target="_blank" style={{ color:'var(--text-muted)' }}>Aviso de privacidad</a>
      </p>
      <p style={{ textAlign:'center', fontSize:12, padding:'0 0 20px' }}>
        <button onClick={onShowTutorial} style={{
          background:'none', border:'none', color:'var(--text-muted)',
          fontSize:12, cursor:'pointer', textDecoration:'underline', padding:0,
        }}>
          Ver tutorial de nuevo
        </button>
      </p>
    </div>
  )
}

function ShopCard({ shop, serviceIcons, Stars, isSelected, onSelect, draft, session, user, onClearDraft, onNavigate, onUpdateDraft }) {
  const [sending, setSending] = useState(false)
  const [modal, setModal] = useState(null) // { type, title?, message, onClose? } | null
  const [showDetails, setShowDetails] = useState(false)
  const [deliveryOpts, setDeliveryOpts] = useState(null) // { available, shop_ready } — solo informativo; el servidor decide al cobrar
  const [showDelivery, setShowDelivery] = useState(false)
  const services = shop.printshop_services?.filter(s => s.enabled) ?? []

  const { totalPages, total, selectedService, items: priceItems } = calculateOrderTotal({
    files: draft.files, services, copies: draft.copies,
  })

  // Productos de la Tienda elegidos para este pedido — se pagan junto
  // con la impresión al llegar, pero NUNCA cuentan para la garantía
  // anti-no-show (esa solo cubre el costo de imprimir).
  const storeItems = isSelected ? (draft.storeItems ?? []) : []
  const storeTotal = storeItems.reduce((sum, it) => sum + it.price * it.quantity, 0)
  const grandTotal = total + storeTotal

  // Vista compacta (12/12/2026): con papelería elegida Y documento cargado el
  // usuario ya va en el último paso. Los detalles de la papelería (servicios,
  // Cómo llegar, Reportar) se esconden detrás de "Ver detalles" para que el
  // avance (documento, total y botón Enviar) sea lo primero que se ve.
  const inSummary = isSelected && draft.files.length > 0
  const compact = inSummary && !showDetails

  // Desglose por archivo para guardar en la base de datos (columna
  // image_items) — construido directo de los archivos reales, no del
  // resumen de precio, para que quede trazable: qué archivo, qué tamaño,
  // qué tipo de servicio y a qué precio se congeló al momento de enviar.
  //
  // 2026-09-29 — generalización: antes esto solo se guardaba de forma
  // útil para imágenes (sin `name` ni `label`, y sin el mismo fallback de
  // servicio que ya usa pricing.js), así que un pedido de varios
  // ARCHIVOS normales (no imágenes) con distinto tipo cada uno perdía el
  // detalle igual que antes. Ahora cada item trae:
  //   - name:  nombre real del archivo (para identificarlo en la lista,
  //            ya que un pedido combinado se sube como "documento.pdf"
  //            genérico y ese nombre por sí solo no distingue nada).
  //   - label: etiqueta legible (serviceLabel — respeta nombres
  //            personalizados de cada papelería) en vez de solo el
  //            código interno service_type.
  //   - mismo fallback a services[0] que calculateOrderTotal(), para que
  //     el precio/tipo guardado aquí coincida siempre con lo que
  //     realmente se cobró (antes, sin serviceId explícito, quedaba en
  //     null/0 aunque sí se hubiera cobrado algo).
  const imageItems = draft.files.map((f, i) => {
    const service = services.find(s => s.id === f.serviceId) ?? services[0] ?? null
    // Documento cobrado hoja por hoja (imágenes/color): se guarda el
    // desglose para que la papelería vea qué páginas son de cada tipo.
    const bd = priceItems[i]?.breakdown ?? null
    return {
      name: f.file?.name ?? null,
      frame: f.imageFrame ?? null,
      service_type: service?.service_type ?? null,
      label: bd ? 'Cobro por hoja según lo que lleva' : (service ? serviceLabel(service) : null),
      price: bd ? Math.round((bd.total / Math.max(1, f.pageCount ?? 1)) * 100) / 100 : (service?.price_per_sheet ?? 0),
      pages: f.pageCount ?? 1,
      // Nota propia de ESTE documento (solo cuando el pedido trae varios;
      // con uno solo la nota va en special_instructions).
      ...(draft.files.length > 1 && f.note?.trim() ? { note: f.note.trim().slice(0, 300) } : {}),
      ...(bd ? {
        breakdown: {
          mode: bd.mode, approx: bd.approx, color_pages_as_bn: bd.colorPagesAsBn,
          lines: bd.lines.map(l => ({ label: l.label, service_type: l.service_type, price: l.price, count: l.count, kind: l.kind, tier: l.tier, pages: l.pages })),
        },
      } : {}),
    }
  })

  useEffect(() => {
    if (!isSelected) return
    let alive = true
    supabase.rpc('delivery_options', { p_shop_id: shop.id }).then(({ data, error }) => { if (alive) setDeliveryOpts(error ? null : data) })
    return () => { alive = false }
  }, [isSelected, shop.id])

  const handleSend = async (e) => {
    e.stopPropagation()
    // El análisis hoja por hoja de un PDF corre en segundo plano al subirlo;
    // si aún no termina, el precio todavía no es el definitivo.
    if (draft.files.some(f => f.pageAnalysis?.status === 'pending')) {
      setModal({ type: 'error', title: 'Revisando tus hojas', message: 'Estamos revisando las imágenes y el color de tu documento. Espera unos segundos e inténtalo de nuevo.' })
      return
    }
    // Seguro (13/10/2026): ninguna IMAGEN viaja sin un tipo de impresión
    // VÁLIDO de ESTA papelería (Imprimir se lo asigna al abrirse). Si no lo tiene (p. ej. cambió de papelería
    // después de armar el pedido), el precio mostrado vendría del primer
    // servicio de la lista, no de una elección real — se manda a
    // revisarlo en Imprimir, donde se asigna el correcto.
    if (draft.files.some(f => isImageFile(f) && !services.some(s => s.id === f.serviceId))) {
      setModal({
        type: 'error',
        title: 'Revisa tu impresión',
        message: 'Confirma el tipo de impresión de tus archivos antes de enviar.',
        onClose: () => { setModal(null); onNavigate('upload') },
      })
      return
    }
    if (!window.confirm(`¿Vas a enviar tu documento a ${shop.name}? Esto no se puede deshacer. Total a pagar al llegar: $${grandTotal.toFixed(2)}.`)) return
    setSending(true)
    const result = await sendOrder({ session, draft, selectedService, imageItems, totalPages, total, storeItems, storeTotal })
    setSending(false)
    if (result.success) {
      onClearDraft()
      setModal({
        type: 'success',
        title: '¡Pedido enviado!',
        message: `Tu pedido se envió a ${shop.name}. Puedes ver su estado en Historial.`,
        onClose: () => { setModal(null); onNavigate('history') },
      })
    } else if (result.error === 'INSUFFICIENT_BALANCE') {
      setModal({
        type: 'error',
        title: 'Saldo insuficiente',
        message: 'Parece que tu saldo cambió justo ahora. Te falta un poco para cubrir la cuota — recarga en Saldo y vuelve a intentar.',
      })
    } else {
      setModal({ type: 'error', message: result.error })
    }
  }

  return (
    <div className="card" style={{
      border: isSelected ? '1.5px solid var(--green)' : '1px solid var(--border)',
    }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start' }}>
        <div style={{ flex: 1 }}>
          <p style={{ fontSize:15, fontWeight:700 }}>{shop.name}</p>
          <div style={{ display:'flex', alignItems:'center', gap:6, marginTop:3 }}>
            <Stars rating={shop.rating_avg ?? 0} />
            <span style={{ fontSize:12, color:'var(--text-secondary)' }}>
              <i className="ti ti-star-filled" style={{ fontSize:12, color:'#EF9F27', verticalAlign:-1, marginRight:3 }} />
              {(shop.rating_avg ?? 0).toFixed(1)} promedio · {shop.rating_count ?? 0} reseñas
            </span>
          </div>
          <p style={{ fontSize:12, color:'var(--text-secondary)', marginTop:3 }}>
            {shop.dist ? `${shop.dist.toFixed(1)} km · ` : ''}{todayLabel(shop.hours)}
          </p>
        </div>
        <span style={{
          fontSize:12, background:'var(--green-light)', color:'var(--green-dark)',
          padding:'3px 10px', borderRadius:'var(--radius-full)', fontWeight:600, whiteSpace:'nowrap',
        }}>
          {shop.is_available ? 'Disponible' : 'Ocupado'}
        </span>
      </div>

      {/* Resumen del pedido en curso (solo en vista compacta) */}
      {compact && (
        <div style={{
          display:'flex', alignItems:'center', gap:8, marginTop:10, padding:'8px 10px',
          background:'var(--bg)', borderRadius:'var(--radius-md)', border:'1px solid var(--border-light)',
          fontSize:13, color:'var(--text-secondary)',
        }}>
          <i className="ti ti-file-check" style={{ fontSize:16, color:'var(--green)' }} />
          <span style={{ flex:1 }}>
            Tu pedido: {draft.files.length} {draft.files.length === 1 ? 'archivo' : 'archivos'} · {totalPages} {totalPages === 1 ? 'hoja' : 'hojas'}
          </span>
          <strong style={{ color:'var(--text-primary)' }}>${grandTotal.toFixed(2)}</strong>
        </div>
      )}

      {/* Services chips */}
      {!compact && (
      <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginTop:10 }}>
        {services.map(s => {
          const preset = serviceIcons[s.service_type]
          const icon  = preset ? preset.icon : 'ti-file'
          const label = preset ? preset.label : (s.label ?? s.service_type)
          return (
            <span key={s.id} style={{
              display:'flex', alignItems:'center', gap:4,
              fontSize:12, background:'var(--bg)', color:'var(--text-secondary)',
              padding:'3px 8px', borderRadius:'var(--radius-full)',
              border:'1px solid var(--border-light)',
            }}>
              <i className={`ti ${icon}`} style={{ fontSize:13 }} />
              {label} ${s.price_per_sheet}
            </span>
          )
        })}
      </div>
      )}

      {/* Elegir (en vista compacta la papelería ya se ve elegida arriba, con "Cambiar") */}
      {!compact && (
      <button
        onClick={e => { e.stopPropagation(); onSelect() }}
        style={{
          width:'100%', marginTop:10, padding:10, fontSize:13, fontWeight:700,
          borderRadius:'var(--radius-md)', cursor:'pointer',
          border: isSelected ? 'none' : '1.5px solid var(--green)',
          background: isSelected ? 'var(--green)' : '#fff',
          color: isSelected ? '#fff' : 'var(--green)',
          display:'flex', alignItems:'center', justifyContent:'center', gap:6,
        }}
      >
        <i className={`ti ${isSelected ? 'ti-circle-check-filled' : 'ti-circle-check'}`} style={{ fontSize:16 }} />
        {isSelected ? 'Elegida' : 'Elegir'}
      </button>
      )}

      {isSelected && draft.files.length > 0 && (
        !selectedService ? (
          <p style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center', marginTop: 8 }}>
            Elige un tipo de impresión en "Subir documento" para enviar
          </p>
        ) : user?.subscription_status !== 'active' && (user?.credits_balance ?? 0) < 1 ? (
          <div style={{
            marginTop: 8, padding: '12px 14px', borderRadius: 'var(--radius-md)',
            background: 'var(--amber-light)', border: '1px solid var(--amber)',
            display: 'flex', gap: 10, alignItems: 'flex-start',
          }}>
            <i className="ti ti-wallet" style={{ fontSize: 18, color: 'var(--amber)', marginTop: 1, flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <p style={{ fontSize: 13, fontWeight: 700, marginBottom: 2 }}>Te falta saldo para enviar</p>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10, lineHeight: 1.5 }}>
                Cada pedido usa 1 crédito. Recarga desde $26.5 o suscríbete al plan ilimitado.
              </p>
              <button onClick={e => { e.stopPropagation(); onNavigate('wallet') }} style={{
                background: 'var(--green)', color: '#fff', border: 'none',
                padding: '8px 14px', borderRadius: 'var(--radius-md)', fontSize: 13, fontWeight: 700, cursor: 'pointer',
                display: 'flex', alignItems: 'center', gap: 6,
              }}>
                <i className="ti ti-wallet" style={{ fontSize: 14 }} />
                Recargar saldo
              </button>
            </div>
          </div>
        ) : (
          <button onClick={handleSend} disabled={sending} className="btn-primary" style={{ marginTop: 8, border: '1px solid var(--accent)' }}>
            <i className="ti ti-send" style={{ fontSize: 16, color: 'var(--accent)' }} />
            {sending ? 'Enviando...' : `Enviar pedido · $${grandTotal.toFixed(2)}`}
          </button>
        )
      )}
      {isSelected && draft.files.length > 0 && selectedService && deliveryOpts?.available && deliveryOpts?.shop_ready && (() => {
        const el = deliveryEligibility({ items: priceItems, services, orientation: draft.orientation })
        return (
          <>
            <button onClick={e => { e.stopPropagation(); if (!el.ok) setModal({ type: 'info', title: 'A domicilio', message: el.reason }); else setShowDelivery(true) }}
              className="btn-outline" style={{ marginTop: 8, opacity: el.ok ? 1 : 0.6 }}>
              <i className="ti ti-motorbike" style={{ fontSize: 16 }} /> Que me lo lleven a domicilio
            </button>
            {showDelivery && el.ok && (
              <DeliveryCheckout session={session} user={user} shop={shop} services={services} draft={draft}
                pricing={{ items: priceItems, total, totalPages }} storeItems={storeItems}
                onClose={() => setShowDelivery(false)} onDone={() => { setShowDelivery(false); onClearDraft(); onNavigate('history') }} />
            )}
          </>
        )
      })()}
      {isSelected && draft.files.length === 0 && (
        <p style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center', marginTop: 8 }}>
          Sube tu documento para poder enviarlo aquí
        </p>
      )}

      {/* Tienda — oculta hasta que se elige esta papelería específica */}
      {isSelected && <ShopStoreSection shopId={shop.id} storeItems={storeItems} onUpdateDraft={onUpdateDraft} />}

      {/* Mostrar / ocultar detalles de la papelería (solo cuando ya va en el último paso) */}
      {inSummary && (
        <button
          onClick={e => { e.stopPropagation(); setShowDetails(v => !v) }}
          style={{
            width:'100%', marginTop:8, padding:'8px 0', background:'none', border:'none',
            color:'var(--text-secondary)', fontSize:12, fontWeight:700, cursor:'pointer',
            display:'flex', alignItems:'center', justifyContent:'center', gap:4,
          }}
        >
          {showDetails ? 'Ocultar detalles de la papelería' : 'Ver detalles de la papelería'}
          <i className={`ti ${showDetails ? 'ti-chevron-up' : 'ti-chevron-down'}`} style={{ fontSize:14 }} />
        </button>
      )}

      {/* Expanded detail */}
      {/* Cómo llegar y Reportar — visibles, salvo en la vista compacta */}
      {!compact && (
      <div style={{ display:'flex', gap:8, marginTop:10 }}>
        <button
          onClick={e => { e.stopPropagation(); window.open(`https://www.google.com/maps/dir/?api=1&destination=${shop.latitude},${shop.longitude}`, '_blank') }}
          className="btn-outline" style={{ flex:1, fontSize:13, padding:'8px 12px' }}
        >
          <i className="ti ti-map-pin" style={{ fontSize:15 }} /> Cómo llegar
        </button>
        <button
          onClick={e => { e.stopPropagation(); setModal({ type: 'success', message: 'Reporte enviado. Gracias por avisarnos.' }) }}
          style={{
            flex:1, fontSize:13, padding:'8px 12px',
            background:'var(--red-light)', border:'1px solid #F09595',
            borderRadius:'var(--radius-md)', color:'var(--red)',
            fontWeight:700, cursor:'pointer',
            display:'flex', alignItems:'center', justifyContent:'center', gap:6,
          }}
        >
          <i className="ti ti-flag" style={{ fontSize:15 }} /> Reportar
        </button>
      </div>
      )}

      <AppModal
        open={!!modal}
        type={modal?.type}
        title={modal?.title}
        message={modal?.message}
        onClose={modal?.onClose ?? (() => setModal(null))}
      />
    </div>
  )
}

// Tienda de la papelería — productos adicionales (café, snacks, etc.)
// que el negocio decidió agregar. Solo se carga cuando el usuario ya
// eligió esta papelería específica Y toca para abrirla — no antes, para
// no gastar consultas en papelerías que ni siquiera se van a ver.
// Los productos elegidos se unen al MISMO pedido de impresión — un solo
// paquete, todo se paga junto al llegar. No cuentan para la garantía
// anti-no-show (son productos empaquetados, sin merma si no se recogen).
function ShopStoreSection({ shopId, storeItems, onUpdateDraft }) {
  const [open, setOpen] = useState(false)
  const [products, setProducts] = useState(null) // null = todavía no se cargó
  const [loading, setLoading] = useState(false)

  const toggle = async () => {
    if (!open && products === null) {
      setLoading(true)
      const { data } = await supabase.from('printshop_products')
        .select('*').eq('printshop_id', shopId).eq('enabled', true)
        .order('sort_order').order('created_at')
      setProducts(data ?? [])
      setLoading(false)
    }
    setOpen(o => !o)
  }

  const quantityOf = (productId) => storeItems.find(it => it.product_id === productId)?.quantity ?? 0

  const setQuantity = (product, qty) => {
    const next = storeItems.filter(it => it.product_id !== product.id)
    if (qty > 0) {
      next.push({ product_id: product.id, name: product.name, price: Number(product.price), quantity: qty })
    }
    onUpdateDraft({ storeItems: next })
  }

  return (
    <div style={{ marginTop:10 }}>
      <button onClick={e => { e.stopPropagation(); toggle() }} style={{
        width:'100%', padding:10, borderRadius:'var(--radius-md)', border:'1px solid var(--border)',
        background:'#fff', color:'var(--text-primary)', fontSize:13, fontWeight:700, cursor:'pointer',
        display:'flex', alignItems:'center', justifyContent:'center', gap:6,
      }}>
        <i className="ti ti-shopping-bag" style={{ fontSize:15 }} />
        Tienda{storeItems.length > 0 ? ` · ${storeItems.reduce((s, it) => s + it.quantity, 0)} en tu pedido` : ''}
        <i className={`ti ${open ? 'ti-chevron-up' : 'ti-chevron-down'}`} style={{ fontSize:14, marginLeft:2 }} />
      </button>

      {open && (
        loading ? (
          <p style={{ fontSize:12, color:'var(--text-muted)', textAlign:'center', marginTop:8 }}>Cargando...</p>
        ) : products?.length === 0 ? (
          <p style={{ fontSize:12, color:'var(--text-muted)', textAlign:'center', marginTop:8 }}>Esta papelería aún no agregó productos a su tienda.</p>
        ) : (
          <div style={{ display:'flex', flexDirection:'column', gap:8, marginTop:8 }} onClick={e => e.stopPropagation()}>
            {products.map(p => {
              const qty = quantityOf(p.id)
              return (
                <div key={p.id} style={{ display:'flex', alignItems:'center', gap:10 }}>
                  <div style={{ width:44, height:44, borderRadius:10, background:'var(--bg)', flexShrink:0, overflow:'hidden', display:'flex', alignItems:'center', justifyContent:'center' }}>
                    {p.image_url
                      ? <img src={p.image_url} alt={p.name} style={{ width:'100%', height:'100%', objectFit:'cover' }} />
                      : <i className="ti ti-photo" style={{ fontSize:16, color:'var(--text-muted)' }} />}
                  </div>
                  <div style={{ flex:1, minWidth:0 }}>
                    <p style={{ fontSize:13, fontWeight:700, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{p.name}</p>
                    <p style={{ fontSize:12, color:'var(--text-secondary)' }}>${Number(p.price).toFixed(2)}</p>
                  </div>
                  {qty === 0 ? (
                    <button onClick={() => setQuantity(p, 1)} style={{
                      width:30, height:30, borderRadius:'50%', border:'none', background:'var(--accent-light)',
                      color:'#16803C', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', flexShrink:0,
                    }}>
                      <i className="ti ti-plus" style={{ fontSize:15 }} />
                    </button>
                  ) : (
                    <div style={{ display:'flex', alignItems:'center', gap:6, flexShrink:0 }}>
                      <button onClick={() => setQuantity(p, qty - 1)} style={{
                        width:26, height:26, borderRadius:'50%', border:'1px solid var(--border)', background:'#fff',
                        display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer',
                      }}>
                        <i className="ti ti-minus" style={{ fontSize:13 }} />
                      </button>
                      <span style={{ fontSize:13, fontWeight:700, width:16, textAlign:'center' }}>{qty}</span>
                      <button onClick={() => setQuantity(p, qty + 1)} style={{
                        width:26, height:26, borderRadius:'50%', border:'none', background:'var(--accent)',
                        color:'#0A0A0A', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer',
                      }}>
                        <i className="ti ti-plus" style={{ fontSize:13 }} />
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
            <p style={{ fontSize:11, color:'var(--text-muted)', marginTop:2 }}>
              Se agregan a tu mismo pedido — todo se paga junto al llegar.
            </p>
          </div>
        )
      )}
    </div>
  )
}




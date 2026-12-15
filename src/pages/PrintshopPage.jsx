import React, { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import SupportPage  from './SupportPage'
import TutorialPage from './TutorialPage'
import { confirmSubscription, confirmSubscriptionWithRetry } from '../lib/confirmSubscription'
import StripeCardForm from '../components/StripeCardForm'
import LocationMapPicker from '../components/LocationMapPicker'
import AppModal from '../components/AppModal'
import QrScanner from '../components/QrScanner'
import ShopDeliveryCard from '../components/ShopDeliveryCard'
import OrderItemRows from '../components/OrderItemRows'
import { DAY_KEYS, DAY_LABELS, DEFAULT_HOURS } from '../lib/hours'

const SERVICE_OPTIONS = [
  { type: 'bn_bond',               icon: 'ti-file-text', label: 'B/N · Bond carta',             defaultPrice: 1  },
  { type: 'color_bond',            icon: 'ti-palette',   label: 'Color · Solo texto',            defaultPrice: 5  },
  { type: 'color_imagen_cuarto',   icon: 'ti-photo',     label: 'Color · Imagen 1/4 de hoja',    defaultPrice: 6  },
  { type: 'color_imagen_medio',    icon: 'ti-photo',     label: 'Color · Imagen 1/2 hoja carta', defaultPrice: 10 },
  { type: 'color_imagen_completa', icon: 'ti-photo',     label: 'Color · Imagen hoja completa',  defaultPrice: 15 },
  { type: 'opalina_imagen_cuarto',   icon: 'ti-sparkles', label: 'Opalina · Imagen 1/4 de hoja',    defaultPrice: 9  },
  { type: 'opalina_imagen_medio',    icon: 'ti-sparkles', label: 'Opalina · Imagen 1/2 hoja carta', defaultPrice: 13 },
  { type: 'opalina_imagen_completa', icon: 'ti-sparkles', label: 'Opalina · Imagen hoja completa',  defaultPrice: 19 },
  { type: 'opalina_bn',            icon: 'ti-sparkles',  label: 'Opalina · B/N',                 defaultPrice: 3  },
  { type: 'opalina_color',         icon: 'ti-sparkles',  label: 'Opalina · Color',               defaultPrice: 8  },
  { type: 'doble_carta',           icon: 'ti-files',     label: 'Doble carta / oficio',          defaultPrice: 2  },
  { type: 'identificacion_2_lados',icon: 'ti-id',        label: 'Identificación (frente y reverso)', defaultPrice: 8 },
]

const STATUS_LABEL = { nuevo: 'Nuevo', en_proceso: 'En proceso', listo: 'Listo', entregado: 'Entregado' }
const STATUS_BADGE = { nuevo: 'badge-green', en_proceso: 'badge-amber', listo: 'badge-green', entregado: 'badge' }

function deriveCustom(services) {
  return services
    .filter(s => !SERVICE_OPTIONS.some(opt => opt.type === s.service_type))
    .map(s => ({ id: s.id, service_type: s.service_type, label: s.label ?? s.service_type, price: s.price_per_sheet, enabled: s.enabled }))
}

export default function PrintshopPage({ session }) {
  const [loading, setLoading] = useState(true)
  const [shop, setShop]       = useState(null)
  const [services, setServices] = useState([])
  const [orders, setOrders]   = useState([])
  const [tab, setTab]         = useState('orders')
  const [showWelcome, setShowWelcome] = useState(false)
  const [showSupport,  setShowSupport]  = useState(false)
  const [showTutorial, setShowTutorial] = useState(false)

  useEffect(() => {
    loadShop()
  }, [])

  useEffect(() => {
    if (!shop?.id) return

    // Canal 1: cambios en printshops (aprobación KYC)
    const shopChannel = supabase
      .channel(`shop:${shop.id}`)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'printshops',
        filter: `id=eq.${shop.id}`,
      }, payload => {
        const wasNotVerified = !shop.verified
        const nowVerified = payload.new.verified === true
        setShop(prev => ({ ...prev, ...payload.new }))
        if (wasNotVerified && nowVerified) setShowWelcome(true)
      })
      .subscribe()

    // Canal 2: pedidos nuevos — vive en el padre para persistir entre tabs
    let ordersChannel
    const setupOrdersChannel = () => {
      if (ordersChannel) supabase.removeChannel(ordersChannel)
      ordersChannel = supabase
        .channel(`orders:shop:${shop.id}:${Date.now()}`)
        .on('postgres_changes', {
          event: '*', schema: 'public', table: 'orders',
        }, (payload) => {
          const shopId = payload.new?.printshop_id ?? payload.old?.printshop_id
          if (shopId !== shop.id) return
          if (payload.eventType === 'INSERT') {
            try {
              const ctx = new (window.AudioContext || window.webkitAudioContext)()
              const play = (freq, t) => {
                const o = ctx.createOscillator()
                const g = ctx.createGain()
                o.connect(g); g.connect(ctx.destination)
                o.frequency.value = freq
                g.gain.setValueAtTime(0.3, ctx.currentTime + t)
                g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.4)
                o.start(ctx.currentTime + t)
                o.stop(ctx.currentTime + t + 0.4)
              }
              play(880, 0); play(1100, 0.15)
            } catch (_) {}
          }
          loadOrders(shop.id)
        })
        .subscribe((status) => {
          if (status === 'CHANNEL_ERROR') {
            supabase.removeChannel(ordersChannel)
            setTimeout(setupOrdersChannel, 3000)
          }
        })
    }
    setupOrdersChannel()

    // Reconexión cuando la app vuelve al foreground (iOS mata WebSockets en background)
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        setupOrdersChannel()   // reconectar canal
        loadOrders(shop.id)    // cargar pedidos que llegaron mientras estaba en background
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      supabase.removeChannel(shopChannel)
      if (ordersChannel) supabase.removeChannel(ordersChannel)
    }
  }, [shop?.id, shop?.verified])

  const loadShop = async () => {
    const { data } = await supabase
      .from('printshops')
      .select('*, printshop_services(*)')
      .eq('owner_id', session.user.id)
      .maybeSingle()
    setShop(data)
    setServices(data?.printshop_services ?? [])
    if (data) await loadOrders(data.id)

    // Si recién fue aprobada y aún no vio el mensaje, mostrarlo
    if (data?.verified && !data?.welcome_shown) {
      if (data.reviewed_at) {
        const reviewedAt = new Date(data.reviewed_at)
        const hoursSinceReview = (Date.now() - reviewedAt.getTime()) / 1000 / 3600
        if (hoursSinceReview < 48) {
          setShowWelcome(true)
          // Marcar como visto en DB para no volver a mostrar
          await supabase.from('printshops')
            .update({ welcome_shown: true })
            .eq('id', data.id)
        }
      }
    }

    setLoading(false)
  }

  const loadOrders = async (shopId) => {
    const { data } = await supabase
      .from('orders')
      .select('id, created_at, status, file_name, file_url, file_count, copies, orientation, color_mode, paper_size, service_type, estimated_cost, special_instructions, image_items, ready_at, delivered_at, user_name, expires_at, user_id, guarantee_covered, guarantee_credits, store_items, store_total')
      .eq('printshop_id', shopId)
      .order('created_at', { ascending: false })
    setOrders(data ?? [])
  }

  if (loading) {
    return (
      <div className="page" style={{ paddingBottom: 0 }}>
        <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>Cargando...</div>
      </div>
    )
  }

  if (!shop) return <RegisterShop session={session} onRegistered={loadShop} />

  // Si ya tiene datos pero nunca subió documentos, mostrar paso 2
  if (!shop.submitted_at) return (
    <RegisterShop
      session={session}
      existingShopId={shop.id}
      onRegistered={loadShop}
    />
  )


  if (showSupport) return (
    <SupportPage
      session={session}
      fromType="printshop"
      printshopId={shop?.id}
      onBack={() => setShowSupport(false)}
    />
  )

  // Gracia vencida sin suscripción — bloqueo hasta que se suscriban.
  // No borra nada de su información, solo deja de recibir pedidos.
  // (Soporte, arriba, sigue accesible aunque esté bloqueada.)
  // Regla del dueño (20/11/2026): sin pago no hay acceso y NO hay gracia por
  // pagos fallidos — si no, bastaría meter tarjetas malas para alargar la
  // gracia. 'past_due' (cobro fallido) se trata igual que 'bloqueada'.
  // 'canceled' = canceló y ya terminó su periodo pagado: tampoco debe seguir
  // entrando gratis (hueco encontrado el 20/11/2026).
  if (['bloqueada', 'past_due', 'canceled'].includes(shop.subscription_status)) return (
    <ShopBlockedScreen shop={shop} onReload={loadShop} onSupport={() => setShowSupport(true)} />
  )

  if (showTutorial) return (
    <TutorialPage type="printshop" onClose={() => setShowTutorial(false)} />
  )

  return (
    <div className="page" style={{ paddingBottom: 0 }}>

      {/* Modal de bienvenida cuando es aprobada */}
      {showWelcome && (
        <div style={{
          position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', zIndex:1000,
          display:'flex', alignItems:'center', justifyContent:'center', padding:24,
        }}>
          <div style={{ background:'#fff', borderRadius:24, padding:32, width:'100%', maxWidth:340, textAlign:'center' }}>
            <p style={{ fontSize:52, marginBottom:12 }}>🎉</p>
            <p style={{ fontSize:20, fontWeight:900, marginBottom:8 }}>¡Felicidades!</p>
            <p style={{ fontSize:14, color:'var(--text-secondary)', lineHeight:1.6, marginBottom:24 }}>
              Tu documentación fue verificada y tu papelería <strong>{shop?.name}</strong> ya está activa en Pliego. ¡Mucho éxito!
            </p>
            <button onClick={() => setShowWelcome(false)} className="btn-primary">
              <i className="ti ti-rocket" style={{ fontSize:16 }} />
              ¡Vamos!
            </button>
          </div>
        </div>
      )}

      <div style={{ background: 'var(--gradient-dark)', padding: '48px 20px 20px' }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom: 4 }}>
          <div style={{ display:'flex', alignItems:'center', gap:8 }}>
            <div style={{ width:32, height:32, borderRadius:10, background:'rgba(255,255,255,0.15)', display:'flex', alignItems:'center', justifyContent:'center' }}>
              <i className="ti ti-printer" style={{ fontSize:18, color:'#fff' }} />
            </div>
            <p style={{ fontSize: 18, fontWeight: 900, color: '#fff' }}>Pliego · Negocio</p>
          </div>
          <div style={{ width:32, height:32, borderRadius:'50%', background:'rgba(255,255,255,0.15)', display:'flex', alignItems:'center', justifyContent:'center', fontSize:13, fontWeight:700, color:'#fff' }}>
            {shop.name?.[0]?.toUpperCase() ?? 'P'}
          </div>
        </div>
        <p style={{ fontSize:13, color:'rgba(255,255,255,0.6)' }}>{shop.name}</p>
      </div>

      {/* Banner de verificación pendiente */}
      {!shop.verified && (
        <div style={{ margin:'0 16px', marginTop: 8 }}>
          {shop.verification_status === 'rejected' ? (
            <div style={{ background:'var(--red-light)', border:'1px solid #F09595', borderRadius:'var(--radius-md)', padding:'12px 14px' }}>
              <p style={{ fontSize:13, fontWeight:700, color:'var(--red)', marginBottom:4 }}>
                <i className="ti ti-x" style={{ fontSize:14, verticalAlign:-1 }} /> Verificación rechazada
              </p>
              <p style={{ fontSize:12, color:'var(--text-secondary)', marginBottom:10 }}>{shop.rejection_reason ?? 'Uno o más documentos no fueron aceptados.'}</p>
              <button
                onClick={async () => {
                  await supabase.rpc('reset_printshop_kyc', { p_printshop_id: shop.id })
                  loadShop()
                }}
                style={{ fontSize:12, fontWeight:700, color:'var(--red)', background:'none', border:'1px solid var(--red)', borderRadius:'var(--radius-md)', padding:'6px 12px', cursor:'pointer' }}
              >
                <i className="ti ti-upload" style={{ fontSize:12, marginRight:4 }} />
                Volver a subir documentos
              </button>
            </div>
          ) : (
            <div style={{ background:'var(--amber-light)', border:'1px solid var(--amber)', borderRadius:'var(--radius-md)', padding:'12px 14px' }}>
              <p style={{ fontSize:13, fontWeight:700, marginBottom:4 }}>
                <i className="ti ti-clock" style={{ fontSize:14, verticalAlign:-1 }} /> Verificación en proceso
              </p>
              <p style={{ fontSize:12, color:'var(--text-secondary)' }}>
                Estamos revisando tus documentos. Te avisaremos por SMS en menos de 24 horas. Mientras tanto puedes configurar tu papelería.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Banner de periodo de gracia — solo si no está bloqueada ni suscrita */}
      {shop.subscription_status === 'gracia' && (
        <div style={{ margin:'0 16px', marginTop: 8 }}>
          <GracePeriodBanner shop={shop} onReload={loadShop} />
        </div>
      )}

      {/* Tabs */}
      <div className="shop-tabs" style={{ display:'flex', gap:5, padding:'14px 12px 0' }}>
        {[
          {id:'orders',   label:'Pedidos',   icon:'ti-list-details'},
          {id:'earnings', label:'Ganancias', icon:'ti-cash'},
          {id:'reviews',  label:'Reseñas',   icon:'ti-star'},
          {id:'config',   label:'Config',    icon:'ti-settings'},
          {id:'profile',  label:'Perfil',    icon:'ti-user'},
        ].map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            flex:1, padding:'9px 2px', borderRadius:'var(--radius-md)',
            border: tab === t.id ? 'none' : '1px solid var(--border)',
            background: tab === t.id ? 'var(--gradient)' : '#fff',
            color: tab === t.id ? '#fff' : 'var(--text-secondary)',
            fontSize:11, fontWeight:700, cursor:'pointer',
            display:'flex', flexDirection:'column', alignItems:'center', gap:3,
          }}>
            <i className={`ti ${t.icon}`} style={{ fontSize:15 }} />
            <span>{t.label}</span>
          </button>
        ))}
      </div>

      {tab === 'orders'
        ? <OrdersTab shop={shop} orders={orders} setOrders={setOrders} onReload={loadShop} onReloadOrders={() => loadOrders(shop.id)} />
        : tab === 'earnings'
        ? <EarningsTab shop={shop} />
        : tab === 'reviews'
        ? <ReviewsTab shop={shop} />
        : tab === 'profile'
        ? <PrintshopProfileTab shop={shop} session={session} onSupport={() => setShowSupport(true)} onTutorial={() => setShowTutorial(true)} onReload={loadShop} />
        : <ConfigTab shop={shop} session={session} services={services}
            onServicesChange={setServices}
            onSaved={async () => {
              // Recargar services frescos del padre para que al remontar ConfigTab
              // el prop `services` ya tenga los datos actualizados de DB
              const { data: freshServices } = await supabase
                .from('printshop_services')
                .select('*')
                .eq('printshop_id', shop.id)
              if (freshServices) setServices(freshServices)
            }} />}
    </div>
  )
}

// ============================================================
// REGISTRO
// ============================================================
// Un registro de negocio en curso (paso 1: nombre/whatsapp/ubicación) se
// guarda aquí para sobrevivir a que iOS recargue la página cuando el
// celular pide permiso de ubicación/cámara a la mitad del formulario —
// mismo patrón que ya se usa en AuthPage y WalletPage. El paso 2 (KYC)
// no necesita esto: ya se recupera solo consultando existingShopId en la
// base de datos (los archivos de foto no se pueden guardar en
// sessionStorage de todas formas, así que ahí solo se pierde la selección
// de archivos, no el progreso del registro en sí).
const PENDING_SHOP_KEY = 'pliego:pending_shop_step1'

function readPendingShop() {
  try {
    const raw = sessionStorage.getItem(PENDING_SHOP_KEY)
    return raw ? JSON.parse(raw) : null
  } catch { return null }
}

function savePendingShop(data) {
  try { sessionStorage.setItem(PENDING_SHOP_KEY, JSON.stringify(data)) } catch {}
}

function clearPendingShop() {
  try { sessionStorage.removeItem(PENDING_SHOP_KEY) } catch {}
}

export function RegisterShop({ session, onRegistered, onCancel, existingShopId }) {
  const pendingShop = existingShopId ? null : readPendingShop()

  const [step, setStep]         = useState(existingShopId ? 2 : 1)
  const [shopId, setShopId]     = useState(existingShopId ?? null)
  const [name, setName]         = useState(pendingShop?.name ?? '')
  const [whatsapp, setWhatsapp] = useState(pendingShop?.whatsapp ?? '')
  const [coords, setCoords]     = useState(pendingShop?.coords ?? null)
  const [locating, setLocating] = useState(false)
  const [saving, setSaving]     = useState(false)
  const [error, setError]       = useState('')

  // Documentos KYC
  const [ineFile, setIneFile]           = useState(null)
  const [selfieFile, setSelfieFile]     = useState(null)
  const [addressFile, setAddressFile]   = useState(null)
  const [uploading, setUploading]       = useState(false)

  // Mantiene sessionStorage sincronizado mientras el paso 1 sigue sin
  // enviarse (aún no hay shopId) — así una recarga de iOS no borra lo que
  // ya se había escrito antes del permiso de ubicación.
  useEffect(() => {
    if (step === 1 && !shopId && (name || whatsapp || coords)) {
      savePendingShop({ name, whatsapp, coords })
    }
  }, [step, shopId, name, whatsapp, coords])

  const getLocation = () => {
    setError('')
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      pos => { setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }); setLocating(false) },
      ()  => { setError('No pudimos obtener tu ubicación. Revisa los permisos del navegador.'); setLocating(false) },
      { enableHighAccuracy: true, timeout: 10000 }
    )
  }

  const submitStep1 = async () => {
    setError('')
    if (!name.trim())     return setError('Escribe el nombre de tu negocio')
    if (!whatsapp.trim()) return setError('Escribe tu número de teléfono')
    if (!coords)          return setError('Necesitamos tu ubicación para registrarte')

    setSaving(true)
    const { data: shop, error: shopError } = await supabase
      .from('printshops')
      .insert({
        name: name.trim(),
        latitude: coords.lat,
        longitude: coords.lng,
        whatsapp: whatsapp.replace(/\s/g,''),
        owner_id: session.user.id,
        hours: DEFAULT_HOURS,
        verified: false,
        verification_status: 'pending',
      })
      .select()
      .single()

    if (shopError) {
      setError('No se pudo registrar tu papelería. Intenta de nuevo.')
      setSaving(false)
      return
    }

    // Si esto falla (ej. se corta el internet justo aquí), la papelería
    // ya quedó creada pero sin ningún tipo de impresión configurado —
    // antes esto se ignoraba en silencio. Ahora se avisa para que sepan
    // que deben revisar/guardar sus precios en Configuración.
    const { error: servicesError } = await supabase.from('printshop_services').insert(
      SERVICE_OPTIONS.map(s => ({
        printshop_id: shop.id,
        service_type: s.type,
        price_per_sheet: s.defaultPrice,
        enabled: s.type === 'bn_bond',
      }))
    )
    if (servicesError) {
      console.error('Error al crear tipos de impresión por default:', servicesError)
    }

    setShopId(shop.id)
    setSaving(false)
    clearPendingShop() // paso 1 completado con éxito — ya no hace falta el respaldo
    setStep(2)
    if (servicesError) {
      setError('Tu negocio se registró, pero no se pudieron guardar tus precios iniciales. Revísalos en Configuración antes de recibir pedidos.')
    }
  }

  const uploadDoc = async (file, type) => {
    const ext = file.name.split('.').pop()
    const path = `${session.user.id}/${type}.${ext}`
    const { error } = await supabase.storage
      .from('verification-docs')
      .upload(path, file, { upsert: true })
    if (error) throw error
    return path
  }

  const submitStep2 = async () => {
    setError('')
    if (!ineFile)     return setError('Sube tu identificación oficial (INE o pasaporte)')
    if (!selfieFile)  return setError('Sube tu selfie sosteniendo tu identificación')
    if (!addressFile) return setError('Sube tu comprobante de domicilio')

    setUploading(true)
    try {
      const [ineUrl, selfieUrl, addressUrl] = await Promise.all([
        uploadDoc(ineFile, 'ine'),
        uploadDoc(selfieFile, 'selfie'),
        uploadDoc(addressFile, 'domicilio'),
      ])

      const { error: updateError } = await supabase.from('printshops').update({
        ine_url:          ineUrl,
        selfie_url:       selfieUrl,
        address_proof_url: addressUrl,
        submitted_at:     new Date().toISOString(),
      }).eq('id', shopId)

      // Antes esto no se revisaba — si fallaba (ej. se corta el internet
      // justo aquí, después de subir los archivos), la app avanzaba igual
      // como si la verificación ya hubiera quedado registrada.
      if (updateError) throw updateError

      onRegistered()
    } catch (e) {
      setError('Error al subir documentos. Verifica tu conexión e intenta de nuevo.')
    }
    setUploading(false)
  }

  if (step === 2) return (
    <div className="page" style={{ paddingBottom: 0 }}>
      <div style={{ background: 'var(--gradient-dark)', padding: '48px 20px 24px' }}>
        <p style={{ fontSize: 20, fontWeight: 900, color: '#fff' }}>Verificación de identidad</p>
        <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.6)', marginTop: 4 }}>Paso 2 de 2 — Documentos</p>
      </div>
      <div className="scroll-content">
        <div className="card" style={{ background: 'var(--green-light)', border: '1px solid var(--green)' }}>
          <p style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>
            <i className="ti ti-shield-check" style={{ fontSize: 15, verticalAlign: -2, marginRight: 6 }} />
            ¿Por qué pedimos esto?
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            Verificamos la identidad de cada papelería para proteger a nuestros usuarios. Tus documentos se guardan de forma segura y solo el equipo de Pliego puede verlos.
          </p>
        </div>

        {/* INE */}
        <DocUpload
          icon="ti-id-badge"
          label="Identificación oficial"
          hint="INE o pasaporte vigente · Foto clara del frente"
          file={ineFile}
          onChange={setIneFile}
        />

        {/* Selfie */}
        <DocUpload
          icon="ti-camera-selfie"
          label="Selfie con tu identificación"
          hint="Tómate una foto sosteniendo tu INE o pasaporte"
          file={selfieFile}
          onChange={setSelfieFile}
        />

        {/* Comprobante */}
        <DocUpload
          icon="ti-home"
          label="Comprobante de domicilio"
          hint="Recibo de luz, agua o teléfono — máx. 3 meses de antigüedad"
          file={addressFile}
          onChange={setAddressFile}
        />

        {error && (
          <div style={{ background:'var(--red-light)', border:'1px solid #F09595', borderRadius:12, padding:'10px 14px', display:'flex', gap:8, alignItems:'center' }}>
            <i className="ti ti-alert-circle" style={{ fontSize:16, color:'var(--red)', flexShrink:0 }} />
            <p style={{ fontSize:13, color:'var(--red)', fontWeight:600 }}>{error}</p>
          </div>
        )}

        <button onClick={submitStep2} disabled={uploading} className="btn-primary">
          <i className="ti ti-send" style={{ fontSize:16 }} />
          {uploading ? 'Subiendo documentos...' : 'Enviar para revisión'}
        </button>

        <p style={{ fontSize:11, color:'var(--text-muted)', textAlign:'center' }}>
          Tu solicitud será revisada en menos de 24 horas. Te avisaremos por SMS.
        </p>
      </div>
    </div>
  )

  return (
    <div className="page" style={{ paddingBottom: 0 }}>
      <div style={{ background: 'var(--gradient-dark)', padding: '48px 20px 24px' }}>
        <p style={{ fontSize: 20, fontWeight: 900, color: '#fff' }}>Registra tu papelería</p>
        <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.6)', marginTop: 4 }}>Paso 1 de 2 — Datos del negocio</p>
      </div>
      <div className="scroll-content">
        <div className="card">
          {/* Instrucción importante */}
          <div style={{ background:'var(--amber-light)', border:'1px solid var(--amber)', borderRadius:'var(--radius-md)', padding:'10px 14px', marginBottom:14, display:'flex', gap:8 }}>
            <i className="ti ti-map-pin" style={{ fontSize:16, color:'#92530a', flexShrink:0, marginTop:1 }} />
            <p style={{ fontSize:13, color:'#92530a', lineHeight:1.5 }}>
              <strong>Importante:</strong> Presiona el botón de ubicación estando <strong>dentro de tu local</strong> para que tu dirección sea exacta.
            </p>
          </div>

          <button onClick={getLocation} disabled={locating} className={coords ? 'btn-outline' : 'btn-primary'} style={{ marginBottom: 14 }}>
            <i className={`ti ${coords ? 'ti-circle-check' : 'ti-current-location'}`} style={{ fontSize:16 }} />
            {locating ? 'Obteniendo ubicación...' : coords ? '✓ Ubicación registrada' : 'Capturar mi ubicación ahora'}
          </button>

          {coords && (
            <div style={{ marginBottom: 14 }}>
              <LocationMapPicker coords={coords} onChange={setCoords} />
            </div>
          )}

          <label style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', display:'block', marginBottom:6 }}>NOMBRE DE TU PAPELERÍA</label>
          <input type="text" placeholder="Ej. Papelería Lupita" value={name} onChange={e => setName(e.target.value)}
            style={{ width:'100%', marginBottom:14, padding:'12px 14px', border:'1.5px solid var(--border)', borderRadius:'var(--radius-md)' }} />

          <label style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', display:'block', marginBottom:6 }}>TELÉFONO PARA AVISOS DE PEDIDOS (WHATSAPP)</label>
          <input type="tel" placeholder="998 123 4567" value={whatsapp} onChange={e => setWhatsapp(e.target.value)}
            style={{ width:'100%', marginBottom:14, padding:'12px 14px', border:'1.5px solid var(--border)', borderRadius:'var(--radius-md)' }} />

          {error && (
            <div style={{ background:'var(--red-light)', border:'1px solid #F09595', borderRadius:12, padding:'10px 14px', marginBottom:14, display:'flex', gap:8, alignItems:'center' }}>
              <i className="ti ti-alert-circle" style={{ fontSize:16, color:'var(--red)', flexShrink:0 }} />
              <p style={{ fontSize:13, color:'var(--red)', fontWeight:600 }}>{error}</p>
            </div>
          )}

          <button onClick={submitStep1} disabled={saving} className="btn-primary">
            {saving ? 'Guardando...' : 'Continuar'}
            {!saving && <i className="ti ti-arrow-right" style={{ fontSize:16 }} />}
          </button>

          {onCancel && (
            <button onClick={onCancel} style={{ width:'100%', marginTop:10, background:'none', border:'none', color:'var(--text-muted)', fontSize:13, cursor:'pointer', textAlign:'center' }}>
              No tengo papelería, soy cliente
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function DocUpload({ icon, label, hint, file, onChange }) {
  const inputRef = React.useRef(null)
  return (
    <div className="card">
      <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:10 }}>
        <i className={`ti ${icon}`} style={{ fontSize:22, color:'var(--green)' }} />
        <div>
          <p style={{ fontSize:14, fontWeight:700 }}>{label}</p>
          <p style={{ fontSize:11, color:'var(--text-secondary)' }}>{hint}</p>
        </div>
      </div>
      {file ? (
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', background:'var(--green-light)', borderRadius:'var(--radius-md)', padding:'10px 12px' }}>
          <span style={{ fontSize:13, fontWeight:600, color:'var(--green)', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', flex:1 }}>
            <i className="ti ti-circle-check-filled" style={{ fontSize:15, verticalAlign:-2, marginRight:6 }} />
            {file.name}
          </span>
          <button onClick={() => onChange(null)} style={{ background:'none', border:'none', color:'var(--text-muted)', cursor:'pointer', flexShrink:0 }}>
            <i className="ti ti-x" style={{ fontSize:14 }} />
          </button>
        </div>
      ) : (
        <button onClick={() => inputRef.current?.click()} style={{
          width:'100%', padding:'12px', border:'1.5px dashed var(--border)', borderRadius:'var(--radius-md)',
          background:'#fff', cursor:'pointer', fontSize:13, color:'var(--text-secondary)',
          display:'flex', alignItems:'center', justifyContent:'center', gap:8,
        }}>
          <i className="ti ti-upload" style={{ fontSize:16 }} />
          Elegir archivo
        </button>
      )}
      <input ref={inputRef} type="file" accept="image/*,.pdf"
        onChange={e => { if (e.target.files[0]) onChange(e.target.files[0]); e.target.value = '' }}
        style={{ display:'none' }} />
    </div>
  )
}


// ============================================================
// TAB: PEDIDOS
// ============================================================
function OrdersTab({ shop, orders, setOrders, onReload, onReloadOrders }) {
  const [toggling, setToggling] = useState(false)
  const [modal, setModal] = useState(null) // { type, message } | null
  const [showScanner, setShowScanner] = useState(false)

  // Solicitar permiso de notificaciones al montar
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission()
    }
  }, [])

  const playAlert = () => {
    try {
      // Sonido corto generado con Web Audio API — sin archivo externo
      const ctx = new (window.AudioContext || window.webkitAudioContext)()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.frequency.setValueAtTime(880, ctx.currentTime)
      osc.frequency.setValueAtTime(1100, ctx.currentTime + 0.1)
      gain.gain.setValueAtTime(0.3, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4)
      osc.start(ctx.currentTime)
      osc.stop(ctx.currentTime + 0.4)
    } catch {}
  }

  const notifyNewOrder = (payload) => {
    // Solo notificar si es un pedido NUEVO (INSERT)
    if (payload.eventType !== 'INSERT') return
    playAlert()
    // Notificación browser (solo si la app está abierta)
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('Nuevo pedido en Pliego 🖨️', {
        body: `Llegó un documento para imprimir`,
        icon: '/icon-192.png',
      })
    }
    // WhatsApp ya lo envía sendOrder.js al crear el pedido → no duplicar aquí
  }

  // Realtime: llegan pedidos nuevos sin refresh
  // Realtime vive en el componente padre PrintshopPage para persistir
  // independientemente del tab activo. OrdersTab solo recibe los datos.

  const pending = orders.filter(o => o.status === 'nuevo' || o.status === 'en_proceso')
  const today = orders.filter(o => new Date(o.created_at).toDateString() === new Date().toDateString())
  const cashToCollect = pending.reduce((sum, o) => sum + (o.estimated_cost ?? 0) + (o.store_total ?? 0), 0)
  const delivered = orders.filter(o => o.status === 'entregado')
  const activeOrders = orders.filter(o => o.status !== 'entregado')

  const toggleAvailable = async () => {
    setToggling(true)
    await supabase.from('printshops').update({ is_available: !shop.is_available }).eq('id', shop.id)
    await onReload()
    setToggling(false)
  }

  const updateStatus = async (orderId, status, order) => {
    await supabase.rpc('update_order_status', { p_order_id: orderId, p_status: status })

    // Arranca el reloj de 24h de la garantía anti-no-show (si el pedido
    // quedó cubierto al momento de mandarlo)
    if (status === 'listo' && order?.guarantee_covered) {
      // Sin .catch() — Supabase no lanza error aquí, lo devuelve como
      // dato ({error: ...}), así que .catch() nunca hacía nada y
      // además tronaba (bug real desde el 4 de agosto: esta versión
      // del builder no tiene .catch() como método, cortaba la función
      // en seco antes del aviso de "pedido listo" de abajo).
      supabase.rpc('start_guarantee_clock', { p_order_id: orderId })
    }

    // La garantía se libera/revierte DENTRO de update_order_status (en la
    // base de datos, misma operación) al marcar 'entregado' — ya no depende
    // de una segunda llamada desde aquí que podía fallar sin avisar
    // (fix_status_delivery_releases_guarantee.sql, 19/10/2026).

    // Push al usuario cuando su impresión está lista
    if (status === 'listo' && order?.user_id) {
      supabase.functions.invoke('send-whatsapp', {
        body: {
          order_id: orderId,
          tipo:    'pedido_listo',
          data: {
            papeleria: shop.name ?? 'la papelería',
            direccion: shop.latitude && shop.longitude
              ? `https://maps.google.com/?q=${shop.latitude},${shop.longitude}`
              : 'Ver ubicación en la app',
          }
        }
      }).catch(() => {})
    }

    await onReload()
  }

  const [downloadUrls, setDownloadUrls] = useState({}) // orderId -> signedUrl

  const download = async (order) => {
    // Si ya tenemos la URL, no hacer nada (el enlace ya está visible)
    if (downloadUrls[order.id]) return
    const { data, error } = await supabase.storage
      .from('documents')
      .createSignedUrl(order.file_url, 300) // 5 minutos
    if (!error && data?.signedUrl) {
      setDownloadUrls(prev => ({ ...prev, [order.id]: data.signedUrl }))
    } else {
      setModal({ type: 'error', message: 'No se pudo generar el enlace' })
    }
  }

  const fmtTime = (iso) => iso
    ? new Date(iso).toLocaleString('es-MX', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })
    : null

  return (
    <div className="scroll-content">
      <div style={{ display:'flex', gap:8 }}>
        <SummaryCard label="Pendientes" value={pending.length} />
        <SummaryCard label="Hoy" value={today.length} />
        <SummaryCard label="Por cobrar" value={`$${cashToCollect.toFixed(0)}`} highlight />
      </div>

      <div className="card" style={{ display:'flex', alignItems:'center', justifyContent:'space-between' }}>
        <span style={{ fontSize:14, fontWeight:700 }}>Recibiendo pedidos</span>
        <ToggleSwitch checked={shop.is_available} onChange={toggleAvailable} disabled={toggling} />
      </div>

      {/* Aviso de notificación — verde WhatsApp, mismo criterio que en la
          app de usuario: reduce la probabilidad de reporte por spam si
          la papelería ya sabe de antemano que va a llegar de un número
          que no reconoce todavía */}
      <div className="card" style={{
        display: 'flex', alignItems: 'center', gap: 10,
        background: '#25D36618', border: '1.5px solid #25D366',
      }}>
        <i className="ti ti-brand-whatsapp" style={{ fontSize: 22, color: '#25D366', flexShrink: 0 }} />
        <p style={{ fontSize: 12.5, lineHeight: 1.4, fontWeight: 600, color: '#1A1A1A' }}>
          Recibirás un WhatsApp cada vez que llegue un pedido nuevo — agrega el número a tus contactos.
        </p>
      </div>

      <button onClick={() => setShowScanner(true)} className="btn-primary">
        <i className="ti ti-qrcode" style={{ fontSize:18 }} />
        Escanear código de cliente
      </button>

      <p style={{ fontSize:13, fontWeight:700, color:'var(--text-secondary)' }}>Pedidos</p>

      {orders.length === 0 ? (
        <div className="card" style={{ textAlign:'center', padding:32 }}>
          <i className="ti ti-inbox" style={{ fontSize:40, color:'var(--text-muted)', display:'block', marginBottom:12 }} />
          <p style={{ color:'var(--text-muted)', fontSize:14 }}>Todavía no te ha llegado ningún pedido</p>
        </div>
      ) : (
        <>
          {activeOrders.length === 0 && delivered.length > 0 && (
            <div className="card" style={{ textAlign:'center', padding:16, background:'var(--green-light)' }}>
              <p style={{ fontSize:13, fontWeight:700, color:'var(--green-dark)' }}>
                <i className="ti ti-circle-check" style={{ fontSize:14, marginRight:6 }} />
                ¡Todo al día! · {delivered.length} pedido{delivered.length>1?'s':''} entregado{delivered.length>1?'s':''}
              </p>
            </div>
          )}
          {delivered.length > 0 && activeOrders.length > 0 && (
            <p style={{ fontSize:11, color:'var(--text-muted)', textAlign:'right' }}>
              {delivered.length} entregado{delivered.length>1?'s':''} oculto{delivered.length>1?'s':''}
            </p>
          )}
          <div className="orders-grid">
          {activeOrders.map(o => (
        <div key={o.id} className="card" style={{
          border: o.status === 'nuevo' ? '1.5px solid var(--amber)' :
                  o.status === 'en_proceso' ? '1.5px solid var(--green)' : undefined,
        }}>

          {/* Nombre del cliente — prominente arriba */}
          <div style={{
            display:'flex', alignItems:'center', gap:8,
            background: o.status === 'nuevo' ? 'var(--amber-light)' : 'var(--green-light)',
            borderRadius:'var(--radius-md)', padding:'8px 12px', marginBottom:10,
          }}>
            <div style={{
              width:32, height:32, borderRadius:'50%',
              background: o.status === 'nuevo' ? 'var(--amber)' : 'var(--green)',
              display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0,
            }}>
              <i className="ti ti-user" style={{ fontSize:16, color:'#fff' }} />
            </div>
            <div>
              <p style={{ fontSize:14, fontWeight:900 }}>{o.user_name ?? 'Cliente'}</p>
              <p style={{ fontSize:11, color:'var(--text-secondary)' }}>
                Llegó: {fmtTime(o.created_at)}
              </p>
            </div>
            <span className={`badge ${STATUS_BADGE[o.status]}`} style={{ marginLeft:'auto' }}>
              {STATUS_LABEL[o.status]}
            </span>
          </div>

          {/* Alerta de garantía: si NO está cubierto, no debe imprimirse por
              adelantado — solo cuando el cliente esté físicamente presente */}
          {o.guarantee_covered === false && (
            <div style={{
              display:'flex', alignItems:'center', gap:8,
              background:'var(--red-light)', border:'1.5px solid var(--red)',
              borderRadius:'var(--radius-md)', padding:'8px 12px', marginBottom:10,
            }}>
              <i className="ti ti-alert-triangle" style={{ fontSize:18, color:'var(--red)', flexShrink:0 }} />
              <p style={{ fontSize:12, fontWeight:700, color:'var(--red)', lineHeight:1.3 }}>
                No cubierto por garantía — no imprimas hasta que el cliente esté en tu local
              </p>
            </div>
          )}

          {/* Nombre del archivo — cuando el pedido combina varios archivos en
              un solo PDF, el nombre real ("documento.pdf") es genérico y no
              dice nada útil; se avisa que son varios y el desglose de abajo
              da el detalle real de cada uno. */}
          <p style={{ fontSize:13, fontWeight:700, marginBottom:8, color:'var(--text-secondary)' }}>
            <i className="ti ti-file-text" style={{ fontSize:14, verticalAlign:-2 }} />{' '}
            {o.image_items?.length > 1 ? `Documento combinado (${o.image_items.length} archivos)` : (o.file_name ?? 'Documento')}
          </p>

          {/* Chips de detalle — SOLO impresión (esto es lo que cubre la garantía).
              El chip único de Color/B-N solo describe el PRIMER archivo del
              pedido (limitación real del esquema: esas columnas son un
              resumen legado de un solo tipo por pedido) — con más de un
              archivo se omite aquí para no mostrar un dato engañoso, y en
              su lugar se usa el desglose por archivo de abajo. */}
          <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginBottom: o.store_items?.length > 0 ? 8 : 10 }}>
            <Chip icon="ti-file-text" label={`${o.file_count} hoja${o.file_count > 1 ? 's' : ''}`} />
            <Chip icon="ti-copy" label={`${o.copies} copia${o.copies > 1 ? 's' : ''}`} />
            {(!o.image_items || (o.image_items.length <= 1 && !o.image_items.some(it => it.breakdown || it.note))) && (
              <Chip icon={o.color_mode === 'color' ? 'ti-palette' : 'ti-file-text'} label={`${o.color_mode === 'color' ? 'Color' : 'B/N'} · ${o.paper_size}`} />
            )}
            {o.estimated_cost != null && <Chip label={`$${o.estimated_cost}`} bold />}
          </div>

          {/* Desglose por archivo — cuando el pedido tiene más de un
              archivo, cada uno puede traer su PROPIO tipo de impresión
              (Bond/Opalina, color/B-N, tamaño de imagen). Antes esto se
              guardaba en `image_items` pero nunca se consultaba ni se
              mostraba aquí, así que la papelería solo veía el tipo del
              primer archivo aplicado a todo el pedido. Con orders viejas
              (`image_items` sin `name`/`label`, de antes de este cambio) cae
              a "Archivo N" / el código interno — sigue siendo mejor que nada. */}
          {(o.image_items?.length > 1 || o.image_items?.some(it => it.breakdown || it.note)) && (
            <div style={{
              background:'var(--bg)', border:'1px solid var(--border-light)',
              borderRadius:'var(--radius-md)', padding:'8px 12px', marginBottom:10,
            }}>
              <p style={{ fontSize:11, fontWeight:700, color:'var(--text-secondary)', marginBottom:4 }}>
                <i className="ti ti-stack-2" style={{ fontSize:12, verticalAlign:-1 }} /> {o.image_items.length > 1 ? `${o.image_items.length} ARCHIVOS EN ESTE PEDIDO — CADA UNO CON SU TIPO` : 'DETALLE POR HOJAS — SEGÚN LO QUE LLEVA CADA UNA'}
              </p>
              <OrderItemRows order={o} />
            </div>
          )}

          {/* Comentario del cliente — instrucciones especiales para esta impresión.
              Antes se guardaba en la DB pero nunca se mostraba aquí. */}
          {o.special_instructions && (
            <div style={{
              background:'var(--amber-light, #fff8e1)', border:'1.5px solid var(--amber, #f5b301)',
              borderRadius:'var(--radius-md)', padding:'8px 12px', marginBottom:10,
            }}>
              <p style={{ fontSize:11, fontWeight:700, color:'var(--text-secondary)', marginBottom:2 }}>
                <i className="ti ti-message-circle" style={{ fontSize:12, verticalAlign:-1 }} /> COMENTARIO DEL CLIENTE
              </p>
              <p style={{ fontSize:13, fontWeight:600, lineHeight:1.35 }}>{o.special_instructions}</p>
            </div>
          )}

          {/* Productos de Tienda — separados de la impresión, NO cubiertos
              por la garantía anti-no-show (son empaquetados, sin merma) */}
          {o.store_items?.length > 0 && (
            <div style={{
              background:'var(--bg)', borderRadius:'var(--radius-md)',
              padding:'8px 12px', marginBottom:10,
            }}>
              <p style={{ fontSize:11, fontWeight:700, color:'var(--text-secondary)', marginBottom:4 }}>
                <i className="ti ti-shopping-bag" style={{ fontSize:12, verticalAlign:-1 }} /> TAMBIÉN PIDIÓ DE TU TIENDA
              </p>
              {o.store_items.map((it, i) => (
                <p key={i} style={{ fontSize:13, fontWeight:600 }}>
                  {it.quantity}× {it.name} <span style={{ color:'var(--text-muted)', fontWeight:400 }}>· ${(it.price * it.quantity).toFixed(2)}</span>
                </p>
              ))}
              <p style={{ fontSize:12, fontWeight:800, marginTop:6, paddingTop:6, borderTop:'1px solid var(--border-light)' }}>
                Total a cobrar (impresión + tienda): ${((o.estimated_cost ?? 0) + (o.store_total ?? 0)).toFixed(2)}
              </p>
            </div>
          )}

          {/* Tiempos discretos */}
          {(o.ready_at || o.delivered_at) && (
            <div style={{ fontSize:11, color:'var(--text-muted)', marginBottom:8, display:'flex', flexDirection:'column', gap:2 }}>
              {o.ready_at && <span><i className="ti ti-clock" style={{ fontSize:11 }} /> Listo a las {fmtTime(o.ready_at)}</span>}
              {o.delivered_at && <span><i className="ti ti-circle-check" style={{ fontSize:11 }} /> Entregado: {fmtTime(o.delivered_at)}</span>}
            </div>
          )}

          {/* 3 botones independientes, siempre visibles */}
          <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:6 }}>

            {/* Botón 1: Descargar — siempre activo.
                Con varios archivos (cada uno se abre en su fila de arriba) este
                botón abre el PDF combinado: "Todo junto". Ese PDF NO incluye
                archivos Word (no se pueden meter a un PDF desde el navegador),
                así que si el pedido trae alguno se avisa en vez de ofrecer un
                "todo" incompleto. */}
            {o.image_items?.length > 1 && o.image_items.every(it => it.path) && o.image_items.some(it => /\.docx?$/i.test(it.name ?? '')) ? (
              <span style={{
                padding:'8px 4px', fontSize:11, fontWeight:700, textAlign:'center', lineHeight:1.2,
                borderRadius:'var(--radius-md)', background:'var(--border)', color:'var(--text-muted)',
                display:'flex', alignItems:'center', justifyContent:'center',
              }}>
                Abre cada archivo arriba
              </span>
            ) : downloadUrls[o.id] ? (
              <a href={downloadUrls[o.id]} target="_blank" rel="noopener noreferrer" style={{
                flex:1, padding:'8px 4px', fontSize:12, fontWeight:700,
                borderRadius:'var(--radius-md)', border:'1px solid var(--green)',
                background:'var(--green)', color:'#fff',
                display:'flex', alignItems:'center', justifyContent:'center', gap:4,
                textDecoration:'none',
              }}>
                <i className="ti ti-external-link" style={{ fontSize:14 }} /> {o.image_items?.length > 1 ? 'Abrir todo junto' : 'Abrir archivo'}
              </a>
            ) : (
              <button onClick={() => download(o)} style={{
                flex:1, padding:'8px 4px', fontSize:12, fontWeight:700, cursor:'pointer',
                borderRadius:'var(--radius-md)', border:'1px solid var(--border)', background:'#fff',
                color:'var(--text-primary)', display:'flex', alignItems:'center', justifyContent:'center', gap:4,
              }}>
                <i className="ti ti-download" style={{ fontSize:14 }} /> {o.image_items?.length > 1 ? 'Todo junto' : 'Descargar'}
              </button>
            )}

            {/* Botón 2: Imprimiendo — activo cuando es 'nuevo' */}
            <button
              onClick={() => o.status === 'nuevo' && updateStatus(o.id, 'en_proceso', o)}
              style={{
                padding:'8px 4px', fontSize:12, fontWeight:700,
                borderRadius:'var(--radius-md)', border:'none',
                cursor: o.status === 'nuevo' ? 'pointer' : 'default',
                background: o.status === 'nuevo' ? 'var(--amber)' :
                            ['en_proceso','listo','entregado'].includes(o.status) ? 'var(--green-light)' : 'var(--border)',
                color: o.status === 'nuevo' ? '#fff' :
                       ['en_proceso','listo','entregado'].includes(o.status) ? 'var(--green-dark)' : 'var(--text-muted)',
                display:'flex', alignItems:'center', justifyContent:'center', gap:4,
              }}>
              <i className={`ti ${['en_proceso','listo','entregado'].includes(o.status) ? 'ti-circle-check-filled' : 'ti-printer'}`} style={{ fontSize:14 }} />
              {o.status === 'nuevo' ? 'Imprimir' : 'Impreso ✓'}
            </button>

            {/* Botón 3: Listo / Entregado */}
            <button
              onClick={() => {
                if (o.status === 'en_proceso') updateStatus(o.id, 'listo', o)
                else if (o.status === 'listo') updateStatus(o.id, 'entregado', o)
              }}
              style={{
                padding:'8px 4px', fontSize:12, fontWeight:700,
                borderRadius:'var(--radius-md)', border:'none',
                cursor: ['en_proceso','listo'].includes(o.status) ? 'pointer' : 'default',
                background: o.status === 'entregado' ? 'var(--green-light)' :
                            o.status === 'listo' ? '#2A2A2A' :
                            o.status === 'en_proceso' ? 'var(--green)' : 'var(--border)',
                color: o.status === 'entregado' ? 'var(--green-dark)' :
                       ['listo','en_proceso'].includes(o.status) ? '#fff' : 'var(--text-muted)',
                display:'flex', alignItems:'center', justifyContent:'center', gap:4,
              }}>
              <i className={`ti ${o.status === 'entregado' ? 'ti-circle-check-filled' : o.status === 'listo' ? 'ti-hand-stop' : 'ti-check'}`} style={{ fontSize:14 }} />
              {o.status === 'entregado' ? 'Entregado ✓' : o.status === 'listo' ? 'Sin QR' : 'Listo'}
            </button>
          </div>
        </div>
      ))}
          </div></>
      )}
      <AppModal
        open={!!modal}
        type={modal?.type}
        message={modal?.message}
        onClose={() => setModal(null)}
      />
      {showScanner && (
        <QrScanner
          onDelivered={() => { setShowScanner(false); onReloadOrders() }}
          onCancel={() => setShowScanner(false)}
        />
      )}
    </div>
  )
}

// ============================================================
// TAB: RESEÑAS
// ============================================================
function ReviewsTab({ shop }) {
  const [ratings, setRatings] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    supabase
      .from('ratings')
      .select('*, users(name)')
      .eq('printshop_id', shop.id)
      .order('created_at', { ascending: false })
      .then(({ data }) => { setRatings(data ?? []); setLoading(false) })
  }, [shop.id])

  const avg   = ratings.length > 0 ? ratings.reduce((s, r) => s + r.stars, 0) / ratings.length : 0
  const count = ratings.length

  const stars = (n, size = 16) => Array.from({ length: 5 }, (_, i) => (
    <span key={i} style={{ fontSize: size, color: i < n ? '#F59E0B' : '#E5E7EB' }}>★</span>
  ))

  const dist = [5, 4, 3, 2, 1].map(s => ({
    s, count: ratings.filter(r => r.stars === s).length,
    pct: count > 0 ? Math.round(ratings.filter(r => r.stars === s).length / count * 100) : 0,
  }))

  const fmtDate = iso => new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' })

  return (
    <div className="scroll-content">
      {/* Resumen */}
      <div className="card" style={{ textAlign: 'center' }}>
        <p style={{ fontSize: 48, fontWeight: 900, lineHeight: 1 }}>{avg > 0 ? Number(avg).toFixed(1) : '—'}</p>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 2, margin: '6px 0' }}>
          {stars(Math.round(avg), 22)}
        </div>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          {count === 0 ? 'Sin reseñas aún' : `${count} reseña${count !== 1 ? 's' : ''}`}
        </p>

        {/* Distribución */}
        {count > 0 && (
          <div style={{ marginTop: 16, textAlign: 'left' }}>
            {dist.map(d => (
              <div key={d.s} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)', width: 16, textAlign: 'right' }}>{d.s}</span>
                <span style={{ fontSize: 13, color: '#F59E0B' }}>★</span>
                <div style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--border-light)' }}>
                  <div style={{ height: '100%', width: `${d.pct}%`, background: '#F59E0B', borderRadius: 3, transition: 'width 0.3s' }} />
                </div>
                <span style={{ fontSize: 11, color: 'var(--text-muted)', width: 24 }}>{d.count}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Lista de reseñas */}
      {loading ? (
        <p style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 24 }}>Cargando...</p>
      ) : count === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 32 }}>
          <i className="ti ti-star" style={{ fontSize: 40, color: 'var(--text-muted)', display: 'block', marginBottom: 12 }} />
          <p style={{ color: 'var(--text-muted)', fontSize: 14 }}>Cuando entregues pedidos, aquí verás las calificaciones de tus clientes</p>
        </div>
      ) : (
        ratings.map(r => (
          <div key={r.id} className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
              <div>
                <p style={{ fontSize: 13, fontWeight: 700 }}>{r.users?.name ?? 'Cliente'}</p>
                <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>{fmtDate(r.created_at)}</p>
              </div>
              <div style={{ display: 'flex', gap: 1 }}>{stars(r.stars, 14)}</div>
            </div>
            {r.comment && (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5, fontStyle: 'italic' }}>
                "{r.comment}"
              </p>
            )}
          </div>
        ))
      )}
    </div>
  )
}

// ============================================================
// TAB: GANANCIAS
// ============================================================
function EarningsTab({ shop }) {
  const [orders, setOrders] = useState([])
  const [period, setPeriod] = useState('week') // 'today' | 'week' | 'month' | 'all'
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [Recharts, setRecharts] = useState(null) // carga diferida — no infla el bundle de clientes

  useEffect(() => {
    import('recharts').then(setRecharts)
  }, [])

  useEffect(() => {
    loadEarnings()
  }, [period])

  const loadEarnings = async () => {
    setLoading(true)
    let query = supabase
      .from('orders')
      .select('id, created_at, delivered_at, status, estimated_cost, file_name, file_count, copies, color_mode, user_name, service_fee, store_items, store_total')
      .eq('printshop_id', shop.id)
      .eq('status', 'entregado')
      .order('delivered_at', { ascending: false })

    const now = new Date()
    if (period === 'today') {
      const start = new Date(now); start.setHours(0,0,0,0)
      query = query.gte('delivered_at', start.toISOString())
    } else if (period === 'week') {
      const start = new Date(now); start.setDate(now.getDate() - 7)
      query = query.gte('delivered_at', start.toISOString())
    } else if (period === 'month') {
      const start = new Date(now); start.setDate(1); start.setHours(0,0,0,0)
      query = query.gte('delivered_at', start.toISOString())
    }

    const { data } = await query
    setOrders(data ?? [])
    setLoading(false)
  }

  const totalBruto = orders.reduce((sum, o) => sum + (o.estimated_cost ?? 0) + (o.store_total ?? 0), 0)

  // Desglose claro: impresión vs tienda — lo que se pidió: "bien
  // diferenciado impresiones y productos"
  const totalImpresion = orders.reduce((sum, o) => sum + (o.estimated_cost ?? 0), 0)
  const totalTienda    = orders.reduce((sum, o) => sum + (o.store_total ?? 0), 0)

  // Ranking de productos — igual que "Top Posts" en redes: qué se
  // vendió más, cuántas unidades, cuánto generó cada uno.
  const productStats = {}
  orders.forEach(o => {
    (o.store_items ?? []).forEach(it => {
      const key = it.product_id ?? it.name
      if (!productStats[key]) productStats[key] = { name: it.name, units: 0, revenue: 0 }
      productStats[key].units += it.quantity
      productStats[key].revenue += it.price * it.quantity
    })
  })
  const topProducts = Object.values(productStats).sort((a, b) => b.revenue - a.revenue)
  const maxProductRevenue = topProducts[0]?.revenue ?? 1

  // Serie diaria para la gráfica — un solo gráfico, restringido, con las
  // dos series (impresión/tienda) apiladas para comparar de un vistazo.
  const dailyMap = {}
  orders.forEach(o => {
    if (!o.delivered_at) return
    const day = new Date(o.delivered_at).toLocaleDateString('es-MX', { day:'numeric', month:'short' })
    if (!dailyMap[day]) dailyMap[day] = { day, Impresión: 0, Tienda: 0, _sort: new Date(o.delivered_at).setHours(0,0,0,0) }
    dailyMap[day].Impresión += o.estimated_cost ?? 0
    dailyMap[day].Tienda += o.store_total ?? 0
  })
  const dailySeries = Object.values(dailyMap).sort((a, b) => a._sort - b._sort).slice(-14)

  const fmtDate = iso => iso ? new Date(iso).toLocaleDateString('es-MX', { day:'numeric', month:'short' }) : '-'
  const fmtTime = iso => iso ? new Date(iso).toLocaleTimeString('es-MX', { hour:'2-digit', minute:'2-digit' }) : '-'

  const PERIODS = [
    { id:'today', label:'Hoy' },
    { id:'week',  label:'7 días' },
    { id:'month', label:'Este mes' },
    { id:'all',   label:'Todo' },
  ]

  // Genera un .xlsx con el detalle exacto del periodo elegido (impresión
  // + productos de tienda por separado, más el total combinado) — para
  // que el dueño lleve su propio registro de ventas fuera de la app.
  const exportToExcel = async () => {
    setExporting(true)
    try {
      const XLSX = await import('xlsx')
      const rows = orders.map(o => ({
        'Fecha':              fmtDate(o.delivered_at),
        'Hora':                fmtTime(o.delivered_at),
        'Cliente':             o.user_name ?? 'Cliente',
        'Hojas':               o.file_count ?? '',
        'Copias':              o.copies ?? '',
        'Color/B-N':           o.color_mode === 'color' ? 'Color' : 'B/N',
        'Cobro impresión':     Number((o.estimated_cost ?? 0).toFixed(2)),
        'Productos de tienda': o.store_items?.length
          ? o.store_items.map(it => `${it.quantity}x ${it.name}`).join(', ')
          : '',
        'Cobro tienda':        Number((o.store_total ?? 0).toFixed(2)),
        'Total':               Number(((o.estimated_cost ?? 0) + (o.store_total ?? 0)).toFixed(2)),
      }))
      const ws = XLSX.utils.json_to_sheet(rows)
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Ganancias')
      const periodLabel = PERIODS.find(p => p.id === period)?.label ?? 'Todo'
      const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
      const blob = new Blob([wbout], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `pliego-ganancias-${shop.name.replace(/\s+/g, '_')}-${periodLabel}.xlsx`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (e) {
      console.error('Error al exportar a Excel:', e)
    }
    setExporting(false)
  }

  return (
    <div className="scroll-content">

      {/* Selector de periodo */}
      <div style={{ display:'flex', gap:6 }}>
        {PERIODS.map(p => (
          <button key={p.id} onClick={() => setPeriod(p.id)} style={{
            flex:1, padding:'8px 0', fontSize:12, fontWeight:700, borderRadius:'var(--radius-md)',
            border: period === p.id ? 'none' : '1px solid var(--border)',
            background: period === p.id ? 'var(--green)' : '#fff',
            color: period === p.id ? '#fff' : 'var(--text-secondary)',
            cursor:'pointer',
          }}>{p.label}</button>
        ))}
      </div>

      {orders.length > 0 && (
        <button onClick={exportToExcel} disabled={exporting} className="btn-outline">
          <i className="ti ti-file-spreadsheet" style={{ fontSize:16 }} />
          {exporting ? 'Generando...' : `Exportar a Excel (${orders.length} pedido${orders.length !== 1 ? 's' : ''})`}
        </button>
      )}

      {/* Resumen */}
      <div className="card" style={{ background:'var(--gradient-dark)' }}>
        <div style={{ display:'flex', justifyContent:'space-between', marginBottom:8 }}>
          <div>
            <p style={{ fontSize:11, color:'rgba(255,255,255,0.6)', marginBottom:2 }}>Pedidos entregados</p>
            <p style={{ fontSize:28, fontWeight:900, color:'#fff' }}>{orders.length}</p>
          </div>
          <div style={{ textAlign:'right' }}>
            <p style={{ fontSize:11, color:'rgba(255,255,255,0.6)', marginBottom:2 }}>Total cobrado en efectivo</p>
            <p style={{ fontSize:28, fontWeight:900, color:'var(--accent)' }}>${totalBruto.toFixed(2)}</p>
          </div>
        </div>
        <p style={{ fontSize:11, color:'rgba(255,255,255,0.4)', marginTop:8 }}>
          El cliente paga directamente en tu mostrador. Este total es tuyo al 100%.
        </p>
      </div>

      {/* Desglose: impresión vs tienda — separado con claridad */}
      {totalBruto > 0 && (
        <div className="card">
          <p style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', marginBottom:10 }}>DE DÓNDE VIENE TU EFECTIVO</p>
          <div style={{ display:'flex', gap:10 }}>
            <div style={{ flex:1, background:'var(--bg)', borderRadius:'var(--radius-md)', padding:'12px 14px' }}>
              <div style={{ display:'flex', alignItems:'center', gap:6, marginBottom:4 }}>
                <i className="ti ti-printer" style={{ fontSize:14, color:'var(--text-secondary)' }} />
                <span style={{ fontSize:11, fontWeight:700, color:'var(--text-secondary)' }}>Impresión</span>
              </div>
              <p style={{ fontSize:20, fontWeight:900 }}>${totalImpresion.toFixed(2)}</p>
              <p style={{ fontSize:11, color:'var(--text-muted)' }}>{totalBruto > 0 ? Math.round(totalImpresion / totalBruto * 100) : 0}% del total</p>
            </div>
            <div style={{ flex:1, background:'var(--accent-light)', borderRadius:'var(--radius-md)', padding:'12px 14px' }}>
              <div style={{ display:'flex', alignItems:'center', gap:6, marginBottom:4 }}>
                <i className="ti ti-shopping-bag" style={{ fontSize:14, color:'#16803C' }} />
                <span style={{ fontSize:11, fontWeight:700, color:'#16803C' }}>Tienda</span>
              </div>
              <p style={{ fontSize:20, fontWeight:900, color:'#16803C' }}>${totalTienda.toFixed(2)}</p>
              <p style={{ fontSize:11, color:'#3F6B2A' }}>{totalBruto > 0 ? Math.round(totalTienda / totalBruto * 100) : 0}% del total</p>
            </div>
          </div>
        </div>
      )}

      {/* Un solo gráfico — impresión vs tienda por día, últimos 14 días con datos */}
      {Recharts && dailySeries.length > 1 && (
        <div className="card">
          <p style={{ fontSize:13, fontWeight:800, marginBottom:10 }}>Tendencia diaria</p>
          <Recharts.ResponsiveContainer width="100%" height={180}>
            <Recharts.BarChart data={dailySeries} margin={{ top:4, right:4, left:-24, bottom:0 }}>
              <Recharts.CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-light)" />
              <Recharts.XAxis dataKey="day" tick={{ fontSize:10 }} axisLine={false} tickLine={false} />
              <Recharts.YAxis tick={{ fontSize:10 }} axisLine={false} tickLine={false} />
              <Recharts.Tooltip
                formatter={(value, name) => [`$${Number(value).toFixed(2)}`, name]}
                contentStyle={{ fontSize:12, borderRadius:8, border:'1px solid var(--border)' }}
              />
              <Recharts.Bar dataKey="Impresión" stackId="a" fill="#9CA3AF" radius={[0,0,0,0]} />
              <Recharts.Bar dataKey="Tienda" stackId="a" fill="#8BC53F" radius={[4,4,0,0]} />
            </Recharts.BarChart>
          </Recharts.ResponsiveContainer>
        </div>
      )}

      {/* Top productos — mismo patrón que "Top Posts" en redes sociales */}
      {topProducts.length > 0 && (
        <div className="card">
          <p style={{ fontSize:13, fontWeight:800, marginBottom:12 }}>
            <i className="ti ti-trophy" style={{ fontSize:14, verticalAlign:-2, marginRight:4 }} /> Tus productos más vendidos
          </p>
          <div style={{ display:'flex', flexDirection:'column', gap:12 }}>
            {topProducts.map((p, i) => (
              <div key={p.name}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'baseline', marginBottom:4 }}>
                  <span style={{ fontSize:13, fontWeight:700 }}>
                    <span style={{ color:'var(--text-muted)', fontWeight:900, marginRight:6 }}>#{i + 1}</span>
                    {p.name}
                  </span>
                  <span style={{ fontSize:12, color:'var(--text-secondary)' }}>
                    {p.units} vendido{p.units !== 1 ? 's' : ''} · <strong style={{ color:'var(--text-primary)' }}>${p.revenue.toFixed(2)}</strong>
                  </span>
                </div>
                <div style={{ height:6, borderRadius:3, background:'var(--border-light)' }}>
                  <div style={{ height:'100%', width:`${(p.revenue / maxProductRevenue) * 100}%`, background:'var(--accent)', borderRadius:3 }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Lista de pedidos entregados */}
      <p style={{ fontSize:13, fontWeight:700, color:'var(--text-secondary)' }}>
        Detalle de pedidos
      </p>

      {loading ? (
        <div className="card" style={{ textAlign:'center', padding:24 }}>
          <p style={{ color:'var(--text-muted)', fontSize:14 }}>Cargando...</p>
        </div>
      ) : orders.length === 0 ? (
        <div className="card" style={{ textAlign:'center', padding:32 }}>
          <i className="ti ti-cash" style={{ fontSize:40, color:'var(--text-muted)', display:'block', marginBottom:12 }} />
          <p style={{ color:'var(--text-muted)', fontSize:14 }}>No hay pedidos entregados en este periodo</p>
        </div>
      ) : orders.map(o => (
        <div key={o.id} className="card" style={{ padding:'12px 14px' }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:6 }}>
            <div>
              <p style={{ fontSize:13, fontWeight:700 }}>{o.user_name ?? 'Cliente'}</p>
              <p style={{ fontSize:11, color:'var(--text-muted)' }}>
                {fmtDate(o.delivered_at)} · {fmtTime(o.delivered_at)}
              </p>
            </div>
            <div style={{ textAlign:'right' }}>
              <p style={{ fontSize:15, fontWeight:900, color:'var(--green)' }}>${((o.estimated_cost ?? 0) + (o.store_total ?? 0)).toFixed(2)}</p>
              <p style={{ fontSize:10, color:'var(--text-muted)' }}>{o.store_total > 0 ? 'incluye tienda' : '1 crédito cobrado al cliente (no a ti)'}</p>
            </div>
          </div>
          <div style={{ display:'flex', gap:6, flexWrap:'wrap', marginBottom: o.store_items?.length > 0 ? 8 : 0 }}>
            <Chip icon="ti-file-text" label={`${o.file_count} hoja${o.file_count > 1 ? 's' : ''}`} />
            <Chip icon="ti-copy" label={`${o.copies} copia${o.copies > 1 ? 's' : ''}`} />
            <Chip icon={o.color_mode === 'color' ? 'ti-palette' : 'ti-file-text'} label={o.color_mode === 'color' ? 'Color' : 'B/N'} />
            <Chip label={`$${(o.estimated_cost ?? 0).toFixed(2)}`} bold />
          </div>

          {o.store_items?.length > 0 && (
            <div style={{ background:'var(--bg)', borderRadius:'var(--radius-sm)', padding:'6px 10px' }}>
              <p style={{ fontSize:10, fontWeight:700, color:'var(--text-secondary)', marginBottom:2 }}>
                <i className="ti ti-shopping-bag" style={{ fontSize:11, verticalAlign:-1 }} /> TIENDA VENDIDA
              </p>
              {o.store_items.map((it, i) => (
                <p key={i} style={{ fontSize:12, fontWeight:600 }}>
                  {it.quantity}× {it.name} <span style={{ color:'var(--text-muted)', fontWeight:400 }}>· ${(it.price * it.quantity).toFixed(2)}</span>
                </p>
              ))}
            </div>
          )}
        </div>
      ))}

    </div>
  )
}


// ============================================================
// TAB: PERFIL (papelería)
// ============================================================
function PrintshopProfileTab({ shop, session, onSupport, onTutorial, onReload }) {
  const initial = shop?.name?.[0]?.toUpperCase() ?? 'P'
  const [pushStatus, setPushStatus] = React.useState('idle')
  const [uploadingLogo, setUploadingLogo] = useState(false)
  const [logoError, setLogoError] = useState('')
  const logoInputRef = useRef(null)

  React.useEffect(() => {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      setPushStatus('unsupported'); return
    }
    if (Notification.permission === 'granted') setPushStatus('granted')
    else if (Notification.permission === 'denied') setPushStatus('denied')
  }, [])

  const activatePush = async () => {
    const { registerPush } = await import('../lib/push.js')
    setPushStatus('requesting')
    const result = await registerPush(session.user.id)
    if (result?.ok) setPushStatus('granted')
    else if (result?.reason === 'denied') setPushStatus('denied')
    else setPushStatus('idle')
  }

  // Reusa el bucket 'avatars' que ya existe (mismo patrón que la foto de
  // perfil personal) — el dueño de la papelería usa la misma cuenta, así
  // que las políticas RLS por carpeta {auth.uid()}/ ya lo permiten sin
  // tocar Storage. Se guarda como "logo.ext" (distinto de "avatar.ext")
  // para no chocar con la foto personal de la misma cuenta.
  const handleLogoChange = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (!file.type.startsWith('image/')) { setLogoError('Elige una imagen (JPG o PNG)'); return }
    if (file.size > 5 * 1024 * 1024) { setLogoError('La imagen debe pesar menos de 5MB'); return }

    setUploadingLogo(true)
    setLogoError('')
    const ext = file.name.split('.').pop() || 'jpg'
    const path = `${session.user.id}/logo.${ext}`

    const { error: uploadError } = await supabase.storage.from('avatars')
      .upload(path, file, { upsert: true, contentType: file.type })
    if (uploadError) { setLogoError('No se pudo subir el logo. Intenta de nuevo.'); setUploadingLogo(false); return }

    const { data: urlData } = supabase.storage.from('avatars').getPublicUrl(path)
    const freshUrl = `${urlData.publicUrl}?t=${Date.now()}` // cache-bust

    const { error: updateError } = await supabase.from('printshops')
      .update({ logo_url: freshUrl }).eq('id', shop.id)
    if (updateError) { setLogoError('El logo se subió pero no se pudo guardar. Intenta de nuevo.'); setUploadingLogo(false); return }

    setUploadingLogo(false)
    e.target.value = ''
    onReload()
  }

  const isIOSNotPWA = /iphone|ipad|ipod/i.test(navigator.userAgent) &&
    !window.matchMedia('(display-mode: standalone)').matches

  return (
    <div className="scroll-content">
      <div style={{ textAlign:'center', padding:'24px 0 8px' }}>
        <div style={{ position:'relative', width:72, height:72, margin:'0 auto 12px' }}>
          <div style={{
            width:72, height:72, borderRadius:'50%', overflow:'hidden', background:'var(--green)',
            display:'flex', alignItems:'center', justifyContent:'center', fontSize:28, fontWeight:900, color:'#fff',
          }}>
            {shop?.logo_url
              ? <img src={shop.logo_url} alt="Logo de tu papelería" style={{ width:'100%', height:'100%', objectFit:'cover' }} />
              : initial}
          </div>
          <button
            onClick={() => logoInputRef.current?.click()}
            disabled={uploadingLogo}
            aria-label="Cambiar logo de la papelería"
            style={{
              position:'absolute', bottom:-2, right:-2, width:26, height:26, borderRadius:'50%',
              background:'var(--accent)', border:'2.5px solid #fff',
              display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer',
            }}
          >
            <i className={`ti ${uploadingLogo ? 'ti-loader-2' : 'ti-camera'}`} style={{ fontSize:13, color:'#0A0A0A' }} />
          </button>
          <input ref={logoInputRef} type="file" accept="image/*" onChange={handleLogoChange} style={{ display:'none' }} />
        </div>
        {logoError && <p style={{ fontSize:11, color:'var(--red)', marginBottom:6 }}>{logoError}</p>}
        <p style={{ fontSize:18, fontWeight:800 }}>{shop?.name}</p>
        <p style={{ fontSize:13, color:'var(--text-secondary)' }}>Panel de papelería</p>
      </div>

      <ShopSubscriptionCard shop={shop} onReload={onReload} />

      <button className="btn-primary" onClick={onTutorial}>
        <i className="ti ti-help" style={{ fontSize:18 }} /> Ver tutorial
      </button>
      <button className="btn-primary" onClick={onSupport} style={{ marginTop:8 }}>
        <i className="ti ti-headset" style={{ fontSize:18 }} /> Soporte
      </button>
      <button className="btn-outline" onClick={() => { if (window.confirm('¿Seguro que quieres cerrar sesión?')) supabase.auth.signOut() }} style={{ marginTop:8 }}>
        <i className="ti ti-logout" style={{ fontSize:18 }} /> Cerrar sesión
      </button>
    </div>
  )
}

// Ayudante para invocar Edge Functions con el token del usuario actual
async function invokeShopFn(fnName, body) {
  const { data: { session: s } } = await supabase.auth.getSession()
  return supabase.functions.invoke(fnName, {
    body,
    headers: { Authorization: `Bearer ${s.access_token}` },
  })
}

// Banner (no bloqueante) durante el periodo de gracia — cuenta días
// restantes y ofrece suscribirse ya. Vive junto al banner de
// verificación KYC, arriba de las tabs.
function GracePeriodBanner({ shop, onReload }) {
  const [step, setStep] = useState('info') // 'info' | 'form'
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [cardSecret, setCardSecret] = useState(null)

  const daysLeft = shop.grace_period_ends_at
    ? Math.max(0, Math.ceil((new Date(shop.grace_period_ends_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
    : null

  const handleSubscribe = async () => {
    setError(''); setLoading(true)
    // Si ya pagó y solo faltaba sincronizar, no se crea otro cobro.
    if (await confirmSubscription()) { setLoading(false); onReload(); return }
    const { data, error: fnErr } = await invokeShopFn('create-shop-subscription', {})
    setLoading(false)
    if (fnErr || data?.error) { setError(data?.error ?? 'No se pudo iniciar la suscripción'); return }
    setCardSecret(data.client_secret)
    setStep('form')
  }

  if (step === 'form' && cardSecret) {
    return (
      <StripeCardForm
        clientSecret={cardSecret}
        amount={75}
        label="Suscripción mensual de tu papelería"
        onSuccess={async () => { await confirmSubscriptionWithRetry(); setStep('info'); setCardSecret(null); onReload() }}
        onCancel={() => { setStep('info'); setCardSecret(null) }}
      />
    )
  }

  return (
    <div style={{ background:'var(--accent-light)', border:'1px solid var(--accent)', borderRadius:'var(--radius-md)', padding:'12px 14px' }}>
      <p style={{ fontSize:13, fontWeight:800, color:'#14532D', marginBottom:4 }}>
        <i className="ti ti-gift" style={{ fontSize:14, verticalAlign:-1 }} /> {shop.is_founding ? 'Periodo de gracia · Papelería fundadora' : 'Periodo de gracia'}
      </p>
      <p style={{ fontSize:12, color:'#3F6B2A', marginBottom:10, lineHeight:1.5 }}>
        {daysLeft != null && daysLeft > 0
          ? `Te quedan ${daysLeft} día${daysLeft !== 1 ? 's' : ''} gratis. Después, $75/mes para seguir recibiendo pedidos.`
          : 'Tu periodo de gracia está por terminar. Suscríbete para no dejar de recibir pedidos.'}
      </p>
      {error && (
        <p style={{ fontSize:12, color:'var(--red)', marginBottom:8 }}>{error}</p>
      )}
      <button onClick={handleSubscribe} disabled={loading} style={{
        fontSize:12, fontWeight:700, padding:'8px 14px', borderRadius:'var(--radius-md)',
        border:'none', background:'#16803C', color:'#fff', cursor: loading ? 'default' : 'pointer',
      }}>
        {loading ? 'Un momento...' : 'Suscribirme ahora por $75/mes'}
      </button>
    </div>
  )
}

// Bloqueo total (excepto Soporte) cuando la gracia venció sin
// suscripción. No borra información — solo deja de recibir pedidos
// hasta pagar.
function ShopBlockedScreen({ shop, onReload, onSupport }) {
  // Si iOS descarga la página al salir a copiar la tarjeta, el formulario
  // en curso se restaura desde sessionStorage (mismo patrón que Saldo).
  const saved = (() => { try { return JSON.parse(sessionStorage.getItem('pliego:shop_pending_payment') || 'null') } catch { return null } })()
  const [step, setStep] = useState(saved?.cardSecret ? 'form' : 'info') // 'info' | 'form'
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [cardSecret, setCardSecret] = useState(saved?.cardSecret ?? null)

  useEffect(() => {
    try {
      if (step === 'form' && cardSecret) sessionStorage.setItem('pliego:shop_pending_payment', JSON.stringify({ cardSecret }))
      else sessionStorage.removeItem('pliego:shop_pending_payment')
    } catch {}
  }, [step, cardSecret])

  // Al abrir la pantalla: si el cobro ya se hizo pero la cuenta no se
  // enteró (aviso de Stripe tardado o app reiniciada), se sincroniza sola.
  // También cuando el usuario VUELVE a la app (ej. después de salir a
  // copiar el número de su tarjeta) y mientras haya un pago por confirmar.
  const [notice, setNotice] = useState('')
  useEffect(() => {
    let alive = true
    const check = () => confirmSubscription().then(ok => { if (ok && alive) onReload() })
    check()
    const onVisible = () => { if (document.visibilityState === 'visible') check() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { alive = false; document.removeEventListener('visibilitychange', onVisible) }
  }, [])
  useEffect(() => {
    if (!notice) return
    const t = setInterval(() => { confirmSubscription().then(ok => { if (ok) onReload() }) }, 8000)
    return () => clearInterval(t)
  }, [notice])

  const handleSubscribe = async () => {
    setError(''); setLoading(true)
    // Antes de crear un cobro nuevo: ¿ya se había pagado? (evita cobrar doble)
    if (await confirmSubscription()) { setLoading(false); onReload(); return }
    const { data, error: fnErr } = await invokeShopFn('create-shop-subscription', {})
    setLoading(false)
    if (fnErr || data?.error) { setError(data?.error ?? 'No se pudo iniciar la suscripción'); return }
    setCardSecret(data.client_secret)
    setStep('form')
  }

  return (
    <div className="page" style={{ display:'flex', flexDirection:'column' }}>
      <div style={{ background:'var(--gradient-dark)', padding:'56px 20px 32px', textAlign:'center' }}>
        <div style={{
          width:64, height:64, borderRadius:18, background:'rgba(139,197,63,0.18)',
          display:'flex', alignItems:'center', justifyContent:'center', margin:'0 auto 16px',
        }}>
          <i className="ti ti-store" style={{ fontSize:30, color:'var(--accent)' }} />
        </div>
        <p style={{ fontSize:20, fontWeight:900, color:'#fff' }}>
          {shop.subscription_status === 'past_due' ? 'No pudimos cobrar tu mensualidad'
            : shop.subscription_status === 'canceled' ? 'Tu suscripción terminó'
            : 'Tu periodo de gracia terminó'}
        </p>
        <p style={{ fontSize:13, color:'rgba(255,255,255,0.6)', marginTop:6, maxWidth:280, marginLeft:'auto', marginRight:'auto' }}>
          {shop.name} dejó de recibir pedidos de Pliego
          {shop.subscription_status === 'past_due' ? ' hasta que el pago se complete'
            : shop.subscription_status === 'canceled' ? ' hasta que te vuelvas a suscribir' : ''}
        </p>
      </div>

      <div className="scroll-content" style={{ flex:1 }}>
        <div className="card">
          <p style={{ fontSize:14, fontWeight:800, marginBottom:10 }}>
            {shop.subscription_status === 'past_due' ? 'Paga para reactivarla'
              : shop.subscription_status === 'canceled' ? 'Vuelve a suscribirte para reactivarla' : 'Suscríbete para reactivarla'}
          </p>
          <p style={{ fontSize:13, color:'var(--text-secondary)', lineHeight:1.6 }}>
            $75/mes, sin comisión sobre lo que cobras — te quedas con el 100%
            de cada impresión que entregas en efectivo. Tu información,
            reseñas y configuración siguen guardadas tal cual las dejaste.
          </p>
        </div>

        {error && (
          <div style={{ background:'var(--red-light)', border:'1px solid #F09595', borderRadius:'var(--radius-md)', padding:'10px 14px' }}>
            <p style={{ fontSize:13, color:'var(--red)' }}>{error}</p>
          </div>
        )}

        {notice && (
          <div style={{ background:'var(--accent-light)', border:'1px solid var(--accent)', borderRadius:'var(--radius-md)', padding:'10px 14px' }}>
            <p style={{ fontSize:13, color:'#14532D' }}>{notice}</p>
          </div>
        )}

        {step === 'form' && cardSecret ? (
          <StripeCardForm
            clientSecret={cardSecret}
            amount={75}
            label="Suscripción mensual de tu papelería"
            onSuccess={async () => {
              const ok = await confirmSubscriptionWithRetry()
              try { sessionStorage.removeItem('pliego:shop_pending_payment') } catch {}
              if (ok) { onReload(); return }
              // Cobro hecho pero Stripe aún no lo marca como pagado: se
              // sigue revisando solo, sin pedirle que pague otra vez.
              setStep('info'); setCardSecret(null)
              setNotice('Recibimos tu pago y lo estamos confirmando. Esta pantalla se actualiza sola; no vuelvas a pagar.')
            }}
            onCancel={() => { setStep('info'); setCardSecret(null) }}
          />
        ) : (
          <button onClick={handleSubscribe} disabled={loading || !!notice} className="btn-primary">
            <i className="ti ti-credit-card" style={{ fontSize:18 }} />
            {loading ? 'Un momento...' : 'Suscribirme por $75/mes'}
          </button>
        )}

        <button onClick={onSupport} style={{
          width:'100%', background:'none', border:'none',
          color:'var(--text-muted)', fontSize:12, cursor:'pointer', padding:8,
        }}>
          Contactar a soporte
        </button>

        {/* Salida: la pantalla bloquea todo lo demás, así que siempre debe
            haber una forma de irse (p. ej. entrar con otra cuenta). */}
        <button onClick={() => { try { sessionStorage.removeItem('pliego:shop_pending_payment') } catch {}; supabase.auth.signOut() }} className="btn-outline">
          <i className="ti ti-logout" style={{ fontSize:18 }} /> Cerrar sesión · usar otra cuenta
        </button>
      </div>
    </div>
  )
}

// Estado de suscripción dentro de Perfil — una vez activa (o cancelada)
function ShopSubscriptionCard({ shop, onReload }) {
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')

  if (shop.subscription_status === 'gracia') return null // ya se muestra arriba en el banner

  // Estado especial, solo para papelerías exentas de pago para siempre
  // (ej. Happy Colors, la primera que confió en Pliego) — nunca ven un
  // precio ni un botón de cancelar que no aplicaría a su caso.
  if (shop.subscription_status === 'exento') return (
    <div className="card" style={{ marginBottom:16, background:'var(--green-light)', border:'1px solid var(--green)' }}>
      <div style={{ display:'flex', alignItems:'center', gap:10 }}>
        <div style={{ width:36, height:36, borderRadius:10, background:'#fff', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
          <i className="ti ti-award" style={{ fontSize:18, color:'var(--green)' }} />
        </div>
        <div>
          <p style={{ fontSize:13, fontWeight:800 }}>Papelería fundadora</p>
          <p style={{ fontSize:11, color:'var(--text-secondary)' }}>
            Nunca pagarás la suscripción — gracias por confiar en Pliego desde el inicio.
          </p>
        </div>
      </div>
    </div>
  )

  const handleCancel = async () => {
    if (!window.confirm('¿Seguro que quieres cancelar? Sigues recibiendo pedidos hasta el final de tu periodo ya pagado.')) return
    setCancelling(true); setError('')
    const { data, error: fnErr } = await invokeShopFn('cancel-shop-subscription', {})
    setCancelling(false)
    if (fnErr || data?.error) { setError(data?.error ?? 'No se pudo cancelar. Intenta de nuevo.'); return }
    onReload()
  }

  const fmtDate = iso => new Date(iso).toLocaleDateString('es-MX', { day:'numeric', month:'long', year:'numeric' })

  if (shop.subscription_status === 'active') return (
    <div className="card" style={{ marginBottom:16 }}>
      <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:10 }}>
        <div style={{ width:36, height:36, borderRadius:10, background:'var(--accent-light)', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
          <i className="ti ti-check" style={{ fontSize:18, color:'#16803C' }} />
        </div>
        <div>
          <p style={{ fontSize:13, fontWeight:800 }}>Suscripción activa</p>
          <p style={{ fontSize:11, color:'var(--text-secondary)' }}>
            $75/mes{shop.subscription_period_end ? ` · se renueva el ${fmtDate(shop.subscription_period_end)}` : ''}
          </p>
        </div>
      </div>
      {error && <p style={{ fontSize:12, color:'var(--red)', marginBottom:8 }}>{error}</p>}
      <button onClick={handleCancel} disabled={cancelling} className="btn-outline">
        {cancelling ? 'Cancelando...' : 'Cancelar suscripción'}
      </button>
    </div>
  )

  return null // 'canceled' / 'bloqueada' — el paywall se encarga cuando corresponda
}

function ConfigTab({ shop, session, services, onServicesChange, onSaved }) {
  const [name, setName] = useState(shop.name)
  const [hours, setHours] = useState(() => {
    const h = shop.hours ?? DEFAULT_HOURS
    // copia profunda para no mutar el prop
    const copy = {}
    DAY_KEYS.forEach(d => { copy[d] = (h[d] ?? []).map(p => ({ ...p })) })
    return copy
  })
  const [svcState, setSvcState] = useState(() => {
    const byType = {}
    services.forEach(s => { byType[s.service_type] = { enabled: s.enabled, price: s.price_per_sheet } })
    SERVICE_OPTIONS.forEach(opt => {
      if (!byType[opt.type]) byType[opt.type] = { enabled: false, price: opt.defaultPrice }
    })
    return byType
  })

  // Tipos personalizados (cualquier service_type que no sea de los 5 predefinidos)
  const [customServices, setCustomServices] = useState(() => deriveCustom(services))
  const [removedCustomIds, setRemovedCustomIds] = useState([])
  const [newCustomLabel, setNewCustomLabel] = useState('')
  const [newCustomPrice, setNewCustomPrice] = useState('')

  // No re-sincronizamos desde el prop services para evitar que el useEffect
  // sobreescriba el estado local después de guardar. Los ids se actualizan en save().

  const [saving, setSaving]     = useState(false)
  const [saved, setSaved]       = useState(false)
  const [deleteError, setDeleteError] = useState(false)
  const [locating, setLocating] = useState(false)
  const [locSaved, setLocSaved] = useState(false)
  const [locError, setLocError] = useState('')

  const updateLocation = () => {
    if (!navigator.geolocation) {
      alert('Tu navegador no soporta geolocalización.')
      return
    }
    setLocating(true)
    setLocSaved(false)
    setLocError('')
    navigator.geolocation.getCurrentPosition(
      async pos => {
        const { error: updErr } = await supabase.from('printshops').update({
          latitude:  pos.coords.latitude,
          longitude: pos.coords.longitude,
        }).eq('id', shop.id)
        setLocating(false)
        if (updErr) {
          console.error('Error al actualizar ubicación:', updErr)
          setLocError('No se pudo guardar la ubicación. Intenta de nuevo.')
          return
        }
        setLocSaved(true)
        setTimeout(() => setLocSaved(false), 3000)
      },
      (geoErr) => {
        // Antes esto se tragaba el error en silencio — el botón dejaba de
        // girar sin decir nada, se sentía como que "no hacía nada". Ahora
        // sí se muestra la causa real (permiso denegado, tardó demasiado, etc.)
        setLocating(false)
        console.error('Error de geolocalización:', geoErr)
        const messages = {
          1: 'Permiso de ubicación denegado. Revisa los ajustes de tu navegador/celular.',
          2: 'No se pudo determinar tu ubicación. Verifica tu señal GPS o conexión.',
          3: 'Se agotó el tiempo esperando tu ubicación. Intenta de nuevo.',
        }
        setLocError(messages[geoErr.code] || 'No se pudo obtener tu ubicación.')
      },
      { enableHighAccuracy: true, timeout: 10000 }
    )
  }

  const toggleService = (type) => {
    setSvcState(prev => ({ ...prev, [type]: { ...prev[type], enabled: !prev[type].enabled } }))
  }
  const setPrice = (type, price) => {
    setSvcState(prev => ({ ...prev, [type]: { ...prev[type], price } }))
  }

  const toggleCustomService = (idx) => {
    setCustomServices(prev => prev.map((s,i) => i===idx ? { ...s, enabled: !s.enabled } : s))
  }
  const setCustomPrice = (idx, price) => {
    setCustomServices(prev => prev.map((s,i) => i===idx ? { ...s, price } : s))
  }
  const updateCustomLabel = (idx, label) => {
    setCustomServices(prev => prev.map((s,i) => i===idx ? { ...s, label } : s))
  }
  const addCustomService = () => {
    if (!newCustomLabel.trim()) return
    setCustomServices(prev => [...prev, {
      id: null, service_type: `custom_${Date.now()}`, label: newCustomLabel.trim(),
      price: newCustomPrice || 0, enabled: true,
    }])
    setNewCustomLabel('')
    setNewCustomPrice('')
  }
  const removeCustomService = (idx) => {
    const item = customServices[idx]
    if (item.id) setRemovedCustomIds(prev => [...prev, item.id])
    setCustomServices(prev => prev.filter((_, i) => i !== idx))
  }

  const save = async () => {
    setSaving(true)
    setSaved(false)

    await supabase.from('printshops').update({
      name: name.trim(),
      hours,
    }).eq('id', shop.id)

    for (const opt of SERVICE_OPTIONS) {
      const s = svcState[opt.type]
      await supabase.from('printshop_services').upsert({
        printshop_id: shop.id,
        service_type: opt.type,
        price_per_sheet: Number(s.price) || 0,
        enabled: s.enabled,
      }, { onConflict: 'printshop_id,service_type' })
    }

    const updatedCustoms = [...customServices]
    for (let i = 0; i < updatedCustoms.length; i++) {
      const cs = updatedCustoms[i]
      if (cs.id) {
        await supabase.from('printshop_services').update({
          label: cs.label.trim(),
          price_per_sheet: Number(cs.price) || 0,
          enabled: cs.enabled,
        }).eq('id', cs.id)
      } else {
        const { data: inserted } = await supabase.from('printshop_services').insert({
          printshop_id: shop.id,
          service_type: cs.service_type,
          label: cs.label.trim(),
          price_per_sheet: Number(cs.price) || 0,
          enabled: cs.enabled,
        }).select().single()
        if (inserted) updatedCustoms[i] = { ...cs, id: inserted.id }
      }
    }
    setCustomServices(updatedCustoms)

    let deleteFailed = false
    for (const id of removedCustomIds) {
      const { error: delError } = await supabase.from('printshop_services').delete().eq('id', id)
      if (delError) {
        console.error('Error al eliminar tipo personalizado:', delError)
        deleteFailed = true
      }
    }
    setRemovedCustomIds(deleteFailed ? removedCustomIds : [])
    setDeleteError(deleteFailed)

    setSaving(false)
    setSaved(!deleteFailed)
    // Notificar al padre para que actualice su prop `services` desde DB
    // Esto garantiza que al remontar ConfigTab (cambio de tab), los datos sean correctos
    await onSaved()
  }

  return (
    <div className="scroll-content">
      <div className="card">
        <label style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', display:'block', marginBottom:6 }}>NOMBRE DEL NEGOCIO</label>
        <input type="text" value={name} onChange={e => setName(e.target.value)}
          style={{ width:'100%', marginBottom:14, padding:'12px 14px', border:'1.5px solid var(--border)', borderRadius:'var(--radius-md)' }} />

        <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
          <label style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', marginBottom:2 }}>HORARIOS</label>
          <HoursEditor hours={hours} onChange={setHours} />
        </div>
      </div>

      <div className="card">
        <p style={{ fontSize:14, fontWeight:800, marginBottom:4 }}>Tipos de impresión disponibles</p>
        <p style={{ fontSize:12, color:'var(--text-secondary)', marginBottom:12 }}>Selecciona y define el precio por hoja</p>

        <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
          {SERVICE_OPTIONS.map(opt => {
            const s = svcState[opt.type]
            return (
              <label key={opt.type} style={{
                display:'flex', alignItems:'center', gap:10,
                border:'1px solid var(--border)', borderRadius:'var(--radius-md)',
                padding:'10px 12px', cursor:'pointer',
                opacity: s.enabled ? 1 : 0.55,
              }}>
                <input type="checkbox" checked={s.enabled} onChange={() => toggleService(opt.type)} style={{ width:'auto' }} />
                <i className={`ti ${opt.icon}`} style={{ fontSize:18, color:'var(--text-secondary)' }} />
                <span style={{ flex:1, fontSize:14 }}>{opt.label}</span>
                <span style={{ fontSize:13, color:'var(--text-secondary)' }}>$</span>
                <input type="number" min="0" step="0.5" value={s.price} disabled={!s.enabled}
                  onChange={e => setPrice(opt.type, e.target.value)}
                  style={{ width:56, padding:'6px 8px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)' }} />
              </label>
            )
          })}

          {customServices.map((s, idx) => (
            <div key={s.id ?? `new-${idx}`} style={{
              display:'flex', alignItems:'center', gap:10,
              border:'1px solid var(--border)', borderRadius:'var(--radius-md)',
              padding:'10px 12px', opacity: s.enabled ? 1 : 0.55,
            }}>
              <input type="checkbox" checked={s.enabled} onChange={() => toggleCustomService(idx)} style={{ width:'auto' }} />
              <i className="ti ti-file" style={{ fontSize:18, color:'var(--text-secondary)' }} />
              <input type="text" value={s.label} onChange={e => updateCustomLabel(idx, e.target.value)}
                placeholder="Nombre del tipo"
                style={{ flex:1, fontSize:16, border:'none', background:'transparent', padding:0, color:'var(--text-primary)' }} />
              <span style={{ fontSize:13, color:'var(--text-secondary)' }}>$</span>
              <input type="number" min="0" step="0.5"
                value={s.price === 0 || s.price === '0' || s.price === '' ? '' : s.price}
                placeholder="0"
                disabled={!s.enabled}
                onChange={e => setCustomPrice(idx, e.target.value)}
                style={{ width:56, padding:'6px 8px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)' }} />
              <button onClick={() => removeCustomService(idx)} aria-label="Eliminar tipo" style={{
                width:24, height:24, borderRadius:'50%', border:'none', background:'var(--red-light)',
                color:'var(--red)', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', flexShrink:0,
              }}>
                <i className="ti ti-x" style={{ fontSize:13 }} />
              </button>
            </div>
          ))}
        </div>

        {/* Agregar tipo personalizado */}
        <div style={{ display:'flex', gap:8, marginTop:12, alignItems:'center' }}>
          <input type="text" placeholder="Ej. Cartulina, Adhesivo..." value={newCustomLabel}
            onChange={e => setNewCustomLabel(e.target.value)}
            style={{ flex:1, padding:'8px 10px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)', fontSize:16 }} />
          <span style={{ fontSize:13, color:'var(--text-secondary)' }}>$</span>
          <input type="number" min="0" step="0.5" placeholder="0" value={newCustomPrice}
            onChange={e => setNewCustomPrice(e.target.value)}
            style={{ width:56, padding:'8px 10px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)', fontSize:16 }} />
          <button onClick={addCustomService} disabled={!newCustomLabel.trim()} aria-label="Agregar tipo" style={{
            width:32, height:32, borderRadius:'var(--radius-sm)', border:'none', flexShrink:0,
            background: newCustomLabel.trim() ? 'var(--green)' : 'var(--border)',
            color:'#fff', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer',
          }}>
            <i className="ti ti-plus" style={{ fontSize:16 }} />
          </button>
        </div>
        <p style={{ fontSize:11, color:'var(--text-muted)', marginTop:6 }}>
          Agrega aquí otros tipos de hoja que manejes (cartulina, adhesivo, fotográfico, etc.) con su precio por hoja.
        </p>
      </div>

      {/* Tienda */}
      <StoreProductsCard shopId={shop.id} />
      <ShopDeliveryCard shop={shop} session={session} />

      {/* Ubicación */}
      <div className="card">
        <label style={{ fontSize:12, fontWeight:700, color:'var(--text-secondary)', display:'block', marginBottom:8 }}>
          UBICACIÓN DEL NEGOCIO
        </label>
        <p style={{ fontSize:12, color:'var(--text-muted)', marginBottom:10, lineHeight:1.5 }}>
          Toca estando dentro de tu local para mayor precisión.
        </p>
        <button
          onClick={updateLocation}
          disabled={locating}
          className={locSaved ? 'btn-outline' : 'btn-primary'}
        >
          <i className={`ti ${locSaved ? 'ti-circle-check' : 'ti-current-location'}`} style={{ fontSize:16 }} />
          {locating ? 'Obteniendo ubicación...' : locSaved ? '✓ Ubicación actualizada' : 'Actualizar ubicación'}
        </button>
        {locError && (
          <p style={{ fontSize:12, color:'var(--red)', marginTop:8, textAlign:'center' }}>{locError}</p>
        )}
      </div>

      {deleteError && (
        <p style={{ fontSize:12, color:'var(--red)', textAlign:'center' }}>
          Algunos tipos que intentaste eliminar no se pudieron borrar. Intenta guardar de nuevo o contacta a soporte.
        </p>
      )}

      <button onClick={save} disabled={saving} className="btn-primary">
        <i className="ti ti-check" style={{ fontSize:16 }} />
        {saving ? 'Guardando...' : saved ? 'Guardado ✓' : 'Guardar configuración'}
      </button>
    </div>
  )
}

// ============================================================
// Tienda — productos adicionales de la papelería (Pliego Store)
// Cada producto se guarda al toque (no espera al botón "Guardar
// configuración" general) porque implica subir una imagen a Storage,
// más parecido a KYC que a los campos de texto de arriba.
// ============================================================
function StoreProductsCard({ shopId }) {
  const [products, setProducts] = useState([])
  const [loading, setLoading]   = useState(true)
  const [adding, setAdding]     = useState(false)
  const [newName, setNewName]   = useState('')
  const [newPrice, setNewPrice] = useState('')
  const [newImageFile, setNewImageFile] = useState(null)
  const [newImagePreview, setNewImagePreview] = useState(null)
  const [saving, setSaving]     = useState(false)
  const [imageError, setImageError] = useState('')
  const fileInputRef = useRef(null)

  const load = async () => {
    setLoading(true)
    const { data } = await supabase.from('printshop_products')
      .select('*').eq('printshop_id', shopId).order('sort_order').order('created_at')
    setProducts(data ?? [])
    setLoading(false)
  }

  useEffect(() => { load() }, [shopId])

  const handleImagePick = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setNewImageFile(file)
    setNewImagePreview(URL.createObjectURL(file))
    setImageError('')
  }

  const resetForm = () => {
    setAdding(false); setNewName(''); setNewPrice('')
    setNewImageFile(null); setNewImagePreview(null); setImageError('')
  }

  const addProduct = async () => {
    if (!newName.trim()) return
    setSaving(true)
    setImageError('')
    let imageUrl = null
    if (newImageFile) {
      const ext = newImageFile.name.split('.').pop()
      const path = `${shopId}/${Date.now()}.${ext}`
      const { error: upErr } = await supabase.storage.from('store-products').upload(path, newImageFile, { contentType: newImageFile.type })
      if (upErr) {
        // Antes esto fallaba en silencio — el producto se creaba sin
        // imagen y nadie se enteraba de por qué. Ahora se avisa y se
        // detiene, para no crear un producto a medias sin que el
        // dueño lo sepa.
        console.error('Error al subir imagen de producto:', upErr)
        setImageError(`No se pudo subir la imagen: ${upErr.message || 'error desconocido'}`)
        setSaving(false)
        return
      }
      const { data: pub } = supabase.storage.from('store-products').getPublicUrl(path)
      imageUrl = pub.publicUrl
    }
    await supabase.from('printshop_products').insert({
      printshop_id: shopId, name: newName.trim(), price: Number(newPrice) || 0, image_url: imageUrl,
    })
    resetForm()
    setSaving(false)
    load()
  }

  const toggleEnabled = async (product) => {
    setProducts(prev => prev.map(p => p.id === product.id ? { ...p, enabled: !p.enabled } : p))
    await supabase.from('printshop_products').update({ enabled: !product.enabled }).eq('id', product.id)
  }

  const removeProduct = async (product) => {
    if (!window.confirm(`¿Eliminar "${product.name}" de tu tienda?`)) return
    setProducts(prev => prev.filter(p => p.id !== product.id))
    await supabase.from('printshop_products').delete().eq('id', product.id)
  }

  // Cambiar la imagen de un producto YA CREADO — antes no había forma de
  // hacerlo, solo al crearlo. También es la única manera de arreglar
  // productos que quedaron con la imagen mal guardada (sin contentType
  // correcto, antes del fix) — hay que volver a subirla.
  const editImageProductId = useRef(null)
  const editImageInputRef = useRef(null)
  const [updatingImage, setUpdatingImage] = useState(null) // id del producto mientras sube

  const startEditImage = (productId) => {
    console.log('[Pliego][editImage] startEditImage llamado con productId:', productId)
    editImageProductId.current = productId
    editImageInputRef.current?.click()
    console.log('[Pliego][editImage] click() disparado sobre el input, ref existe:', !!editImageInputRef.current)
  }

  const handleEditImageChange = async (e) => {
    console.log('[Pliego][editImage] handleEditImageChange disparado')
    const file = e.target.files?.[0]
    const productId = editImageProductId.current
    console.log('[Pliego][editImage] file:', file?.name, 'productId:', productId)
    if (!file || !productId) { console.log('[Pliego][editImage] se detuvo aquí: falta file o productId'); return }
    setUpdatingImage(productId)
    const ext = file.name.split('.').pop()
    const path = `${shopId}/${productId}-${Date.now()}.${ext}`
    console.log('[Pliego][editImage] subiendo a path:', path)
    const { error: upErr } = await supabase.storage.from('store-products')
      .upload(path, file, { contentType: file.type })
    console.log('[Pliego][editImage] resultado de upload, error:', upErr)
    if (upErr) {
      console.error('Error al actualizar imagen de producto:', upErr)
      setUpdatingImage(null)
      e.target.value = ''
      return
    }
    const { data: pub } = supabase.storage.from('store-products').getPublicUrl(path)
    const freshUrl = `${pub.publicUrl}?t=${Date.now()}` // cache-bust, mismo patrón que el logo
    console.log('[Pliego][editImage] URL final:', freshUrl)
    setProducts(prev => prev.map(p => p.id === productId ? { ...p, image_url: freshUrl } : p))
    await supabase.from('printshop_products').update({ image_url: freshUrl }).eq('id', productId)
    setUpdatingImage(null)
    e.target.value = ''
  }

  return (
    <div className="card">
      <p style={{ fontSize:14, fontWeight:800, marginBottom:4 }}>
        <i className="ti ti-shopping-bag" style={{ fontSize:16, verticalAlign:-2, marginRight:4 }} /> Tienda
      </p>
      <p style={{ fontSize:12, color:'var(--text-secondary)', marginBottom:12, lineHeight:1.5 }}>
        Agrega productos que vendas además de imprimir — café, snacks, artículos de oficina. Tus clientes los ven al elegir tu negocio y pueden pedirlos con anticipación para que estén listos cuando lleguen.
      </p>

      {loading ? (
        <p style={{ fontSize:12, color:'var(--text-muted)' }}>Cargando...</p>
      ) : products.length > 0 && (
        <div style={{ display:'flex', flexDirection:'column', gap:10, marginBottom:12 }}>
          {products.map(p => (
            <div key={p.id} style={{ display:'flex', alignItems:'center', gap:10, opacity: p.enabled ? 1 : 0.5 }}>
              <button
                onClick={() => startEditImage(p.id)}
                aria-label="Cambiar foto del producto"
                style={{
                  position:'relative', width:44, height:44, borderRadius:10, background:'var(--bg)', flexShrink:0,
                  overflow:'hidden', display:'flex', alignItems:'center', justifyContent:'center',
                  border:'none', padding:0, cursor:'pointer',
                }}
              >
                {p.image_url
                  ? <img src={p.image_url} alt={p.name} style={{ width:'100%', height:'100%', objectFit:'cover' }} />
                  : <i className="ti ti-photo" style={{ fontSize:18, color:'var(--text-muted)' }} />}
                <div style={{
                  position:'absolute', inset:0, background:'rgba(0,0,0,0.35)',
                  display:'flex', alignItems:'center', justifyContent:'center',
                }}>
                  <i className={`ti ${updatingImage === p.id ? 'ti-loader-2' : 'ti-camera'}`} style={{ fontSize:15, color:'#fff' }} />
                </div>
              </button>
              <div style={{ flex:1, minWidth:0 }}>
                <p style={{ fontSize:13, fontWeight:700, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{p.name}</p>
                <p style={{ fontSize:12, color:'var(--text-secondary)' }}>${Number(p.price).toFixed(2)}</p>
              </div>
              <button onClick={() => toggleEnabled(p)} style={{ fontSize:11, fontWeight:700, background:'none', border:'none', color: p.enabled ? 'var(--text-muted)' : '#16803C', cursor:'pointer', flexShrink:0 }}>
                {p.enabled ? 'Ocultar' : 'Mostrar'}
              </button>
              <button onClick={() => removeProduct(p)} aria-label="Eliminar producto" style={{
                width:24, height:24, borderRadius:'50%', border:'none', background:'var(--red-light)',
                color:'var(--red)', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', flexShrink:0,
              }}>
                <i className="ti ti-x" style={{ fontSize:12 }} />
              </button>
            </div>
          ))}
        </div>
      )}

      <input
        ref={editImageInputRef}
        type="file"
        accept="image/*"
        onChange={handleEditImageChange}
        style={{ display:'none' }}
      />

      {adding ? (
        <div style={{ border:'1px solid var(--border)', borderRadius:'var(--radius-md)', padding:12 }}>
          <button onClick={() => fileInputRef.current?.click()} style={{
            width:64, height:64, borderRadius:12, border:'1.5px dashed var(--border)', background:'var(--bg)',
            display:'flex', alignItems:'center', justifyContent:'center', marginBottom:10, overflow:'hidden', cursor:'pointer', padding:0,
          }}>
            {newImagePreview
              ? <img src={newImagePreview} alt="" style={{ width:'100%', height:'100%', objectFit:'cover' }} />
              : <i className="ti ti-camera-plus" style={{ fontSize:20, color:'var(--text-muted)' }} />}
          </button>
          <input ref={fileInputRef} type="file" accept="image/*" onChange={handleImagePick} style={{ display:'none' }} />
          {imageError && (
            <p style={{ fontSize:11, color:'var(--red)', marginBottom:8 }}>{imageError}</p>
          )}
          <input type="text" placeholder="Nombre del producto" value={newName} onChange={e => setNewName(e.target.value)}
            style={{ width:'100%', padding:'8px 10px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)', fontSize:16, marginBottom:8 }} />
          <div style={{ display:'flex', alignItems:'center', gap:8 }}>
            <span style={{ fontSize:13, color:'var(--text-secondary)' }}>$</span>
            <input type="number" min="0" step="0.5" placeholder="0" value={newPrice} onChange={e => setNewPrice(e.target.value)}
              style={{ flex:1, padding:'8px 10px', border:'1px solid var(--border)', borderRadius:'var(--radius-sm)', fontSize:16 }} />
          </div>
          <div style={{ display:'flex', gap:8, marginTop:10 }}>
            <button onClick={resetForm} style={{ flex:1, padding:8, borderRadius:'var(--radius-sm)', border:'1px solid var(--border)', background:'#fff', fontSize:12, fontWeight:700, cursor:'pointer' }}>
              Cancelar
            </button>
            <button onClick={addProduct} disabled={!newName.trim() || saving} style={{
              flex:1, padding:8, borderRadius:'var(--radius-sm)', border:'none',
              background: newName.trim() ? 'var(--green)' : 'var(--border)', color:'#fff', fontSize:12, fontWeight:700, cursor:'pointer',
            }}>
              {saving ? 'Guardando...' : 'Agregar'}
            </button>
          </div>
        </div>
      ) : (
        <button onClick={() => setAdding(true)} style={{
          width:'100%', padding:10, borderRadius:'var(--radius-md)', border:'1.5px dashed var(--border)',
          background:'none', color:'var(--text-secondary)', fontSize:13, fontWeight:700, cursor:'pointer',
        }}>
          <i className="ti ti-plus" style={{ fontSize:14, verticalAlign:-2 }} /> Agregar producto
        </button>
      )}
    </div>
  )
}

// ============================================================
// Componentes auxiliares
// ============================================================
function SummaryCard({ label, value, highlight }) {
  return (
    <div className="card" style={{ flex:1, textAlign:'center', padding:12, background: highlight ? 'var(--green-light)' : '#fff' }}>
      <p style={{ fontSize:11, color:'var(--text-secondary)', marginBottom:2 }}>{label}</p>
      <p style={{ fontSize:20, fontWeight:900 }}>{value}</p>
    </div>
  )
}

function Chip({ icon, label, bold }) {
  return (
    <span style={{
      display:'flex', alignItems:'center', gap:4, fontSize:12,
      background:'var(--bg)', color:'var(--text-secondary)',
      padding:'3px 8px', borderRadius:'var(--radius-full)',
      border:'1px solid var(--border-light)',
      fontWeight: bold ? 700 : 400,
    }}>
      {icon && <i className={`ti ${icon}`} style={{ fontSize:13 }} />}
      {label}
    </span>
  )
}

// Formato compacto de horarios: por default agrupa "Lunes a viernes" y
// "Sábado y domingo" en 2 líneas (en vez de 7 cajas con borde completo),
// que es el caso más común para una papelería pequeña. Si el horario ya
// guardado tiene días distintos entre sí, arranca en modo "personalizar"
// para no ocultar esa diferencia real. El dueño puede cambiar de modo
// cuando quiera con el enlace de abajo — nunca se pierde información,
// solo cambia cómo se edita.
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri']
const WEEKEND  = ['sat', 'sun']

function HoursEditor({ hours, onChange }) {
  const periodsEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const groupIsUniform = (days) => days.every(d => periodsEqual(hours[d], hours[days[0]]))
  const startsUniform = groupIsUniform(WEEKDAYS) && groupIsUniform(WEEKEND)

  const [grouped, setGrouped] = useState(startsUniform)

  const applyToGroup = (days, periods) => {
    const next = { ...hours }
    days.forEach(d => { next[d] = periods.map(p => ({ ...p })) })
    onChange(next)
  }

  if (grouped) {
    return (
      <div style={{ display:'flex', flexDirection:'column' }}>
        <CompactDayRow label="Lunes a viernes" periods={hours.mon} onChange={p => applyToGroup(WEEKDAYS, p)} />
        <CompactDayRow label="Sábado y domingo" periods={hours.sat} onChange={p => applyToGroup(WEEKEND, p)} />
        <button onClick={() => setGrouped(false)} style={{
          alignSelf:'flex-start', background:'none', border:'none', marginTop:6,
          color:'var(--text-secondary)', fontSize:11.5, fontWeight:700, cursor:'pointer', padding:0, textDecoration:'underline',
        }}>
          Personalizar cada día
        </button>
      </div>
    )
  }

  return (
    <div style={{ display:'flex', flexDirection:'column' }}>
      {DAY_KEYS.map(day => (
        <CompactDayRow
          key={day}
          label={DAY_LABELS[day]}
          periods={hours[day]}
          onChange={periods => onChange({ ...hours, [day]: periods })}
        />
      ))}
      <button onClick={() => setGrouped(true)} style={{
        alignSelf:'flex-start', background:'none', border:'none', marginTop:6,
        color:'var(--text-secondary)', fontSize:11.5, fontWeight:700, cursor:'pointer', padding:0, textDecoration:'underline',
      }}>
        Usar el mismo horario entre semana / fin de semana
      </button>
    </div>
  )
}

// Una línea por día/grupo (separador delgado, sin caja con borde
// completo) — el segundo turno solo aparece si existe o se está
// agregando, para no ocupar espacio de más en el caso común (1 turno).
function CompactDayRow({ label, periods, onChange }) {
  const closed = periods.length === 0
  const toggleClosed = () => onChange(closed ? [{ open:'09:00', close:'21:00' }] : [])
  const updatePeriod = (idx, key, value) => onChange(periods.map((p, i) => i === idx ? { ...p, [key]: value } : p))
  const addPeriod = () => onChange([...periods, { open:'16:00', close:'20:00' }])
  const removePeriod = (idx) => onChange(periods.filter((_, i) => i !== idx))

  const timeInputStyle = { flex:1, padding:'6px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:16, minWidth:0 }
  const removeBtnStyle = { width:24, height:24, borderRadius:'50%', border:'none', background:'var(--red-light)', color:'var(--red)', flexShrink:0, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }

  return (
    <div style={{ padding:'7px 0', borderBottom:'1px solid var(--border-light)' }}>
      <div style={{ display:'flex', alignItems:'center', gap:8 }}>
        <span style={{ fontSize:13, fontWeight:700, width:100, flexShrink:0 }}>{label}</span>
        {closed ? (
          <button onClick={toggleClosed} style={{ flex:1, textAlign:'left', background:'none', border:'none', color:'var(--text-muted)', fontSize:12.5, cursor:'pointer', padding:0 }}>
            Cerrado — toca para abrir
          </button>
        ) : (
          <>
            <input type="time" value={periods[0].open} onChange={e => updatePeriod(0, 'open', e.target.value)} style={timeInputStyle} />
            <span style={{ fontSize:11, color:'var(--text-muted)' }}>–</span>
            <input type="time" value={periods[0].close} onChange={e => updatePeriod(0, 'close', e.target.value)} style={timeInputStyle} />
            <button onClick={toggleClosed} aria-label="Cerrar este día" style={removeBtnStyle}>
              <i className="ti ti-x" style={{ fontSize:11 }} />
            </button>
          </>
        )}
      </div>

      {!closed && periods.length > 1 && (
        <div style={{ display:'flex', alignItems:'center', gap:8, marginTop:4, paddingLeft:108 }}>
          <input type="time" value={periods[1].open} onChange={e => updatePeriod(1, 'open', e.target.value)} style={timeInputStyle} />
          <span style={{ fontSize:11, color:'var(--text-muted)' }}>–</span>
          <input type="time" value={periods[1].close} onChange={e => updatePeriod(1, 'close', e.target.value)} style={timeInputStyle} />
          <button onClick={() => removePeriod(1)} style={removeBtnStyle}>
            <i className="ti ti-x" style={{ fontSize:11 }} />
          </button>
        </div>
      )}

      {!closed && periods.length < 2 && (
        <button onClick={addPeriod} style={{
          marginTop:4, marginLeft:108, background:'none', border:'none',
          color:'var(--green)', fontSize:11.5, fontWeight:700, cursor:'pointer', padding:0,
        }}>
          <i className="ti ti-plus" style={{ fontSize:11, verticalAlign:-1 }} /> Agregar turno
        </button>
      )}
    </div>
  )
}


function ToggleSwitch({ checked, onChange, disabled }) {
  return (
    <label style={{ position:'relative', display:'inline-block', width:44, height:24, cursor: disabled ? 'default' : 'pointer' }}>
      <input type="checkbox" checked={checked} onChange={onChange} disabled={disabled}
        style={{ opacity:0, width:0, height:0 }} />
      <span style={{
        position:'absolute', inset:0, borderRadius:12,
        background: checked ? 'var(--accent)' : '#D9D9D6',
        transition:'0.2s',
      }}>
        <span style={{
          position:'absolute', top:3, left: checked ? 23 : 3,
          width:18, height:18, borderRadius:'50%',
          background:'#fff', transition:'0.2s',
        }} />
      </span>
    </label>
  )
}








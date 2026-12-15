-- Pliego · Migración ENTREGAS v1 — PARTE 2: núcleo de pago seguro  (BORRADOR — NO APLICAR AÚN)
-- Redactado el 12-dic-2026. Requiere la PARTE 1 (supabase_migration_delivery_v1.sql) ya aplicada.
-- Probado primero en un Postgres 16 local de simulación (ver pruebas en el reporte); NO en producción.
--
-- QUÉ HACE (y solo esto):
--  A. Seguro en la base de datos: un pedido con fulfillment='delivery' SOLO puede nacer dentro de la
--     función create_delivery_order_from_checkout (ni el cliente, ni siquiera el servidor con
--     service_role por error de código). Cualquier otro intento falla con "entrega_no_autorizada".
--  B. Columnas de habilitación para entregas en printshop_payment_accounts (tabla NUEVA de la parte 1).
--  C. confirm_delivery_checkout(): recibe los hechos que el servidor YA verificó con Stripe, los compara
--     otra vez contra el checkout guardado, y en UNA transacción crea pedido + entrega. Idempotente.
--  D. mark_delivery_checkout_refunded(): cierra el ciclo cuando se devuelve el dinero.
--  E. ÚNICO cambio a algo existente: update_order_status() — idéntica a la versión VIVA (comparada el
--     12-dic-2026 con producción) más UNA condición: la papelería no puede marcar "entregado" un pedido
--     de entrega (solo el repartidor/servidor cierra entregas). Si se prefiere no tocarla, omitir el
--     bloque E y la protección se hará en la pantalla (menos segura).
-- Principio: nada de lo existente cambia para pedidos 'pickup'.

begin;

-- ── A. Seguro: solo la función de confirmación puede crear/cambiar pedidos de entrega ─────────────
create or replace function public.guard_delivery_orders()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.fulfillment = 'delivery' then
      if not (current_user = 'postgres'
              and coalesce(current_setting('pliego.delivery_order_id', true), '') = new.id::text) then
        raise exception 'entrega_no_autorizada' using errcode = '42501';
      end if;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.fulfillment is distinct from old.fulfillment and current_user <> 'postgres' then
      raise exception 'entrega_no_autorizada' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_delivery_orders on public.orders;
create trigger trg_guard_delivery_orders
  before insert or update of fulfillment on public.orders
  for each row execute function public.guard_delivery_orders();

-- ── B. Habilitación para entregas (la decide el admin; el interruptor diario lo mueve la papelería) ─
alter table public.printshop_payment_accounts
  add column if not exists delivery_approved boolean not null default false,   -- lo habilita el admin
  add column if not exists accepting_today   boolean not null default false;   -- "Recibir entregas hoy"

-- Elegibilidad para ENTREGAS. La usan: creación de checkout (además exige accepting_today) y la
-- confirmación de pago (NO exige accepting_today: ya se cobró).
create or replace function public.delivery_shop_eligible(p_printshop_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.printshops p
    join public.printshop_payment_accounts a on a.printshop_id = p.id
    where p.id = p_printshop_id
      and p.verification_status = 'approved'
      and a.delivery_approved
      and a.charges_enabled
      and a.stripe_account_id is not null
  );
$$;
revoke execute on function public.delivery_shop_eligible(uuid) from public, anon, authenticated;
grant  execute on function public.delivery_shop_eligible(uuid) to service_role;

-- ── C. Crear pedido + entrega desde un checkout PAGADO (interna; todo o nada) ─────────────────────
create or replace function public.create_delivery_order_from_checkout(p_checkout_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c        public.delivery_checkouts%rowtype;
  a        public.delivery_addresses%rowtype;
  s        public.printshops%rowtype;
  d        jsonb;
  v_order  uuid := gen_random_uuid();
begin
  select * into c from public.delivery_checkouts where id = p_checkout_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'checkout_not_found');
  end if;
  if c.status = 'pedido_creado' then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', c.order_id);
  end if;
  if c.status <> 'pagado' then
    return jsonb_build_object('ok', false, 'reason', 'not_paid', 'status', c.status);
  end if;

  if not public.delivery_shop_eligible(c.printshop_id) then
    update public.delivery_checkouts
       set status = 'fallido', failure_reason = 'tienda_no_disponible', updated_at = now()
     where id = c.id;
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (c.id, 'checkout_failed', jsonb_build_object('reason', 'tienda_no_disponible'), 'system');
    return jsonb_build_object('ok', false, 'reason', 'tienda_no_disponible', 'needs_refund', true);
  end if;

  select * into a from public.delivery_addresses where id = c.address_id and user_id = c.user_id;
  if not found then
    update public.delivery_checkouts
       set status = 'fallido', failure_reason = 'direccion_no_valida', updated_at = now()
     where id = c.id;
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (c.id, 'checkout_failed', jsonb_build_object('reason', 'direccion_no_valida'), 'system');
    return jsonb_build_object('ok', false, 'reason', 'direccion_no_valida', 'needs_refund', true);
  end if;

  select * into s from public.printshops where id = c.printshop_id;
  d := c.draft;
  if coalesce(d->>'file_url', '') = '' then
    raise exception 'draft_incompleto: falta file_url';
  end if;

  -- Bandera de transacción: solo ESTA función puede crear pedidos de entrega (ver trigger A).
  perform set_config('pliego.delivery_order_id', v_order::text, true);

  insert into public.orders (
    id, user_id, printshop_id, file_url, file_name, file_count, copies,
    orientation, paper_size, color_mode, service_type, special_instructions,
    service_fee, estimated_cost, image_items, store_items, store_total, user_name,
    fulfillment
  ) values (
    v_order, c.user_id, c.printshop_id, d->>'file_url', d->>'file_name',
    coalesce((d->>'file_count')::int, 1), coalesce((d->>'copies')::int, 1),
    coalesce(d->>'orientation', 'vertical')::orientation,
    coalesce(d->>'paper_size', 'carta')::paper_size,
    coalesce(d->>'color_mode', 'bn')::color_mode,
    coalesce(d->>'service_type', 'bn_bond'),
    nullif(d->>'special_instructions', ''),
    0,                       -- los suscriptores no pagan la cuota por pedido
    c.print_amount,          -- SOLO impresión: así lo definió sendOrder.js
    d->'image_items', d->'store_items', coalesce((d->>'store_total')::numeric, 0),
    d->>'user_name',
    'delivery'
  );

  insert into public.deliveries (
    order_id, checkout_id, status, dropoff_address, dropoff_lat, dropoff_lng, pickup_lat, pickup_lng
  ) values (
    v_order, c.id, 'pagado',
    a.line1 || coalesce(' — ' || nullif(a.reference, ''), ''),
    a.latitude, a.longitude, s.latitude, s.longitude
  );

  update public.delivery_checkouts
     set status = 'pedido_creado', order_id = v_order, updated_at = now()
   where id = c.id;

  insert into public.delivery_events (checkout_id, type, payload, actor)
  values (c.id, 'order_created', jsonb_build_object('order_id', v_order), 'system');

  return jsonb_build_object('ok', true, 'order_id', v_order);
end;
$$;
revoke execute on function public.create_delivery_order_from_checkout(uuid) from public, anon, authenticated;
grant  execute on function public.create_delivery_order_from_checkout(uuid) to service_role;

-- ── C2. Confirmación de pago: compara lo que Stripe dijo con lo que Pliego cobró ───────────────────
-- El servidor (Edge Function) consulta a Stripe y pasa aquí los hechos. Esta función NO confía en el
-- navegador y vuelve a comparar contra el checkout guardado. Devuelve siempre un jsonb; nunca deja un
-- checkout en 'pagado' sin pedido: si algo falla al crear, queda 'fallido' + needs_refund=true.
create or replace function public.confirm_delivery_checkout(
  p_checkout_id        uuid,
  p_payment_intent_id  text,
  p_pi_status          text,
  p_amount_cents       bigint,
  p_currency           text,
  p_account            text,
  p_fee_cents          bigint
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c   public.delivery_checkouts%rowtype;
  res jsonb;
begin
  select * into c from public.delivery_checkouts where id = p_checkout_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'checkout_not_found');
  end if;

  if c.status = 'pedido_creado' then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', c.order_id);
  end if;

  if p_pi_status is distinct from 'succeeded' then
    return jsonb_build_object('ok', false, 'reason', 'not_paid', 'pi_status', p_pi_status);
  end if;

  if c.status = 'reembolsado' then
    return jsonb_build_object('ok', false, 'reason', 'ya_reembolsado');
  end if;
  if c.status = 'fallido' then
    return jsonb_build_object('ok', false, 'reason', 'ya_fallido', 'needs_refund', true);
  end if;
  if c.status = 'expirado' then
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (c.id, 'paid_after_expiry', jsonb_build_object('pi', p_payment_intent_id), 'system');
    update public.delivery_checkouts
       set status = 'fallido', failure_reason = 'pago_despues_de_expirar', updated_at = now()
     where id = c.id;
    return jsonb_build_object('ok', false, 'reason', 'pago_despues_de_expirar', 'needs_refund', true);
  end if;

  -- Comparación independiente (defensa en profundidad)
  if (c.stripe_payment_intent_id is not null and c.stripe_payment_intent_id <> p_payment_intent_id)
     or p_amount_cents is distinct from round(c.total_amount * 100)::bigint
     or lower(coalesce(p_currency, '')) <> lower(c.currency)
     or p_account is distinct from c.stripe_account_id
     or p_fee_cents is distinct from round(c.application_fee_amount * 100)::bigint
  then
    update public.delivery_checkouts
       set status = 'fallido', failure_reason = 'datos_de_pago_no_coinciden', updated_at = now()
     where id = c.id;
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (c.id, 'payment_mismatch',
            jsonb_build_object('pi', p_payment_intent_id, 'amount_cents', p_amount_cents,
                               'currency', p_currency, 'account', p_account, 'fee_cents', p_fee_cents),
            'system');
    return jsonb_build_object('ok', false, 'reason', 'datos_de_pago_no_coinciden', 'needs_refund', true);
  end if;

  update public.delivery_checkouts
     set status = 'pagado', stripe_payment_intent_id = p_payment_intent_id, updated_at = now()
   where id = c.id;
  insert into public.delivery_events (checkout_id, type, payload, actor)
  values (c.id, 'payment_confirmed', jsonb_build_object('pi', p_payment_intent_id), 'system');

  begin
    res := public.create_delivery_order_from_checkout(c.id);
  exception when others then
    -- El subbloque se revierte solo; aquí dejamos constancia y pedimos reembolso.
    update public.delivery_checkouts
       set status = 'fallido', failure_reason = left('error_al_crear: ' || sqlerrm, 300), updated_at = now()
     where id = c.id;
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (c.id, 'checkout_failed', jsonb_build_object('reason', left(sqlerrm, 300)), 'system');
    return jsonb_build_object('ok', false, 'reason', 'error_al_crear', 'needs_refund', true);
  end;

  return res;
end;
$$;
revoke execute on function public.confirm_delivery_checkout(uuid, text, text, bigint, text, text, bigint) from public, anon, authenticated;
grant  execute on function public.confirm_delivery_checkout(uuid, text, text, bigint, text, text, bigint) to service_role;

-- ── D. Cierre del ciclo cuando el dinero ya se devolvió ────────────────────────────────────────────
create or replace function public.mark_delivery_checkout_refunded(p_checkout_id uuid, p_refund_id text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.delivery_checkouts
     set status = 'reembolsado', updated_at = now()
   where id = p_checkout_id and status in ('fallido', 'pagado', 'expirado');
  if found then
    insert into public.delivery_events (checkout_id, type, payload, actor)
    values (p_checkout_id, 'refunded', jsonb_build_object('refund_id', p_refund_id), 'system');
  end if;
  return found;
end;
$$;
revoke execute on function public.mark_delivery_checkout_refunded(uuid, text) from public, anon, authenticated;
grant  execute on function public.mark_delivery_checkout_refunded(uuid, text) to service_role;

-- ── E. update_order_status: IDÉNTICA a la versión viva + un candado para pedidos de entrega ────────
-- Cambio (una sola condición, marcada con "NUEVO"): la papelería no puede marcar 'entregado' un pedido
-- con fulfillment='delivery'. Las demás transiciones (en_proceso, listo) funcionan igual.
drop function if exists update_order_status(uuid, text);
create or replace function public.update_order_status(p_order_id uuid, p_status text)
returns boolean
language plpgsql
security definer
as $$
declare
  v_extra_ready     timestamptz;
  v_extra_delivered timestamptz;
  v_updated         boolean;
begin
  if p_status not in ('en_proceso', 'listo', 'entregado') then
    raise exception 'Estado inválido: %', p_status;
  end if;

  if p_status = 'listo'     then v_extra_ready := now();     end if;
  if p_status = 'entregado' then v_extra_delivered := now(); end if;

  update public.orders o
    set status = p_status::order_status,
        ready_at     = coalesce(v_extra_ready, o.ready_at),
        delivered_at = coalesce(v_extra_delivered, o.delivered_at)
    where o.id = p_order_id
      and o.printshop_id in (select id from public.printshops where owner_id = auth.uid())
      and (p_status <> 'entregado' or o.fulfillment <> 'delivery');   -- NUEVO

  v_updated := found;

  -- Libera (o revierte) la garantía en la misma operación
  if v_updated and p_status = 'entregado' then
    perform public.release_guarantee_hold(p_order_id);
  end if;

  return v_updated;
end;
$$;
grant execute on function update_order_status(uuid, text) to authenticated;
revoke execute on function update_order_status(uuid, text) from public, anon;

commit;

-- REVERSA de la parte 2:
-- drop trigger if exists trg_guard_delivery_orders on public.orders;
-- drop function if exists public.guard_delivery_orders();
-- drop function if exists public.confirm_delivery_checkout(uuid, text, text, bigint, text, text, bigint);
-- drop function if exists public.create_delivery_order_from_checkout(uuid);
-- drop function if exists public.mark_delivery_checkout_refunded(uuid, text);
-- drop function if exists public.delivery_shop_eligible(uuid);
-- alter table public.printshop_payment_accounts drop column if exists delivery_approved, drop column if exists accepting_today;
-- y restaurar update_order_status desde fix_status_delivery_releases_guarantee.sql

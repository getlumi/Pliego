-- PLIEGO · Entregas v1 · Parte 3: solicitud de la papelería para recibir entregas
-- Pegar en el SQL Editor del proyecto de PRUEBAS primero. Seguro de repetir (if not exists).
-- REVERSA: alter table public.printshop_payment_accounts drop column if exists delivery_requested_at;
alter table public.printshop_payment_accounts add column if not exists delivery_requested_at timestamptz;
-- La papelería solo LEE su fila (policy ppa_owner_read, ya existe). Todo lo que escribe lo hace la función
-- stripe-shop-onboarding con service_role; ningún cliente puede cambiar delivery_approved ni accepting_today por API.

-- ── Opciones de entrega para la app del cliente (solo LEE; la decisión real la repite el servidor al cobrar) ──
-- Devuelve {available, shop_ready}: available = entregas encendidas (o él está en el piloto) Y es suscriptor activo/exento
-- Y su cuenta no está suspendida; shop_ready = la papelería está habilitada, con Stripe listo y "recibiendo hoy".
-- No expone la lista del piloto ni datos de Stripe. REVERSA: drop function if exists public.delivery_options(uuid);
create or replace function public.delivery_options(p_shop_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_enabled boolean := false;
  v_pilot   boolean := false;
  v_sub     text;
  v_susp    boolean;
  v_ready   boolean := false;
  v_pilot_json jsonb;
begin
  if v_uid is null then
    return jsonb_build_object('available', false, 'shop_ready', false);
  end if;
  select lower(replace(value, '"', '')) = 'true' into v_enabled from public.app_settings where key = 'delivery_enabled';
  begin
    select value::jsonb into v_pilot_json from public.app_settings where key = 'delivery_pilot_user_ids';
    v_pilot := coalesce(v_pilot_json ? v_uid::text, false);
  exception when others then v_pilot := false;
  end;
  select subscription_status, coalesce(account_suspended, false) into v_sub, v_susp from public.users where id = v_uid;
  select public.delivery_shop_eligible(p_shop_id)
         and coalesce((select accepting_today from public.printshop_payment_accounts where printshop_id = p_shop_id), false)
    into v_ready;
  return jsonb_build_object(
    'available', (coalesce(v_enabled, false) or v_pilot) and coalesce(v_sub, '') in ('active', 'exento') and not coalesce(v_susp, false),
    'shop_ready', coalesce(v_ready, false)
  );
end;
$$;
revoke execute on function public.delivery_options(uuid) from public, anon;
grant  execute on function public.delivery_options(uuid) to authenticated;

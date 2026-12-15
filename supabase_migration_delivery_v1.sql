-- Pliego · Migración: ENTREGAS A DOMICILIO v1  (BORRADOR — NO APLICAR AÚN)
-- Estado: redactado el 7-dic-2026 contra el esquema vivo que pegó el dueño
-- (orders, printshops, users). Pendiente de revisión antes de correr en Supabase.
--
-- PRINCIPIOS (el dueño pidió que lo actual funcione tal cual):
--  1. Solo AGREGA: tablas nuevas + UNA columna con valor por defecto en orders.
--  2. NO toca el enum de orders.status, ni políticas, ni funciones, ni
--     triggers existentes (garantía, créditos, suscripciones).
--  3. El pedido a domicilio NO entra a `orders` hasta que el pago esté
--     confirmado: antes vive en `delivery_checkouts` (la papelería no la ve).
--  4. Todo el dinero y los estados se escriben desde Edge Functions con la
--     service role; el cliente solo LEE lo suyo (RLS). Nada de escrituras
--     directas desde el navegador, salvo las direcciones del propio usuario.
--  5. Interruptor general apagado por defecto: app_settings.delivery_enabled.
-- Desplegar: primero este SQL y las funciones nuevas; después el push a main.

begin;

-- ── 0. Interruptor general ─────────────────────────────────────────────
create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.app_settings (key, value)
values ('delivery_enabled', 'false'::jsonb)
on conflict (key) do nothing;
alter table public.app_settings enable row level security;
drop policy if exists "settings_read_auth" on public.app_settings;
create policy "settings_read_auth" on public.app_settings
  for select to authenticated using (true);

-- ── 1. Única columna nueva en orders (metadato; default no reescribe la tabla)
alter table public.orders
  add column if not exists fulfillment text not null default 'pickup';
do $$ begin
  alter table public.orders add constraint orders_fulfillment_check
    check (fulfillment in ('pickup','delivery'));
exception when duplicate_object then null; end $$;

-- ── 2. Direcciones guardadas del cliente ────────────────────────────────
create table if not exists public.delivery_addresses (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  label       text,
  line1       text not null,
  reference   text,
  latitude    double precision not null,
  longitude   double precision not null,
  place_id    text,
  created_at  timestamptz not null default now()
);
create index if not exists idx_delivery_addresses_user on public.delivery_addresses(user_id);
alter table public.delivery_addresses enable row level security;
drop policy if exists "addr_own_all" on public.delivery_addresses;
create policy "addr_own_all" on public.delivery_addresses
  for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ── 3. Cuenta de cobro (Stripe Connect) de cada papelería ───────────────
create table if not exists public.printshop_payment_accounts (
  printshop_id       uuid primary key references public.printshops(id) on delete cascade,
  stripe_account_id  text unique,
  details_submitted  boolean not null default false,
  charges_enabled    boolean not null default false,
  payouts_enabled    boolean not null default false,
  updated_at         timestamptz not null default now()
);
alter table public.printshop_payment_accounts enable row level security;
drop policy if exists "ppa_owner_read" on public.printshop_payment_accounts;
create policy "ppa_owner_read" on public.printshop_payment_accounts
  for select to authenticated using (
    exists (select 1 from public.printshops p
            where p.id = printshop_id and p.owner_id = auth.uid()));

-- ── 4. Repartidores (interfaz y acceso separados de clientes/papelerías) ─
create table if not exists public.couriers (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid unique references auth.users(id) on delete set null,
  name          text not null,
  phone         text not null,
  country_code  text not null default '52',
  status        text not null default 'pendiente'
                check (status in ('pendiente','activo','suspendido')),
  on_shift      boolean not null default false,
  last_lat      double precision,
  last_lng      double precision,
  last_seen_at  timestamptz,
  zone          text,
  created_at    timestamptz not null default now()
);
alter table public.couriers enable row level security;
drop policy if exists "couriers_self_read" on public.couriers;
create policy "couriers_self_read" on public.couriers
  for select to authenticated using (auth.uid() = user_id);

-- ── 5. Checkout de entrega (borrador previo al pago) ────────────────────
create table if not exists public.delivery_checkouts (
  id                        uuid primary key default gen_random_uuid(),
  user_id                   uuid not null references public.users(id) on delete cascade,
  printshop_id              uuid not null references public.printshops(id),
  address_id                uuid references public.delivery_addresses(id),
  draft                     jsonb not null,   -- datos del pedido (archivo, copias, tipo, etc.), validados en servidor
  currency                  text not null default 'mxn',
  print_amount              numeric(10,2) not null check (print_amount >= 0),
  delivery_amount           numeric(10,2) not null check (delivery_amount >= 0),
  total_amount              numeric(10,2) not null check (total_amount > 0),
  application_fee_amount    numeric(10,2) not null check (application_fee_amount >= 0),
  stripe_account_id         text not null,
  stripe_payment_intent_id  text unique,
  status                    text not null default 'creado'
                            check (status in ('creado','pagado','pedido_creado','fallido','reembolsado','expirado')),
  order_id                  uuid unique references public.orders(id),
  failure_reason            text,
  expires_at                timestamptz not null default (now() + interval '30 minutes'),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now()
);
create index if not exists idx_dcheckouts_user on public.delivery_checkouts(user_id, created_at desc);
alter table public.delivery_checkouts enable row level security;
drop policy if exists "dco_own_read" on public.delivery_checkouts;
create policy "dco_own_read" on public.delivery_checkouts
  for select to authenticated using (auth.uid() = user_id);

-- ── 6. Entregas (nacen solo cuando el pago ya está confirmado) ──────────
create table if not exists public.deliveries (
  id               uuid primary key default gen_random_uuid(),
  order_id         uuid not null unique references public.orders(id) on delete cascade,
  checkout_id      uuid not null unique references public.delivery_checkouts(id),
  courier_id       uuid references public.couriers(id),
  status           text not null default 'pagado'
                   check (status in ('pagado','imprimiendo','listo','ofertado','asignado',
                                     'recogido','en_camino','entregado','fallido','devuelto','cancelado')),
  dropoff_address  text not null,
  dropoff_lat      double precision not null,
  dropoff_lng      double precision not null,
  pickup_lat       double precision,
  pickup_lng       double precision,
  distance_m       integer,
  courier_pay      numeric(8,2),
  delivery_code    text not null default lpad((floor(random()*10000))::int::text, 4, '0'),
  code_attempts    integer not null default 0,
  courier_lat      double precision,
  courier_lng      double precision,
  courier_updated_at timestamptz,
  offered_at       timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now()
);
create index if not exists idx_deliveries_status  on public.deliveries(status);
create index if not exists idx_deliveries_courier on public.deliveries(courier_id);
alter table public.deliveries enable row level security;
drop policy if exists "deliveries_client_read" on public.deliveries;
create policy "deliveries_client_read" on public.deliveries
  for select to authenticated using (
    exists (select 1 from public.orders o where o.id = order_id and o.user_id = auth.uid()));
drop policy if exists "deliveries_shop_read" on public.deliveries;
create policy "deliveries_shop_read" on public.deliveries
  for select to authenticated using (
    exists (select 1 from public.orders o join public.printshops p on p.id = o.printshop_id
            where o.id = order_id and p.owner_id = auth.uid()));
drop policy if exists "deliveries_courier_read" on public.deliveries;
create policy "deliveries_courier_read" on public.deliveries
  for select to authenticated using (
    exists (select 1 from public.couriers c where c.id = courier_id and c.user_id = auth.uid()));
drop policy if exists "deliveries_admin_read" on public.deliveries;
create policy "deliveries_admin_read" on public.deliveries
  for select to authenticated using (
    exists (select 1 from public.users u where u.id = auth.uid() and u.is_admin));

-- ── 7. Ofertas a repartidores (ola por ola; enlace de aceptación) ───────
create table if not exists public.delivery_offers (
  id           uuid primary key default gen_random_uuid(),
  delivery_id  uuid not null references public.deliveries(id) on delete cascade,
  courier_id   uuid not null references public.couriers(id),
  wave         integer not null default 1,
  channel      text not null default 'whatsapp' check (channel in ('whatsapp','sms','app')),
  token_hash   text not null,                 -- sha256 del token del enlace; nunca el token
  status       text not null default 'enviada'
               check (status in ('enviada','aceptada','rechazada','expirada')),
  sent_at      timestamptz not null default now(),
  expires_at   timestamptz not null,
  responded_at timestamptz,
  unique (delivery_id, courier_id, wave)
);
create unique index if not exists uq_delivery_offers_token on public.delivery_offers(token_hash);
alter table public.delivery_offers enable row level security;   -- sin políticas: solo service role

-- ── 8. Bitácora de eventos y liquidaciones ──────────────────────────────
create table if not exists public.delivery_events (
  id           bigserial primary key,
  delivery_id  uuid references public.deliveries(id) on delete cascade,
  checkout_id  uuid references public.delivery_checkouts(id) on delete cascade,
  type         text not null,
  payload      jsonb not null default '{}'::jsonb,
  actor        text,                               -- 'system','client','shop','courier','admin:<id>'
  created_at   timestamptz not null default now()
);
create index if not exists idx_devents_delivery on public.delivery_events(delivery_id, created_at);
alter table public.delivery_events enable row level security;
drop policy if exists "devents_admin_read" on public.delivery_events;
create policy "devents_admin_read" on public.delivery_events
  for select to authenticated using (
    exists (select 1 from public.users u where u.id = auth.uid() and u.is_admin));

create table if not exists public.courier_payouts (
  id          uuid primary key default gen_random_uuid(),
  courier_id  uuid not null references public.couriers(id),
  delivery_id uuid unique references public.deliveries(id),
  amount      numeric(8,2) not null check (amount >= 0),
  status      text not null default 'pendiente' check (status in ('pendiente','pagado','cancelado')),
  paid_at     timestamptz,
  created_at  timestamptz not null default now()
);
alter table public.courier_payouts enable row level security;
drop policy if exists "cpayouts_courier_read" on public.courier_payouts;
create policy "cpayouts_courier_read" on public.courier_payouts
  for select to authenticated using (
    exists (select 1 from public.couriers c where c.id = courier_id and c.user_id = auth.uid()));

-- ── 9. Realtime solo para lo que el cliente/repartidor ve en vivo ───────
do $$ begin
  alter publication supabase_realtime add table public.deliveries;
exception when duplicate_object then null; end $$;

commit;

-- REVERSA (si hiciera falta; no hay datos de producción de entregas al inicio):
-- drop table if exists public.courier_payouts, public.delivery_events, public.delivery_offers,
--   public.deliveries, public.delivery_checkouts, public.couriers,
--   public.printshop_payment_accounts, public.delivery_addresses, public.app_settings cascade;
-- alter table public.orders drop constraint if exists orders_fulfillment_check;
-- alter table public.orders drop column if exists fulfillment;

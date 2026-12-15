-- Simulación local de lo MÍNIMO que el esquema vivo de Supabase aporta (no es producción)
do $$ begin if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin; end if; end $$;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true),'') $$;
create publication supabase_realtime;
create table public.users (id uuid primary key references auth.users(id), name text, is_admin boolean default false);
create table public.printshops (id uuid primary key default gen_random_uuid(), owner_id uuid references public.users(id),
  name text, latitude double precision not null default 21.16, longitude double precision not null default -86.85,
  verification_status text not null default 'approved', is_available boolean not null default true);
create type order_status as enum ('nuevo','en_proceso','listo','entregado');
create type color_mode as enum ('bn','color');
create type paper_size as enum ('carta','oficio','doble_carta');
create type orientation as enum ('vertical','horizontal');
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  printshop_id uuid not null references public.printshops(id) on delete cascade,
  status order_status not null default 'nuevo',
  file_url text not null, file_name text, file_count integer not null default 1, copies integer not null default 1,
  orientation orientation not null default 'vertical', paper_size paper_size not null default 'carta',
  color_mode color_mode not null default 'bn', service_type text not null default 'bn_bond',
  special_instructions text, service_fee numeric(8,2) not null default 2.00, estimated_cost numeric(8,2),
  rated boolean not null default false, created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '3 days'),
  ready_at timestamptz, delivered_at timestamptz, user_name text, image_items jsonb, store_items jsonb,
  store_total numeric not null default 0, pickup_code uuid not null default gen_random_uuid());
alter table public.orders enable row level security;
create policy orders_select_user on public.orders for select using (auth.uid() = user_id);
create policy orders_insert_user on public.orders for insert with check (auth.uid() = user_id);
create policy orders_select_printshop on public.orders for select using (auth.uid() = (select owner_id from printshops where id = orders.printshop_id));
create policy orders_select_admin on public.orders for select using (exists (select 1 from users u where u.id=auth.uid() and u.is_admin));
grant usage on schema public, auth to authenticated, anon, service_role;
grant all on all tables in schema public to authenticated, service_role;
grant execute on function auth.uid(), auth.role() to authenticated, anon, service_role;
-- release_guarantee_hold: STUB (la viva devuelve false si no hay reserva; aquí solo registramos que se llamó)
create table public.guarantee_calls (order_id uuid, at timestamptz default now());
create function public.release_guarantee_hold(p_order_id uuid) returns boolean language plpgsql security definer as $$
begin insert into public.guarantee_calls(order_id) values (p_order_id); return false; end $$;
-- update_order_status VIVA (pegada por el dueño el 12-dic-2026)
create or replace function public.update_order_status(p_order_id uuid, p_status text) returns boolean language plpgsql security definer as $$
declare v_extra_ready timestamptz; v_extra_delivered timestamptz; v_updated boolean;
begin
  if p_status not in ('en_proceso','listo','entregado') then raise exception 'Estado inválido: %', p_status; end if;
  if p_status = 'listo' then v_extra_ready := now(); end if;
  if p_status = 'entregado' then v_extra_delivered := now(); end if;
  update public.orders o set status = p_status::order_status, ready_at = coalesce(v_extra_ready, o.ready_at), delivered_at = coalesce(v_extra_delivered, o.delivered_at)
    where o.id = p_order_id and o.printshop_id in (select id from public.printshops where owner_id = auth.uid());
  v_updated := found;
  if v_updated and p_status = 'entregado' then perform public.release_guarantee_hold(p_order_id); end if;
  return v_updated;
end; $$;
grant execute on function public.update_order_status(uuid,text) to authenticated;

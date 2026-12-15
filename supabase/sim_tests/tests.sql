\set ON_ERROR_STOP 0
create table public.sim_results(name text, ok boolean, detail text);
grant all on public.sim_results to public;
create or replace function public.simrec(n text, ok boolean, d text default '') returns void language sql security definer as $$ insert into public.sim_results values (n, ok, d) $$;
grant execute on function public.simrec(text,boolean,text) to public;

-- Fixtures (como postgres)
insert into auth.users(id) values ('00000000-0000-0000-0000-0000000000a1'),('00000000-0000-0000-0000-0000000000b2'),('00000000-0000-0000-0000-0000000000c3');
insert into public.users(id,name) values ('00000000-0000-0000-0000-0000000000a1','Cliente'),('00000000-0000-0000-0000-0000000000b2','DuenoPapeleria'),('00000000-0000-0000-0000-0000000000c3','Otro');
insert into public.printshops(id,owner_id,name) values ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-0000000000b2','Shop');
insert into public.printshop_payment_accounts(printshop_id,stripe_account_id,details_submitted,charges_enabled,payouts_enabled,delivery_approved,accepting_today)
 values ('11111111-1111-1111-1111-111111111111','acct_SHOP',true,true,true,true,true);
insert into public.delivery_addresses(id,user_id,line1,reference,latitude,longitude) values ('22222222-2222-2222-2222-222222222222','00000000-0000-0000-0000-0000000000a1','Calle 1','casa azul',21.1,-86.8);

create or replace function pg_temp.mk(id uuid, status text default 'creado', draft jsonb default null, exp interval default '30 minutes') returns void language plpgsql as $$
begin
 insert into public.delivery_checkouts(id,user_id,printshop_id,address_id,draft,print_amount,delivery_amount,total_amount,application_fee_amount,stripe_account_id,stripe_payment_intent_id,status,expires_at)
 values (id,'00000000-0000-0000-0000-0000000000a1','11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
  coalesce(draft,'{"file_url":"u/f.pdf","file_name":"f.pdf","file_count":3,"copies":2,"orientation":"vertical","paper_size":"carta","color_mode":"bn","service_type":"bn_bond","user_name":"Cliente"}'::jsonb),
  100,74.57,174.57,63.80,'acct_SHOP',null,status,now()+exp);
end $$;

-- T1: cliente autenticado NO puede insertar un pedido de entrega
do $$ begin
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',true);
 perform set_config('request.jwt.claim.role','authenticated',true);
 set local role authenticated;
 begin
  insert into public.orders(user_id,printshop_id,file_url,fulfillment) values ('00000000-0000-0000-0000-0000000000a1','11111111-1111-1111-1111-111111111111','x','delivery');
  perform public.simrec('T1 cliente no puede crear pedido delivery', false, 'se insertó');
 exception when others then perform public.simrec('T1 cliente no puede crear pedido delivery', sqlerrm like '%entrega_no_autorizada%', sqlerrm); end;
 reset role;
end $$;

-- T2: service_role insertando directo (error de código del servidor) tampoco puede
do $$ begin
 perform set_config('request.jwt.claim.role','service_role',true);
 set local role service_role;
 begin
  insert into public.orders(user_id,printshop_id,file_url,fulfillment) values ('00000000-0000-0000-0000-0000000000a1','11111111-1111-1111-1111-111111111111','x','delivery');
  perform public.simrec('T2 service_role directo bloqueado', false, 'se insertó');
 exception when others then perform public.simrec('T2 service_role directo bloqueado', sqlerrm like '%entrega_no_autorizada%', sqlerrm); end;
 reset role;
end $$;

-- T3: ni siquiera postgres sin la bandera
do $$ begin
 begin
  insert into public.orders(user_id,printshop_id,file_url,fulfillment) values ('00000000-0000-0000-0000-0000000000a1','11111111-1111-1111-1111-111111111111','x','delivery');
  perform public.simrec('T3 postgres sin bandera bloqueado', false, 'se insertó');
 exception when others then perform public.simrec('T3 postgres sin bandera bloqueado', sqlerrm like '%entrega_no_autorizada%', sqlerrm); end;
end $$;

-- T4: pedido normal (pickup) del cliente sigue funcionando igual
do $$ declare n int; begin
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',true);
 perform set_config('request.jwt.claim.role','authenticated',true);
 set local role authenticated;
 insert into public.orders(user_id,printshop_id,file_url) values ('00000000-0000-0000-0000-0000000000a1','11111111-1111-1111-1111-111111111111','normal.pdf');
 reset role;
 select count(*) into n from public.orders where file_url='normal.pdf' and fulfillment='pickup';
 perform public.simrec('T4 pedido pickup normal sigue funcionando', n=1);
end $$;

-- T5: camino feliz + idempotencia
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000001');
do $$ declare r1 jsonb; r2 jsonb; n int; d int; begin
 perform set_config('request.jwt.claim.role','service_role',true); set local role service_role;
 r1 := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000001','pi_1','succeeded',17457,'mxn','acct_SHOP',6380);
 r2 := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000001','pi_1','succeeded',17457,'mxn','acct_SHOP',6380);
 reset role;
 select count(*) into n from public.orders where fulfillment='delivery';
 select count(*) into d from public.deliveries;
 perform public.simrec('T5 camino feliz crea 1 pedido y 1 entrega', (r1->>'ok')='true' and n=1 and d=1, r1::text);
 perform public.simrec('T5b segunda llamada idempotente (mismo pedido, sin duplicar)', (r2->>'already')='true' and (r2->>'order_id')=(r1->>'order_id') and n=1, r2::text);
end $$;

-- T6: PaymentIntent no pagado -> no pasa nada
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000002');
do $$ declare r jsonb; n int; st text; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000002','pi_2','requires_payment_method',17457,'mxn','acct_SHOP',6380);
 select count(*) into n from public.orders where fulfillment='delivery';
 select status into st from public.delivery_checkouts where id='aaaaaaaa-0000-0000-0000-000000000002';
 perform public.simrec('T6 no pagado: sin pedido y checkout intacto', (r->>'ok')='false' and r->>'reason'='not_paid' and n=1 and st='creado', r::text||' '||st);
end $$;

-- T7..T9: discrepancias de monto / cuenta / comisión / moneda
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000003');
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000004');
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000005');
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000006');
do $$ declare r jsonb; n int; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000003','pi_3','succeeded',100,'mxn','acct_SHOP',6380);
 perform public.simrec('T7 monto distinto -> fallido + reembolso', r->>'reason'='datos_de_pago_no_coinciden' and (r->>'needs_refund')='true', r::text);
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000004','pi_4','succeeded',17457,'mxn','acct_OTRA',6380);
 perform public.simrec('T8 cuenta distinta -> fallido + reembolso', r->>'reason'='datos_de_pago_no_coinciden', r::text);
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000005','pi_5','succeeded',17457,'mxn','acct_SHOP',0);
 perform public.simrec('T9 comisión distinta -> fallido + reembolso', r->>'reason'='datos_de_pago_no_coinciden', r::text);
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000006','pi_6','succeeded',17457,'usd','acct_SHOP',6380);
 perform public.simrec('T9b moneda distinta -> fallido + reembolso', r->>'reason'='datos_de_pago_no_coinciden', r::text);
 select count(*) into n from public.orders where fulfillment='delivery';
 perform public.simrec('T9c ninguna discrepancia creó pedido', n=1, n::text);
end $$;

-- T10: papelería deja de ser elegible tras el pago
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000007');
update public.printshop_payment_accounts set delivery_approved=false;
do $$ declare r jsonb; n int; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000007','pi_7','succeeded',17457,'mxn','acct_SHOP',6380);
 select count(*) into n from public.orders where fulfillment='delivery';
 perform public.simrec('T10 tienda no elegible -> reembolso, sin pedido', r->>'reason'='tienda_no_disponible' and (r->>'needs_refund')='true' and n=1, r::text);
end $$;
update public.printshop_payment_accounts set delivery_approved=true;

-- T11: pago llegó después de expirar
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000008', 'expirado');
do $$ declare r jsonb; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000008','pi_8','succeeded',17457,'mxn','acct_SHOP',6380);
 perform public.simrec('T11 pago tras expirar -> reembolso', r->>'reason'='pago_despues_de_expirar' and (r->>'needs_refund')='true', r::text);
end $$;

-- T12: borrador incompleto (error al crear) -> revierte TODO, queda fallido, pide reembolso
select pg_temp.mk('aaaaaaaa-0000-0000-0000-000000000009', 'creado', '{"file_name":"sin_archivo"}'::jsonb);
do $$ declare r jsonb; n int; d int; st text; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000009','pi_9','succeeded',17457,'mxn','acct_SHOP',6380);
 select count(*) into n from public.orders where fulfillment='delivery';
 select count(*) into d from public.deliveries;
 select status into st from public.delivery_checkouts where id='aaaaaaaa-0000-0000-0000-000000000009';
 perform public.simrec('T12 error al crear: sin pedido ni entrega a medias, fallido + reembolso', r->>'reason'='error_al_crear' and (r->>'needs_refund')='true' and n=1 and d=1 and st='fallido', r::text);
end $$;

-- T12b: tipo inválido en el borrador (enum) también revierte
select pg_temp.mk('aaaaaaaa-0000-0000-0000-00000000000a', 'creado', '{"file_url":"u/z.pdf","paper_size":"gigante"}'::jsonb);
do $$ declare r jsonb; n int; begin
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-00000000000a','pi_a','succeeded',17457,'mxn','acct_SHOP',6380);
 select count(*) into n from public.orders where fulfillment='delivery';
 perform public.simrec('T12b enum inválido: revierte y pide reembolso', r->>'reason'='error_al_crear' and n=1, r::text);
end $$;

-- T13: reembolso cierra el ciclo; un nuevo aviso de pago no reabre nada
do $$ declare ok boolean; r jsonb; begin
 ok := public.mark_delivery_checkout_refunded('aaaaaaaa-0000-0000-0000-000000000009','re_1');
 r := public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000009','pi_9','succeeded',17457,'mxn','acct_SHOP',6380);
 perform public.simrec('T13 reembolsado no se reabre', ok and r->>'reason'='ya_reembolsado', r::text);
end $$;

-- T14: el cliente autenticado NO puede ejecutar las funciones del servidor
do $$ begin
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',true);
 perform set_config('request.jwt.claim.role','authenticated',true);
 set local role authenticated;
 begin
  perform public.confirm_delivery_checkout('aaaaaaaa-0000-0000-0000-000000000001','pi_1','succeeded',17457,'mxn','acct_SHOP',6380);
  perform public.simrec('T14 cliente no ejecuta confirm_delivery_checkout', false, 'ejecutó');
 exception when others then perform public.simrec('T14 cliente no ejecuta confirm_delivery_checkout', sqlerrm like '%permission denied%', sqlerrm); end;
 begin
  perform public.create_delivery_order_from_checkout('aaaaaaaa-0000-0000-0000-000000000002');
  perform public.simrec('T14b cliente no ejecuta create_delivery_order_from_checkout', false, 'ejecutó');
 exception when others then perform public.simrec('T14b cliente no ejecuta create_delivery_order_from_checkout', sqlerrm like '%permission denied%', sqlerrm); end;
 reset role;
end $$;

-- T15: la papelería no puede marcar "entregado" un pedido de entrega; sí "listo"; el pickup sigue igual
do $$ declare o_del uuid; o_pick uuid; r boolean; st text; g int; begin
 select id into o_del from public.orders where fulfillment='delivery' limit 1;
 select id into o_pick from public.orders where file_url='normal.pdf';
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000b2',true);
 perform set_config('request.jwt.claim.role','authenticated',true);
 set local role authenticated;
 r := public.update_order_status(o_del,'entregado');
 reset role;
 select status::text into st from public.orders where id=o_del; select count(*) into g from public.guarantee_calls where order_id=o_del;
 perform public.simrec('T15 tienda no cierra entrega como entregado', r=false and st='nuevo' and g=0, r::text||' '||st);
 set local role authenticated;
 r := public.update_order_status(o_del,'listo'); reset role;
 select status::text into st from public.orders where id=o_del;
 perform public.simrec('T15b tienda sí puede marcar listo en entrega', r and st='listo', st);
 set local role authenticated;
 r := public.update_order_status(o_pick,'entregado'); reset role;
 select status::text into st from public.orders where id=o_pick; select count(*) into g from public.guarantee_calls where order_id=o_pick;
 perform public.simrec('T15c pickup: entregado funciona y libera garantía igual que antes', r and st='entregado' and g=1, st||' g='||g);
end $$;

-- T16: nadie puede cambiar fulfillment de un pedido existente (cliente: sin política UPDATE)
do $$ declare n int; begin
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000a1',true);
 perform set_config('request.jwt.claim.role','authenticated',true);
 set local role authenticated;
 begin
   update public.orders set fulfillment='delivery' where file_url='normal.pdf';
   get diagnostics n = row_count;
   perform public.simrec('T16 cliente no puede convertir pickup en delivery', n=0, 'filas='||n);
 exception when others then perform public.simrec('T16 cliente no puede convertir pickup en delivery', true, sqlerrm); end;
 reset role;
end $$;

select case when ok then 'PASS' else 'FAIL' end as res, name, left(detail,110) as detalle from public.sim_results order by name;
select count(*) filter (where ok) as pass, count(*) filter (where not ok) as fail from public.sim_results;

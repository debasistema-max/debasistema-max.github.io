-- Run in an isolated test database. All fixtures are rolled back.
begin;

do $permissions$
begin
  if has_function_privilege('anon', 'public.import_catalog_batch(text,text,jsonb)', 'EXECUTE') then
    raise exception 'Anon pode executar import_catalog_batch';
  end if;
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  begin
    perform public.import_catalog_batch('PRECOS','manual-invalido','[]');
    raise exception 'Importacao indevidamente aceita';
  exception when others then
    if sqlerrm <> 'Apenas administradores podem importar' then raise; end if;
  end;
end;
$permissions$;

select set_config('request.jwt.claim.role', 'service_role', true);

do $test$
declare
  route_id uuid;
  separate_id uuid;
  unchanged_id uuid;
  changed_id uuid;
  removed_id uuid;
  initial jsonb := '[
    {"code":"DELTA-A","price_table_code":"PR-SC","price":110,"base_price":100},
    {"code":"DELTA-B","price_table_code":"PR-SC","price":220,"base_price":200},
    {"code":"DELTA-C","price_table_code":"PR-SC","price":330,"base_price":300}
  ]';
  result jsonb;
  writer_version uuid;
begin
  insert into public.products (code, description)
    select code, code from unnest(array['DELTA-A','DELTA-B','DELTA-C','DELTA-D']) as code;
  insert into public.price_tables (code, name, version)
    values ('PR-SC', 'Rota do teste', 900) returning id into route_id;
  insert into public.price_tables (code, name)
    values ('TESTE-EXTRA', 'Rota externa ao OneDrive') returning id into separate_id;

  result := public.import_catalog_batch('PRECOS','onedrive:test-initial',initial);
  if result->>'ok' <> 'true' or (result->>'rows_changed')::int <> 3 then
    raise exception 'Carga inicial invalida: %', result;
  end if;
  writer_version := (result->>'version_id')::uuid;
  select id into unchanged_id from public.product_prices
    where product_id=(select id from public.products where code='DELTA-A') and price_table_id=route_id and valid_to is null;
  select id into changed_id from public.product_prices
    where product_id=(select id from public.products where code='DELTA-B') and price_table_id=route_id and valid_to is null;
  select id into removed_id from public.product_prices
    where product_id=(select id from public.products where code='DELTA-C') and price_table_id=route_id and valid_to is null;

  result := public.import_catalog_batch('PRECOS','onedrive:test-noop',initial);
  if result->>'ok' <> 'true' or (result->>'rows_applied')::int <> 3 or (result->>'rows_changed')::int <> 0
     or (result->>'changes')::int <> 0 or (select count(*) from public.product_prices where price_table_id=route_id) <> 3 then
    raise exception 'Carga igual regravou precos: %', result;
  end if;

  result := public.import_catalog_batch('PRECOS','manual-extra',jsonb_build_array(
    jsonb_build_object('code','DELTA-D','price_table_id',separate_id,'price',77)
  ));
  if result->>'ok' <> 'true' or (select count(*) from public.product_prices where price_table_id=route_id and valid_to is null) <> 3 then
    raise exception 'Importacao manual encerrou uma rota fora do lote: %', result;
  end if;

  result := public.import_catalog_batch('PRECOS','onedrive:test-delta','[
    {"code":"DELTA-A","price_table_code":"PR-SC","price":110,"base_price":100},
    {"code":"DELTA-B","price_table_code":"PR-SC","price":220,"base_price":205},
    {"code":"DELTA-D","price_table_code":"PR-SC","price":440,"base_price":400}
  ]');
  if result->>'ok' <> 'true' or (result->>'rows_changed')::int <> 2 or (result->>'rows_removed')::int <> 1
     or not exists(select 1 from public.product_prices where id=unchanged_id and valid_to is null and commercial_version_id=writer_version)
     or not exists(select 1 from public.product_prices prior join public.product_prices current_price
        on current_price.product_id=prior.product_id and current_price.price_table_id=prior.price_table_id
       where prior.id=changed_id and prior.base_price=200 and current_price.valid_to is null
         and current_price.base_price=205 and prior.valid_to=current_price.valid_from)
     or not exists(select 1 from public.product_prices where id=removed_id and valid_to is not null)
     or not exists(select 1 from public.product_prices where price_table_id=separate_id and valid_to is null)
     or not exists(select 1 from public.sync_item_changes where sync_id=(result->>'sync_id')::uuid
          and product_code='DELTA-B' and field_name='Preço base' and previous_value='200.00' and new_value='205.00')
  then raise exception 'Alteracoes, vigencia ou auditoria incorretas: %', result;
  end if;

  result := public.import_catalog_batch('PRECOS','onedrive:test-invalid','[
    {"code":"DELTA-A","price_table_code":"PR-SC","price":999,"base_price":999},
    {"code":"CODIGO-INEXISTENTE","price_table_code":"PR-SC","price":1,"base_price":1}
  ]');
  if result->>'ok' <> 'false' or not exists(select 1 from public.product_prices where id=unchanged_id and valid_to is null and price=110)
     or (select count(*) from public.product_prices where price_table_id=route_id and valid_to is null) <> 3 then
    raise exception 'Lote invalido alterou o catalogo: %', result;
  end if;
end;
$test$;

rollback;

-- A full price file is authoritative for its routes, but unchanged prices
-- keep the validity period and record ID of their original price.
begin;

create or replace function public.import_catalog_batch(import_kind text, source_name text, rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
set statement_timeout = '60s'
as $$
declare
  kind public.catalog_version_kind := upper(import_kind)::public.catalog_version_kind;
  drive_snapshot boolean := coalesce(source_name like 'onedrive:%', false);
  version_key uuid;
  sync_key uuid;
  applied integer;
  changed_count integer;
  removed_count integer := 0;
  change_count integer;
  cutover timestamptz;
  previous_bulk_setting text := coalesce(current_setting('debaportal.bulk_price_audit', true), '');
begin
  if public.is_admin() is not true then raise exception 'Apenas administradores podem importar'; end if;
  if kind is null then raise exception 'Tipo de importacao invalido'; end if;

  if kind in ('PRECOS', 'COMPLETO')
     and not pg_try_advisory_xact_lock(hashtextextended('debaportal.catalog_prices', 0)) then
    raise exception 'Ja existe uma importacao de precos em andamento.';
  end if;

  if kind <> 'PRECOS' then
    return public.import_catalog_batch_without_base_price(import_kind, source_name, rows);
  end if;
  if jsonb_typeof(rows) is distinct from 'array' then raise exception 'Lote invalido'; end if;
  applied := jsonb_array_length(rows);
  if applied = 0 then raise exception 'Lote vazio'; end if;

  insert into public.catalog_versions (kind, label, source_name, row_count, is_active, created_by)
  values ('PRECOS', 'PRECOS ' || to_char(now(), 'YYYY-MM-DD HH24:MI'), source_name, applied, false, auth.uid())
  returning id into version_key;
  insert into public.sync_metadata (source_kind, import_kind, source_name, run_key, rows_received, version_id, started_by)
  values (case when drive_snapshot then 'ONEDRIVE' else 'MANUAL' end, 'PRECOS', source_name,
          case when drive_snapshot then source_name else gen_random_uuid()::text end,
          applied, version_key, auth.uid())
  returning id into sync_key;

  begin
    if exists (
      select 1
      from jsonb_array_elements(rows) as incoming(value)
      where incoming.value ? 'base_price' and case
        when jsonb_typeof(incoming.value->'base_price') = 'number'
          then (incoming.value->>'base_price')::numeric < 0
        else true
      end
    ) then
      raise exception 'Preco base invalido no lote';
    end if;

    create temporary table debaportal_price_delta (
      product_id uuid not null,
      product_code text not null,
      table_id uuid not null,
      table_code text not null,
      new_price numeric(14,2) not null check (new_price >= 0),
      new_base numeric(14,2) check (new_base is null or new_base >= 0),
      previous_id uuid,
      previous_price numeric(14,2),
      previous_base numeric(14,2),
      primary key (product_id, table_id)
    ) on commit drop;

    insert into pg_temp.debaportal_price_delta (
      product_id, product_code, table_id, table_code, new_price, new_base,
      previous_id, previous_price, previous_base
    )
    select product.id, product.code, selected.id, selected.code,
           (incoming.value->>'price')::numeric, (incoming.value->>'base_price')::numeric,
           current_price.id, current_price.price, current_price.base_price
    from jsonb_array_elements(rows) as incoming(value)
    join public.products as product on product.code = trim(incoming.value->>'code')
    join lateral (
      select candidate.id, candidate.code
      from public.price_tables as candidate
      where candidate.active and (
        candidate.id::text = incoming.value->>'price_table_id'
        or candidate.code = incoming.value->>'price_table_code'
      )
      order by candidate.version desc, candidate.id
      limit 1
    ) as selected on true
    left join public.product_prices as current_price
      on current_price.product_id = product.id and current_price.price_table_id = selected.id
     and current_price.valid_to is null;

    if (select count(*) from pg_temp.debaportal_price_delta) <> applied then
      raise exception 'O lote possui produto ou tabela de preco nao localizado.';
    end if;
    analyze pg_temp.debaportal_price_delta;

    perform set_config('debaportal.bulk_price_audit', 'on', true);
    cutover := clock_timestamp();

    update public.product_prices as price
    set valid_to = cutover
    from pg_temp.debaportal_price_delta as staged
    where price.id = staged.previous_id and price.valid_to is null
      and (staged.previous_price is distinct from staged.new_price
        or staged.previous_base is distinct from staged.new_base);

    if drive_snapshot then
      with retired as (
        update public.product_prices as price
        set valid_to = cutover
        from public.price_tables as tbl, public.products as product
        where price.valid_to is null
          and price.price_table_id = tbl.id
          and price.product_id = product.id
          and tbl.code in ('PR-PR','SP-SP','PR-SC','PR-SP')
          and not exists (
            select 1 from pg_temp.debaportal_price_delta as staged
            where staged.product_id = price.product_id and staged.table_id = price.price_table_id
          )
        returning product.code as product_code, tbl.code as table_code, price.price
      )
      insert into public.sync_item_changes
        (sync_id, product_code, change_scope, field_name, context_label, previous_value, new_value)
      select sync_key, retired.product_code, 'PRECO', 'Preço', retired.table_code, retired.price::text, null
      from retired;
      get diagnostics removed_count = row_count;
    end if;

    insert into public.product_prices (
      product_id, price_table_id, price, base_price, commercial_version_id, valid_from
    )
    select product_id, table_id, new_price, new_base, version_key, cutover
    from pg_temp.debaportal_price_delta
    where previous_id is null or previous_price is distinct from new_price
       or previous_base is distinct from new_base;
    get diagnostics changed_count = row_count;
    perform set_config('debaportal.bulk_price_audit', previous_bulk_setting, true);

    insert into public.sync_item_changes
      (sync_id, product_code, change_scope, field_name, context_label, previous_value, new_value)
    select sync_key, staged.product_code, 'PRECO', detail.field_name, staged.table_code,
           detail.old_value::text, detail.new_value::text
    from pg_temp.debaportal_price_delta as staged
    cross join lateral (values
      ('Preço', staged.previous_price, staged.new_price),
      ('Preço base', staged.previous_base, staged.new_base)
    ) as detail(field_name, old_value, new_value)
    where detail.old_value is distinct from detail.new_value;
    get diagnostics change_count = row_count;

    drop table pg_temp.debaportal_price_delta;
    update public.catalog_versions as version_row
    set is_active = false
    where version_row.kind = 'PRECOS' and version_row.is_active and version_row.id <> version_key;
    update public.catalog_versions set is_active = true where id = version_key;
    update public.sync_metadata set status = 'CONCLUIDO', rows_applied = applied, finished_at = clock_timestamp()
    where id = sync_key;
    perform public.prune_catalog_change_history();

    return jsonb_build_object(
      'ok', true, 'version_id', version_key, 'rows_applied', applied, 'sync_id', sync_key,
      'rows_changed', changed_count, 'rows_removed', removed_count, 'changes', change_count + removed_count
    );
  exception when others then
    update public.sync_metadata set status = 'FALHOU', error_count = 1, error_message = left(sqlerrm, 1000),
      finished_at = clock_timestamp() where id = sync_key;
    return jsonb_build_object('ok', false, 'error', sqlerrm, 'sync_id', sync_key);
  end;
end;
$$;

revoke all on function public.import_catalog_batch(text,text,jsonb) from public,anon;
grant execute on function public.import_catalog_batch(text,text,jsonb) to authenticated,service_role;

commit;

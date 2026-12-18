-- Assistentes de fora (ex.: Muse) lançam despesas e ganhos por MCP, com uma chave por casa.
-- A chave só aparece uma vez, na criação; aqui fica apenas o hash.

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  created_by uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 40),
  token_hash text not null unique,
  token_hint text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index api_keys_household_idx on public.api_keys (household_id);
create index api_keys_created_by_idx on public.api_keys (created_by);

alter table public.api_keys enable row level security;
revoke all on public.api_keys from anon, authenticated;
-- O hash nunca sai do banco; criar, só pela função abaixo.
grant select (id, household_id, created_by, name, token_hint, created_at, last_used_at) on public.api_keys to authenticated;
grant delete on public.api_keys to authenticated;

create policy api_keys_select on public.api_keys
  for select to authenticated
  using (public.is_member(household_id) and (created_by = (select auth.uid()) or public.is_owner(household_id)));
create policy api_keys_delete on public.api_keys
  for delete to authenticated
  using (created_by = (select auth.uid()) or public.is_owner(household_id));

-- Quem lançou: permite ao assistente desfazer só o que ele mesmo criou.
alter table public.transactions
  add column api_key_id uuid references public.api_keys (id) on delete set null;
create index transactions_api_key_idx on public.transactions (api_key_id, created_at desc) where api_key_id is not null;

create function public.create_api_key(p_household_id uuid, p_name text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  token text;
begin
  if not public.can(p_household_id, 'transactions', 'edit') then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  if (select count(*) from public.api_keys where household_id = p_household_id) >= 10 then
    raise exception 'too_many_keys' using errcode = '22023';
  end if;
  token := 'prumo_' || encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.api_keys (household_id, created_by, name, token_hash, token_hint)
  values (p_household_id, (select auth.uid()), trim(p_name), encode(sha256(convert_to(token, 'UTF8')), 'hex'), right(token, 4));
  return token;
end;
$$;
revoke execute on function public.create_api_key(uuid, text) from public, anon;
grant execute on function public.create_api_key(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Auxiliares (só uso interno)
-- ---------------------------------------------------------------------------

-- "Nubank -- GU" e "nubank gu" viram "nubankgu".
create function public.mcp_norm(t text)
returns text
language sql immutable set search_path = ''
as $$
  select regexp_replace(
    translate(lower(coalesce(t, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'),
    '[^a-z0-9]', '', 'g');
$$;

-- Acha o id pelo nome: igual primeiro; senão, um único que contenha o texto. options = [{id, name}].
create function public.mcp_pick(p_options jsonb, p_text text, p_label text)
returns uuid
language plpgsql immutable set search_path = ''
as $$
declare
  q text := public.mcp_norm(p_text);
  ids uuid[];
  names text;
begin
  select string_agg(o ->> 'name', ', ') into names from jsonb_array_elements(p_options) o;
  if q <> '' then
    select array_agg((o ->> 'id')::uuid) into ids from jsonb_array_elements(p_options) o where public.mcp_norm(o ->> 'name') = q;
    if ids is null then
      select array_agg((o ->> 'id')::uuid) into ids from jsonb_array_elements(p_options) o
      where position(q in public.mcp_norm(o ->> 'name')) > 0;
    end if;
  end if;
  if cardinality(ids) = 1 then
    return ids[1];
  end if;
  raise exception '%', format(
    case when ids is null then 'Não encontrei %s "%s". Opções: %s. Pergunte à pessoa qual usar.'
      else 'Há mais de uma opção para %s "%s". Opções: %s. Pergunte à pessoa qual usar.' end,
    p_label, p_text, coalesce(names, 'nenhuma cadastrada')) using errcode = 'PMCP1';
end;
$$;

-- ---------------------------------------------------------------------------
-- Porta de entrada: chamada pela função "mcp" com a chave da pessoa.
-- Retorna null se a chave não vale; {ok: false, error} para algo que o assistente pode corrigir.
-- ---------------------------------------------------------------------------

create function public.mcp_call(p_token text, p_tool text, p_args jsonb default '{}')
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  k public.api_keys;
  hh uuid;
  today date := (now() at time zone 'America/Sao_Paulo')::date;
  a jsonb := coalesce(p_args, '{}');
  is_income boolean;
  cents bigint;
  descr text;
  on_date date;
  parcels int;
  card uuid;
  account uuid;
  category uuid;
  subcategory uuid;
  member uuid;
  method public.payment_method;
  note text;
  similar_rows jsonb;
  plan uuid;
  tx public.transactions;
  removed int;
begin
  if p_token is null or length(p_token) > 200 then
    return null;
  end if;
  -- O update também enfileira chamadas simultâneas da mesma chave (duplicado é conferido um por vez).
  update public.api_keys set last_used_at = now()
  where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
  returning * into k;
  if not found then
    return null;
  end if;
  hh := k.household_id;

  -- Age como quem criou a chave: se a pessoa perder a permissão na casa, a chave para de funcionar.
  perform set_config('request.jwt.claim.sub', k.created_by::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', k.created_by, 'role', 'authenticated')::text, true);
  if not public.can(hh, 'transactions', 'edit') then
    return null;
  end if;

  if p_tool = 'check' then
    return jsonb_build_object('ok', true);
  end if;

  if p_tool = 'list_options' then
    return jsonb_build_object(
      'ok', true,
      'today', today,
      'cards', (select coalesce(jsonb_agg(jsonb_build_object('name', c.name, 'last_four', c.last_four) order by c.sort_order, c.name), '[]')
        from public.cards c where c.household_id = hh and c.archived_at is null),
      'accounts', (select coalesce(jsonb_agg(b.name order by b.sort_order, b.name), '[]')
        from public.bank_accounts b where b.household_id = hh and b.archived_at is null),
      'expense_categories', (select coalesce(jsonb_agg(jsonb_build_object('name', c.name, 'subcategories',
          (select coalesce(jsonb_agg(s.name order by s.sort_order), '[]') from public.subcategories s where s.category_id = c.id)) order by c.sort_order), '[]')
        from public.categories c where c.household_id = hh and c.kind = 'expense'),
      'income_categories', (select coalesce(jsonb_agg(jsonb_build_object('name', c.name, 'subcategories',
          (select coalesce(jsonb_agg(s.name order by s.sort_order), '[]') from public.subcategories s where s.category_id = c.id)) order by c.sort_order), '[]')
        from public.categories c where c.household_id = hh and c.kind = 'income'),
      'people', (select coalesce(jsonb_agg(m.full_name order by m.sort_order), '[]')
        from public.household_members m where m.household_id = hh)
    );
  end if;

  if p_tool = 'list_recent' then
    return jsonb_build_object('ok', true, 'transactions', (
      select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc), '[]') from (
        select t.id, case when t.kind = 'income' then 'income' else 'expense' end as type,
          coalesce(p.description, t.description) as description,
          round(coalesce(p.total_amount, t.amount) / 100.0, 2) as amount,
          p.installments, t.occurred_on as date, coalesce(c.name, b.name) as paid_with, t.created_at
        from public.transactions t
        left join public.installment_plans p on p.id = t.installment_plan_id
        left join public.cards c on c.id = t.card_id
        left join public.bank_accounts b on b.id = t.bank_account_id
        where t.api_key_id = k.id and t.household_id = hh and coalesce(t.installment_number, 1) = 1
        order by t.created_at desc limit 20
      ) r));
  end if;

  if p_tool = 'undo' then
    select * into tx from public.transactions
    where id::text = a ->> 'id' and api_key_id = k.id and household_id = hh;
    if not found then
      raise exception 'Lançamento não encontrado entre os criados por este assistente.' using errcode = 'PMCP1';
    end if;
    if tx.installment_plan_id is not null then
      select count(*) into removed from public.transactions where installment_plan_id = tx.installment_plan_id;
      delete from public.installment_plans where id = tx.installment_plan_id and household_id = hh;
    else
      removed := 1;
      delete from public.transactions where id = tx.id;
    end if;
    return jsonb_build_object('ok', true, 'removed', removed, 'description', tx.description);
  end if;

  if p_tool not in ('add_expense', 'add_income') then
    raise exception 'Ferramenta desconhecida.' using errcode = 'PMCP1';
  end if;

  -- ----- add_expense / add_income -----
  is_income := p_tool = 'add_income';
  if (select count(*) from public.transactions
      where api_key_id = k.id and created_at > now() - interval '1 day' and coalesce(installment_number, 1) = 1) >= 200 then
    raise exception 'Limite de 200 lançamentos por dia atingido.' using errcode = 'PMCP1';
  end if;

  if jsonb_typeof(a -> 'amount') is distinct from 'number' or (a ->> 'amount')::numeric < 0.01 or (a ->> 'amount')::numeric > 10000000 then
    raise exception 'Informe amount em reais, como número maior que zero (ex.: 45.90).' using errcode = 'PMCP1';
  end if;
  cents := round((a ->> 'amount')::numeric * 100);
  descr := left(trim(coalesce(a ->> 'description', '')), 100);
  if descr = '' then
    raise exception 'Informe a descrição.' using errcode = 'PMCP1';
  end if;

  begin
    on_date := coalesce(nullif(a ->> 'date', '')::date, today);
  exception when others then
    raise exception 'Data inválida: use AAAA-MM-DD.' using errcode = 'PMCP1';
  end;
  if on_date not between today - 730 and today + 366 then
    raise exception 'Data fora do intervalo aceito (2 anos para trás, 1 para frente). Hoje é %.', today using errcode = 'PMCP1';
  end if;

  if jsonb_typeof(a -> 'installments') not in ('number', 'null') then
    raise exception 'installments precisa ser um número.' using errcode = 'PMCP1';
  end if;
  parcels := coalesce((a ->> 'installments')::numeric::int, 1);
  if parcels not between 1 and 72 then
    raise exception 'O número de parcelas vai de 1 a 72.' using errcode = 'PMCP1';
  end if;

  if nullif(a ->> 'card', '') is not null then
    if is_income then
      raise exception 'Ganho entra em uma conta, não em cartão de crédito.' using errcode = 'PMCP1';
    end if;
    if nullif(a ->> 'account', '') is not null then
      raise exception 'Informe card (crédito) ou account (conta/débito/Pix), não os dois.' using errcode = 'PMCP1';
    end if;
    card := public.mcp_pick((select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name)), '[]')
      from public.cards c where c.household_id = hh and c.archived_at is null), a ->> 'card', 'o cartão');
  elsif nullif(a ->> 'account', '') is not null then
    account := public.mcp_pick((select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name)), '[]')
      from public.bank_accounts b where b.household_id = hh and b.archived_at is null), a ->> 'account', 'a conta');
  else
    raise exception '%', case when is_income then 'Pergunte à pessoa em qual conta o dinheiro entrou.'
      else 'Pergunte à pessoa como foi pago: cartão de crédito (card) ou conta/débito/Pix/dinheiro (account).' end using errcode = 'PMCP1';
  end if;
  if parcels > 1 and card is null then
    raise exception 'Compra parcelada só no cartão de crédito.' using errcode = 'PMCP1';
  end if;
  if cents < parcels then
    raise exception 'Valor pequeno demais para esse número de parcelas.' using errcode = 'PMCP1';
  end if;

  if nullif(a ->> 'category', '') is not null then
    category := public.mcp_pick((select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name)), '[]')
      from public.categories c where c.household_id = hh and c.kind::text = case when is_income then 'income' else 'expense' end),
      a ->> 'category', 'a categoria');
    if nullif(a ->> 'subcategory', '') is not null then
      subcategory := public.mcp_pick((select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name)), '[]')
        from public.subcategories s where s.category_id = category), a ->> 'subcategory', 'a subcategoria');
    end if;
  end if;
  if nullif(a ->> 'person', '') is not null then
    member := public.mcp_pick((select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.full_name)), '[]')
      from public.household_members m where m.household_id = hh), a ->> 'person', 'a pessoa');
  end if;

  if card is not null then
    method := 'credit';
  elsif nullif(a ->> 'payment_method', '') is not null then
    if a ->> 'payment_method' not in ('debit', 'pix', 'cash', 'boleto', 'transfer', 'other') then
      raise exception 'payment_method inválido: use debit, pix, cash, boleto, transfer ou other.' using errcode = 'PMCP1';
    end if;
    method := (a ->> 'payment_method')::public.payment_method;
  end if;

  -- Mesmo valor em até 3 dias (ou compra parcelada de mesmo total): a pessoa confirma antes.
  if coalesce(a ->> 'confirm_duplicate', '') <> 'true' then
    select jsonb_agg(to_jsonb(s)) into similar_rows from (
      select t.description, round(t.amount / 100.0, 2) as amount, t.occurred_on as date, coalesce(c.name, b.name) as paid_with
      from public.transactions t
      left join public.cards c on c.id = t.card_id
      left join public.bank_accounts b on b.id = t.bank_account_id
      left join public.installment_plans p on p.id = t.installment_plan_id
      where t.household_id = hh
        and t.occurred_on between on_date - 3 and on_date + 3
        and case when is_income then t.kind = 'income' else t.kind in ('expense_fixed', 'expense_variable', 'card_purchase') end
        and (t.amount = cents
          or (parcels > 1 and (p.total_amount = cents or t.amount = cents / parcels)))
      order by abs(t.occurred_on - on_date) limit 5
    ) s;
    if similar_rows is not null then
      return jsonb_build_object('ok', false, 'needs_confirmation', true, 'similar', similar_rows,
        'error', 'NÃO foi lançado: já existe lançamento parecido. Mostre à pessoa e pergunte se é outro gasto; só se ela confirmar, chame de novo com confirm_duplicate = true.');
    end if;
  end if;

  note := 'Via ' || k.name || coalesce(': ' || left(nullif(trim(a ->> 'notes'), ''), 500), '');
  if parcels > 1 then
    plan := public.create_installment_purchase(card, descr, cents, parcels, on_date, category, subcategory, note, null, member);
    update public.transactions set api_key_id = k.id, payment_method = method where installment_plan_id = plan;
    select * into tx from public.transactions where installment_plan_id = plan and installment_number = 1;
  else
    insert into public.transactions (
      household_id, kind, status, amount, description, notes, occurred_on, paid_on, card_id, bank_account_id,
      category_id, subcategory_id, household_member_id, payment_method, api_key_id, created_by
    ) values (
      hh,
      (case when is_income then 'income' when card is not null then 'card_purchase' else 'expense_variable' end)::public.tx_kind,
      (case when card is null and on_date > today then 'pending' else 'paid' end)::public.tx_status,
      cents, descr, note, on_date,
      case when card is null and on_date > today then null else on_date end,
      card, account, category, subcategory, member, method, k.id, k.created_by
    ) returning * into tx;
  end if;

  return jsonb_build_object(
    'ok', true, 'id', tx.id, 'type', case when is_income then 'income' else 'expense' end,
    'description', descr, 'amount', round(cents / 100.0, 2), 'date', on_date,
    'paid_with', coalesce((select name from public.cards where id = card), (select name from public.bank_accounts where id = account)),
    'category', (select name from public.categories where id = category),
    'person', (select full_name from public.household_members where id = member),
    'status', tx.status, 'installments', parcels,
    'installment_amount', case when parcels > 1 then round((cents / parcels) / 100.0, 2) end,
    'first_invoice_month', case when card is not null then to_char(tx.competence_month, 'YYYY-MM') end
  );
exception when sqlstate 'PMCP1' then
  return jsonb_build_object('ok', false, 'error', sqlerrm);
end;
$$;

revoke execute on function public.mcp_norm(text) from public, anon, authenticated;
revoke execute on function public.mcp_pick(jsonb, text, text) from public, anon, authenticated;
revoke execute on function public.mcp_call(text, text, jsonb) from public, authenticated;
grant execute on function public.mcp_call(text, text, jsonb) to anon;

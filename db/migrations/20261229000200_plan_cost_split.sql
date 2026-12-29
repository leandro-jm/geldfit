-- migrate:up

-- Custo da iniciativa dividido em parcelas mensais: cost_date é o primeiro mês. Nulo = sai de uma vez.
alter table plan_items add column cost_months int check (cost_months between 2 and 60);
alter table plan_items add check (cost_months is null or cost_date is not null);

-- Quanto do custo previsto ainda falta em cada mês. Lançamento ligado à iniciativa abate primeiro a
-- parcela do próprio mês; o que sobrar abate as parcelas mais antigas. A soma é sempre previsto - lançado.
-- Iniciativa ligada a recorrência ou item do calendário já está na projeção por lá.
create function plan_item_costs(i plan_items) returns table (month date, amount_cents bigint)
language sql stable
as $$
  with parts as (
    select (date_trunc('month', coalesce(i.cost_date, i.end_date)) + make_interval(months => k))::date as m,
           i.budget_cents / n + (k < i.budget_cents % n)::int as due
    from (select coalesce(i.cost_months, 1) as n) x, generate_series(0, x.n - 1) k
    where i.status in ('planned', 'active') and i.budget_cents > 0
      and coalesce(i.cost_date, i.end_date) is not null
      and i.recurrence_id is null and i.seasonal_item_id is null
  ),
  spent as (
    select date_trunc('month', t.date)::date as m,
           sum(case when t.direction = 'out' then t.amount_brl_cents else -t.amount_brl_cents end) as v
    from transactions t where t.plan_item_id = i.id and t.kind = 'regular'
    group by 1
  ),
  gaps as (
    select p.m, greatest(p.due - coalesce(s.v, 0), 0) as gap, least(p.due, coalesce(s.v, 0)) as used
    from parts p left join spent s on s.m = p.m
  ),
  extra as (select coalesce((select sum(v) from spent), 0) - coalesce((select sum(used) from gaps), 0) as v)
  select g.m, greatest(least(g.gap, sum(g.gap) over (order by g.m) - e.v), 0)::bigint
  from gaps g cross join extra e
$$;
grant execute on function plan_item_costs(plan_items) to app_user, app_worker;

create or replace function project(p_ws uuid, p_months int default 24, p_account uuid default null, p_today date default null)
returns table (
  month date,
  opening_cents bigint,
  income_cents bigint,
  expense_cents bigint,
  card_bills_cents bigint,
  variable_cents bigint,
  goals_cents bigint,
  closing_cents bigint,
  closing_optimistic_cents bigint,
  closing_pessimistic_cents bigint,
  below_floor boolean
)
language plpgsql stable
as $$
declare
  s workspace_settings%rowtype;
  v_today date;
  v_m0 date;
  v_end date;
  v_accts uuid[];
  v_cards uuid[];
  v_s0 bigint;
  v_hist_start date;
  v_hist_months int;
  v_window int;
  v_var bigint := 0;
  v_var_spent bigint := 0;
  v_max_single bigint := 0;
  v_consolidated boolean := p_account is null;
begin
  select * into s from workspace_settings ws where ws.workspace_id = p_ws;
  if not found then
    s.balance_floor_cents := 0; s.variable_window_months := 3; s.variable_monthly_cents := 0;
    s.optimistic_factor := 0.85; s.pessimistic_factor := 1.15;
  end if;
  v_today := coalesce(p_today, ws_today(p_ws));
  v_m0 := date_trunc('month', v_today)::date;
  v_end := (v_m0 + make_interval(months => p_months))::date;

  select coalesce(array_agg(a.id), '{}') into v_accts from accounts a
  where a.workspace_id = p_ws and a.archived_at is null and a.type <> 'investment'
    and (p_account is null or a.id = p_account);

  select coalesce(array_agg(c.id), '{}') into v_cards from cards c
  where c.workspace_id = p_ws and (p_account is null or c.account_id = p_account);

  select coalesce(sum(account_balance_brl(x, v_today)), 0)::bigint into v_s0 from unnest(v_accts) x;

  if v_consolidated then
    select date_trunc('month', min(t.date))::date into v_hist_start from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and t.date < v_m0;
    v_hist_months := coalesce((extract(year from age(v_m0, v_hist_start)) * 12 + extract(month from age(v_m0, v_hist_start)))::int, 0);

    if v_hist_months < 2 then
      v_var := s.variable_monthly_cents;
    else
      v_window := least(s.variable_window_months, v_hist_months);
      select coalesce(sum(t.amount_brl_cents), 0) / v_window into v_var from transactions t
      where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
        and t.date >= (v_m0 - make_interval(months => v_window))::date and t.date < v_m0;
    end if;

    select coalesce(sum(t.amount_brl_cents), 0) into v_var_spent from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
      and t.date >= v_m0 and t.date <= v_today;

    select coalesce(max(t.amount_brl_cents), 0) into v_max_single from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
      and t.date >= (v_m0 - interval '6 months')::date and t.date <= v_today;
  end if;

  return query
  with months as (
    select gs::date as m, row_number() over (order by gs) - 1 as idx
    from generate_series(v_m0, (v_end - interval '1 month')::date, interval '1 month') gs
  ),
  -- Fluxos de conta conhecidos: agendados, futuros, e agendados vencidos (entram no mês corrente)
  known as (
    select case when t.date < v_today then v_m0 else date_trunc('month', t.date)::date end as m,
           sum(case when t.direction = 'in' then t.amount_brl_cents else 0 end) as inc,
           sum(case when t.direction = 'out' then t.amount_brl_cents else 0 end) as exp
    from transactions t
    where t.account_id = any(v_accts)
      and (t.status = 'scheduled' or t.date > v_today)
      and t.kind <> 'card_payment'
      and t.date < v_end
      -- transferência entre contas do escopo não altera o saldo consolidado
      and not (t.kind = 'transfer' and exists (
        select 1 from transactions t2 where t2.transfer_id = t.transfer_id and t2.id <> t.id and t2.account_id = any(v_accts)))
    group by 1
  ),
  planned as (
    select case when p.date < v_today then v_m0 else date_trunc('month', p.date)::date end as m,
           sum(case when p.direction = 'in' then p.amount_cents else 0 end) as inc,
           sum(case when p.direction = 'out' then p.amount_cents else 0 end) as exp
    from planned_cashflows p
    where v_consolidated and p.workspace_id = p_ws and p.date >= v_m0 and p.date < v_end
    group by 1
  ),
  bills as (
    select case when st.due_date < v_today then v_m0 else date_trunc('month', st.due_date)::date end as m,
           sum(greatest(st.total_cents - st.paid_cents, 0)) as amt
    from card_statement_totals st
    where st.card_id = any(v_cards) and st.status <> 'paid' and st.due_date < v_end
      -- faturas vencidas e não pagas entram no mês corrente, mas só as recentes (até 40 dias),
      -- para que faturas antigas sem pagamento registrado não distorçam a projeção
      and st.due_date >= least(v_m0, v_today - 40)
    group by 1
  ),
  -- Aporte de cada meta, mês a mês, até o prazo ou até o alvo ser atingido
  goal_flows as (
    select g.id as goal_id, mo.m, g.monthly_contribution_cents as amt
    from months mo
    join goals g on v_consolidated and g.workspace_id = p_ws and g.status = 'active' and g.monthly_contribution_cents > 0
      and mo.m >= date_trunc('month', g.start_month)
      and (g.target_date is null or mo.m <= date_trunc('month', g.target_date))
      -- para quando o alvo for atingido
      and g.saved_cents + g.monthly_contribution_cents * (
            (extract(year from age(mo.m, greatest(v_m0, date_trunc('month', g.start_month)::date))) * 12
             + extract(month from age(mo.m, greatest(v_m0, date_trunc('month', g.start_month)::date))))::bigint
          ) < g.target_cents
  ),
  -- Plano do Ano: custo previsto que ainda não virou lançamento, no mês do gasto. Iniciativa ligada a
  -- recorrência ou item do calendário já está na projeção por lá.
  plan_costs as (
    select i.goal_id, greatest(v_m0, c.month) as m, c.amount_cents as amt
    from plan_items i cross join lateral plan_item_costs(i) c
    where v_consolidated and i.workspace_id = p_ws
  ),
  plan_months as (select pc.m, sum(pc.amt) as amt from plan_costs pc group by pc.m),
  -- Gastos das iniciativas com meta: os que ainda vão sair do saldo (m preenchido) e os que já saíram (m nulo)
  goal_spend as (
    select pc.goal_id, pc.m, pc.amt from plan_costs pc where pc.goal_id is not null and pc.amt > 0
    union all
    select i.goal_id,
           case when t.account_id is not null and (t.status = 'scheduled' or t.date > v_today)
                  then greatest(v_m0, date_trunc('month', t.date)::date)
                when st.id is not null and st.status <> 'paid'
                  then greatest(v_m0, date_trunc('month', st.due_date)::date) end,
           t.amount_brl_cents
    from plan_items i
    join transactions t on t.plan_item_id = i.id and t.direction = 'out' and t.kind = 'regular'
    left join card_statement_totals st on st.id = t.card_statement_id
    where v_consolidated and i.workspace_id = p_ws and i.goal_id is not null
  ),
  -- Quanto da meta existe em cada mês fora do saldo: o que está em conta de investimento mais os aportes
  -- futuros. Guardado em conta corrente já está no saldo inicial, então não volta de novo.
  goal_cum as (
    select g.id as goal_id, mo.m,
      (case when a.type = 'investment' then greatest(g.saved_cents - coalesce((
          select sum(gs.amt) from goal_spend gs where gs.goal_id = g.id and gs.m is null), 0), 0) else 0 end)
        + coalesce((select sum(gf.amt) from goal_flows gf where gf.goal_id = g.id and gf.m <= mo.m), 0) as acc,
      coalesce((select sum(gs.amt) from goal_spend gs where gs.goal_id = g.id and gs.m <= mo.m), 0) as spent
    from goals g
    cross join months mo
    left join accounts a on a.id = g.account_id
    where v_consolidated and g.workspace_id = p_ws and g.status in ('active', 'done')
      and exists (select 1 from goal_spend gs where gs.goal_id = g.id and gs.m is not null)
  ),
  -- O gasto usa o dinheiro da meta: o que foi separado volta no mês em que é gasto (sem contar duas vezes)
  goal_release as (
    select r.m, sum(r.used - r.prev) as amt
    from (
      select gc.m, least(gc.acc, gc.spent) as used,
             coalesce(lag(least(gc.acc, gc.spent)) over (partition by gc.goal_id order by gc.m), 0) as prev
      from goal_cum gc
    ) r
    group by r.m
  ),
  goal_months as (
    select x.m, sum(x.amt) as amt
    from (select gf.m, gf.amt from goal_flows gf union all select gr.m, -gr.amt from goal_release gr) x
    group by x.m
  ),
  flows as (
    select mo.m, mo.idx,
      (coalesce(k.inc, 0) + coalesce(p.inc, 0))::bigint as inc,
      (coalesce(k.exp, 0) + coalesce(p.exp, 0) + coalesce(pm.amt, 0))::bigint as exp,
      coalesce(b.amt, 0)::bigint as bills,
      (case when not v_consolidated then 0
            when mo.idx = 0 then greatest(v_var - v_var_spent, 0)
            else v_var end)::bigint as var,
      coalesce(gm.amt, 0)::bigint as goals
    from months mo
    left join known k on k.m = mo.m
    left join planned p on p.m = mo.m
    left join plan_months pm on pm.m = mo.m
    left join bills b on b.m = mo.m
    left join goal_months gm on gm.m = mo.m
  ),
  calc as (
    select f.*,
      f.inc - f.exp - f.bills - f.var - f.goals as net,
      f.inc - f.exp - f.bills - round(f.var * s.optimistic_factor)::bigint - f.goals as net_opt,
      f.inc - f.exp - f.bills
        - (case when v_consolidated then round(f.var * s.pessimistic_factor)::bigint + v_max_single else 0 end)
        - f.goals as net_pes
    from flows f
  ),
  cum as (
    select c.*,
      v_s0 + sum(c.net) over w as close_base,
      v_s0 + sum(c.net_opt) over w as close_opt,
      v_s0 + sum(c.net_pes) over w as close_pes
    from calc c
    window w as (order by c.m rows between unbounded preceding and current row)
  )
  select cum.m, (cum.close_base - cum.net)::bigint, cum.inc, cum.exp, cum.bills, cum.var, cum.goals,
         cum.close_base::bigint, cum.close_opt::bigint, cum.close_pes::bigint,
         cum.close_base < s.balance_floor_cents
  from cum order by cum.m;
end $$;

-- migrate:down
create or replace function project(p_ws uuid, p_months int default 24, p_account uuid default null, p_today date default null)
returns table (
  month date,
  opening_cents bigint,
  income_cents bigint,
  expense_cents bigint,
  card_bills_cents bigint,
  variable_cents bigint,
  goals_cents bigint,
  closing_cents bigint,
  closing_optimistic_cents bigint,
  closing_pessimistic_cents bigint,
  below_floor boolean
)
language plpgsql stable
as $$
declare
  s workspace_settings%rowtype;
  v_today date;
  v_m0 date;
  v_end date;
  v_accts uuid[];
  v_cards uuid[];
  v_s0 bigint;
  v_hist_start date;
  v_hist_months int;
  v_window int;
  v_var bigint := 0;
  v_var_spent bigint := 0;
  v_max_single bigint := 0;
  v_consolidated boolean := p_account is null;
begin
  select * into s from workspace_settings ws where ws.workspace_id = p_ws;
  if not found then
    s.balance_floor_cents := 0; s.variable_window_months := 3; s.variable_monthly_cents := 0;
    s.optimistic_factor := 0.85; s.pessimistic_factor := 1.15;
  end if;
  v_today := coalesce(p_today, ws_today(p_ws));
  v_m0 := date_trunc('month', v_today)::date;
  v_end := (v_m0 + make_interval(months => p_months))::date;

  select coalesce(array_agg(a.id), '{}') into v_accts from accounts a
  where a.workspace_id = p_ws and a.archived_at is null and a.type <> 'investment'
    and (p_account is null or a.id = p_account);

  select coalesce(array_agg(c.id), '{}') into v_cards from cards c
  where c.workspace_id = p_ws and (p_account is null or c.account_id = p_account);

  select coalesce(sum(account_balance_brl(x, v_today)), 0)::bigint into v_s0 from unnest(v_accts) x;

  if v_consolidated then
    select date_trunc('month', min(t.date))::date into v_hist_start from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and t.date < v_m0;
    v_hist_months := coalesce((extract(year from age(v_m0, v_hist_start)) * 12 + extract(month from age(v_m0, v_hist_start)))::int, 0);

    if v_hist_months < 2 then
      v_var := s.variable_monthly_cents;
    else
      v_window := least(s.variable_window_months, v_hist_months);
      select coalesce(sum(t.amount_brl_cents), 0) / v_window into v_var from transactions t
      where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
        and t.date >= (v_m0 - make_interval(months => v_window))::date and t.date < v_m0;
    end if;

    select coalesce(sum(t.amount_brl_cents), 0) into v_var_spent from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
      and t.date >= v_m0 and t.date <= v_today;

    select coalesce(max(t.amount_brl_cents), 0) into v_max_single from transactions t
    where t.workspace_id = p_ws and t.status = 'posted' and is_variable_expense(t)
      and t.date >= (v_m0 - interval '6 months')::date and t.date <= v_today;
  end if;

  return query
  with months as (
    select gs::date as m, row_number() over (order by gs) - 1 as idx
    from generate_series(v_m0, (v_end - interval '1 month')::date, interval '1 month') gs
  ),
  -- Fluxos de conta conhecidos: agendados, futuros, e agendados vencidos (entram no mês corrente)
  known as (
    select case when t.date < v_today then v_m0 else date_trunc('month', t.date)::date end as m,
           sum(case when t.direction = 'in' then t.amount_brl_cents else 0 end) as inc,
           sum(case when t.direction = 'out' then t.amount_brl_cents else 0 end) as exp
    from transactions t
    where t.account_id = any(v_accts)
      and (t.status = 'scheduled' or t.date > v_today)
      and t.kind <> 'card_payment'
      and t.date < v_end
      -- transferência entre contas do escopo não altera o saldo consolidado
      and not (t.kind = 'transfer' and exists (
        select 1 from transactions t2 where t2.transfer_id = t.transfer_id and t2.id <> t.id and t2.account_id = any(v_accts)))
    group by 1
  ),
  planned as (
    select case when p.date < v_today then v_m0 else date_trunc('month', p.date)::date end as m,
           sum(case when p.direction = 'in' then p.amount_cents else 0 end) as inc,
           sum(case when p.direction = 'out' then p.amount_cents else 0 end) as exp
    from planned_cashflows p
    where v_consolidated and p.workspace_id = p_ws and p.date >= v_m0 and p.date < v_end
    group by 1
  ),
  bills as (
    select case when st.due_date < v_today then v_m0 else date_trunc('month', st.due_date)::date end as m,
           sum(greatest(st.total_cents - st.paid_cents, 0)) as amt
    from card_statement_totals st
    where st.card_id = any(v_cards) and st.status <> 'paid' and st.due_date < v_end
      -- faturas vencidas e não pagas entram no mês corrente, mas só as recentes (até 40 dias),
      -- para que faturas antigas sem pagamento registrado não distorçam a projeção
      and st.due_date >= least(v_m0, v_today - 40)
    group by 1
  ),
  -- Aporte de cada meta, mês a mês, até o prazo ou até o alvo ser atingido
  goal_flows as (
    select g.id as goal_id, mo.m, g.monthly_contribution_cents as amt
    from months mo
    join goals g on v_consolidated and g.workspace_id = p_ws and g.status = 'active' and g.monthly_contribution_cents > 0
      and mo.m >= date_trunc('month', g.start_month)
      and (g.target_date is null or mo.m <= date_trunc('month', g.target_date))
      -- para quando o alvo for atingido
      and g.saved_cents + g.monthly_contribution_cents * (
            (extract(year from age(mo.m, greatest(v_m0, date_trunc('month', g.start_month)::date))) * 12
             + extract(month from age(mo.m, greatest(v_m0, date_trunc('month', g.start_month)::date))))::bigint
          ) < g.target_cents
  ),
  -- Plano do Ano: custo previsto que ainda não virou lançamento, no mês do gasto. Iniciativa ligada a
  -- recorrência ou item do calendário já está na projeção por lá.
  plan_costs as (
    select i.goal_id, greatest(v_m0, date_trunc('month', coalesce(i.cost_date, i.end_date))::date) as m,
           greatest(i.budget_cents - coalesce((
             select sum(case when t.direction = 'out' then t.amount_brl_cents else -t.amount_brl_cents end)
             from transactions t where t.plan_item_id = i.id and t.kind = 'regular'), 0), 0)::bigint as amt
    from plan_items i
    where v_consolidated and i.workspace_id = p_ws and i.status in ('planned', 'active') and i.budget_cents > 0
      and coalesce(i.cost_date, i.end_date) is not null and i.recurrence_id is null and i.seasonal_item_id is null
  ),
  plan_months as (select pc.m, sum(pc.amt) as amt from plan_costs pc group by pc.m),
  -- Gastos das iniciativas com meta: os que ainda vão sair do saldo (m preenchido) e os que já saíram (m nulo)
  goal_spend as (
    select pc.goal_id, pc.m, pc.amt from plan_costs pc where pc.goal_id is not null and pc.amt > 0
    union all
    select i.goal_id,
           case when t.account_id is not null and (t.status = 'scheduled' or t.date > v_today)
                  then greatest(v_m0, date_trunc('month', t.date)::date)
                when st.id is not null and st.status <> 'paid'
                  then greatest(v_m0, date_trunc('month', st.due_date)::date) end,
           t.amount_brl_cents
    from plan_items i
    join transactions t on t.plan_item_id = i.id and t.direction = 'out' and t.kind = 'regular'
    left join card_statement_totals st on st.id = t.card_statement_id
    where v_consolidated and i.workspace_id = p_ws and i.goal_id is not null
  ),
  -- Quanto da meta existe em cada mês fora do saldo: o que está em conta de investimento mais os aportes
  -- futuros. Guardado em conta corrente já está no saldo inicial, então não volta de novo.
  goal_cum as (
    select g.id as goal_id, mo.m,
      (case when a.type = 'investment' then greatest(g.saved_cents - coalesce((
          select sum(gs.amt) from goal_spend gs where gs.goal_id = g.id and gs.m is null), 0), 0) else 0 end)
        + coalesce((select sum(gf.amt) from goal_flows gf where gf.goal_id = g.id and gf.m <= mo.m), 0) as acc,
      coalesce((select sum(gs.amt) from goal_spend gs where gs.goal_id = g.id and gs.m <= mo.m), 0) as spent
    from goals g
    cross join months mo
    left join accounts a on a.id = g.account_id
    where v_consolidated and g.workspace_id = p_ws and g.status in ('active', 'done')
      and exists (select 1 from goal_spend gs where gs.goal_id = g.id and gs.m is not null)
  ),
  -- O gasto usa o dinheiro da meta: o que foi separado volta no mês em que é gasto (sem contar duas vezes)
  goal_release as (
    select r.m, sum(r.used - r.prev) as amt
    from (
      select gc.m, least(gc.acc, gc.spent) as used,
             coalesce(lag(least(gc.acc, gc.spent)) over (partition by gc.goal_id order by gc.m), 0) as prev
      from goal_cum gc
    ) r
    group by r.m
  ),
  goal_months as (
    select x.m, sum(x.amt) as amt
    from (select gf.m, gf.amt from goal_flows gf union all select gr.m, -gr.amt from goal_release gr) x
    group by x.m
  ),
  flows as (
    select mo.m, mo.idx,
      (coalesce(k.inc, 0) + coalesce(p.inc, 0))::bigint as inc,
      (coalesce(k.exp, 0) + coalesce(p.exp, 0) + coalesce(pm.amt, 0))::bigint as exp,
      coalesce(b.amt, 0)::bigint as bills,
      (case when not v_consolidated then 0
            when mo.idx = 0 then greatest(v_var - v_var_spent, 0)
            else v_var end)::bigint as var,
      coalesce(gm.amt, 0)::bigint as goals
    from months mo
    left join known k on k.m = mo.m
    left join planned p on p.m = mo.m
    left join plan_months pm on pm.m = mo.m
    left join bills b on b.m = mo.m
    left join goal_months gm on gm.m = mo.m
  ),
  calc as (
    select f.*,
      f.inc - f.exp - f.bills - f.var - f.goals as net,
      f.inc - f.exp - f.bills - round(f.var * s.optimistic_factor)::bigint - f.goals as net_opt,
      f.inc - f.exp - f.bills
        - (case when v_consolidated then round(f.var * s.pessimistic_factor)::bigint + v_max_single else 0 end)
        - f.goals as net_pes
    from flows f
  ),
  cum as (
    select c.*,
      v_s0 + sum(c.net) over w as close_base,
      v_s0 + sum(c.net_opt) over w as close_opt,
      v_s0 + sum(c.net_pes) over w as close_pes
    from calc c
    window w as (order by c.m rows between unbounded preceding and current row)
  )
  select cum.m, (cum.close_base - cum.net)::bigint, cum.inc, cum.exp, cum.bills, cum.var, cum.goals,
         cum.close_base::bigint, cum.close_opt::bigint, cum.close_pes::bigint,
         cum.close_base < s.balance_floor_cents
  from cum order by cum.m;
end $$;

drop function plan_item_costs(plan_items);
alter table plan_items drop column cost_months;

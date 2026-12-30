import {
  diffDays,
  fold,
  formatBRL,
  formatDateBR,
  goalPlan,
  habitProgress,
  monthLabel,
  startOfMonth,
  type PlanAreaDTO,
  type PlanDTO,
  type PlanInsightDTO,
  type PlanItemDTO,
  type PlanMonthDTO,
  type ProjectionDTO,
  type SeasonalScheduleEntry,
} from '@sf/shared';
import { sql, type Tx } from '@sf/db';
import type { Actor } from '../context.js';
import { AppError, notFound } from '../lib/errors.js';
import { computeProjection } from './projection.js';
import { AmbiguityError } from './resolve.js';

/** Sem registro nem alteração por este tempo, a iniciativa em andamento está parada. */
const STALLED_DAYS = 30;
/** Acima disso, a área tem frentes demais abertas ao mesmo tempo. */
const AREA_LIMIT = 5;
/** Parte do custo do ano num mês só que já merece aviso. */
const CONCENTRATION = 0.4;

const isOpen = (i: Pick<PlanItemDTO, 'status'>) => i.status === 'planned' || i.status === 'active';
const isoDay = (d: Date | string, tz = 'America/Sao_Paulo') =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(d));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const listTitles = (titles: string[], max = 4) => {
  const shown = titles.slice(0, max);
  const rest = titles.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} e mais ${rest}`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} e ${shown.at(-1)}` : (shown[0] ?? '');
};

/** Quanto do custo previsto ainda não virou lançamento. */
export const remainingCost = (i: Pick<PlanItemDTO, 'budgetCents' | 'spentCents' | 'scheduledCents'>) =>
  Math.max(0, (i.budgetCents ?? 0) - i.spentCents - i.scheduledCents);
/** Recorrência e item do calendário já entram na projeção por conta própria. */
const costElsewhere = (i: PlanItemDTO) => Boolean(i.recurrence || i.seasonal);

/** Áreas e iniciativas do ano que o usuário pode ver: as dele e as compartilhadas pelos outros membros. */
export async function loadPlan(
  tx: Tx,
  actor: Pick<Actor, 'userId' | 'workspaceId'>,
  year: number,
  today: string,
): Promise<{ areas: PlanAreaDTO[]; items: PlanItemDTO[] }> {
  const ws = actor.workspaceId;
  const areaRows = await tx
    .selectFrom('planAreas as a')
    .leftJoin('authUser as u', 'u.id', 'a.ownerUserId')
    .select(['a.id', 'a.name', 'a.color', 'a.position', 'a.ownerUserId', 'u.name as ownerName'])
    .where('a.workspaceId', '=', ws)
    .where('a.year', '=', year)
    .orderBy('a.position')
    .orderBy('a.createdAt')
    .execute();
  const areas = areaRows
    .map((a) => ({
      id: a.id,
      name: a.name,
      color: a.color as PlanAreaDTO['color'],
      position: a.position,
      mine: a.ownerUserId === actor.userId,
      ownerName: a.ownerName ?? '',
    }))
    .sort((a, b) => Number(b.mine) - Number(a.mine));
  if (!areas.length) return { areas, items: [] };

  const rows = await tx
    .selectFrom('planItems as i')
    .leftJoin('goals as g', 'g.id', 'i.goalId')
    .leftJoin('recurrences as r', 'r.id', 'i.recurrenceId')
    .leftJoin('seasonalItems as s', 's.id', 'i.seasonalItemId')
    .selectAll('i')
    .select([
      'g.name as goalName',
      'g.savedCents',
      'g.targetCents',
      'g.monthlyContributionCents',
      'g.startMonth',
      'g.targetDate',
      'r.description as recDescription',
      'r.amountCents as recAmount',
      's.label as seasonalLabel',
      's.status as seasonalStatus',
      's.schedule as seasonalSchedule',
    ])
    .where('i.workspaceId', '=', ws)
    .where(
      'i.areaId',
      'in',
      areas.map((a) => a.id),
    )
    .orderBy(sql`coalesce(i.start_date, i.cost_date, i.end_date)`, (o) => o.asc().nullsLast())
    .orderBy('i.createdAt')
    .orderBy('i.id')
    .execute();
  if (!rows.length) return { areas, items: [] };
  const ids = rows.map((r) => r.id);

  const spend = await sql<{ id: string; spent: number; scheduled: number }>`
    select plan_item_id as id,
      coalesce(sum(v) filter (where posted), 0)::bigint as spent,
      coalesce(sum(v) filter (where not posted), 0)::bigint as scheduled
    from (select t.plan_item_id, t.status = 'posted' and t.date <= ${today}::date as posted,
                 case when t.direction = 'out' then t.amount_brl_cents else -t.amount_brl_cents end as v
          from transactions t
          where t.workspace_id = ${ws}::uuid and t.kind = 'regular' and t.plan_item_id = any(${ids}::uuid[])) x
    group by 1`.execute(tx);
  const spendBy = new Map(spend.rows.map((s) => [s.id, s]));
  const checkins = await tx
    .selectFrom('planCheckins')
    .select(['itemId', 'date', 'progressPct'])
    .where('itemId', 'in', ids)
    .orderBy('date')
    .orderBy('createdAt')
    .execute();
  const subtasks = await tx
    .selectFrom('planSubtasks')
    .select(['id', 'itemId', 'title', 'dueDate', 'doneAt', 'updatedAt'])
    .where('itemId', 'in', ids)
    .orderBy('position')
    .orderBy('createdAt')
    .execute();
  const subtasksBy = new Map<string, typeof subtasks>();
  for (const s of subtasks) subtasksBy.set(s.itemId, [...(subtasksBy.get(s.itemId) ?? []), s]);
  const byItem = new Map<string, typeof checkins>();
  for (const c of checkins) byItem.set(c.itemId, [...(byItem.get(c.itemId) ?? []), c]);

  const items = rows.map((r): PlanItemDTO => {
    const cs = byItem.get(r.id) ?? [];
    const since = r.startDate ?? isoDay(r.createdAt);
    const subs = subtasksBy.get(r.id) ?? [];
    const touched = [r, ...subs]
      .map((x) => isoDay(x.updatedAt))
      .sort()
      .at(-1)!;
    const last = cs.at(-1)?.date;
    const schedule = (r.seasonalSchedule ?? []) as unknown as SeasonalScheduleEntry[];
    return {
      id: r.id,
      areaId: r.areaId,
      title: r.title,
      kind: r.kind as PlanItemDTO['kind'],
      status: r.status as PlanItemDTO['status'],
      visibility: r.visibility as PlanItemDTO['visibility'],
      mine: r.ownerUserId === actor.userId,
      startDate: r.startDate,
      endDate: r.endDate,
      costDate: r.costDate,
      costMonths: r.costMonths,
      nextStep: r.nextStep,
      notes: r.notes,
      habit:
        r.habitTarget && r.habitPeriod
          ? habitProgress(
              cs.map((c) => c.date),
              r.habitTarget,
              r.habitPeriod as 'week' | 'month',
              since,
              today,
            )
          : null,
      budgetCents: r.budgetCents,
      spentCents: Number(spendBy.get(r.id)?.spent ?? 0),
      scheduledCents: Number(spendBy.get(r.id)?.scheduled ?? 0),
      goal:
        r.goalId && r.goalName !== null
          ? {
              id: r.goalId,
              name: r.goalName,
              savedCents: r.savedCents!,
              targetCents: r.targetCents!,
              monthlyCents: r.monthlyContributionCents!,
              plan: goalPlan(
                {
                  targetCents: r.targetCents!,
                  savedCents: r.savedCents!,
                  monthlyContributionCents: r.monthlyContributionCents!,
                  startMonth: r.startMonth!,
                  targetDate: r.targetDate,
                },
                today,
              ),
            }
          : null,
      recurrence:
        r.recurrenceId && r.recDescription !== null
          ? { id: r.recurrenceId, description: r.recDescription, amountCents: r.recAmount! }
          : null,
      seasonal:
        r.seasonalItemId && r.seasonalLabel !== null
          ? {
              id: r.seasonalItemId,
              label: r.seasonalLabel,
              confirmed: r.seasonalStatus === 'confirmed',
              totalCents: schedule.reduce((a, e) => a + e.amountCents, 0),
            }
          : null,
      progressPct: cs.filter((c) => c.progressPct !== null).at(-1)?.progressPct ?? null,
      lastActivity: last && last > touched ? last : touched,
      checkins: cs.length,
      subtasks: subs.map((s) => ({ id: s.id, title: s.title, dueDate: s.dueDate, done: Boolean(s.doneAt) })),
    };
  });
  return { areas, items };
}

/** Plano completo do ano: iniciativas, custo por mês com o saldo projetado e os avisos. */
export async function yearPlan(
  tx: Tx,
  actor: Pick<Actor, 'userId' | 'workspaceId'>,
  year: number,
  today: string,
): Promise<PlanDTO> {
  const { areas, items } = await loadPlan(tx, actor, year, today);
  const projection = await computeProjection(tx, actor.workspaceId, { today });
  const months = await monthCosts(tx, actor.workspaceId, year, today, items, projection);
  return {
    year,
    today,
    areas,
    items,
    months,
    totalCents: months.reduce((a, m) => a + m.costCents, 0),
    insights: planInsights({ today, areas, items, months, floorCents: projection.floorCents }),
  };
}

async function monthCosts(
  tx: Tx,
  ws: string,
  year: number,
  today: string,
  items: PlanItemDTO[],
  projection: ProjectionDTO,
): Promise<PlanMonthDTO[]> {
  const live = items.filter((i) => i.status !== 'cancelled');
  const cost = new Map<string, Map<string, number>>(); // mês → iniciativa → centavos
  const add = (month: string, id: string, cents: number) => {
    if (!cents || Number(month.slice(0, 4)) !== year) return;
    const m = cost.get(month) ?? new Map<string, number>();
    m.set(id, (m.get(id) ?? 0) + cents);
    cost.set(month, m);
  };
  const ids = live.map((i) => i.id);
  if (ids.length) {
    // lançamentos ligados à iniciativa e ocorrências da recorrência dela (sem repetir o que está nos dois)
    const rows = await sql<{ id: string; month: string; cents: number }>`
      select i.id, date_trunc('month', t.date)::date::text as month,
             sum(case when t.direction = 'out' then t.amount_brl_cents else -t.amount_brl_cents end)::bigint as cents
      from plan_items i
      join transactions t on t.workspace_id = i.workspace_id and t.kind = 'regular'
        and (t.plan_item_id = i.id or (t.recurrence_id = i.recurrence_id and t.plan_item_id is null))
      where i.id = any(${ids}::uuid[])
        and t.date >= make_date(${year}::int, 1, 1) and t.date < make_date(${year}::int + 1, 1, 1)
      group by 1, 2`.execute(tx);
    for (const r of rows.rows) add(r.month, r.id, Number(r.cents));
    const seasonal = live.filter((i) => i.seasonal);
    if (seasonal.length) {
      const sched = await tx
        .selectFrom('seasonalItems')
        .select(['id', 'schedule', 'kind'])
        .where(
          'id',
          'in',
          seasonal.map((i) => i.seasonal!.id),
        )
        .execute();
      for (const i of seasonal)
        for (const s of sched.filter((x) => x.id === i.seasonal!.id && x.kind === 'expense'))
          for (const e of s.schedule as unknown as SeasonalScheduleEntry[])
            add(`${year}-${String(e.month).padStart(2, '0')}-01`, i.id, e.amountCents);
    }
  }
  const m0 = startOfMonth(today);
  if (ids.length) {
    // o que falta gastar, mês a mês: a mesma conta da projeção
    const due = await sql<{ id: string; month: string; cents: number }>`
      select i.id, greatest(c.month, ${m0}::date)::text as month, c.amount_cents as cents
      from plan_items i cross join lateral plan_item_costs(i) c
      where i.id = any(${ids}::uuid[])`.execute(tx);
    for (const r of due.rows) add(r.month, r.id, Number(r.cents));
  }
  const title = new Map(items.map((i) => [i.id, i.title]));
  const closing = new Map(projection.months.map((m) => [m.month, m]));
  return Array.from({ length: 12 }, (_, k) => {
    const month = `${year}-${String(k + 1).padStart(2, '0')}-01`;
    const list = [...(cost.get(month) ?? new Map<string, number>()).entries()]
      .map(([id, cents]) => ({ id, title: title.get(id)!, cents }))
      .sort((a, b) => b.cents - a.cents);
    const p = closing.get(month);
    return {
      month,
      costCents: list.reduce((a, x) => a + x.cents, 0),
      items: list,
      closingCents: p?.closingCents ?? null,
      belowFloor: p?.belowFloor ?? false,
    };
  });
}

/** Avisos com números calculados aqui; o modelo só explica. */
export function planInsights(p: {
  today: string;
  areas: PlanAreaDTO[];
  items: PlanItemDTO[];
  months: PlanMonthDTO[];
  floorCents: number;
}): PlanInsightDTO[] {
  const out: PlanInsightDTO[] = [];
  const m0 = startOfMonth(p.today);
  // os avisos de execução são sobre o plano da própria pessoa; os de dinheiro olham tudo o que ela vê
  const mine = p.items.filter((i) => i.mine);
  const open = mine.filter(isOpen);
  const months = p.months.filter((m) => m.month >= m0);

  const broke = months.find((m) => m.belowFloor && m.costCents > 0);
  if (broke) {
    const gap = p.floorCents - broke.closingCents!;
    out.push({
      rule: 'below_floor',
      severity: 'critical',
      title: `O plano não cabe em ${monthLabel(broke.month, true)}`,
      message: `O mês fecha em ${formatBRL(broke.closingCents!)}, ${formatBRL(gap)} abaixo do piso, com ${formatBRL(broke.costCents)} do plano: ${listTitles(broke.items.map((i) => i.title))}.`,
      itemIds: broke.items.map((i) => i.id),
    });
  }
  const total = months.reduce((a, m) => a + m.costCents, 0);
  const top = months.reduce<PlanMonthDTO | null>((a, m) => (!a || m.costCents > a.costCents ? m : a), null);
  if (top && top !== broke && top.items.length > 1 && total > 0 && top.costCents / total >= CONCENTRATION)
    out.push({
      rule: 'month_concentration',
      severity: 'warning',
      title: `${cap(monthLabel(top.month, true))} concentra o custo do plano`,
      message: `${listTitles(top.items.map((i) => i.title))} somam ${formatBRL(top.costCents)}, ${Math.round((top.costCents / total) * 100)}% do que falta gastar no ano.`,
      itemIds: top.items.map((i) => i.id),
    });

  const goals = new Map<string, PlanItemDTO[]>();
  for (const i of open.filter((x) => x.goal && ['behind', 'overdue'].includes(x.goal.plan.status)))
    goals.set(i.goal!.id, [...(goals.get(i.goal!.id) ?? []), i]);
  for (const list of goals.values()) {
    const g = list[0]!.goal!;
    out.push({
      rule: 'goal_behind',
      severity: 'warning',
      title: `Meta atrasada: ${g.name}`,
      message:
        g.plan.status === 'overdue'
          ? `O prazo passou e faltam ${formatBRL(g.plan.remainingCents)}.`
          : `Faltam ${formatBRL(g.plan.remainingCents)}. Para chegar no prazo, guarde ${formatBRL(g.plan.recommendedMonthlyCents!)} por mês (hoje: ${formatBRL(g.monthlyCents)}).`,
      itemIds: list.map((i) => i.id),
    });
  }
  for (const i of mine) {
    const used = i.spentCents + i.scheduledCents;
    if (i.status !== 'cancelled' && i.budgetCents && used > i.budgetCents)
      out.push({
        rule: 'over_budget',
        severity: 'warning',
        title: `${i.title} passou do previsto`,
        message: `Já são ${formatBRL(used)} de ${formatBRL(i.budgetCents)} previstos.`,
        itemIds: [i.id],
      });
  }

  const overdue = open.filter((i) => i.kind !== 'habit' && i.endDate && i.endDate < p.today);
  if (overdue.length)
    out.push({
      rule: 'overdue',
      severity: 'warning',
      title: plural(overdue.length, 'iniciativa com prazo vencido', 'iniciativas com prazo vencido'),
      message: `${listTitles(overdue.map((i) => `${i.title} (${formatDateBR(i.endDate!)})`))}. Conclua, adie ou cancele.`,
      itemIds: overdue.map((i) => i.id),
    });
  const lateSubs = open.flatMap((i) =>
    i.subtasks
      .filter((s) => !s.done && s.dueDate && s.dueDate < p.today)
      .map((s) => ({ itemId: i.id, text: `${s.title} (${i.title}, ${formatDateBR(s.dueDate!)})` })),
  );
  if (lateSubs.length)
    out.push({
      rule: 'subtask_overdue',
      severity: 'warning',
      title: plural(lateSubs.length, 'subtarefa com prazo vencido', 'subtarefas com prazo vencido'),
      message: `${listTitles(lateSubs.map((s) => s.text))}.`,
      itemIds: [...new Set(lateSubs.map((s) => s.itemId))],
    });
  const late = open.filter(
    (i) => i.habit && i.status === 'active' && i.habit.previous !== null && i.habit.previous < i.habit.target,
  );
  if (late.length)
    out.push({
      rule: 'habit_behind',
      severity: 'info',
      title: plural(late.length, 'hábito abaixo da meta', 'hábitos abaixo da meta'),
      message: `${listTitles(late.map((i) => `${i.title}: ${i.habit!.previous} de ${i.habit!.target} ${i.habit!.period === 'week' ? 'na semana passada' : 'no mês passado'}`))}.`,
      itemIds: late.map((i) => i.id),
    });
  const stalled = open.filter(
    (i) => i.status === 'active' && !i.habit && diffDays(p.today, i.lastActivity) >= STALLED_DAYS,
  );
  if (stalled.length)
    out.push({
      rule: 'stalled',
      severity: 'info',
      title: plural(stalled.length, 'iniciativa parada', 'iniciativas paradas'),
      message: `Sem novidade há mais de ${STALLED_DAYS} dias: ${listTitles(stalled.map((i) => i.title))}. Qual é o próximo passo?`,
      itemIds: stalled.map((i) => i.id),
    });
  const undated = open.filter((i) => i.budgetCents && !costElsewhere(i) && !i.costDate && !i.endDate);
  if (undated.length)
    out.push({
      rule: 'missing_date',
      severity: 'info',
      title: 'Custo sem data fica fora da projeção',
      message: `Diga quando sai o dinheiro de ${listTitles(undated.map((i) => i.title))}.`,
      itemIds: undated.map((i) => i.id),
    });
  const uncosted = open.filter(
    (i) =>
      i.budgetCents === null &&
      i.kind !== 'habit' &&
      !i.goal &&
      !costElsewhere(i) &&
      !i.spentCents &&
      !i.scheduledCents,
  );
  if (uncosted.length)
    out.push({
      rule: 'missing_cost',
      severity: 'info',
      title: `${plural(uncosted.length, 'iniciativa', 'iniciativas')} sem custo informado`,
      message: `${listTitles(uncosted.map((i) => i.title))}. Informe o valor, ou zero se não tiver custo.`,
      itemIds: uncosted.map((i) => i.id),
    });
  for (const a of p.areas.filter((x) => x.mine)) {
    const list = open.filter((i) => i.areaId === a.id);
    if (list.length > AREA_LIMIT)
      out.push({
        rule: 'area_overload',
        severity: 'info',
        title: `${a.name} tem ${list.length} iniciativas abertas`,
        message: 'Escolha as prioridades do trimestre e pause o resto.',
        itemIds: list.map((i) => i.id),
      });
  }
  return out;
}
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** Iniciativa pelo nome falado ("orlando") ou id. Ambiguidade volta como pergunta. */
export async function resolvePlanItem(
  tx: Tx,
  actor: Pick<Actor, 'userId' | 'workspaceId'>,
  hint: string,
  opts: { today: string; year?: number | null; mine?: boolean },
): Promise<{ item: PlanItemDTO; area: PlanAreaDTO; year: number }> {
  const byId = /^[0-9a-f-]{36}$/.test(hint);
  const rows = await tx
    .selectFrom('planItems as i')
    .innerJoin('planAreas as a', 'a.id', 'i.areaId')
    .select(['i.id', 'i.title', 'i.status', 'a.year', 'a.name as area'])
    .where('i.workspaceId', '=', actor.workspaceId)
    .$if(byId, (q) => q.where('i.id', '=', hint))
    .$if(!byId && Boolean(opts.year), (q) => q.where('a.year', '=', opts.year!))
    .$if(Boolean(opts.mine), (q) => q.where('i.ownerUserId', '=', actor.userId))
    .execute();
  let hits = rows;
  if (!byId) {
    const q = fold(hint);
    const exact = rows.filter((r) => fold(r.title) === q);
    const words = q.split(/\s+/).filter((w) => w.length > 2);
    hits = exact.length
      ? exact
      : rows.filter(
          (r) => fold(r.title).includes(q) || (words.length && words.every((w) => fold(r.title).includes(w))),
        );
    // o mesmo nome pode existir em vários anos ou já ter terminado: vale o aberto e mais próximo de hoje
    const live = hits.filter((r) => r.status !== 'done' && r.status !== 'cancelled');
    if (hits.length > 1 && live.length) hits = live;
    const thisYear = Number(opts.today.slice(0, 4));
    for (const y of [thisYear, thisYear + 1]) {
      const inYear = hits.filter((r) => r.year === y);
      if (hits.length > 1 && inYear.length) {
        hits = inYear;
        break;
      }
    }
  }
  if (!hits.length)
    throw new AppError(404, `Não achei "${hint}" no seu plano.`, 'not_found', {
      options: rows.slice(0, 40).map((r) => r.title),
    });
  if (hits.length > 1)
    throw new AmbiguityError(
      `Encontrei ${hits.length} iniciativas parecidas com "${hint}". Qual delas?`,
      hits.map((r) => `${r.title} (${r.area}, ${r.year}, id ${r.id})`),
    );
  const hit = hits[0]!;
  const plan = await loadPlan(tx, actor, hit.year, opts.today);
  const item = plan.items.find((i) => i.id === hit.id);
  if (!item) throw notFound('Iniciativa');
  return { item, area: plan.areas.find((a) => a.id === item.areaId)!, year: hit.year };
}

/** Ano padrão: o corrente; sem plano nele, o próximo que tiver (dezembro é época de planejar). */
export async function defaultPlanYear(
  tx: Tx,
  actor: Pick<Actor, 'userId' | 'workspaceId'>,
  today: string,
): Promise<number> {
  const current = Number(today.slice(0, 4));
  const r = await tx
    .selectFrom('planAreas')
    .select('year')
    .where('workspaceId', '=', actor.workspaceId)
    .where('year', '>=', current)
    .orderBy('year')
    .limit(1)
    .executeTakeFirst();
  return r?.year ?? (today.slice(5, 7) >= '11' ? current + 1 : current);
}

/** Registros e lançamentos de uma iniciativa. */
export async function planItemDetail(tx: Tx, actor: Pick<Actor, 'userId' | 'workspaceId'>, id: string) {
  const checkins = await tx
    .selectFrom('planCheckins as c')
    .leftJoin('authUser as u', 'u.id', 'c.userId')
    .select(['c.id', 'c.date', 'c.note', 'c.progressPct', 'c.userId', 'u.name as author'])
    .where('c.itemId', '=', id)
    .where('c.workspaceId', '=', actor.workspaceId)
    .orderBy('c.date', 'desc')
    .orderBy('c.createdAt', 'desc')
    .limit(50)
    .execute();
  const transactions = await tx
    .selectFrom('transactions')
    .select(['id', 'date', 'description', 'amountBrlCents', 'direction', 'status'])
    .where('planItemId', '=', id)
    .where('workspaceId', '=', actor.workspaceId)
    .orderBy('date', 'desc')
    .limit(100)
    .execute();
  return {
    checkins: checkins.map(({ userId, ...c }) => ({ ...c, mine: userId === actor.userId })),
    transactions,
  };
}

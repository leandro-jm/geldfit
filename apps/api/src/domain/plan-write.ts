import { fold, PLAN_COLORS, PLAN_MAX_SUBTASKS, PLAN_TEMPLATE, planCostEnd } from '@sf/shared';
import type { Tx } from '@sf/db';
import type { Actor } from '../context.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import type { DraftPayload } from './drafts.js';

/**
 * Escritas do Plano do Ano. Chaves estrangeiras ignoram a RLS, então cada id recebido é conferido por
 * uma leitura (sujeita à RLS) no espaço do usuário antes de gravar.
 */

type NewGoal = NonNullable<DraftPayload<'plan_item'>['newGoal']>;

export async function assertPlanItem(tx: Tx, actor: Actor, id: string): Promise<void> {
  const r = await tx
    .selectFrom('planItems')
    .select('id')
    .where('id', '=', id)
    .where('workspaceId', '=', actor.workspaceId)
    .executeTakeFirst();
  if (!r) throw notFound('Iniciativa');
}

export async function assertAccount(tx: Tx, ws: string, id: string): Promise<void> {
  const r = await tx
    .selectFrom('accounts')
    .select('id')
    .where('id', '=', id)
    .where('workspaceId', '=', ws)
    .executeTakeFirst();
  if (!r) throw notFound('Conta');
}

async function assertLinks(
  tx: Tx,
  ws: string,
  f: { goalId?: string | null; recurrenceId?: string | null; seasonalItemId?: string | null },
) {
  for (const [table, id, label] of [
    ['goals', f.goalId, 'Meta'],
    ['recurrences', f.recurrenceId, 'Recorrência'],
    ['seasonalItems', f.seasonalItemId, 'Item do calendário'],
  ] as const) {
    if (!id) continue;
    const r = await tx
      .selectFrom(table)
      .select('id')
      .where('id', '=', id)
      .where('workspaceId', '=', ws)
      .executeTakeFirst();
    if (!r) throw notFound(label);
  }
}

/** Área do usuário pelo nome (sem diferenciar maiúsculas nem acentos); cria se não existir. */
async function ensureArea(
  tx: Tx,
  actor: Actor,
  year: number,
  area: { name: string; color?: (typeof PLAN_COLORS)[number]; position?: number },
  draftId: string | null,
): Promise<string> {
  const rows = await tx
    .selectFrom('planAreas')
    .select(['id', 'name', 'color', 'position'])
    .where('workspaceId', '=', actor.workspaceId)
    .where('ownerUserId', '=', actor.userId)
    .where('year', '=', year)
    .execute();
  const hit = rows.find((r) => fold(r.name) === fold(area.name));
  if (hit) return hit.id;
  const known = PLAN_TEMPLATE.find((t) => fold(t.name) === fold(area.name))?.color;
  const free = PLAN_COLORS.find((c) => !rows.some((r) => r.color === c));
  const row = await tx
    .insertInto('planAreas')
    .values({
      workspaceId: actor.workspaceId,
      ownerUserId: actor.userId,
      year,
      name: area.name,
      color: area.color ?? known ?? free ?? 'blue',
      position: area.position ?? Math.max(-1, ...rows.map((r) => r.position)) + 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(tx, actor, { action: 'create', entity: 'planAreas', entityId: row.id, after: row, draftId });
  return row.id;
}

function assertSplit(f: { costDate?: string | null; costMonths?: number | null }): void {
  if (f.costMonths && !f.costDate) throw new AppError(422, 'Diga em que mês começa a divisão do custo.');
}

async function createLinkedGoal(
  tx: Tx,
  actor: Actor,
  item: {
    title: string;
    budgetCents?: number | null;
    costDate?: string | null;
    costMonths?: number | null;
    endDate?: string | null;
  },
  goal: NewGoal,
  draftId: string | null,
): Promise<string> {
  if (!item.budgetCents) throw new AppError(422, 'Informe o custo previsto para criar a meta.');
  if (goal.accountId) await assertAccount(tx, actor.workspaceId, goal.accountId);
  const row = await tx
    .insertInto('goals')
    .values({
      workspaceId: actor.workspaceId,
      name: item.title.slice(0, 80),
      kind: /viagem|viajar/i.test(item.title) ? 'travel' : 'other',
      targetCents: item.budgetCents,
      targetDate: planCostEnd(item),
      ...goal,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(tx, actor, { action: 'create', entity: 'goals', entityId: row.id, after: row, draftId });
  return row.id;
}

export async function createPlanItems(
  tx: Tx,
  actor: Actor,
  p: DraftPayload<'plan_items'>,
  draftId: string | null,
): Promise<string[]> {
  for (const a of p.areas) await ensureArea(tx, actor, p.year, a, draftId);
  if (!p.items.length) return [];
  const values = [];
  for (const { area, newGoal, subtasks: _subtasks, ...f } of p.items) {
    void _subtasks;
    assertSplit(f);
    await assertLinks(tx, actor.workspaceId, f);
    const areaId = await ensureArea(tx, actor, p.year, { name: area }, draftId);
    const goalId = newGoal ? await createLinkedGoal(tx, actor, f, newGoal, draftId) : (f.goalId ?? null);
    values.push({
      ...f,
      goalId,
      areaId,
      workspaceId: actor.workspaceId,
      ownerUserId: actor.userId,
      doneAt: f.status === 'done' ? new Date() : null,
    });
  }
  const rows = await tx.insertInto('planItems').values(values).returningAll().execute();
  await audit(tx, actor, {
    action: 'create',
    entity: 'planItems',
    entityId: rows[0]!.id,
    after: rows.length === 1 ? rows[0] : { ids: rows.map((r) => r.id), first: rows[0] },
    draftId,
  });
  // sem auditoria própria: desfazer a criação da iniciativa leva as subtarefas junto
  for (const [k, { subtasks }] of p.items.entries())
    if (subtasks?.length) await insertSubtasks(tx, actor, rows[k]!.id, subtasks, 0);
  return rows.map((r) => r.id);
}

type SubtaskInput = DraftPayload<'plan_subtasks'>['add'][number];
const insertSubtasks = (tx: Tx, actor: Actor, itemId: string, list: SubtaskInput[], from: number) =>
  tx
    .insertInto('planSubtasks')
    .values(
      list.map((s, k) => ({
        workspaceId: actor.workspaceId,
        itemId,
        title: s.title,
        dueDate: s.dueDate ?? null,
        doneAt: s.done ? new Date() : null,
        position: from + k,
      })),
    )
    .returningAll()
    .execute();

export async function savePlanSubtasks(
  tx: Tx,
  actor: Actor,
  p: DraftPayload<'plan_subtasks'>,
  draftId: string | null,
): Promise<string[]> {
  const item = await tx
    .selectFrom('planItems')
    .select(['status', 'ownerUserId'])
    .where('id', '=', p.itemId)
    .where('workspaceId', '=', actor.workspaceId)
    .executeTakeFirst();
  if (!item) throw notFound('Iniciativa');
  const mine = item.ownerUserId === actor.userId;
  if (!mine && (p.add.length || p.update.some((u) => u.title !== undefined || u.dueDate !== undefined)))
    throw forbidden('Só quem criou a iniciativa muda as subtarefas. Você pode marcar como feitas.');
  const current = await tx
    .selectFrom('planSubtasks')
    .selectAll()
    .where('itemId', '=', p.itemId)
    .orderBy('position')
    .execute();
  // a primeira concluída põe a iniciativa em andamento (auditado antes: "desfaz" volta a subtarefa)
  if (mine && item.status === 'planned' && [...p.add, ...p.update].some((s) => s.done))
    await updatePlanItem(tx, actor, { id: p.itemId, changes: { status: 'active' } }, draftId);

  if (p.add.length) {
    if (current.length + p.add.length > PLAN_MAX_SUBTASKS)
      throw new AppError(422, `Cada iniciativa pode ter até ${PLAN_MAX_SUBTASKS} subtarefas.`);
    const rows = await insertSubtasks(tx, actor, p.itemId, p.add, (current.at(-1)?.position ?? -1) + 1);
    await audit(tx, actor, {
      action: 'create',
      entity: 'planSubtasks',
      entityId: rows[0]!.id,
      after: rows.length === 1 ? rows[0] : { ids: rows.map((r) => r.id), first: rows[0] },
      draftId,
    });
    return rows.map((r) => r.id);
  }
  const before = [];
  const after = [];
  for (const { id, done, ...fields } of p.update) {
    const row = current.find((c) => c.id === id);
    if (!row) throw notFound('Subtarefa');
    before.push(row);
    after.push(
      await tx
        .updateTable('planSubtasks')
        .set({
          title: fields.title ?? row.title,
          dueDate: fields.dueDate === undefined ? row.dueDate : fields.dueDate,
          doneAt: done === undefined ? row.doneAt : done ? (row.doneAt ?? new Date()) : null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }
  await audit(tx, actor, {
    action: 'update',
    entity: 'planSubtasks',
    entityId: before[0]!.id,
    before,
    after,
    draftId,
  });
  return after.map((r) => r.id);
}

type GoalSource = {
  goalId: string | null;
  budgetCents: number | null;
  costDate: string | null;
  costMonths: number | null;
  endDate: string | null;
};

/** Mudou o custo ou a data da iniciativa: a meta que espelhava esses valores acompanha. */
async function followGoal(
  tx: Tx,
  actor: Actor,
  before: GoalSource,
  next: GoalSource,
  draftId: string | null,
): Promise<void> {
  if (!before.goalId || before.goalId !== next.goalId) return;
  const goal = await tx.selectFrom('goals').selectAll().where('id', '=', before.goalId).executeTakeFirst();
  if (!goal) return;
  const was = planCostEnd(before);
  const now = planCostEnd(next);
  const set: { targetDate?: string; targetCents?: number } = {};
  if (now && now !== was && goal.targetDate === was) set.targetDate = now;
  if (next.budgetCents && next.budgetCents !== before.budgetCents && goal.targetCents === before.budgetCents)
    set.targetCents = next.budgetCents;
  if (!Object.keys(set).length) return;
  const after = await tx
    .updateTable('goals')
    .set(set)
    .where('id', '=', goal.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(tx, actor, {
    action: 'update',
    entity: 'goals',
    entityId: goal.id,
    before: [goal],
    after: [after],
    draftId,
  });
}

export async function updatePlanItem(
  tx: Tx,
  actor: Actor,
  p: DraftPayload<'plan_item'>,
  draftId: string | null,
): Promise<string[]> {
  const before = await tx
    .selectFrom('planItems')
    .selectAll()
    .where('id', '=', p.id)
    .where('workspaceId', '=', actor.workspaceId)
    .executeTakeFirst();
  if (!before) throw notFound('Iniciativa');
  if (before.ownerUserId !== actor.userId) throw forbidden('Só quem criou a iniciativa pode alterá-la.');
  const { area, ...changes } = p.changes;
  await assertLinks(tx, actor.workspaceId, changes);
  const set: Record<string, unknown> = { ...changes };
  if (area) {
    const { year } = await tx
      .selectFrom('planAreas')
      .select('year')
      .where('id', '=', before.areaId)
      .executeTakeFirstOrThrow();
    set.areaId = await ensureArea(tx, actor, year, { name: area }, draftId);
  }
  // sem a data do gasto não há de onde contar as parcelas
  if (changes.costDate === null && changes.costMonths === undefined && before.costMonths) {
    changes.costMonths = null;
    set.costMonths = null;
  }
  assertSplit({ ...before, ...changes });
  if (p.newGoal)
    set.goalId = await createLinkedGoal(tx, actor, { ...before, ...changes }, p.newGoal, draftId);
  if (changes.status) set.doneAt = changes.status === 'done' ? (before.doneAt ?? new Date()) : null;
  const next = { ...before, ...set } as typeof before;
  if (next.startDate && next.endDate && next.endDate < next.startDate)
    throw new AppError(422, 'O fim não pode ser antes do início.');
  if (!Object.keys(set).length) return [before.id];
  await followGoal(tx, actor, before, next, draftId);
  const after = await tx
    .updateTable('planItems')
    .set(set)
    .where('id', '=', before.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(tx, actor, {
    action: 'update',
    entity: 'planItems',
    entityId: before.id,
    before: [before],
    after: [after],
    draftId,
  });
  return [before.id];
}

export async function updatePlanArea(
  tx: Tx,
  actor: Actor,
  p: DraftPayload<'plan_area'>,
  draftId: string | null,
): Promise<string[]> {
  const before = await tx
    .selectFrom('planAreas')
    .selectAll()
    .where('id', '=', p.id)
    .where('workspaceId', '=', actor.workspaceId)
    .where('ownerUserId', '=', actor.userId)
    .executeTakeFirst();
  if (!before) throw notFound('Área');
  if (!Object.keys(p.fields).length) return [before.id];
  if (p.fields.name) {
    const others = await tx
      .selectFrom('planAreas')
      .select('name')
      .where('workspaceId', '=', actor.workspaceId)
      .where('ownerUserId', '=', actor.userId)
      .where('year', '=', before.year)
      .where('id', '<>', before.id)
      .execute();
    if (others.some((o) => fold(o.name) === fold(p.fields.name!)))
      throw new AppError(409, `Já existe a área ${p.fields.name}.`);
  }
  const after = await tx
    .updateTable('planAreas')
    .set(p.fields)
    .where('id', '=', before.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(tx, actor, {
    action: 'update',
    entity: 'planAreas',
    entityId: before.id,
    before: [before],
    after: [after],
    draftId,
  });
  return [before.id];
}

export async function addPlanCheckin(
  tx: Tx,
  actor: Actor,
  p: DraftPayload<'plan_checkin'>,
  draftId: string | null,
): Promise<string[]> {
  await assertPlanItem(tx, actor, p.itemId);
  // o primeiro registro põe a iniciativa em andamento (auditado antes: "desfaz" remove o registro)
  const item = await tx
    .selectFrom('planItems')
    .select(['status', 'ownerUserId'])
    .where('id', '=', p.itemId)
    .executeTakeFirstOrThrow();
  if (item.status === 'planned' && item.ownerUserId === actor.userId)
    await updatePlanItem(tx, actor, { id: p.itemId, changes: { status: 'active' } }, draftId);
  const rows = await tx
    .insertInto('planCheckins')
    .values(
      [...new Set(p.dates)].map((date) => ({
        workspaceId: actor.workspaceId,
        userId: actor.userId,
        itemId: p.itemId,
        date,
        note: p.note ?? null,
        progressPct: p.progressPct ?? null,
      })),
    )
    .returningAll()
    .execute();
  await audit(tx, actor, {
    action: 'create',
    entity: 'planCheckins',
    entityId: rows[0]!.id,
    after: rows.length === 1 ? rows[0] : { ids: rows.map((r) => r.id), first: rows[0] },
    draftId,
  });
  return rows.map((r) => r.id);
}

/** Antes de apagar: só o dono apaga, e área precisa estar vazia. */
export async function assertOwnPlanRows(
  tx: Tx,
  actor: Actor,
  table: 'planItems' | 'planAreas' | 'planCheckins' | 'planSubtasks',
  rows: unknown[],
): Promise<void> {
  if (table === 'planSubtasks') {
    const others = await tx
      .selectFrom('planItems')
      .select('id')
      .where(
        'id',
        'in',
        (rows as Array<{ itemId: string }>).map((r) => r.itemId),
      )
      .where('ownerUserId', '<>', actor.userId)
      .executeTakeFirst();
    if (others) throw forbidden('Só quem criou a iniciativa apaga as subtarefas.');
    return;
  }
  for (const r of rows as Array<{ id: string; ownerUserId?: string; userId?: string }>)
    if ((r.ownerUserId ?? r.userId) !== actor.userId) throw forbidden('Só quem criou pode apagar.');
  if (table !== 'planAreas') return;
  const used = await tx
    .selectFrom('planItems')
    .select('id')
    .where(
      'areaId',
      'in',
      (rows as Array<{ id: string }>).map((r) => r.id),
    )
    .executeTakeFirst();
  if (used) throw new AppError(409, 'A área ainda tem iniciativas. Mova ou apague as iniciativas primeiro.');
}

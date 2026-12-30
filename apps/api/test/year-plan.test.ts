import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays, addMonths, startOfMonth, type DraftDTO } from '@sf/shared';
import { runTool } from '../src/agent/orchestrator.js';
import type { Actor, AppContext } from '../src/context.js';
import { confirmDraft } from '../src/domain/drafts.js';
import { yearPlan } from '../src/domain/plan.js';
import { computeProjection } from '../src/domain/projection.js';
import { workspaceToday } from '../src/domain/ledger.js';
import { MCP_TOOLS_BY_NAME } from '../src/mcp/tools.js';
import { hasDb, makeApp, newActor, setupEnv } from './helpers.js';
import { insertAccount, insertTx, project, type TestEnv } from '../../../db/tests/helpers.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe.skipIf(!hasDb)('Plano do Ano', () => {
  let env: TestEnv;
  let app: AppContext;
  let actor: Actor;
  let ws: string;
  let acc: string;
  let inv: string;
  let today: string;
  let m0: string;
  /** Mês do gasto: 6 meses à frente, sempre dentro do horizonte. */
  let spend: string;
  let year: number;

  beforeAll(() => {
    env = setupEnv();
    app = makeApp(env);
  });
  afterAll(() => env?.cleanup());
  beforeEach(async () => {
    actor = await newActor(env);
    ws = actor.workspaceId;
    await env.as(actor.userId, async (tx) => {
      acc = await insertAccount(tx, ws, { openingBalanceCents: 5_000_000, openingDate: '2024-01-01' });
      inv = await insertAccount(tx, ws, {
        name: 'Caixinha',
        type: 'investment',
        openingBalanceCents: 600_000,
        openingDate: '2024-01-01',
      });
      today = await workspaceToday(tx, ws);
    });
    m0 = startOfMonth(today);
    spend = addMonths(m0, 6);
    year = Number(spend.slice(0, 4));
  });

  async function call(name: string, input: object, who = actor) {
    const drafts: DraftDTO[] = [];
    const r = await runTool(
      app,
      who,
      null,
      [],
      name,
      input,
      (d) => drafts.push(d),
      () => {},
      MCP_TOOLS_BY_NAME,
    );
    return { ...r, result: r.result as Any, draft: drafts[0] };
  }
  async function read(name: string, input: object = {}, who = actor) {
    const r = await call(name, input, who);
    expect(r.isError, JSON.stringify(r.result)).toBeFalsy();
    return r.result;
  }
  async function write(name: string, input: object, who = actor) {
    const r = await call(name, input, who);
    expect(r.isError, JSON.stringify(r.result)).toBeFalsy();
    const done = await env.as(who.userId, (tx) => confirmDraft(tx, who, r.draft!.id));
    return { ...r, done };
  }
  const months = () => env.as(actor.userId, (tx) => project(tx, ws, today));
  const closing = async () => (await months()).map((m) => m.closingCents);
  const trip = (extra: object = {}) =>
    write('draft_plan_items', {
      year,
      items: [{ title: 'Viagem Orlando', area: 'Viagem', end: spend, cost: '18 mil', ...extra }],
    });

  it('prévia não grava; confirmada, o custo entra uma vez na projeção no mês certo', async () => {
    const before = await closing();
    const d = await call('draft_plan_items', {
      year,
      items: [{ title: 'Viagem Orlando', area: 'viagem', end: spend, cost: '18 mil' }],
    });
    expect(d.draft!.preview.projectionImpact).toBeTruthy();
    expect(await closing()).toEqual(before);
    await env.as(actor.userId, (tx) => confirmDraft(tx, actor, d.draft!.id));
    const after = await closing();
    expect(after[5]).toBe(before[5]);
    expect(after[6]! - before[6]!).toBe(-1_800_000);
    expect(after[23]! - before[23]!).toBe(-1_800_000);
  });

  it('meta ligada: guardar e depois gastar não conta duas vezes', async () => {
    const before = await closing();
    await trip({ save_for_it: { saved: 6400 } });
    const rows = await months();
    const after = rows.map((m) => m.closingCents);
    // 11.600 a guardar em 6 aportes (do mês que vem ao mês da viagem), arredondados para cima
    expect(rows[1]!.goalsCents).toBe(193_400);
    expect(after[6]! - before[6]!).toBe(-1_800_000);
    expect(after[23]! - before[23]!).toBe(-1_800_000);
    expect(after[5]! - before[5]!).toBe(-193_400 * 5);
  });

  it('dinheiro guardado em conta de investimento volta para a projeção no gasto', async () => {
    const before = await closing();
    await trip({ save_for_it: { saved: 6000, account: 'Caixinha' } });
    const after = await closing();
    // 6.000 estavam fora do saldo projetado: só 12.000 pesam nele
    expect(after[6]! - before[6]!).toBe(-1_200_000);
    expect(after[23]! - before[23]!).toBe(-1_200_000);
    void inv;
  });

  it('gasto lançado com a iniciativa abate o previsto e sai da média do variável', async () => {
    await trip();
    const before = await months();
    await write('draft_transactions', {
      items: [
        {
          description: 'Passagens Latam',
          amount: 3200,
          direction: 'out',
          account: acc,
          plan_item: 'orlando',
        },
      ],
    });
    const after = await months();
    expect(after[0]!.closingCents - before[0]!.closingCents).toBe(-320_000);
    expect(after[23]!.closingCents).toBe(before[23]!.closingCents);
    const item = await read('get_plan_item', { item: 'Orlando' });
    expect(item.cost).toMatchObject({ spent: 'R$ 3.200,00', still_to_spend: 'R$ 14.800,00' });
    expect(item.transactions).toHaveLength(1);

    // média do variável: compra pontual antiga infla os meses seguintes até ser ligada ao plano
    await env.as(actor.userId, async (tx) => {
      for (const k of [-4, -3, -2, -1])
        await insertTx(tx, ws, {
          accountId: acc,
          date: addMonths(m0, k),
          amountCents: 1000,
          direction: 'out',
          description: 'Padaria',
        });
      await insertTx(tx, ws, {
        accountId: acc,
        date: addMonths(m0, -1),
        amountCents: 300_000,
        direction: 'out',
        description: 'Hotel Orlando',
      });
    });
    expect((await months())[1]!.variableCents).toBe(101_000);
    await write('draft_plan_link', { item: 'Orlando', search: 'Hotel' });
    expect((await months())[1]!.variableCents).toBe(1000);
    await write('draft_plan_link', { search: 'Hotel', unlink: true });
    expect((await months())[1]!.variableCents).toBe(101_000);
  });

  it('parcelas no cartão ligadas à iniciativa usam o dinheiro da meta', async () => {
    const card = await env.as(actor.userId, (tx) =>
      tx
        .insertInto('cards')
        .values({
          workspaceId: ws,
          accountId: acc,
          name: 'Nubank',
          limitCents: 5_000_000,
          closingDay: 5,
          dueDay: 12,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const before = await closing();
    await trip({ save_for_it: { monthly: 3000 } });
    await write('draft_transactions', {
      items: [
        {
          description: 'Hotel',
          amount: 6000,
          direction: 'out',
          card: 'Nubank',
          installments: 3,
          plan_item: 'Orlando',
        },
      ],
    });
    void card;
    const after = await closing();
    expect(after[23]! - before[23]!).toBe(-1_800_000);
    expect(after[6]! - before[6]!).toBe(-1_800_000);
  });

  it('mudar data e custo leva a meta junto; desfazer volta', async () => {
    await trip({ save_for_it: {} });
    const later = addMonths(spend, 1);
    await write('draft_plan_item_edit', { item: 'orlando', end: later, cost: 22000 });
    const goal = () =>
      env.as(actor.userId, (tx) =>
        tx
          .selectFrom('goals')
          .select(['targetCents', 'targetDate'])
          .where('workspaceId', '=', ws)
          .executeTakeFirstOrThrow(),
      );
    expect(await goal()).toEqual({ targetCents: 2_200_000, targetDate: later });
    await write('undo_last', {});
    expect((await read('get_plan_item', { item: 'orlando' })).cost.planned).toBe('R$ 18.000,00');
  });

  it('simulação devolve antes e depois sem gravar', async () => {
    await trip();
    const before = await closing();
    const sim = await read('simulate_plan', { changes: [{ item: 'orlando', move_to: addMonths(spend, 2) }] });
    expect(sim.months).toHaveLength(2);
    const cut = await read('simulate_plan', { changes: [{ item: 'orlando', cut: true }] });
    expect(cut.after.first_below_floor).toBeNull();
    expect(await closing()).toEqual(before);
    expect((await read('get_plan_item', { item: 'orlando' })).status).toBe('Planejada');
  });

  it('custo dividido: parcelas iguais, lançamento abate a do mês e a soma não muda', async () => {
    const before = await closing();
    const diff = async () => {
      const c = (await closing()).map((v, i) => v! - before[i]!);
      return c.map((v, i) => v - (c[i - 1] ?? 0)); // efeito de cada mês
    };
    const from = addMonths(m0, 2);
    await trip({ cost: 10_000, cost_split: { months: 3, start: from } });
    expect((await diff()).slice(0, 6)).toEqual([0, 0, -333_334, -333_333, -333_333, 0]);
    // a tela usa a mesma conta (o ano do plano pode não ter os três meses)
    const plan = await env.as(actor.userId, (tx) => yearPlan(tx, actor, year, today));
    const inYear = [0, 1, 2].filter((k) => addMonths(from, k).startsWith(String(year))).length;
    expect(plan.months.filter((m) => m.costCents)).toHaveLength(inYear);
    expect((await read('get_plan_item', { item: 'orlando' })).cost_split).toContain('3x de cerca de');

    // agendado no mês da segunda parcela, maior que ela: cobre a dela e o resto abate a primeira
    await write('draft_transactions', {
      items: [
        {
          account: acc,
          description: 'Hotel',
          amount: 5000,
          direction: 'out',
          date: addMonths(from, 1),
          plan_item: 'orlando',
        },
      ],
    });
    const after = await diff();
    expect(after.slice(0, 6)).toEqual([0, 0, -166_667, -500_000, -333_333, 0]);
    expect(after.reduce((a, b) => a + b, 0)).toBe(-1_000_000);

    // sem divisão, o que falta volta para o prazo
    await write('draft_plan_item_edit', { item: 'orlando', clear: ['cost_split'] });
    expect((await diff())[6]).toBe(-500_000);
  });

  it('divisão: dois entre meses, início e fim bastam; números que não batem viram pergunta', async () => {
    const split = async (cost_split: object, extra: object = {}) => {
      const r = await call('draft_plan_items', {
        year,
        items: [{ title: 'Curso', area: 'Carreira', cost: 6000, cost_split, ...extra }],
      });
      if (r.isError) return r.result;
      const { payload } = await env.as(actor.userId, (tx) =>
        tx.selectFrom('drafts').select('payload').where('id', '=', r.draft!.id).executeTakeFirstOrThrow(),
      );
      const { costDate, costMonths } = (payload as Any).items[0];
      return [costDate, costMonths];
    };
    const [a, b] = [addMonths(m0, 1), addMonths(m0, 6)];
    expect(await split({ start: a, end: b })).toEqual([a, 6]);
    expect(await split({ months: 6, end: b })).toEqual([a, 6]);
    expect(await split({ months: 6 }, { start: a })).toEqual([a, 6]);
    expect(await split({}, { start: a, end: b })).toEqual([a, 6]);
    expect(await split({ months: 6 }, { end: b })).toEqual([a, 6]);
    expect(JSON.stringify(await split({ months: 4, start: a, end: b }))).toContain('são 6 meses, não 4');
    expect(JSON.stringify(await split({ start: a }))).toContain('Em quantos meses');
    expect(JSON.stringify(await split({ start: b, end: a }))).toContain('A divisão vai de 2');
  });

  it('dividir com meta: o alvo vai até a última parcela e nada conta duas vezes', async () => {
    const before = await closing();
    await trip({ cost: 6000, cost_split: { months: 6, start: addMonths(m0, 1) }, save_for_it: {} });
    const goal = await env.as(actor.userId, (tx) =>
      tx.selectFrom('goals').select('targetDate').where('workspaceId', '=', ws).executeTakeFirstOrThrow(),
    );
    expect(goal.targetDate).toBe(spend);
    const after = await closing();
    expect(after[3]! - before[3]!).toBe(-300_000);
    expect(after[23]! - before[23]!).toBe(-600_000);
  });

  it('simular a divisão não grava', async () => {
    await trip();
    const before = await closing();
    const sim = await read('simulate_plan', {
      changes: [{ item: 'orlando', cost_split: { months: 3, end: spend } }],
    });
    expect(sim.changes[0]).toContain('3x de');
    expect(sim.months).toHaveLength(2);
    expect(await closing()).toEqual(before);
  });

  it('aviso crítico quando o plano fura o piso', async () => {
    await trip({ cost: 80_000 });
    const r = await read('get_plan_insights', { year });
    expect(r.insights[0]).toMatchObject({ severity: 'critical' });
    expect(r.insights[0].message).toContain('Viagem Orlando');
  });

  it('hábito: registros por dia, início automático e desfazer', async () => {
    await write('draft_plan_items', {
      year,
      items: [{ title: 'Academia', area: 'Saúde', habit_target: 3, cost: 0 }],
    });
    await write('draft_plan_checkin', { item: 'academia', note: 'treino de perna' });
    let item = await read('get_plan_item', { item: 'academia' });
    expect(item).toMatchObject({ kind: 'Hábito', status: 'Em andamento', checkins_total: 1 });
    expect(item.habit).toMatch(/^1 de 3 nesta semana/);
    await write('undo_last', {});
    item = await read('get_plan_item', { item: 'academia' });
    expect(item.checkins_total).toBe(0);
    const future = await call('draft_plan_checkin', { item: 'academia', dates: [addMonths(today, 1)] });
    expect(future.isError).toBe(true);
  });

  it('modelo cria seis áreas; repetir não duplica; área com iniciativas não é apagada', async () => {
    await write('draft_plan_template', { year });
    const plan = await read('get_plan', { year });
    expect(plan.areas.map((a: Any) => a.name)).toEqual([
      'Carreira',
      'Saúde',
      'Finanças',
      'Viagem',
      'Relações',
      'Aprendizado',
    ]);
    const n = plan.totals.items;
    await write('draft_plan_template', { year });
    expect((await read('get_plan', { year })).totals.items).toBe(n);
    const del = await call('draft_plan_delete', { year, area: 'Saúde' });
    expect(del.isError).toBe(true);
    await write('draft_plan_area', { action: 'create', year, area: 'Lazer' });
    await write('draft_plan_area', { action: 'edit', year, area: 'Lazer', new_name: 'Diversão' });
    await write('draft_plan_delete', { year, area: 'Diversão' });
    expect((await read('get_plan', { year, area: 'saude' })).areas[0].items.length).toBeGreaterThan(0);
  });

  it('nome ambíguo volta como pergunta; mês filtra', async () => {
    await write('draft_plan_items', {
      year,
      items: [
        { title: 'Curso de IA', area: 'Aprendizado', end: spend, cost: 2000 },
        {
          title: 'Curso de inglês',
          area: 'Aprendizado',
          end: addMonths(spend, year === Number(addMonths(spend, 1).slice(0, 4)) ? 1 : -1),
          cost: 0,
        },
      ],
    });
    const r = await call('get_plan_item', { item: 'curso' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.result)).toContain('Curso de IA');
    const m = await read('get_plan', { year, month: spend.slice(0, 7) });
    expect(m.areas.flatMap((a: Any) => a.items.map((i: Any) => i.title))).toEqual(['Curso de IA']);
  });

  it('"mês que vem" conta a partir de hoje', async () => {
    const next = addMonths(m0, 1);
    await write('draft_plan_items', {
      year: Number(next.slice(0, 4)),
      items: [{ title: 'Exame', area: 'Saúde', start: 'mês que vem', cost: 0 }],
    });
    const p = await read('get_plan', { year: Number(next.slice(0, 4)) });
    expect(p.areas[0].items[0].start).toBe(next.split('-').reverse().join('/'));
  });

  it('data por mês cai no ano do plano', async () => {
    const y = Number(today.slice(0, 4)) + 1;
    await write('draft_plan_items', {
      year: y,
      items: [
        { title: 'Festa', area: 'Relações', end: 'setembro' },
        { title: 'Prova', area: 'Relações', end: '10/09' },
      ],
    });
    const p = await read('get_plan', { year: y });
    expect(p.areas[0].items.map((i: Any) => i.end)).toEqual([`10/09/${y}`, `30/09/${y}`]);
  });

  it('subtarefas: criar junto, adicionar, concluir sem citar a iniciativa, editar, apagar e desfazer', async () => {
    await trip({
      subtasks: [{ title: 'Tirar passaporte', due: addMonths(m0, 2) }, { title: 'Pedir visto' }],
    });
    const list = async () => (await read('get_plan_item', { item: 'orlando' })).subtask_list as Any[];
    expect((await list()).map((s) => s.title)).toEqual(['Tirar passaporte', 'Pedir visto']);
    await write('draft_plan_subtasks', {
      action: 'add',
      item: 'orlando',
      add: [{ title: 'Comprar passagens' }],
    });
    expect((await list()).at(-1).title).toBe('Comprar passagens');

    const r = await write('draft_plan_subtasks', { action: 'complete', subtasks: ['passaporte'] });
    expect(r.draft!.preview.summary).toContain('faltam 2');
    const item = await read('get_plan_item', { item: 'orlando' });
    expect(item).toMatchObject({ status: 'Em andamento', subtasks: '1 de 3 feitas' });
    await write('undo_last', {});
    expect((await list()).filter((s) => s.done)).toEqual([]);

    await write('draft_plan_subtasks', { action: 'edit', subtasks: ['visto'], new_title: 'Visto americano' });
    await write('draft_plan_subtasks', { action: 'delete', subtasks: ['visto americano', 'passagens'] });
    expect(await list()).toHaveLength(1);
    await write('undo_last', {});
    expect((await list()).map((s) => s.title)).toEqual([
      'Tirar passaporte',
      'Visto americano',
      'Comprar passagens',
    ]);
    expect((await call('draft_plan_subtasks', { action: 'complete', subtasks: ['mala'] })).isError).toBe(
      true,
    );
  });

  it('subtarefa vencida vira aviso; concluída, some', async () => {
    await trip({ subtasks: [{ title: 'Seguro', due: addDays(today, -1) }] });
    const rules = async () => {
      const p = await env.as(actor.userId, (tx) => yearPlan(tx, actor, year, today));
      return p.insights.map((i) => i.rule);
    };
    expect(await rules()).toContain('subtask_overdue');
    await write('draft_plan_subtasks', { action: 'complete', item: 'orlando', subtasks: ['seguro'] });
    expect(await rules()).not.toContain('subtask_overdue');
  });

  describe('privacidade', () => {
    let other: Actor;
    beforeEach(async () => {
      const id = await env.createUser('Ana');
      await env.addMember(ws, id, 'member');
      other = { userId: id, workspaceId: ws, role: 'member', channel: 'web' };
    });

    it('privada não vaza por plano, projeção nem histórico; compartilhada aparece só para leitura', async () => {
      await trip();
      const plan = await read('get_plan', { year }, other);
      expect(plan.empty).toBe(true);
      const mine = await env.as(actor.userId, (tx) => computeProjection(tx, ws, { today }));
      const theirs = await env.as(other.userId, (tx) => computeProjection(tx, ws, { today }));
      expect(theirs.months[6]!.closingCents - mine.months[6]!.closingCents).toBe(1_800_000);
      const log = await env.as(other.userId, (tx) =>
        tx.selectFrom('auditLog').select('entity').where('workspaceId', '=', ws).execute(),
      );
      expect(log.filter((l) => l.entity.startsWith('plan'))).toEqual([]);

      await write('draft_plan_item_edit', { item: 'orlando', shared: true });
      const seen = await read('get_plan', { year }, other);
      expect(seen.areas[0]).toMatchObject({ name: 'Viagem', from: 'Leandro' });
      expect((await call('draft_plan_item_edit', { item: 'orlando', cost: 1 }, other)).isError).toBe(true);
      expect((await call('draft_plan_delete', { items: ['orlando'] }, other)).isError).toBe(true);
      await write('draft_plan_checkin', { item: 'orlando', note: 'vi os hotéis' }, other);
      const id = seen.areas[0].items[0].id;
      await expect(
        env.as(other.userId, (tx) =>
          tx.updateTable('planItems').set({ title: 'x' }).where('id', '=', id).returningAll().execute(),
        ),
      ).resolves.toEqual([]);
    });

    it('subtarefa: privada não aparece; na compartilhada o membro marca, mas não muda nem apaga', async () => {
      await trip({ subtasks: [{ title: 'Pedir visto' }] });
      const rows = () => env.as(other.userId, (tx) => tx.selectFrom('planSubtasks').selectAll().execute());
      expect(await rows()).toEqual([]);
      await write('draft_plan_item_edit', { item: 'orlando', shared: true });
      expect(await rows()).toHaveLength(1);
      await write('draft_plan_subtasks', { action: 'complete', subtasks: ['visto'] }, other);
      expect((await rows())[0]!.doneAt).toBeTruthy();
      const tryAs = async (input: object) => {
        const r = await call('draft_plan_subtasks', { item: 'orlando', ...input }, other);
        if (r.isError) return 'recusado';
        return env
          .as(other.userId, (tx) => confirmDraft(tx, other, r.draft!.id))
          .then(
            () => 'gravou',
            () => 'recusado',
          );
      };
      expect(await tryAs({ action: 'add', add: [{ title: 'x' }] })).toBe('recusado');
      expect(await tryAs({ action: 'edit', subtasks: ['visto'], new_title: 'x' })).toBe('recusado');
      expect(await tryAs({ action: 'delete', subtasks: ['visto'] })).toBe('recusado');
      expect((await rows()).map((s) => s.title)).toEqual(['Pedir visto']);
      const log = await env.as(actor.userId, (tx) =>
        tx.selectFrom('auditLog').select('id').where('entity', '=', 'planSubtasks').execute(),
      );
      expect(log).toEqual([]);
    });

    it('usuário de outro espaço não enxerga nem liga lançamento à iniciativa', async () => {
      const r = await trip({ shared: true });
      const stranger = await newActor(env);
      const { draft_id: _omit, ...none } = await read('get_plan', { year }, stranger);
      void _omit;
      expect(none.empty).toBe(true);
      await env.as(stranger.userId, (tx) =>
        insertAccount(tx, stranger.workspaceId, { openingBalanceCents: 0, openingDate: '2024-01-01' }),
      );
      const t = await call(
        'draft_transactions',
        { items: [{ description: 'x', amount: 1, direction: 'out', plan_item: r.done.ids[0] }] },
        stranger,
      );
      expect(t.isError).toBe(true);
    });

    it('leitor consulta mas não escreve', async () => {
      const viewer = { ...other, role: 'viewer' as const };
      expect((await call('draft_plan_template', { year }, viewer)).isError).toBe(true);
    });
  });
});

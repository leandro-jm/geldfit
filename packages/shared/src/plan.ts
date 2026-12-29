import { addDays, addMonths, diffDays, startOfMonth, type ISODate } from './dates.js';
import type { Cents } from './money.js';
import type { GoalPlan } from './goals.js';

/** Plano do Ano: áreas da vida e iniciativas ligadas ao financeiro. */
export const PLAN_KINDS = {
  project: 'Projeto',
  habit: 'Hábito',
  event: 'Evento',
  financial: 'Financeiro',
} as const;
export const PLAN_STATUS = {
  planned: 'Planejada',
  active: 'Em andamento',
  paused: 'Pausada',
  done: 'Concluída',
  cancelled: 'Cancelada',
} as const;
export const PLAN_COLORS = ['blue', 'green', 'yellow', 'orange', 'purple', 'red', 'teal', 'pink'] as const;

export type PlanKind = keyof typeof PLAN_KINDS;
export type PlanStatus = keyof typeof PLAN_STATUS;
export type PlanColor = (typeof PLAN_COLORS)[number];

export interface PlanAreaDTO {
  id: string;
  name: string;
  color: PlanColor;
  position: number;
  mine: boolean;
  ownerName: string;
}

export interface PlanHabitDTO {
  target: number;
  period: 'week' | 'month';
  /** Dias com registro no período atual. */
  current: number;
  /** Período anterior completo; nulo se o hábito ainda não existia. */
  previous: number | null;
}

export interface PlanItemDTO {
  id: string;
  areaId: string;
  title: string;
  kind: PlanKind;
  status: PlanStatus;
  visibility: 'private' | 'shared';
  mine: boolean;
  startDate: ISODate | null;
  endDate: ISODate | null;
  costDate: ISODate | null;
  nextStep: string | null;
  notes: string | null;
  habit: PlanHabitDTO | null;
  /** Nulo = não informado; 0 = não tem custo. */
  budgetCents: Cents | null;
  /** Já saiu (lançado). */
  spentCents: Cents;
  /** Lançamento agendado ou parcela futura. */
  scheduledCents: Cents;
  goal: {
    id: string;
    name: string;
    savedCents: Cents;
    targetCents: Cents;
    monthlyCents: Cents;
    plan: GoalPlan;
  } | null;
  recurrence: { id: string; description: string; amountCents: Cents } | null;
  seasonal: { id: string; label: string; confirmed: boolean; totalCents: Cents } | null;
  progressPct: number | null;
  lastActivity: ISODate;
  checkins: number;
}

/** Histórico de uma iniciativa: registros de progresso e lançamentos ligados, do mais recente ao mais antigo. */
export interface PlanItemDetailDTO {
  checkins: Array<{
    id: string;
    date: ISODate;
    note: string | null;
    progressPct: number | null;
    author: string | null;
    mine: boolean;
  }>;
  transactions: Array<{
    id: string;
    date: ISODate;
    description: string;
    amountBrlCents: Cents;
    direction: 'in' | 'out';
    status: string;
  }>;
}

export type PlanInsightRule =
  | 'below_floor'
  | 'month_concentration'
  | 'goal_behind'
  | 'over_budget'
  | 'overdue'
  | 'stalled'
  | 'habit_behind'
  | 'missing_cost'
  | 'missing_date'
  | 'area_overload';

export interface PlanInsightDTO {
  rule: PlanInsightRule;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message: string;
  itemIds: string[];
}

export interface PlanMonthDTO {
  month: ISODate;
  /** Custo das iniciativas no mês (lançado, agendado e previsto). */
  costCents: Cents;
  items: Array<{ id: string; title: string; cents: Cents }>;
  /** Fechamento projetado; nulo em mês passado ou fora do horizonte. */
  closingCents: Cents | null;
  belowFloor: boolean;
}

export interface PlanDTO {
  year: number;
  today: ISODate;
  areas: PlanAreaDTO[];
  items: PlanItemDTO[];
  months: PlanMonthDTO[];
  totalCents: Cents;
  insights: PlanInsightDTO[];
}

export interface PlanTemplateItem {
  title: string;
  kind: PlanKind;
  habitTarget?: number;
  habitPeriod?: 'week' | 'month';
}
export interface PlanTemplateArea {
  name: string;
  color: PlanColor;
  items: PlanTemplateItem[];
}

/** Modelo inicial, editável antes de criar. Sugestões genéricas: nada de dados pessoais aqui. */
export const PLAN_TEMPLATE: PlanTemplateArea[] = [
  {
    name: 'Carreira',
    color: 'blue',
    items: [
      { title: 'Participar de eventos da área', kind: 'project' },
      { title: 'Fazer uma apresentação', kind: 'event' },
      { title: 'Virar referência em um tema no trabalho', kind: 'project' },
      { title: 'Tirar um projeto próprio do papel', kind: 'project' },
    ],
  },
  {
    name: 'Saúde',
    color: 'green',
    items: [
      { title: 'Check-up com cardiologista', kind: 'event' },
      { title: 'Check-up com oftalmologista', kind: 'event' },
      { title: 'Academia', kind: 'habit', habitTarget: 3, habitPeriod: 'week' },
    ],
  },
  {
    name: 'Finanças',
    color: 'yellow',
    items: [
      { title: 'IPTU, IPVA, seguro e revisão do carro', kind: 'financial' },
      { title: 'Aporte mensal na previdência', kind: 'financial' },
      { title: 'Amortizar o financiamento', kind: 'financial' },
      { title: 'Reserva de emergência', kind: 'financial' },
    ],
  },
  {
    name: 'Viagem',
    color: 'orange',
    items: [
      { title: 'Viagem do ano', kind: 'project' },
      { title: 'Passeio em família', kind: 'event' },
    ],
  },
  {
    name: 'Relações',
    color: 'purple',
    items: [
      { title: 'Planejar um aniversário', kind: 'event' },
      { title: 'Leitura em família', kind: 'habit', habitTarget: 2, habitPeriod: 'week' },
      { title: 'Projeto em família', kind: 'habit', habitTarget: 1, habitPeriod: 'month' },
    ],
  },
  {
    name: 'Aprendizado',
    color: 'red',
    items: [
      { title: 'Fazer um curso', kind: 'project' },
      { title: 'Praticar inglês', kind: 'habit', habitTarget: 2, habitPeriod: 'week' },
      { title: 'Ler um livro técnico', kind: 'project' },
      { title: 'Publicar um conteúdo próprio', kind: 'project' },
    ],
  },
];

const dow = (d: ISODate) => new Date(`${d}T12:00:00Z`).getUTCDay();
/** Início do período do hábito: segunda-feira ou dia 1º. */
export const habitPeriodStart = (d: ISODate, period: 'week' | 'month'): ISODate =>
  period === 'month' ? startOfMonth(d) : addDays(d, -((dow(d) + 6) % 7));

/** Conta dias distintos com registro no período atual e no anterior. */
export function habitProgress(
  dates: ISODate[],
  target: number,
  period: 'week' | 'month',
  since: ISODate,
  today: ISODate,
): PlanHabitDTO {
  const start = habitPeriodStart(today, period);
  const prev = period === 'month' ? addMonths(start, -1) : addDays(start, -7);
  const days = [...new Set(dates)];
  return {
    target,
    period,
    current: days.filter((d) => d >= start && d <= today).length,
    // só cobra um período que o hábito viveu inteiro
    previous: diffDays(prev, since) >= 0 ? days.filter((d) => d >= prev && d < start).length : null,
  };
}

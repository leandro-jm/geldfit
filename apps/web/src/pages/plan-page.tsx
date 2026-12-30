import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  History,
  ListChecks,
  Info,
  LayoutGrid,
  MoreVertical,
  Pencil,
  Plus,
  Share2,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  addMonths,
  formatBRL,
  formatDateBR,
  monthLabel,
  monthSpan,
  MONTHS_SHORT,
  parseAmount,
  PLAN_KINDS,
  PLAN_MAX_MONTHS,
  PLAN_MAX_SUBTASKS,
  PLAN_STATUS,
  PLAN_TEMPLATE,
  planCostEnd,
  planSplitLabel,
  startOfMonth,
  type PlanAreaDTO,
  type PlanColor,
  type PlanDTO,
  type PlanInsightDTO,
  type PlanItemDTO,
  type PlanKind,
  type PlanStatus,
  type PlanSubtaskDTO,
} from '@sf/shared';
import { useAction, usePlan, usePlanItemDetail } from '@/lib/queries';
import { useWorkspace } from '@/lib/workspace';
import { cn, todayLocalISO } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog, ResponsiveDialog } from '@/components/ui/dialog';
import { Field, Input, Select } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { Meter } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Checkbox, Switch } from '@/components/ui/switch';
import { Segmented } from '@/components/ui/tabs';
import { useChat } from '@/components/chat/chat-context';
import { Money } from '@/components/common/money';
import { EmptyState, ErrorState, PageHeader } from '@/components/common/states';

const COLOR: Record<PlanColor, string> = {
  blue: 'var(--chart-1)',
  orange: 'var(--chart-2)',
  green: 'var(--chart-3)',
  yellow: 'var(--chart-4)',
  pink: 'var(--chart-5)',
  purple: 'var(--chart-7)',
  red: 'var(--chart-8)',
  teal: '#0d9aa8',
};
const STATUS_TONE: Record<PlanStatus, 'neutral' | 'accent' | 'positive' | 'outline'> = {
  planned: 'neutral',
  active: 'accent',
  paused: 'outline',
  done: 'positive',
  cancelled: 'outline',
};
const toInput = (c: number) => (c / 100).toFixed(2).replace('.', ',');
const fail = (err: unknown) => toast.error(err instanceof Error ? err.message : 'Não foi possível salvar.');

function when(i: PlanItemDTO): string | null {
  if (i.startDate && i.endDate) {
    const [a, b] = [i.startDate, i.endDate].map((d) => MONTHS_SHORT[Number(d.slice(5, 7)) - 1]);
    return a === b ? formatDateBR(i.endDate) : `${a} a ${b}`;
  }
  const d = i.endDate ?? i.costDate;
  return d ? formatDateBR(d) : i.startDate ? `desde ${formatDateBR(i.startDate)}` : null;
}

function ItemCard({
  item,
  color,
  onOpen,
  onEdit,
  onCheckin,
  onDelete,
  onStatus,
  onShare,
  canWrite,
}: {
  item: PlanItemDTO;
  color: string;
  onOpen: () => void;
  onEdit: () => void;
  onCheckin: () => void;
  onDelete: () => void;
  onStatus: (s: PlanStatus) => void;
  onShare: () => void;
  canWrite: boolean;
}) {
  const used = item.spentCents + item.scheduledCents;
  const date = when(item);
  const closed = item.status === 'done' || item.status === 'cancelled';
  return (
    <li
      className={cn(
        'relative rounded-xl border border-l-4 bg-card p-3 hover:bg-subtle',
        closed && 'opacity-75',
      )}
      style={{ borderLeftColor: color }}
      data-testid="plan-item"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className={cn('text-sm font-medium', item.status === 'cancelled' && 'line-through')}>
            {/* o ::after estende o toque ao cartão inteiro */}
            <button
              type="button"
              className="text-left after:absolute after:inset-0 after:rounded-xl"
              aria-haspopup="dialog"
              onClick={onOpen}
            >
              {item.title}
            </button>
          </p>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">
            {[PLAN_KINDS[item.kind], date].filter(Boolean).join(' · ')}
          </p>
        </div>
        {canWrite ? (
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="relative z-10 -mr-1.5 -mt-1.5 size-8"
                aria-label={`Ações de ${item.title}`}
              >
                <MoreVertical aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem onSelect={onCheckin}>
                <Check aria-hidden /> Registrar progresso
              </MenuItem>
              <MenuItem onSelect={onOpen}>
                <ListChecks aria-hidden /> Subtarefas
              </MenuItem>
              <MenuItem onSelect={onOpen}>
                <History aria-hidden /> Ver histórico
              </MenuItem>
              {item.mine ? (
                <>
                  <MenuItem onSelect={onEdit}>
                    <Pencil aria-hidden /> Editar
                  </MenuItem>
                  <MenuItem onSelect={() => onStatus(closed ? 'active' : 'done')}>
                    <CircleCheck aria-hidden /> {closed ? 'Reabrir' : 'Concluir'}
                  </MenuItem>
                  <MenuItem onSelect={onShare}>
                    <Share2 aria-hidden />{' '}
                    {item.visibility === 'shared' ? 'Tornar privada' : 'Compartilhar com o espaço'}
                  </MenuItem>
                  <MenuItem onSelect={onDelete}>
                    <Trash2 aria-hidden /> Apagar
                  </MenuItem>
                </>
              ) : null}
            </MenuContent>
          </Menu>
        ) : null}
      </div>
      {item.nextStep && !closed ? (
        <p className="mt-1.5 text-[13px]">
          <span className="text-muted-foreground">Próximo passo:</span> {item.nextStep}
        </p>
      ) : null}
      {item.subtasks.length ? (
        <div className="mt-2">
          <p className="mb-1 text-[12.5px] text-muted-foreground">
            {item.subtasks.filter((s) => s.done).length} de {item.subtasks.length}{' '}
            {item.subtasks.length === 1 ? 'subtarefa feita' : 'subtarefas feitas'}
          </p>
          <Meter
            label={`Subtarefas de ${item.title}`}
            value={item.subtasks.filter((s) => s.done).length}
            max={item.subtasks.length}
            tone={item.subtasks.every((s) => s.done) ? 'positive' : 'accent'}
          />
        </div>
      ) : null}
      {item.habit ? (
        <div className="mt-2">
          <p className="mb-1 text-[12.5px] text-muted-foreground">
            {item.habit.current} de {item.habit.target}{' '}
            {item.habit.period === 'week' ? 'nesta semana' : 'neste mês'}
          </p>
          <Meter
            label={`Hábito ${item.title}`}
            value={Math.min(item.habit.current, item.habit.target)}
            max={item.habit.target}
            tone={item.habit.current >= item.habit.target ? 'positive' : 'accent'}
          />
        </div>
      ) : null}
      {item.budgetCents || used ? (
        <p className="mt-2 text-[13px]">
          <Money cents={used} className="font-medium" />
          {item.budgetCents ? (
            <span className="text-muted-foreground">
              {' '}
              de <Money cents={item.budgetCents} /> previstos
            </span>
          ) : (
            <span className="text-muted-foreground"> gastos</span>
          )}
        </p>
      ) : null}
      {item.budgetCents && item.costDate && item.costMonths ? (
        <p className="money mt-0.5 text-[12.5px] text-muted-foreground">
          {planSplitLabel(item.budgetCents, item.costDate, item.costMonths)}
        </p>
      ) : null}
      {item.goal ? (
        <div className="mt-2">
          <p className="mb-1 text-[12.5px] text-muted-foreground">
            Guardado <Money cents={item.goal.savedCents} /> de <Money cents={item.goal.targetCents} />
          </p>
          <Meter
            label={`Meta ${item.goal.name}`}
            value={item.goal.savedCents}
            max={item.goal.targetCents}
            tone={['behind', 'overdue'].includes(item.goal.plan.status) ? 'warning' : 'accent'}
          />
        </div>
      ) : null}
      {item.recurrence ? (
        <p className="mt-1.5 text-[12.5px] text-muted-foreground">
          Recorrência: {item.recurrence.description}, <Money cents={item.recurrence.amountCents} />
        </p>
      ) : null}
      {item.seasonal ? (
        <p className="mt-1.5 text-[12.5px] text-muted-foreground">
          Calendário anual: {item.seasonal.label}, <Money cents={item.seasonal.totalCents} />
        </p>
      ) : null}
      {item.status !== 'planned' || item.progressPct !== null || item.visibility === 'shared' ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {item.status !== 'planned' ? (
            <Badge tone={STATUS_TONE[item.status]}>{PLAN_STATUS[item.status]}</Badge>
          ) : null}
          {item.progressPct !== null ? <Badge tone="outline">{item.progressPct}%</Badge> : null}
          {item.visibility === 'shared' ? (
            <Badge tone="outline">
              <Users aria-hidden /> compartilhada
            </Badge>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Valor em milhares, para caber na coluna do mês. */
function Thousands({ cents, negative }: { cents: number; negative?: boolean }) {
  const text = (cents / 100_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
  return (
    <span className={cn('money tnum', negative && 'font-medium text-negative')} title={formatBRL(cents)}>
      {text}
    </span>
  );
}

/** Linha do tempo por área, com o custo do plano embaixo de cada mês. */
function YearView({ plan }: { plan: PlanDTO }) {
  const max = Math.max(1, ...plan.months.map((m) => m.costCents));
  const current = startOfMonth(plan.today);
  const col = (d: string) => {
    const y = Number(d.slice(0, 4));
    return y < plan.year ? 1 : y > plan.year ? 12 : Number(d.slice(5, 7));
  };
  const dated = plan.areas
    .map((a) => ({
      area: a,
      items: plan.items.filter(
        (i) => i.areaId === a.id && i.status !== 'cancelled' && (i.startDate || i.endDate || i.costDate),
      ),
    }))
    .filter((g) => g.items.length);
  const undated = plan.items.filter(
    (i) => i.status !== 'cancelled' && !i.startDate && !i.endDate && !i.costDate,
  );
  return (
    <Card className="p-4">
      <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Linha do ano de ${plan.year}`}>
        <div className="min-w-[680px]">
          <div className="grid grid-cols-[108px_repeat(12,minmax(0,1fr))] gap-x-1 text-center text-[12px] text-muted-foreground">
            <span />
            {plan.months.map((m, k) => (
              <span
                key={m.month}
                className={cn('pb-1.5', m.month === current && 'font-semibold text-foreground')}
              >
                {MONTHS_SHORT[k]}
              </span>
            ))}
          </div>
          {dated.map(({ area, items }) => (
            <div key={area.id} className="grid grid-cols-[108px_1fr] gap-x-1 border-t py-2">
              <h3 className="truncate pt-1 text-[13px] font-medium">{area.name}</h3>
              <ul className="space-y-1">
                {items.map((i) => {
                  // com o custo dividido, a barra cobre também os meses de pagamento
                  const split = i.costMonths ? i.costDate : null;
                  const first = i.startDate ?? i.endDate ?? i.costDate!;
                  const from = col(split && split < first ? split : first);
                  const to = Math.max(
                    from,
                    i.kind === 'habit' && !i.endDate ? 12 : col(i.endDate ?? i.costDate ?? i.startDate!),
                    split ? col(planCostEnd(i)!) : 1,
                  );
                  // rótulo de barra curta transborda para o lado que tem espaço
                  const right = to - from < 2 && from > 9;
                  return (
                    <li key={i.id} className="grid grid-cols-12 gap-x-1">
                      <span
                        className={cn(
                          'flex h-6 min-w-0 items-center rounded-md bg-muted',
                          right && 'justify-end',
                        )}
                        style={{
                          gridColumn: `${from} / ${to + 1}`,
                          [right ? 'borderRight' : 'borderLeft']: `4px solid ${COLOR[area.color]}`,
                        }}
                      >
                        <span className="whitespace-nowrap px-1.5 text-[12px]">
                          {i.title}
                          {i.status === 'done' ? (
                            <Check className="ml-1 inline size-3" aria-label="concluída" />
                          ) : null}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          <div className="grid grid-cols-[108px_repeat(12,minmax(0,1fr))] items-end gap-x-1 border-t pt-3">
            <span className="self-center text-[13px] font-medium">Custo do plano</span>
            {plan.months.map((m) => (
              <div
                key={m.month}
                className="flex h-24 flex-col items-center justify-end gap-1 text-[11px]"
                title={
                  m.items.length
                    ? `${monthLabel(m.month, true)}: ${m.items.map((x) => `${x.title} ${formatBRL(x.cents)}`).join(', ')}`
                    : undefined
                }
              >
                {m.costCents ? <Thousands cents={m.costCents} /> : null}
                <span
                  className={cn(
                    'w-3/5 rounded-t',
                    m.belowFloor && m.costCents ? 'bg-negative' : 'bg-primary',
                  )}
                  style={{ height: m.costCents > 0 ? `${Math.max(3, (m.costCents / max) * 60)}px` : 1 }}
                />
              </div>
            ))}
          </div>
          <div className="grid grid-cols-[108px_repeat(12,minmax(0,1fr))] gap-x-1 pt-2 text-center text-[11px] text-muted-foreground">
            <span className="text-left text-[13px]">Saldo previsto</span>
            {plan.months.map((m) =>
              m.closingCents === null ? (
                <span key={m.month}>–</span>
              ) : (
                <Thousands key={m.month} cents={m.closingCents} negative={m.belowFloor} />
              ),
            )}
          </div>
        </div>
      </div>
      <p className="mt-2 text-[12px] text-muted-foreground">
        Valores em milhares de reais. Vermelho: o mês fecha abaixo do seu piso.
      </p>
      {undated.length ? (
        <p className="mt-3 border-t pt-3 text-[13px] text-muted-foreground">
          Sem data: {undated.map((i) => i.title).join(', ')}.
        </p>
      ) : null}
    </Card>
  );
}

const INSIGHT_ICON = { critical: AlertTriangle, warning: AlertTriangle, info: Info } as const;

function Insights({ insights, year }: { insights: PlanInsightDTO[]; year: number }) {
  const chat = useChat();
  const [all, setAll] = useState(false);
  if (!insights.length) return null;
  const shown = all ? insights : insights.slice(0, 3);
  return (
    <Card className="mb-4 divide-y" data-testid="plan-insights">
      {shown.map((i, k) => {
        const Icon = INSIGHT_ICON[i.severity];
        return (
          <div key={`${i.rule}-${k}`} className="flex items-start gap-3 px-4 py-3">
            <Icon
              aria-hidden
              className={cn(
                'mt-0.5 size-4 shrink-0',
                i.severity === 'critical'
                  ? 'text-negative'
                  : i.severity === 'warning'
                    ? 'text-warning'
                    : 'text-muted-foreground',
              )}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{i.title}</p>
              <p className="money mt-0.5 text-[13px] text-muted-foreground">{i.message}</p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Resolver no chat: ${i.title}`}
              onClick={() =>
                chat.openChat({
                  text: `No meu plano de ${year}: ${i.title}. O que dá para fazer?`,
                  context: { panel: `Plano ${year}`, detail: i.message },
                })
              }
            >
              Resolver
            </Button>
          </div>
        );
      })}
      {insights.length > 3 ? (
        <button
          type="button"
          className="w-full px-4 py-2.5 text-left text-[13px] font-medium text-primary hover:underline"
          onClick={() => setAll(!all)}
        >
          {all ? 'Mostrar menos' : `Ver mais ${insights.length - 3}`}
        </button>
      ) : null}
    </Card>
  );
}

const BLANK = {
  title: '',
  area: '',
  newArea: '',
  kind: 'project' as PlanKind,
  status: 'planned' as PlanStatus,
  start: '',
  end: '',
  cost: '',
  costDate: '',
  split: false,
  splitStart: '',
  splitMonths: '',
  nextStep: '',
  notes: '',
  target: '3',
  period: 'week' as 'week' | 'month',
  shared: false,
};
const NEW_AREA = '__new';

function ItemForm({
  item,
  areaId,
  plan,
  open,
  onClose,
}: {
  item: PlanItemDTO | null;
  areaId: string | null;
  plan: PlanDTO;
  open: boolean;
  onClose: () => void;
}) {
  const action = useAction();
  const mine = plan.areas.filter((a) => a.mine);
  const [f, setF] = useState(BLANK);
  useEffect(() => {
    if (!open) return;
    const area = plan.areas.find((a) => a.id === (item?.areaId ?? areaId))?.name;
    setF(
      item
        ? {
            title: item.title,
            area: area ?? '',
            newArea: '',
            kind: item.kind,
            status: item.status,
            start: item.startDate ?? '',
            end: item.endDate ?? '',
            cost: item.budgetCents !== null ? toInput(item.budgetCents) : '',
            costDate: item.costMonths ? '' : (item.costDate ?? ''),
            split: Boolean(item.costMonths),
            splitStart: item.costMonths ? startOfMonth(item.costDate!) : '',
            splitMonths: item.costMonths ? String(item.costMonths) : '',
            nextStep: item.nextStep ?? '',
            notes: item.notes ?? '',
            target: String(item.habit?.target ?? 3),
            period: item.habit?.period ?? 'week',
            shared: item.visibility === 'shared',
          }
        : { ...BLANK, area: area ?? mine[0]?.name ?? NEW_AREA },
    );
    // só ao abrir: uma atualização em tempo real não pode apagar o que está sendo digitado
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const cost = f.cost.trim() ? parseAmount(f.cost) : null;
  const area = f.area === NEW_AREA ? f.newArea.trim() : f.area;
  const target = Number(f.target);
  const badDates = Boolean(f.start && f.end && f.end < f.start);
  const set = (patch: Partial<typeof BLANK>) => setF({ ...f, ...patch });
  const splitMonths = Number(f.splitMonths);
  const badSplit =
    f.split && !(Number.isInteger(splitMonths) && splitMonths >= 2 && splitMonths <= PLAN_MAX_MONTHS);
  const thisMonth = startOfMonth(todayLocalISO());
  const january = `${plan.year}-01-01`;
  const splitFrom = [thisMonth, january, f.splitStart || january].sort()[0]!;
  const splitTo = [`${plan.year}-12-01`, f.splitStart].sort().at(-1)!;
  const toggleSplit = (split: boolean) => {
    if (!split || f.splitStart) return set({ split });
    // sugere o período da própria iniciativa; sem ele, o ano do plano
    const base = startOfMonth(f.start || f.costDate || january);
    const start = base < thisMonth ? thisMonth : base;
    const end = f.end && monthSpan(start, f.end) >= 2 ? f.end : `${start.slice(0, 4)}-12-01`;
    const n = monthSpan(start, end);
    set({ split, splitStart: start, splitMonths: String(n >= 2 ? Math.min(n, PLAN_MAX_MONTHS) : 12) });
  };
  const badCost = f.cost.trim() !== '' && (cost === null || cost < 0);
  const valid =
    f.title.trim() &&
    area &&
    !badDates &&
    !badCost &&
    !badSplit &&
    (f.kind !== 'habit' || (target >= 1 && target <= 31));
  const submit = async () => {
    if (!valid) return;
    const fields = {
      title: f.title.trim(),
      area,
      kind: f.kind,
      status: f.status,
      visibility: f.shared ? 'shared' : 'private',
      startDate: f.start || null,
      endDate: f.end || null,
      budgetCents: cost,
      costDate: (f.split ? f.splitStart : f.costDate) || null,
      costMonths: f.split ? splitMonths : null,
      nextStep: f.nextStep.trim() || null,
      notes: f.notes.trim() || null,
      habitTarget: f.kind === 'habit' ? target : null,
      habitPeriod: f.kind === 'habit' ? f.period : null,
    };
    try {
      const r = await action.mutateAsync(
        item
          ? { kind: 'plan_item', payload: { id: item.id, changes: fields } }
          : { kind: 'plan_items', payload: { year: plan.year, items: [fields] } },
      );
      toast.success(r.summary, { description: r.impact ?? undefined });
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={item ? 'Editar iniciativa' : 'Nova iniciativa'}
      description="Com custo e data, entra na projeção."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => void submit()} disabled={!valid || action.isPending}>
            Salvar
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Nome" htmlFor="pi-title" className="col-span-2">
          <Input
            id="pi-title"
            value={f.title}
            maxLength={120}
            onChange={(e) => set({ title: e.target.value })}
            placeholder="Ex.: Viagem para a praia"
          />
        </Field>
        <Field label="Área" htmlFor="pi-area">
          <Select id="pi-area" value={f.area} onChange={(e) => set({ area: e.target.value })}>
            {mine.map((a) => (
              <option key={a.id} value={a.name}>
                {a.name}
              </option>
            ))}
            <option value={NEW_AREA}>Nova área…</option>
          </Select>
        </Field>
        <Field label="Tipo" htmlFor="pi-kind">
          <Select id="pi-kind" value={f.kind} onChange={(e) => set({ kind: e.target.value as PlanKind })}>
            {Object.entries(PLAN_KINDS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        {f.area === NEW_AREA ? (
          <Field label="Nome da área" htmlFor="pi-newarea" className="col-span-2">
            <Input
              id="pi-newarea"
              value={f.newArea}
              maxLength={40}
              onChange={(e) => set({ newArea: e.target.value })}
            />
          </Field>
        ) : null}
        {f.kind === 'habit' ? (
          <>
            <Field label="Quantas vezes" htmlFor="pi-target">
              <Input
                id="pi-target"
                type="number"
                min={1}
                max={31}
                value={f.target}
                onChange={(e) => set({ target: e.target.value })}
              />
            </Field>
            <Field label="Por" htmlFor="pi-period">
              <Select
                id="pi-period"
                value={f.period}
                onChange={(e) => set({ period: e.target.value as 'week' | 'month' })}
              >
                <option value="week">Semana</option>
                <option value="month">Mês</option>
              </Select>
            </Field>
          </>
        ) : null}
        <Field label="Início" htmlFor="pi-start">
          <Input id="pi-start" type="date" value={f.start} onChange={(e) => set({ start: e.target.value })} />
        </Field>
        <Field
          label="Prazo ou data"
          htmlFor="pi-end"
          hint={badDates ? <span className="text-negative">O prazo é antes do início.</span> : undefined}
        >
          <Input id="pi-end" type="date" value={f.end} onChange={(e) => set({ end: e.target.value })} />
        </Field>
        <Field
          label="Custo previsto (R$)"
          htmlFor="pi-cost"
          hint={badCost ? <span className="text-negative">Valor inválido.</span> : 'Zero se não tiver custo.'}
        >
          <Input
            id="pi-cost"
            inputMode="decimal"
            value={f.cost}
            onChange={(e) => set({ cost: e.target.value })}
          />
        </Field>
        {f.split ? (
          <Field
            label="Número de meses"
            htmlFor="pi-split-n"
            hint={
              badSplit ? <span className="text-negative">De 2 a {PLAN_MAX_MONTHS} meses.</span> : undefined
            }
          >
            <Input
              id="pi-split-n"
              type="number"
              min={2}
              max={PLAN_MAX_MONTHS}
              value={f.splitMonths}
              onChange={(e) => set({ splitMonths: e.target.value })}
            />
          </Field>
        ) : (
          <Field label="Quando sai o dinheiro" htmlFor="pi-costdate" hint="Vazio usa o prazo.">
            <Input
              id="pi-costdate"
              type="date"
              value={f.costDate}
              onChange={(e) => set({ costDate: e.target.value })}
            />
          </Field>
        )}
        <div className="col-span-2 flex items-center gap-2.5">
          <Switch id="pi-split" checked={f.split} onCheckedChange={toggleSplit} />
          <label htmlFor="pi-split" className="text-[13px]">
            Dividir o custo por mês
          </label>
        </div>
        {f.split ? (
          <>
            <Field label="Primeiro mês" htmlFor="pi-split-start">
              <Select
                id="pi-split-start"
                value={f.splitStart}
                onChange={(e) => set({ splitStart: e.target.value })}
              >
                {Array.from({ length: monthSpan(splitFrom, splitTo) }, (_, k) => addMonths(splitFrom, k)).map(
                  (m) => (
                    <option key={m} value={m}>
                      {monthLabel(m)}
                    </option>
                  ),
                )}
              </Select>
            </Field>
            <Field label="Último mês" htmlFor="pi-split-end">
              <Select
                id="pi-split-end"
                value={badSplit ? '' : addMonths(f.splitStart, splitMonths - 1)}
                onChange={(e) => set({ splitMonths: String(monthSpan(f.splitStart, e.target.value)) })}
              >
                {badSplit ? <option value="">–</option> : null}
                {Array.from({ length: PLAN_MAX_MONTHS - 1 }, (_, k) => addMonths(f.splitStart, k + 1)).map(
                  (m) => (
                    <option key={m} value={m}>
                      {monthLabel(m)}
                    </option>
                  ),
                )}
              </Select>
            </Field>
            {badSplit || badCost ? null : (
              <p className="money col-span-2 -mt-1 text-[13px] text-muted-foreground" aria-live="polite">
                {cost
                  ? `${planSplitLabel(cost, f.splitStart, splitMonths)}.`
                  : 'Informe o custo previsto para ver a parcela.'}
                {f.splitStart < thisMonth
                  ? ' O que não foi lançado nos meses que já passaram soma no mês atual.'
                  : ''}
              </p>
            )}
          </>
        ) : null}
        <Field label="Próximo passo" htmlFor="pi-next" className="col-span-2">
          <Input
            id="pi-next"
            value={f.nextStep}
            maxLength={200}
            onChange={(e) => set({ nextStep: e.target.value })}
          />
        </Field>
        <Field label="Situação" htmlFor="pi-status">
          <Select
            id="pi-status"
            value={f.status}
            onChange={(e) => set({ status: e.target.value as PlanStatus })}
          >
            {Object.entries(PLAN_STATUS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex items-center gap-2.5 self-end pb-2">
          <Switch id="pi-shared" checked={f.shared} onCheckedChange={(shared) => set({ shared })} />
          <label htmlFor="pi-shared" className="text-[13px]">
            Compartilhar com o espaço
          </label>
        </div>
      </div>
    </ResponsiveDialog>
  );
}

function CheckinForm({ item, onClose }: { item: PlanItemDTO | null; onClose: () => void }) {
  const action = useAction();
  const [f, setF] = useState({ date: '', note: '', pct: '' });
  useEffect(() => {
    if (item) setF({ date: todayLocalISO(), note: '', pct: '' });
  }, [item]);
  const pct = f.pct === '' ? null : Number(f.pct);
  const valid =
    f.date &&
    f.date <= todayLocalISO() &&
    (pct === null || (Number.isInteger(pct) && pct >= 0 && pct <= 100));
  const submit = async () => {
    try {
      const r = await action.mutateAsync({
        kind: 'plan_checkin',
        payload: { itemId: item!.id, dates: [f.date], note: f.note.trim() || null, progressPct: pct },
      });
      toast.success(r.summary);
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  return (
    <ResponsiveDialog
      open={Boolean(item)}
      onOpenChange={(o) => !o && onClose()}
      title="Registrar progresso"
      description={item?.title}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => void submit()} disabled={!valid || action.isPending}>
            Registrar
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Data" htmlFor="pc-date" className={item?.habit ? 'col-span-2' : undefined}>
          <Input
            id="pc-date"
            type="date"
            max={todayLocalISO()}
            value={f.date}
            onChange={(e) => setF({ ...f, date: e.target.value })}
          />
        </Field>
        {item?.habit ? null : (
          <Field label="Quanto está pronto (%)" htmlFor="pc-pct">
            <Input
              id="pc-pct"
              type="number"
              min={0}
              max={100}
              value={f.pct}
              onChange={(e) => setF({ ...f, pct: e.target.value })}
            />
          </Field>
        )}
        <Field label="O que avançou (opcional)" htmlFor="pc-note" className="col-span-2">
          <Input
            id="pc-note"
            value={f.note}
            maxLength={500}
            onChange={(e) => setF({ ...f, note: e.target.value })}
          />
        </Field>
      </div>
    </ResponsiveDialog>
  );
}

function ItemHistory({
  item,
  canWrite,
  onDelete,
}: {
  item: PlanItemDTO;
  canWrite: boolean;
  onDelete: (id: string, date: string) => void;
}) {
  const q = usePlanItemDetail(item.id);
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data)
    return <Skeleton className="h-32 rounded-xl" aria-busy="true" aria-label="Carregando o histórico" />;
  const { checkins, transactions } = q.data;
  const today = todayLocalISO();
  return (
    <div className="space-y-5">
      <section aria-labelledby="ph-checkins">
        <h3 id="ph-checkins" className="mb-2 text-sm font-semibold">
          Histórico de progresso
        </h3>
        {checkins.length ? (
          <ol className="ml-1 border-l" data-testid="plan-history">
            {checkins.map((c) => (
              <li key={c.id} className="relative flex items-start gap-2 pb-3 pl-4 last:pb-0">
                <span
                  aria-hidden
                  className="absolute -left-[5px] top-1.5 size-[9px] rounded-full bg-primary ring-2 ring-card"
                />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-x-2 text-[13px]">
                    <span className="tnum font-medium">{formatDateBR(c.date)}</span>
                    {c.progressPct !== null ? <Badge tone="outline">{c.progressPct}%</Badge> : null}
                    {!c.mine && c.author ? <span className="text-muted-foreground">{c.author}</span> : null}
                  </p>
                  <p className={cn('mt-0.5 break-words text-[13px]', !c.note && 'text-muted-foreground')}>
                    {c.note ?? 'Sem anotação'}
                  </p>
                </div>
                {c.mine && canWrite ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="-mt-1.5 size-8"
                    aria-label={`Apagar o registro de ${formatDateBR(c.date)}`}
                    onClick={() => onDelete(c.id, c.date)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-[13px] text-muted-foreground">Nenhum registro ainda.</p>
        )}
        {item.checkins > checkins.length ? (
          <p className="mt-2 text-[12.5px] text-muted-foreground">
            Mostrando os {checkins.length} mais recentes de {item.checkins}.
          </p>
        ) : null}
      </section>
      {transactions.length ? (
        <section aria-labelledby="ph-tx">
          <h3 id="ph-tx" className="mb-1 text-sm font-semibold">
            Lançamentos ligados
          </h3>
          <ul className="divide-y">
            {transactions.map((t) => (
              <li key={t.id} className="flex items-baseline gap-3 py-2 text-[13px]">
                <div className="min-w-0 flex-1">
                  <p className="break-words">{t.description}</p>
                  <p className="text-[12.5px] text-muted-foreground">
                    {formatDateBR(t.date)}
                    {t.status !== 'posted' || t.date > today ? ' · agendado' : ''}
                  </p>
                </div>
                <span className="shrink-0 font-medium">
                  {t.direction === 'in' ? '+' : null}
                  <Money cents={t.amountBrlCents} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** Passos da iniciativa: marcar, criar, editar e apagar sem sair dos detalhes. */
function Subtasks({
  item,
  canWrite,
  onDelete,
}: {
  item: PlanItemDTO;
  canWrite: boolean;
  onDelete: (s: PlanSubtaskDTO) => void;
}) {
  const action = useAction();
  const edits = canWrite && item.mine;
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [editing, setEditing] = useState<{ id: string; title: string; due: string } | null>(null);
  // marca na hora; os dados novos do servidor substituem
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  useEffect(() => setTicked({}), [item.subtasks]);
  const today = todayLocalISO();
  const isDone = (s: PlanSubtaskDTO) => ticked[s.id] ?? s.done;
  const done = item.subtasks.filter(isDone).length;

  const save = async (change: { add?: object[]; update?: object[] }) => {
    try {
      await action.mutateAsync({ kind: 'plan_subtasks', payload: { itemId: item.id, ...change } });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  };
  const tick = async (s: PlanSubtaskDTO, value: boolean) => {
    setTicked((t) => ({ ...t, [s.id]: value }));
    if (!(await save({ update: [{ id: s.id, done: value }] })))
      setTicked(({ [s.id]: _undo, ...rest }) => (void _undo, rest));
  };
  const add = async () => {
    if (!title.trim() || action.isPending) return;
    if (await save({ add: [{ title: title.trim(), dueDate: due || null }] })) {
      setTitle('');
      setDue('');
    }
  };
  const saveEdit = async () => {
    if (!editing?.title.trim() || action.isPending) return;
    const change = { id: editing.id, title: editing.title.trim(), dueDate: editing.due || null };
    if (await save({ update: [change] })) setEditing(null);
  };
  if (!item.subtasks.length && !edits) return null;
  return (
    <section aria-labelledby="ps-title">
      <h3 id="ps-title" className="mb-2 text-sm font-semibold">
        Subtarefas
        {item.subtasks.length ? (
          <span className="ml-1.5 font-normal text-muted-foreground">
            {done} de {item.subtasks.length}
          </span>
        ) : null}
      </h3>
      {item.subtasks.length ? (
        <ul className="mb-2 divide-y" data-testid="plan-subtasks">
          {item.subtasks.map((s) =>
            editing?.id === s.id ? (
              <li key={s.id} className="py-2">
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveEdit();
                  }}
                >
                  <Input
                    aria-label="Nome da subtarefa"
                    className="min-w-0 basis-full"
                    maxLength={160}
                    autoFocus
                    value={editing.title}
                    onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                  />
                  <Input
                    aria-label="Prazo da subtarefa"
                    type="date"
                    className="min-w-0 flex-1"
                    value={editing.due}
                    onChange={(e) => setEditing({ ...editing, due: e.target.value })}
                  />
                  <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>
                    Cancelar
                  </Button>
                  <Button type="submit" size="sm" disabled={!editing.title.trim() || action.isPending}>
                    Salvar
                  </Button>
                </form>
              </li>
            ) : (
              <li key={s.id} className="flex items-center gap-2.5 py-1.5">
                <Checkbox
                  id={`ps-${s.id}`}
                  checked={isDone(s)}
                  disabled={!canWrite}
                  onCheckedChange={(v) => void tick(s, v === true)}
                />
                <label htmlFor={`ps-${s.id}`} className="min-w-0 flex-1 cursor-pointer py-1 text-[13px]">
                  <span className={cn('break-words', isDone(s) && 'text-muted-foreground line-through')}>
                    {s.title}
                  </span>
                  {s.dueDate ? (
                    <span
                      className={cn(
                        'block text-[12.5px]',
                        !isDone(s) && s.dueDate < today ? 'text-negative' : 'text-muted-foreground',
                      )}
                    >
                      {!isDone(s) && s.dueDate < today ? 'venceu em' : 'até'} {formatDateBR(s.dueDate)}
                    </span>
                  ) : null}
                </label>
                {edits ? (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8"
                      aria-label={`Editar a subtarefa ${s.title}`}
                      onClick={() => setEditing({ id: s.id, title: s.title, due: s.dueDate ?? '' })}
                    >
                      <Pencil aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="-ml-2 size-8"
                      aria-label={`Apagar a subtarefa ${s.title}`}
                      onClick={() => onDelete(s)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </>
                ) : null}
              </li>
            ),
          )}
        </ul>
      ) : null}
      {edits && item.subtasks.length < PLAN_MAX_SUBTASKS ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Input
            aria-label="Nova subtarefa"
            placeholder="Nova subtarefa"
            className="min-w-0 basis-full"
            maxLength={160}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          {title.trim() ? (
            <>
              <Input
                aria-label="Prazo da nova subtarefa (opcional)"
                type="date"
                className="min-w-0 flex-1"
                value={due}
                onChange={(e) => setDue(e.target.value)}
              />
              <Button type="submit" variant="outline" disabled={action.isPending}>
                <Plus aria-hidden /> Adicionar
              </Button>
            </>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}

/** Detalhes da iniciativa: situação, custo, subtarefas, histórico de progresso e lançamentos. */
function ItemDetail({
  item,
  open,
  canWrite,
  onClose,
  onCheckin,
  onDeleteCheckin,
  onDeleteSubtask,
}: {
  item: PlanItemDTO | null;
  open: boolean;
  canWrite: boolean;
  onClose: () => void;
  onCheckin: () => void;
  onDeleteCheckin: (id: string, date: string) => void;
  onDeleteSubtask: (s: PlanSubtaskDTO) => void;
}) {
  if (!item) return null;
  const used = item.spentCents + item.scheduledCents;
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={item.title}
      description={[
        PLAN_KINDS[item.kind],
        PLAN_STATUS[item.status],
        item.progressPct !== null ? `${item.progressPct}% pronto` : null,
        when(item),
      ]
        .filter(Boolean)
        .join(' · ')}
      footer={
        canWrite ? (
          <Button onClick={onCheckin}>
            <Check aria-hidden /> Registrar progresso
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-5">
        {item.nextStep || item.notes || item.budgetCents || used ? (
          <div className="space-y-1.5 text-[13px]">
            {item.nextStep ? (
              <p>
                <span className="text-muted-foreground">Próximo passo:</span> {item.nextStep}
              </p>
            ) : null}
            {item.budgetCents || used ? (
              <p>
                <span className="text-muted-foreground">Gasto e agendado:</span> <Money cents={used} />
                {item.budgetCents ? (
                  <>
                    {' '}
                    de <Money cents={item.budgetCents} /> previstos
                  </>
                ) : null}
              </p>
            ) : null}
            {item.budgetCents && item.costDate && item.costMonths ? (
              <p className="money">
                <span className="text-muted-foreground">Dividido por mês:</span>{' '}
                {planSplitLabel(item.budgetCents, item.costDate, item.costMonths)}
              </p>
            ) : null}
            {item.notes ? <p className="whitespace-pre-wrap break-words">{item.notes}</p> : null}
          </div>
        ) : null}
        <Subtasks key={`s-${item.id}`} item={item} canWrite={canWrite} onDelete={onDeleteSubtask} />
        <ItemHistory key={item.id} item={item} canWrite={canWrite} onDelete={onDeleteCheckin} />
      </div>
    </ResponsiveDialog>
  );
}

function Start({ year, canWrite }: { year: number; canWrite: boolean }) {
  const action = useAction();
  const template = async () => {
    try {
      const r = await action.mutateAsync({
        kind: 'plan_items',
        payload: {
          year,
          areas: PLAN_TEMPLATE.map(({ name, color }, position) => ({ name, color, position })),
          items: PLAN_TEMPLATE.flatMap((t) => t.items.map((i) => ({ ...i, area: t.name }))),
        },
      });
      toast.success(r.summary);
    } catch (err) {
      fail(err);
    }
  };
  return (
    <EmptyState
      icon={<LayoutGrid className="size-5" aria-hidden />}
      title={`Monte seu plano de ${year}`}
      hint="Conte no chat o que você quer para o ano, mande a foto do seu quadro ou comece pelo modelo e ajuste. Só você vê, até compartilhar."
      prompt={canWrite ? `Quero montar meu plano de ${year}` : undefined}
    >
      {canWrite ? (
        <Button size="sm" className="mt-2" disabled={action.isPending} onClick={() => void template()}>
          Usar o modelo com seis áreas
        </Button>
      ) : null}
    </EmptyState>
  );
}

export function PlanPage() {
  const [year, setYear] = useState<number | null>(null);
  const q = usePlan(year);
  const { canWrite } = useWorkspace();
  const action = useAction();
  const [view, setView] = useState<'quadro' | 'ano'>('quadro');
  const [form, setForm] = useState<{ item: PlanItemDTO | null; areaId: string | null } | null>(null);
  const [checkin, setCheckin] = useState<PlanItemDTO | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{
    entity: 'planItems' | 'planAreas' | 'planCheckins' | 'planSubtasks';
    id: string;
    name: string;
  } | null>(null);
  const plan = q.data;
  const done = plan?.items.filter((i) => i.status === 'done').length ?? 0;

  const change = async (id: string, changes: Record<string, unknown>) => {
    try {
      const r = await action.mutateAsync({ kind: 'plan_item', payload: { id, changes } });
      toast.success(r.summary, { description: r.impact ?? undefined });
    } catch (err) {
      fail(err);
    }
  };
  const remove = async () => {
    try {
      const r = await action.mutateAsync({
        kind: 'delete',
        payload: { entity: removing!.entity, ids: [removing!.id] },
      });
      toast.success(r.summary, { description: r.impact ?? undefined });
      setRemoving(null);
    } catch (err) {
      fail(err);
    }
  };

  const shownYear = year ?? plan?.year ?? Number(todayLocalISO().slice(0, 4));
  // ao trocar de ano, a consulta segura os dados do anterior até chegar o novo
  const ready = plan && plan.year === shownYear;
  const areaTitle = (a: PlanAreaDTO) => (a.mine ? a.name : `${a.name} · ${a.ownerName}`);

  return (
    <div>
      <PageHeader
        title="Plano do Ano"
        description={
          ready && plan.items.length ? (
            <>
              {plan.items.length} {plan.items.length === 1 ? 'iniciativa' : 'iniciativas'}, {done}{' '}
              {done === 1 ? 'concluída' : 'concluídas'}. Custo no ano: <Money cents={plan.totalCents} />
            </>
          ) : (
            'O que você quer para o ano, junto do dinheiro que isso pede.'
          )
        }
        actions={
          <>
            <div className="flex items-center rounded-xl bg-muted p-1" role="group" aria-label="Ano do plano">
              <button
                type="button"
                aria-label="Ano anterior"
                className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                onClick={() => setYear(shownYear - 1)}
              >
                <ChevronLeft className="size-4" aria-hidden />
              </button>
              <span className="tnum px-1 text-[13px] font-medium" aria-live="polite">
                {shownYear}
              </span>
              <button
                type="button"
                aria-label="Próximo ano"
                className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                onClick={() => setYear(shownYear + 1)}
              >
                <ChevronRight className="size-4" aria-hidden />
              </button>
            </div>
            {ready && plan.items.length ? (
              <Segmented
                label="Visão"
                value={view}
                onChange={setView}
                options={[
                  { value: 'quadro', label: 'Quadro' },
                  { value: 'ano', label: 'Ano' },
                ]}
              />
            ) : null}
            {ready && canWrite && plan.areas.length ? (
              <Button onClick={() => setForm({ item: null, areaId: null })}>
                <Plus aria-hidden /> Nova iniciativa
              </Button>
            ) : null}
          </>
        }
      />
      {q.error && !ready ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !ready ? (
        <div
          className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
          aria-busy="true"
          aria-label="Carregando o plano"
        >
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-56 rounded-2xl" />
          ))}
        </div>
      ) : !plan.areas.length ? (
        <Start year={plan.year} canWrite={canWrite} />
      ) : (
        <>
          <Insights insights={plan.insights} year={plan.year} />
          {view === 'ano' && plan.items.length ? (
            <YearView plan={plan} />
          ) : (
            <div className="grid items-start gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr))]">
              {plan.areas.map((a) => {
                const items = plan.items.filter((i) => i.areaId === a.id);
                return (
                  <section key={a.id} aria-label={areaTitle(a)} className="min-w-0">
                    <div className="mb-2 flex h-9 items-center gap-2">
                      <span
                        aria-hidden
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ background: COLOR[a.color] }}
                      />
                      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{areaTitle(a)}</h2>
                      {a.mine && canWrite ? (
                        <>
                          {items.length ? null : (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label={`Apagar a área ${a.name}`}
                              onClick={() => setRemoving({ entity: 'planAreas', id: a.id, name: a.name })}
                            >
                              <X aria-hidden />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            aria-label={`Nova iniciativa em ${a.name}`}
                            onClick={() => setForm({ item: null, areaId: a.id })}
                          >
                            <Plus aria-hidden />
                          </Button>
                        </>
                      ) : null}
                    </div>
                    {items.length ? (
                      <ul className="space-y-2">
                        {items.map((i) => (
                          <ItemCard
                            key={i.id}
                            item={i}
                            color={COLOR[a.color]}
                            canWrite={canWrite}
                            onOpen={() => setDetailId(i.id)}
                            onEdit={() => setForm({ item: i, areaId: i.areaId })}
                            onCheckin={() => setCheckin(i)}
                            onDelete={() => setRemoving({ entity: 'planItems', id: i.id, name: i.title })}
                            onStatus={(status) => void change(i.id, { status })}
                            onShare={() =>
                              void change(i.id, {
                                visibility: i.visibility === 'shared' ? 'private' : 'shared',
                              })
                            }
                          />
                        ))}
                      </ul>
                    ) : (
                      <p className="rounded-xl border border-dashed px-3 py-4 text-[13px] text-muted-foreground">
                        Nenhuma iniciativa.
                      </p>
                    )}
                  </section>
                );
              })}
            </div>
          )}
          <ItemForm
            open={Boolean(form)}
            item={form?.item ?? null}
            areaId={form?.areaId ?? null}
            plan={plan}
            onClose={() => setForm(null)}
          />
        </>
      )}
      {/* um diálogo por vez: registrar ou apagar esconde os detalhes, que voltam ao fechar */}
      <ItemDetail
        item={plan?.items.find((i) => i.id === detailId) ?? null}
        open={!checkin && !removing}
        canWrite={canWrite}
        onClose={() => setDetailId(null)}
        onCheckin={() => setCheckin(plan?.items.find((i) => i.id === detailId) ?? null)}
        onDeleteCheckin={(id, date) =>
          setRemoving({ entity: 'planCheckins', id, name: `o registro de ${formatDateBR(date)}` })
        }
        onDeleteSubtask={(s) => setRemoving({ entity: 'planSubtasks', id: s.id, name: s.title })}
      />
      <CheckinForm item={checkin} onClose={() => setCheckin(null)} />
      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Apagar ${removing?.name ?? ''}?`}
        description={
          removing?.entity === 'planItems'
            ? 'As subtarefas e os registros de progresso vão junto. Lançamentos e metas ligados continuam.'
            : undefined
        }
        confirmLabel="Apagar"
        danger
        busy={action.isPending}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

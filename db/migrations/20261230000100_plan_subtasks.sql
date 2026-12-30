-- migrate:up

-- Subtarefas de uma iniciativa do Plano do Ano
create table plan_subtasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  item_id uuid not null references plan_items(id) on delete cascade,
  title text not null check (length(title) between 1 and 160),
  due_date date,
  done_at timestamptz, -- nulo = a fazer
  position int not null default 0,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now()
);
create index on plan_subtasks (item_id, position);
create trigger plan_subtasks_touch before update on plan_subtasks for each row execute function touch_updated_at();
create trigger plan_subtasks_notify after insert or update or delete on plan_subtasks
  for each row execute function notify_data_changed();
grant select, insert, update, delete on plan_subtasks to app_user, app_worker;

-- Segue a visibilidade da iniciativa. Só o dono cria e apaga; na compartilhada, quem pode escrever no
-- espaço também marca como feita (a API recusa outras mudanças de quem não é dono).
alter table plan_subtasks enable row level security;
alter table plan_subtasks force row level security;
create policy plan_subtask_read on plan_subtasks for select
  using (is_member(workspace_id) and exists (select 1 from plan_items i where i.id = item_id));
create policy plan_subtask_insert on plan_subtasks for insert
  with check (can_write(workspace_id) and exists (
    select 1 from plan_items i
    where i.id = item_id and i.workspace_id = plan_subtasks.workspace_id and i.owner_user_id = app_uid()));
create policy plan_subtask_update on plan_subtasks for update
  using (can_write(workspace_id) and exists (select 1 from plan_items i where i.id = item_id))
  with check (can_write(workspace_id) and exists (
    select 1 from plan_items i where i.id = item_id and i.workspace_id = plan_subtasks.workspace_id));
create policy plan_subtask_delete on plan_subtasks for delete
  using (can_write(workspace_id) and exists (
    select 1 from plan_items i where i.id = item_id and i.owner_user_id = app_uid()));

drop policy audit_read on audit_log;
create policy audit_read on audit_log for select using (
  is_member(workspace_id)
  and (entity not in ('planAreas', 'planItems', 'planCheckins', 'planSubtasks') or actor_id = app_uid()));

-- migrate:down
delete from audit_log where entity = 'planSubtasks';
drop policy audit_read on audit_log;
create policy audit_read on audit_log for select using (
  is_member(workspace_id)
  and (entity not in ('planAreas', 'planItems', 'planCheckins') or actor_id = app_uid()));
drop table plan_subtasks;

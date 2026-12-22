create type public.user_role as enum ('vendedor', 'estoquista', 'admin');
create type public.request_priority as enum ('normal', 'urgente');
create type public.request_status as enum ('pendente', 'em_separacao', 'entregue', 'sem_estoque', 'cancelada');

-- Uma conta por aparelho. Sem trigger em auth.users de propósito: quem não tem perfil ativo não acessa nada.
create table public.profiles (
  id uuid primary key references auth.users (id),
  name text not null check (name ~ '\S' and char_length(name) <= 60),
  username text not null unique check (username ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(username) <= 40),
  role public.user_role not null default 'vendedor',
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.replenishment_requests (
  id uuid primary key default gen_random_uuid(),
  item_description text not null check (item_description ~ '\S' and char_length(item_description) <= 200),
  item_code text check (char_length(item_code) <= 60),
  -- Caminho no bucket request-photos, não uma URL.
  photo_url text check (char_length(photo_url) <= 200),
  location_note text check (char_length(location_note) <= 200),
  current_qty integer check (current_qty >= 0),
  requested_qty integer not null check (requested_qty > 0),
  needs_label_and_price boolean not null default false,
  priority public.request_priority not null default 'normal',
  notes text check (char_length(notes) <= 500),
  stock_notes text check (char_length(stock_notes) <= 500),
  status public.request_status not null default 'pendente',
  requested_by uuid not null default auth.uid() references public.profiles (id),
  assigned_to uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

create index on public.replenishment_requests (created_at desc);
create index on public.replenishment_requests (status, created_at);

create table public.request_logs (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.replenishment_requests (id),
  actor_id uuid not null references public.profiles (id),
  from_status public.request_status,
  to_status public.request_status not null,
  note text,
  created_at timestamptz not null default now()
);

create index on public.request_logs (request_id, created_at);

-- Schema fora da API: as funções abaixo não podem ser chamadas por RPC.
create schema private;

-- security definer para ler profiles sem cair na RLS da própria tabela.
create function private.active_role() returns public.user_role
language sql stable security definer set search_path = ''
as $$
  select role from public.profiles where id = (select auth.uid()) and active
$$;

revoke execute on function private.active_role() from public;
grant usage on schema private to authenticated;
grant execute on function private.active_role() to authenticated;

-- pendente     -> em_separacao, entregue, sem_estoque, cancelada
-- em_separacao -> entregue, sem_estoque
-- sem_estoque  -> em_separacao, entregue (chegou mercadoria)
-- entregue e cancelada são finais.
create function private.before_request_update() returns trigger
language plpgsql set search_path = ''
as $$
begin
  -- A RLS não compara a linha antiga com a nova, então esta regra fica aqui.
  if private.active_role() = 'vendedor'
    and (new.assigned_to, new.stock_notes) is distinct from (old.assigned_to, old.stock_notes) then
    raise exception 'Ao cancelar, só o status pode mudar.' using errcode = 'insufficient_privilege';
  end if;

  if old.status in ('entregue', 'cancelada') then
    raise exception 'Pedido finalizado não muda mais.' using errcode = 'check_violation';
  end if;

  if new.status <> old.status and not (
    old.status = 'pendente'
    or (old.status = 'em_separacao' and new.status in ('entregue', 'sem_estoque'))
    or (old.status = 'sem_estoque' and new.status in ('em_separacao', 'entregue'))
  ) then
    raise exception 'O pedido não pode ir de % para %.', old.status, new.status using errcode = 'check_violation';
  end if;

  -- Quem atendeu é sempre quem está logado: o valor enviado não conta.
  if private.active_role() in ('estoquista', 'admin') then
    new.assigned_to := case when new.status = 'cancelada' then old.assigned_to else (select auth.uid()) end;
  end if;

  new.updated_at := now();
  new.completed_at := case when new.status in ('entregue', 'cancelada') then now() end;
  return new;
end
$$;

create trigger before_request_update before update on public.replenishment_requests
for each row execute function private.before_request_update();

-- security definer: os clientes não têm permissão de gravar em request_logs.
create function private.log_request_status() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.request_logs (request_id, actor_id, to_status)
    values (new.id, auth.uid(), new.status);
  elsif new.status <> old.status then
    insert into public.request_logs (request_id, actor_id, from_status, to_status, note)
    values (new.id, auth.uid(), old.status, new.status, new.stock_notes);
  end if;
  return null;
end
$$;

create trigger log_request_status after insert or update on public.replenishment_requests
for each row execute function private.log_request_status();

-- O Supabase concede tudo por padrão às tabelas de public: zera e libera só o necessário.
revoke all on public.profiles, public.replenishment_requests, public.request_logs
from public, anon, authenticated, service_role;

grant select on public.profiles, public.replenishment_requests, public.request_logs to authenticated;
-- `id` vem do cliente para o reenvio do mesmo pedido não duplicar.
-- Colunas fora desta lista (requested_by, status, datas) vêm do default e não podem ser forjadas.
grant insert (
  id, item_description, item_code, photo_url, location_note, current_qty,
  requested_qty, needs_label_and_price, priority, notes
) on public.replenishment_requests to authenticated;
grant update (status, assigned_to, stock_notes) on public.replenishment_requests to authenticated;
-- Usado só pela função admin-users.
grant select, insert, update on public.profiles to service_role;

alter table public.profiles enable row level security;
alter table public.replenishment_requests enable row level security;
alter table public.request_logs enable row level security;

create policy "contas ativas leem perfis" on public.profiles
for select to authenticated using ((select private.active_role()) is not null);

create policy "contas ativas leem pedidos" on public.replenishment_requests
for select to authenticated using ((select private.active_role()) is not null);

create policy "contas ativas leem o histórico" on public.request_logs
for select to authenticated using ((select private.active_role()) is not null);

create policy "vendedor e admin criam em nome próprio" on public.replenishment_requests
for insert to authenticated with check (
  (select private.active_role()) in ('vendedor', 'admin')
  and requested_by = (select auth.uid())
  and status = 'pendente'
  and (photo_url is null or split_part(photo_url, '/', 1) = (select auth.uid())::text)
);

create policy "vendedor cancela o próprio pedido pendente" on public.replenishment_requests
for update to authenticated
using (
  (select private.active_role()) = 'vendedor'
  and requested_by = (select auth.uid())
  and status = 'pendente'
)
with check ((select private.active_role()) = 'vendedor' and status = 'cancelada');

create policy "estoquista e admin atendem pedidos" on public.replenishment_requests
for update to authenticated
using ((select private.active_role()) in ('estoquista', 'admin'))
with check (
  (select private.active_role()) = 'admin'
  or ((select private.active_role()) = 'estoquista' and status <> 'cancelada')
);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('request-photos', 'request-photos', false, 307200, array['image/jpeg', 'image/png', 'image/webp']);

create policy "contas ativas leem fotos" on storage.objects
for select to authenticated
using (bucket_id = 'request-photos' and (select private.active_role()) is not null);

create policy "vendedor e admin enviam fotos na própria pasta" on storage.objects
for insert to authenticated
with check (
  bucket_id = 'request-photos'
  and (select private.active_role()) in ('vendedor', 'admin')
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

alter publication supabase_realtime add table public.replenishment_requests;

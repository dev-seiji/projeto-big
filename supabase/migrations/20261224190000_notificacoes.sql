-- Um registro por navegador que aceitou notificações. Só a função push lê e grava.
create table public.push_subscriptions (
  endpoint text primary key check (char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) <= 100),
  auth text not null check (char_length(auth) <= 40),
  profile_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index on public.push_subscriptions (profile_id);

-- A chave que identifica este app nos serviços de notificação. A função push cria na primeira vez: ninguém precisa copiar segredo.
create table public.push_keys (
  id boolean primary key default true check (id),
  jwk jsonb not null
);

revoke all on public.push_subscriptions, public.push_keys from public, anon, authenticated, service_role;
grant select, insert, delete on public.push_subscriptions to service_role;
grant select, insert on public.push_keys to service_role;
-- Para a função push montar o aviso.
grant select on public.replenishment_requests to service_role;

alter table public.push_subscriptions enable row level security;
alter table public.push_keys enable row level security;

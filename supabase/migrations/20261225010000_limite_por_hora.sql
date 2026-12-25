create index on public.replenishment_requests (requested_by, created_at);

-- Criar e cancelar em sequência escapava do limite de pendentes, e cada pedido novo avisa todo o estoque.
create or replace function private.limit_pending_requests() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- Trava por conta: envios em paralelo contam um depois do outro. SQL do painel e service_role não têm usuário nem limite.
  perform from public.profiles where id = auth.uid() for no key update;
  -- Reenvio do que já foi gravado: segue até o erro de id repetido, que o app trata como sucesso.
  if exists (select from public.replenishment_requests where id = new.id) then
    return new;
  end if;
  -- Sem errcode de propósito: P0001 só sai daqui, e o app mostra a mensagem.
  if (select count(*) from public.replenishment_requests where requested_by = auth.uid() and status = 'pendente') >= 100 then
    raise exception 'Este aparelho já tem 100 pedidos esperando o estoque. Aguarde o atendimento ou cancele algum.';
  end if;
  if (select count(*) from public.replenishment_requests
      where requested_by = auth.uid() and created_at > now() - interval '1 hour') >= 100 then
    raise exception 'Este aparelho já fez 100 pedidos na última hora. Espere um pouco para pedir de novo.';
  end if;
  return new;
end
$$;

-- Um aviso por mudança de status: repetir a chamada da função push não avisa de novo.
create table public.push_notices (
  log_id uuid primary key references public.request_logs (id) on delete cascade
);
revoke all on public.push_notices from public, anon, authenticated, service_role;
grant insert on public.push_notices to service_role;
-- Para a função push achar a mudança.
grant select on public.request_logs to service_role;
alter table public.push_notices enable row level security;

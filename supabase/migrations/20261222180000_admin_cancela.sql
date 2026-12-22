-- O administrador cancela também o que está em separação ou em falta. Regra ainda a validar com o cliente.
alter table public.replenishment_requests
  add canceled_by uuid references public.profiles (id),
  add cancel_reason text check (char_length(cancel_reason) <= 500);

-- canceled_by fica fora: quem cancelou é gravado pelo banco e não pode ser forjado.
grant update (cancel_reason) on public.replenishment_requests to authenticated;

-- pendente     -> em_separacao, entregue, sem_estoque, cancelada
-- em_separacao -> entregue, sem_estoque, cancelada
-- sem_estoque  -> em_separacao, entregue (chegou mercadoria), cancelada
-- entregue e cancelada são finais. As policies já limitam quem cancela: a loja, só o próprio pedido pendente;
-- o estoquista, nenhum; o administrador, qualquer um em aberto.
create or replace function private.before_request_update() returns trigger
language plpgsql set search_path = ''
as $$
begin
  -- A RLS não compara a linha antiga com a nova, então esta regra fica aqui.
  if private.active_role() = 'vendedor'
    and (new.assigned_to, new.stock_notes, new.cancel_reason)
      is distinct from (old.assigned_to, old.stock_notes, old.cancel_reason) then
    raise exception 'Ao cancelar, só o status pode mudar.' using errcode = 'insufficient_privilege';
  end if;

  if old.status in ('entregue', 'cancelada') then
    raise exception 'Pedido finalizado não muda mais.' using errcode = 'check_violation';
  end if;

  if new.status <> old.status and not (
    old.status = 'pendente'
    or (old.status = 'em_separacao' and new.status in ('entregue', 'sem_estoque', 'cancelada'))
    or (old.status = 'sem_estoque' and new.status in ('em_separacao', 'entregue', 'cancelada'))
  ) then
    raise exception 'O pedido não pode ir de % para %.', old.status, new.status using errcode = 'check_violation';
  end if;

  -- Quem atendeu é sempre quem está logado: o valor enviado não conta.
  if private.active_role() in ('estoquista', 'admin') then
    new.assigned_to := case when new.status = 'cancelada' then old.assigned_to else (select auth.uid()) end;
  end if;

  if new.status = 'cancelada' then
    new.canceled_by := (select auth.uid());
  else
    new.cancel_reason := null;
  end if;

  new.updated_at := now();
  new.completed_at := case when new.status in ('entregue', 'cancelada') then now() end;
  return new;
end
$$;

create or replace function private.log_request_status() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.request_logs (request_id, actor_id, to_status)
    values (new.id, auth.uid(), new.status);
  elsif new.status <> old.status then
    insert into public.request_logs (request_id, actor_id, from_status, to_status, note)
    values (
      new.id, auth.uid(), old.status, new.status,
      case when new.status = 'cancelada' then new.cancel_reason else new.stock_notes end
    );
  end if;
  return null;
end
$$;

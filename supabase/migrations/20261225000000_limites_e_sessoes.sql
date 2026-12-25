create index on public.replenishment_requests (requested_by) where status = 'pendente';

-- A API devolve no máximo 1000 pedidos: sem limite, uma conta sozinha tiraria os das outras lojas da fila.
create function private.limit_pending_requests() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- Trava por conta: envios em paralelo contam um depois do outro. SQL do painel e service_role não têm usuário nem limite.
  perform from public.profiles where id = auth.uid() for no key update;
  -- Reenvio do que já foi gravado: segue até o erro de id repetido, que o app trata como sucesso.
  if exists (select from public.replenishment_requests where id = new.id) then
    return new;
  end if;
  if (select count(*) from public.replenishment_requests where requested_by = auth.uid() and status = 'pendente') >= 100 then
    -- Sem errcode de propósito: P0001 só sai daqui, e o app mostra esta mensagem.
    raise exception 'Este aparelho já tem 100 pedidos esperando o estoque. Aguarde o atendimento ou cancele algum.';
  end if;
  return new;
end
$$;

create trigger limit_pending_requests before insert on public.replenishment_requests
for each row execute function private.limit_pending_requests();

-- Sair, trocar a senha ou desativar apaga a sessão, e a inscrição vai junto. Nula só nas linhas anteriores a esta regra.
alter table public.push_subscriptions add session_id uuid references auth.sessions (id) on delete cascade;
create index on public.push_subscriptions (session_id);
grant update on public.push_subscriptions to service_role;

create function private.limit_push_subscriptions() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  -- Trava por conta: vale contra outra inscrição e contra a desativação ao mesmo tempo.
  perform from public.profiles where id = new.profile_id and active for no key update;
  if not found then
    raise exception 'Este aparelho está desativado.' using errcode = 'insufficient_privilege';
  end if;
  -- Ficam as 9 mais novas e esta.
  delete from public.push_subscriptions
  where endpoint in (
    select endpoint from public.push_subscriptions
    where profile_id = new.profile_id and endpoint <> new.endpoint
    order by created_at desc, endpoint offset 9
  );
  return new;
end
$$;

create trigger limit_push_subscriptions before insert on public.push_subscriptions
for each row execute function private.limit_push_subscriptions();

-- Nos dois sentidos: uma sessão pode nascer entre desativar o perfil e bloquear o login, e não pode voltar a valer na reativação.
create function private.end_sessions() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from auth.sessions where user_id = new.id;
  -- As inscrições antigas não têm sessão para levá-las junto.
  delete from public.push_subscriptions where profile_id = new.id;
  return null;
end
$$;

create trigger end_sessions after update on public.profiles
for each row when (old.active is distinct from new.active) execute function private.end_sessions();

-- Canal privado: sem uma policy que libere a leitura, o Realtime recusa a entrada.
create policy "contas ativas entram no canal de pedidos" on realtime.messages
for select to authenticated
using ((select realtime.topic()) = 'pedidos' and (select private.active_role()) is not null);

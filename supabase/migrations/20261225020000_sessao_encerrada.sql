-- O token vale até vencer, mesmo com a sessão encerrada: desativar e reativar logo devolvia o acesso a quem já estava dentro.
create or replace function private.active_role() returns public.user_role
language sql stable security definer set search_path = ''
as $$
  select role from public.profiles
  where id = (select auth.uid()) and active
    and exists (select from auth.sessions where id = (auth.jwt() ->> 'session_id')::uuid)
$$;

-- Apaga o que o QA criou. Só roda pelo qa-nuvem.mjs, no projeto de teste.
-- Num bloco só: se uma conta real tiver ligação com estes dados, a chave estrangeira barra e nada é apagado.
do $$
declare
  devices uuid[] := array(select id from public.profiles where username like 'qa-%');
begin
  delete from public.request_logs
  where request_id in (select id from public.replenishment_requests where requested_by = any (devices));
  delete from public.replenishment_requests where requested_by = any (devices);
  delete from public.profiles where id = any (devices);
  delete from auth.users where id = any (devices);
end
$$;

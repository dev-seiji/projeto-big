# Reposição de estoque

Sistema web (PWA) para a loja pedir a reposição de itens ao depósito e acompanhar o atendimento.

Feito com React, Vite, TypeScript, Tailwind CSS, shadcn/ui e Supabase. A hospedagem prevista é a Cloudflare Pages.

## Situação

Pronto: login por aparelho, cadastro de aparelhos (`/admin`), pedido de reposição (`/solicitar`), banco com regras de acesso (RLS) e função de administração.

Falta: fila do estoque (`/estoque`), histórico com exportação CSV (`/historico`) e publicação. O banco e a função ainda não rodaram num projeto Supabase real.

## Rodar com dados fictícios

Precisa do Node 22 ou mais novo. Não precisa de conta em nenhum serviço.

```
npm install
npm run dev
```

Entre como `balcao-1`, `balcao-2`, `deposito-1` ou `gerencia`, com qualquer senha. Abas diferentes funcionam como aparelhos diferentes. Para recomeçar, apague os dados do site no navegador.

## Testes

```
npm test
npm run build
```

Os testes de `supabase/tests` aplicam as migrations num PostgreSQL embutido (PGlite) e conferem as permissões de cada perfil.

## Ligar a um projeto Supabase

1. Aplique as migrations: `npx supabase login`, `npx supabase link` e `npx supabase db push`.
2. No painel, em Authentication, desligue o cadastro público.
3. Publique a função: `npx supabase functions deploy admin-users --use-api`.
4. Crie o primeiro administrador. No painel, em Authentication, adicione o usuário `gerencia@aparelho.internal` já confirmado. Depois rode no editor SQL:

   ```sql
   insert into public.profiles (id, name, username, role)
   select id, 'Gerência', 'gerencia', 'admin'
   from auth.users where email = 'gerencia@aparelho.internal';
   ```

5. Copie `.env.example` para `.env.local` e preencha o endereço e a chave pública do projeto.

Os outros aparelhos são cadastrados em `/admin`. Cada aparelho tem usuário e senha; o e-mail `@aparelho.internal` é interno e não recebe mensagens.

Este repositório guarda só código genérico e dados fictícios.

# Reposição de estoque

Sistema web (PWA) para a loja pedir a reposição de itens ao depósito e acompanhar o atendimento.

Feito com React, Vite, TypeScript, Tailwind CSS, shadcn/ui e Supabase. Hospedado na Cloudflare Pages.

## Situação

Pronto: login por aparelho, cadastro de aparelhos (`/admin`), pedido de reposição (`/solicitar`), fila do estoque com alertas (`/estoque`), histórico com exportação CSV (`/historico`), banco com regras de acesso (RLS) e função de administração.

O QA passou num projeto Supabase de teste, e há uma versão de teste na Cloudflare Pages. Falta a versão final.

## O que falta do cliente

Para aprovar:

- a versão de teste;
- as telas, que ainda são provisórias.

Para fornecer:

- conta no Supabase e na Cloudflare, no nome dele;
- o nome de cada aparelho, para o cadastro;
- um horário para o teste na loja, com um vendedor e alguém do estoque.

Já respondido: a regra de cancelamento foi aprovada. Só o administrador cancela pedido em separação ou em falta; a loja, só o próprio pedido que o estoque ainda não pegou; pedido entregue não é cancelado. Quando o administrador cancela um pedido em separação, o estoque vê um aviso, sem som.

## Rodar com dados fictícios

Precisa do Node 22 ou mais novo. Não precisa de conta em nenhum serviço.

```
npm install
npm run dev
```

Entre como `balcao-1`, `balcao-2`, `deposito-1` ou `gerencia`, com qualquer senha. Abas diferentes funcionam como aparelhos diferentes. Para recomeçar, apague os dados do site no navegador.

## Rodar com um banco de verdade, sem conta

```
npm run local
```

Sobe um Supabase de teste no próprio computador (PostgreSQL embutido, sem Docker) com as migrations e a função reais, e abre o app para o PC e para celulares do mesmo Wi-Fi. O terminal mostra o endereço, os usuários e a senha gerada para aquela execução. Tudo some ao fechar.

Para testar num celular físico: entre como `balcao-1`, envie um pedido com foto da câmera e, com o app aberto no celular, aperte Enter no terminal do computador. O estoque marca "Acabou", e o celular deve mostrar o aviso vermelho e tocar o som. Repita depois de apagar e acender a tela. Teste em Android (Chrome) e iPhone (Safari).

## Testes

```
npm test
npm run build
```

- `supabase/tests/rls.test.ts`: permissões de cada perfil, direto no banco.
- `supabase/tests/admin-users.test.ts`: função que cadastra e desativa aparelhos.
- `supabase/tests/push.test.ts`: função que envia as notificações: a cifra, quem recebe e quem não recebe.
- `supabase/tests/qa.test.ts`: o app de ponta a ponta, com vários aparelhos, fotos e tempo real.

O QA na nuvem usa um projeto só de teste, com o nome `restock-flow-teste` e na região `sa-east-1`:

```
npx supabase login
node supabase/qa-nuvem.mjs
```

O script para se houver no projeto alguma conta que não seja do teste. Depois aplica o banco, desliga o cadastro público e publica a função (perguntando antes de cada um) e repete o `qa.test.ts`. No fim, passando ou não, apaga toda conta com nome `qa-`, mesmo criada à mão, com os pedidos e as fotos dela (o banco, de novo, só depois de perguntar). Se "Allow public access" ainda estiver ligado no Realtime, o teste só avisa. Nenhuma chave é gravada nem exibida.

## Ligar a um projeto Supabase

1. Aplique as migrations: `npx supabase login`, `npx supabase link` e `npx supabase db push --remote`.
2. Desligue o cadastro público: `npx supabase config push`.
3. Publique as funções: `npx supabase functions deploy admin-users push --use-api`. A `push` envia as notificações e cria a própria chave na primeira vez, no banco, onde só ela lê. Para guardar a chave fora do banco, crie antes o segredo `PUSH_KEY`, com a chave JWK P-256 em base64. Publique o banco e as funções antes do site.
4. Crie o primeiro administrador. No painel, em Authentication, adicione o usuário `gerencia@aparelho.internal` já confirmado. Depois rode no editor SQL:

   ```sql
   insert into public.profiles (id, name, username, role)
   select id, 'Gerência', 'gerencia', 'admin'
   from auth.users where email = 'gerencia@aparelho.internal';
   ```

5. Depois de publicar o site, no painel, em Realtime Settings, desligue "Allow public access". Sem isso, qualquer pessoa com a chave pública do site ainda abre canais vazios no Realtime; os pedidos ela não recebe. Um app que já estava aberto na versão antiga para de atualizar sozinho até ser recarregado.
6. Copie `.env.example` para `.env.local` e preencha o endereço e a chave pública do projeto.

Os outros aparelhos são cadastrados em `/admin`. Cada aparelho tem usuário e senha; o e-mail `@aparelho.internal` é interno e não recebe mensagens.

Este repositório guarda só código genérico e dados fictícios.

## Limites conhecidos

- No histórico, um pedido que muda de status entre duas páginas da lista pode esconder outro até recarregar. A exportação CSV não tem esse limite.
- Qualquer aparelho ativo consegue ler nome, usuário e perfil dos outros aparelhos.
- Mudar só a observação do estoque direto pela API, sem mudar o status, não gera registro no histórico.
- A tela carrega no máximo 1.000 pedidos em aberto, contando os que estão em falta. Acima disso os mais antigos só aparecem no histórico.
- Cada conta tem no máximo 100 pedidos pendentes e faz no máximo 100 por hora. No limite, o banco recusa o próximo e a tela diz o motivo.
- Cada pedido novo e cada "Acabou" avisa uma vez só, mesmo que a função `push` seja chamada de novo.
- Cada conta tem no máximo 10 aparelhos com notificação. O 11º tira o que está há mais tempo sem abrir o app.
- Sair, trocar a senha pelo painel do Supabase, desativar ou reativar o aparelho encerra a sessão e para as notificações dela. O acesso já aberto nela também para de valer na hora. Uma inscrição feita antes desta regra só passa a segui-la quando o app for aberto de novo.
- A notificação do sistema é ligada em cada aparelho, no topo da tela. No iPhone ela só existe pelo ícone da Tela de Início (iOS 16.4 ou mais novo). Ela é um reforço: se a internet cair logo depois de enviar o pedido, pode não sair, mas o pedido está gravado e aparece na lista.
- Depois de abrir ou recarregar a página, o som só toca após o primeiro toque na tela. É regra dos navegadores. Enquanto isso, a tela mostra um aviso com o botão "Ativar som". O alerta que chega nesse intervalo aparece na tela, mas não toca depois.
- Um app que fica aberto continua na versão antiga até ser recarregado.
- A tela de Aparelhos ainda não troca a senha de um aparelho. Se a senha se perder, cadastre outro aparelho ou troque pelo painel do Supabase.
- Um aparelho desativado perde o acesso na hora, mas a tela dele pode levar até 5 minutos para voltar ao login.

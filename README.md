# CRM WhatsApp (Milon Health)

CRM multi-tenant para atendimento via WhatsApp: caixa de entrada, funil de leads (Kanban), respostas rápidas com múltiplas etapas, templates aprovados pela Meta e campanhas de disparo (em massa ou pra contatos específicos, com agendamento).

Em produção em **crm.kaianestevao.com.br** (frontend) + **api.kaianestevao.com.br** (API), hospedado no **Railway** (API + worker) e **Vercel** (frontend).

## Arquitetura

Monorepo pnpm com 3 aplicações + 2 pacotes compartilhados:

- **apps/api** — API REST (Express + Prisma), autenticação JWT, multi-tenancy, realtime via Socket.IO.
- **apps/worker** — processo Node separado: mantém sessões WhatsApp vivas, processa filas (BullMQ) — envio de mensagens, disparo de campanhas, transcrição de áudio, backup diário.
- **apps/web** — frontend (React + Vite + Tailwind).
- **packages/db** — schema Prisma (fonte única da verdade do banco) + client compartilhado. **Sem migrations formais** — mudanças de schema são aplicadas via SQL manual direto no Console do Postgres do Railway (ver seção abaixo).
- **packages/shared** — tipos, enums e definições de fila (BullMQ) compartilhados entre os 3 apps.

API e worker se comunicam por **Postgres** (dados) e **Redis** (filas BullMQ + pub/sub de eventos em tempo real, que a API repassa ao frontend via Socket.IO).

## Conexão com o WhatsApp: dois provedores possíveis

- **Cloud API (oficial da Meta)** — é o que está em uso em produção hoje. Requer Access Token, Phone Number ID, App Secret e **WABA ID** (WhatsApp Business Account ID — necessário especificamente para Templates/Campanhas, é diferente do Phone Number ID). Configurado em **Conexão → WhatsApp → 🔑 Atualizar token**.
- **Baileys (não-oficial, via QR Code)** — ainda suportado no código, mas não é o que está conectado hoje. Risco real de banimento em uso de disparo em massa; foi a razão original pra banir "bulk send" do produto antes da migração pra Cloud API.

⚠️ **Regra fundamental da Cloud API — janela de 24 horas**: só é possível mandar mensagem de texto livre (sem template) pra um contato que falou com você nas últimas 24h. Passado esse prazo, **qualquer mensagem business-iniciada** (mesmo uma única mensagem manual pelo Inbox, não só campanha) exige um **Template aprovado pela Meta**. Isso é regra da própria Meta, não uma limitação deste CRM — vale pra qualquer ferramenta que use a API oficial. O erro que aparece nesse caso é `code 131047 — "Re-engagement message"`.

## O que já funciona

- Cadastro/login com organização própria (multi-tenant), troca de senha self-service.
- Múltiplos atendentes por organização, com controle de acesso por módulo.
- Caixa de entrada em tempo real: texto, imagem, áudio (com transcrição via Groq), vídeo, documento, localização, contato compartilhado.
- Funil de leads (Kanban) com drag-and-drop, papéis de etapa (ativo/vencido/follow-up/perdido) pro Dashboard.
- Dashboard com métricas lead→paciente, cohort por canal/mês de chegada.
- Respostas Rápidas com **múltiplas etapas** (várias mensagens em sequência), tags dinâmicas (`{{nome}}`, `{{telefone}}`, `{{saudacao}}`, `{{diaSemana}}`) e preview antes de enviar.
- Mensagens agendadas por conversa (data/hora específica).
- Autoatendimento: palavra-chave → tag automática (não é resposta automática de mensagem).
- **Templates** (Modelos de mensagem aprovados pela Meta): criar, editar (só rascunho/rejeitado), duplicar, enviar pra aprovação, consultar status, apagar. Suporta variáveis `{{1}}`, `{{2}}`... com valor de exemplo obrigatório (a Meta exige um exemplo real por variável).
- **Campanhas**: disparo via Template aprovado, com público por Aba (Tag), Etiqueta do WhatsApp, todos os contatos, **ou contatos específicos** (busca individual ou importação de planilha .xlsx com colunas Nome/Telefone). Suporta **agendamento** pra data/hora futura (cancelável), edição de rascunho antes de enviar, e acompanha status em tempo real (enviado/entregue/lido/falhou).
- Links & Contatos: gerador de link `wa.me` com mensagem pré-preenchida (número pode ser confirmado manualmente, independente da busca automática).
- Backup diário do banco (dump Postgres) enviado por e-mail via Resend (não usa SMTP — Railway bloqueia saída SMTP).
- Favicon/identidade visual da marca Milon configurada.

## Conexão MCP / API (Claude, ChatGPT, Muse)

Em **Conexão → MCP / API** o Owner/Admin copia o link do MCP e gera uma chave por IA. Código em `apps/api/src/modules/mcp`.

- **Link**: `PUBLIC_URL` + `/mcp`. A autenticação é por OAuth (abre uma tela do CRM que pede a chave) ou direto no cabeçalho `Authorization: Bearer <chave>`. A chave nunca vai na URL.
- **Chave**: só o hash fica no banco (tabela `McpKey`); ela aparece uma única vez. Revogar corta o acesso na hora. A chave também para de valer se quem a criou deixar de ser Owner/Admin.
- **Leitura**: todas as tabelas, sempre limitadas à própria organização. Senhas, tokens e chaves de API ficam de fora. Não há SQL livre, de propósito. Tabela nova no schema só aparece no MCP depois de entrar em `SCOPES` (`mcp-tables.ts`).
- **Escrita** (só em chaves "Ler e alterar"): contatos, notas, abas, etapa do Kanban, pagamentos e envio de WhatsApp. Não apaga contatos.
- **Envio de mensagem** (`mcp-send.ts`): em dois passos. `preparar_mensagem` não envia, só devolve destinatário, texto final (com assinatura) e um código. `enviar_mensagem` exige esse código, que vale para um único envio, daquele texto, por 30 minutos. O servidor garante que houve uma prévia idêntica, mas **não tem como saber se o usuário autorizou**: isso depende da IA e da permissão do conector, que deve ficar em "sempre perguntar" para `enviar_mensagem`. Fora da janela de 24h o envio é recusado (precisa de template). Enviar desliga a IA de atendimento e para os fluxos naquela conversa, como na Caixa de Entrada.

## Aprovação de Templates pela Meta — regras não óbvias aprendidas na prática

- Variável (`{{n}}`) **não pode ser a última coisa antes do ponto final** do texto — a Meta rejeita com `INVALID_FORMAT` / "As variáveis não podem estar no início ou no fim do modelo".
- É obrigatório mandar um **valor de exemplo por variável** no corpo do pedido de aprovação (`example.body_text`), senão a Meta recusa com `INVALID_FORMAT` mesmo sem esse ser o motivo real aparente.
- Texto que soa como teste interno ("mensagem de teste do sistema") é rejeitado como formato inválido — o conteúdo precisa parecer uma notificação de negócio real (confirmação de consulta, lembrete, etc.) pra passar.
- O motivo detalhado de rejeição só aparece na tela de edição do template dentro do **Gerenciador do WhatsApp da Meta** (business.facebook.com) — a API de criação retorna só um código genérico tipo `INVALID_FORMAT`, sem explicação.
- Depois de aprovado, o template continua utilizável — não precisa recriar pra cada campanha.

## Setup local

```bash
# 1. instalar dependências
pnpm install

# 2. subir Postgres + Redis
pnpm docker:up

# 3. copiar os .env de exemplo
cp packages/db/.env.example packages/db/.env
cp apps/api/.env.example apps/api/.env
cp apps/worker/.env.example apps/worker/.env
cp apps/web/.env.example apps/web/.env
# edite apps/api/.env e troque JWT_SECRET por um valor aleatório longo

# 4. gerar o client do Prisma e criar as tabelas
pnpm db:generate
pnpm db:migrate

# 5. rodar cada app em um terminal separado
pnpm dev:api
pnpm dev:worker
pnpm dev:web
```

## Mudança de schema em produção (sem migrations formais)

Este projeto **não usa** `prisma migrate` em produção. O fluxo real, usado toda vez que o schema muda:

1. Editar `packages/db/prisma/schema.prisma`.
2. Rodar `pnpm --filter @crm/db exec prisma generate` (localmente, pra o client TS bater com o schema novo).
3. Escrever o SQL equivalente à mão (`CREATE TABLE`, `ALTER TABLE`, `ALTER TYPE ... ADD VALUE`, etc.).
4. O usuário roda esse SQL manualmente no **Console do Postgres do Railway** (serviço "Postgres", não o "app") via `psql`.
5. **Só depois** disso fazer o `git push` do código novo — se o código for pro ar antes da tabela/coluna existir, a API quebra (500) em qualquer rota que toque a tabela alterada, porque o Prisma Client já espera o schema novo. Isso já aconteceu mais de uma vez nesta sessão — sempre confirmar o SQL rodado (ex: pedir um `SELECT` de teste) antes do push, nunca assumir que "rodei" no chat significa que realmente rodou no console certo.

## Deploy

- **Railway**: serviço `app` roda API + worker no mesmo container (`Dockerfile` na raiz), serviço `Postgres` e `Redis` separados. Push em `main` dispara redeploy automático.
- **Vercel**: build automático do `apps/web` a cada push em `main`.
- Variáveis sensíveis (tokens, secrets) ficam nas envs do Railway/Vercel — nunca commitadas.

## Avisos importantes

- O estado de autenticação de uma sessão **Baileys** fica em `apps/worker/sessions/<id>` (não versionado) — se usar Baileys em algum número, faça backup dessa pasta.
- `apps/worker` precisa rodar como processo persistente (sockets abertos, filas BullMQ) — não funciona em ambiente serverless.
- Nunca digitar/colar senhas, tokens ou `DATABASE_URL` no chat com o assistente — sempre colar direto no Console do Railway.

---

## 🔗 Conexões

- [[🏠 Mapa do Negócio]]: onde o CRM entra na jornada da paciente
- [[PROJETO CRM WHATSAPP/Decisões e Aprendizados|Decisões e Aprendizados]]: o porquê das decisões descritas aqui
- [[milon-health/COMPARATIVO-CRM-JORNADA|Comparativo CRM x Wellts]]: este CRM comparado ao Wellts, base para a Jornada no Chef Milon
- [[milon-health/README|Chef Milon]]: o app onde o lead vira paciente acompanhada

# Saúde Financeira

App multiusuário de planejamento financeiro pessoal em que tudo acontece por chat, na web e no WhatsApp. O usuário lança e consulta conversando ou enviando extratos, faturas e notas de corretagem; o agente extrai, mostra uma prévia e só grava depois da confirmação. Especificação completa em [docs/PRD.md](docs/PRD.md); concorrentes, tendências e diferenciais em [docs/ANALISE-MERCADO.md](docs/ANALISE-MERCADO.md).

## Arquitetura

```
apps/web        React + Vite (PWA), Tailwind + shadcn/ui, ECharts, TanStack Query
apps/api        Fastify: Better Auth, orquestrador do agente, REST, SSE, webhook WhatsApp, LGPD
apps/worker     lembretes, recálculo da projeção, recorrências, calendário anual, dados de mercado, insights, expurgo
packages/shared tipos e regras de domínio (dinheiro em centavos, parser pt-BR, faturas)
packages/llm    interface de LLM agnóstica + adaptador Anthropic + provedor fake (regras)
packages/db     Kysely + withUserContext (aplica a RLS do Postgres por usuário)
db/migrations   SQL (dbmate): schema, RLS, motor de projeção em SQL
```

Web e WhatsApp entram no mesmo orquestrador. Ele é o único que fala com o LLM e toda escrita passa por um **draft** com prévia (inclusive o efeito na projeção) e confirmação. O isolamento entre workspaces é feito pela **RLS do Postgres**: a API conecta como `app_user` (sem `BYPASSRLS`) e cada operação roda com `app.user_id` do usuário autenticado.

Decisões que diferem do PRD original:

| PRD                                          | Aqui                                                                                                                                              | Motivo                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Supabase (Postgres, Auth, Storage, Realtime) | Postgres puro, Better Auth, disco local criptografado, SSE com `LISTEN/NOTIFY`                                                                    | Pedido do produto                                                                                                                           |
| WhatsApp Business Cloud API                  | Evolution API (não oficial) atrás da interface `MessagingChannel`                                                                                 | Pedido do produto; trocar por Cloud API é um novo adaptador                                                                                 |
| Áudio (transcrição)                          | Ditado e áudio do WhatsApp por endpoint compatível com OpenAI (`TRANSCRIBE_*`); conversa por voz em tempo real com OpenAI Realtime (`REALTIME_*`) | O navegador fala com a OpenAI por WebRTC com segredo efêmero; ferramentas, prévias e histórico passam pela API com as mesmas regras do chat |
| RF-19 Open Finance                           | Fora                                                                                                                                              | Fase futura no PRD                                                                                                                          |

## Rodando localmente

Requisitos: Node 22+, pnpm 11, Docker.

```bash
pnpm install
cp .env.example .env            # gere FILES_ENCRYPTION_KEY com: openssl rand -base64 32
docker compose up -d postgres mailpit
pnpm db:migrate
pnpm seed:demo                  # opcional: demo@saudefinanceira.local / demo12345
pnpm dev                        # API :4100, worker e web :5173
```

- Web: http://localhost:5173 (o Vite faz proxy de `/api` para a API).
- E-mails (verificação, convites, lembretes de fallback): Mailpit em http://localhost:8026.
- Sem `ANTHROPIC_API_KEY`, o agente roda em **modo demonstração** (regras determinísticas): entende frases como "paguei 230 de luz no BB ontem", "comprei uma TV de 3.600 em 10x no cartão Santander", "todo dia 5 entra 8.500 de salário no BB", "quanto sobra em dezembro?", "desfaz". Com a chave, usa `LLM_MODEL_SMALL` (padrão `claude-haiku-5-5`) para lançamentos simples e `LLM_MODEL_LARGE` (padrão `claude-opus-5-5`) para anexos, análises e simulações. Nos modelos que aceitam, o fallback server-side por recusa vem habilitado.
- Chaves e modelos de IA (LLM, transcrição e voz) também podem ser definidos pela tela, em **Configurações → Inteligência artificial**. Só aparece para os e-mails listados em `ADMIN_EMAILS`. O valor salvo ali (cifrado no banco) substitui o `.env` e vale para API e worker em até 30 s, sem reiniciar. A seção traz o passo a passo para criar a chave em cada provedor.

### WhatsApp (Evolution API)

```bash
docker compose --profile whatsapp up -d     # Evolution API + Redis
pnpm whatsapp:setup                         # cria a instância, aponta o webhook e salva data/whatsapp-qr.png
```

Escaneie o QR com o WhatsApp do número do app. Cada usuário vincula o próprio número em **Configurações → WhatsApp** (código de 6 dígitos enviado pelo próprio WhatsApp). Números não vinculados recebem só o convite de cadastro. Confirmações de prévias são por resposta numerada (1 Confirmar · 2 Editar · 3 Cancelar) ou "sim"/"não".

A Evolution API é não oficial: há risco de bloqueio do número pela Meta. Para produção em escala, implemente `MessagingChannel` com a Cloud API (templates aprovados e janela de 24 h).

### App no celular e notificações (PWA)

O web é um PWA: no Android/desktop aparece **Configurações → App e notificações → Instalar**; no iPhone, Safari → Compartilhar → **Adicionar à Tela de Início**. Instalar exige HTTPS (em dev, `localhost` vale).

Para notificações push, gere as chaves com `npx web-push generate-vapid-keys` e preencha `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` (API e worker). Cada aparelho ativa em **Configurações → App e notificações**. Os lembretes seguem a ordem WhatsApp → push → e-mail; sugestões do assistente sem WhatsApp ficam na caixa da web e avisam por push. No iPhone (iOS 16.4+), o push só funciona com o app aberto pela Tela de Início.

### Plano do Ano

Em `/plano`, cada pessoa organiza o ano em áreas (carreira, saúde, finanças...) e iniciativas com prazo, próximo passo, hábito e custo. Dá para começar pela foto de um quadro no chat, contando ao assistente ou pelo modelo com seis áreas.

- **Privacidade:** a iniciativa nasce privada (RLS por dono, inclusive no histórico) e pode ser compartilhada com o espaço, só para leitura e registro de progresso. A meta ligada a ela é do espaço e aparece para todos os membros.
- **Subtarefas:** cada iniciativa tem uma lista de passos, com prazo opcional. Só o dono cria, edita e apaga; na compartilhada, os membros que escrevem no espaço também marcam como feitas.
- **Projeção:** o custo previsto que ainda não virou lançamento entra no mês do gasto, ou dividido em parcelas mensais iguais (número de meses, início e fim). Lançamento ligado abate a parcela do próprio mês e, se sobrar, as mais antigas. Iniciativa ligada a recorrência ou item do calendário usa o valor de lá.
- **Metas:** quando a iniciativa ligada a uma meta gasta, o dinheiro separado volta para a projeção, sem contar duas vezes. Se a meta fica numa conta de investimento (fora do saldo projetado), informe a conta na meta para o valor já guardado voltar também.
- **Gasto variável:** lançamento ligado a uma iniciativa que não é hábito sai da média.
- **Agente e MCP:** `get_plan`, `get_plan_item`, `get_plan_insights`, `simulate_plan` e as `draft_plan_*`, com prévia e confirmação.

### Dados de mercado

O worker busca uma vez por dia, por ativo distinto em toda a base: CDI, Selic e IPCA (BCB/SGS), PTAX (BCB/Olinda), cotas de fundos (CVM, informe diário) e ações/FIIs/ETFs/BDRs/proventos/IBOV (brapi.dev — defina `BRAPI_TOKEN`; sem ele, IBOV e parte das cotações ficam indisponíveis).

## Testes

```bash
pnpm test        # 145 testes (vitest) num banco separado: saude_financeira_test
pnpm e2e         # Playwright: fluxo de chat, importação, layout 360–1440 px, acessibilidade (axe)
pnpm eval:cvm    # 200 prompts adversariais contra o provedor real (gasta tokens)
```

Os testes cobrem, entre outros, os critérios de aceite do PRD:

- RLS: nenhuma tabela de domínio vaza entre tenants; leitor não grava; conta privada invisível para os outros membros.
- Projeção: compra de 3.600 em 10x em 11/10 com fechamento dia 5 → faturas de nov/2026 a ago/2027; salário dia 5 por 24 meses; 3 cenários comparados com cálculo de planilha; excluir lançamento e recalcular em menos de 2 s.
- Agente: draft → confirmação → auditoria → desfazer; parcelado; recorrência; conciliação de conta recorrente; leitor sem escrita; filtro CVM 19.
- Importação: CSV e OFX (sem LLM), deduplicação na reimportação, nota de corretagem com 5 operações (taxas e preço médio), arquivo criptografado em repouso e URL assinada.
- Worker: lembrete "vence amanhã. Já pagou?" → "sim" registra o pagamento; alerta de piso no máximo 1 por dia; opt-out; expurgo LGPD.
- Calendário anual: IPVA em 3 parcelas, IPTU, seguro anual, reajuste do plano de saúde e 13º estimado pelo salário aprendidos do histórico; aviso 60 dias antes e "sim" coloca o item na projeção; item confirmado sai da média do gasto variável.

## Deploy (Docker / Portainer)

```bash
docker compose --profile full up -d --build
```

Sobe Postgres, migrations (dbmate), API, worker, web (nginx com proxy de `/api`), Evolution e Mailpit. Nesse modo a web e a API ficam na mesma origem; ajuste no `.env`:

```
PUBLIC_WEB_URL=http://seu-dominio
PUBLIC_API_URL=http://seu-dominio
```

Anexos ficam em `./data/files`, criptografados com AES-256-GCM (`FILES_ENCRYPTION_KEY`). Faça backup da chave junto com o banco: sem ela os arquivos não podem ser lidos.

## Deploy no Dokploy

O Dokploy clona o repositório do GitHub, faz o build das imagens e sobe tudo com [docker-compose.dokploy.yml](docker-compose.dokploy.yml). Nada é publicado em porta do host: o Traefik do Dokploy entrega o domínio ao serviço `web` (nginx), que serve a SPA e faz proxy de `/api` para a API.

1. **Create Service → Compose** (tipo _Docker Compose_). Em _Provider_, escolha GitHub, o repositório e a branch `main`. Em _Compose Path_, coloque `./docker-compose.dokploy.yml`.
2. Em **Environment**, cole o conteúdo de [.env.dokploy.example](.env.dokploy.example) preenchido. As obrigatórias são `APP_URL`, as três senhas do banco (só letras e números, porque entram em URLs de conexão), `BETTER_AUTH_SECRET`, `FILES_ENCRYPTION_KEY` e `FILES_URL_SECRET`.

3. Em **Domains**, adicione o domínio com _Service_ `web`, _Container Port_ `80` e HTTPS (Let's Encrypt). O DNS (registro A) precisa apontar para o servidor.
4. **Deploy**. Para deploy a cada push, deixe _Autodeploy_ ligado (com o GitHub App do Dokploy é automático; com outro provedor, use a _Webhook URL_ da aba _Deployments_ no GitHub).

A cada deploy o serviço `migrate` aplica as migrations novas antes de API e worker subirem. Banco, anexos e sessão do WhatsApp ficam nos volumes `pgdata`, `files` e `evolution_instances`; configure backup deles em _Volume Backups_, e guarde a `FILES_ENCRYPTION_KEY` junto. `APP_USER_PASSWORD` e `APP_WORKER_PASSWORD` só são aplicadas na primeira criação do volume do banco: para trocar depois, use `ALTER ROLE` no Postgres.

**WhatsApp:** com `COMPOSE_PROFILES=whatsapp`, Evolution e Redis sobem junto, e a API fala com a Evolution pela rede interna (`http://evolution:8080`). Para parear o número, adicione um segundo domínio no Dokploy para o serviço `evolution`, porta `8080` (ex.: `evo.seudominio.com`), defina `EVOLUTION_PUBLIC_URL` com essa URL e rode na sua máquina:

```bash
EVOLUTION_URL=https://evo.seudominio.com EVOLUTION_WEBHOOK_URL=http://api:4100 \
EVOLUTION_API_KEY=... EVOLUTION_WEBHOOK_SECRET=... pnpm whatsapp:setup
```

O webhook aponta para `http://api:4100` porque quem chama é o container da Evolution, na mesma rede da API. O painel da Evolution fica protegido só pela `EVOLUTION_API_KEY`; depois de parear, você pode remover esse domínio.

### Landing page

A landing pública ([apps/site](apps/site)) é HTML estático feito com Astro, com SEO, sitemap e imagens otimizadas. Ela sobe no mesmo deploy, no serviço `site`.

1. **DNS:** crie o registro A do domínio da landing (ex.: `seudominio.com` e `www`) apontando para o servidor.
2. **Environment:** adicione `SITE_URL=https://seudominio.com`.
   - `PUBLIC_APP_URL` é opcional e, vazia, usa `APP_URL`. É o destino de "Criar conta" e "Entrar".
   - As URLs entram no build, então, ao mudar alguma, faça um redeploy.
3. **Domains:** adicione o domínio com _Service_ `site`, _Container Port_ `80` e HTTPS.
4. **Deploy.** A landing não usa banco, volume nem migration.

O app continua no domínio de `APP_URL`. Para a landing ficar no domínio raiz, o app precisa estar num subdomínio (ex.: `app.seudominio.com`). Se hoje o app já está na raiz, a troca exige:

- mudar `APP_URL`;
- atualizar o callback do Google OAuth;
- reinstalar o PWA nos celulares.

**Desenvolvimento local:** `pnpm dev:site` sobe a landing em http://localhost:4400.

**Capturas do app:** as telas usadas na landing vêm de um usuário sintético, nunca de dados reais. Para regerar:

1. Com `pnpm dev` rodando, dentro de `apps/web`, rode `npx playwright test --config ../site/scripts/capture/playwright.config.ts`.
2. Depois, rode `pnpm --filter @sf/site shots` para recortar as telas e gerar a `og-image.png`.

### Assistentes externos (MCP)

O app expõe um servidor MCP em `${APP_URL}/api/mcp` (Streamable HTTP, sem sessão) para conectar o Claude, o ChatGPT e outros clientes compatíveis. As ferramentas ficam em [apps/api/src/mcp/tools.ts](apps/api/src/mcp/tools.ts) e rodam pelo mesmo `runTool` do agente, com RLS.

- **Escopo `read` (sempre):** as ferramentas `read` do agente, sem `parse_attachment`, `remember` e `forget`, mais `list_upcoming`, `list_budgets` e `get_card_statement`.
- **Escopo `write` (opcional, desligado por padrão no consentimento):** `draft_transactions`, `draft_transfer`, `draft_bill`, `draft_mark_paid`, `draft_card_payment`, `draft_edit`, `draft_delete`, `draft_goal`, as `draft_plan_*` e `undo_last`, mais `list_drafts`, `confirm_draft` e `cancel_draft`. Quem é `viewer` no espaço nunca recebe essas ferramentas.
- **Escrita em dois passos:** `draft_*` só cria a prévia e `confirm_draft` grava. O servidor não tem como provar que o "sim" veio da pessoa; por isso `confirm_draft` vai marcada como `destructiveHint`, para o cliente pedir aprovação.
- **Conexões antigas** continuam só com leitura. Para lançar, é preciso desconectar e autorizar de novo.

- **Autenticação:** é um OAuth 2.1 próprio ([apps/api/src/mcp/oauth.ts](apps/api/src/mcp/oauth.ts)).
  - Descoberta em `/.well-known/oauth-protected-resource` e `/.well-known/oauth-authorization-server`.
  - Registro dinâmico de cliente, PKCE S256 obrigatório e refresh com rotação.
  - Só os hashes dos tokens ficam no banco (migration `mcp_oauth`).
- **Consentimento:** na tela `/oauth/autorizar` da web, a pessoa escolhe o espaço e se permite lançamentos. As conexões aparecem e podem ser revogadas em Configurações → Assistentes externos.
- **Proxy:** o nginx da web e o proxy do Vite encaminham `/.well-known/oauth-*` para a API. Não há variável nova.

## LGPD

- Consentimento explícito no primeiro acesso (termos, privacidade e processamento por LLM).
- Exportação em JSON e CSV (Configurações → Dados).
- Exclusão de workspace e de conta: os dados somem na hora para os usuários e o worker expurga banco e anexos (rodada diária às 03:00).
- Números de cartão e CPF são mascarados antes de gravar a extração e antes de enviar ao LLM.
- Conteúdo de anexos é tratado como dado: a extração roda numa chamada separada, sem ferramentas de escrita, com saída validada por schema.

## Questões em aberto (do PRD)

Resolvidas provisoriamente, podem mudar: contas privadas só entram na projeção de quem é dono; previdência mostra só o histórico; cobrança fica no campo `plan` com limites, sem gateway; cartão adicional de terceiro é uma tag no cartão. Ainda em aberto: nome do produto, modelo de cobrança, provedor de transcrição e a revisão jurídica dos textos de insight antes do beta.

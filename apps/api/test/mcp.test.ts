import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { sql } from '@sf/db';
import { buildServer } from '../src/server.js';
import type { AppContext } from '../src/context.js';
import { MCP_READ_TOOLS, MCP_WRITE_TOOLS } from '../src/mcp/tools.js';
import { hasDb, makeApp, setupEnv } from './helpers.js';
import { insertAccount, insertTx, type TestEnv } from '../../../db/tests/helpers.js';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CLIENT_NAME = 'Teste MCP';
const PIX =
  '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D';

describe.skipIf(!hasDb)('MCP e OAuth', () => {
  let env: TestEnv;
  let app: AppContext;
  let server: FastifyInstance;
  let sharedClient: string | undefined;
  const origin = 'http://localhost:5173';

  async function signUp(name: string) {
    const email = `${name.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`;
    const res = await server.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      headers: { origin, 'content-type': 'application/json' },
      payload: { name, email, password: 'senha-forte-123' },
    });
    expect(res.statusCode).toBe(200);
    const cookie = ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .map((c) => c.split(';')[0])
      .join('; ');
    const me = await server.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    const body = me.json() as { user: { id: string }; workspaces: Array<{ id: string }> };
    env.users.push(body.user.id);
    env.workspaces.push(...body.workspaces.map((w) => w.id));
    return { cookie, userId: body.user.id, ws: body.workspaces[0]!.id };
  }

  async function register() {
    const res = await server.inject({
      method: 'POST',
      url: '/api/oauth/register',
      payload: { client_name: CLIENT_NAME, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { client_id: string }).client_id;
  }

  /** Fluxo completo: registro → consentimento → troca do código (formulário) → tokens. */
  async function connect(
    user: { cookie: string; ws: string },
    opts: { write?: boolean; scope?: string } = {},
  ) {
    // um cliente só para todas as conexões: o registro tem limite por hora
    const clientId = (sharedClient ??= await register());
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const auth = await server.inject({
      method: 'POST',
      url: '/api/oauth/authorize',
      headers: { cookie: user.cookie },
      payload: {
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        workspace_id: user.ws,
        decision: 'allow',
        ...(opts.write ? { allow_write: true } : {}),
        ...(opts.scope ? { scope: opts.scope } : {}),
      },
    });
    expect(auth.statusCode).toBe(200);
    const redirect = new URL((auth.json() as { redirect: string }).redirect);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    const code = redirect.searchParams.get('code')!;
    const token = await server.inject({
      method: 'POST',
      url: '/api/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString(),
    });
    expect(token.statusCode).toBe(200);
    const t = token.json() as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    };
    expect(t.token_type).toBe('Bearer');
    return { clientId, code, verifier, ...t };
  }

  const rpc = (accessToken: string | null, body: unknown) =>
    server.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: {
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: body as object,
    });

  async function listNames(token: string) {
    const res = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    return (res.json() as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
  }

  async function call(token: string, name: string, args: object = {}) {
    const res = await rpc(token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const r = (res.json() as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
    const text = r.content[0]!.text;
    return { isError: Boolean(r.isError), text, data: text.startsWith('{') ? JSON.parse(text) : null };
  }

  /** Prévia + confirmação, como o assistente faz depois do "sim". */
  async function write(token: string, name: string, args: object) {
    const d = await call(token, name, args);
    expect(d.isError, d.text).toBe(false);
    const c = await call(token, 'confirm_draft', { draft_id: d.data.draft_id });
    expect(c.isError, c.text).toBe(false);
    return { draft: d.data, result: c.data };
  }

  beforeAll(async () => {
    env = setupEnv();
    app = makeApp(env);
    ({ server } = await buildServer(app, env.app.pool));
    await server.ready();
  });
  afterAll(async () => {
    await server?.close();
    if (env) await sql`delete from mcp_clients where client_name = ${CLIENT_NAME}`.execute(env.owner.db);
    await env?.cleanup();
  });

  it('publica os metadados de descoberta', async () => {
    const as = (
      await server.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })
    ).json();
    expect(as).toMatchObject({
      issuer: 'http://localhost:5173',
      authorization_endpoint: 'http://localhost:5173/oauth/autorizar',
      code_challenge_methods_supported: ['S256'],
    });
    const pr = (
      await server.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/api/mcp' })
    ).json();
    expect(pr).toMatchObject({
      resource: 'http://localhost:5173/api/mcp',
      authorization_servers: ['http://localhost:5173'],
    });
  });

  it('sem token responde 401 apontando para os metadados', async () => {
    const res = await rpc(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      'resource_metadata="http://localhost:5173/.well-known/oauth-protected-resource"',
    );
    expect((await rpc('sfa_invalido', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(401);
  });

  it('recusa redirect inseguro e cliente desconhecido', async () => {
    const bad = await server.inject({
      method: 'POST',
      url: '/api/oauth/register',
      payload: { client_name: CLIENT_NAME, redirect_uris: ['http://evil.example/cb'] },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'invalid_redirect_uri' });

    const a = await signUp('Ana');
    const clientId = await register();
    const res = await server.inject({
      method: 'GET',
      url: `/api/oauth/client?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://outro.example/cb')}`,
      headers: { cookie: a.cookie },
    });
    expect(res.statusCode).toBe(400);
  });

  it('conecta, lista só ferramentas de leitura e executa no espaço autorizado', async () => {
    const a = await signUp('Bruno');
    await env.as(a.userId, (tx) =>
      insertAccount(tx, a.ws, { name: 'Conta MCP', openingBalanceCents: 123_45, openingDate: '2026-01-01' }),
    );
    const { access_token } = await connect(a);

    const init = await rpc(access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'teste', version: '1' },
      },
    });
    expect(init.statusCode).toBe(200);
    expect(init.json()).toMatchObject({ result: { serverInfo: { name: 'saude-financeira' } } });

    const list = await rpc(access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = (list.json() as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (t) => t.name,
    );
    expect(names).toContain('get_projection');
    expect(names).toContain('list_accounts');
    expect(names.some((n) => n.startsWith('draft_'))).toBe(false);
    expect(names).not.toContain('remember');
    expect(names).toHaveLength(MCP_READ_TOOLS.length);

    const call = await rpc(access_token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_accounts', arguments: {} },
    });
    const result = (call.json() as { result: { content: Array<{ text: string }>; isError?: boolean } })
      .result;
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('Conta MCP');

    const denied = await rpc(access_token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'draft_transactions', arguments: {} },
    });
    expect((denied.json() as { result: { isError: boolean } }).result.isError).toBe(true);
  });

  it('escrita só com consentimento, dentro do escopo pedido e com papel que edita', async () => {
    const a = await signUp('Gil');
    expect((await connect(a)).scope).toBe('read');
    // o cliente pediu escrita, mas a pessoa não marcou
    expect((await connect(a, { scope: 'read write' })).scope).toBe('read');
    // a pessoa marcou, mas o cliente só pediu leitura
    expect((await connect(a, { write: true, scope: 'read' })).scope).toBe('read');

    const t = await connect(a, { write: true, scope: 'read write' });
    expect(t.scope).toBe('read write');
    expect(await listNames(t.access_token)).toHaveLength(MCP_READ_TOOLS.length + MCP_WRITE_TOOLS.length);

    const refreshed = await server.inject({
      method: 'POST',
      url: '/api/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId },
    });
    const t2 = refreshed.json() as { access_token: string; scope: string };
    expect(t2.scope).toBe('read write');

    // rebaixado a leitor: perde a escrita na hora, mesmo com o escopo
    await env.owner.db
      .updateTable('memberships')
      .set({ role: 'viewer' })
      .where('userId', '=', a.userId)
      .execute();
    expect(await listNames(t2.access_token)).toHaveLength(MCP_READ_TOOLS.length);
    expect((await call(t2.access_token, 'draft_transactions', {})).text).toContain('somente leitura');
  });

  it('dia a dia: lança, corrige, apaga, desfaz, transfere e paga', async () => {
    const a = await signUp('Hugo');
    const today = new Date().toISOString().slice(0, 10);
    const day = (n: number) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
    const { conta, card } = await env.as(a.userId, async (tx) => {
      const conta = await insertAccount(tx, a.ws, {
        name: 'Principal',
        openingBalanceCents: 5_000_00,
        openingDate: '2026-01-01',
      });
      await insertAccount(tx, a.ws, { name: 'Reserva', openingBalanceCents: 0, openingDate: '2026-01-01' });
      const card = await tx
        .insertInto('cards')
        .values({
          workspaceId: a.ws,
          name: 'Roxo',
          accountId: conta,
          limitCents: 1_000_000,
          closingDay: 10,
          dueDay: 17,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { conta, card: card.id };
    });
    const { access_token: t } = await connect(a, { write: true });
    const rows = () =>
      env.as(a.userId, (tx) =>
        tx
          .selectFrom('transactions')
          .selectAll()
          .where('workspaceId', '=', a.ws)
          .orderBy('createdAt')
          .execute(),
      );

    // a prévia não grava; cancelar descarta e não dá para confirmar depois
    const item = {
      description: 'Mercado',
      amount: 45,
      direction: 'out',
      account: 'Principal',
      category: 'Mercado',
      date: today,
    };
    const d = await call(t, 'draft_transactions', { items: [item] });
    expect(d.data.preview.items[0]).toMatchObject({ description: 'Mercado', note: 'Principal' });
    expect(await rows()).toHaveLength(0);
    const pending = await call(t, 'list_drafts');
    expect(pending.data.drafts.map((x: { draft_id: string }) => x.draft_id)).toEqual([d.data.draft_id]);
    expect((await call(t, 'cancel_draft', { draft_id: d.data.draft_id })).isError).toBe(false);
    expect((await call(t, 'confirm_draft', { draft_id: d.data.draft_id })).isError).toBe(true);
    expect((await call(t, 'list_drafts')).data.drafts).toEqual([]);
    expect(await rows()).toHaveLength(0);

    // lança uma vez só, corrige (com antes e depois na prévia), apaga e desfaz
    const first = await write(t, 'draft_transactions', { items: [item] });
    expect((await call(t, 'confirm_draft', { draft_id: first.draft.draft_id })).isError).toBe(true);
    const [tx1] = await rows();
    expect(tx1).toMatchObject({ amountCents: 45_00, status: 'posted' });
    const edit = await write(t, 'draft_edit', { target: tx1!.id, changes: { amount: 54 } });
    expect(edit.draft.preview.details[0]).toContain('54,00');
    expect((await rows())[0]!.amountCents).toBe(54_00);
    await write(t, 'draft_delete', { search: 'Mercado' });
    expect(await rows()).toHaveLength(0);
    await write(t, 'undo_last', {});
    expect((await rows())[0]!.amountCents).toBe(54_00);

    // orçamento do mês
    await env.as(a.userId, (tx) =>
      tx
        .insertInto('budgets')
        .values({ workspaceId: a.ws, categoryId: tx1!.categoryId!, amountCents: 100_00, alertPct: 50 })
        .execute(),
    );
    const budgets = await call(t, 'list_budgets');
    expect(budgets.data.budgets).toHaveLength(1);
    expect(budgets.data.budgets[0]).toMatchObject({ category: 'Mercado', used: '54%', alert: true });
    expect(budgets.data.budgets[0].remaining).toContain('46,00');

    await write(t, 'draft_transfer', { amount: 500, from_account: 'Principal', to_account: 'Reserva' });
    expect((await rows()).filter((r) => r.kind === 'transfer')).toHaveLength(2);

    // conta futura sem código fica agendada, aparece nos vencimentos e é paga pelo id
    await write(t, 'draft_transactions', {
      items: [{ ...item, description: 'Conta de luz', amount: 180, date: day(5) }],
    });
    const up = await call(t, 'list_upcoming', { days: 10 });
    const luz = up.data.items.find((i: { description: string }) => i.description === 'Conta de luz');
    expect(luz).toMatchObject({ date: day(5), overdue: false });
    await write(t, 'draft_mark_paid', { transaction_id: luz.transaction_id, date: today });
    expect((await rows()).find((r) => r.id === luz.transaction_id)).toMatchObject({
      status: 'posted',
      date: today,
    });

    // boleto pelo código: agenda, sem pagar
    await write(t, 'draft_bill', {
      code: PIX,
      account: 'Principal',
      due_date: day(3),
      amount: 80,
      description: 'Condomínio',
    });
    expect((await rows()).find((r) => r.description === 'Condomínio')).toMatchObject({
      status: 'scheduled',
      amountCents: 80_00,
    });

    // fatura: a aberta por padrão, a fechada pelo mês; pagar quita
    await write(t, 'draft_transactions', {
      items: [{ description: 'Cinema', amount: 60, direction: 'out', card: 'Roxo', date: today }],
    });
    const open = await call(t, 'get_card_statement', { card: 'Roxo' });
    expect(open.data).toMatchObject({ status: 'aberta', items_total: 1 });
    expect(open.data.items[0].description).toBe('Cinema');
    const old = await env.as(a.userId, (tx) =>
      insertTx(tx, a.ws, {
        cardId: card,
        date: day(-45),
        amountCents: 120_00,
        direction: 'out',
        description: 'Tênis',
      }),
    );
    await write(t, 'draft_card_payment', { card: 'Roxo', date: today });
    const st = await env.as(a.userId, (tx) =>
      tx
        .selectFrom('cardStatements')
        .select(['refMonth', 'status'])
        .where('id', '=', old.cardStatementId!)
        .executeTakeFirstOrThrow(),
    );
    expect(st.status).toBe('paid');
    const closed = await call(t, 'get_card_statement', { card: 'Roxo', month: st.refMonth.slice(0, 7) });
    expect(closed.data).toMatchObject({ status: 'paga', items_total: 1 });
    expect(closed.data.items[0].description).toBe('Tênis');
    expect((await call(t, 'get_card_statement', { card: 'Roxo', month: '2020-01' })).isError).toBe(true);
    expect(conta).toBeTruthy();
  });

  it('não alcança lançamento de outro espaço nem prévia de outra pessoa', async () => {
    const a = await signUp('Iara');
    const other = await env.createWorkspace(a.userId, 'Outro espaço');
    const txId = await env.as(a.userId, async (tx) => {
      const acc = await insertAccount(tx, other, { openingBalanceCents: 0, openingDate: '2026-01-01' });
      const r = await insertTx(tx, other, {
        accountId: acc,
        date: '2027-01-10',
        amountCents: 999_00,
        direction: 'out',
        status: 'scheduled',
        description: 'Segredo',
      });
      return r.id;
    });
    const { access_token: t } = await connect(a, { write: true });
    for (const [name, args] of [
      ['draft_edit', { target: txId, changes: { amount: 1 } }],
      ['draft_delete', { target: txId }],
      ['draft_mark_paid', { transaction_id: txId }],
    ] as const) {
      const r = await call(t, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text).not.toContain('Segredo');
    }

    const b = await signUp('Joao');
    await env.as(b.userId, (tx) =>
      insertAccount(tx, b.ws, { openingBalanceCents: 0, openingDate: '2026-01-01' }),
    );
    const tb = (await connect(b, { write: true })).access_token;
    const d = await call(tb, 'draft_transactions', {
      items: [{ description: 'Padaria', amount: 10, direction: 'out' }],
    });
    expect((await call(t, 'confirm_draft', { draft_id: d.data.draft_id })).isError).toBe(true);
    expect((await call(t, 'cancel_draft', { draft_id: d.data.draft_id })).isError).toBe(true);
    expect((await call(tb, 'confirm_draft', { draft_id: d.data.draft_id })).isError).toBe(false);
  });

  it('código é de uso único e exige o code_verifier certo', async () => {
    const a = await signUp('Carla');
    const first = await connect(a);
    const again = await server.inject({
      method: 'POST',
      url: '/api/oauth/token',
      payload: {
        grant_type: 'authorization_code',
        code: first.code,
        client_id: first.clientId,
        redirect_uri: REDIRECT,
        code_verifier: first.verifier,
      },
    });
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('refresh gira o token e revogar corta o acesso', async () => {
    const a = await signUp('Davi');
    const t = await connect(a);
    const refreshed = await server.inject({
      method: 'POST',
      url: '/api/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId },
    });
    expect(refreshed.statusCode).toBe(200);
    const t2 = refreshed.json() as { access_token: string };
    // o access e o refresh antigos deixam de valer
    expect((await rpc(t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(401);
    const reuse = await server.inject({
      method: 'POST',
      url: '/api/oauth/token',
      payload: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId },
    });
    expect(reuse.statusCode).toBe(400);
    expect((await rpc(t2.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(
      200,
    );

    const grants = await server.inject({
      method: 'GET',
      url: '/api/mcp/grants',
      headers: { cookie: a.cookie },
    });
    const list = grants.json() as Array<{ id: string; clientName: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.clientName).toBe(CLIENT_NAME);

    // outro usuário não vê nem revoga a conexão
    const b = await signUp('Eva');
    const other = await server.inject({
      method: 'DELETE',
      url: `/api/mcp/grants/${list[0]!.id}`,
      headers: { cookie: b.cookie },
    });
    expect(other.statusCode).toBe(404);

    const del = await server.inject({
      method: 'DELETE',
      url: `/api/mcp/grants/${list[0]!.id}`,
      headers: { cookie: a.cookie },
    });
    expect(del.statusCode).toBe(200);
    expect((await rpc(t2.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(
      401,
    );
  });

  it('negar o consentimento devolve access_denied ao cliente', async () => {
    const a = await signUp('Fabio');
    const clientId = await register();
    const res = await server.inject({
      method: 'POST',
      url: '/api/oauth/authorize',
      headers: { cookie: a.cookie },
      payload: {
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        state: 's1',
        workspace_id: a.ws,
        decision: 'deny',
      },
    });
    const url = new URL((res.json() as { redirect: string }).redirect);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('code')).toBeNull();
  });
});

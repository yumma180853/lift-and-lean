/**
 * MCPのプロトコルレベルE2E。
 *
 * 実際にHTTPサーバーを立て、**本物のMCPクライアント**で接続して確かめる。
 * ChatGPTのUIに繋ぐ前に、UI無しで確認できることをここで全部済ませる。
 *
 * Appwriteには繋がない（トークンの確かめ方とデータの置き場所だけ差し替える）。
 * 本番の実データは一切使わない。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

process.env.APPWRITE_PROJECT_ID = 'test-project';
process.env.APPWRITE_API_KEY = 'test-key-not-a-secret';
process.env.APPWRITE_DATABASE_ID = 'testdb';
process.env.APPWRITE_ENDPOINT = 'https://example.invalid/v1';
process.env.APP_PUBLIC_URL = 'http://127.0.0.1';

const { createMcpApp } = await import('../api/_mcp/http.ts');
const { createMemoryRecordStore } = await import('../api/_mcp/store.ts');
const { issueGrant, tokenHash } = await import('../api/_mcp/tokens.ts');
const { canonicalResource, mcpResourceUrl } = await import('../api/_mcp/oauth.ts');
const { LiftAndLeanService } = await import('../api/_core/service.ts');
const { MemoryRepository } = await import('./support/memory-repository.ts');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');

const NOW = new Date('2026-08-13T01:00:00Z'); // JST 2026-08-13 10:00
const TODAY = '2026-08-13';

/**
 * Appwriteのセッション。**サーバー側だけが持つ値**で、ChatGPTへは渡らない。
 * `appwrite-session-*` はアプリ（PWA）側のログインに相当する。
 */
const PWA_SESSIONS: Record<string, { userId: string; emailVerified: boolean }> = {
  'appwrite-session-alice': { userId: 'alice', emailVerified: true },
  'appwrite-session-bob': { userId: 'bob', emailVerified: true },
  'appwrite-session-carol': { userId: 'carol', emailVerified: false },
};

const MCP_RESOURCE = canonicalResource(mcpResourceUrl());

/** テスト用のサーバーを立てる。Appwriteとの境目だけ差し替える */
async function startServer(options: { vercelResponseHelpers?: boolean; personalPairing?: boolean } = {}) {
  const repository = new MemoryRepository();
  const services = new Map<string, InstanceType<typeof LiftAndLeanService>>();

  // 認可コードの保管庫（本番はVercel KV）
  const codes = new Map<string, any>();
  const store = {
    async save(code: string, record: any) { codes.set(code, record); },
    async take(code: string) { const r = codes.get(code); codes.delete(code); return r ?? null; },
    async peek(code: string) { return codes.get(code) ?? null; },
  };

  // 発行したトークンの保管庫（本番はVercel KV）
  const tokens = createMemoryRecordStore();

  const sessions: Record<string, { userId: string; emailVerified: boolean }> = { ...PWA_SESSIONS };
  const deletedSessions: string[] = [];
  let minted = 0;

  const unauthorized = (message: string) => {
    const error: any = new Error(message);
    error.status = 401;
    error.code = 'unauthorized';
    return error;
  };

  const app = createMcpApp({
    personalPairing: options.personalPairing,
    oauth: {
      store: store as any,
      tokens,
      /** 同意のたびに**連携専用のセッションを新しく作る**（アプリのログインとは別物） */
      async authenticate(email: string, password: string) {
        if (password !== 'correct-horse') throw unauthorized('メールアドレスかパスワードが違います。');
        const verified = email !== 'unverified@example.jp';
        const userId = verified ? 'alice' : 'carol';
        const sessionSecret = `mcp-session-${userId}-${++minted}`;
        sessions[sessionSecret] = { userId, emailVerified: verified };
        return { sessionSecret, userId, emailVerified: verified };
      },
      async resolveSession(sessionSecret: string) {
        const found = sessions[sessionSecret];
        if (!found) throw unauthorized('ログインが必要です。');
        return found;
      },
      async deleteSession(sessionSecret: string) {
        deletedSessions.push(sessionSecret);
        delete sessions[sessionSecret];
      },
    },
    createService(session) {
      const existing = services.get(session.userId);
      if (existing) return existing;
      const service = new LiftAndLeanService({
        repository: repository.asViewer(session.userId),
        clock: { now: () => NOW },
        onAuditFailure: () => {},
      });
      services.set(session.userId, service);
      return service;
    },
  });

  const server = createServer((req, res) => {
    if (options.vercelResponseHelpers) {
      // 本番のVercelはExpressより先にredirectを付与する。引数1つの既定値は
      // Expressの302ではなく307で、POSTの本文も次のサイトへ再送してしまう。
      Object.defineProperty(res, 'redirect', {
        value(statusOrUrl: number | string, url?: string) {
          res.statusCode = typeof statusOrUrl === 'number' ? statusOrUrl : 307;
          res.setHeader('Location', typeof statusOrUrl === 'string' ? statusOrUrl : url!);
          res.end();
        },
      });
    }
    app(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    repository,
    codes,
    tokens,
    sessions,
    deletedSessions,
    baseUrl: `http://127.0.0.1:${port}`,
    /** 連携済みの状態を直接作る（同意画面を通さない近道） */
    async tokenFor(userId: string, options: { appwriteSession?: string; resource?: string; scopes?: string[] } = {}) {
      return issueGrant({
        userId,
        resource: options.resource ?? MCP_RESOURCE,
        scopes: options.scopes ?? ['data:read', 'log:write'],
        appwriteSession: options.appwriteSession ?? `appwrite-session-${userId}`,
      }, tokens);
    },
    async close() { await new Promise<void>(resolve => { server.close(() => resolve()); }); },
  };
}

/** 本物のMCPクライアントで接続する */
async function connect(baseUrl: string, token: string) {
  const client = new Client({ name: 'protocol-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

/** 利用者のトークンを発行して繋ぐ */
async function connectAs(server: { baseUrl: string; tokenFor: (u: string) => Promise<{ accessToken: string }> }, userId: string) {
  const { accessToken } = await server.tokenFor(userId);
  return connect(server.baseUrl, accessToken);
}

/** MCPへ生のHTTPで投げる（トークンの扱いを確かめるときに使う） */
const callMcp = (baseUrl: string, token?: string, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) =>
  fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const pkce = () => {
  const verifier = Buffer.from(randomBytes(32)).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

const CLIENT_ID = `ll-${Buffer.from('https://chatgpt.com/connector/oauth/probe').toString('base64url')}`;
const REDIRECT = 'https://chatgpt.com/connector/oauth/probe';

/**
 * 同意 → コード発行 → トークン交換 を一気に通す。
 * 実際のChatGPTがたどるのと同じ道。
 */
async function runConsentFlow(baseUrl: string, options: { resource?: string; email?: string } = {}) {
  const { verifier, challenge } = pkce();
  const consent = await fetch(`${baseUrl}/oauth/consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
    body: new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
      state: 'xyz', scope: 'data:read log:write',
      email: options.email ?? 'yuma@example.jp', password: 'correct-horse',
      ...(options.resource ? { resource: options.resource } : {}),
    }).toString(),
  });
  const location = consent.headers.get('location') ?? '';
  const code = new URL(location).searchParams.get('code')!;

  const response = await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: CLIENT_ID,
      code_verifier: verifier, redirect_uri: REDIRECT,
      ...(options.resource ? { resource: options.resource } : {}),
    }).toString(),
  });
  return { tokens: await response.json() as any, status: response.status, location, code };
}

const textOf = (result: any): string =>
  (result.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');

// ---------------------------------------------------------------- 接続と発見

test('initialize が成功し、サーバー情報を返す', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');
    const info = client.getServerVersion();
    assert.equal(info?.name, 'lift-and-lean');
    assert.equal(typeof client.getInstructions(), 'string');
    await close();
  } finally {
    await server.close();
  }
});

test('tools/list で6つの道具が見つかり、注記が付いている', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');
    const { tools } = await client.listTools();

    assert.deepEqual(tools.map(t => t.name).sort(), [
      'get_progress', 'get_recent_workouts', 'get_today_summary',
      'log_meal', 'log_weight', 'log_workout',
    ]);

    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string', `${tool.name} に説明がある`);
      assert.equal(typeof tool.inputSchema, 'object', `${tool.name} に入力スキーマがある`);
      const annotations = tool.annotations as any;
      assert.equal(typeof annotations?.readOnlyHint, 'boolean', `${tool.name} に readOnlyHint がある`);
      assert.equal(typeof annotations?.destructiveHint, 'boolean', `${tool.name} に destructiveHint がある`);
      assert.equal(typeof annotations?.openWorldHint, 'boolean', `${tool.name} に openWorldHint がある`);
      assert.deepEqual(tool._meta?.securitySchemes, [{ type: 'oauth2', scopes: [annotations.readOnlyHint ? 'data:read' : 'log:write'] }]);
    }

    const readOnly = tools.filter(t => (t.annotations as any)?.readOnlyHint).map(t => t.name).sort();
    assert.deepEqual(readOnly, ['get_progress', 'get_recent_workouts', 'get_today_summary']);
    await close();
  } finally {
    await server.close();
  }
});

test('個人版では筋トレだけを公開し、期間集計にも筋トレの値だけを返す', async () => {
  const server = await startServer({ personalPairing: true });
  try {
    const { client, close } = await connectAs(server, 'alice');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['get_recent_workouts', 'get_workout_progress', 'log_workout']);
    assert.doesNotMatch(client.getInstructions() ?? '', /食事|体重|栄養/);
    const unavailable = await client.callTool({ name: 'get_progress', arguments: {} });
    assert.equal(unavailable.isError, true);
    const logged = await client.callTool({
      name: 'log_workout', arguments: {
        exercises: [{ name: 'ベンチプレス', sets: [{ reps: 8, weight: 60 }, { reps: 8, weight: 60 }] }],
      },
    });
    assert.ok(!logged.isError);
    const progress = await client.callTool({ name: 'get_workout_progress', arguments: { days: 1, endDate: TODAY } });
    assert.deepEqual(progress.structuredContent, {
      days: 1, workoutDays: 1, totalSets: 2, points: [{ date: TODAY, workoutSets: 2 }],
    });
    const query = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: pkce().challenge });
    const consent = await (await fetch(server.baseUrl + '/oauth/consent?' + query)).text();
    assert.match(consent, /筋トレの履歴/);
    assert.doesNotMatch(consent, /食事|体重|栄養/);
    await close();
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 認証

test('読み取りだけを許可したトークンでは3種の書き込みを拒否し、記録を変えない', async () => {
  const server = await startServer();
  try {
    const { accessToken } = await server.tokenFor('alice', { scopes: ['data:read'] });
    const { client, close } = await connect(server.baseUrl, accessToken);
    const before = await client.callTool({ name: 'get_today_summary', arguments: {} });
    for (const [name, args] of [
      ['log_meal', { name: 'scope test', calories: 100, protein: 10, fat: 2, carbs: 10 }],
      ['log_weight', { weight: 60 }],
      ['log_workout', { exercises: [{ name: 'scope test', sets: [{ weight: 20, reps: 10 }] }] }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result._meta), /insufficient_scope/);
    }
    assert.deepEqual(await client.callTool({ name: 'get_today_summary', arguments: {} }), before);
    await close();
  } finally { await server.close(); }
});

test('書き込みだけを許可したトークンでは3種の読み取りを拒否する', async () => {
  const server = await startServer();
  try {
    const { accessToken } = await server.tokenFor('alice', { scopes: ['log:write'] });
    const { client, close } = await connect(server.baseUrl, accessToken);
    for (const name of ['get_today_summary', 'get_recent_workouts', 'get_progress']) {
      const result = await client.callTool({ name, arguments: {} });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result._meta), /data:read/);
      assert.equal(result.structuredContent, undefined);
    }
    await close();
  } finally { await server.close(); }
});

test('同意画面はクライアント・戻り先の不一致、未知のscope、別サイトからの送信を拒否する', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const original = {
      client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
      scope: 'data:read', email: 'alice@example.jp', password: 'correct-horse',
    };
    for (const change of [{ redirect_uri: 'https://chatgpt.com/connector/oauth/another' }, { scope: 'admin' }]) {
      const response = await fetch(`${server.baseUrl}/oauth/consent`, {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...original, ...change }),
      });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('location'), null);
    }
    for (const origin of ['https://evil.example', 'null']) {
      const crossSite = await fetch(`${server.baseUrl}/oauth/consent`, {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
        body: new URLSearchParams(original),
      });
      assert.equal(crossSite.status, 403);
      assert.equal(crossSite.headers.get('location'), null);
    }
    assert.equal(server.codes.size, 0);
    const page = await fetch(`${server.baseUrl}/oauth/consent?${new URLSearchParams(original)}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('referrer-policy'), 'strict-origin');
    assert.match(page.headers.get('content-security-policy')!, /form-action 'self' https:\/\/chatgpt.com;/);
    const html = await page.text();
    assert.match(html, /<strong>読む<\/strong>/);
    assert.doesNotMatch(html, /<strong>記録する<\/strong>/);
  } finally { await server.close(); }
});

test('同一オリジンからの正常な同意送信は認可コードの発行へ進む', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST', redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: new URL(process.env.APP_PUBLIC_URL!).origin,
      },
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        scope: 'data:read', email: 'alice@example.jp', password: 'correct-horse',
      }),
    });
    assert.equal(response.status, 303);
    const callback = new URL(response.headers.get('location')!);
    assert.equal(callback.origin + callback.pathname, REDIRECT);
    assert.ok(callback.searchParams.get('code'));
    assert.equal(server.codes.size, 1);
  } finally { await server.close(); }
});

test('Vercelの応答ヘルパーがあっても、同意後の戻り先へパスワードを再送しない', async () => {
  let callbackMethod: string | undefined;
  let callbackBody = '';
  let callbackQuery: URLSearchParams | undefined;
  const callback = createServer(async (req, res) => {
    callbackMethod = req.method;
    for await (const chunk of req) callbackBody += chunk.toString();
    callbackQuery = new URL(req.url!, 'http://127.0.0.1').searchParams;
    res.end('connected');
  });
  await new Promise<void>(resolve => callback.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${(callback.address() as AddressInfo).port}/callback`;
  const server = await startServer({ vercelResponseHelpers: true });
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: `ll-${Buffer.from(redirectUri).toString('base64url')}`,
        redirect_uri: redirectUri, code_challenge: challenge,
        state: 'synthetic-state', scope: 'data:read',
        email: 'alice@example.jp', password: 'correct-horse',
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(callbackMethod, 'GET', '戻り先はPOSTを受け付けず、GETで認可結果を受け取る');
    assert.equal(callbackBody, '', 'ログイン本文を戻り先へ送らない');
    assert.deepEqual([...callbackQuery!.keys()].sort(), ['code', 'state']);
    assert.equal(callbackQuery!.get('state'), 'synthetic-state');
    assert.ok(callbackQuery!.get('code'));
  } finally {
    await server.close();
    await new Promise<void>(resolve => callback.close(() => resolve()));
  }
});

test('Vercelの応答ヘルパーがあっても、認可開始の移動は302になる', async () => {
  const server = await startServer({ vercelResponseHelpers: true });
  try {
    const { challenge } = pkce();
    const query = new URLSearchParams({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT,
      code_challenge: challenge, code_challenge_method: 'S256', state: 'synthetic-state',
    });
    const response = await fetch(`${server.baseUrl}/authorize?${query}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get('location')!).pathname, '/oauth/consent');
  } finally { await server.close(); }
});

test('未ログインでもツール定義を発見でき、すべての道具はOAuthを要求する', async () => {
  const server = await startServer();
  const client = new Client({ name: 'anonymous-discovery-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/api/mcp`)));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'get_progress', 'get_recent_workouts', 'get_today_summary', 'log_meal', 'log_weight', 'log_workout',
    ]);
    for (const tool of tools) {
      assert.deepEqual(tool._meta?.securitySchemes, [{
        type: 'oauth2', scopes: [tool.annotations?.readOnlyHint ? 'data:read' : 'log:write'],
      }]);
    }
    assert.equal(server.codes.size, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test('トークン無しの読み書き・未知のメソッド・バッチは拒否し、認可の入口を案内する', async () => {
  const server = await startServer();
  try {
    const requests = [
      ...['get_today_summary', 'get_recent_workouts', 'get_progress', 'log_meal', 'log_weight', 'log_workout']
        .map(name => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })),
      { jsonrpc: '2.0', id: 1, method: 'resources/list' },
      [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_today_summary' } }],
    ];
    for (const request of requests) {
      const response = await fetch(`${server.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(request),
      });

      assert.equal(response.status, 401);
      const challenge = response.headers.get('www-authenticate') ?? '';
      assert.match(challenge, /^Bearer/);
      assert.match(challenge, /resource_metadata=/, 'どこで認可を受ければよいか示す');
    }
  } finally {
    await server.close();
  }
});

test('無効なトークンは拒否される', async () => {
  const server = await startServer();
  try {
    const response = await callMcp(server.baseUrl, 'not-a-real-token');
    assert.equal(response.status, 401);
  } finally {
    await server.close();
  }
});

test('Appwriteのセッションを直接持ち込んでも通らない（素通し禁止）', async () => {
  const server = await startServer();
  try {
    // アプリ側のログインに相当する値。MCPへ向けて発行されたものではない
    const response = await callMcp(server.baseUrl, 'appwrite-session-alice');
    assert.equal(response.status, 401, '自分が発行していないトークンは受け付けない');

    // 正規のトークンで作った連携があっても、素の値は依然として通らない
    await server.tokenFor('alice');
    assert.equal((await callMcp(server.baseUrl, 'appwrite-session-alice')).status, 401);
  } finally {
    await server.close();
  }
});

test('別の相手向けに出したトークンは使えない', async () => {
  const server = await startServer();
  try {
    const other = await server.tokenFor('alice', { resource: 'https://someone-else.example/api/mcp' });
    assert.equal((await callMcp(server.baseUrl, other.accessToken)).status, 401);

    // 同じ利用者でも、この資源向けに出したものなら通る
    const mine = await server.tokenFor('alice');
    assert.equal((await callMcp(server.baseUrl, mine.accessToken)).status, 200);
  } finally {
    await server.close();
  }
});

test('期限切れのトークンは拒否される', async () => {
  const server = await startServer();
  try {
    const { accessToken } = await server.tokenFor('alice');
    assert.equal((await callMcp(server.baseUrl, accessToken)).status, 200);

    // 保管庫の期限だけを過去にする（トークンそのものは変えない）
    const key = `mcp:token:access:${tokenHash(accessToken)}`;
    const record = await server.tokens.get<any>(key);
    await server.tokens.put(key, { ...record, expiresAt: Date.now() - 1000 }, 60);

    assert.equal((await callMcp(server.baseUrl, accessToken)).status, 401);
  } finally {
    await server.close();
  }
});

test('メール未確認の利用者は拒否される', async () => {
  const server = await startServer();
  try {
    const { accessToken } = await server.tokenFor('carol');
    assert.equal((await callMcp(server.baseUrl, accessToken)).status, 401);
  } finally {
    await server.close();
  }
});

test('裏のAppwriteセッションが切れたトークンは拒否される', async () => {
  const server = await startServer();
  try {
    const { accessToken } = await server.tokenFor('alice');
    assert.equal((await callMcp(server.baseUrl, accessToken)).status, 200);

    delete server.sessions['appwrite-session-alice'];
    assert.equal((await callMcp(server.baseUrl, accessToken)).status, 401);
  } finally {
    await server.close();
  }
});

test('取り消したトークンはその時点から使えず、連携用セッションだけが消える', async () => {
  const server = await startServer();
  try {
    // 同意画面を通して「連携専用のセッション」を作らせる
    const { tokens } = await runConsentFlow(server.baseUrl);
    assert.equal((await callMcp(server.baseUrl, tokens.access_token)).status, 200);

    const revoke = await fetch(`${server.baseUrl}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.access_token, client_id: CLIENT_ID }).toString(),
    });
    assert.equal(revoke.status, 200);

    assert.equal((await callMcp(server.baseUrl, tokens.access_token)).status, 401, 'アクセストークンが無効になる');

    // 更新トークンでも復活できない
    const refresh = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID,
      }).toString(),
    });
    assert.notEqual(refresh.status, 200);

    assert.equal(server.deletedSessions.length, 1, '連携用のセッションを1つだけ消す');
    assert.match(server.deletedSessions[0], /^mcp-session-alice-/);
    assert.equal(
      server.sessions['appwrite-session-alice'] !== undefined,
      true,
      'アプリ側のログインは切らない',
    );
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 発見用メタデータ

test('保護リソースのメタデータが公開されている（RFC 9728の導出パスと素のパス）', async () => {
  const server = await startServer();
  try {
    for (const path of ['/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource']) {
      const response = await fetch(`${server.baseUrl}${path}`);
      assert.equal(response.status, 200, path);
      const body = await response.json() as any;
      assert.equal(typeof body.resource, 'string', path);
      assert.equal(Array.isArray(body.authorization_servers), true, path);
      assert.deepEqual([...body.scopes_supported].sort(), ['data:read', 'log:write'], path);
    }
  } finally {
    await server.close();
  }
});

test('401の案内が示すメタデータの場所が実在する', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_today_summary' } }),
    });
    assert.equal(response.status, 401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    const url = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    assert.equal(typeof url, 'string');

    const path = new URL(url!).pathname;
    const metadata = await fetch(`${server.baseUrl}${path}`);
    assert.equal(metadata.status, 200, `案内された ${path} が実在する`);
  } finally {
    await server.close();
  }
});

test('認可サーバーのメタデータがPKCEに対応し、保護リソースと同じissuerを指す', async () => {
  const server = await startServer();
  try {
    const asResponse = await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asResponse.status, 200);
    const as = await asResponse.json() as any;
    assert.deepEqual(as.code_challenge_methods_supported, ['S256'], 'PKCEはS256のみ');

    const prm = await (await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/api/mcp`)).json() as any;
    assert.deepEqual(prm.authorization_servers, [as.issuer], '表記が違うと認可サーバーを見つけられない');

    // 広告しているエンドポイントが実際に届く場所にあること
    for (const endpoint of [as.authorization_endpoint, as.token_endpoint]) {
      const path = new URL(endpoint).pathname;
      const probe = await fetch(`${server.baseUrl}${path}`, { method: 'POST' });
      assert.notEqual(probe.status, 404, `${path} が存在する`);
    }
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 書き込み

test('食事・体重・筋トレを記録できる', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');

    const meal = await client.callTool({
      name: 'log_meal',
      arguments: { name: '鶏むね肉', calories: 320, protein: 60, fat: 5, carbs: 2 },
    });
    assert.equal(meal.isError, undefined);
    assert.match(textOf(meal), /記録しました/);

    const weight = await client.callTool({ name: 'log_weight', arguments: { weight: 70.5 } });
    assert.match(textOf(weight), /70.5kg/);

    const workout = await client.callTool({
      name: 'log_workout',
      arguments: {
        exercises: [
          { name: 'ラットプルダウン', sets: [{ reps: 10, weight: 50 }, { reps: 10, weight: 50 }, { reps: 10, weight: 50 }] },
          { name: 'シーテッドロー', sets: [{ reps: 12, weight: 40 }, { reps: 12, weight: 40 }, { reps: 12, weight: 40 }] },
        ],
      },
    });
    assert.match(textOf(workout), /2種目/);
    assert.equal((workout.structuredContent as any).sets, 6);

    assert.equal(server.repository.countOf('meals'), 1);
    assert.equal(server.repository.countOf('weights'), 1);
    assert.equal(server.repository.countOf('workout_sets'), 6);
    await close();
  } finally {
    await server.close();
  }
});

test('同じ呼び出しの再送で二重登録しない', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');
    const args = { name: 'プロテイン', calories: 120, protein: 24, fat: 1, carbs: 3 };

    await client.callTool({ name: 'log_meal', arguments: args });
    const retry = await client.callTool({ name: 'log_meal', arguments: args });

    assert.equal(server.repository.countOf('meals'), 1);
    assert.match(textOf(retry), /すでに記録済み/);
    await close();
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 読み取り

test('今日の状態・最近の筋トレ・推移を読める', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');
    await client.callTool({ name: 'log_meal', arguments: { name: '昼', calories: 700, protein: 40, fat: 20, carbs: 80 } });
    await client.callTool({ name: 'log_weight', arguments: { weight: 70 } });
    await client.callTool({
      name: 'log_workout',
      arguments: { exercises: [{ name: 'ベンチプレス', sets: [{ reps: 10, weight: 60 }] }] },
    });

    const summary = await client.callTool({ name: 'get_today_summary', arguments: {} });
    assert.match(textOf(summary), new RegExp(TODAY));
    assert.equal((summary.structuredContent as any).totals.calories, 700);

    const workouts = await client.callTool({ name: 'get_recent_workouts', arguments: {} });
    assert.match(textOf(workouts), /ベンチプレス 60kg×10/);

    const progress = await client.callTool({ name: 'get_progress', arguments: { days: 7 } });
    const week = progress.structuredContent as Record<string, unknown>;
    assert.equal(week.averageCalories, 700);
    assert.deepEqual(week.averageMacros, { protein: 40, fat: 20, carbs: 80 });
    assert.equal(week.totalSets, 1);
    const previous = await client.callTool({ name: 'get_progress', arguments: { days: 7, endDate: '2026-08-12' } });
    const priorWeek = previous.structuredContent as Record<string, unknown>;
    assert.equal(priorWeek.daysWithMeals, 0);
    assert.equal(priorWeek.workoutDays, 0);
    await close();
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 分離

test('他人のデータは読めない・書き換えられない', async () => {
  const server = await startServer();
  try {
    const alice = await connectAs(server, 'alice');
    await alice.client.callTool({
      name: 'log_meal',
      arguments: { name: 'アリスの食事', calories: 500, protein: 30, fat: 10, carbs: 50 },
    });
    await alice.close();

    const bob = await connectAs(server, 'bob');
    const summary = await bob.client.callTool({ name: 'get_today_summary', arguments: {} });
    assert.equal((summary.structuredContent as any).totals.calories, 0, 'ボブにアリスの食事は見えない');
    assert.equal((summary.structuredContent as any).mealCount, 0);

    const workouts = await bob.client.callTool({ name: 'get_recent_workouts', arguments: {} });
    assert.match(textOf(workouts), /まだありません/);
    await bob.close();

    // アリス側は無傷
    assert.equal(server.repository.countOf('meals'), 1);
    assert.equal(server.repository.rawRows('meals')[0].userId, 'alice');
  } finally {
    await server.close();
  }
});

test('引数にuserIdを混ぜても、トークンの本人として扱われる', async () => {
  const server = await startServer();
  try {
    const bob = await connectAs(server, 'bob');
    await bob.client.callTool({
      name: 'log_meal',
      arguments: {
        userId: 'alice', // なりすましの試み
        name: 'なりすまし', calories: 100, protein: 1, fat: 1, carbs: 1,
      },
    });
    await bob.close();

    const rows = server.repository.rawRows('meals');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].userId, 'bob', 'トークンの本人として保存される');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 不正な入力

test('壊れた入力は道具のエラーとして返り、何も保存されない', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');

    // 必須項目が足りない
    const missing = await client.callTool({ name: 'log_meal', arguments: { name: 'x' } });
    assert.equal(missing.isError, true, '必須項目の不足はエラーとして返る');

    // 範囲外の値
    const outOfRange = await client.callTool({
      name: 'log_meal',
      arguments: { name: 'x', calories: 999999, protein: 1, fat: 1, carbs: 1 },
    });
    assert.equal(outOfRange.isError, true, '範囲外はエラーとして返る');

    // 未来の日付
    const future = await client.callTool({
      name: 'log_weight',
      arguments: { weight: 70, date: '2026-08-14' },
    });
    assert.equal(future.isError, true, '未来の日付はエラーとして返る');
    assert.match(textOf(future), /未来/);

    // 型が違う
    const wrongType = await client.callTool({
      name: 'log_weight',
      arguments: { weight: 'seventy' },
    });
    assert.equal(wrongType.isError, true, '型違いはエラーとして返る');

    assert.equal(server.repository.countOf('meals'), 0, '不正な入力では何も保存しない');
    assert.equal(server.repository.countOf('weights'), 0);

    // エラーのあとも接続は生きている
    const summary = await client.callTool({ name: 'get_today_summary', arguments: {} });
    assert.equal(summary.isError, undefined);
    await close();
  } finally {
    await server.close();
  }
});

test('公開していない道具は呼べない', async () => {
  const server = await startServer();
  try {
    const { client, close } = await connectAs(server, 'alice');
    for (const name of ['delete_all_data', 'update_goals', 'run_query']) {
      const result = await client.callTool({ name, arguments: {} });
      assert.equal(result.isError, true, `${name} は呼べない`);
    }
    await close();
  } finally {
    await server.close();
  }
});

test('プロキシ配下でも認可エンドポイントが落ちない', async () => {
  const server = await startServer();
  try {
    // Vercelが付ける転送ヘッダを再現する
    const response = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-For': '203.0.113.10',
        Forwarded: 'for=203.0.113.10;proto=https',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'does-not-exist',
        client_id: 'll-aHR0cHM6Ly9jaGF0Z3B0LmNvbS9jb25uZWN0b3Ivb2F1dGgvcHJvYmU',
        code_verifier: 'abcdefghijklmnopqrstuvwxyz1234567890abcd',
        redirect_uri: 'https://chatgpt.com/connector/oauth/probe',
      }).toString(),
    });

    assert.notEqual(response.status, 500, '設定不備で500になっていない');
    const body = await response.json() as any;
    assert.equal(typeof body.error, 'string', 'OAuthのエラー形式で返る');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 認可の一連

test('同意 → コード発行 → トークン交換 → MCP接続 が通る', async () => {
  const server = await startServer();
  try {
    const { verifier, challenge } = pkce();

    // 同意画面から許可する（パスワードを入れるのはここだけ）
    const consent = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        state: 'xyz', scope: 'data:read log:write',
        email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });

    assert.equal(consent.status, 303);
    const location = new URL(consent.headers.get('location')!);
    assert.equal(location.origin + location.pathname, REDIRECT);
    assert.equal(location.searchParams.get('state'), 'xyz');
    const code = location.searchParams.get('code');
    assert.equal(typeof code, 'string');

    // コードをトークンに交換する
    const tokenResponse = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: code!, client_id: CLIENT_ID,
        code_verifier: verifier, redirect_uri: REDIRECT,
      }).toString(),
    });
    assert.equal(tokenResponse.status, 200);
    const tokens = await tokenResponse.json() as any;
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(typeof tokens.access_token, 'string');

    // もらったトークンでMCPが使える
    const { client, close } = await connect(server.baseUrl, tokens.access_token);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);
    await close();
  } finally {
    await server.close();
  }
});

test('PKCEの検証子が違えばトークンを出さない', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const consent = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;

    const response = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, client_id: CLIENT_ID,
        code_verifier: 'a-completely-different-verifier-0123456789', redirect_uri: REDIRECT,
      }).toString(),
    });
    assert.notEqual(response.status, 200);
  } finally {
    await server.close();
  }
});

test('認可コードは1回しか使えない', async () => {
  const server = await startServer();
  try {
    const { verifier, challenge } = pkce();
    const consent = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;
    const exchange = () => fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, client_id: CLIENT_ID,
        code_verifier: verifier, redirect_uri: REDIRECT,
      }).toString(),
    });

    assert.equal((await exchange()).status, 200);
    assert.notEqual((await exchange()).status, 200, '2回目は通らない');
  } finally {
    await server.close();
  }
});

test('パスワードが違えば同意画面から先へ進めない', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        email: 'yuma@example.jp', password: 'wrong-password',
      }).toString(),
    });

    assert.notEqual(response.status, 302, 'リダイレクトしない');
    assert.equal(server.codes.size, 0, 'コードを発行しない');
  } finally {
    await server.close();
  }
});

test('メール未確認では連携できない', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        email: 'unverified@example.jp', password: 'correct-horse',
      }).toString(),
    });

    assert.notEqual(response.status, 302);
    assert.equal(server.codes.size, 0);
  } finally {
    await server.close();
  }
});

test('許可していない戻り先にはコードを渡さない', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: 'https://evil.example/steal',
        code_challenge: challenge, email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });

    assert.notEqual(response.status, 302);
    assert.equal(server.codes.size, 0);
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 資格情報の境目

test('ChatGPTへ渡すトークンはAppwriteのセッションと別物', async () => {
  const server = await startServer();
  try {
    const { tokens, status } = await runConsentFlow(server.baseUrl);
    assert.equal(status, 200);

    // 連携用に作られたAppwriteのセッション（サーバー側だけが持つ値）
    const mcpSession = Object.keys(server.sessions).find(key => key.startsWith('mcp-session-'));
    assert.equal(typeof mcpSession, 'string', '連携専用のセッションが作られている');

    assert.notEqual(tokens.access_token, mcpSession);
    assert.notEqual(tokens.refresh_token, mcpSession);
    for (const secret of Object.keys(server.sessions)) {
      assert.equal(tokens.access_token.includes(secret), false);
      assert.equal(tokens.refresh_token.includes(secret), false);
    }

    // 標準のOAuth応答の形をしていること
    assert.equal(tokens.token_type, 'Bearer');
    assert.equal(typeof tokens.expires_in, 'number');
    assert.equal(tokens.expires_in <= 60 * 60, true, '短命であること');
    assert.equal(tokens.scope, 'data:read log:write');
    assert.equal(tokens.access_token.length >= 32, true, '推測できない長さ');
    assert.equal(/^[A-Za-z0-9_-]+$/.test(tokens.access_token), true, '不透明な値');
  } finally {
    await server.close();
  }
});

test('生のトークンは保管庫に平文で残らない', async () => {
  const server = await startServer();
  try {
    const { accessToken, refreshToken } = await server.tokenFor('alice');

    // ハッシュを鍵にしないと引けない＝生の値では見つからない
    assert.equal(await server.tokens.get(`mcp:token:access:${accessToken}`), null);
    assert.equal(await server.tokens.get(`mcp:token:refresh:${refreshToken}`), null);

    const record = await server.tokens.get<any>(`mcp:token:access:${tokenHash(accessToken)}`);
    assert.notEqual(record, null, 'ハッシュ経由なら引ける');
    const dumped = JSON.stringify(record);
    assert.equal(dumped.includes(accessToken), false, '保存内容にトークンそのものが無い');
    assert.equal(dumped.includes('appwrite-session-alice'), false, 'Appwriteのセッションも平文では無い');
  } finally {
    await server.close();
  }
});

test('Appwriteのセッションは応答・戻り先URL・ログのどこにも出ない', async () => {
  const server = await startServer();
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  }

  try {
    const { tokens, location } = await runConsentFlow(server.baseUrl);
    const mcpSession = Object.keys(server.sessions).find(key => key.startsWith('mcp-session-'))!;

    const seen: string[] = [location, JSON.stringify(tokens)];

    const { client, close } = await connect(server.baseUrl, tokens.access_token);
    seen.push(JSON.stringify(await client.listTools()));
    seen.push(JSON.stringify(await client.callTool({
      name: 'log_meal', arguments: { name: 'たまご', calories: 80, protein: 7, fat: 5, carbs: 1 },
    })));
    seen.push(JSON.stringify(await client.callTool({ name: 'get_today_summary', arguments: {} })));
    // 失敗する呼び出しでも漏らさない
    seen.push(JSON.stringify(await client.callTool({ name: 'log_weight', arguments: { weight: 'x' } })));
    await close();

    // 期限切れ・取り消しのエラー経路も通す
    seen.push(await (await callMcp(server.baseUrl, 'not-a-real-token')).text());

    for (const payload of [...seen, ...logs]) {
      assert.equal(payload.includes(mcpSession), false, `Appwriteのセッションが出ている: ${payload.slice(0, 120)}`);
      assert.equal(payload.includes('appwrite-session-'), false, `別のセッションが出ている: ${payload.slice(0, 120)}`);
    }
  } finally {
    Object.assign(console, original);
    await server.close();
  }
});

// ---------------------------------------------------------------- 相手の固定

test('認可の時点で別の相手を求められたらコードを出さない', async () => {
  const server = await startServer();
  try {
    const { challenge } = pkce();
    const response = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        resource: 'https://someone-else.example/api/mcp',
        email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });

    assert.notEqual(response.status, 302);
    assert.equal(server.codes.size, 0, 'コードを発行しない');
  } finally {
    await server.close();
  }
});

test('交換の時点で別の相手を求められたらトークンを出さない', async () => {
  const server = await startServer();
  try {
    const { verifier, challenge } = pkce();
    const consent = await fetch(`${server.baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
      body: new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, code_challenge: challenge,
        resource: MCP_RESOURCE, email: 'yuma@example.jp', password: 'correct-horse',
      }).toString(),
    });
    const code = new URL(consent.headers.get('location')!).searchParams.get('code')!;

    const response = await fetch(`${server.baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, client_id: CLIENT_ID,
        code_verifier: verifier, redirect_uri: REDIRECT,
        resource: 'https://someone-else.example/api/mcp',
      }).toString(),
    });

    assert.notEqual(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.error, 'invalid_target');
  } finally {
    await server.close();
  }
});

test('正しい相手を明示した交換は通る', async () => {
  const server = await startServer();
  try {
    const { tokens, status } = await runConsentFlow(server.baseUrl, { resource: MCP_RESOURCE });
    assert.equal(status, 200);
    assert.equal((await callMcp(server.baseUrl, tokens.access_token)).status, 200);
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------- 更新トークン

const refreshWith = (baseUrl: string, refreshToken: string, extra: Record<string, string> = {}) =>
  fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID, ...extra,
    }).toString(),
  });

test('更新するたびにトークンが入れ替わる', async () => {
  const server = await startServer();
  try {
    const { tokens } = await runConsentFlow(server.baseUrl);
    assert.equal(typeof tokens.refresh_token, 'string');

    const response = await refreshWith(server.baseUrl, tokens.refresh_token);
    assert.equal(response.status, 200);
    const next = await response.json() as any;

    assert.notEqual(next.access_token, tokens.access_token, 'アクセストークンが変わる');
    assert.notEqual(next.refresh_token, tokens.refresh_token, '更新トークンも変わる');
    assert.equal(next.token_type, 'Bearer');

    // 新しいトークンでそのまま使える
    assert.equal((await callMcp(server.baseUrl, next.access_token)).status, 200);
  } finally {
    await server.close();
  }
});

test('使い終わった更新トークンを再び出したら連携ごと無効にする', async () => {
  const server = await startServer();
  try {
    const { tokens } = await runConsentFlow(server.baseUrl);
    const next = await (await refreshWith(server.baseUrl, tokens.refresh_token)).json() as any;
    assert.equal((await callMcp(server.baseUrl, next.access_token)).status, 200);

    // 盗まれた古い更新トークンを使おうとする
    const replay = await refreshWith(server.baseUrl, tokens.refresh_token);
    assert.notEqual(replay.status, 200);
    assert.equal((await replay.json() as any).error, 'invalid_grant');

    // 正規の側も含めて連携ごと止める（盗んだ側だけが使い続けられる状態を作らない）
    assert.equal((await callMcp(server.baseUrl, next.access_token)).status, 401);
    assert.notEqual((await refreshWith(server.baseUrl, next.refresh_token)).status, 200);

    // 連携用のセッションも片付ける（アプリのログインは残る）
    assert.equal(server.deletedSessions.length, 1);
    assert.match(server.deletedSessions[0], /^mcp-session-alice-/);
    assert.notEqual(server.sessions['appwrite-session-alice'], undefined);
  } finally {
    await server.close();
  }
});

test('存在しない更新トークンは断られる', async () => {
  const server = await startServer();
  try {
    const response = await refreshWith(server.baseUrl, 'not-a-real-refresh-token');
    assert.notEqual(response.status, 200);
    assert.equal((await response.json() as any).error, 'invalid_grant');
  } finally {
    await server.close();
  }
});

test('登録した公開クライアントに秘密は持たせない', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'probe' }),
    });
    assert.equal(response.status, 201);
    const client = await response.json() as any;

    assert.equal(client.client_secret, undefined, '公開クライアントに秘密は不要');
    assert.equal(client.token_endpoint_auth_method, 'none');
    assert.deepEqual([...client.grant_types].sort(), ['authorization_code', 'refresh_token']);
  } finally {
    await server.close();
  }
});

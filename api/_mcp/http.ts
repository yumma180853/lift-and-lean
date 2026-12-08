/**
 * MCPのHTTP入口。
 *
 * - `/api/mcp` … Streamable HTTP（サーバーレスなのでセッションを持たない形で動かす）
 * - `/oauth/*` と `/.well-known/*` … OAuth 2.1（MCP SDKの標準ルーターに任せる）
 *
 * プロトコルの細部（メタデータの形・エラー形式・PKCE検証・レート制限）は
 * SDKの実装をそのまま使い、こちらは「本人確認をどうするか」だけを与える。
 */

import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { InvalidGrantError, InvalidTargetError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

import { AppError, toErrorResponse } from '../_core/errors.js';
import { publicAppUrl } from '../_appwrite/client.js';
import { authorizationCodeStore } from './store.js';
import {
  MCP_SCOPES,
  exchangeCode,
  grantAuthorization,
  isAllowedRedirectUri,
  issuerUrl,
  mcpResourceUrl,
  protectedResourceMetadata,
  resolveMcpScopes,
  refreshTokens,
  revokeAccessToken,
  verifyAccessToken,
} from './oauth.js';
import { buildMcpServer, createServiceForSession } from './server.js';
import type { McpSession } from './server.js';
import type { LiftAndLeanService } from '../_core/service.js';
import type { OAuthDeps, VerifiedToken } from './oauth.js';
import type { IssuedTokens } from './tokens.js';
import { renderConsentPage } from './consentPage.js';

// ---------------------------------------------------------------- クライアント

/**
 * 登録済みクライアントの管理。
 *
 * 公開クライアント＋PKCEが前提なので、識別子そのものに秘密は無い。
 * 保存を持たず、**識別子に戻り先URLを埋め込む**（戻り先は許可リストで縛る）。
 * こうするとサーバーレスでも状態を持たずに済み、登録情報の取り違えも起きない。
 */
const encodeClientId = (redirectUri: string): string => `ll-${Buffer.from(redirectUri).toString('base64url')}`;

function decodeClientId(clientId: string): string | null {
  if (!clientId.startsWith('ll-')) return null;
  try {
    const uri = Buffer.from(clientId.slice(3), 'base64url').toString('utf8');
    return isAllowedRedirectUri(uri) ? uri : null;
  } catch {
    return null;
  }
}

const clientsStore: OAuthRegisteredClientsStore = {
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const redirectUri = decodeClientId(clientId);
    if (!redirectUri) return undefined;
    return {
      client_id: clientId,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: MCP_SCOPES.join(' '),
    };
  },

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    const redirectUri = client.redirect_uris?.[0];
    if (!redirectUri || !isAllowedRedirectUri(redirectUri)) {
      throw new AppError('invalid_redirect_uri', 400, '戻り先のURLが許可されていません。');
    }
    // 公開クライアントなので**秘密は持たせない**。
    // SDKが用意した client_secret はここで落とす（持たせると誤って使われる）
    const { client_secret: _secret, client_secret_expires_at: _expiry, ...metadata } = client;
    return {
      ...metadata,
      client_id: encodeClientId(redirectUri),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: MCP_SCOPES.join(' '),
    };
  },
};

/** 同意画面への直接アクセスも、認可入口と同じ戻り先・PKCE・権限に制限する。 */
function validateConsent(params: Record<string, string | undefined>): void {
  if (typeof params.client_id !== 'string' || !params.redirect_uri
    || decodeClientId(params.client_id) !== params.redirect_uri
    || typeof params.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
    throw new AppError('invalid_request', 400, 'リクエストの内容が正しくありません。ChatGPTから連携をやり直してください。');
  }
  if (params.scope !== undefined && typeof params.scope !== 'string') {
    throw new AppError('invalid_scope', 400, '許可する操作の指定が正しくありません。');
  }
  resolveMcpScopes((params.scope ?? '').split(' ').filter(Boolean));
}

function consentContentPolicy(redirectUri?: string): string {
  // Chromeはフォーム送信後の302にもform-actionを適用する。検証済みの
  // OAuth戻り先を許可しないと、ログイン成功後にChatGPTへ戻れなくなる。
  const callback = redirectUri && isAllowedRedirectUri(redirectUri) ? ` ${new URL(redirectUri).origin}` : '';
  return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${callback}; frame-ancestors 'none'; base-uri 'none'`;
}

// ---------------------------------------------------------------- provider

/**
 * 差し替え口。テストではAppwriteに繋がず、
 * 「トークンの確かめ方」と「サービスの作り方」だけを入れ替える。
 */
export interface McpAppDeps {
  personalPairing?: boolean;
  createService?: (session: McpSession) => LiftAndLeanService;
  /** 保管庫と本人確認。テストではAppwrite/KVに繋がずに差し替える */
  oauth?: OAuthDeps;
}

/** トークン応答。**ここに載るのは自分が発行した値だけ** */
const tokenResponse = (issued: IssuedTokens): OAuthTokens => ({
  access_token: issued.accessToken,
  token_type: 'Bearer',
  expires_in: issued.expiresIn,
  refresh_token: issued.refreshToken,
  scope: issued.scopes.join(' '),
});

/** 認可のエラーをOAuthの形へ。そのまま投げるとSDKが500にしてしまう */
function asOAuthError(error: unknown, fallback: string): never {
  if (error instanceof AppError) {
    if (error.code === 'invalid_target') throw new InvalidTargetError('token is not valid for the requested resource');
    if (error.status === 400 || error.status === 401) throw new InvalidGrantError(fallback);
  }
  console.error('mcp token endpoint failed:', error);
  throw new ServerError('token exchange failed');
}

const buildProvider = (deps: McpAppDeps): OAuthServerProvider => ({
  get clientsStore() { return clientsStore; },

  /** 同意画面へ送る。実際のコード発行は同意画面のPOSTで行う */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      scope: (params.scopes ?? [...MCP_SCOPES]).join(' '),
    });
    if (params.state) query.set('state', params.state);
    if (params.resource) query.set('resource', params.resource.toString());
    // Vercelのredirect(url)は307。Expressの302に依存せず明示する。
    res.redirect(302, `${publicAppUrl()}/oauth/consent?${query.toString()}`);
  },

  async challengeForAuthorizationCode(_client, authorizationCode: string): Promise<string> {
    // 失敗はOAuthのエラー形式で返す。そのまま投げるとSDKが500にしてしまい、
    // クライアントは「サーバー障害」と受け取って再認可へ進めない
    const record = await (deps.oauth?.store ?? authorizationCodeStore).peek(authorizationCode);
    if (!record) throw new InvalidGrantError('authorization code is invalid or expired');
    return record.codeChallenge;
  },

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    try {
      return tokenResponse(
        await exchangeCode(authorizationCode, codeVerifier, client.client_id, redirectUri, resource, deps.oauth),
      );
    } catch (error) {
      asOAuthError(error, 'authorization code is invalid or expired');
    }
  },

  /** 公開クライアント向けに**毎回入れ替える**。使い回しは連携ごと取り消す */
  async exchangeRefreshToken(
    _client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    try {
      return tokenResponse(await refreshTokens(refreshToken, resource, deps.oauth));
    } catch (error) {
      asOAuthError(error, 'refresh token is invalid or expired');
    }
  },

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    // 認証の失敗は OAuth の形（401 invalid_token）で返す必要がある。
    // そのまま投げると 500 になり、クライアントが再認可へ進めない
    let verified: VerifiedToken;
    try {
      verified = await verifyAccessToken(token, deps.oauth);
    } catch (error) {
      // **この文言はHTTPヘッダ（WWW-Authenticate）に載るのでASCIIだけにする。**
      // 日本語を入れるとヘッダを組み立てられずサーバーが落ちる
      const status = (error as any)?.status;
      if (status === 401 || status === 403) {
        throw new InvalidTokenError('invalid or expired access token');
      }
      console.error('mcp token verification failed:', error);
      throw new ServerError('token verification failed');
    }
    return {
      token,
      clientId: 'lift-and-lean',
      scopes: verified.scopes,
      // 発行したときに決めた相手。SDKの型どおり、MCPの資源識別子と一致していること
      resource: new URL(verified.resource),
      expiresAt: Math.floor(verified.expiresAt / 1000),
      // **appwriteSession はサーバー側だけで使う**。
      // 応答にもログにも出さない（req.auth はレスポンスに載らない）
      extra: { userId: verified.userId, appwriteSession: verified.sessionSecret },
    };
  },

  async revokeToken(_client, request): Promise<void> {
    await revokeAccessToken(request.token, deps.oauth);
  },
});

// ---------------------------------------------------------------- express

export function createMcpApp(deps: McpAppDeps = {}) {
  const provider = buildProvider(deps);
  const makeService = deps.createService ?? createServiceForSession;
  const app = express();
  app.disable('x-powered-by');
  // Vercelのプロキシ配下で動く。これが無いと、SDKのレート制限が
  // X-Forwarded-For を見つけて設定不備として例外を投げ、認可エンドポイントが500になる
  app.set('trust proxy', 1);

  // OAuthのメタデータ・authorize・token・register・revoke
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: new URL(issuerUrl()),
    baseUrl: new URL(issuerUrl()),
    resourceServerUrl: new URL(mcpResourceUrl()),
    resourceName: 'Lift & Lean',
    scopesSupported: [...MCP_SCOPES],
  }));

  // RFC 9728 の導出パス（/.well-known/oauth-protected-resource/api/mcp）は
  // 上のルーターが用意する。素のパスを見に来るクライアントにも同じ内容を返す
  app.get('/.well-known/oauth-protected-resource', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(protectedResourceMetadata());
  });

  // 同意画面（本人確認はここだけで行う。ChatGPTの会話にパスワードを出さない）
  app.use('/oauth/consent', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // no-referrer は通常のHTMLフォームPOSTの Origin も null にするため、
    // 正常な送信が下の送信元チェックで拒否される。URLのパス・クエリは
    // 送らず、送信元のオリジンだけを残す（HTTPSからHTTPへも送らない）。
    res.setHeader('Referrer-Policy', 'strict-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', consentContentPolicy());
    next();
  });
  app.get('/oauth/consent', (req: Request, res: Response) => {
    const params = req.query as Record<string, string | undefined>;
    try {
      validateConsent(params);
      res.setHeader('Content-Security-Policy', consentContentPolicy(params.redirect_uri));
    } catch (error) {
      res.status(400).send(renderConsentPage({ personalPairing: deps.personalPairing, error: toErrorResponse(error).body.error }));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderConsentPage({
      personalPairing: deps.personalPairing,
      clientId: params.client_id,
      redirectUri: params.redirect_uri,
      codeChallenge: params.code_challenge,
      state: params.state,
      scope: params.scope,
      resource: params.resource,
    }));
  });

  app.post('/oauth/consent', express.urlencoded({ extended: false, limit: '10kb' }), async (req: Request, res: Response) => {
    const body = req.body as Record<string, string | undefined>;
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (req.headers.origin && req.headers.origin !== new URL(publicAppUrl()).origin) {
        throw new AppError('invalid_origin', 403, 'ChatGPTから連携をやり直してください。');
      }
      validateConsent(body);
      res.setHeader('Content-Security-Policy', consentContentPolicy(body.redirect_uri));
      const code = await grantAuthorization({
        clientId: body.client_id ?? '',
        redirectUri: body.redirect_uri ?? '',
        codeChallenge: body.code_challenge ?? '',
        scopes: (body.scope ?? '').split(' ').filter(Boolean),
        resource: body.resource,
        email: body.email ?? '',
        password: body.password ?? '',
      }, deps.oauth);
      const target = new URL(body.redirect_uri!);
      target.searchParams.set('code', code);
      if (body.state) target.searchParams.set('state', body.state);
      // POSTのメール・パスワードをChatGPTへ再送しない。Vercelが付ける
      // redirect(url)の既定値307を避け、303で必ず本文のないGETへ切り替える。
      res.redirect(303, target.toString());
    } catch (error) {
      const { status, body: payload } = toErrorResponse(error);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(status).send(renderConsentPage({
        personalPairing: deps.personalPairing,
        clientId: body.client_id,
        redirectUri: body.redirect_uri,
        codeChallenge: body.code_challenge,
        state: body.state,
        scope: body.scope,
        resource: body.resource,
        error: payload.error,
      }));
    }
  });

  // MCP本体。サーバーレスなので接続をまたぐセッションは持たない
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(mcpResourceUrl()));
  const requireAuth = requireBearerAuth({ verifier: provider, resourceMetadataUrl });

  // ChatGPTは連携前にツール定義を取得する。公開するのは説明・入力形式だけ。
  // 呼び出し、未知のメソッド、バッチ、提示された無効トークンは認証を必須にする。
  const isPublicDiscovery = (body: unknown): boolean => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const method = (body as { method?: unknown }).method;
    return typeof method === 'string'
      && ['initialize', 'notifications/initialized', 'tools/list', 'ping'].includes(method);
  };
  const authenticateMcpRequest = (req: Request, res: Response, next: NextFunction) => {
    if (req.headers.authorization === undefined && isPublicDiscovery(req.body)) { next(); return; }
    requireAuth(req, res, next);
  };

  app.post('/api/mcp', express.json({ limit: '1mb' }), authenticateMcpRequest, async (req: Request, res: Response) => {
    const auth = req.auth;

    // **Appwriteのセッションはトークンからサーバー側で解決する**。
    // 受け取ったBearer値をそのまま下流へ渡すこと（素通し）はしない
    const session = auth ? {
      userId: String(auth.extra?.userId ?? ''),
      sessionSecret: String(auth.extra?.appwriteSession ?? ''),
    } : null;
    if (session && (!session.userId || !session.sessionSecret)) { res.status(401).end(); return; }
    const server = buildMcpServer(() => {
      if (!session) throw new AppError('unauthenticated', 401, 'ログインが必要です。');
      return { service: makeService(session), userId: session.userId };
    }, auth?.scopes ?? [], deps.personalPairing);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // ステートレス
      enableJsonResponse: true,
    });

    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req as any, res, req.body);
    } catch (error) {
      console.error('mcp transport error:', error);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });

  // ステートレスなのでサーバー起点の通知は返さない
  app.get('/api/mcp', requireAuth, (_req: Request, res: Response) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  });
  app.delete('/api/mcp', requireAuth, (_req: Request, res: Response) => res.status(204).end());

  return app;
}

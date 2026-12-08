import { createHash, randomBytes } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import { AuthError } from '../api/_core/errors';
import type { AuthorizationCodeRecord, AuthorizationCodeStore, RecordStore } from '../api/_mcp/store';
import { AUTH_CODE_TTL_SECONDS } from '../api/_mcp/store';
import { canonicalResource, mcpResourceUrl } from '../api/_mcp/oauth';

export const personalOwner = {userId:'personal-v1', name:'自分', emailVerified:true};
const keyHash = (value: string) => createHash('sha256').update(value).digest('hex');
const newSecret = () => randomBytes(24).toString('base64url');
const sessionSeconds = 90 * 86400;

export function personalAccount(db: D1Database) {
  async function read<T>(key: string, take = false): Promise<T | null> {
    const statement = take
      ? 'DELETE FROM private_state WHERE key=? AND expires>unixepoch() RETURNING value'
      : 'SELECT value FROM private_state WHERE key=? AND expires>unixepoch()';
    const row = await db.prepare(statement).bind(keyHash(key)).first<{value:string}>();
    return row ? JSON.parse(row.value) as T : null;
  }
  const tokens: RecordStore = {
    get: read,
    async put(key, value, seconds) {
      await db.prepare('INSERT OR REPLACE INTO private_state(key,value,expires) VALUES(?,?,unixepoch()+?)')
        .bind(keyHash(key), JSON.stringify(value), seconds).run();
    },
    async del(key) { await db.prepare('DELETE FROM private_state WHERE key=?').bind(keyHash(key)).run(); },
  };
  const store: AuthorizationCodeStore = {
    save: (code, record) => tokens.put('oauth:' + code, record, AUTH_CODE_TTL_SECONDS),
    peek: code => read<AuthorizationCodeRecord>('oauth:' + code),
    take: code => read<AuthorizationCodeRecord>('oauth:' + code, true),
  };
  async function link(code: string, purpose: 'browser' | 'chatgpt') {
    if (typeof code !== 'string' || code.length > 100 || !await read('pair:' + purpose + ':' + code.trim(), true))
      throw new AuthError('接続コードを確認してください。コードは発行から10分間、1回だけ使えます。');
    const sessionSecret = newSecret();
    await tokens.put('session:' + sessionSecret, true, sessionSeconds);
    return { sessionSecret, ...personalOwner };
  }
  async function resolveUser(secret?: string) {
    if (!secret || !await read('session:' + secret)) throw new AuthError();
    return personalOwner;
  }
  return {
    tokens, store, link, resolveUser, sessionSeconds,
    async hasActiveChatGPTGrant(): Promise<boolean> {
      // A grant row outlives its last refresh token. Revocation removes the grant
      // but can leave token rows, so neither kind of row suffices on its own.
      const now = Date.now();
      const row = await db.prepare(`
        SELECT 1 FROM private_state AS grant_row
        WHERE grant_row.expires > unixepoch()
          AND json_extract(grant_row.value, '$.userId') = ?1
          AND json_extract(grant_row.value, '$.resource') = ?2
          AND json_type(grant_row.value, '$.currentRefreshHash') = 'text'
          AND json_extract(grant_row.value, '$.createdAt') > ?3
          AND EXISTS (
            SELECT 1 FROM private_state AS token_row
            WHERE token_row.expires > unixepoch()
              AND json_extract(token_row.value, '$.grantId') = json_extract(grant_row.value, '$.grantId')
              AND json_extract(token_row.value, '$.userId') = ?1
              AND json_extract(token_row.value, '$.resource') = ?2
              AND json_extract(token_row.value, '$.expiresAt') > ?4
              AND json_extract(token_row.value, '$.used') IS NOT 1
          )
        LIMIT 1
      `).bind(personalOwner.userId, canonicalResource(mcpResourceUrl()), now - sessionSeconds * 1000, now).first();
      return row !== null;
    },
    deleteSession: (secret: string) => tokens.del('session:' + secret),
    async newChatGPTCode() {
      const code = newSecret();
      await tokens.put('pair:chatgpt:' + code, true, 600);
      return code;
    },
  };
}

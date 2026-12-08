import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { personalAccount, personalOwner } from '../../cloudflare/account';
import { issueGrant, revokeByToken, rotateRefreshToken } from '../../api/_mcp/tokens';
import { mcpResourceUrl } from '../../api/_mcp/oauth';

test('個人版のChatGPTリンクは本人に有効なMCP連携がある場合だけチャットへ進める', async (t) => {
  // The public MCP resource is served through the stable Vercel URL. The Worker
  // also has its own hostname, which is not the resource used when issuing grants.
  const originalUrl = process.env.APP_PUBLIC_URL;
  process.env.APP_PUBLIC_URL = 'https://lift-and-lean.vercel.app';
  t.after(() => {
    if (originalUrl === undefined) delete process.env.APP_PUBLIC_URL;
    else process.env.APP_PUBLIC_URL = originalUrl;
  });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules:true, script:'export default {}', d1Databases:['DB'], cf:false }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = await readFile(new URL('../../cloudflare/migrations/0001_personal.sql',import.meta.url),'utf8');
  await db.exec(schema.replace(/\n/g,' '));
  const account = personalAccount(db);
  const input = { userId:personalOwner.userId, resource:mcpResourceUrl(), scopes:['data:read','log:write'], appwriteSession:'fixture' };
  await issueGrant({...input,userId:'other'},account.tokens);
  await issueGrant({...input,resource:'https://other.example/api/mcp'},account.tokens);
  assert.equal(await account.hasActiveChatGPTGrant(), false);

  // No new registration marker is needed for grants issued before this route.
  const issued = await issueGrant(input,account.tokens);
  assert.equal(await account.hasActiveChatGPTGrant(), true);
  const rotated = await rotateRefreshToken(issued.refreshToken,account.tokens);
  assert.equal(await account.hasActiveChatGPTGrant(), true);
  await revokeByToken(rotated.accessToken,account.tokens);
  assert.equal(await account.hasActiveChatGPTGrant(), false);

  await issueGrant(input,account.tokens);
  await db.prepare(`UPDATE private_state SET expires=unixepoch()-1 WHERE json_type(value,'$.expiresAt') IS NOT NULL`).run();
  assert.equal(await account.hasActiveChatGPTGrant(), false, 'a surviving grant past token expiry is inactive');
  await issueGrant(input,account.tokens);
  await db.prepare(`UPDATE private_state SET value=json_set(value,'$.expiresAt',0) WHERE json_type(value,'$.expiresAt') IS NOT NULL`).run();
  assert.equal(await account.hasActiveChatGPTGrant(), false, 'the token expiry inside the row is enforced as well');
  await issueGrant(input,account.tokens);
  await db.prepare(`UPDATE private_state SET value=json_set(value,'$.createdAt',0) WHERE json_type(value,'$.currentRefreshHash') = 'text'`).run();
  assert.equal(await account.hasActiveChatGPTGrant(), false, 'rotated tokens cannot outlive the personal session');
});

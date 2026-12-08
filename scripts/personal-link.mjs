// The secret is displayed only on the owner's Mac; Wrangler receives its digest.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scope = process.argv[2];
if (!['--remote','--local'].includes(scope) || process.argv.length !== 3) {
  throw new Error('Use npm run personal:link -- --remote (or --local).');
}
const code = randomBytes(24).toString('base64url');
const key = createHash('sha256').update('pair:browser:' + code).digest('hex');
const sql = "INSERT INTO private_state(key,value,expires) VALUES('" + key + "','true',unixepoch()+600)";
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url));
execFileSync(process.execPath,[wrangler,'d1','execute','DB',scope,'--command',sql],{stdio:['ignore','ignore','inherit']});
console.log('Lift & Leanの端末用コード（10分間有効）\n' + code);

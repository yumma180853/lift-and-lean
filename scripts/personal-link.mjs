// Only the digest is passed to Wrangler. QR mode sends the code to a local window over stdin.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [scope, option, address] = process.argv.slice(2);
const showQR = option === '--qr';
if (!['--remote','--local'].includes(scope) || process.argv.length !== (showQR ? 5 : 3)) {
  throw new Error('Use npm run personal:link -- --remote [--qr https://<worker-host>] (or --local).');
}
let pairingUrl;
if (showQR) {
  if (process.platform !== 'darwin') throw new Error('QRをMacに表示するにはmacOSが必要です。');
  const base = new URL(address);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
      base.pathname !== '/' || base.port || !/^lift-and-lean-personal\.[a-z0-9-]+\.workers\.dev$/.test(base.hostname) ||
      scope !== '--remote') {
    throw new Error('QRには本番の個人版WorkerのHTTPSオリジンを指定してください。');
  }
  pairingUrl = new URL('/personal/link',base);
}
const code = randomBytes(24).toString('base64url');
const key = createHash('sha256').update('pair:browser:' + code).digest('hex');
const sql = "INSERT INTO private_state(key,value,expires) VALUES('" + key + "','true',unixepoch()+600)";
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url));
execFileSync(process.execPath,[wrangler,'d1','execute','DB',scope,'--command',sql],{stdio:['ignore','ignore','inherit']});
if (pairingUrl) {
  pairingUrl.hash = 'pair=' + code;
  const viewer = fileURLToPath(new URL('./personal-qr.swift',import.meta.url));
  execFileSync('/usr/bin/swift',[viewer],{input:Buffer.from(pairingUrl.href),stdio:['pipe','ignore','inherit']});
} else {
  console.log('Lift & Leanの端末用コード（10分間有効）\n' + code);
}

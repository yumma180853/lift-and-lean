import { personalChatGPTChatUrl, personalChatGPTLaunchPath as openChatGPTPath, personalChatGPTUrl } from '../src/personalChatGPT';
import { createHash } from 'node:crypto';
import { env } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import { createServer } from 'node:http';
import express from 'express';
import { personalAccount, personalOwner } from './account';
import { PersonalRepository } from './repository';
import { LiftAndLeanService } from '../api/_core/service';
import { AppError, AuthError, toErrorResponse } from '../api/_core/errors';
import { createMcpApp } from '../api/_mcp/http';
import { createV1Router } from '../api/_v1/router';
import { parseCommandWithLLM } from '../api/_v1/commandParser';
import { handleAiRequest, handleReminderRequest, reminderPaths } from '../api/server';
import { openAiTranscriber } from '../api/_v1/transcribe';

const cookieName = '__Host-ll_personal';
function cookieValue(cookie = '') {
  return cookie.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}
function secureCookie(value, maxAge) {
  return cookieName + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + maxAge;
}

const account = personalAccount(env.DB);
const createService = () => new LiftAndLeanService({repository: new PersonalRepository(env.DB)});
const noPassword = async () => { throw new AppError('personal_pairing', 400, '端末の接続にはLift & Leanの接続コードを使ってください。'); };
const v1 = createV1Router({
  auth: {resolveUser:account.resolveUser, logOut:account.deleteSession, signUp:noPassword, logIn:noPassword,
    completeEmailVerification:noPassword, sendEmailVerification:noPassword, requestPasswordRecovery:noPassword, completePasswordRecovery:noPassword},
  createService, readCookie:req => cookieValue(req.headers.cookie),
  setSessionCookie:() => { throw new Error('Use the personal pairing endpoint'); }, clearSessionCookie:res => res.setHeader('Set-Cookie',secureCookie('',0)),
  parseCommand:parseCommandWithLLM, transcribe:openAiTranscriber,
});
const reminders = {
  async get(key) {
    if (key === 'weight:last-recorded-date') {
      const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(new Date());
      const rows = await new PersonalRepository(env.DB).listRows('weights',personalOwner.userId,{equals:{date:day},limit:1});
      if (rows.length) return day;
    }
    return env.DB.prepare('SELECT value FROM reminder_settings WHERE key=?').bind(key).first('value');
  },
  set:(key,value) => env.DB.prepare('INSERT OR REPLACE INTO reminder_settings(key,value) VALUES(?,?)').bind(key,value).run(),
  del:key => env.DB.prepare('DELETE FROM reminder_settings WHERE key=?').bind(key).run(),
};
function startHttpServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, _res, next) => {
    // Cloudflare supplies this header at the edge. Node's emulated socket has no address.
    Object.defineProperty(req, 'ip', {value:req.headers['cf-connecting-ip'] ?? '127.0.0.1'});
    next();
  });
  app.post([...aiPaths], express.json({limit:'10mb'}), (req,res,next) => {
    req.url = req.path;
    handleAiRequest(req,res).catch(next);
  });
  app.all([...reminderPaths], express.json({limit:'32kb'}), (req,res,next) => {
    req.url = req.path;
    handleReminderRequest(req,res,reminders).catch(next);
  });
  app.use('/api/v1', express.json({limit:'12mb'}));
  app.use(async (req,res,next) => {
    try { if (!await v1(req,res)) next(); } catch (error) { next(error); }
  });
  app.use(createMcpApp({createService, personalPairing:true, oauth:{
    store:account.store, tokens:account.tokens, authenticate:(_email,code) => account.link(code,'chatgpt'),
    resolveSession:account.resolveUser, deleteSession:account.deleteSession,
  }}));
  createServer(app).listen(8080);
}
let started = false;
function dispatch(request) {
  if (!started) { startHttpServer(); started = true; }
  return handleAsNodeRequest(8080, request);
}

const bodyParserHeaders = {
  'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Referrer-Policy':'strict-origin',
  'Content-Security-Policy':"default-src 'none'; img-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
// WebKit keeps the URL fragment on-device. Clear it before the user confirms pairing.
const readPairingFragment = `const params = new URLSearchParams(location.hash.slice(1));
if (params.has('pair')) {
  const code = params.get('pair');
  history.replaceState(null, '', location.pathname);
  if (/^[A-Za-z0-9_-]{32}$/.test(code)) {
    document.querySelector('input[name="code"]').value = code;
    document.getElementById('pair-help').textContent = 'このiPhoneを自分の記録につなぎます。下のボタンをタップしてください。';
  }
}`;
const pairingScriptHash = createHash('sha256').update(readPairingFragment).digest('base64');
function page(content, status = 200, pairing = false) {
  const headers = new Headers(bodyParserHeaders);
  if (pairing) headers.set('Content-Security-Policy', bodyParserHeaders['Content-Security-Policy'] + "; script-src 'sha256-" + pairingScriptHash + "'");

  return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#000000"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black"><link rel="manifest" href="/manifest.json"><link rel="apple-touch-icon" href="/icon.png"><title>Lift &amp; Lean</title><style>.edge{position:fixed;inset:0 0 auto;height:env(safe-area-inset-top,0px);background:#000;pointer-events:none;z-index:1}:root{color-scheme:dark;background:#000;color:#eee;font:16px system-ui}main{max-width:28rem;margin:auto;padding:max(3rem,env(safe-area-inset-top)) 1rem}input,button{box-sizing:border-box;display:block;padding:12px;width:100%;margin:.7rem 0;font:inherit}button{background:#a3e635;border:0;border-radius:.6rem;color:#111}a{color:#a3e635}code{overflow-wrap:anywhere;user-select:all}</style><div class="edge" aria-hidden="true"></div><main>${content}</main>${pairing ? '<script>' + readPairingFragment + '</script>' : ''}</html>`,{status,headers});
}
function loginPage(message = '', continueToChatGPT = false) {
  const linkAction = continueToChatGPT ? '/personal/link?next=chatgpt' : '/personal/link';
  return page('<h1>Lift &amp; Lean</h1><p id="pair-help">この端末を自分の記録につなぐには、Macで発行した端末用コードを入力します。</p>' + message + '<form method="post" action="'+linkAction+'"><label>端末用コード<input type="password" name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="64" required></label><button>この端末を接続</button></form>',message ? 401 : 200,true);
}
const mcpPath = /^\/(?:api\/mcp|\.well-known\/oauth-[^?]*|oauth\/[^?]*|authorize|token|register|revoke)\/?$/;
const aiPaths = new Set(['/api/estimate-meal','/api/analyze-meal','/api/chat-trainer','/api/suggest-goals']);

export default {
  async fetch(request) {
    const {pathname,origin,searchParams} = new URL(request.url);
    const mutation = !['GET','HEAD','OPTIONS'].includes(request.method);
    if (!mcpPath.test(pathname) && mutation && request.headers.get('Origin') !== origin) return new Response('送信元を確認してください。',{status:403});
    try {
      if (pathname === '/personal/link' && request.method === 'GET') return loginPage('',searchParams.get('next') === 'chatgpt');
      if (pathname === '/personal/link' && request.method === 'POST') {
        const code = (await request.formData()).get('code');
        const continueToChatGPT = searchParams.get('next') === 'chatgpt';
        try {
          const {sessionSecret} = await account.link(code,'browser');
          return new Response(null,{status:303,headers:{Location:continueToChatGPT ? openChatGPTPath : '/', 'Set-Cookie':secureCookie(sessionSecret,account.sessionSeconds), 'Cache-Control':'no-store'}});
        } catch (error) {
          if (error instanceof AuthError) return loginPage('<p>コードに誤りがあるか、有効期限が切れました。</p>',continueToChatGPT);
          throw error;
        }
      }
      if (mcpPath.test(pathname) || pathname.startsWith('/api/v1/')) {
        return await dispatch(request);
      }
      if (pathname === '/privacy') return env.ASSETS.fetch(new Request(new URL('/privacy.html',origin),request));
      if (['/privacy.html','/manifest.json','/icon.png','/sw.js'].includes(pathname) || pathname.startsWith('/assets/')) return env.ASSETS.fetch(request);
      try { await account.resolveUser(cookieValue(request.headers.get('Cookie') ?? '')); }
      catch (error) {
        if (!(error instanceof AuthError)) throw error;
        return pathname.startsWith('/api/') ? Response.json({error:'端末の接続が必要です。'},{status:401}) : loginPage('',pathname === openChatGPTPath);
      }
      if (pathname === openChatGPTPath && ['GET','HEAD'].includes(request.method)) {
        const connected = await account.hasActiveChatGPTGrant();
        const url = connected ? personalChatGPTChatUrl : personalChatGPTUrl;
        const headers = {'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer',Vary:'Cookie, Accept'};
        if (request.method === 'GET' && request.headers.get('Accept') === 'application/json') {
          return Response.json({url},{headers});
        }
        return new Response(null,{status:302,headers:{...headers,Location:url}});
      }
      if (pathname === '/personal/chatgpt-code' && request.method === 'POST') {
        const code = await account.newChatGPTCode();
        return page('<h1>ChatGPTの接続コード</h1><p>長押ししてコピーし、ChatGPTの「連携を許可する」画面に貼り付けてください。10分間有効です。</p><code>'+code+'</code><p><a href="'+personalChatGPTUrl+'">ChatGPTでLift &amp; Leanを開く</a></p><p><a href="/chatgpt">使い方・例文に戻る</a></p>');
      }
      if (aiPaths.has(pathname) && request.method === 'POST') {
        if (!env.OPENAI_API_KEY) return Response.json({error:'写真解析などのAI機能にはサーバーの設定が必要です。ChatGPTからの記録は利用できます。'},{status:503});
        return await dispatch(request);
      }
      if (reminderPaths.has(pathname) && pathname !== '/api/cron-morning-reminder') {
        return await dispatch(request);
      }
      if (pathname.startsWith('/api/') || pathname.startsWith('/personal/')) return new Response(null,{status:404});
      const asset = await env.ASSETS.fetch(request);
      const result = new Response(asset.body,asset);
      result.headers.set('Cache-Control','private, no-store');
      return result;
    } catch (error) {
      const {status,body} = toErrorResponse(error);
      return Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
    }
  },
  async scheduled(event) {
    if (event.cron === '0 22 * * *') {
      if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
      const req = {url:'/api/cron-morning-reminder',method:'GET',headers:{authorization:'Bearer '+(env.CRON_SECRET ?? '')}};
      const res = {status(n) {this.statusCode=n; return this;}, json() {}};
      await handleReminderRequest(req,res,reminders);
      if (res.statusCode >= 400) throw new Error('Scheduled reminder failed');
    } else {
      await env.DB.prepare('DELETE FROM private_state WHERE expires <= unixepoch()').run();
    }
  },
};

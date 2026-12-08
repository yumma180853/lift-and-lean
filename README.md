<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/b42ecc2a-a73e-423f-b714-94bec3700a72

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## 個人版（Cloudflare Workers / D1）

個人版の記録は専用の D1 に保存する。以前の Appwrite と端末のデータを読み込まないよう、新しい Worker のオリジンでホームを開く。スマホと ChatGPT の初回接続には、それぞれ別の使い切りコードを使う。

- 開発環境は `npm ci`、`npm run build:personal`、`npx wrangler d1 migrations apply DB --local`、`npm run dev:personal -- --port 8787 --var APP_PUBLIC_URL:http://localhost:8787` の順で起動する。
- 初回は別のターミナルで `npm run personal:link -- --local` を実行し、端末のフォームにコードを入力する。発行済みのコードは10分で失効する。
- 本番は専用の D1 をバインドして `npm run deploy:personal`、`npx wrangler d1 migrations apply DB --remote` を行う。DBのIDはWranglerが作成・割り当てたものを使用する。アプリ内の画像・音声・AI提案を使う場合は Worker secret に OPENAI_API_KEY、通知には VAPID_PUBLIC_KEY と VAPID_PRIVATE_KEY を設定する。ChatGPTのMCP記録・集計にこれらの鍵は不要。
- 本番端末のコードは `npm run personal:link -- --remote` で発行する。スマホでホームを開き、初回だけ入力する。その後「使い方・例文 → 接続コードを表示」で ChatGPT 用コードを取得し、ChatGPT の連携画面に入力する。
- 既存の ChatGPT アプリを継続利用する場合、Worker の本番動作確認後、Vercel の `/api/mcp`、`/.well-known/oauth-*`、`/oauth/*`、`/authorize`、`/token`、`/register`、`/revoke` を同じパスの Worker へ外部 rewrite する。APP_PUBLIC_URL は登録済みの公開オリジンを維持する。旧ホームと `/chatgpt` には新ホームへのリダイレクトを設定する。旧端末の送信待ちデータを引き継がないため、旧 `/api/v1` は転送しない。

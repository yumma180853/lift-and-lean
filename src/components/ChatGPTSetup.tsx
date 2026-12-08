import { personalEdition } from '../personalEdition';
import { useState } from 'react';
import { ArrowLeft, ArrowUpRight, MessageCircle } from 'lucide-react';

import { personalChatGPTUrl } from '../personalChatGPT';
import { useChatGPTLaunch } from '../useChatGPTLaunch';

export function ChatGPTSetup() {
  const chatGPTHref = useChatGPTLaunch();
  const [notice, setNotice] = useState('');
  const examples = personalEdition ? [
    ['記録', '今日のベンチプレスは60kgを8回、3セット。記録して'],
    ['前回の記録', '前回の筋トレでやった種目と、重量・回数を見せて'],
    ['振り返り', '直近7日とその前の7日で、筋トレの日数とセット数を比べて'],
  ] : [
    ['食事', '昼に牛丼を並盛りで食べた。栄養は推定で記録して'],
    ['筋トレ', '今日のベンチプレスは60kgを8回3セット。記録して'],
    ['体重', '今朝の体重は68.4kg。今日の記録に入れて'],
    ['振り返り', '直近7日とその前の7日で、体重・平均タンパク質・筋トレ日数を比べて'],
  ];
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('コピーしました。ChatGPTに貼り付けて、自分の内容に書き換えてください。');
    } catch {
      setNotice('例文を長押ししてコピーしてください。');
    }
  }

  return (
    <main className="min-h-dvh bg-zinc-950 px-5 py-8 text-zinc-100" style={{ paddingTop: 'max(2rem, calc(var(--ll-status-height) + 0.75rem))' }}>
      <div className="mx-auto max-w-lg space-y-6 pb-10">
        <a href="/" className="inline-flex min-h-11 items-center gap-2 text-sm text-zinc-400"><ArrowLeft size={16} /> ホーム</a>
        <header className="space-y-3">
          <h1 className="flex items-center gap-2 text-2xl font-black"><MessageCircle className="text-lime-400" />ChatGPTで記録・分析</h1>
          <p className="text-sm leading-6 text-zinc-300">ChatGPTで「Lift &amp; Lean」を選ぶと、{personalEdition ? '筋トレの種目・重量・回数を記録したり、前回のセットを確認したりできます。' : '食事・体重・筋トレを会話から記録できます。'}</p>
          <a href={chatGPTHref} className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-lime-400 font-bold text-zinc-950">ChatGPTでLift &amp; Leanを開く <ArrowUpRight size={17} /></a>
        </header>
        {personalEdition && <form method="post" action="/personal/chatgpt-code"><button className="ll-card w-full p-3 text-lime-400">接続コードを表示</button></form>}
        <section className="ll-card space-y-3 p-4">
          <h2 className="font-bold">ChatGPTに送る例文</h2>
          {examples.map(([label, text]) => (
            <button key={label} type="button" onClick={() => void copy(text)} aria-label={label + 'の例文をコピー'} className="ll-inset block w-full p-3 text-left">
              <span className="flex justify-between text-xs font-bold text-lime-400">{label}<span className="text-zinc-400">コピー</span></span>
              <span className="mt-1 block text-sm leading-6">{text}</span>
            </button>
          ))}
          <p role="status" className="text-xs text-zinc-400">{notice}</p>
        </section>
        <details className="ll-card p-4 text-sm">
          <summary className="cursor-pointer font-bold">初回の接続・記録が見えないとき</summary>
          {personalEdition && <a className="inline-flex min-h-11 items-center text-lime-400 underline" href={personalChatGPTUrl}>プラグインの接続画面を開く</a>}
          <ol className="mt-3 list-decimal space-y-2 pl-5 leading-6 text-zinc-300">
            <li>{personalEdition ? 'このページで接続コードを発行してコピーします。' : 'アプリの「設定 → クラウド同期」でログインし、メールアドレスを確認します。'}</li>
            <li>上のボタンから「接続」を選び、{personalEdition ? '接続コードを入力して連携を許可します。' : '同じLift & Leanアカウントで読み取りと記録を許可します。'}</li>
            <li>チャットでLift &amp; Leanを選び、「{personalEdition ? '直近の筋トレを見せて' : '今日の記録を見せて'}」と送ると接続を確認できます。</li>
          </ol>
          <p className="mt-4 text-xs text-zinc-400">読み取った記録はChatGPTに送られます。{!personalEdition && '同日の体重を入れ直すと上書きされます。'}連携はChatGPTのアプリ設定で解除できます。</p>
          <a href="/privacy" className="mt-3 inline-block text-lime-400 underline">プライバシーポリシー</a>
        </details>
      </div>
    </main>
  );
}

import { useEffect, useState } from 'react';
import { personalEdition } from './personalEdition';
import { personalChatGPTChatUrl, personalChatGPTLaunchPath, personalChatGPTUrl } from './personalChatGPT';

export function useChatGPTLaunch() {
  const [href, setHref] = useState(personalEdition ? personalChatGPTLaunchPath : personalChatGPTUrl);
  useEffect(() => {
    if (!personalEdition) return;
    let pending: AbortController | undefined;
    async function refresh() {
      pending?.abort();
      const request = new AbortController();
      pending = request;
      // Until the check completes, the same-origin link resolves at tap time.
      setHref(personalChatGPTLaunchPath);
      try {
        const response = await fetch(personalChatGPTLaunchPath, {
          headers: { Accept: 'application/json' }, cache: 'no-store', signal: request.signal,
        });
        if (!response.ok) return;
        const { url } = await response.json();
        if (!request.signal.aborted && (url === personalChatGPTChatUrl || url === personalChatGPTUrl)) setHref(url);
      } catch {
        // The fallback link can retry or prompt for device pairing.
      }
    }
    function resume() {
      if (document.visibilityState === 'visible') void refresh();
    }
    void refresh();
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      pending?.abort();
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);
  return href;
}

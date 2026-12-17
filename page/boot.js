(() => {
  const DEFAULT_PORT = 3491;
  const messages = {
    en: {
      title: 'Model Lab Pro',
      connecting: 'Connecting to Model Lab Pro…',
      remote:
        'Upgrade Magpie to a version supporting remote plugin services, or forward the plugin port over SSH.',
      invalidPort: 'Invalid Model Lab Pro service port.',
      failed: 'Could not connect',
      fallback: 'If the page does not open, copy this address into a browser on this computer:',
    },
    'zh-Hans': {
      title: '模型实验室 Pro',
      connecting: '正在连接模型实验室 Pro 服务…',
      remote: '请升级支持远程插件服务的 Magpie，或通过 SSH 将服务端口转发到本机。',
      invalidPort: '模型实验室 Pro 服务端口无效。',
      failed: '连接失败',
      fallback: '如果页面未自动打开，请将此地址复制到本机浏览器：',
    },
    'zh-Hant': {
      title: '模型實驗室 Pro',
      connecting: '正在連線至模型實驗室 Pro 服務…',
      remote: '請升級支援遠端外掛服務的 Magpie，或透過 SSH 將服務連接埠轉送至本機。',
      invalidPort: '模型實驗室 Pro 服務連接埠無效。',
      failed: '連線失敗',
      fallback: '如果頁面未自動開啟，請將此網址複製到本機瀏覽器：',
    },
    ja: {
      title: 'モデルラボ Pro',
      connecting: 'モデルラボ Pro サービスに接続中…',
      remote:
        'リモートプラグインサービス対応の Magpie に更新するか、SSH でサービスポートを転送してください。',
      invalidPort: 'モデルラボ Pro のポートが無効です。',
      failed: '接続できませんでした',
      fallback: 'ページが開かない場合は、このアドレスを本機のブラウザーにコピーしてください：',
    },
    de: {
      title: 'Modell-Labor Pro',
      connecting: 'Verbindung zum Modell-Labor Pro-Dienst wird hergestellt…',
      remote:
        'Aktualisieren Sie Magpie für entfernte Plugin-Dienste oder leiten Sie den Port per SSH weiter.',
      invalidPort: 'Ungültiger Dienstport für Modell-Labor Pro.',
      failed: 'Verbindung fehlgeschlagen',
      fallback: 'Falls sich die Seite nicht öffnet, öffnen Sie diese Adresse im Browser:',
    },
  };

  let text = messages.en;
  const statusEl = document.getElementById('status');
  const titleEl = document.getElementById('title');

  function followLanguage(theme) {
    const raw = String(theme?.lang || 'en').toLowerCase().replaceAll('_', '-');
    const parts = raw.split('-');
    const key =
      parts[0] === 'zh'
        ? parts.includes('hant') ||
          (!parts.includes('hans') && parts.some((p) => p === 'tw' || p === 'hk' || p === 'mo'))
          ? 'zh-Hant'
          : 'zh-Hans'
        : parts[0];
    text = messages[key] || messages.en;
    document.documentElement.lang = messages[key] ? key : 'en';
    document.title = text.title;
    if (titleEl) titleEl.textContent = text.title;
    if (statusEl) statusEl.textContent = text.connecting;
  }

  function ensureTrailingSlash(rawUrl) {
    const url = new URL(rawUrl, location.href);
    if (!url.pathname.endsWith('/')) {
      url.pathname = `${url.pathname}/`;
    }
    return url;
  }

  return (async () => {
    let pendingAction = null;
    window.magpie?.onAction?.((action) => {
      pendingAction = action;
    });

    const theme = await window.magpie?.ready;
    followLanguage(theme);
    window.magpie?.onTheme?.(followLanguage);

    const config = (await window.magpie?.options?.get?.()) || {};
    const port = Number(config.port ?? DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(text.invalidPort);
    }

    let service = window.magpie?.service;
    let localFallback = '';
    if (!service) {
      const host = String(location.hostname || '')
        .toLowerCase()
        .replace(/^\[|\]$/g, '');
      const isLocal =
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host === '::1' ||
        /^127\./.test(host);
      if (!isLocal) {
        if (statusEl) statusEl.textContent = text.remote;
        return;
      }
      service = `http://127.0.0.1:${port}/`;
      localFallback = service;
    }

    const target = ensureTrailingSlash(service);
    target.searchParams.set('uiOrigin', target.origin);
    if (theme) {
      target.searchParams.set('theme', theme.dark ? 'dark' : 'light');
      if (theme.lang) target.searchParams.set('lang', theme.lang);
    }

    const providerCtx = pendingAction?.provider || window.magpie?.context?.provider;
    if (providerCtx?.id) {
      target.searchParams.set('provider', providerCtx.id);
    }
    if (pendingAction?.id === 'model-lab-fingerprint') {
      target.searchParams.set('tab', 'fingerprint');
    }

    window.magpie?.onAction?.((action) => {
      if (action?.provider?.id) {
        target.searchParams.set('provider', action.provider.id);
      }
      if (action?.id === 'model-lab-fingerprint') {
        target.searchParams.set('tab', 'fingerprint');
      }
      location.replace(target.href);
    });

    if (localFallback) {
      const field = document.getElementById('service-url');
      const box = document.getElementById('fallback');
      if (field) {
        field.value = localFallback;
        field.onclick = () => field.select();
      }
      setTimeout(() => {
        if (statusEl) statusEl.textContent = text.fallback;
        if (box) box.hidden = false;
      }, 2500);
      // Small settle delay on desktop cold-start so shared Bun host finishes binding before navigation
      await new Promise((r) => setTimeout(r, 150));
    }

    location.replace(target.href);
  })().catch((err) => {
    if (statusEl) statusEl.textContent = `${text.failed}: ${String(err?.message || err)}`;
  });
})();

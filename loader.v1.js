/*!
 * loader.v1.js — Webサイト設置型チャットボット ローダー（protocol v1）
 *
 * 役割: 右下の起動ボタン・外枠・開閉・GAS iframe・埋め込み確認の通信。
 * このファイルは公開される。秘密情報を置かないこと。
 * GAS_DEPLOYMENT_URL / GAS_UI_ORIGIN はURLを隠してもアクセス制御にならない公開値。
 */
(function () {
  'use strict';

  // ===== 導入時に置換する公開設定 =====
  var CONFIG = {
    // GAS Webアプリの公開URL（/exec）。/dev は使用しない。
    GAS_DEPLOYMENT_URL: 'https://script.google.com/macros/s/AKfycbwz7t9e2gW1gLAJUG4OnEhWkiTHqKc68jQDLNI_-MoIc7NdNMLH7evOozfST-zUyxTfLg/exec',
    // 実機で確認した、GAS実行フレームの正確なオリジン（google.com 配下の全体許可はしない）。
    GAS_UI_ORIGIN: 'https://n-wlsizfktqs53224f72qpvd7wrlnnswnt5dcqrcy-0lu-script.googleusercontent.com',
    UI_PROTOCOL_VERSION: 1,
    Z_INDEX: 2147483000,
    HANDSHAKE_TIMEOUT_MS: 15000
  };
  // ====================================

  if (window.__dmChatbotLoaderV1) { return; } // 多重読み込み防止

  function fail(msg) {
    if (window.console && console.error) { console.error('[chatbot-loader] ' + msg); }
  }

  if (window.top !== window.self) { fail('トップレベルのページでのみ動作します。'); return; }
  if (location.protocol !== 'https:') { fail('HTTPSページでのみ動作します。'); return; }
  if (/YOUR_/.test(CONFIG.GAS_DEPLOYMENT_URL) || /YOUR_/.test(CONFIG.GAS_UI_ORIGIN)) { fail('GAS_DEPLOYMENT_URL / GAS_UI_ORIGIN が未設定です。'); return; }
  if (!/^https:\/\/script\.google\.com\/(?:a\/macros\/[^\/?#]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/.test(CONFIG.GAS_DEPLOYMENT_URL)) { fail('GAS_DEPLOYMENT_URL は /exec のURLを指定してください。'); return; }
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(CONFIG.GAS_UI_ORIGIN)) { fail('GAS_UI_ORIGIN の形式が不正です。'); return; }

  var scriptEl = document.currentScript;
  var z = CONFIG.Z_INDEX;
  if (scriptEl && scriptEl.getAttribute('data-z-index') && /^\d{1,10}$/.test(scriptEl.getAttribute('data-z-index'))) {
    z = Number(scriptEl.getAttribute('data-z-index'));
  }

  window.__dmChatbotLoaderV1 = true;

  function randomHex(bytes) {
    var a = new Uint8Array(bytes);
    window.crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
  }

  function init() {
    var host = document.createElement('div');
    host.setAttribute('data-dm-chatbot', 'v1');
    host.style.cssText = 'all:initial;position:fixed;right:0;bottom:0;width:0;height:0;z-index:' + z + ';';
    var root = host.attachShadow({ mode: 'closed' });

    root.innerHTML =
      '<style>' +
      ':host{all:initial}' +
      '*{box-sizing:border-box;font-family:"Hiragino Sans","Noto Sans JP",Meiryo,sans-serif}' +
      '.launcher{position:fixed;right:24px;bottom:24px;width:56px;height:56px;border-radius:50%;border:0;padding:0;cursor:pointer;background:#213545;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center}' +
      '.launcher:focus-visible,.retry:focus-visible{outline:3px solid #2563eb;outline-offset:3px}' +
      '.launcher svg{width:28px;height:28px;fill:currentColor}' +
      '.panel{position:fixed;right:24px;bottom:92px;width:360px;max-width:calc(100vw - 24px);height:520px;max-height:calc(100vh - 104px);background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.3);overflow:hidden;display:flex;flex-direction:column}' +
      '.panel[hidden]{display:none}' +
      '.panel iframe{border:0;width:100%;height:100%;flex:1 1 auto;background:#fff}' +
      '.note{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;color:#1f2937;background:#fff;font-size:15px;line-height:1.6}' +
      '.note[hidden]{display:none}' +
      '.retry{min-height:44px;padding:8px 20px;border:1px solid #213545;border-radius:22px;background:#fff;color:#213545;font-size:15px;font-weight:600;cursor:pointer}' +
      '@media (max-width:480px){' +
      '.launcher{right:12px;bottom:calc(12px + env(safe-area-inset-bottom))}' +
      '.panel{left:12px;right:12px;width:auto;max-width:none;bottom:calc(80px + env(safe-area-inset-bottom));max-height:calc(100vh - 92px - env(safe-area-inset-bottom))}' +
      '}' +
      '@supports (height:100dvh){.panel{max-height:calc(100dvh - 104px)}@media (max-width:480px){.panel{max-height:calc(100dvh - 92px - env(safe-area-inset-bottom))}}}' +
      '</style>' +
      '<div class="panel" id="panel" role="dialog" aria-label="チャット" hidden>' +
      '<div class="note" id="connecting" role="status">接続中です…</div>' +
      '<div class="note" id="failed" hidden><p id="failedText"></p><button type="button" class="retry" id="retry">再試行</button></div>' +
      '</div>' +
      '<button type="button" class="launcher" id="launcher" aria-label="チャットを開く" aria-expanded="false" aria-controls="panel">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg>' +
      '</button>';

    var panel = root.getElementById('panel');
    var launcher = root.getElementById('launcher');
    var connecting = root.getElementById('connecting');
    var failed = root.getElementById('failed');
    var failedText = root.getElementById('failedText');
    var retryBtn = root.getElementById('retry');

    var isOpen = false;
    var iframe = null;
    var channelId = null;
    var lockedSource = null;
    var ready = false;
    var handshakeTimer = null;

    function showConnecting() { connecting.hidden = false; failed.hidden = true; }
    function showFailed(text) {
      connecting.hidden = true; failed.hidden = false;
      failedText.textContent = text;
      if (isOpen) { retryBtn.focus(); }
    }

    function buildIframeUrl() {
      var sep = CONFIG.GAS_DEPLOYMENT_URL.indexOf('?') === -1 ? '?' : '&';
      return CONFIG.GAS_DEPLOYMENT_URL + sep +
        'channelId=' + encodeURIComponent(channelId) +
        '&parentOrigin=' + encodeURIComponent(location.origin) +
        '&pv=' + encodeURIComponent(String(CONFIG.UI_PROTOCOL_VERSION));
    }

    function teardownIframe() {
      clearTimeout(handshakeTimer);
      if (iframe && iframe.parentNode) { iframe.parentNode.removeChild(iframe); }
      iframe = null; lockedSource = null; ready = false; channelId = null;
    }

    function createIframe() {
      teardownIframe();
      showConnecting();
      channelId = randomHex(16); // 128bit。公開値であり秘密ではない
      iframe = document.createElement('iframe');
      iframe.title = 'チャット';
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.src = buildIframeUrl();
      panel.appendChild(iframe);
      handshakeTimer = setTimeout(function () {
        if (!ready) {
          teardownIframe();
          showFailed('接続できませんでした。時間をおいて再試行してください。');
        }
      }, CONFIG.HANDSHAKE_TIMEOUT_MS);
    }

    function focusChat() {
      if (!iframe) { return; }
      iframe.focus();
      if (ready && lockedSource) {
        try { lockedSource.postMessage({ type: 'FOCUS', channelId: channelId, protocolVersion: CONFIG.UI_PROTOCOL_VERSION }, CONFIG.GAS_UI_ORIGIN); } catch (e) { /* noop */ }
      }
    }

    function open() {
      if (isOpen) { return; }
      isOpen = true;
      panel.hidden = false;
      launcher.setAttribute('aria-expanded', 'true');
      launcher.setAttribute('aria-label', 'チャットを閉じる');
      updateLayout();
      if (!iframe && failed.hidden) { createIframe(); } // 初回クリック時のみ読み込む
      focusChat();
    }

    function close() {
      if (!isOpen) { return; }
      isOpen = false;
      panel.hidden = true; // iframeは破棄しない
      launcher.setAttribute('aria-expanded', 'false');
      launcher.setAttribute('aria-label', 'チャットを開く');
      launcher.focus();
    }

    launcher.addEventListener('click', function () { if (isOpen) { close(); } else { open(); } });
    retryBtn.addEventListener('click', function () { createIframe(); });
    document.addEventListener('keydown', function (ev) {
      if (isOpen && ev.key === 'Escape') { close(); }
    }, true);

    // 埋め込み確認: origin / source / channelId / 型 をすべて確認する
    window.addEventListener('message', function (ev) {
      if (!iframe || ev.origin !== CONFIG.GAS_UI_ORIGIN) { return; }
      var d = ev.data;
      if (!d || typeof d !== 'object' || d.channelId !== channelId || typeof d.type !== 'string') { return; }
      if (d.type === 'WIDGET_READY') {
        if (d.protocolVersion !== CONFIG.UI_PROTOCOL_VERSION) {
          teardownIframe();
          showFailed('バージョンが一致しないため利用できません。');
          return;
        }
        if (lockedSource === null) { lockedSource = ev.source; } else if (ev.source !== lockedSource) { return; }
        try {
          lockedSource.postMessage({
            type: 'INIT', channelId: channelId, protocolVersion: CONFIG.UI_PROTOCOL_VERSION, pagePath: location.pathname
          }, CONFIG.GAS_UI_ORIGIN);
        } catch (e) { return; }
        if (!ready) {
          ready = true;
          clearTimeout(handshakeTimer);
          connecting.hidden = true;
          if (typeof d.themeColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(d.themeColor)) {
            launcher.style.background = d.themeColor;
          }
          if (isOpen) { focusChat(); }
        }
      } else if (d.type === 'CLOSE_REQUEST' && ready && ev.source === lockedSource) {
        close();
      }
    });

    // 仮想キーボード表示時も入力欄を操作できるよう、visualViewport に合わせる
    function updateLayout() {
      var vv = window.visualViewport;
      if (!vv || !isOpen) { return; }
      var kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      panel.style.bottom = kb > 0 ? (kb + 12) + 'px' : '';
      panel.style.maxHeight = kb > 0 ? Math.max(200, vv.height - 24) + 'px' : '';
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateLayout);
      window.visualViewport.addEventListener('scroll', updateLayout);
    }

    document.body.appendChild(host);
  }

  if (document.body) { init(); } else { document.addEventListener('DOMContentLoaded', init); }
})();

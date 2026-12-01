/**
 * WebApp.gs
 * 公開エントリポイント。匿名 google.script.run から呼べるのは
 * doGet / startConversation / submitAnswer のみ。それ以外は末尾アンダースコア。
 * doPost は実装しない。
 */

const WIDGET_UI_PROTOCOL_VERSION_ = 1;

function toSafeInlineJson_(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderBlockedPage_(message) {
  const safe = String(message).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
  return HtmlService.createHtmlOutput(
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
      '<body style="font-family:sans-serif;padding:16px;color:#1f2937"><p>' +
      safe +
      '</p></body></html>'
  )
    .setTitle('チャット')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function buildPublicConfig_(channelId, parentOrigin) {
  const cfg = {
    protocolVersion: WIDGET_UI_PROTOCOL_VERSION_,
    channelId: channelId,
    parentOrigin: parentOrigin,
    maintenance: true,
    maintenanceMessage: ERROR_DEFS_.MAINTENANCE.message,
    title: 'チャット',
    themeColor: '#213545',
    privacyNotice: '',
    privacyUrl: '',
    startButtonLabel: 'チャットを開始'
  };
  try {
    const config = getRuntimeConfig_();
    const ss = getSpreadsheet_(config);
    const ops = readOpsState_(ss);
    const version = ops.values.ACTIVE_VERSION;
    const flow = version ? loadPublishedFlow_(ss, version) : null;
    if (flow) {
      cfg.title = flow.settings.BOT_TITLE;
      cfg.themeColor = flow.settings.THEME_COLOR;
      cfg.maintenanceMessage = flow.settings.MAINTENANCE_MESSAGE;
      cfg.privacyNotice = flow.settings.PRIVACY_NOTICE;
      cfg.privacyUrl = flow.settings.PRIVACY_URL;
      cfg.startButtonLabel = flow.settings.START_BUTTON_LABEL;
      cfg.maintenance = isDisabledOps_(ops.values);
    }
  } catch (e) {
    cfg.maintenance = true;
  }
  return cfg;
}

/** 公開UIの殻を返す。秘密情報・履歴・フロー全量は返さない。 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  const config = getRuntimeConfig_();
  const parentOrigin = normalizeHttpsOrigin_(String(params.parentOrigin || ''));
  const channelId = String(params.channelId || '');
  if (
    !parentOrigin ||
    config.allowedOrigins.indexOf(parentOrigin) === -1 ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(channelId) ||
    String(params.pv || '') !== String(WIDGET_UI_PROTOCOL_VERSION_)
  ) {
    return renderBlockedPage_('このページは直接表示できません。');
  }
  const tpl = HtmlService.createTemplateFromFile('Widget');
  tpl.configJson = toSafeInlineJson_(buildPublicConfig_(channelId, parentOrigin));
  return tpl
    .evaluate()
    .setTitle('チャット')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function startConversation(request) {
  try {
    return handleStartConversation_(request);
  } catch (err) {
    console.error(JSON.stringify({ code: 'INTERNAL_ERROR', name: String(err && err.name) }));
    return errorResponse_('INTERNAL_ERROR');
  }
}

function submitAnswer(request) {
  try {
    return handleSubmitAnswer_(request);
  } catch (err) {
    console.error(JSON.stringify({ code: 'INTERNAL_ERROR', name: String(err && err.name) }));
    return errorResponse_('INTERNAL_ERROR');
  }
}

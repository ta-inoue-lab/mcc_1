/**
 * Session.gs
 * トークン、要求の検証、会話開始・回答送信の処理、再送判定。
 * すべて末尾アンダースコアの内部関数（匿名 google.script.run から呼べない）。
 * 公開関数は WebApp.gs の startConversation / submitAnswer のみ。
 */

const PROTOCOL_VERSION_ = 1;
const TOKEN_SCHEMA_VERSION_ = 1;
const LOCK_WAIT_MS_ = 3000;
const UUID_RE_ = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CONTROL_CHAR_RE_ = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MAX_TOKEN_LENGTH_ = 1024;

const ERROR_DEFS_ = {
  BAD_REQUEST: { message: 'リクエストの形式が正しくありません。', retryable: false },
  VALIDATION_ERROR: { message: '入力内容を確認してください。', retryable: false },
  EMBED_NOT_ALLOWED: { message: 'このサイトではチャットを利用できません。', retryable: false },
  UNAUTHORIZED: { message: '接続が無効になりました。最初からやり直してください。', retryable: false },
  SESSION_EXPIRED: { message: '会話の有効期限が切れました。最初からやり直してください。', retryable: false },
  STATE_CONFLICT: { message: '会話の状態が更新されています。最初からやり直してください。', retryable: false },
  REQUEST_CONFLICT: { message: '同じ操作IDで異なる内容が送信されました。最初からやり直してください。', retryable: false },
  RATE_LIMITED: { message: '少し時間をおいてから再送してください。', retryable: true, retryAfterMs: 1000 },
  BUSY: { message: '混み合っています。少し待ってから再送してください。', retryable: true, retryAfterMs: 2000 },
  MAINTENANCE: { message: '現在チャットの受付を停止しています。', retryable: false },
  FLOW_LIMIT: { message: '会話を進められません。管理者にお問い合わせください。', retryable: false },
  INTERNAL_ERROR: { message: '一時的なエラーが発生しました。もう一度お試しください。', retryable: true, retryAfterMs: 5000 }
};

function errorResponse_(code, overrides) {
  const def = ERROR_DEFS_[code] || ERROR_DEFS_.INTERNAL_ERROR;
  const err = {
    code: ERROR_DEFS_[code] ? code : 'INTERNAL_ERROR',
    message: def.message,
    retryable: def.retryable
  };
  if (def.retryAfterMs !== undefined) {
    err.retryAfterMs = def.retryAfterMs;
  }
  if (overrides) {
    Object.keys(overrides).forEach(function (k) {
      if (overrides[k] === undefined) {
        delete err[k];
      } else {
        err[k] = overrides[k];
      }
    });
  }
  return { ok: false, error: err };
}

function logResult_(code, requestId, startMs) {
  // エラーコード・requestId・処理時間のみ記録する（トークン・本文・個人情報は出力しない）
  console.log(JSON.stringify({
    code: code,
    requestId: typeof requestId === 'string' && UUID_RE_.test(requestId) ? requestId : '',
    ms: Date.now() - startMs
  }));
}

function finish_(response, requestId, startMs) {
  logResult_(response.ok ? 'OK' : response.error.code, requestId, startMs);
  return response;
}

// ---------- 時刻 ----------

function isoSeconds_(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function cellToIso_(v) {
  if (v instanceof Date) {
    return isoSeconds_(v.getTime());
  }
  return normalizeText_(v);
}

function isoToSec_(iso) {
  const ms = Date.parse(iso);
  if (isNaN(ms)) {
    return null;
  }
  return Math.floor(ms / 1000);
}

// ---------- base64url / HMAC ----------

function base64UrlEncodeBytes_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function base64UrlEncodeString_(str) {
  return Utilities.base64EncodeWebSafe(str, Utilities.Charset.UTF_8).replace(/=+$/, '');
}

function base64UrlDecodeToString_(b64) {
  let padded = b64;
  while (padded.length % 4 !== 0) {
    padded += '=';
  }
  const bytes = Utilities.base64DecodeWebSafe(padded);
  return Utilities.newBlob(bytes).getDataAsString('UTF-8');
}

function hmacBase64Url_(message, secret) {
  const sig = Utilities.computeHmacSha256Signature(message, secret);
  return base64UrlEncodeBytes_(sig);
}

function constantTimeEquals_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ---------- トークン ----------

function buildSessionToken_(conversationId, issuedAtSec, expiresAtSec, keyId, secret) {
  const payload = {
    schemaVersion: TOKEN_SCHEMA_VERSION_,
    conversationId: conversationId,
    issuedAt: issuedAtSec,
    expiresAt: expiresAtSec,
    keyId: keyId
  };
  const encoded = base64UrlEncodeString_(canonicalJsonStringify_(payload));
  return encoded + '.' + hmacBase64Url_(encoded, secret);
}

/**
 * @return {{status:'OK'|'EXPIRED'|'INVALID', payload?:Object}}
 * 存在しない会話と不正署名は呼び出し側で同一応答(UNAUTHORIZED)にする。
 */
function verifySessionToken_(token, nowMs) {
  const invalid = { status: 'INVALID' };
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH_) {
    return invalid;
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
    return invalid;
  }
  let payloadStr;
  let payload;
  try {
    payloadStr = base64UrlDecodeToString_(parts[0]);
    payload = JSON.parse(payloadStr);
  } catch (e) {
    return invalid;
  }
  if (!isPlainObject_(payload) || canonicalJsonStringify_(payload) !== payloadStr) {
    return invalid;
  }
  if (
    !hasExactKeys_(payload, ['schemaVersion', 'conversationId', 'issuedAt', 'expiresAt', 'keyId']) ||
    payload.schemaVersion !== TOKEN_SCHEMA_VERSION_ ||
    typeof payload.conversationId !== 'string' ||
    !/^conv_[0-9a-f]{24}$/.test(payload.conversationId) ||
    !Number.isInteger(payload.issuedAt) ||
    !Number.isInteger(payload.expiresAt) ||
    typeof payload.keyId !== 'string'
  ) {
    return invalid;
  }
  const secret = getSigningSecretForKeyId_(payload.keyId);
  if (!secret) {
    return invalid;
  }
  const expectedSig = hmacBase64Url_(parts[0], secret);
  if (!constantTimeEquals_(expectedSig, parts[1])) {
    return invalid;
  }
  if (Math.floor(nowMs / 1000) >= payload.expiresAt) {
    return { status: 'EXPIRED', payload: payload };
  }
  return { status: 'OK', payload: payload };
}

function generateConversationId_(secret, nowMs) {
  const seed = Utilities.getUuid() + ':' + nowMs + ':' + Utilities.getUuid();
  const digest = Utilities.computeHmacSha256Signature(seed, secret);
  return 'conv_' + bytesToHex_(digest).slice(0, 24);
}

// ---------- 要求検証 ----------

function hasExactKeys_(obj, keys) {
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) {
    return false;
  }
  for (let i = 0; i < keys.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(obj, keys[i])) {
      return false;
    }
  }
  return true;
}

function requestBytes_(req) {
  try {
    return utf8ByteLength_(JSON.stringify(req));
  } catch (e) {
    return Infinity;
  }
}

function validateStartRequest_(req, allowedOrigins) {
  if (!isPlainObject_(req) || requestBytes_(req) > MAX_REQUEST_BYTES_) {
    return { ok: false, response: errorResponse_('BAD_REQUEST') };
  }
  if (!hasExactKeys_(req, ['protocolVersion', 'requestId', 'siteOrigin', 'pagePath', 'noticeAccepted'])) {
    return { ok: false, response: errorResponse_('BAD_REQUEST') };
  }
  if (req.protocolVersion !== PROTOCOL_VERSION_ || req.noticeAccepted !== true) {
    return { ok: false, response: errorResponse_('BAD_REQUEST') };
  }
  if (typeof req.requestId !== 'string' || !UUID_RE_.test(req.requestId)) {
    return { ok: false, response: errorResponse_('BAD_REQUEST') };
  }
  const origin = normalizeHttpsOrigin_(req.siteOrigin);
  if (!origin || allowedOrigins.indexOf(origin) === -1) {
    return { ok: false, response: errorResponse_('EMBED_NOT_ALLOWED') };
  }
  const pagePath = sanitizePagePath_(req.pagePath);
  if (pagePath === null) {
    return { ok: false, response: errorResponse_('BAD_REQUEST') };
  }
  const normalized = {
    protocolVersion: PROTOCOL_VERSION_,
    requestId: req.requestId.toLowerCase(),
    siteOrigin: origin,
    pagePath: pagePath,
    noticeAccepted: true
  };
  return { ok: true, normalized: normalized, hash: sha256Hex_(canonicalJsonStringify_(normalized)) };
}

function validateSubmitRequest_(req) {
  const bad = { ok: false, response: errorResponse_('BAD_REQUEST') };
  if (!isPlainObject_(req) || requestBytes_(req) > MAX_REQUEST_BYTES_) {
    return bad;
  }
  if (!hasExactKeys_(req, ['protocolVersion', 'sessionToken', 'requestId', 'expectedStateVersion', 'answer'])) {
    return bad;
  }
  if (req.protocolVersion !== PROTOCOL_VERSION_) {
    return bad;
  }
  if (typeof req.sessionToken !== 'string' || req.sessionToken.length === 0 || req.sessionToken.length > MAX_TOKEN_LENGTH_) {
    return bad;
  }
  if (typeof req.requestId !== 'string' || !UUID_RE_.test(req.requestId)) {
    return bad;
  }
  if (typeof req.expectedStateVersion !== 'number' || !Number.isInteger(req.expectedStateVersion) || req.expectedStateVersion < 1) {
    return bad;
  }
  const ans = req.answer;
  if (!isPlainObject_(ans) || typeof ans.kind !== 'string') {
    return bad;
  }
  let answer;
  if (ans.kind === 'choice') {
    if (!hasExactKeys_(ans, ['kind', 'choiceId']) || typeof ans.choiceId !== 'string' || !/^[1-4]$/.test(ans.choiceId)) {
      return bad;
    }
    answer = { kind: 'choice', choiceId: ans.choiceId };
  } else if (ans.kind === 'input') {
    if (hasExactKeys_(ans, ['kind', 'text']) && typeof ans.text === 'string') {
      answer = { kind: 'input', text: normalizeText_(ans.text) };
    } else if (hasExactKeys_(ans, ['kind', 'skip']) && ans.skip === true) {
      answer = { kind: 'input', skip: true };
    } else {
      return bad;
    }
  } else {
    return bad;
  }
  return {
    ok: true,
    sessionToken: req.sessionToken,
    requestId: req.requestId.toLowerCase(),
    expectedStateVersion: req.expectedStateVersion,
    answer: answer
  };
}

// ---------- 共通 ----------

function isDisabledOps_(opsValues) {
  return String(opsValues.DISABLED || '').trim().toUpperCase() === 'TRUE';
}

function buildResponseData_(conversationId, stateVersion, exec) {
  return {
    conversationId: conversationId,
    stateVersion: stateVersion,
    status: exec.status,
    messages: exec.messages,
    interaction: exec.interaction
  };
}

function buildCounterUpdates_(counters, addStart, addSubmit) {
  return {
    COUNTER_DATE: counters.counterDate,
    DAILY_STARTS: counters.dailyStarts + (addStart ? 1 : 0),
    DAILY_SUBMITS: counters.dailySubmits + (addSubmit ? 1 : 0),
    START_MINUTE: counters.startMinute,
    MINUTE_STARTS: counters.minuteStarts + (addStart ? 1 : 0)
  };
}

function maintenanceResponse_(ss, opsValues) {
  let msg = null;
  try {
    const version = opsValues && opsValues.ACTIVE_VERSION;
    if (version) {
      const flow = loadPublishedFlow_(ss, version);
      if (flow && flow.settings && flow.settings.MAINTENANCE_MESSAGE) {
        msg = flow.settings.MAINTENANCE_MESSAGE;
      }
    }
  } catch (e) {
    msg = null;
  }
  return errorResponse_('MAINTENANCE', msg ? { message: msg } : null);
}

// ---------- 会話開始 ----------

function handleStartConversation_(request) {
  const t0 = Date.now();
  const config = getRuntimeConfig_();
  const v = validateStartRequest_(request, config.allowedOrigins);
  const reqIdForLog = isPlainObject_(request) ? request.requestId : '';
  if (!v.ok) {
    return finish_(v.response, reqIdForLog, t0);
  }
  const requestId = v.normalized.requestId;
  const secret = getSigningSecretForKeyId_(config.sessionKeyId);
  if (!secret) {
    return finish_(errorResponse_('INTERNAL_ERROR'), requestId, t0);
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS_)) {
    return finish_(errorResponse_('BUSY'), requestId, t0);
  }
  try {
    const ss = getSpreadsheet_(config);
    const nowMs = Date.now();
    const ops = readOpsState_(ss);

    // 同一requestIdの再送: 受付停止・上限より前に確定済みの結果を返す（期限は延長しない）
    const existing = findSessionByStartRequestId_(ss, requestId);
    if (existing) {
      const d = existing.data;
      if (normalizeText_(d.start_request_hash) !== v.hash) {
        return finish_(errorResponse_('REQUEST_CONFLICT'), requestId, t0);
      }
      const expiresIso = cellToIso_(d.expires_at);
      const createdIso = cellToIso_(d.created_at);
      const expSec = isoToSec_(expiresIso);
      const issSec = isoToSec_(createdIso);
      if (expSec === null || issSec === null) {
        return finish_(errorResponse_('INTERNAL_ERROR'), requestId, t0);
      }
      if (Math.floor(nowMs / 1000) >= expSec) {
        return finish_(errorResponse_('SESSION_EXPIRED'), requestId, t0);
      }
      const keyId = normalizeText_(d.token_key_id);
      const sec = getSigningSecretForKeyId_(keyId);
      if (!sec) {
        return finish_(errorResponse_('INTERNAL_ERROR'), requestId, t0);
      }
      let data;
      try {
        data = JSON.parse(String(d.start_response_json));
      } catch (e) {
        return finish_(errorResponse_('INTERNAL_ERROR'), requestId, t0);
      }
      data.sessionToken = buildSessionToken_(normalizeText_(d.conversation_id), issSec, expSec, keyId, sec);
      data.expiresAt = expiresIso;
      return finish_({ ok: true, data: data }, requestId, t0);
    }

    if (isDisabledOps_(ops.values) || !ops.values.ACTIVE_VERSION) {
      return finish_(maintenanceResponse_(ss, ops.values), requestId, t0);
    }
    const counters = buildEffectiveCounters_(ops.values, nowMs);
    if (counters.dailyStarts >= config.maxDailyStarts) {
      return finish_(
        errorResponse_('RATE_LIMITED', { message: '本日の受付上限に達しました。時間をおいて再度お試しください。', retryable: false, retryAfterMs: undefined }),
        requestId,
        t0
      );
    }
    if (counters.minuteStarts >= config.maxStartsPerMinute) {
      return finish_(errorResponse_('RATE_LIMITED', { retryAfterMs: 60000 - (nowMs % 60000) + 500 }), requestId, t0);
    }

    const flow = loadPublishedFlow_(ss, ops.values.ACTIVE_VERSION);
    if (!flow) {
      return finish_(maintenanceResponse_(ss, ops.values), requestId, t0);
    }

    const conversationId = generateConversationId_(secret, nowMs);
    const createdIso = isoSeconds_(nowMs);
    const expiresMs = nowMs + config.sessionTtlSeconds * 1000;
    const expiresIso = isoSeconds_(expiresMs);
    const issSec = isoToSec_(createdIso);
    const expSec = isoToSec_(expiresIso);

    const exec = executeFlowSegment_(flow, flow.settings.START_NODE_ID, null, conversationId, 1, requestId, createdIso);
    if (!exec.ok) {
      return finish_(errorResponse_(exec.code === 'FLOW_LIMIT' ? 'FLOW_LIMIT' : 'INTERNAL_ERROR'), requestId, t0);
    }
    const data = buildResponseData_(conversationId, 1, exec);
    const dataJson = JSON.stringify(data);
    if (utf8ByteLength_(dataJson) > MAX_RESPONSE_BYTES_) {
      return finish_(errorResponse_('FLOW_LIMIT'), requestId, t0);
    }
    if (getHistoryDataRowCount_(ss) + exec.historyEvents.length > config.maxHistoryRows) {
      return finish_(maintenanceResponse_(ss, ops.values), requestId, t0);
    }

    const sessionData = {
      conversation_id: conversationId,
      start_request_id: requestId,
      start_request_hash: v.hash,
      flow_version: flow._version,
      status: exec.status,
      current_node_id: exec.currentNodeId,
      state_version: 1,
      created_at: createdIso,
      updated_at: createdIso,
      expires_at: expiresIso,
      token_key_id: config.sessionKeyId,
      site_origin_claimed: v.normalized.siteOrigin,
      page_path_claimed: v.normalized.pagePath,
      answers_json: '{}',
      submission_count: 0,
      last_request_id: '',
      last_request_hash: '',
      last_response_json: dataJson,
      start_response_json: dataJson,
      last_accepted_at: ''
    };
    commitStartBatch_(ss, sessionData, exec.historyEvents, ops, buildCounterUpdates_(counters, true, false));

    const out = JSON.parse(dataJson);
    out.sessionToken = buildSessionToken_(conversationId, issSec, expSec, config.sessionKeyId, secret);
    out.expiresAt = expiresIso;
    return finish_({ ok: true, data: out }, requestId, t0);
  } finally {
    lock.releaseLock();
  }
}

// ---------- 回答送信 ----------

function applyAnswerToNode_(node, answer) {
  if (node.type === 'choice') {
    if (answer.kind !== 'choice') {
      return { ok: false, response: errorResponse_('BAD_REQUEST') };
    }
    let picked = null;
    for (let i = 0; i < node.choices.length; i++) {
      if (node.choices[i].id === answer.choiceId) {
        picked = node.choices[i];
        break;
      }
    }
    if (!picked) {
      return { ok: false, response: errorResponse_('VALIDATION_ERROR', { message: '選択肢が正しくありません。' }) };
    }
    return {
      ok: true,
      nextId: picked.nextId,
      saveValue: picked.label,
      visitorEvent: {
        eventType: 'choice_selected',
        nodeId: node.nodeId,
        choiceId: picked.id,
        saveKey: node.saveKey || '',
        text: picked.label
      }
    };
  }
  if (node.type === 'input') {
    if (answer.kind !== 'input') {
      return { ok: false, response: errorResponse_('BAD_REQUEST') };
    }
    let text = '';
    if (answer.skip === true) {
      if (node.required) {
        return { ok: false, response: errorResponse_('VALIDATION_ERROR', { message: 'この項目は入力が必要です。' }) };
      }
    } else {
      text = normalizeText_(answer.text);
    }
    if (text === '' && node.required) {
      return { ok: false, response: errorResponse_('VALIDATION_ERROR', { message: 'この項目は入力が必要です。' }) };
    }
    if (CONTROL_CHAR_RE_.test(text)) {
      return { ok: false, response: errorResponse_('VALIDATION_ERROR', { message: '使用できない文字が含まれています。' }) };
    }
    if (codePointLength_(text) > node.maxLength) {
      return {
        ok: false,
        response: errorResponse_('VALIDATION_ERROR', { message: node.maxLength + '文字以内で入力してください。' })
      };
    }
    if (text !== '' && node.inputType === 'email' && !isValidEmail_(text)) {
      return { ok: false, response: errorResponse_('VALIDATION_ERROR', { message: 'メールアドレスの形式が正しくありません。' }) };
    }
    return {
      ok: true,
      nextId: node.nextId,
      saveValue: text,
      visitorEvent: {
        eventType: 'text_submitted',
        nodeId: node.nodeId,
        choiceId: '',
        saveKey: node.saveKey || '',
        text: text
      }
    };
  }
  return { ok: false, corrupt: true };
}

function sessionRowToStrings_(d) {
  return {
    conversation_id: normalizeText_(d.conversation_id),
    start_request_id: normalizeText_(d.start_request_id),
    start_request_hash: normalizeText_(d.start_request_hash),
    flow_version: normalizeText_(d.flow_version),
    status: normalizeText_(d.status),
    current_node_id: normalizeText_(d.current_node_id),
    state_version: Number(d.state_version),
    created_at: cellToIso_(d.created_at),
    updated_at: cellToIso_(d.updated_at),
    expires_at: cellToIso_(d.expires_at),
    token_key_id: normalizeText_(d.token_key_id),
    site_origin_claimed: normalizeText_(d.site_origin_claimed),
    page_path_claimed: String(d.page_path_claimed === null || d.page_path_claimed === undefined ? '' : d.page_path_claimed),
    answers_json: String(d.answers_json === null || d.answers_json === undefined ? '' : d.answers_json),
    submission_count: Number(d.submission_count) || 0,
    last_request_id: normalizeText_(d.last_request_id),
    last_request_hash: normalizeText_(d.last_request_hash),
    last_response_json: String(d.last_response_json === null || d.last_response_json === undefined ? '' : d.last_response_json),
    start_response_json: String(d.start_response_json === null || d.start_response_json === undefined ? '' : d.start_response_json),
    last_accepted_at: cellToIso_(d.last_accepted_at)
  };
}

function handleSubmitAnswer_(request) {
  const t0 = Date.now();
  const reqIdForLog = isPlainObject_(request) ? request.requestId : '';
  const v = validateSubmitRequest_(request);
  if (!v.ok) {
    return finish_(v.response, reqIdForLog, t0);
  }
  const requestId = v.requestId;
  const config = getRuntimeConfig_();

  const tokenRes = verifySessionToken_(v.sessionToken, Date.now());
  if (tokenRes.status === 'INVALID') {
    return finish_(errorResponse_('UNAUTHORIZED'), requestId, t0);
  }
  if (tokenRes.status === 'EXPIRED') {
    return finish_(errorResponse_('SESSION_EXPIRED'), requestId, t0);
  }
  const payload = tokenRes.payload;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS_)) {
    return finish_(errorResponse_('BUSY'), requestId, t0);
  }
  try {
    const ss = getSpreadsheet_(config);
    const nowMs = Date.now();
    const found = findSessionByConversationId_(ss, payload.conversationId);
    if (!found) {
      return finish_(errorResponse_('UNAUTHORIZED'), requestId, t0);
    }
    const d = sessionRowToStrings_(found.data);
    if (
      d.conversation_id !== payload.conversationId ||
      d.token_key_id !== payload.keyId ||
      isoToSec_(d.created_at) !== payload.issuedAt ||
      isoToSec_(d.expires_at) !== payload.expiresAt
    ) {
      return finish_(errorResponse_('UNAUTHORIZED'), requestId, t0);
    }
    if (Math.floor(nowMs / 1000) >= payload.expiresAt) {
      return finish_(errorResponse_('SESSION_EXPIRED'), requestId, t0);
    }

    const requestHash = sha256Hex_(
      canonicalJsonStringify_({
        protocolVersion: PROTOCOL_VERSION_,
        conversationId: d.conversation_id,
        requestId: requestId,
        expectedStateVersion: v.expectedStateVersion,
        answer: v.answer
      })
    );

    // 最後に確定した要求の再送
    if (d.last_request_id !== '' && d.last_request_id === requestId) {
      if (d.last_request_hash !== requestHash) {
        return finish_(errorResponse_('REQUEST_CONFLICT'), requestId, t0);
      }
      let replay;
      try {
        replay = JSON.parse(d.last_response_json);
      } catch (e) {
        return finish_(errorResponse_('INTERNAL_ERROR'), requestId, t0);
      }
      return finish_({ ok: true, data: replay }, requestId, t0);
    }

    if (d.status === 'EXPIRED') {
      return finish_(errorResponse_('SESSION_EXPIRED'), requestId, t0);
    }
    if (d.status !== 'ACTIVE') {
      return finish_(errorResponse_('STATE_CONFLICT'), requestId, t0);
    }

    const ops = readOpsState_(ss);
    if (isDisabledOps_(ops.values)) {
      return finish_(maintenanceResponse_(ss, ops.values), requestId, t0);
    }
    const counters = buildEffectiveCounters_(ops.values, nowMs);
    if (d.last_accepted_at !== '') {
      const lastMs = Date.parse(d.last_accepted_at);
      if (!isNaN(lastMs) && nowMs - lastMs < config.minSubmitIntervalMs) {
        return finish_(errorResponse_('RATE_LIMITED', { retryAfterMs: config.minSubmitIntervalMs - (nowMs - lastMs) + 100 }), requestId, t0);
      }
    }
    if (d.submission_count >= config.maxSessionSubmissions) {
      return finish_(
        errorResponse_('RATE_LIMITED', { message: 'この会話の回答回数の上限に達しました。', retryable: false, retryAfterMs: undefined }),
        requestId,
        t0
      );
    }
    if (counters.dailySubmits >= config.maxDailySubmits) {
      return finish_(
        errorResponse_('RATE_LIMITED', { message: '本日の受付上限に達しました。時間をおいて再度お試しください。', retryable: false, retryAfterMs: undefined }),
        requestId,
        t0
      );
    }
    if (v.expectedStateVersion !== d.state_version) {
      return finish_(errorResponse_('STATE_CONFLICT'), requestId, t0);
    }

    const nowIso = isoSeconds_(nowMs);
    const newStateVersion = d.state_version + 1;
    const flow = loadPublishedFlow_(ss, d.flow_version);
    const node = flow ? flow.nodes[d.current_node_id] : null;
    const applied = node ? applyAnswerToNode_(node, v.answer) : { ok: false, corrupt: true };

    if (!applied.ok && !applied.corrupt) {
      return finish_(applied.response, requestId, t0);
    }

    let exec = null;
    if (applied.ok) {
      exec = executeFlowSegment_(flow, applied.nextId, applied.visitorEvent, d.conversation_id, newStateVersion, requestId, nowIso);
      if (!exec.ok && exec.code === 'FLOW_LIMIT') {
        return finish_(errorResponse_('FLOW_LIMIT'), requestId, t0);
      }
    }

    if (!applied.ok || !exec.ok) {
      // 公開版の破損・循環等: 会話をERRORにして一般的なエラー文を返す
      const errSession = Object.assign({}, d, {
        status: 'ERROR',
        state_version: newStateVersion,
        updated_at: nowIso
      });
      const errEvent = {
        event_id: d.conversation_id + ':' + newStateVersion + ':1',
        conversation_id: d.conversation_id,
        occurred_at: nowIso,
        flow_version: d.flow_version,
        state_version: newStateVersion,
        request_id: requestId,
        role: 'system',
        event_type: 'error',
        node_id: d.current_node_id,
        choice_id: '',
        save_key: '',
        text: ''
      };
      commitSubmitBatch_(ss, found, errSession, [errEvent], ops, null);
      return finish_(errorResponse_('INTERNAL_ERROR', { retryable: false, retryAfterMs: undefined }), requestId, t0);
    }

    let answers = {};
    try {
      const parsed = JSON.parse(d.answers_json || '{}');
      if (isPlainObject_(parsed)) {
        answers = parsed;
      }
    } catch (e) {
      answers = {};
    }
    if (node.saveKey) {
      answers[node.saveKey] = applied.saveValue;
    }
    const answersJson = canonicalJsonStringify_(answers);
    if (utf8ByteLength_(answersJson) > MAX_ANSWERS_BYTES_) {
      return finish_(errorResponse_('FLOW_LIMIT'), requestId, t0);
    }

    const data = buildResponseData_(d.conversation_id, newStateVersion, exec);
    const dataJson = JSON.stringify(data);
    if (utf8ByteLength_(dataJson) > MAX_RESPONSE_BYTES_) {
      return finish_(errorResponse_('FLOW_LIMIT'), requestId, t0);
    }
    if (getHistoryDataRowCount_(ss) + exec.historyEvents.length > config.maxHistoryRows) {
      return finish_(maintenanceResponse_(ss, ops.values), requestId, t0);
    }

    const updated = Object.assign({}, d, {
      status: exec.status,
      current_node_id: exec.currentNodeId,
      state_version: newStateVersion,
      updated_at: nowIso,
      answers_json: answersJson,
      submission_count: d.submission_count + 1,
      last_request_id: requestId,
      last_request_hash: requestHash,
      last_response_json: dataJson,
      last_accepted_at: new Date(nowMs).toISOString()
    });
    commitSubmitBatch_(ss, found, updated, exec.historyEvents, ops, buildCounterUpdates_(counters, false, true));

    return finish_({ ok: true, data: JSON.parse(dataJson) }, requestId, t0);
  } finally {
    lock.releaseLock();
  }
}

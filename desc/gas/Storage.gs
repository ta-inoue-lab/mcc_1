/**
 * Storage.gs
 * スプレッドシート読み書き、ロック、Sheets API batchUpdate による原子的保存、
 * 公開フローキャッシュ、永続カウンター管理。
 */

const SHEET_SETTINGS_ = '設定';
const SHEET_FLOW_ = 'フロー';
const SHEET_PUBLISHED_ = '公開フロー';
const SHEET_SESSIONS_ = 'セッション';
const SHEET_HISTORY_ = '履歴';
const SHEET_OPS_ = '運用';

const PUBLISHED_HEADERS_ = [
  'version',
  'published_at',
  'chunk_index',
  'chunk_count',
  'checksum',
  'payload_chunk'
];

const SESSION_HEADERS_ = [
  'conversation_id',
  'start_request_id',
  'start_request_hash',
  'flow_version',
  'status',
  'current_node_id',
  'state_version',
  'created_at',
  'updated_at',
  'expires_at',
  'token_key_id',
  'site_origin_claimed',
  'page_path_claimed',
  'answers_json',
  'submission_count',
  'last_request_id',
  'last_request_hash',
  'last_response_json',
  'start_response_json',
  'last_accepted_at'
];

const HISTORY_HEADERS_ = [
  'event_id',
  'conversation_id',
  'occurred_at',
  'flow_version',
  'state_version',
  'request_id',
  'role',
  'event_type',
  'node_id',
  'choice_id',
  'save_key',
  'text'
];

const OPS_HEADERS_ = ['key', 'value'];
const OPS_KEYS_ = [
  'ACTIVE_VERSION',
  'DISABLED',
  'COUNTER_DATE',
  'DAILY_STARTS',
  'DAILY_SUBMITS',
  'START_MINUTE',
  'MINUTE_STARTS'
];

const CACHE_TTL_FLOW_SECONDS_ = 21600; // 6h (消失時は再取得・検証するため有効性判定には使わない)
const CACHE_TTL_SESSION_ROW_SECONDS_ = 7200;

function getScriptPropInt_(props, key, defaultVal, minVal) {
  const raw = props.getProperty(key);
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return defaultVal;
  }
  const num = Number(String(raw).trim());
  if (!Number.isInteger(num) || num < (minVal || 0)) {
    return defaultVal;
  }
  return num;
}

function getRuntimeConfig_() {
  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = String(props.getProperty('SPREADSHEET_ID') || '').trim();

  let allowedOrigins = [];
  const rawOrigins = props.getProperty('ALLOWED_ORIGINS');
  if (rawOrigins) {
    try {
      const parsed = JSON.parse(rawOrigins);
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          const norm = normalizeHttpsOrigin_(parsed[i]);
          if (norm && allowedOrigins.indexOf(norm) === -1) {
            allowedOrigins.push(norm);
          }
        }
      }
    } catch (e) {
      allowedOrigins = [];
    }
  }

  const sessionKeyId = String(props.getProperty('SESSION_KEY_ID') || 'k1').trim();

  return {
    spreadsheetId: spreadsheetId,
    allowedOrigins: allowedOrigins,
    sessionKeyId: sessionKeyId,
    sessionTtlSeconds: getScriptPropInt_(props, 'SESSION_TTL_SECONDS', 7200, 60),
    maxSessionSubmissions: getScriptPropInt_(props, 'MAX_SESSION_SUBMISSIONS', 100, 1),
    minSubmitIntervalMs: getScriptPropInt_(props, 'MIN_SUBMIT_INTERVAL_MS', 1000, 0),
    maxDailyStarts: getScriptPropInt_(props, 'MAX_DAILY_STARTS', 300, 1),
    maxDailySubmits: getScriptPropInt_(props, 'MAX_DAILY_SUBMITS', 3000, 1),
    maxStartsPerMinute: getScriptPropInt_(props, 'MAX_STARTS_PER_MINUTE', 20, 1),
    maxHistoryRows: getScriptPropInt_(props, 'MAX_HISTORY_ROWS', 100000, 1),
    retentionDays: getScriptPropInt_(props, 'RETENTION_DAYS', 90, 1)
  };
}

function getSigningSecretForKeyId_(keyId) {
  if (typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(keyId)) {
    return null;
  }
  const propName = 'SESSION_SIGNING_SECRET_' + keyId.toUpperCase();
  const secret = PropertiesService.getScriptProperties().getProperty(propName);
  if (typeof secret !== 'string' || utf8ByteLength_(secret) < 32) {
    return null;
  }
  return secret;
}

function getSpreadsheet_(config) {
  const cfg = config || getRuntimeConfig_();
  if (cfg.spreadsheetId) {
    return SpreadsheetApp.openById(cfg.spreadsheetId);
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('SPREADSHEET_ID_NOT_CONFIGURED');
  }
  return active;
}

function mapHeaders_(headerRow, expectedHeaders, sheetName) {
  const map = {};
  for (let c = 0; c < headerRow.length; c++) {
    const name = normalizeText_(headerRow[c]);
    if (name !== '' && map[name] === undefined) {
      map[name] = c;
    }
  }
  for (let i = 0; i < expectedHeaders.length; i++) {
    if (map[expectedHeaders[i]] === undefined) {
      throw new Error('MISSING_HEADER:' + sheetName + ':' + expectedHeaders[i]);
    }
  }
  return map;
}

function getSheetMeta_(ss, sheetName, expectedHeaders) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    throw new Error('MISSING_SHEET:' + sheetName);
  }
  const lastCol = Math.max(sheet.getLastColumn(), expectedHeaders.length);
  const headerValues = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const colMap = mapHeaders_(headerValues, expectedHeaders, sheetName);
  return {
    sheet: sheet,
    sheetId: sheet.getSheetId(),
    colMap: colMap,
    width: headerValues.length
  };
}

function computeJstDate_(nowMs) {
  const jst = new Date(nowMs + 9 * 3600 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function computeUtcMinute_(nowMs) {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return y + '-' + m + '-' + day + 'T' + hh + ':' + mm;
}

function readOpsState_(ss) {
  const meta = getSheetMeta_(ss, SHEET_OPS_, OPS_HEADERS_);
  const lastRow = meta.sheet.getLastRow();
  const values = lastRow >= 1 ? meta.sheet.getRange(1, 1, lastRow, meta.width).getValues() : [];
  const state = {};
  const rowIndexMap = {}; // 1-based row number
  for (let r = 1; r < values.length; r++) {
    const k = normalizeText_(values[r][meta.colMap.key]);
    if (k !== '') {
      state[k] = normalizeText_(values[r][meta.colMap.value]);
      rowIndexMap[k] = r + 1;
    }
  }
  return {
    sheetId: meta.sheetId,
    colMap: meta.colMap,
    width: meta.width,
    values: state,
    rowIndexMap: rowIndexMap
  };
}

function buildEffectiveCounters_(opsValues, nowMs) {
  const todayJst = computeJstDate_(nowMs);
  const currentUtcMin = computeUtcMinute_(nowMs);
  const sameDate = opsValues.COUNTER_DATE === todayJst;
  const sameMinute = opsValues.START_MINUTE === currentUtcMin;
  return {
    counterDate: todayJst,
    dailyStarts: sameDate ? (parseInt(opsValues.DAILY_STARTS || '0', 10) || 0) : 0,
    dailySubmits: sameDate ? (parseInt(opsValues.DAILY_SUBMITS || '0', 10) || 0) : 0,
    startMinute: currentUtcMin,
    minuteStarts: sameMinute ? (parseInt(opsValues.MINUTE_STARTS || '0', 10) || 0) : 0
  };
}

function makeStringCell_(val) {
  return { userEnteredValue: { stringValue: val === null || val === undefined ? '' : String(val) } };
}

function makeNumberCell_(val) {
  return { userEnteredValue: { numberValue: Number(val) } };
}

function buildRowCellsByMap_(width, colMap, obj, numericCols) {
  const cells = [];
  for (let c = 0; c < width; c++) {
    cells.push(makeStringCell_(''));
  }
  const keys = Object.keys(colMap);
  for (let i = 0; i < keys.length; i++) {
    const colName = keys[i];
    const idx = colMap[colName];
    if (Object.prototype.hasOwnProperty.call(obj, colName)) {
      if (numericCols && numericCols[colName]) {
        cells[idx] = makeNumberCell_(obj[colName]);
      } else {
        cells[idx] = makeStringCell_(obj[colName]);
      }
    }
  }
  return { values: cells };
}

function buildOpsUpdateRequests_(opsState, updatesObj) {
  const requests = [];
  const appendRows = [];
  const keys = Object.keys(updatesObj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = String(updatesObj[k]);
    const rowNum = opsState.rowIndexMap[k];
    if (rowNum) {
      const rowCells = buildRowCellsByMap_(opsState.width, opsState.colMap, { key: k, value: v }, null);
      requests.push({
        updateCells: {
          range: {
            sheetId: opsState.sheetId,
            startRowIndex: rowNum - 1,
            endRowIndex: rowNum,
            startColumnIndex: 0,
            endColumnIndex: opsState.width
          },
          rows: [rowCells],
          fields: 'userEnteredValue'
        }
      });
    } else {
      appendRows.push(buildRowCellsByMap_(opsState.width, opsState.colMap, { key: k, value: v }, null));
    }
  }
  if (appendRows.length > 0) {
    requests.push({
      appendCells: {
        sheetId: opsState.sheetId,
        rows: appendRows,
        fields: 'userEnteredValue'
      }
    });
  }
  return requests;
}

function parseAndVerifyPublishedJson_(version, jsonStr, expectedChecksum) {
  if (!jsonStr || sha256Hex_(jsonStr) !== expectedChecksum) {
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    return null;
  }
  if (!validatePublishedObjectSchema_(parsed)) {
    return null;
  }
  parsed._version = version;
  return parsed;
}

function loadPublishedFlow_(ss, version) {
  if (!version || typeof version !== 'string') {
    return null;
  }
  const cache = CacheService.getScriptCache();
  const metaKey = 'flow_meta_' + version;
  try {
    const rawMeta = cache.get(metaKey);
    if (rawMeta) {
      const meta = JSON.parse(rawMeta);
      if (meta && Number.isInteger(meta.chunkCount) && meta.chunkCount > 0 && meta.checksum) {
        const chunkKeys = [];
        for (let i = 0; i < meta.chunkCount; i++) {
          chunkKeys.push('flow_chunk_' + version + '_' + i);
        }
        const cachedChunks = cache.getAll(chunkKeys);
        let assembled = '';
        let complete = true;
        for (let i = 0; i < chunkKeys.length; i++) {
          if (typeof cachedChunks[chunkKeys[i]] !== 'string') {
            complete = false;
            break;
          }
          assembled += cachedChunks[chunkKeys[i]];
        }
        if (complete) {
          const verified = parseAndVerifyPublishedJson_(version, assembled, meta.checksum);
          if (verified) {
            return verified;
          }
        }
      }
    }
  } catch (e) {
    // キャッシュ障害時はシートから再取得する
  }

  const pubMeta = getSheetMeta_(ss, SHEET_PUBLISHED_, PUBLISHED_HEADERS_);
  const lastRow = pubMeta.sheet.getLastRow();
  if (lastRow < 2) {
    return null;
  }
  const rows = pubMeta.sheet.getRange(2, 1, lastRow - 1, pubMeta.width).getValues();
  const matching = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (normalizeText_(row[pubMeta.colMap.version]) === version) {
      matching.push({
        chunkIndex: Number(row[pubMeta.colMap.chunk_index]),
        chunkCount: Number(row[pubMeta.colMap.chunk_count]),
        checksum: normalizeText_(row[pubMeta.colMap.checksum]),
        payloadChunk: String(row[pubMeta.colMap.payload_chunk] || '')
      });
    }
  }
  if (matching.length === 0) {
    return null;
  }
  matching.sort(function (a, b) {
    return a.chunkIndex - b.chunkIndex;
  });
  const expectedCount = matching[0].chunkCount;
  const expectedChecksum = matching[0].checksum;
  if (!Number.isInteger(expectedCount) || expectedCount <= 0 || matching.length !== expectedCount) {
    return null;
  }
  let fullJson = '';
  for (let i = 0; i < matching.length; i++) {
    if (matching[i].chunkIndex !== i || matching[i].chunkCount !== expectedCount || matching[i].checksum !== expectedChecksum) {
      return null;
    }
    fullJson += matching[i].payloadChunk;
  }

  const verifiedObj = parseAndVerifyPublishedJson_(version, fullJson, expectedChecksum);
  if (!verifiedObj) {
    return null;
  }

  try {
    const toCache = {};
    toCache[metaKey] = JSON.stringify({ chunkCount: expectedCount, checksum: expectedChecksum });
    for (let i = 0; i < matching.length; i++) {
      toCache['flow_chunk_' + version + '_' + i] = matching[i].payloadChunk;
    }
    cache.putAll(toCache, CACHE_TTL_FLOW_SECONDS_);
  } catch (e) {
    // キャッシュ書き込み失敗は処理続行に影響させない
  }

  return verifiedObj;
}

function rowArrayToObject_(row, colMap) {
  const obj = {};
  const keys = Object.keys(colMap);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    obj[k] = row[colMap[k]];
  }
  return obj;
}

function findSessionByStartRequestId_(ss, startRequestId) {
  const meta = getSheetMeta_(ss, SHEET_SESSIONS_, SESSION_HEADERS_);
  const lastRow = meta.sheet.getLastRow();
  if (lastRow < 2) {
    return null;
  }
  const colIdx1 = meta.colMap.start_request_id + 1;
  const colVals = meta.sheet.getRange(2, colIdx1, lastRow - 1, 1).getValues();
  for (let r = 0; r < colVals.length; r++) {
    if (normalizeText_(colVals[r][0]) === startRequestId) {
      const rowNum = r + 2;
      const fullRow = meta.sheet.getRange(rowNum, 1, 1, meta.width).getValues()[0];
      return {
        rowNumber: rowNum,
        sheetId: meta.sheetId,
        colMap: meta.colMap,
        width: meta.width,
        data: rowArrayToObject_(fullRow, meta.colMap)
      };
    }
  }
  return null;
}

function findSessionByConversationId_(ss, conversationId) {
  const meta = getSheetMeta_(ss, SHEET_SESSIONS_, SESSION_HEADERS_);
  const lastRow = meta.sheet.getLastRow();
  if (lastRow < 2) {
    return null;
  }
  const cache = CacheService.getScriptCache();
  const cacheKey = 'sess_row_' + conversationId;
  try {
    const cachedRowStr = cache.get(cacheKey);
    if (cachedRowStr) {
      const cachedRowNum = parseInt(cachedRowStr, 10);
      if (Number.isInteger(cachedRowNum) && cachedRowNum >= 2 && cachedRowNum <= lastRow) {
        const candidateRow = meta.sheet.getRange(cachedRowNum, 1, 1, meta.width).getValues()[0];
        if (normalizeText_(candidateRow[meta.colMap.conversation_id]) === conversationId) {
          return {
            rowNumber: cachedRowNum,
            sheetId: meta.sheetId,
            colMap: meta.colMap,
            width: meta.width,
            data: rowArrayToObject_(candidateRow, meta.colMap)
          };
        }
      }
    }
  } catch (e) {
    // キャッシュ読み取り失敗時は全件検索へフォールバック
  }

  const colIdx1 = meta.colMap.conversation_id + 1;
  const colVals = meta.sheet.getRange(2, colIdx1, lastRow - 1, 1).getValues();
  for (let r = 0; r < colVals.length; r++) {
    if (normalizeText_(colVals[r][0]) === conversationId) {
      const rowNum = r + 2;
      const fullRow = meta.sheet.getRange(rowNum, 1, 1, meta.width).getValues()[0];
      try {
        cache.put(cacheKey, String(rowNum), CACHE_TTL_SESSION_ROW_SECONDS_);
      } catch (e) {
        // ignore cache write errors
      }
      return {
        rowNumber: rowNum,
        sheetId: meta.sheetId,
        colMap: meta.colMap,
        width: meta.width,
        data: rowArrayToObject_(fullRow, meta.colMap)
      };
    }
  }
  return null;
}

function getHistoryDataRowCount_(ss) {
  const sheet = ss.getSheetByName(SHEET_HISTORY_);
  if (!sheet) {
    throw new Error('MISSING_SHEET:' + SHEET_HISTORY_);
  }
  return Math.max(0, sheet.getLastRow() - 1);
}

function executeSheetsBatchUpdate_(ssId, requests) {
  if (!requests || requests.length === 0) {
    return;
  }
  Sheets.Spreadsheets.batchUpdate({ requests: requests }, ssId);
}

function commitStartBatch_(ss, sessionData, historyEvents, opsState, opsUpdates) {
  const sessMeta = getSheetMeta_(ss, SHEET_SESSIONS_, SESSION_HEADERS_);
  const histMeta = getSheetMeta_(ss, SHEET_HISTORY_, HISTORY_HEADERS_);

  const sessionNumeric = { state_version: true, submission_count: true };
  const historyNumeric = { state_version: true };

  const requests = [];
  requests.push({
    appendCells: {
      sheetId: sessMeta.sheetId,
      rows: [buildRowCellsByMap_(sessMeta.width, sessMeta.colMap, sessionData, sessionNumeric)],
      fields: 'userEnteredValue'
    }
  });

  if (historyEvents.length > 0) {
    const hRows = historyEvents.map(function (ev) {
      return buildRowCellsByMap_(histMeta.width, histMeta.colMap, ev, historyNumeric);
    });
    requests.push({
      appendCells: {
        sheetId: histMeta.sheetId,
        rows: hRows,
        fields: 'userEnteredValue'
      }
    });
  }

  const opsReqs = buildOpsUpdateRequests_(opsState, opsUpdates);
  for (let i = 0; i < opsReqs.length; i++) {
    requests.push(opsReqs[i]);
  }

  executeSheetsBatchUpdate_(ss.getId(), requests);
}

function commitSubmitBatch_(ss, sessionFound, updatedSessionData, historyEvents, opsState, opsUpdates) {
  const histMeta = getSheetMeta_(ss, SHEET_HISTORY_, HISTORY_HEADERS_);
  const sessionNumeric = { state_version: true, submission_count: true };
  const historyNumeric = { state_version: true };

  const requests = [];
  requests.push({
    updateCells: {
      range: {
        sheetId: sessionFound.sheetId,
        startRowIndex: sessionFound.rowNumber - 1,
        endRowIndex: sessionFound.rowNumber,
        startColumnIndex: 0,
        endColumnIndex: sessionFound.width
      },
      rows: [buildRowCellsByMap_(sessionFound.width, sessionFound.colMap, updatedSessionData, sessionNumeric)],
      fields: 'userEnteredValue'
    }
  });

  if (historyEvents.length > 0) {
    const hRows = historyEvents.map(function (ev) {
      return buildRowCellsByMap_(histMeta.width, histMeta.colMap, ev, historyNumeric);
    });
    requests.push({
      appendCells: {
        sheetId: histMeta.sheetId,
        rows: hRows,
        fields: 'userEnteredValue'
      }
    });
  }

  if (opsUpdates) {
    const opsReqs = buildOpsUpdateRequests_(opsState, opsUpdates);
    for (let i = 0; i < opsReqs.length; i++) {
      requests.push(opsReqs[i]);
    }
  }

  executeSheetsBatchUpdate_(ss.getId(), requests);
}

function commitPublishBatch_(ss, version, publishedAtIso, checksum, chunks) {
  const pubMeta = getSheetMeta_(ss, SHEET_PUBLISHED_, PUBLISHED_HEADERS_);
  const opsState = readOpsState_(ss);
  const pubNumeric = { chunk_index: true, chunk_count: true };

  const pubRows = chunks.map(function (chunk, idx) {
    return buildRowCellsByMap_(
      pubMeta.width,
      pubMeta.colMap,
      {
        version: version,
        published_at: publishedAtIso,
        chunk_index: idx,
        chunk_count: chunks.length,
        checksum: checksum,
        payload_chunk: chunk
      },
      pubNumeric
    );
  });

  const requests = [
    {
      appendCells: {
        sheetId: pubMeta.sheetId,
        rows: pubRows,
        fields: 'userEnteredValue'
      }
    }
  ];
  const opsReqs = buildOpsUpdateRequests_(opsState, { ACTIVE_VERSION: version });
  for (let i = 0; i < opsReqs.length; i++) {
    requests.push(opsReqs[i]);
  }

  executeSheetsBatchUpdate_(ss.getId(), requests);
}

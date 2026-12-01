/**
 * Flow.gs
 * フロー・設定の正規化、検証、公開スナップショット生成、遷移実行ロジック。
 * すべての関数は末尾アンダースコアとし、google.script.run から直接呼び出せない。
 */

const FLOW_SCHEMA_VERSION_ = 1;
const MAX_FLOW_STEPS_ = 200;
const MAX_PUBLISHED_JSON_BYTES_ = 262144; // 256 KiB
const PUBLISHED_CHUNK_MAX_BYTES_ = 16384; // 16 KiB
const MAX_AUTO_ADVANCE_MESSAGES_ = 8;
const MAX_RESPONSE_BYTES_ = 24576; // 24 KiB
const MAX_ANSWERS_BYTES_ = 16384; // 16 KiB
const MAX_REQUEST_BYTES_ = 16384; // 16 KiB

const SETTINGS_HEADERS_ = ['key', 'value', 'description'];
const FLOW_HEADERS_ = [
  'node_id',
  'type',
  'message',
  'save_key',
  'next_id',
  'input_type',
  'required',
  'max_length',
  'choice_1_label',
  'choice_1_next',
  'choice_2_label',
  'choice_2_next',
  'choice_3_label',
  'choice_3_next',
  'choice_4_label',
  'choice_4_next',
  'note'
];

const ALLOWED_SETTING_KEYS_ = [
  'BOT_TITLE',
  'START_NODE_ID',
  'THEME_COLOR',
  'PRIVACY_NOTICE',
  'PRIVACY_URL',
  'START_BUTTON_LABEL',
  'MAINTENANCE_MESSAGE'
];

const ALLOWED_NODE_TYPES_ = ['message', 'choice', 'input', 'end'];
const ALLOWED_INPUT_TYPES_ = ['text', 'textarea', 'email'];
const DEFAULT_INPUT_MAX_LENGTH_ = {
  text: 200,
  textarea: 1000,
  email: 254
};

function isPlainObject_(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeText_(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function codePointLength_(str) {
  return Array.from(String(str)).length;
}

function utf8ByteLength_(str) {
  const s = String(str);
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function splitUtf8Chunks_(str, maxBytes) {
  const limit = maxBytes || PUBLISHED_CHUNK_MAX_BYTES_;
  const chunks = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of String(str)) {
    const chBytes = utf8ByteLength_(ch);
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

function canonicalizeValue_(value) {
  if (Array.isArray(value)) {
    return value.map(function (item) {
      return item === undefined ? null : canonicalizeValue_(item);
    });
  }
  if (isPlainObject_(value)) {
    const out = {};
    const keys = Object.keys(value).sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (value[k] !== undefined) {
        out[k] = canonicalizeValue_(value[k]);
      }
    }
    return out;
  }
  return value;
}

function canonicalJsonStringify_(value) {
  return JSON.stringify(canonicalizeValue_(value));
}

function bytesToHex_(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] & 0xff;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function sha256Hex_(str) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(str),
    Utilities.Charset.UTF_8
  );
  return bytesToHex_(digest);
}

function isValidIdentifier_(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value);
}

function isValidHexColor_(value) {
  return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);
}

function normalizeHttpsOrigin_(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  if (raw !== raw.trim() || raw.length === 0 || raw.length > 255) {
    return null;
  }
  if (/[\s?#\\@]/.test(raw)) {
    return null;
  }
  const m = raw.match(/^(https):\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::(\d{1,5}))?$/i);
  if (!m) {
    return null;
  }
  const scheme = m[1].toLowerCase();
  const host = m[2].toLowerCase();
  const labels = host.split('.');
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      return null;
    }
  }
  let portPart = '';
  if (m[3] !== undefined) {
    const port = Number(m[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    if (port !== 443) {
      portPart = ':' + String(port);
    }
  }
  return scheme + '://' + host + portPart;
}

function isValidHttpsUrl_(raw) {
  if (typeof raw !== 'string') {
    return false;
  }
  if (raw !== raw.trim() || raw.length === 0 || raw.length > 2000) {
    return false;
  }
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    return false;
  }
  const m = raw.match(/^https:\/\/([^\/?#]+)(?:[\/?#].*)?$/i);
  if (!m) {
    return false;
  }
  const authority = m[1];
  if (authority.indexOf('@') !== -1) {
    return false;
  }
  return normalizeHttpsOrigin_('https://' + authority) !== null;
}

function isValidEmail_(email) {
  if (typeof email !== 'string') {
    return false;
  }
  if (codePointLength_(email) > 254 || email.length === 0) {
    return false;
  }
  if (/[\s\x00-\x1f\x7f]/.test(email)) {
    return false;
  }
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@')) {
    return false;
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (local.length > 64 || domain.length > 253) {
    return false;
  }
  if (domain.indexOf('.') === -1 || domain.startsWith('.') || domain.endsWith('.')) {
    return false;
  }
  return /^[^\s@]+$/.test(local) && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(domain);
}

function sanitizePagePath_(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    return null;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  const noHash = trimmed.split('#')[0];
  const pathOnly = noHash.split('?')[0];
  if (!pathOnly.startsWith('/')) {
    return null;
  }
  return pathOnly;
}

function buildHeaderIndex_(headers, expectedHeaders, sheetLabel, errors) {
  const indexMap = {};
  const seen = {};
  for (let c = 0; c < headers.length; c++) {
    const colName = normalizeText_(headers[c]);
    if (colName === '') {
      errors.push({ sheet: sheetLabel, row: 1, column: '列' + (c + 1), reason: '見出しが空欄です。' });
      continue;
    }
    if (seen[colName]) {
      errors.push({ sheet: sheetLabel, row: 1, column: colName, reason: '列名が重複しています。' });
      continue;
    }
    seen[colName] = true;
    if (expectedHeaders.indexOf(colName) === -1) {
      errors.push({ sheet: sheetLabel, row: 1, column: colName, reason: '未知の列です。' });
      continue;
    }
    indexMap[colName] = c;
  }
  for (let i = 0; i < expectedHeaders.length; i++) {
    const expected = expectedHeaders[i];
    if (indexMap[expected] === undefined) {
      errors.push({ sheet: sheetLabel, row: 1, column: expected, reason: '必須列が不足しています。' });
    }
  }
  return indexMap;
}

function hasFormulaInCell_(rawValue, formulaValue) {
  if (typeof formulaValue === 'string' && formulaValue.trim() !== '') {
    return true;
  }
  if (typeof rawValue === 'string' && rawValue.trim().startsWith('=')) {
    return true;
  }
  return false;
}

function validateSettingsData_(values, formulas) {
  const errors = [];
  if (!values || values.length === 0) {
    errors.push({ sheet: '設定', row: 1, column: '-', reason: '設定シートが空です。' });
    return { errors: errors, settings: null };
  }
  const headerMap = buildHeaderIndex_(values[0], SETTINGS_HEADERS_, '設定', errors);
  if (errors.length > 0) {
    return { errors: errors, settings: null };
  }

  const settings = {};
  const seenKeys = {};
  for (let r = 1; r < values.length; r++) {
    const rowNum = r + 1;
    const row = values[r];
    const fRow = formulas && formulas[r] ? formulas[r] : [];
    let isBlankRow = true;
    for (let c = 0; c < values[0].length; c++) {
      if (hasFormulaInCell_(row[c], fRow[c])) {
        errors.push({
          sheet: '設定',
          row: rowNum,
          column: normalizeText_(values[0][c]) || ('列' + (c + 1)),
          reason: '数式は使用できません。'
        });
      }
      if (normalizeText_(row[c]) !== '') {
        isBlankRow = false;
      }
    }
    if (isBlankRow) {
      continue;
    }

    const key = normalizeText_(row[headerMap.key]);
    const val = normalizeText_(row[headerMap.value]);
    if (!key) {
      errors.push({ sheet: '設定', row: rowNum, column: 'key', reason: 'keyが空欄です。' });
      continue;
    }
    if (ALLOWED_SETTING_KEYS_.indexOf(key) === -1) {
      errors.push({ sheet: '設定', row: rowNum, column: 'key', reason: '定義外のkeyです: ' + key });
      continue;
    }
    if (seenKeys[key]) {
      errors.push({ sheet: '設定', row: rowNum, column: 'key', reason: 'keyが重複しています: ' + key });
      continue;
    }
    seenKeys[key] = rowNum;
    settings[key] = { value: val, row: rowNum };
  }

  for (let i = 0; i < ALLOWED_SETTING_KEYS_.length; i++) {
    const reqKey = ALLOWED_SETTING_KEYS_[i];
    if (!settings[reqKey]) {
      errors.push({ sheet: '設定', row: '-', column: 'key', reason: '必須キーが不足しています: ' + reqKey });
    }
  }
  if (errors.length > 0) {
    return { errors: errors, settings: null };
  }

  const out = {};
  const checkStr = function (key, minLen, maxLen) {
    const item = settings[key];
    const len = codePointLength_(item.value);
    if (len < minLen || len > maxLen) {
      errors.push({
        sheet: '設定',
        row: item.row,
        column: 'value',
        reason: key + 'は' + minLen + '〜' + maxLen + '文字で指定してください。'
      });
    }
    out[key] = item.value;
  };

  checkStr('BOT_TITLE', 1, 40);
  checkStr('PRIVACY_NOTICE', 1, 500);
  checkStr('START_BUTTON_LABEL', 1, 30);
  checkStr('MAINTENANCE_MESSAGE', 1, 200);

  const startNode = settings.START_NODE_ID;
  if (!isValidIdentifier_(startNode.value)) {
    errors.push({
      sheet: '設定',
      row: startNode.row,
      column: 'value',
      reason: 'START_NODE_IDは半角英字から始まる1〜40文字の英数字・アンダースコアで指定してください。'
    });
  }
  out.START_NODE_ID = startNode.value;

  const theme = settings.THEME_COLOR;
  if (!isValidHexColor_(theme.value)) {
    errors.push({
      sheet: '設定',
      row: theme.row,
      column: 'value',
      reason: 'THEME_COLORは#RRGGBB形式の6桁16進色で指定してください。'
    });
  }
  out.THEME_COLOR = theme.value.toUpperCase();

  const privacyUrl = settings.PRIVACY_URL;
  if (!isValidHttpsUrl_(privacyUrl.value)) {
    errors.push({
      sheet: '設定',
      row: privacyUrl.row,
      column: 'value',
      reason: 'PRIVACY_URLは有効なhttps:// URLで指定してください。'
    });
  }
  out.PRIVACY_URL = privacyUrl.value;

  return { errors: errors, settings: out };
}

function parseRequiredBool_(rawVal) {
  if (typeof rawVal === 'boolean') {
    return { ok: true, value: rawVal };
  }
  if (typeof rawVal === 'string') {
    const norm = rawVal.trim().toUpperCase();
    if (norm === 'TRUE') {
      return { ok: true, value: true };
    }
    if (norm === 'FALSE') {
      return { ok: true, value: false };
    }
  }
  return { ok: false, value: null };
}

function parsePositiveInt_(rawVal) {
  if (typeof rawVal === 'number') {
    if (Number.isInteger(rawVal)) {
      return { ok: true, value: rawVal };
    }
    return { ok: false, value: null };
  }
  const s = normalizeText_(rawVal);
  if (!/^\d+$/.test(s)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: Number(s) };
}

function validateAndBuildFlow_(settingsValues, settingsFormulas, flowValues, flowFormulas) {
  const errors = [];
  const settingsRes = validateSettingsData_(settingsValues, settingsFormulas);
  for (let i = 0; i < settingsRes.errors.length; i++) {
    errors.push(settingsRes.errors[i]);
  }

  if (!flowValues || flowValues.length === 0) {
    errors.push({ sheet: 'フロー', row: 1, column: '-', reason: 'フローシートが空です。' });
    return { ok: false, errors: errors };
  }

  const headerMap = buildHeaderIndex_(flowValues[0], FLOW_HEADERS_, 'フロー', errors);
  if (errors.length > 0 && Object.keys(headerMap).length < FLOW_HEADERS_.length) {
    return { ok: false, errors: errors };
  }

  const nodes = {};
  const nodeRowMap = {};
  const saveKeyRows = {};
  const nodeOrder = [];

  for (let r = 1; r < flowValues.length; r++) {
    const rowNum = r + 1;
    const row = flowValues[r];
    const fRow = flowFormulas && flowFormulas[r] ? flowFormulas[r] : [];
    let isBlankRow = true;
    for (let c = 0; c < flowValues[0].length; c++) {
      if (hasFormulaInCell_(row[c], fRow[c])) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: normalizeText_(flowValues[0][c]) || ('列' + (c + 1)),
          reason: '数式は使用できません。'
        });
      }
      const cellVal = row[c];
      if (cellVal !== '' && cellVal !== null && cellVal !== undefined) {
        if (typeof cellVal !== 'string' || cellVal.trim() !== '') {
          isBlankRow = false;
        }
      }
    }
    if (isBlankRow) {
      continue;
    }

    const getCell = function (col) {
      return row[headerMap[col]];
    };
    const getNorm = function (col) {
      return normalizeText_(getCell(col));
    };

    const nodeId = getNorm('node_id');
    const type = getNorm('type');
    const message = getNorm('message');
    const saveKey = getNorm('save_key');
    const nextId = getNorm('next_id');
    const inputType = getNorm('input_type');
    const rawRequired = getCell('required');
    const rawMaxLength = getCell('max_length');

    if (!isValidIdentifier_(nodeId)) {
      errors.push({
        sheet: 'フロー',
        row: rowNum,
        column: 'node_id',
        reason: 'node_idは半角英字から始まる1〜40文字の英数字・アンダースコアで指定してください。'
      });
      continue;
    }
    if (nodes[nodeId]) {
      errors.push({
        sheet: 'フロー',
        row: rowNum,
        column: 'node_id',
        reason: 'node_idが重複しています: ' + nodeId + '（既存の行: ' + nodeRowMap[nodeId] + '）'
      });
      continue;
    }

    if (ALLOWED_NODE_TYPES_.indexOf(type) === -1) {
      errors.push({
        sheet: 'フロー',
        row: rowNum,
        column: 'type',
        reason: '未知のtypeです: ' + type
      });
      continue;
    }

    const msgLen = codePointLength_(message);
    if (msgLen < 1 || msgLen > 2000) {
      errors.push({
        sheet: 'フロー',
        row: rowNum,
        column: 'message',
        reason: 'messageは1〜2000文字で指定してください。'
      });
    }

    const ensureEmpty = function (colName, rawVal) {
      if (rawVal !== '' && rawVal !== null && rawVal !== undefined && normalizeText_(rawVal) !== '') {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: colName,
          reason: 'type=' + type + ' では ' + colName + ' を空欄にしてください。'
        });
      }
    };

    const nodeObj = {
      nodeId: nodeId,
      type: type,
      message: message
    };

    if (type === 'message' || type === 'end') {
      ensureEmpty('save_key', saveKey);
    } else if (saveKey !== '') {
      if (!isValidIdentifier_(saveKey) || saveKey.indexOf('__') === 0) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'save_key',
          reason: 'save_keyの形式が不正です。'
        });
      } else if (saveKeyRows[saveKey]) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'save_key',
          reason: 'save_keyが重複しています: ' + saveKey + '（既存の行: ' + saveKeyRows[saveKey] + '）'
        });
      } else {
        saveKeyRows[saveKey] = rowNum;
        nodeObj.saveKey = saveKey;
      }
    }

    if (type === 'message' || type === 'input') {
      if (!isValidIdentifier_(nextId)) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'next_id',
          reason: 'next_idの形式が不正です。'
        });
      } else {
        nodeObj.nextId = nextId;
      }
    } else {
      ensureEmpty('next_id', nextId);
    }

    if (type === 'input') {
      if (ALLOWED_INPUT_TYPES_.indexOf(inputType) === -1) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'input_type',
          reason: 'input_typeはtext、textarea、emailのいずれかを指定してください。'
        });
      } else {
        nodeObj.inputType = inputType;
      }

      const reqParsed = parseRequiredBool_(rawRequired);
      if (!reqParsed.ok) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'required',
          reason: 'requiredはTRUEまたはFALSEで指定してください。'
        });
      } else {
        nodeObj.required = reqParsed.value;
      }

      const maxLenNorm = normalizeText_(rawMaxLength);
      if (maxLenNorm === '') {
        if (DEFAULT_INPUT_MAX_LENGTH_[inputType]) {
          nodeObj.maxLength = DEFAULT_INPUT_MAX_LENGTH_[inputType];
        }
      } else {
        const lenParsed = parsePositiveInt_(rawMaxLength);
        if (!lenParsed.ok || lenParsed.value < 1 || lenParsed.value > 2000) {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: 'max_length',
            reason: 'max_lengthは1〜2000の整数で指定してください。'
          });
        } else if (inputType === 'email' && lenParsed.value > 254) {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: 'max_length',
            reason: 'emailのmax_lengthは254以下で指定してください。'
          });
        } else {
          nodeObj.maxLength = lenParsed.value;
        }
      }
    } else {
      ensureEmpty('input_type', inputType);
      ensureEmpty('required', rawRequired);
      ensureEmpty('max_length', rawMaxLength);
    }

    if (type === 'choice') {
      const choices = [];
      const seenLabels = {};
      let sawEmpty = false;
      for (let k = 1; k <= 4; k++) {
        const labelCol = 'choice_' + k + '_label';
        const nextCol = 'choice_' + k + '_next';
        const cLabel = getNorm(labelCol);
        const cNext = getNorm(nextCol);
        if (cLabel === '' && cNext === '') {
          sawEmpty = true;
          continue;
        }
        if (sawEmpty) {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: labelCol,
            reason: '選択肢は1から連続して設定し、途中の欠番をなくしてください。'
          });
        }
        if (cLabel === '' && cNext !== '') {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: labelCol,
            reason: '遷移先に対応する選択肢文言が空欄です。'
          });
        } else if (cLabel !== '' && cNext === '') {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: nextCol,
            reason: '選択肢に対応する遷移先IDが空欄です。'
          });
        }
        if (cLabel !== '') {
          const lLen = codePointLength_(cLabel);
          if (lLen < 1 || lLen > 80) {
            errors.push({
              sheet: 'フロー',
              row: rowNum,
              column: labelCol,
              reason: '選択肢文言は1〜80文字で指定してください。'
            });
          }
          if (seenLabels[cLabel]) {
            errors.push({
              sheet: 'フロー',
              row: rowNum,
              column: labelCol,
              reason: '同一ステップ内で選択肢文言が重複しています。'
            });
          }
          seenLabels[cLabel] = true;
        }
        if (cNext !== '' && !isValidIdentifier_(cNext)) {
          errors.push({
            sheet: 'フロー',
            row: rowNum,
            column: nextCol,
            reason: '選択肢の遷移先ID形式が不正です。'
          });
        }
        if (cLabel !== '' && cNext !== '') {
          choices.push({ id: String(k), label: cLabel, nextId: cNext });
        }
      }
      if (choices.length === 0) {
        errors.push({
          sheet: 'フロー',
          row: rowNum,
          column: 'choice_1_label',
          reason: 'choiceステップには1組以上の選択肢が必要です。'
        });
      }
      nodeObj.choices = choices;
    } else {
      for (let k = 1; k <= 4; k++) {
        ensureEmpty('choice_' + k + '_label', getCell('choice_' + k + '_label'));
        ensureEmpty('choice_' + k + '_next', getCell('choice_' + k + '_next'));
      }
    }

    nodes[nodeId] = nodeObj;
    nodeRowMap[nodeId] = rowNum;
    nodeOrder.push(nodeId);
  }

  if (nodeOrder.length === 0) {
    errors.push({ sheet: 'フロー', row: 2, column: 'node_id', reason: 'フローにステップが1つもありません。' });
  } else if (nodeOrder.length > MAX_FLOW_STEPS_) {
    errors.push({
      sheet: 'フロー',
      row: '-',
      column: 'node_id',
      reason: 'ステップ数が上限(' + MAX_FLOW_STEPS_ + ')を超えています: ' + nodeOrder.length
    });
  }

  // Reference check
  for (let i = 0; i < nodeOrder.length; i++) {
    const id = nodeOrder[i];
    const node = nodes[id];
    const rNum = nodeRowMap[id];
    if (node.nextId && !nodes[node.nextId]) {
      errors.push({
        sheet: 'フロー',
        row: rNum,
        column: 'next_id',
        reason: '存在しない遷移先IDです: ' + node.nextId
      });
    }
    if (node.choices) {
      for (let j = 0; j < node.choices.length; j++) {
        const ch = node.choices[j];
        if (!nodes[ch.nextId]) {
          errors.push({
            sheet: 'フロー',
            row: rNum,
            column: 'choice_' + ch.id + '_next',
            reason: '存在しない遷移先IDです: ' + ch.nextId
          });
        }
      }
    }
  }

  const startNodeId = settingsRes.settings ? settingsRes.settings.START_NODE_ID : null;
  if (startNodeId && !nodes[startNodeId]) {
    errors.push({
      sheet: '設定',
      row: '-',
      column: 'START_NODE_ID',
      reason: '開始ステップIDがフローに存在しません: ' + startNodeId
    });
  }

  // Graph checks when basic references are intact
  if (errors.length === 0 && startNodeId && nodes[startNodeId]) {
    const state = {}; // 0/undefined=unvisited, 1=visiting, 2=visited
    const reachable = {};
    const canReachEnd = {};

    const dfs = function (currId) {
      reachable[currId] = true;
      state[currId] = 1;
      const node = nodes[currId];
      let reachesEnd = node.type === 'end';

      const nextIds = [];
      if (node.nextId) {
        nextIds.push(node.nextId);
      }
      if (node.choices) {
        for (let j = 0; j < node.choices.length; j++) {
          nextIds.push(node.choices[j].nextId);
        }
      }

      for (let j = 0; j < nextIds.length; j++) {
        const nxt = nextIds[j];
        if (state[nxt] === 1) {
          errors.push({
            sheet: 'フロー',
            row: nodeRowMap[currId],
            column: 'node_id',
            reason: '循環経路が検出されました: ' + currId + ' -> ' + nxt
          });
        } else if (!state[nxt]) {
          if (dfs(nxt)) {
            reachesEnd = true;
          }
        } else if (canReachEnd[nxt]) {
          reachesEnd = true;
        }
      }
      state[currId] = 2;
      canReachEnd[currId] = reachesEnd;
      if (!reachesEnd) {
        errors.push({
          sheet: 'フロー',
          row: nodeRowMap[currId],
          column: 'node_id',
          reason: '終了(end)ステップへ到達しない経路があります: ' + currId
        });
      }
      return reachesEnd;
    };

    dfs(startNodeId);

    for (let i = 0; i < nodeOrder.length; i++) {
      const id = nodeOrder[i];
      if (!reachable[id]) {
        errors.push({
          sheet: 'フロー',
          row: nodeRowMap[id],
          column: 'node_id',
          reason: '開始ステップから到達できない行です: ' + id
        });
      }
    }

    // Check auto-advance segment limit (<= 8 message nodes) and 24 KiB response bound
    if (errors.length === 0) {
      const entryPoints = [{ entryId: startNodeId, isStart: true, sourceNode: null }];
      for (let i = 0; i < nodeOrder.length; i++) {
        const node = nodes[nodeOrder[i]];
        if (node.type === 'input') {
          entryPoints.push({ entryId: node.nextId, isStart: false, sourceNode: node });
        } else if (node.type === 'choice') {
          for (let j = 0; j < node.choices.length; j++) {
            entryPoints.push({
              entryId: node.choices[j].nextId,
              isStart: false,
              sourceNode: node,
              choiceLabel: node.choices[j].label
            });
          }
        }
      }

      for (let i = 0; i < entryPoints.length; i++) {
        const ep = entryPoints[i];
        let curr = nodes[ep.entryId];
        let msgCount = 0;
        const messages = [];
        if (!ep.isStart && ep.sourceNode) {
          let visitorSample = '';
          if (ep.choiceLabel !== undefined) {
            visitorSample = ep.choiceLabel;
          } else if (ep.sourceNode.type === 'input') {
            visitorSample = 'x'.repeat(ep.sourceNode.maxLength);
          }
          messages.push({
            eventId: 'conv_sample:999:1',
            role: 'visitor',
            text: visitorSample
          });
        }

        let seq = 2;
        while (curr && curr.type === 'message') {
          msgCount++;
          if (msgCount > MAX_AUTO_ADVANCE_MESSAGES_) {
            errors.push({
              sheet: 'フロー',
              row: nodeRowMap[curr.nodeId],
              column: 'node_id',
              reason: '1回の要求で自動遷移するmessageが上限(' + MAX_AUTO_ADVANCE_MESSAGES_ + ')を超えています。'
            });
            break;
          }
          messages.push({
            eventId: 'conv_sample:999:' + seq++,
            role: 'bot',
            text: curr.message
          });
          curr = nodes[curr.nextId];
        }

        if (curr && msgCount <= MAX_AUTO_ADVANCE_MESSAGES_) {
          messages.push({
            eventId: 'conv_sample:999:' + seq++,
            role: 'bot',
            text: curr.message
          });
          let interaction = null;
          let status = 'ACTIVE';
          if (curr.type === 'choice') {
            interaction = {
              type: 'choice',
              choices: curr.choices.map(function (c) {
                return { id: c.id, label: c.label };
              })
            };
          } else if (curr.type === 'input') {
            interaction = {
              type: 'input',
              inputType: curr.inputType,
              required: curr.required,
              maxLength: curr.maxLength
            };
          } else if (curr.type === 'end') {
            status = 'COMPLETED';
          }
          const sampleResp = {
            conversationId: 'conv_0123456789abcdef01234567',
            stateVersion: 999,
            status: status,
            messages: messages,
            interaction: interaction
          };
          const respBytes = utf8ByteLength_(JSON.stringify(sampleResp));
          if (respBytes > MAX_RESPONSE_BYTES_) {
            errors.push({
              sheet: 'フロー',
              row: nodeRowMap[curr.nodeId],
              column: 'message',
              reason: '1回の応答サイズ上限(24KiB)を超える可能性があります。'
            });
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors: errors };
  }

  const publishedObject = {
    schemaVersion: FLOW_SCHEMA_VERSION_,
    settings: settingsRes.settings,
    nodes: nodes
  };
  const publishedJson = canonicalJsonStringify_(publishedObject);
  const totalBytes = utf8ByteLength_(publishedJson);
  if (totalBytes > MAX_PUBLISHED_JSON_BYTES_) {
    errors.push({
      sheet: 'フロー',
      row: '-',
      column: '-',
      reason: '公開JSONサイズが上限(256KiB)を超えています: ' + totalBytes + ' bytes'
    });
    return { ok: false, errors: errors };
  }

  const checksum = sha256Hex_(publishedJson);
  const chunks = splitUtf8Chunks_(publishedJson, PUBLISHED_CHUNK_MAX_BYTES_);
  const sourceChecksum = sha256Hex_(
    canonicalJsonStringify_({
      settings: settingsRes.settings,
      nodes: nodes
    })
  );

  return {
    ok: true,
    errors: [],
    publishedObject: publishedObject,
    publishedJson: publishedJson,
    checksum: checksum,
    sourceChecksum: sourceChecksum,
    chunks: chunks,
    stepCount: nodeOrder.length,
    totalBytes: totalBytes
  };
}

function validatePublishedObjectSchema_(obj) {
  if (!isPlainObject_(obj) || obj.schemaVersion !== FLOW_SCHEMA_VERSION_) {
    return false;
  }
  if (!isPlainObject_(obj.settings) || !isPlainObject_(obj.nodes)) {
    return false;
  }
  const startId = obj.settings.START_NODE_ID;
  if (!isValidIdentifier_(startId) || !obj.nodes[startId]) {
    return false;
  }
  return true;
}

function executeFlowSegment_(flow, startNodeId, visitorEvent, conversationId, stateVersion, requestId, occurredAtIso) {
  const nodes = flow.nodes;
  let currId = startNodeId;
  let autoMessageCount = 0;
  let seq = 1;
  const responseMessages = [];
  const historyEvents = [];

  if (visitorEvent) {
    const vEventId = conversationId + ':' + stateVersion + ':' + seq++;
    responseMessages.push({
      eventId: vEventId,
      role: 'visitor',
      text: visitorEvent.text
    });
    historyEvents.push({
      event_id: vEventId,
      conversation_id: conversationId,
      occurred_at: occurredAtIso,
      flow_version: flow._version || '',
      state_version: stateVersion,
      request_id: requestId,
      role: 'visitor',
      event_type: visitorEvent.eventType,
      node_id: visitorEvent.nodeId,
      choice_id: visitorEvent.choiceId || '',
      save_key: visitorEvent.saveKey || '',
      text: visitorEvent.text
    });
  }

  const visited = {};
  while (true) {
    const node = nodes[currId];
    if (!node) {
      return { ok: false, errorType: 'CORRUPT', code: 'INTERNAL_ERROR' };
    }
    if (visited[currId]) {
      return { ok: false, errorType: 'CORRUPT', code: 'INTERNAL_ERROR' };
    }
    visited[currId] = true;

    if (node.type === 'message') {
      autoMessageCount++;
      if (autoMessageCount > MAX_AUTO_ADVANCE_MESSAGES_) {
        return { ok: false, errorType: 'LIMIT', code: 'FLOW_LIMIT' };
      }
      const bEventId = conversationId + ':' + stateVersion + ':' + seq++;
      responseMessages.push({
        eventId: bEventId,
        role: 'bot',
        text: node.message
      });
      historyEvents.push({
        event_id: bEventId,
        conversation_id: conversationId,
        occurred_at: occurredAtIso,
        flow_version: flow._version || '',
        state_version: stateVersion,
        request_id: requestId,
        role: 'bot',
        event_type: 'bot_message',
        node_id: node.nodeId,
        choice_id: '',
        save_key: '',
        text: node.message
      });
      currId = node.nextId;
      continue;
    }

    const terminalMsgId = conversationId + ':' + stateVersion + ':' + seq++;
    responseMessages.push({
      eventId: terminalMsgId,
      role: 'bot',
      text: node.message
    });
    historyEvents.push({
      event_id: terminalMsgId,
      conversation_id: conversationId,
      occurred_at: occurredAtIso,
      flow_version: flow._version || '',
      state_version: stateVersion,
      request_id: requestId,
      role: 'bot',
      event_type: 'bot_message',
      node_id: node.nodeId,
      choice_id: '',
      save_key: '',
      text: node.message
    });

    if (node.type === 'choice') {
      return {
        ok: true,
        status: 'ACTIVE',
        currentNodeId: node.nodeId,
        interaction: {
          type: 'choice',
          choices: node.choices.map(function (c) {
            return { id: c.id, label: c.label };
          })
        },
        messages: responseMessages,
        historyEvents: historyEvents
      };
    }

    if (node.type === 'input') {
      return {
        ok: true,
        status: 'ACTIVE',
        currentNodeId: node.nodeId,
        interaction: {
          type: 'input',
          inputType: node.inputType,
          required: node.required,
          maxLength: node.maxLength
        },
        messages: responseMessages,
        historyEvents: historyEvents
      };
    }

    if (node.type === 'end') {
      const doneEventId = conversationId + ':' + stateVersion + ':' + seq++;
      historyEvents.push({
        event_id: doneEventId,
        conversation_id: conversationId,
        occurred_at: occurredAtIso,
        flow_version: flow._version || '',
        state_version: stateVersion,
        request_id: requestId,
        role: 'system',
        event_type: 'completed',
        node_id: node.nodeId,
        choice_id: '',
        save_key: '',
        text: ''
      });
      return {
        ok: true,
        status: 'COMPLETED',
        currentNodeId: '',
        interaction: null,
        messages: responseMessages,
        historyEvents: historyEvents
      };
    }

    return { ok: false, errorType: 'CORRUPT', code: 'INTERNAL_ERROR' };
  }
}

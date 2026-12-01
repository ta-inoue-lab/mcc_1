/**
 * Admin.gs
 * スプレッドシートの「チャットボット」メニュー。管理操作はここからのみ実行する。
 * onOpen 以外はすべて末尾アンダースコア（匿名 google.script.run から呼べない）。
 */

const MENU_NAME_ = 'チャットボット';
const ADMIN_LOCK_WAIT_MS_ = 10000;
const SAMPLE_FLOW_ROWS_ = [
  // node_id, type, message, save_key, next_id, input_type, required, max_length, c1l, c1n, c2l, c2n, c3l, c3n, c4l, c4n, note
  ['START', 'message', 'こんにちは。ご用件をお選びください。', '', 'TOPIC', '', '', '', '', '', '', '', '', '', '', '', '開始'],
  ['TOPIC', 'choice', 'どのようなご用件でしょうか。', 'topic', '', '', '', '', '製品について', 'PRODUCT_INFO', 'サポート', 'ASK_DETAIL', 'その他', 'END_SIMPLE', '', '', '分岐'],
  ['PRODUCT_INFO', 'message', '製品に関するお問い合わせですね。', '', 'ASK_DETAIL', '', '', '', '', '', '', '', '', '', '', '', ''],
  ['ASK_DETAIL', 'input', 'ご相談内容を入力してください。', 'detail', 'ASK_EMAIL', 'textarea', 'TRUE', '1000', '', '', '', '', '', '', '', '', '必須入力'],
  ['ASK_EMAIL', 'input', 'ご連絡用のメールアドレスを入力してください（任意）。', 'email', 'THANKS', 'email', 'FALSE', '', '', '', '', '', '', '', '', '', '任意入力'],
  ['THANKS', 'end', 'ありがとうございました。内容を承りました。', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
  ['END_SIMPLE', 'end', 'ご利用ありがとうございました。', '', '', '', '', '', '', '', '', '', '', '', '', '', '']
];

const SAMPLE_SETTINGS_ROWS_ = [
  ['BOT_TITLE', 'サポートチャット', '画面タイトル。最大40文字'],
  ['START_NODE_ID', 'START', '開始ステップID'],
  ['THEME_COLOR', '#213545', '6桁の16進色'],
  ['PRIVACY_NOTICE', '入力内容と選択内容は、お問い合わせ対応の目的で保存されます。（※文面は運用者が確認・修正してください）', '開始前に表示する保存内容と利用目的の案内。最大500文字'],
  ['PRIVACY_URL', '', '【必須・要入力】プライバシー方針のHTTPS URL。公開前に運用者が設定'],
  ['START_BUTTON_LABEL', 'チャットを開始', '保存案内後の開始ボタン。最大30文字'],
  ['MAINTENANCE_MESSAGE', '現在チャットの受付を停止しています。しばらくしてからお試しください。', '受付停止時の表示。最大200文字']
];

function onOpen(e) {
  SpreadsheetApp.getUi()
    .createMenu(MENU_NAME_)
    .addItem('初期設定', 'menuInitialize_')
    .addItem('フローを検証', 'menuValidate_')
    .addItem('公開', 'menuPublish_')
    .addItem('直前の版に戻す', 'menuRollback_')
    .addSeparator()
    .addItem('受付を停止', 'menuDisable_')
    .addItem('受付を再開', 'menuEnable_')
    .addSeparator()
    .addItem('保存期限を過ぎた履歴を削除', 'menuPurge_')
    .addToUi();
}

// ---------- 共通 ----------

function getAdminSpreadsheet_() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('ACTIVE_SPREADSHEET_NOT_FOUND');
  }
  const config = getRuntimeConfig_();
  if (config.spreadsheetId && config.spreadsheetId !== active.getId()) {
    throw new Error('SPREADSHEET_ID_MISMATCH');
  }
  return active;
}

function runAdminAction_(title, fn) {
  const ui = SpreadsheetApp.getUi();
  try {
    fn(ui);
  } catch (err) {
    const code = String(err && err.message ? err.message : err);
    const known = /^(ACTIVE_SPREADSHEET_NOT_FOUND|SPREADSHEET_ID_MISMATCH|MISSING_SHEET:.+|MISSING_HEADER:.+)$/.test(code);
    ui.alert(
      title,
      known
        ? '処理を中止しました: ' + code + '\n（SPREADSHEET_ID が開いているシートと一致するか、先に「初期設定」を実行済みか確認してください）'
        : '予期しないエラーで処理を中止しました。実行ログを確認してください。',
      ui.ButtonSet.OK
    );
    console.error(JSON.stringify({ code: 'ADMIN_ERROR', action: title, name: String(err && err.name) }));
  }
}

function isRealAdminOk_(response, ui) {
  return response === ui.Button.OK || response === ui.Button.YES;
}

function readEditSheets_(ss) {
  const sSettings = ss.getSheetByName(SHEET_SETTINGS_);
  const sFlow = ss.getSheetByName(SHEET_FLOW_);
  if (!sSettings) {
    throw new Error('MISSING_SHEET:' + SHEET_SETTINGS_);
  }
  if (!sFlow) {
    throw new Error('MISSING_SHEET:' + SHEET_FLOW_);
  }
  const rs = sSettings.getDataRange();
  const rf = sFlow.getDataRange();
  return {
    settingsValues: rs.getValues(),
    settingsFormulas: rs.getFormulas(),
    flowValues: rf.getValues(),
    flowFormulas: rf.getFormulas()
  };
}

function validateEditSheets_(ss) {
  const data = readEditSheets_(ss);
  return validateAndBuildFlow_(data.settingsValues, data.settingsFormulas, data.flowValues, data.flowFormulas);
}

function formatErrors_(errors, limit) {
  const max = limit || 25;
  const lines = [];
  for (let i = 0; i < errors.length && i < max; i++) {
    const e = errors[i];
    lines.push('・[' + e.sheet + '] 行' + e.row + ' / ' + e.column + ' : ' + e.reason);
  }
  if (errors.length > max) {
    lines.push('…ほか ' + (errors.length - max) + ' 件');
  }
  return lines.join('\n');
}

function makeVersionId_(nowMs) {
  const ts = Utilities.formatDate(new Date(nowMs), 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  return 'v' + ts + '_' + Utilities.getUuid().replace(/-/g, '').slice(0, 6);
}

function listPublishedVersions_(ss) {
  const meta = getSheetMeta_(ss, SHEET_PUBLISHED_, PUBLISHED_HEADERS_);
  const lastRow = meta.sheet.getLastRow();
  const out = [];
  if (lastRow < 2) {
    return out;
  }
  const rows = meta.sheet.getRange(2, 1, lastRow - 1, meta.width).getValues();
  const seen = {};
  for (let i = 0; i < rows.length; i++) {
    const ver = normalizeText_(rows[i][meta.colMap.version]);
    if (ver !== '' && !seen[ver]) {
      seen[ver] = true;
      out.push({ version: ver, publishedAt: cellToIso_(rows[i][meta.colMap.published_at]) });
    }
  }
  return out;
}

function withAdminLock_(ui, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(ADMIN_LOCK_WAIT_MS_)) {
    ui.alert('他の処理が実行中です。しばらくして再実行してください。');
    return;
  }
  try {
    fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------- 初期設定 ----------

function ensureSheetWithHeaders_(ss, name, headers, report) {
  let sheet = ss.getSheetByName(name);
  let created = false;
  if (!sheet) {
    sheet = ss.insertSheet(name);
    created = true;
  }
  if (sheet.getLastRow() === 0 && sheet.getLastColumn() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#e8edf2');
    sheet.setFrozenRows(1);
    report.push((created ? '作成: ' : '見出しを設定: ') + name);
    return { sheet: sheet, fresh: true };
  }
  const probeErrors = [];
  const hdr = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];
  buildHeaderIndex_(hdr, headers, name, probeErrors);
  if (probeErrors.length > 0) {
    report.push('【要確認】' + name + ' の見出しが定義と一致しません（上書きしていません）: ' + probeErrors[0].reason);
    return { sheet: sheet, fresh: false, mismatch: true };
  }
  report.push('既存: ' + name);
  return { sheet: sheet, fresh: sheet.getLastRow() <= 1 };
}

function protectAdminSheet_(ss, sheet, report) {
  const existing = sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET);
  if (existing.length > 0) {
    return;
  }
  const p = sheet.protect().setDescription('チャットボット管理領域（手動編集禁止）');
  const owner = ss.getOwner();
  if (!owner) {
    p.setWarningOnly(true);
    report.push('【要確認】' + sheet.getName() + ': オーナーを取得できないため警告のみの保護にしました');
    return;
  }
  try {
    const ownerEmail = owner.getEmail();
    const others = p.getEditors().filter(function (u) {
      return u.getEmail() !== ownerEmail;
    });
    if (others.length > 0) {
      p.removeEditors(others);
    }
    if (p.canDomainEdit()) {
      p.setDomainEdit(false);
    }
  } catch (e) {
    p.setWarningOnly(true);
    report.push('【要確認】' + sheet.getName() + ': 編集者の制限に失敗したため警告のみの保護にしました');
  }
}

function menuInitialize_() {
  runAdminAction_('初期設定', function (ui) {
    const ss = getAdminSpreadsheet_();
    const ans = ui.alert(
      '初期設定',
      '不足している6つのシートと見出し、サンプル設定・サンプルフロー（空のシートのみ）、入力規則、保護を作成します。\n' +
        '既存のデータは上書きしません。続行しますか？',
      ui.ButtonSet.OK_CANCEL
    );
    if (!isRealAdminOk_(ans, ui)) {
      return;
    }
    const report = [];

    const rSettings = ensureSheetWithHeaders_(ss, SHEET_SETTINGS_, SETTINGS_HEADERS_, report);
    if (rSettings.fresh && !rSettings.mismatch) {
      rSettings.sheet.getRange(2, 1, SAMPLE_SETTINGS_ROWS_.length, 3).setValues(SAMPLE_SETTINGS_ROWS_);
      report.push('サンプル設定を入力: ' + SHEET_SETTINGS_ + '（PRIVACY_URL は空欄です。公開前に必ず設定してください）');
    }

    const rFlow = ensureSheetWithHeaders_(ss, SHEET_FLOW_, FLOW_HEADERS_, report);
    if (rFlow.fresh && !rFlow.mismatch) {
      rFlow.sheet.getRange(2, 1, SAMPLE_FLOW_ROWS_.length, FLOW_HEADERS_.length).setValues(SAMPLE_FLOW_ROWS_);
      rFlow.sheet.getRange(2, FLOW_HEADERS_.indexOf('message') + 1, 200, 1).setWrap(true);
      const dvType = SpreadsheetApp.newDataValidation().requireValueInList(ALLOWED_NODE_TYPES_, true).setAllowInvalid(false).build();
      const dvInput = SpreadsheetApp.newDataValidation().requireValueInList(ALLOWED_INPUT_TYPES_, true).setAllowInvalid(false).build();
      const dvReq = SpreadsheetApp.newDataValidation().requireValueInList(['TRUE', 'FALSE'], true).setAllowInvalid(false).build();
      rFlow.sheet.getRange(2, FLOW_HEADERS_.indexOf('type') + 1, 200, 1).setDataValidation(dvType);
      rFlow.sheet.getRange(2, FLOW_HEADERS_.indexOf('input_type') + 1, 200, 1).setDataValidation(dvInput);
      rFlow.sheet.getRange(2, FLOW_HEADERS_.indexOf('required') + 1, 200, 1).setDataValidation(dvReq);
      report.push('サンプルフローと入力規則を設定: ' + SHEET_FLOW_);
    }

    const adminSheets = [
      { name: SHEET_PUBLISHED_, headers: PUBLISHED_HEADERS_ },
      { name: SHEET_SESSIONS_, headers: SESSION_HEADERS_ },
      { name: SHEET_HISTORY_, headers: HISTORY_HEADERS_ },
      { name: SHEET_OPS_, headers: OPS_HEADERS_ }
    ];
    let opsSheet = null;
    for (let i = 0; i < adminSheets.length; i++) {
      const r = ensureSheetWithHeaders_(ss, adminSheets[i].name, adminSheets[i].headers, report);
      if (!r.mismatch) {
        protectAdminSheet_(ss, r.sheet, report);
      }
      if (adminSheets[i].name === SHEET_OPS_ && !r.mismatch) {
        opsSheet = r.sheet;
      }
    }
    if (opsSheet) {
      const opsState = readOpsState_(ss);
      const initial = {};
      if (opsState.values.ACTIVE_VERSION === undefined) {
        initial.ACTIVE_VERSION = '';
      }
      if (opsState.values.DISABLED === undefined) {
        initial.DISABLED = 'FALSE';
      }
      const counterKeys = ['COUNTER_DATE', 'DAILY_STARTS', 'DAILY_SUBMITS', 'START_MINUTE', 'MINUTE_STARTS'];
      for (let i = 0; i < counterKeys.length; i++) {
        if (opsState.values[counterKeys[i]] === undefined) {
          initial[counterKeys[i]] = counterKeys[i].indexOf('DAILY_') === 0 || counterKeys[i] === 'MINUTE_STARTS' ? '0' : '';
        }
      }
      if (Object.keys(initial).length > 0) {
        executeSheetsBatchUpdate_(ss.getId(), buildOpsUpdateRequests_(opsState, initial));
        report.push('運用シートの初期値を設定');
      }
    }

    // 環境確認（値は表示しない。有無のみ）
    const config = getRuntimeConfig_();
    const secretName = 'SESSION_SIGNING_SECRET_' + config.sessionKeyId.toUpperCase();
    report.push('--- 環境確認（値は表示しません）---');
    report.push((config.spreadsheetId ? 'OK  ' : '未設定') + ' SPREADSHEET_ID');
    report.push((config.allowedOrigins.length > 0 ? 'OK  ' : '未設定') + ' ALLOWED_ORIGINS（有効なオリジン ' + config.allowedOrigins.length + ' 件）');
    report.push((getSigningSecretForKeyId_(config.sessionKeyId) ? 'OK  ' : '未設定/不正(32バイト以上必要)') + ' ' + secretName);
    report.push((typeof Sheets !== 'undefined' ? 'OK  ' : '未有効') + ' Advanced Sheets Service');

    ui.alert('初期設定の結果', report.join('\n'), ui.ButtonSet.OK);
  });
}

// ---------- 検証・公開 ----------

function menuValidate_() {
  runAdminAction_('フローを検証', function (ui) {
    const ss = getAdminSpreadsheet_();
    const res = validateEditSheets_(ss);
    if (!res.ok) {
      ui.alert('検証エラー（' + res.errors.length + ' 件）', formatErrors_(res.errors), ui.ButtonSet.OK);
      return;
    }
    ui.alert(
      '検証OK',
      'ステップ数: ' + res.stepCount + '\n公開JSONサイズ: ' + res.totalBytes + ' bytes\n公開版は変更していません。',
      ui.ButtonSet.OK
    );
  });
}

function menuPublish_() {
  runAdminAction_('公開', function (ui) {
    const ss = getAdminSpreadsheet_();
    const first = validateEditSheets_(ss);
    if (!first.ok) {
      ui.alert('検証エラー（' + first.errors.length + ' 件）— 公開版は変更していません', formatErrors_(first.errors), ui.ButtonSet.OK);
      return;
    }
    const s = first.publishedObject.settings;
    const summary =
      'タイトル: ' + s.BOT_TITLE + '\n' +
      '開始ステップ: ' + s.START_NODE_ID + '\n' +
      'ステップ数: ' + first.stepCount + ' / ' + first.totalBytes + ' bytes\n' +
      'プライバシーURL: ' + s.PRIVACY_URL + '\n' +
      'チェックサム: ' + first.checksum.slice(0, 16) + '…\n\n' +
      'この内容を新しい公開版として有効化します。新規会話のみ新版になり、進行中の会話は旧版のままです。';
    if (!isRealAdminOk_(ui.alert('公開の確認', summary, ui.ButtonSet.OK_CANCEL), ui)) {
      return;
    }

    withAdminLock_(ui, function () {
      // 最終確定時に再読み取りし、内容が変わっていれば中止する
      const second = validateEditSheets_(ss);
      if (!second.ok || second.sourceChecksum !== first.sourceChecksum) {
        ui.alert('中止', '確認後にシートが変更されました。公開版は変更していません。もう一度「公開」を実行してください。', ui.ButtonSet.OK);
        return;
      }
      const nowMs = Date.now();
      const version = makeVersionId_(nowMs);
      commitPublishBatch_(ss, version, new Date(nowMs).toISOString(), second.checksum, second.chunks);
      ui.alert('公開しました', '有効版: ' + version, ui.ButtonSet.OK);
      console.log(JSON.stringify({ code: 'PUBLISHED', version: version }));
    });
  });
}

function menuRollback_() {
  runAdminAction_('直前の版に戻す', function (ui) {
    const ss = getAdminSpreadsheet_();
    withAdminLock_(ui, function () {
      const ops = readOpsState_(ss);
      const versions = listPublishedVersions_(ss);
      const active = ops.values.ACTIVE_VERSION || '';
      const idx = versions.map(function (x) { return x.version; }).indexOf(active);
      if (idx < 1) {
        ui.alert('戻せる版がありません', '現在の有効版: ' + (active || '（未設定）'), ui.ButtonSet.OK);
        return;
      }
      const prev = versions[idx - 1];
      if (!loadPublishedFlow_(ss, prev.version)) {
        ui.alert('中止', '直前の版（' + prev.version + '）の検証に失敗しました。有効版は変更していません。', ui.ButtonSet.OK);
        return;
      }
      const ans = ui.alert(
        '直前の版に戻す',
        '現在: ' + active + '\n戻し先: ' + prev.version + '（' + prev.publishedAt + '）\n\n' +
          '新規会話のみ戻し先の版になります。進行中の会話は切り替わりません。',
        ui.ButtonSet.OK_CANCEL
      );
      if (!isRealAdminOk_(ans, ui)) {
        return;
      }
      executeSheetsBatchUpdate_(ss.getId(), buildOpsUpdateRequests_(readOpsState_(ss), { ACTIVE_VERSION: prev.version }));
      ui.alert('戻しました', '有効版: ' + prev.version, ui.ButtonSet.OK);
    });
  });
}

function setDisabledFlag_(title, value, message) {
  runAdminAction_(title, function (ui) {
    const ss = getAdminSpreadsheet_();
    if (!isRealAdminOk_(ui.alert(title, message, ui.ButtonSet.OK_CANCEL), ui)) {
      return;
    }
    withAdminLock_(ui, function () {
      executeSheetsBatchUpdate_(ss.getId(), buildOpsUpdateRequests_(readOpsState_(ss), { DISABLED: value }));
      ui.alert(title, '完了しました（DISABLED=' + value + '）', ui.ButtonSet.OK);
    });
  });
}

function menuDisable_() {
  setDisabledFlag_('受付を停止', 'TRUE', '新規の会話開始と新規回答を停止します。確定済みの同一再送のみ期限内に応答します。');
}

function menuEnable_() {
  setDisabledFlag_('受付を再開', 'FALSE', '受付を再開します。');
}

// ---------- 保存期限を過ぎたデータの削除 ----------

function collectExpiredRows_(ss, cutoffIso) {
  const out = { sessionRows: [], historyRows: [] };
  const sMeta = getSheetMeta_(ss, SHEET_SESSIONS_, SESSION_HEADERS_);
  const sLast = sMeta.sheet.getLastRow();
  if (sLast >= 2) {
    const vals = sMeta.sheet.getRange(2, sMeta.colMap.expires_at + 1, sLast - 1, 1).getValues();
    for (let i = 0; i < vals.length; i++) {
      const iso = cellToIso_(vals[i][0]);
      if (iso !== '' && iso < cutoffIso) {
        out.sessionRows.push(i + 2);
      }
    }
  }
  const hMeta = getSheetMeta_(ss, SHEET_HISTORY_, HISTORY_HEADERS_);
  const hLast = hMeta.sheet.getLastRow();
  if (hLast >= 2) {
    const vals = hMeta.sheet.getRange(2, hMeta.colMap.occurred_at + 1, hLast - 1, 1).getValues();
    for (let i = 0; i < vals.length; i++) {
      const iso = cellToIso_(vals[i][0]);
      if (iso !== '' && iso < cutoffIso) {
        out.historyRows.push(i + 2);
      }
    }
  }
  return { rows: out, sMeta: sMeta, hMeta: hMeta };
}

function buildDeleteRequests_(meta, rowNumbers) {
  const requests = [];
  if (rowNumbers.length === 0) {
    return requests;
  }
  // 連続範囲にまとめ、下の行から削除して行番号のずれを避ける
  const ranges = [];
  let start = rowNumbers[0];
  let prev = rowNumbers[0];
  for (let i = 1; i < rowNumbers.length; i++) {
    if (rowNumbers[i] === prev + 1) {
      prev = rowNumbers[i];
    } else {
      ranges.push([start, prev]);
      start = rowNumbers[i];
      prev = rowNumbers[i];
    }
  }
  ranges.push([start, prev]);
  for (let i = ranges.length - 1; i >= 0; i--) {
    requests.push({
      deleteDimension: {
        range: { sheetId: meta.sheetId, dimension: 'ROWS', startIndex: ranges[i][0] - 1, endIndex: ranges[i][1] }
      }
    });
  }
  return requests;
}

function menuPurge_() {
  runAdminAction_('保存期限を過ぎた履歴を削除', function (ui) {
    const ss = getAdminSpreadsheet_();
    const config = getRuntimeConfig_();
    const cutoffIso = isoSeconds_(Date.now() - config.retentionDays * 86400 * 1000);
    const preview = collectExpiredRows_(ss, cutoffIso);
    const nS = preview.rows.sessionRows.length;
    const nH = preview.rows.historyRows.length;
    if (nS === 0 && nH === 0) {
      ui.alert('削除対象はありません', '基準日時（UTC）: ' + cutoffIso + '（保存期間 ' + config.retentionDays + ' 日）', ui.ButtonSet.OK);
      return;
    }
    const ans = ui.alert(
      '削除の確認（元に戻せません）',
      '基準日時（UTC）: ' + cutoffIso + ' より前（保存期間 ' + config.retentionDays + ' 日）\n' +
        'セッション: ' + nS + ' 行\n履歴: ' + nH + ' 行\n\n' +
        '有効期限を過ぎた会話のみが対象で、稼働中の会話と公開フローは削除しません。\n' +
        '必要ならスプレッドシートのバージョン履歴やバックアップを確認してから実行してください。',
      ui.ButtonSet.OK_CANCEL
    );
    if (!isRealAdminOk_(ans, ui)) {
      return;
    }
    withAdminLock_(ui, function () {
      // ロック取得後に再計算（行番号のずれを防ぐ）
      const cur = collectExpiredRows_(ss, cutoffIso);
      const requests = [];
      const sReq = buildDeleteRequests_(cur.sMeta, cur.rows.sessionRows);
      const hReq = buildDeleteRequests_(cur.hMeta, cur.rows.historyRows);
      // 固定行以外の全行を消せない制約を避けるため、必要時のみ空行を1行確保
      [
        { meta: cur.sMeta, del: cur.rows.sessionRows.length },
        { meta: cur.hMeta, del: cur.rows.historyRows.length }
      ].forEach(function (t) {
        if (t.del > 0 && t.meta.sheet.getMaxRows() - t.del < 2) {
          t.meta.sheet.insertRowsAfter(t.meta.sheet.getMaxRows(), 1);
        }
      });
      sReq.forEach(function (r) { requests.push(r); });
      hReq.forEach(function (r) { requests.push(r); });
      executeSheetsBatchUpdate_(ss.getId(), requests);
      ui.alert(
        '削除しました',
        'セッション: ' + cur.rows.sessionRows.length + ' 行 / 履歴: ' + cur.rows.historyRows.length + ' 行',
        ui.ButtonSet.OK
      );
      console.log(JSON.stringify({ code: 'PURGED', sessions: cur.rows.sessionRows.length, history: cur.rows.historyRows.length }));
    });
  });
}

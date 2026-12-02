/* 刷题题库 · 云同步客户端 v3（纯手动模式）
 * ==========================================================
 * 由 WorkBuddy 附加，不修改应用本身的任何代码。
 *
 * 【v3 的重要变化】同步改成**纯手动**：
 *   **不点按钮就完全不联网。** 没有定时上传、没有启动拉取、没有后台轮询，
 *   连状态上报也去掉了。只有你点左下角「☁ 同步」里的按钮才会发请求。
 *   （唯一的例外是每 4 秒读一次本机数据库的**条数**，只为了在按钮上提示
 *     「有改动待同步」，纯本地、不联网。）
 *
 * 【三个按钮】
 *   ✅ 一键更新         本机 → 云端（含本机的删除），再把云端结果取回来。
 *                       日常只用这个：你在哪台设备上改好了，就在那台点它。
 *   ⬇ 从云端取回       只拉云端，本机改成和云端一致（云端没有的本机数据会丢掉）。
 *                       换手机 / 重装 App 时用。覆盖前会自动备份。
 *   🔀 智能合并         两边取并集，各自多出来的都留着，已删除的不复活。
 *
 * 【删除是怎么保证不再回来的】
 *   1) 每次同步成功后，本机记一份「当时的记录清单」（基线）。
 *   2) 你点「一键更新」时，当场比对本机现状与基线 → 少了的 id 就是被你删掉的，
 *      随请求一起报给云端。
 *   3) 云端把这些 id 记成**删除标记**（只增不减）——此后任何设备再把它传上来
 *      都会被拒收，所以删掉的就是删掉了。重新导入题库会生成新编号，不受影响。
 *   4) 拉取时也会应用云端的删除标记，把本机残留的对应记录一并清掉。
 *
 * 【口令】所有 /api/ 请求都带 X-Sync-Token 头；口令只存本机 localStorage，不写在代码里。
 */
(function () {
  'use strict';

  var TABLES = ['banks', 'questions', 'wrongRecords', 'practiceRecords'];

  /* 只有这两张表参与「删除同步」：题库与题目是用户会主动删的内容。
     错题是软删除（removed 标记）且只增不减，练习记录按模式原地更新，
     都不做删除标记，免得误删。 */
  var TOMB_TABLES = ['banks', 'questions'];

  /* 本地文件（file://）打开时相对路径指向硬盘而不是云端，必须用绝对地址 */
  var CLOUD = 'https://0902e25209b74119ac3eabb4f48fc8b2.app.workbuddy.host';
  var IS_FILE = (location.protocol === 'file:');
  var BASE = IS_FILE ? CLOUD : '';
  var API_SYNC = BASE + '/api/sync';
  var API_STATE = BASE + '/api/state';

  var BADGE_INTERVAL = 4000;   // 只读本机条数给按钮做提示，不联网

  var TOKEN_KEY = 'shuati_sync_token';
  var IDS_KEY = 'shuati_sync_ids';          // 上次同步时的记录清单（基线）
  var PEND_KEY = 'shuati_sync_pending_del';  // 本机已删、云端还没确认的 id
  var BAK_KEY = 'shuati_sync_backup';        // 覆盖前的自动备份

  var dbName = null;
  var busy = false;
  var token = '';
  var authAsked = false;
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) {}

  function log() {
    try { console.log.apply(console, ['[同步]'].concat([].slice.call(arguments))); } catch (e) {}
  }

  function headers(extra) {
    var h = extra || {};
    if (token) h['X-Sync-Token'] = token;
    return h;
  }

  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  function saveToken(t) {
    token = t || '';
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
  }

  function askToken() {
    if (authAsked) return false;
    authAsked = true;
    try {
      var t = window.prompt('请输入同步口令（用于保护你的题库，输入一次即可，以后不用再输）：', '');
      if (t && t.trim()) { saveToken(t.trim()); return true; }
    } catch (e) {}
    return false;
  }

  /* 统一请求封装：401 就清掉旧口令、问一次、再重试 */
  function apiFetch(url, opts) {
    opts = opts || {};
    opts.headers = headers(opts.headers);
    return fetch(url, opts).then(function (r) {
      if (r.status !== 401) return r;
      log('服务器要求口令');
      saveToken('');
      if (askToken()) {
        opts.headers = headers(opts.headers);
        return fetch(url, opts);
      }
      badge('off', '未授权：未输入同步口令');
      return r;
    });
  }

  function hash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function sig(data) {
    try {
      return TABLES.map(function (t) {
        var rows = data[t] || [];
        var ids = [];
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i];
          if (r && r.id != null) ids.push(String(r.id));
        }
        ids.sort();
        return t + ':' + rows.length + ':' + hash(ids.join(','));
      }).join('|');
    } catch (e) {
      return '';
    }
  }

  /* ================= 记录清单（基线）与待上传删除 ================= */

  function idsOf(data) {
    var o = {};
    TABLES.forEach(function (t) {
      o[t] = (data[t] || [])
        .filter(function (r) { return r && r.id != null; })
        .map(function (r) { return String(r.id); })
        .sort();
    });
    return o;
  }

  function loadIds() {
    try { return JSON.parse(lsGet(IDS_KEY) || 'null'); } catch (e) { return null; }
  }

  function saveIds(o) {
    try { lsSet(IDS_KEY, JSON.stringify(o)); } catch (e) {}
  }

  /* 每次同步成功后把清单对齐到当前状态 */
  function syncBaseline(data) { saveIds(idsOf(data)); }

  /* 本机相对基线「少了哪些 id」= 被你删掉的东西（只看会记删除标记的表） */
  function removedSince(cur, prev) {
    var out = {};
    TOMB_TABLES.forEach(function (t) {
      out[t] = [];
      if (!prev || !prev[t]) return;
      var now = {};
      (cur[t] || []).forEach(function (r) { if (r && r.id != null) now[String(r.id)] = 1; });
      (prev[t] || []).forEach(function (id) { if (!now[String(id)]) out[t].push(String(id)); });
    });
    return out;
  }

  function cnt(m) {
    var n = 0;
    TABLES.forEach(function (t) { n += (m && m[t] ? m[t].length : 0); });
    return n;
  }

  /* 本机是不是「一张表都是空的」——被清了浏览器数据的样子。
     这种时候绝不能把「基线里的 id 全都不见了」当成用户删光了题库，
     否则一点同步就会把云端连根清掉。 */
  function isEmptyDevice(data) {
    return TABLES.every(function (t) { return !((data && data[t]) || []).length; });
  }

  function loadPend() {
    var raw = {};
    try { raw = JSON.parse(lsGet(PEND_KEY) || '{}') || {}; } catch (e) { raw = {}; }
    var out = {};
    TABLES.forEach(function (t) {
      var a = raw[t];
      out[t] = Array.isArray(a) ? a.map(String) : [];
    });
    return out;
  }

  function savePend(o) { try { lsSet(PEND_KEY, JSON.stringify(o)); } catch (e) {} }

  function pendAdd(p, add) {
    TABLES.forEach(function (t) {
      var s = {};
      (p[t] || []).forEach(function (id) { s[String(id)] = 1; });
      ((add && add[t]) || []).forEach(function (id) { s[String(id)] = 1; });
      p[t] = Object.keys(s);
    });
    return p;
  }

  function pendClear(p) {
    TABLES.forEach(function (t) { p[t] = []; });
    return p;
  }

  /* 云端的 deleted（{表:{id:时间}}）→ {表:[id]} */
  function tombOf(raw) {
    var out = {};
    TOMB_TABLES.forEach(function (t) { out[t] = Object.keys((raw && raw[t]) || {}); });
    return out;
  }

  /* ================= IndexedDB ================= */

  function openDb(name) {
    return new Promise(function (resolve, reject) {
      var rq = indexedDB.open(name);
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error || new Error('open failed')); };
      rq.onblocked = function () { reject(new Error('blocked')); };
    });
  }

  /* 只读地探测：**绝不建库、绝不删库**。
     以前这里会「盲开」一个不存在的库（=创建空库）再 deleteDatabase 删掉，
     正好和应用自己（Dexie）建库/升级撞车 → 日志里会出现
     「Upgrade 'QuestionBankDB' blocked by other connection」→ 应用读不到数据。 */
  function probe(name) {
    return openDb(name).then(function (db) {
      var hasAll = TABLES.every(function (t) { return db.objectStoreNames.contains(t); });
      db.close();
      return hasAll ? name : null;
    }).catch(function () { return null; });
  }

  function discover() {
    if (dbName) return Promise.resolve(dbName);

    /* 没有 databases() 的环境（个别老浏览器）只能退化成盲试一个已知名字。
       即便如此也不删库：空库留给应用自己去升级即可。 */
    if (!indexedDB.databases) {
      return probe('QuestionBankDB').then(function (n) {
        if (n) dbName = n;
        return n;
      });
    }

    /* 首选：只枚举**已经存在**的库，逐个看表结构对不对 → 完全不碰数据库的创建流程 */
    return indexedDB.databases().then(function (list) {
      var names = (list || []).map(function (i) { return i && i.name; })
                             .filter(function (n) { return !!n; });
      var chain = Promise.resolve(null);
      names.forEach(function (n) {
        chain = chain.then(function (found) { return found ? found : probe(n); });
      });
      return chain;
    }).then(function (n) {
      if (n) dbName = n;
      return n;
    }).catch(function () { return null; });
  }

  function readAll(db) {
    return new Promise(function (resolve) {
      var tables = TABLES.filter(function (t) { return db.objectStoreNames.contains(t); });
      var out = {};
      if (!tables.length) return resolve(out);
      var tx = db.transaction(tables, 'readonly');
      var left = tables.length;
      tables.forEach(function (t) {
        var rq = tx.objectStore(t).getAll();
        rq.onsuccess = function () {
          out[t] = rq.result || [];
          if (--left === 0) resolve(out);
        };
        rq.onerror = function () {
          out[t] = [];
          if (--left === 0) resolve(out);
        };
      });
    });
  }

  function countsOf(db) {
    return new Promise(function (resolve) {
      var tables = TABLES.filter(function (t) { return db.objectStoreNames.contains(t); });
      if (!tables.length) return resolve([]);
      var out = new Array(tables.length);
      var tx = db.transaction(tables, 'readonly');
      var left = tables.length;
      tables.forEach(function (t, i) {
        var rq = tx.objectStore(t).count();
        rq.onsuccess = function () { out[i] = rq.result; if (--left === 0) resolve(out); };
        rq.onerror = function () { out[i] = -1; if (--left === 0) resolve(out); };
      });
    });
  }

  /* 用一份**完整目标状态**覆盖本地（清空重写，同一事务内完成） */
  function replaceLocal(db, data) {
    return new Promise(function (resolve, reject) {
      var tables = TABLES.filter(function (t) { return db.objectStoreNames.contains(t); });
      if (!tables.length) return resolve();
      var tx = db.transaction(tables, 'readwrite');
      tables.forEach(function (t) {
        var store = tx.objectStore(t);
        try { store.clear(); } catch (e) {}
        (data[t] || []).forEach(function (rec) {
          try { store.put(rec); } catch (e) {}
        });
      });
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
  }

  /* 算出「本机最终应该是什么样」。
     drop     = 云端删除标记 + 本机待上传删除（这些一律不要）
     onlyRemote=true  → 只保留云端有的（本机多出来的丢掉）
     onlyRemote=false → 两边并集（同一条以云端为准） */
  function planLocal(local, remote, tomb, pend, onlyRemote) {
    var drop = {}, base = {};

    TABLES.forEach(function (t) {
      drop[t] = {};
      ((tomb && tomb[t]) || []).forEach(function (id) { drop[t][String(id)] = 1; });
      ((pend && pend[t]) || []).forEach(function (id) { drop[t][String(id)] = 1; });

      var m = {};
      if (!onlyRemote) {
        (local[t] || []).forEach(function (r) { if (r && r.id != null) m[String(r.id)] = r; });
      }
      ((remote && remote[t]) || []).forEach(function (r) {
        if (r && r.id != null) m[String(r.id)] = r;    // 云端覆盖本机
      });
      base[t] = m;
    });

    var target = {}, dropped = {};
    TABLES.forEach(function (t) {
      var keep = {};
      Object.keys(base[t]).forEach(function (k) {
        if (!drop[t][k]) keep[k] = base[t][k];
      });
      target[t] = Object.keys(keep).map(function (k) { return keep[k]; });
      dropped[t] = (local[t] || []).filter(function (r) {
        return r && r.id != null && !keep[String(r.id)];
      }).length;
    });
    return { target: target, dropped: dropped };
  }

  function toast(text) {
    try {
      var el = document.createElement('div');
      el.textContent = text;
      el.style.cssText =
        'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;' +
        'background:#1a7f37;color:#fff;font:14px/2.4 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
        'text-align:center;box-shadow:0 -2px 8px rgba(0,0,0,.2)';
      (document.body || document.documentElement).appendChild(el);
    } catch (e) {}
  }

  function badge(state, text) {
    try {
      var id = '__sync_badge__';
      var el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.style.cssText =
          'position:fixed;right:10px;bottom:10px;z-index:2147483646;' +
          'font:12px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
          'padding:4px 10px;border-radius:12px;color:#fff;opacity:.9;' +
          'pointer-events:none;transition:opacity .4s ease';
        (document.body || document.documentElement).appendChild(el);
      }
      el.style.background = ({ ok: '#1a7f37', wait: '#9a6700', off: '#6b7280', warn: '#b42318' })[state] || '#6b7280';
      el.textContent = text;
      el.style.opacity = '.9';
      if (state === 'ok') {
        setTimeout(function () { try { el.style.opacity = '0'; } catch (e) {} }, 3500);
      }
    } catch (e) {}
  }

  function saveBackup(local) {
    try {
      localStorage.setItem(BAK_KEY, JSON.stringify({ at: Date.now(), data: local }));
    } catch (e) { /* 太大就算了，不影响主流程 */ }
  }

  function total(m) {
    var n = 0;
    TABLES.forEach(function (t) { n += ((m && m[t]) || []).length; });
    return n;
  }

  /* ================= 面板 ================= */

  var PANEL_CSS = '' +
    /* 入口按钮直接克隆「题库管理 → 📤 导出全部」那个按钮，外观天然一致；
       这里只补「有待同步删除」时的高亮，以及万一副本挂载失败时的兜底小按钮。 */
    '#sync-entry.pending{background:#fff7e6 !important;color:#9a6700 !important;border-color:#ffd591 !important}' +
    '#sync-fab-fallback{position:fixed;left:10px;bottom:10px;z-index:2147482000;border:0;border-radius:22px;' +
    'padding:9px 15px;background:#fff;color:#1f2328;box-shadow:0 2px 10px rgba(0,0,0,.18);' +
    'cursor:pointer;font:14px/1.4 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '#sync-mask{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:2147483000;display:none;' +
    'align-items:center;justify-content:center;padding:16px}' +
    '#sync-mask.on{display:flex}' +
    '#sync-panel{background:#fff;color:#1f2328;border-radius:14px;width:100%;max-width:540px;max-height:86vh;' +
    'display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.28);overflow:hidden;' +
    'font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '#sync-h{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid #e6e8eb}' +
    '#sync-h b{font-size:16px;flex:1}' +
    '#sync-h button{border:0;background:#f1f3f5;border-radius:8px;padding:5px 10px;cursor:pointer;font-size:13px}' +
    '#sync-b{padding:14px 16px 18px;overflow:auto}' +
    '.sync-row{display:flex;justify-content:space-between;gap:10px;padding:5px 0;font-size:13.5px;color:#374151}' +
    '.sync-row b{color:#111827}' +
    '.sync-box{background:#f7f9fc;border:1px solid #e6e8eb;border-radius:10px;padding:10px 12px;margin-bottom:10px}' +
    '.sync-box.warn{background:#fff7e6;border-color:#ffd591}' +
    '.sync-note{background:#eef6ff;border:1px solid #cfe3ff;color:#1c4f8a;border-radius:10px;' +
    'padding:9px 12px;margin-bottom:10px;font-size:12.8px;line-height:1.7}' +
    '.sync-btns{display:flex;flex-direction:column;gap:9px;margin:12px 0}' +
    '.sync-btns button{border:0;border-radius:10px;padding:12px 14px;cursor:pointer;font-size:14px;text-align:left}' +
    '.sync-up{background:#2563eb;color:#fff;font-weight:600}' +
    '.sync-down{background:#0f766e;color:#fff}' +
    '.sync-merge{background:#f1f3f5;color:#1f2328}' +
    '.sync-btns button:disabled{opacity:.55;cursor:default}' +
    '.sync-hint{color:#6b7280;font-size:12.5px;line-height:1.75;margin-top:6px}' +
    '.sync-st{color:#1a7f37;font-size:12.5px;margin-top:8px;min-height:18px}';

  var pel = {};

  function injectPanel() {
    if (document.getElementById('sync-style')) return;
    var st = document.createElement('style');
    st.id = 'sync-style';
    st.textContent = PANEL_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function buildPanel() {
    if (pel.mask || !document.body) return;
    injectPanel();

    var mask = document.createElement('div');
    mask.id = 'sync-mask';
    mask.innerHTML =
      '<div id="sync-panel">' +
        '<div id="sync-h"><b>☁ 同步管理</b><button type="button" id="sync-close">关闭</button></div>' +
        '<div id="sync-b">' +
          '<div class="sync-note"><b>同步是手动的</b>：不点下面的按钮，它不会联网，' +
            '所以你不用担心它自己乱传、乱覆盖。</div>' +
          '<div class="sync-box" id="sync-cmp">点开即读取…</div>' +
          '<div class="sync-box warn" id="sync-del-box" style="display:none"></div>' +
          '<div class="sync-btns">' +
            '<button type="button" class="sync-up" id="sync-up">✅ 一键更新（本机 → 云端，同步给所有设备）</button>' +
            '<button type="button" class="sync-down" id="sync-down">⬇ 从云端取回（本机改成和云端一样）</button>' +
            '<button type="button" class="sync-merge" id="sync-merge">🔀 智能合并（两边都保留，已删的不复活）</button>' +
          '</div>' +
          '<div class="sync-st" id="sync-st"></div>' +
          '<div class="sync-hint">' +
            '<b>日常只用第一个。</b><br>' +
            '• 删了题库 / 题目，或导入了新题库 → 点「一键更新」，其它设备下次打开点「从云端取回」就一致了。<br>' +
            '• 换了新手机、重装了 App → 点「从云端取回」。<br>' +
            '• 两台设备各自都刷了新题、都想留着 → 点「智能合并」。<br>' +
            '• 删掉的东西不会再被传回来（云端会记住已删除）；重新导入是新的编号，不受影响。<br>' +
            '• 覆盖类操作前会自动备份本机数据，万一出错还能找回。' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);

    mask.addEventListener('click', function (e) { if (e.target === mask) closePanel(); });
    mask.querySelector('#sync-close').addEventListener('click', closePanel);
    mask.querySelector('#sync-up').addEventListener('click', function () { manual('up'); });
    mask.querySelector('#sync-down').addEventListener('click', function () { manual('down'); });
    mask.querySelector('#sync-merge').addEventListener('click', function () { manual('merge'); });

    pel = {
      mask: mask,
      cmp: mask.querySelector('#sync-cmp'),
      delBox: mask.querySelector('#sync-del-box'),
      st: mask.querySelector('#sync-st')
    };
  }

  /* ---------- 入口按钮：挂在「题库管理」页的「📤 导出全部」后面 ---------- */
  var entry = null;          // 里面那个克隆出来的「☁ 同步」按钮
  var mountedOnce = false;   // 有没有成功挂上过（决定要不要显示兜底按钮）

  function updateEntry() {
    if (!entry) return;
    var n = cnt(loadPend());
    entry.textContent = n > 0 ? '☁ 同步 •' + n : '☁ 同步';
    entry.title = n > 0 ? '有 ' + n + ' 条删除还没同步，点这里处理'
                        : '同步 / 更新题库（手动，点了才联网）';
    if (n > 0) entry.classList.add('pending');
    else entry.classList.remove('pending');
  }

  function findExportAll() {
    var btns = document.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || '').replace(/\s+/g, '');
      if (t === '📤导出全部') return btns[i];
    }
    return null;
  }

  function mountEntry() {
    if (!document.body) return;
    if (entry && document.body.contains(entry)) { updateEntry(); return; }

    var anchor = findExportAll();
    if (!anchor || !anchor.parentNode) return;

    if (!entry) {
      /* 克隆「导出全部」按钮 → 自动继承它的 class 与 Vue scoped 属性（data-v-xxx），
         样式和旁边按钮完全一致，不用猜 CSS。克隆不会带事件监听。 */
      entry = anchor.cloneNode(true);
      entry.id = 'sync-entry';
      entry.type = 'button';
      entry.removeAttribute('disabled');
      entry.style.marginLeft = '8px';
      entry.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openPanel();
      });
    }
    entry.className = anchor.className || '';
    if (entry.previousSibling !== anchor) {
      anchor.parentNode.insertBefore(entry, anchor.nextSibling);
    }
    mountedOnce = true;
    updateEntry();

    var fb = document.getElementById('sync-fab-fallback');
    if (fb) fb.style.display = 'none';
  }

  /* 单页应用切路由会重渲染 → 定时补挂（很轻，只查按钮文字） */
  function watchMount() {
    injectPanel();
    mountEntry();
    setInterval(mountEntry, 800);
    /* 万一「导出全部」一直找不到（应用改版等），12 秒后给个兜底按钮，
       不能让同步功能变得够不着。 */
    setTimeout(function () {
      if (mountedOnce || !document.body) return;
      var fb = document.createElement('button');
      fb.id = 'sync-fab-fallback';
      fb.type = 'button';
      fb.textContent = '☁ 同步';
      fb.addEventListener('click', openPanel);
      document.body.appendChild(fb);
      entry = fb;
      updateEntry();
      log('没找到「导出全部」按钮，改用兜底悬浮按钮');
    }, 12000);
  }

  function statLine(label, d) {
    var n = {};
    TABLES.forEach(function (t) { n[t] = (d && d[t] ? d[t].length : 0); });
    return '<div class="sync-row"><span>' + label + '</span><b>' +
      '题库 ' + n.banks + ' · 题目 ' + n.questions + ' · 错题 ' + n.wrongRecords + ' · 练习 ' + n.practiceRecords +
      '</b></div>';
  }

  function setSt(text) { if (pel.st) pel.st.textContent = text; }

  function refreshPanel() {
    if (!pel.cmp) return;
    updateEntry();
    if (!dbName) { pel.cmp.innerHTML = '还没找到题库数据库（先导入一个题库再用同步）。'; return; }
    openDb(dbName).then(function (db) {
      return readAll(db).then(function (local) {
        db.close();
        return apiFetch(API_STATE, { cache: 'no-store' }).then(function (r) {
          if (!r.ok) {
            pel.cmp.innerHTML = '读取云端失败（HTTP ' + r.status + '）' +
              (r.status === 401 ? '：口令不对，请在浏览器里清掉本站数据后重开页面重新输入。' : '。');
            return;
          }
          return r.json().then(function (st) {
            var remote = (st && st.data) || {};
            var tomb = tombOf(st && st.deleted);
            pel.cmp.innerHTML = statLine('本机', local) + statLine('云端', remote) +
              '<div class="sync-row"><span>云端删除记录</span><b>题库 ' +
              (tomb.banks || []).length + ' 条 · 题目 ' + (tomb.questions || []).length + ' 条</b></div>';

            var pend = loadPend();
            var n = cnt(pend);
            if (pel.delBox) {
              if (n > 0) {
                pel.delBox.style.display = '';
                pel.delBox.innerHTML = '<div class="sync-row"><span>⏳ 本机已删、还没同步到云端</span><b>' +
                  '题库 ' + (pend.banks || []).length + ' 条 · 题目 ' + (pend.questions || []).length + ' 条</b></div>' +
                  '<div class="sync-hint">点「一键更新」就会把它们同步到云端。</div>';
              } else {
                pel.delBox.style.display = 'none';
              }
            }
          });
        });
      });
    }).catch(function () { pel.cmp.innerHTML = '读取失败。'; });
  }

  function openPanel() { buildPanel(); pel.mask.classList.add('on'); refreshPanel(); }
  function closePanel() { if (pel.mask) pel.mask.classList.remove('on'); }

  /* ================= 三个按钮 ================= */

  /* 按服务端返回的状态落地：写目标 + 保存基线 */
  function applyState(db, local, st, onlyRemote, okText) {
    var remote = (st && st.data) || {};
    var tomb = tombOf(st && st.deleted);
    var pend = loadPend();
    var plan = planLocal(local, remote, tomb, pend, onlyRemote);

    if (onlyRemote) saveBackup(local);   // 会丢掉本机独有的数据 → 先备份

    return replaceLocal(db, plan.target).then(function () {
      try { db.close(); } catch (e) {}
      syncBaseline(plan.target);
      updateEntry();
      var n = 0;
      TABLES.forEach(function (t) { n += (plan.dropped[t] || 0); });
      setSt('✓ ' + okText + (n > 0 ? '（本机清掉 ' + n + ' 条旧记录）' : '') + '，正在刷新…');
      badge('ok', '✓ ' + okText);
      if (!(window.__shuatiSync && window.__shuatiSync.noReload)) {
        setTimeout(function () { location.reload(); }, 900);
      }
    });
  }

  function hasDeleteMarks(st) {
    return !!(st && typeof st.deleted === 'object' && st.deleted !== null);
  }

  /* 比两边的题库/题目 id 集合是否一致（用来验证「整体替换」到底生效没有） */
  function sameIds(a, b) {
    return TOMB_TABLES.every(function (t) {
      var x = ((a && a[t]) || []).map(function (r) { return String(r && r.id); }).sort();
      var y = ((b && b[t]) || []).map(function (r) { return String(r && r.id); }).sort();
      return x.join(',') === y.join(',');
    });
  }

  function postJson(url, payload) {
    return apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) {
      if (!r.ok) throw new Error('上传失败 HTTP ' + r.status);
      return r.json();
    });
  }

  function manual(kind) {
    if (busy) return Promise.resolve();
    busy = true;

    var btns = pel.mask ? pel.mask.querySelectorAll('.sync-btns button') : [];
    Array.prototype.forEach.call(btns, function (b) { b.disabled = true; });
    setSt('处理中…');

    var db = null;

    return discover()
      .then(function (name) {
        if (!name) throw new Error('没找到题库数据库（先在应用里导入一个题库）');
        return openDb(name);
      })
      .then(function (d) {
        db = d;
        return readAll(db);
      })
      .then(function (local) {
        if (kind !== 'up') {
          /* 只取回：⏬ 从云端取回（本机为准云端）/ 🔀 智能合并（两边并集） */
          return apiFetch(API_STATE, { cache: 'no-store' }).then(function (r) {
            if (!r.ok) throw new Error('读取云端失败 HTTP ' + r.status);
            return r.json().then(function (st) {
              return applyState(db, local, st, kind === 'down',
                kind === 'down' ? '已按云端更新本机' : '已合并两边数据');
            });
          });
        }

        /* ✅ 一键更新：先认删除，再把本机整份合并上传，最后按云端结果落地 */
        var pend = loadPend();
        var removed = isEmptyDevice(local) ? {} : removedSince(local, loadIds());
        if (cnt(removed) > 0) {
          pendAdd(pend, removed);
          savePend(pend);
          log('检测到本机删除 ' + cnt(removed) + ' 条，随本次请求上报');
        }
        var body = { mode: 'merge', data: local };
        if (cnt(pend) > 0) body.deleted = { banks: pend.banks, questions: pend.questions };

        return postJson(API_SYNC, body).then(function (st) {
          if (hasDeleteMarks(st)) {
            var p2 = loadPend(); pendClear(p2); savePend(p2);   // 云端已确认收到删除
            log('已上传（含删除 ' + cnt(pend) + ' 条）');
            return applyState(db, local, st, false, '已按本机更新云端');
          }

          /* ── 服务端还是旧版本（返回里没有删除标记）─────────────────────────
             旧服务端不认识「删除清单」，合并会把删掉的又并回来 —— 这就是
             「删了之后点同步又回来」的原因。退而求其次：改成**整体替换**，
             旧服务端只有这一条路能让删除真正生效。                              */
          log('服务端为旧版本（无删除标记），改用整体替换让删除生效');
          return postJson(API_SYNC, { mode: 'replace', data: local }).then(function (st2) {
            if (!sameIds(st2 && st2.data, local)) {
              /* 连整体替换也没生效 → 说明服务端太旧，必须重新发布 */
              log('整体替换未生效：服务端过旧');
              setSt('✗ 云端还是旧版本，删除无法生效。需要重新发布一次应用（告诉我即可）。');
              badge('warn', '同步服务端需更新');
              return;
            }
            var p3 = loadPend(); pendClear(p3); savePend(p3);
            log('已用整体替换同步（兼容旧服务端）');
            return applyState(db, local, st2, false, '已按本机更新云端（兼容旧服务端）');
          });
        });
      })
      .catch(function (e) {
        setSt('✗ ' + (e && e.message ? e.message : '操作失败'));
        if (db) { try { db.close(); } catch (x) {} db = null; }
      })
      .then(function () {
        busy = false;
        Array.prototype.forEach.call(btns, function (b) { b.disabled = false; });
        updateEntry();
        if (pel.mask && pel.mask.classList.contains('on')) refreshPanel();
      });
  }

  /* ================= 启动（纯本地，不联网） ================= */

  /* 首次运行记一份记录清单，作为「以后你删了什么」的判断依据。
     只在完全没有清单时写一次，之后不会被悄悄改写。 */
  function initBaseline() {
    if (loadIds()) return Promise.resolve();
    return discover().then(function (name) {
      if (!name) return;
      return openDb(name).then(function (db) {
        return readAll(db).then(function (local) {
          db.close();
          syncBaseline(local);
          log('已记录本机记录清单（用于判断你删掉了什么）');
        });
      });
    }).catch(function () {});
  }

  /* 纯本地的「有改动」提示：只读各表**条数**，不联网。
     只用来在按钮上显示「☁ 同步 •N」，点不点由你决定。 */
  function watchLocal() {
    if (!dbName && !loadIds()) return;
    discover().then(function (name) {
      if (!name) return;
      return openDb(name).then(function (db) {
        return countsOf(db).then(function (c) {
          db.close();
          var base = loadIds();
          if (!base) return;
          var baseCounts = TABLES.map(function (t) { return (base[t] || []).length; });
          if (c.join(',') === baseCounts.join(',')) return;
          // 条数变了 → 读一次完整数据，算出真正删掉的 id 并记账
          return openDb(name).then(function (db2) {
            return readAll(db2).then(function (local) {
              db2.close();
              var removed = isEmptyDevice(local) ? {} : removedSince(local, base);
              if (cnt(removed) > 0) {
                var pend = loadPend();
                pendAdd(pend, removed);
                savePend(pend);
              }
              updateEntry();
            });
          });
        });
      });
    }).catch(function () {});
  }

  function boot() {
    watchMount();
    initBaseline().then(function () {
      log('同步为**手动**模式：不点「☁ 同步」里的按钮不会联网');
      setInterval(watchLocal, BADGE_INTERVAL);   // 只更新按钮提示，不联网
    });
  }

  /* 兜底：应用自身还没建库时（例如刚装好还没导入题库），
     按钮也要**立刻**摆出来，不能等。之后每 10 秒本地探一次，一建库就接上。 */
  function bootLazy() {
    watchMount();
    discover().then(function (n) {
      if (n) return boot();
      var tries = 0;
      var t = setInterval(function () {
        tries++;
        discover().then(function (n2) {
          if (n2) { clearInterval(t); boot(); }
          else if (tries >= 30) clearInterval(t);
        });
      }, 10000);
    });
  }

  /* 自检 / 排障用挂载点（不影响正常使用）
     __shuatiSync.status() 看状态；.up() / .down() / .merge() 等价于点那三个按钮；
     自检时可设 __shuatiSync.noReload = true 阻止自动刷新页面。 */
  try {
    window.__shuatiSync = {
      up: function () { return manual('up'); },
      down: function () { return manual('down'); },
      merge: function () { return manual('merge'); },
      noReload: false,
      status: function () {
        return {
          db: dbName,
          pendingDelete: loadPend(),
          baseline: loadIds(),
          busy: busy
        };
      }
    };
  } catch (e) {}

  if (document.readyState === 'complete') setTimeout(bootLazy, 1500);
  else window.addEventListener('load', function () { setTimeout(bootLazy, 1500); });
})();

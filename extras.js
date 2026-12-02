/* extras.js —— 刷题应用的增强脚本（不依赖、不修改打包代码）
 *
 * 只做两件事，都挂在原生界面上，不再有任何悬浮按钮：
 *   ① 答题界面的工具栏里，在「🔒 手动显示答案」**前面**加一个「☆ 收藏本题」星标
 *      （原生页面只在「试题搜索」里能收藏，练习/考试答题时没有）
 *   ② 「选择题库」列表里加一行「⭐ 收藏的题」：点它直接开始刷收藏题
 *      （走的还是应用自带的「⭐ 收藏夹 → 🎯 练习收藏题目」那条路）
 *   另有一个次要的小按钮「⭐ 收藏夹（N）」在星标左边，点开是按科目分组的收藏清单。
 *
 * 与页面解耦：直接读写同一个 IndexedDB（表 banks / questions / wrongRecords / practiceRecords）。
 * 总开关：控制台执行 __xwOff = true 可全部隐藏。
 */
(function () {
  'use strict';
  if (window.__xwLoaded) return;
  window.__xwLoaded = true;

  var TABLES = ['banks', 'questions', 'wrongRecords', 'practiceRecords'];
  var dbName = null;
  var banksMap = {}, qList = [];
  var els = {};   // favBtn / listBtn / rowBtn / mask / body

  /* ---------------- 工具 ---------------- */
  function norm(s) {
    return String(s == null ? '' : s).replace(/[\s\u00a0\u3000]/g, '');
  }
  function log() {
    try { console.log.apply(console, ['[增强]'].concat([].slice.call(arguments))); } catch (e) {}
  }
  function off() { return window.__xwOff === true; }

  function openDb(name) {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(name);
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }

  /* 每次操作单独开一次连接、用完立刻关。
     **绝不像以前那样长期占着一个连接** —— 那会挡住应用自己（Dexie）对数据库的升级，
     日志里会出现「Upgrade blocked by other connection」，应用就读不到数据了。
     同时**绝不建库、绝不删库**：只枚举已经存在的库。 */
  function discover() {
    if (dbName) return Promise.resolve(dbName);
    if (!indexedDB.databases) {
      return Promise.resolve('QuestionBankDB');
    }
    return indexedDB.databases().then(function (list) {
      var names = (list || []).map(function (i) { return i && i.name; })
                             .filter(function (n) { return !!n; });
      var chain = Promise.resolve(null);
      names.forEach(function (n) {
        chain = chain.then(function (found) {
          if (found) return found;
          return openDb(n).then(function (d) {
            var ok = TABLES.every(function (t) { return d.objectStoreNames.contains(t); });
            d.close();
            if (ok) dbName = n;
            return dbName;
          }).catch(function () { return null; });
        });
      });
      return chain;
    }).catch(function () { return null; });
  }

  function getAll(store) {
    return discover().then(function (name) {
      if (!name) return [];
      return openDb(name).then(function (d) {
        return new Promise(function (res) {
          try {
            var req = d.transaction(store, 'readonly').objectStore(store).getAll();
            req.onsuccess = function () { d.close(); res(req.result || []); };
            req.onerror = function () { d.close(); res([]); };
          } catch (e) { d.close(); res([]); }
        });
      });
    });
  }

  function setFav(id, val) {
    return discover().then(function (name) {
      if (!name) return false;
      return openDb(name).then(function (d) {
        return new Promise(function (res) {
          try {
            var tx = d.transaction('questions', 'readwrite');
            var st = tx.objectStore('questions');
            var g = st.get(id);
            g.onsuccess = function () {
              var o = g.result;
              if (!o) return;
              o.favorited = !!val;
              o.updatedAt = Date.now();
              st.put(o);
            };
            tx.oncomplete = function () { d.close(); res(true); };
            tx.onerror = function () { d.close(); res(false); };
            tx.onabort = function () { d.close(); res(false); };
          } catch (e) { d.close(); res(false); }
        });
      });
    });
  }

  /* ---------------- 数据 ---------------- */
  function refresh() {
    return getAll('banks').then(function (bs) {
      banksMap = {};
      (bs || []).forEach(function (b) { banksMap[b.id] = b; });
      return getAll('questions');
    }).then(function (qs) {
      qList = qs || [];
      updateFavBtn();
      updateListBtn();
      updateRowBtn();
      if (els.mask && els.mask.classList.contains('on')) renderPanel();
    });
  }

  function favList() {
    return qList.filter(function (q) { return q.favorited; });
  }

  /* ---------------- 当前题目识别 ---------------- */
  function quizArea() {
    return document.querySelector('.practice-question-area') ||
           document.querySelector('.exam-question-area') ||
           document.querySelector('[class*="question-area"]');
  }

  /* 拿题干文字去题库里比对，最长匹配者即当前题 */
  function currentQuestion() {
    var area = quizArea();
    if (!area) return null;
    var text = norm(area.innerText || '');
    if (text.length < 4) return null;
    var best = null, bestLen = 0;
    for (var i = 0; i < qList.length; i++) {
      var st = norm(qList[i].stem);
      if (st.length < 4) continue;
      if (st.length > bestLen && text.indexOf(st) >= 0) {
        best = qList[i];
        bestLen = st.length;
      }
    }
    return best;
  }

  /* ---------------- 样式 ---------------- */
  var CSS = '' +
    '.xw-tb{border:1px solid #e5e7eb;background:#fff;color:#374151;border-radius:8px;' +
    'padding:4px 10px;font-size:13px;line-height:1.7;cursor:pointer;margin-left:10px;' +
    'flex-shrink:0;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap}' +
    '.xw-tb:hover{background:#f5f7fa}' +
    '#xw-fav{border-color:#fbbf24;color:#b45309}' +
    '#xw-fav.faved{background:#f59e0b;border-color:#f59e0b;color:#fff}' +
    '#xw-fav:disabled{opacity:.45;cursor:default}' +
    '#xw-list{color:#2563eb;border-color:#bfdbfe}' +
    '#xw-row{display:flex;align-items:center;gap:8px;padding:9px 12px;margin:4px 0 8px;' +
    'border:1px dashed #f0b429;background:#fffbeb;border-radius:10px;cursor:pointer;' +
    'font:14px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#92400e}' +
    '#xw-row:hover{background:#fef3c7}' +
    '#xw-row b{font-weight:600}' +
    '#xw-row em{font-style:normal;color:#b45309;font-size:12.5px;margin-left:auto}' +
    '#xw-mask{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:2147483000;display:none;' +
    'align-items:center;justify-content:center;padding:16px}' +
    '#xw-mask.on{display:flex}' +
    '#xw-panel{background:#fff;color:#1f2328;border-radius:14px;width:100%;max-width:620px;max-height:82vh;' +
    'display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.28);' +
    'font:14px/1.55 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '#xw-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid #e6e8eb}' +
    '#xw-head b{font-size:16px;flex:1}' +
    '#xw-head button{border:0;background:#f1f3f5;border-radius:8px;padding:5px 10px;cursor:pointer;font-size:13px}' +
    '#xw-body{overflow:auto;padding:12px 16px 18px}' +
    '.xw-g{margin:10px 0 16px}' +
    '.xw-gh{font-weight:600;color:#2563eb;padding:6px 0 8px;border-bottom:1px dashed #d8dbe0;' +
    'display:flex;justify-content:space-between;gap:8px}' +
    '.xw-gh span{color:#6b7280;font-weight:400;font-size:13px}' +
    '.xw-q{display:flex;gap:10px;padding:9px 0;border-bottom:1px solid #f1f3f5;align-items:flex-start}' +
    '.xw-q p{margin:0;flex:1;color:#374151;font-size:13.5px}' +
    '.xw-q button{border:1px solid #e5e7eb;background:#fff;border-radius:8px;padding:3px 9px;' +
    'cursor:pointer;font-size:12.5px;color:#b91c1c;flex-shrink:0}' +
    '.xw-q button:hover{background:#fef2f2;border-color:#fca5a5}' +
    '#xw-empty{color:#6b7280;text-align:center;padding:26px 0}' +
    '.xw-tip{color:#6b7280;font-size:12.5px;margin-top:10px;line-height:1.7}' +
    '#xw-toast{position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483600;' +
    'background:#1f2328;color:#fff;padding:8px 16px;border-radius:20px;font-size:13.5px;display:none;' +
    'font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '#xw-toast.on{display:block}';

  function injectCss() {
    if (document.getElementById('xw-style')) return;
    var st = document.createElement('style');
    st.id = 'xw-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function toast(msg) {
    var t = document.getElementById('xw-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'xw-toast';
      (document.body || document.documentElement).appendChild(t);
    }
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(t._tm);
    t._tm = setTimeout(function () { t.classList.remove('on'); }, 2000);
  }

  /* ---------------- ① 答题工具栏：☆ 收藏本题 ---------------- */
  function toolbarAnchor() {
    // 「🔒 手动显示答案」那个 label 就是插入点
    var labels = document.querySelectorAll('label');
    for (var i = 0; i < labels.length; i++) {
      if ((labels[i].textContent || '').indexOf('手动显示答案') >= 0) return labels[i];
    }
    return null;
  }

  function mkBtn(id, text, cls) {
    var b = document.createElement('button');
    b.id = id;
    b.type = 'button';
    b.className = 'xw-tb' + (cls ? ' ' + cls : '');
    b.textContent = text;
    return b;
  }

  function mountQuizButtons() {
    var anchor = toolbarAnchor();
    if (!anchor || !anchor.parentNode) {
      if (els.favBtn && els.favBtn.parentNode) els.favBtn.parentNode.removeChild(els.favBtn);
      if (els.listBtn && els.listBtn.parentNode) els.listBtn.parentNode.removeChild(els.listBtn);
      return;
    }
    if (!els.favBtn) {
      els.favBtn = mkBtn('xw-fav', '☆ 收藏本题');
      els.favBtn.title = '收藏 / 取消收藏当前这道题';
      els.favBtn.addEventListener('click', onToggleFav);
    }
    if (!els.listBtn) {
      els.listBtn = mkBtn('xw-list', '⭐ 收藏夹', 'xw-tb2');
      els.listBtn.title = '按科目查看收藏的题目';
      els.listBtn.addEventListener('click', openPanel);
    }
    var p = anchor.parentNode;
    if (els.favBtn.previousSibling !== els.listBtn || els.favBtn.parentNode !== p) {
      p.insertBefore(els.favBtn, anchor);          // 星标紧贴在「手动显示答案」前面
    }
    if (els.listBtn.nextSibling !== els.favBtn || els.listBtn.parentNode !== p) {
      p.insertBefore(els.listBtn, els.favBtn);
    }
    updateFavBtn();
    updateListBtn();
  }

  function updateFavBtn() {
    if (!els.favBtn) return;
    var q = currentQuestion();
    if (q && q.favorited) {
      els.favBtn.textContent = '⭐ 已收藏';
      els.favBtn.classList.add('faved');
    } else {
      els.favBtn.textContent = '☆ 收藏本题';
      els.favBtn.classList.remove('faved');
    }
    els.favBtn.disabled = !q;
    els.favBtn.title = q ? '收藏 / 取消收藏当前这道题' : '没识别出当前题目';
  }

  function updateListBtn() {
    if (!els.listBtn) return;
    var n = favList().length;
    els.listBtn.textContent = '⭐ 收藏夹' + (n ? '（' + n + '）' : '');
  }

  function onToggleFav() {
    var q = currentQuestion();
    if (!q) { toast('没识别出当前题目，请稍后再试'); return; }
    var next = !q.favorited;
    setFav(q.id, next).then(function (ok) {
      if (!ok) { toast('收藏失败，请重试'); return; }
      q.favorited = next;
      updateFavBtn();
      updateListBtn();
      toast(next ? '⭐ 已收藏（' + (banksMap[q.bankId] ? banksMap[q.bankId].name : '本库') + '）'
                 : '已取消收藏');
      if (els.mask && els.mask.classList.contains('on')) renderPanel();
    });
  }

  /* ---------------- ② 选择题库：⭐ 收藏的题 ---------------- */
  /* 锚点 = 练习准备页里「选择题库」那个小标题（h3），把入口插在它正下方。
     注意别用「全选」标签当锚点——这个版本的练习页并没有它。 */
  function bankListBox() {
    var h3s = document.querySelectorAll('h3');
    for (var i = 0; i < h3s.length; i++) {
      if ((h3s[i].textContent || '').indexOf('选择题库') >= 0) {
        return { box: h3s[i].parentNode, after: h3s[i] };
      }
    }
    return null;
  }

  function mountBankRow() {
    var at = bankListBox();
    if (!at || !at.box) {
      if (els.rowBtn && els.rowBtn.parentNode) els.rowBtn.parentNode.removeChild(els.rowBtn);
      return;
    }
    if (!els.rowBtn) {
      els.rowBtn = document.createElement('div');
      els.rowBtn.id = 'xw-row';
      els.rowBtn.addEventListener('click', startFavPractice);
    }
    if (els.rowBtn.previousSibling !== at.after || els.rowBtn.parentNode !== at.box) {
      at.box.insertBefore(els.rowBtn, at.after.nextSibling);
    }
    updateRowBtn();
  }

  function updateRowBtn() {
    if (!els.rowBtn) return;
    var n = favList().length;
    els.rowBtn.innerHTML = '<b>⭐ 收藏的题</b><span>点这里直接开始刷收藏题</span>' +
                           '<em>' + n + ' 道</em>';
  }

  function startFavPractice() {
    var favs = favList();
    if (!favs.length) {
      toast('还没有收藏任何题目 —— 答题时点工具栏里的「☆ 收藏本题」即可');
      return;
    }
    /* 走应用自带那条路：先去「收藏」页，再点「🎯 练习收藏题目」 */
    var links = document.querySelectorAll('a');
    var nav = null;
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || '';
      if (/favorites/.test(href)) { nav = links[i]; break; }
    }
    if (nav) nav.click();
    else { location.hash = '#/favorites'; }

    var tries = 0;
    clearInterval(startFavPractice._t);
    startFavPractice._t = setInterval(function () {
      tries++;
      var btns = document.querySelectorAll('button');
      for (var k = 0; k < btns.length; k++) {
        if ((btns[k].textContent || '').indexOf('练习收藏题目') >= 0) {
          clearInterval(startFavPractice._t);
          btns[k].click();
          toast('开始刷收藏题（共 ' + favs.length + ' 道）');
          return;
        }
      }
      if (tries > 30) {
        clearInterval(startFavPractice._t);
        toast('没找到入口，请手动去「收藏」页点「🎯 练习收藏题目」');
      }
    }, 200);
  }

  /* ---------------- 收藏夹面板（按科目分组） ---------------- */
  function buildPanel() {
    if (els.mask || !document.body) return;
    injectCss();
    var mask = document.createElement('div');
    mask.id = 'xw-mask';
    mask.innerHTML =
      '<div id="xw-panel">' +
        '<div id="xw-head"><b>⭐ 收藏夹</b>' +
          '<button type="button" id="xw-close">关闭</button></div>' +
        '<div id="xw-body"></div>' +
      '</div>';
    document.body.appendChild(mask);
    mask.addEventListener('click', function (e) { if (e.target === mask) closePanel(); });
    mask.querySelector('#xw-close').addEventListener('click', closePanel);
    els.mask = mask;
    els.body = mask.querySelector('#xw-body');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function renderPanel() {
    var favs = favList();
    if (!favs.length) {
      els.body.innerHTML = '<div id="xw-empty">还没有收藏任何题目。<br>' +
        '答题时点工具栏里的「☆ 收藏本题」即可收藏，或点上面的「⭐ 收藏的题」直接开刷。</div>';
      return;
    }
    var groups = {};
    favs.forEach(function (q) {
      var k = q.bankId || '__unknown__';
      (groups[k] = groups[k] || []).push(q);
    });
    var keys = Object.keys(groups).sort(function (a, b) {
      var na = banksMap[a] ? banksMap[a].name : a;
      var nb = banksMap[b] ? banksMap[b].name : b;
      return String(na).localeCompare(String(nb), 'zh');
    });
    var html = '';
    keys.forEach(function (k) {
      var bank = banksMap[k];
      var name = bank ? bank.name : '（题库已删除）';
      var list = groups[k];
      html += '<div class="xw-g"><div class="xw-gh"><em style="font-style:normal">' + esc(name) +
              '</em><span>' + list.length + ' 道</span></div>';
      list.forEach(function (q) {
        var s = String(q.stem || '').replace(/\s+/g, ' ').slice(0, 76);
        html += '<div class="xw-q"><p>' + esc(s) + '</p>' +
                '<button type="button" data-id="' + esc(q.id) + '">取消收藏</button></div>';
      });
      html += '</div>';
    });
    html += '<div class="xw-tip">收藏会随题库一起同步到其它设备。</div>';
    els.body.innerHTML = html;
    Array.prototype.forEach.call(els.body.querySelectorAll('button[data-id]'), function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-id');
        setFav(id, false).then(function (ok) {
          if (!ok) { toast('操作失败'); return; }
          qList.forEach(function (q) { if (q.id === id) q.favorited = false; });
          updateFavBtn(); updateListBtn(); updateRowBtn();
          renderPanel();
          toast('已取消收藏');
        });
      });
    });
  }

  function openPanel() {
    buildPanel();
    if (!els.mask) return;
    renderPanel();
    els.mask.classList.add('on');
  }
  function closePanel() { if (els.mask) els.mask.classList.remove('on'); }

  /* ---------------- ③ 导出优化：手机上弹「分享 / 另存为」 ----------------
     从桌面图标打开的是独立窗口模式，看不到浏览器的下载列表，
     导出的 xlsx 常常「下了但找不到」。这里把导出接到系统分享面板上：
     可以直接发到微信 / 存进「文件」/ 用 WPS 打开。
     只在触屏设备上生效；桌面浏览器保持原来的下载方式。
     **任何一步出问题都会自动退回原来的下载**，绝不会让导出失效。 */
  function installExportHook() {
    if (window.__xwExportHook) return;
    window.__xwExportHook = true;

    var touch = ('ontouchstart' in window) ||
                /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    if (!touch) return;                                   // 电脑上不动，照常下载
    if (!navigator.canShare || !navigator.share) return;   // 不支持分享 → 保持原样

    var lastBlob = null, lastUrl = null;
    var origCreate = URL.createObjectURL;
    URL.createObjectURL = function () {
      var u = origCreate.apply(URL, arguments);
      try { lastBlob = arguments[0]; lastUrl = u; } catch (e) {}
      return u;
    };

    var origDispatch = EventTarget.prototype.dispatchEvent;
    var origClick = HTMLAnchorElement.prototype.click;

    /* 拦截一次「点了下载链接」。返回 true 表示已改走分享面板 */
    function intercept(el, fallback) {
      try {
        var name = el.getAttribute && el.getAttribute('download');
        if (!name || !/\.(xlsx?|csv)$/i.test(name)) return false;
        if (!lastBlob) return false;
        if (el.href && lastUrl && el.href !== lastUrl) return false;

        var f = new File([lastBlob], name,
                         { type: lastBlob.type || 'application/octet-stream' });
        if (!navigator.canShare({ files: [f] })) return false;

        navigator.share({ files: [f], title: name }).catch(function (err) {
          // 用户自己取消 → 什么都不做；其它错误 → 老老实实退回下载
          if (err && err.name === 'AbortError') return;
          try { fallback(); } catch (e) {}
        });
        return true;
      } catch (e) {
        return false;
      }
    }

    EventTarget.prototype.dispatchEvent = function () {
      try {
        var el = this, args = arguments;
        if (el && el.tagName === 'A' && el.hasAttribute && el.hasAttribute('download') &&
            intercept(el, function () { origDispatch.apply(el, args); })) {
          return true;
        }
      } catch (e) {}
      return origDispatch.apply(this, arguments);
    };

    HTMLAnchorElement.prototype.click = function () {
      try {
        var el = this;
        if (el.hasAttribute && el.hasAttribute('download') &&
            intercept(el, function () { origClick.call(el); })) {
          return;
        }
      } catch (e) {}
      return origClick.apply(this, arguments);
    };

    window.__xwExportActive = true;
    log('已启用「导出后直接分享」');
  }

  /* ---------------- 启动 ---------------- */
  function removeAll() {
    ['favBtn', 'listBtn', 'rowBtn'].forEach(function (k) {
      if (els[k] && els[k].parentNode) els[k].parentNode.removeChild(els[k]);
    });
    if (els.mask) els.mask.classList.remove('on');
  }

  var timer = null;
  function sync() {
    if (off()) { removeAll(); return; }
    if (!document.body) return;
    injectCss();
    mountQuizButtons();
    mountBankRow();
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(sync, 400);
  }

  var watched = false;
  function watch() {
    if (watched) return;
    watched = true;
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    // 切题时题干区域只换文本、不触发 childList → 定时兜底刷新星标状态
    setInterval(function () { if (els.favBtn) updateFavBtn(); }, 1200);
  }

  function boot() {
    try { installExportHook(); } catch (e) { log('导出钩子安装失败（不影响导出）', e); }
    discover().then(function (name) {
      if (!name) {
        sync(); watch();
        log('未找到刷题数据库，稍后重试');
        setTimeout(boot, 4000);
        return;
      }
      log('已连接数据库：' + name);
      return refresh().then(function () {
        sync();
        watch();
      });
    }).catch(function (e) { log('初始化失败', e); });
  }

  if (document.readyState === 'complete') setTimeout(boot, 1000);
  else window.addEventListener('load', function () { setTimeout(boot, 1000); });
})();

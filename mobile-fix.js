/*!
 * mobile-fix.js —— 答题防误触补丁
 *
 * 【需求】
 * 「首页/其它页面」保留下拉刷新（想刷新随时能刷），
 * 但「开始练习之后」的答题过程中，下拉刷新会把当前题目和答题进度整个刷掉，
 * 属于误触，必须屏蔽。
 *
 * 【做法】
 * 只在一个条件下拦截：**处于答题/考试界面** 且 **内容已滚到顶部** 且 **单指向下拖**。
 * 其余任何时候（首页、题库管理、设置、错题集、搜索…）完全放行，下拉刷新照常可用。
 *
 * 【如何识别"正在答题"】
 * 答题界面有几个首页不会出现的特征：
 *   · 📋 答题卡      （练习/考试中翻答题卡）
 *   · 📩 交卷        （模拟考试）
 *   · 返回选题        （答题页左上角返回）
 * 用 document.body.innerText 判断 —— 它会自动排除 <script>/<style> 和隐藏元素，
 * 所以打包代码里出现的同名字符串不会造成误判。
 * 结果缓存 300ms，避免手指连续移动时反复计算。
 *
 * 【应急开关】
 * 若某天判据失灵导致首页也刷不了，在浏览器控制台执行：__mfOff = true
 * 即可临时完全关闭本补丁。
 */
(function () {
  'use strict';

  var THRESHOLD = 5;    // 判定为「下拉」的最小位移（px），防抖
  var CACHE_MS = 300;   // 「是否在答题」的判定结果缓存时长
  var QUIZ_RE = /答题卡|交卷|返回选题/;

  /* ================= ① 判断是否处于答题界面 ================= */
  var quizCache = { t: 0, v: false };

  function inQuiz() {
    var now = Date.now();
    if (now - quizCache.t < CACHE_MS) return quizCache.v;
    var txt = '';
    try { txt = (document.body && document.body.innerText) || ''; } catch (e) { txt = ''; }
    quizCache.v = QUIZ_RE.test(txt);
    quizCache.t = now;
    return quizCache.v;
  }

  /* ================= ② CSS 兜底：仅答题时禁用页面级下拉刷新 ================= */
  var lockStyle = null;

  function getLockStyle() {
    if (lockStyle && lockStyle.isConnected) return lockStyle;
    try {
      lockStyle = document.createElement('style');
      lockStyle.setAttribute('data-mobile-fix', 'lock');
      (document.head || document.documentElement).appendChild(lockStyle);
    } catch (e) { lockStyle = null; }
    return lockStyle;
  }

  function syncLock() {
    var el = getLockStyle();
    if (!el) return;
    // 答题时挂上 CSS（Chrome/新版 Safari 直接不触发下拉刷新）；退出答题立刻清空
    var want = inQuiz() ? 'html,body{overscroll-behavior-y:contain !important;}' : '';
    if (el.textContent !== want) el.textContent = want;
  }

  /* 界面切换时同步状态（节流，避免答题过程中频繁计算） */
  var timer = null;
  function scheduleSync() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; syncLock(); }, 600);
  }

  function observe() {
    if (!window.MutationObserver || !document.body) return;
    try {
      new window.MutationObserver(scheduleSync)
        .observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* 忽略 */ }
  }

  /* ================= ③ JS 拦截（主防线，兜住所有浏览器） ================= */
  var startX = 0;
  var startY = 0;
  var active = false;
  var scroller = null;

  /** 找最近的、真正可滚动的祖先元素 */
  function findScroller(node) {
    var el = node;
    while (el && el.nodeType === 1 && el !== document.body && el !== document.documentElement) {
      var st = null;
      try { st = window.getComputedStyle(el); } catch (e) { st = null; }
      if (st) {
        var oy = st.overflowY;
        if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
            el.scrollHeight > el.clientHeight + 1) {
          return el;
        }
      }
      el = el.parentNode;
    }
    return null;
  }

  /** 当前是否已经滚到顶部 */
  function atTop() {
    if (scroller && scroller.isConnected) return scroller.scrollTop <= 0;
    var se = document.scrollingElement || document.documentElement;
    return (se ? se.scrollTop : 0) <= 0 && (window.pageYOffset || 0) <= 0;
  }

  document.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) { active = false; return; }
    var t = e.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    scroller = findScroller(e.target);
    active = true;
  }, { passive: true, capture: true });

  document.addEventListener('touchmove', function (e) {
    if (!active || e.touches.length !== 1) return;
    if (window.__mfOff) return;                 // 应急开关

    var t = e.touches[0];
    var dy = t.clientY - startY;                // >0 = 手指向下移动
    var dx = t.clientX - startX;

    if (dy <= THRESHOLD) return;                // 向上滑（正常往下看题）→ 放行
    if (Math.abs(dx) > dy) return;              // 更像横向滑动 → 放行
    if (!atTop()) return;                       // 内容还能往上滚 → 放行
    if (!inQuiz()) return;                      // ← 不在答题界面：放行，下拉刷新照常可用
    if (e.cancelable) e.preventDefault();       // 答题中 + 顶部 + 下拉 = 误触，拦掉
  }, { passive: false, capture: true });

  document.addEventListener('touchend', function () { active = false; }, { passive: true, capture: true });
  document.addEventListener('touchcancel', function () { active = false; }, { passive: true, capture: true });

  /* ================= 启动 ================= */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { observe(); syncLock(); });
  } else {
    observe();
    syncLock();
  }
})();

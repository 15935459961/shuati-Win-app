#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
刷题题库 · 同步服务
=====================
做两件事：
  1. 静态托管前端（index.html / manifest.json / sw.js / 图标），与原发布一致；
  2. 提供一个极简同步 API，把多台设备的「题库 + 刷题进度」做并集合并后回存。

设计要点
--------
* 只用 Python 标准库，零第三方依赖（沙箱里装依赖容易出问题）。
* 数据落盘到 data/state.json，写入用「临时文件 + 原子替换」，避免写坏。
* 合并是**记录级**的，不是整库覆盖：
    - 按记录 id 去重；
    - wrongRecords：wrongCount 取较大值，lastWrongAt 取较新值（错题只增不减）；
    - questions：favorited 取逻辑或（任一设备收藏过就算收藏）；
    - 其余表：同 id 时取时间字段较新的那条。
  这样任何一台设备上传都不会抹掉另一台设备的进度。
* **删除墓碑（tombstone）**：题库/题目一旦被删，就把 id 记进 state['deleted']。
  之后任何设备再把它合并上来都会被拒收 —— 这是「删了又自己回来」的根治手段。
* /api/ 路径永不缓存，避免离线时拿到过期状态。
"""
import json
import os
import threading
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, 'data')
STATE_FILE = os.path.join(DATA_DIR, 'state.json')
LOCK = threading.Lock()

# ── 访问口令 ──────────────────────────────────────────────────────────────
# 口令单独存放在 token.txt，**不写在任何前端代码里**（前端代码人人可下载）。
# 这样即便别人拿到整个文件夹或发布链接，没有口令也读不到数据。
TOKEN_FILE = os.path.join(ROOT, 'token.txt')


def load_token():
    try:
        with open(TOKEN_FILE, encoding='utf-8') as f:
            return f.read().strip()
    except Exception:
        return ''


TOKEN = load_token()

# 这些路径永远不对外提供（防止口令、源码、数据、说明文档被直接下载）
# 说明：使用说明里写有同步口令，所以也必须封堵，否则等于公开口令。
BLOCKED_PREFIX = ('token.txt', 'server.py', 'data/', 'data', '__pycache__', '使用说明')
BLOCKED_EXACT = {'token.txt', 'server.py', 'data', '使用说明.txt'}

# 需要参与同步的表（与前端 Dexie 的 object store 同名）
SYNC_TABLES = ('banks', 'questions', 'wrongRecords', 'practiceRecords')

# 会记「删除墓碑」的表：这几张是用户会主动删的内容（题库 / 题目）。
# 一旦某条记录被删，就把它的 id 记成墓碑；此后**任何设备**上传合并时都不许把它复活，
# 否则「A 机删掉 → B 机一同步又传回来」的老问题会永远存在。
# 错题/练习记录不做墓碑（删了又答错应当能重新生成，不该被卡住）。
TOMBSTONE_TABLES = ('banks', 'questions')

# 同一条记录两边都有时，各字段怎么合并
FIELD_RULES = {
    'wrongRecords': {'wrongCount': 'max', 'lastWrongAt': 'max'},
    'questions': {'favorited': 'or'},
}
# 用哪个字段判断「谁更新」
NEWER_FIELD = {
    'wrongRecords': 'lastWrongAt',
    'practiceRecords': 'startedAt',
    'questions': 'createdAt',
    'banks': 'createdAt',
}


def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def empty_state():
    return {'version': 0, 'updatedAt': None,
            'deleted': {t: {} for t in SYNC_TABLES},
            'data': {t: [] for t in SYNC_TABLES}}


LOG_FILE = os.path.join(DATA_DIR, 'sync.log')


def append_log(msg):
    """记录客户端上报的同步事件，便于排查「手机到底同步上没有」"""
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        line = '%s  %s' % (now_iso(), str(msg)[:500].replace('\n', ' '))
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except Exception:
        pass


def read_log(tail=200):
    try:
        with open(LOG_FILE, encoding='utf-8') as f:
            return f.read().splitlines()[-tail:]
    except Exception:
        return []


def load_state():
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, encoding='utf-8') as f:
                st = json.load(f)
            if isinstance(st, dict) and isinstance(st.get('data'), dict):
                for t in SYNC_TABLES:
                    st['data'].setdefault(t, [])
                if not isinstance(st.get('deleted'), dict):
                    st['deleted'] = {}
                for t in SYNC_TABLES:
                    st['deleted'].setdefault(t, {})
                return st
        except Exception:
            pass
    return empty_state()


def save_state(st):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = STATE_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(st, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, STATE_FILE)


def _max_val(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if isinstance(a, str) or isinstance(b, str):
        return max(str(a), str(b))
    try:
        return max(a, b)
    except Exception:
        return a


def _merge_pair(name, cur, inc):
    """把 inc 合并进 cur（同一条记录）"""
    rules = FIELD_RULES.get(name, {})
    newer = NEWER_FIELD.get(name)

    # 先算好规则字段的合并值
    fixed = {}
    for f, how in rules.items():
        if how == 'max':
            fixed[f] = _max_val(cur.get(f), inc.get(f))
        elif how == 'or':
            fixed[f] = bool(cur.get(f)) or bool(inc.get(f))

    # 判断哪边更新，用较新的那份做底
    if newer and newer in inc:
        take_inc = str(inc.get(newer) or '') > str(cur.get(newer) or '')
    else:
        take_inc = False

    base = dict(inc) if take_inc else dict(cur)
    base.update(fixed)
    return base


def merge_table(name, server_rows, client_rows, tomb=None):
    """把 client_rows 并入 server_rows；tomb 里的 id 一律不许复活。"""
    tomb = tomb or {}
    out = {}
    for r in server_rows or []:
        if isinstance(r, dict) and r.get('id') is not None:
            out[str(r['id'])] = dict(r)
    for r in client_rows or []:
        if not isinstance(r, dict) or r.get('id') is None:
            continue
        k = str(r['id'])
        if k in tomb:
            # 这条已被删除，客户端再传上来也不收（否则删除永远同步不掉）
            continue
        if k not in out:
            out[k] = dict(r)
        else:
            out[k] = _merge_pair(name, out[k], r)
    # 兜底：墓碑覆盖的记录即便残留在服务端数据里也要剔除
    for k in list(out.keys()):
        if k in tomb:
            out.pop(k, None)
    return list(out.values())


def merge_state(server_data, client_payload, deleted=None):
    deleted = deleted or {}
    merged = {}
    for t in SYNC_TABLES:
        merged[t] = merge_table(t, (server_data or {}).get(t),
                                (client_payload or {}).get(t),
                                (deleted.get(t) or {}))
    return merged


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        # 静音常规访问日志，只保留错误
        if str(args[1] if len(args) > 1 else '').startswith(('4', '5')):
            super().log_message(fmt, *args)

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _no_cache_headers(self):
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')

    def end_headers(self):
        # 允许来自任意来源的调用 —— 这是为了支持「本地文件版」(file://) 也能同步到云端。
        # 真正的访问控制靠 X-Sync-Token 口令，而不是来源限制。
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Sync-Token')
        path = self.path.split('?')[0]
        if path.startswith('/api/') or path.endswith(('sw.js', 'index.html', 'manifest.json', 'sync.js')):
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        super().end_headers()

    # ── 口令校验 ────────────────────────────────────────────────
    def _authorized(self):
        if not TOKEN:
            return True                      # 没设口令则不校验（向后兼容）
        got = (self.headers.get('X-Sync-Token') or '').strip()
        return got == TOKEN

    def _is_blocked(self, path):
        # 中文文件名在 URL 里会被百分号编码，必须解码后再比对，否则形同虚设
        name = unquote(path.lstrip('/'))
        if name in BLOCKED_EXACT:
            return True
        return any(name.startswith(p) for p in BLOCKED_PREFIX)

    def do_OPTIONS(self):
        # 跨源 POST(application/json + 自定义头) 会先发预检请求，必须正确应答
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        path = self.path.split('?')[0]

        # 敏感文件一律不对外提供
        if self._is_blocked(path):
            return self.send_error(404, 'Not Found')

        if path == '/api/ping':
            return self._send_json(200, {'ok': True, 'time': now_iso(), 'auth': bool(TOKEN)})

        if path.startswith('/api/') and not self._authorized():
            return self._send_json(401, {'error': 'unauthorized', 'needToken': True})

        if path == '/api/state':
            with LOCK:
                st = load_state()
            return self._send_json(200, st)
        if path == '/api/log':
            return self._send_json(200, {'lines': read_log()})
        return super().do_GET()

    def do_POST(self):
        path = self.path.split('?')[0]

        if self._is_blocked(path):
            return self.send_error(404, 'Not Found')

        if path.startswith('/api/') and not self._authorized():
            return self._send_json(401, {'error': 'unauthorized', 'needToken': True})

        if path == '/api/log':
            try:
                n = int(self.headers.get('Content-Length') or 0)
                payload = json.loads(self.rfile.read(n).decode('utf-8')) if n else {}
                append_log(payload.get('msg', payload))
                return self._send_json(200, {'ok': True})
            except Exception as e:
                return self._send_json(400, {'error': str(e)})

        if path == '/api/sync':
            try:
                n = int(self.headers.get('Content-Length') or 0)
                raw = self.rfile.read(n) if n else b'{}'
                payload = json.loads(raw.decode('utf-8'))
                if not isinstance(payload, dict):
                    raise ValueError('payload must be object')
            except Exception as e:
                return self._send_json(400, {'error': 'bad request: %s' % e})

            # 三种格式都收：
            #   新：{mode: 'merge'|'replace'|'delete', data: {...}, deleted?: {...}}
            #   旧：{banks: [...], questions: [...], ...}  （视作 merge，兼容已发布的旧客户端）
            mode = 'merge'
            data = payload
            if isinstance(payload.get('data'), dict):
                mode = str(payload.get('mode') or 'merge')
                data = payload['data']
            if mode not in ('merge', 'replace', 'delete'):
                mode = 'merge'

            # 客户端可以顺带报一批「已删除的 id」（放在顶层的 deleted 里）
            client_del = payload.get('deleted') if isinstance(payload.get('deleted'), dict) else {}

            with LOCK:
                st = load_state()
                old_data = st.get('data') or {}
                old_deleted = st.get('deleted') or {}
                ts = now_iso()

                if mode == 'delete':
                    # 只报「删掉了哪些 id」：体积最小、最快、最不容易在关页面时被掐断。
                    # 题库/题目记墓碑，其余表不动（它们本来就是软删除或只增不减）。
                    merged = {t: list(old_data.get(t) or []) for t in SYNC_TABLES}
                    deleted_map = {t: dict(old_deleted.get(t) or {}) for t in SYNC_TABLES}
                    for t in TOMBSTONE_TABLES:
                        kill = set(str(x) for x in (data.get(t) or []) if x is not None)
                        if not kill:
                            continue
                        for k in kill:
                            deleted_map[t][k] = ts
                        merged[t] = [r for r in merged[t]
                                     if not (isinstance(r, dict) and str(r.get('id')) in kill)]
                    replace_at = st.get('replacedAt')

                elif mode == 'replace':
                    # 「以本机为准」：客户端这份数据整体替换云端
                    new_data = {}
                    for t in SYNC_TABLES:
                        new_data[t] = [r for r in (data.get(t) or [])
                                       if isinstance(r, dict) and r.get('id') is not None]

                    # 墓碑**只增不减**：被删过的东西永久不可复活。
                    # 这是「A 机删掉、B 机一同步又传回来」的根治手段。
                    # （重新导入题库会生成新的 uuid，所以不受影响。）
                    deleted_map = {}
                    for t in SYNC_TABLES:
                        d = dict(old_deleted.get(t) or {})
                        if t in TOMBSTONE_TABLES:
                            live = set(str(r['id']) for r in new_data[t])
                            for r in (old_data.get(t) or []):
                                if isinstance(r, dict) and r.get('id') is not None:
                                    k = str(r['id'])
                                    if k not in live:
                                        d[k] = ts
                        deleted_map[t] = d
                    # 顺手把已判死的记录从数据里剔掉，避免「数据有它、墓碑也有它」
                    merged = {}
                    for t in SYNC_TABLES:
                        dead = deleted_map[t]
                        merged[t] = [r for r in new_data[t] if str(r['id']) not in dead]
                    replace_at = ts

                else:
                    # 合并（含客户端上报的删除）
                    deleted_map = {t: dict(old_deleted.get(t) or {}) for t in SYNC_TABLES}
                    for t in TOMBSTONE_TABLES:
                        kill = set(str(x) for x in (client_del.get(t) or []) if x is not None)
                        if not kill:
                            continue
                        live = set(str(r.get('id')) for r in (data.get(t) or [])
                                   if isinstance(r, dict))
                        for k in kill:
                            if k not in live:      # 客户端手上都已经没有的，才算真删
                                deleted_map[t][k] = ts
                    merged = merge_state(old_data, data, deleted_map)
                    replace_at = st.get('replacedAt')

                st = {
                    'version': int(st.get('version') or 0) + 1,
                    'updatedAt': ts,
                    'data': merged,
                    'deleted': deleted_map,
                    'mode': mode,
                    'replacedAt': replace_at,
                }
                save_state(st)

                st = {
                    'version': int(st.get('version') or 0) + 1,
                    'updatedAt': ts,
                    'data': merged,
                    'deleted': deleted_map,
                    'mode': mode,
                    'replacedAt': replace_at,
                }
                save_state(st)
            append_log('sync mode=%s → version %s，%s；墓碑 %s' % (
                mode, st['version'],
                ', '.join('%s %d' % (t, len(st['data'].get(t) or [])) for t in SYNC_TABLES),
                ', '.join('%s %d' % (t, len((st.get('deleted') or {}).get(t) or {}))
                          for t in TOMBSTONE_TABLES)))
            return self._send_json(200, st)

        return self.send_error(404, 'Not Found')


def main():
    port = int(os.environ.get('PORT') or 3000)
    server = ThreadingHTTPServer(('0.0.0.0', port), Handler)
    print('[sync-server] listening on 0.0.0.0:%d  root=%s' % (port, ROOT), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()

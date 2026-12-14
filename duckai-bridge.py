# -*- coding: utf-8 -*-
"""
Мост между curl и плагином Duck.ai (Tampermonkey).

Запуск:   python duckai-bridge.py
Порт:     127.0.0.1:8765 (только локально, наружу не торчит)

Протокол:
  curl POST /ask  {"text": "...", "timeout": 120}
      -> ставит задачу в очередь; плагин её забирает, отправляет в Duck.ai
         и возвращает ответ модели. Ждёт до timeout секунд.
  GET  /poll      -> очередь задач для плагина
  POST /result    {"id": "...", "answer": "..."}  (вызывает плагин)
  GET  /pending   -> отладка: все незавершённые задачи

Пример (PowerShell) — ВАЖНО: тело отправлять UTF-8 байтами, иначе кириллица
в системной кодировке превратится в "??????":
  $body = @{ text = "Сколько 2+2?" } | ConvertTo-Json
  Invoke-RestMethod http://127.0.0.1:8765/ask -Method Post `
    -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
"""
import http.server
import json
import base64
import threading
import uuid

PORT = 8765
JOBS = {}            # id -> {"text", "answer", "event", "claimed_by", "new_chat"}
SESSIONS = {}        # tab_id -> {"last_seen", "name"}
LOCK = threading.Lock()


class Handler(http.server.BaseHTTPRequestHandler):
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/poll":
            with LOCK:
                pending = [
                    {"id": jid, "text": j["text"]}
                    for jid, j in JOBS.items() if j["answer"] is None
                ]
            self._json({"jobs": pending})
        elif self.path == "/sessions":
            import time as _t
            with LOCK:
                # чистим сессии, молчавшие дольше 5 минут
                stale = [tid for tid, s in SESSIONS.items()
                         if _t.time() - s["last_seen"] > 300]
                for tid in stale:
                    del SESSIONS[tid]
                out = [
                    {"tab_id": tid, "name": s.get("name", ""),
                     "alive": _t.time() - s["last_seen"] < 30}
                    for tid, s in SESSIONS.items()
                ]
            self._json({"sessions": out})
        elif self.path == "/pending":
            with LOCK:
                out = [
                    {"id": jid, "text": j["text"],
                     "answered": j["answer"] is not None}
                    for jid, j in JOBS.items()
                ]
            self._json({"jobs": out})
        else:
            self._json({"error": "unknown endpoint"}, 404)

    def do_POST(self):
        import time as _t
        length = int(self.headers.get("Content-Length", 0))
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return self._json({"error": "bad json"}, 400)

        if self.path == "/register":
            tid = data.get("tab_id", "")
            with LOCK:
                SESSIONS[tid] = {"last_seen": _t.time(),
                                 "name": data.get("name", "")}
            return self._json({"ok": True})

        elif self.path == "/claim":
            # атомарная выдача задачи: первая открытая вкладка забирает её,
            # остальные получают null (защита от двойной обработки)
            tid = data.get("tab_id", "")
            with LOCK:
                for jid, j in JOBS.items():
                    if j["answer"] is None and not j.get("claimed_by"):
                        j["claimed_by"] = tid
                        self._json({"job": {"id": jid, "text": j["text"],
                                            "new_chat": j.get("new_chat", False)}})
                        return
                self._json({"job": None})

        elif self.path == "/ask":
            # Кодировка-устойчивый вариант: text_b64 (base64 от UTF-8)
            # переживает любую кодировку оболочки; обычный text тоже поддержан.
            text = data.get("text", "")
            if "text_b64" in data and data["text_b64"]:
                try:
                    text = base64.b64decode(data["text_b64"]).decode("utf-8")
                except Exception:
                    return self._json({"error": "bad text_b64"}, 400)
            jid = uuid.uuid4().hex
            ev = threading.Event()
            with LOCK:
                JOBS[jid] = {"text": text,
                             "answer": None, "event": ev,
                             "claimed_by": None,
                             "new_chat": bool(data.get("new_chat", False))}
            timeout = float(data.get("timeout", 120))
            done = ev.wait(timeout)
            answer = JOBS.get(jid, {}).get("answer")
            self._json({"id": jid, "done": done, "answer": answer})
            with LOCK:
                JOBS.pop(jid, None)

        elif self.path == "/result":
            jid = data.get("id")
            with LOCK:
                job = JOBS.get(jid)
                if job:
                    job["answer"] = data.get("answer", "")
                    job["event"].set()
                    found = True
                else:
                    found = False
            self._json({"ok": found})

        else:
            self._json({"error": "unknown endpoint"}, 404)

    def log_message(self, fmt, *args):
        print("[bridge] %s - %s" % (self.address_string(), fmt % args))


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Duck.ai bridge запущен на http://127.0.0.1:{PORT}")
    print("Остановка: Ctrl+C")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()

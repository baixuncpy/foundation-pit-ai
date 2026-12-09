#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""基坑计算 AI 工具 —— 本地服务（仅 Python 标准库）

功能：
  1. 静态文件服务：把本目录（index.html / js / css / docs）作为网站根目录提供，
     含目录穿越防护、正确 MIME、no-cache（改代码后刷新即生效）。
  2. POST /api/chat：把 OpenAI 兼容请求转发到 DeepSeek 官方接口
     https://api.deepseek.com/chat/completions；API Key 优先从请求头 X-API-Key 读取
     （其次 body.apiKey），仅在内存中转发给官方接口，不写日志、不落盘。
  3. GET /api/health：返回 {ok, version, aiConfigured, model, upstream}，供前端判断
     “本地服务是否可用”，不可用时前端降级为离线演示。
  4. 启动后自动打开浏览器（--no-browser 可关闭）。

用法：
    python server.py                # 127.0.0.1:8765，自动开浏览器
    python server.py --port 9000    # 指定端口
    python server.py --no-browser   # 不自动开浏览器
    python server.py --host 127.0.0.1

安全边界（对应 v3.1 §7.11 的网页版实现）：
  - 只监听 127.0.0.1（本机回环），不对外网开放；
  - Key 不写入任何文件/日志，仅随单次 HTTPS 请求转发；
  - 浏览器端不直接请求 DeepSeek，必须经过本服务；
  - 不提供文件写入、命令执行等任何接口。
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "1.0.0"
BASE_DIR = Path(__file__).resolve().parent
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
UPSTREAM = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/") + "/chat/completions"
DEFAULT_MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat")
UPSTREAM_TIMEOUT = 120  # 秒（与设计文档“单次超时 60s/重试 1 次”的上限一致，模型较慢时留足余量）
MAX_BODY_BYTES = 8 * 1024 * 1024  # 8 MB，防止异常大请求

MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".bat": "text/plain; charset=utf-8",
    ".py": "text/x-python; charset=utf-8",
}

NO_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
}

# 静态文件白名单：只提供网页运行所需类型（不提供 server.py / 启动.bat / 测试脚本等源文件）
STATIC_EXTS = {
    ".html", ".htm", ".css", ".js", ".mjs", ".json", ".md", ".txt", ".csv", ".xml",
    ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
    ".woff", ".woff2", ".ttf", ".pdf", ".doc", ".docx", ".map",
}


def _log(msg: str) -> None:
    """只记录摘要信息（不含 Key、不含提示词正文）。"""
    try:
        sys.stderr.write(msg + "\n")
        sys.stderr.flush()
    except Exception:
        pass


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _error_payload(code: str, message: str, status: int = 400) -> dict:
    return {"error": {"code": code, "message": message, "status": status}}


class Handler(BaseHTTPRequestHandler):
    server_version = "JKaiLocal/" + VERSION
    # 不用 HTTP/1.1 keep-alive，避免长连接卡住浏览器
    protocol_version = "HTTP/1.0"

    # ---------------- 响应辅助 ----------------
    def _send_bytes(self, status: int, body: bytes, content_type: str, extra_headers: dict | None = None) -> None:
        self.send_response(status)
        try:
            self.send_header("Content-Type", content_type)
        except Exception:
            self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in NO_CACHE_HEADERS.items():
            self.send_header(k, v)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        try:
            if self.command != "HEAD":
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, status: int, obj) -> None:
        self._send_bytes(status, _json_bytes(obj), "application/json; charset=utf-8")

    def _send_error_json(self, status: int, code: str, message: str) -> None:
        self._send_json(status, _error_payload(code, message, status))

    # ---------------- 路由 ----------------
    def do_GET(self) -> None:  # noqa: N802
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            if path == "/api/health":
                self._handle_health()
                return
            if path in ("/api/chat", "/api/chat/"):
                # 允许用 GET 探活，但实际调用必须是 POST
                self._send_error_json(405, "METHOD_NOT_ALLOWED", "请使用 POST 调用 /api/chat")
                return
            self._serve_static(path)
        except Exception:
            _log("[static] 异常: " + traceback.format_exc(limit=2))
            self._send_error_json(500, "INTERNAL_ERROR", "本地服务内部错误")

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def do_POST(self) -> None:  # noqa: N802
        try:
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path == "/api/chat":
                self._handle_chat()
                return
            if parsed.path == "/api/health":
                self._handle_health()
                return
            self._send_error_json(404, "NOT_FOUND", "未知接口：" + parsed.path)
        except Exception:
            _log("[post] 异常: " + traceback.format_exc(limit=2))
            self._send_error_json(500, "INTERNAL_ERROR", "本地服务内部错误")

    # ---------------- /api/health ----------------
    def _handle_health(self) -> None:
        env_key = (os.environ.get("DEEPSEEK_API_KEY") or "").strip()
        payload = {
            "ok": True,
            "version": VERSION,
            "aiConfigured": bool(env_key),
            "model": DEFAULT_MODEL,
            "upstream": UPSTREAM,
            "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "note": "aiConfigured 仅表示服务端环境变量是否配置 Key；浏览器端通过请求头 X-API-Key 传入自己的 Key。",
        }
        self._send_json(200, payload)

    # ---------------- /api/chat 转发 ----------------
    def _read_json_body(self) -> tuple[dict | None, dict | None]:
        """读取并解析请求体；返回 (body, error_payload)。"""
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return None, _error_payload("INVALID_REQUEST", "Content-Length 非法", 400)
        if length <= 0:
            return None, _error_payload("INVALID_REQUEST", "请求体为空", 400)
        if length > MAX_BODY_BYTES:
            return None, _error_payload("PAYLOAD_TOO_LARGE", "请求体过大（> 8 MB）", 413)
        try:
            raw = self.rfile.read(length)
            text = raw.decode("utf-8")
            body = json.loads(text)
        except UnicodeDecodeError:
            return None, _error_payload("INVALID_JSON", "请求体不是 UTF-8 文本", 400)
        except json.JSONDecodeError as exc:
            return None, _error_payload("INVALID_JSON", "请求体不是合法 JSON：" + str(exc), 400)
        if not isinstance(body, dict):
            return None, _error_payload("INVALID_JSON", "请求体必须是 JSON 对象", 400)
        return body, None

    def _handle_chat(self) -> None:
        t0 = time.time()
        body, err = self._read_json_body()
        if err:
            self._send_json(err["error"]["status"], err)
            return
        assert body is not None

        # ---- Key：优先请求头，其次 body.apiKey（兼容其他客户端）；绝不落盘/写日志 ----
        api_key = (self.headers.get("X-API-Key") or "").strip()
        if not api_key:
            api_key = str(body.pop("apiKey", "") or "").strip()
        else:
            body.pop("apiKey", None)
        if not api_key:
            self._send_json(400, _error_payload("NO_API_KEY", "请在设置中填写 DeepSeek API Key", 400))
            return
        if len(api_key) > 512:
            self._send_json(400, _error_payload("INVALID_API_KEY", "API Key 过长，请检查是否粘贴错误", 400))
            return

        messages = body.get("messages")
        if not isinstance(messages, list) or not messages:
            self._send_json(400, _error_payload("INVALID_REQUEST", "messages 不能为空", 400))
            return

        model = str(body.get("model") or DEFAULT_MODEL)
        temperature = body.get("temperature", 0.2)
        payload = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "stream": False,
        }
        # 透传 OpenAI 兼容字段（function calling / JSON 输出 / 长度限制）
        for key in ("tools", "tool_choice", "response_format", "max_tokens", "top_p", "stop"):
            if key in body and body[key] is not None:
                payload[key] = body[key]

        req = urllib.request.Request(
            UPSTREAM,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": "Bearer " + api_key,
                "User-Agent": "JKaiLocal/" + VERSION,
            },
            method="POST",
        )

        upstream_body = b""
        upstream_status = 0
        upstream_ctype = "application/json; charset=utf-8"
        try:
            with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as resp:
                upstream_status = resp.getcode()
                upstream_ctype = resp.headers.get("Content-Type") or upstream_ctype
                upstream_body = resp.read()
        except urllib.error.HTTPError as exc:
            # 官方 4xx/5xx：原样返回状态码，并尽量保留官方 error 结构
            upstream_status = exc.code
            upstream_ctype = (exc.headers.get("Content-Type") if exc.headers else None) or upstream_ctype
            try:
                upstream_body = exc.read()
            except Exception:
                upstream_body = b""
            if not upstream_body:
                self._send_json(upstream_status, _error_payload("UPSTREAM_HTTP_" + str(upstream_status), "DeepSeek 接口返回 HTTP " + str(upstream_status), upstream_status))
                self._log_chat(model, upstream_status, None, t0)
                return
        except urllib.error.URLError as exc:
            reason = str(getattr(exc, "reason", exc))
            _log("[ai] 上游不可达: " + reason)
            code = "UPSTREAM_TIMEOUT" if "timed out" in reason.lower() else "UPSTREAM_UNREACHABLE"
            self._send_json(502, _error_payload(code, "无法连接 DeepSeek 官方接口，请检查网络（" + reason + "）", 502))
            self._log_chat(model, 502, None, t0)
            return
        except TimeoutError:
            self._send_json(504, _error_payload("UPSTREAM_TIMEOUT", "DeepSeek 接口响应超时（> %d 秒），请重试" % UPSTREAM_TIMEOUT, 504))
            self._log_chat(model, 504, None, t0)
            return
        except Exception as exc:  # 兜底，避免服务崩溃
            _log("[ai] 转发异常: " + repr(exc))
            self._send_json(502, _error_payload("UPSTREAM_ERROR", "转发 DeepSeek 请求失败：" + str(exc), 502))
            self._log_chat(model, 502, None, t0)
            return

        # 解析 upstream JSON（用于补充 error.code 与统计 token，若解析失败则原样返回）
        data = None
        try:
            data = json.loads(upstream_body.decode("utf-8"))
        except Exception:
            data = None

        if upstream_status >= 400:
            if isinstance(data, dict) and isinstance(data.get("error"), dict):
                emsg = data["error"].get("message") or ("DeepSeek 接口返回 HTTP " + str(upstream_status))
                ecode = data["error"].get("code") or ("HTTP_" + str(upstream_status))
                self._send_json(upstream_status, {"error": {"code": str(ecode), "message": str(emsg), "status": upstream_status, "type": data["error"].get("type", "")}})
            else:
                self._send_json(upstream_status, _error_payload("HTTP_" + str(upstream_status), "DeepSeek 接口返回 HTTP " + str(upstream_status), upstream_status))
            self._log_chat(model, upstream_status, None, t0)
            return

        if data is None:
            # 上游返回非 JSON（极少数情况）：按错误处理，避免前端拿到不可解析内容
            self._send_json(502, _error_payload("UPSTREAM_BAD_JSON", "DeepSeek 返回内容不是合法 JSON", 502))
            self._log_chat(model, 502, None, t0)
            return

        tokens = None
        try:
            tokens = (data.get("usage") or {}).get("total_tokens")
        except Exception:
            tokens = None
        self._send_json(upstream_status, data)
        self._log_chat(model, upstream_status, tokens, t0)

    def _log_chat(self, model: str, status: int, tokens, t0: float) -> None:
        ms = int((time.time() - t0) * 1000)
        _log("[ai] model=%s status=%s tokens=%s ms=%s" % (model, status, tokens if tokens is not None else "-", ms))

    # ---------------- 静态文件 ----------------
    def _serve_static(self, url_path: str) -> None:
        try:
            decoded = urllib.parse.unquote(url_path)
        except Exception:
            decoded = url_path
        if "\x00" in decoded or "\\" in decoded:
            self._send_error_json(400, "BAD_PATH", "非法路径")
            return
        # 先按段检查，拒绝任何 ".." 段（防止 /..%2f..%2f 这类穿越尝试）
        raw_parts = decoded.split("/")
        if any(p == ".." for p in raw_parts):
            self._send_error_json(403, "FORBIDDEN", "禁止访问项目目录之外的文件")
            return
        parts = [p for p in raw_parts if p not in ("", ".")]
        if not parts:
            parts = ["index.html"]
        rel = "/".join(parts)
        if ":" in parts[0]:
            self._send_error_json(403, "FORBIDDEN", "非法路径")
            return
        target = (BASE_DIR / rel).resolve()
        try:
            target.relative_to(BASE_DIR)
        except ValueError:
            self._send_error_json(403, "FORBIDDEN", "禁止访问项目目录之外的文件")
            return
        if not target.is_file():
            self._send_error_json(404, "NOT_FOUND", "文件不存在：" + rel)
            return
        if target.suffix.lower() not in STATIC_EXTS:
            self._send_error_json(403, "FORBIDDEN", "不提供该类型文件：" + target.suffix)
            return

        ctype = MIME_MAP.get(target.suffix.lower())
        if not ctype:
            guessed, _ = mimetypes.guess_type(str(target))
            ctype = (guessed or "application/octet-stream")
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
        try:
            body = target.read_bytes()
        except OSError as exc:
            self._send_error_json(500, "READ_ERROR", "读取文件失败：" + str(exc))
            return
        self._send_bytes(200, body, ctype)

    # 静默处理浏览器断连
    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        return


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _open_browser(host: str, port: int) -> None:
    url = "http://%s:%d/" % (host, port)

    def _run() -> None:
        time.sleep(0.8)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=_run, daemon=True).start()


def main(argv=None) -> int:
    # Windows 控制台中文输出
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass

    parser = argparse.ArgumentParser(description="基坑计算 AI 工具本地服务（静态页面 + DeepSeek 代理）")
    parser.add_argument("--host", default=DEFAULT_HOST, help="监听地址（默认 127.0.0.1，仅本机可访问）")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="端口（默认 8765）")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = parser.parse_args(argv)

    host = args.host
    port = args.port
    if port < 1 or port > 65535:
        _log("[错误] 端口不合法：%s" % port)
        return 2

    # 服务端环境变量 Key 仅用于 health 提示；浏览器端 Key 走 X-API-Key
    env_key = bool((os.environ.get("DEEPSEEK_API_KEY") or "").strip())

    try:
        httpd = Server((host, port), Handler)
    except OSError as exc:
        _log("[错误] 无法监听 %s:%d —— %s" % (host, port, exc))
        _log("       可能端口已被占用：请关闭已打开的服务窗口，或改用  python server.py --port 8766")
        return 1

    url = "http://%s:%d/" % (host, port)
    banner = [
        "=" * 62,
        " 基坑计算 AI 工具 本地服务 v%s" % VERSION,
        " 页面地址 : %s" % url,
        " 健康检查 : %sapi/health" % url,
        " AI 代理  : POST %sapi/chat  →  %s" % (url, UPSTREAM),
        " 服务端 Key: %s（浏览器端 Key 由页面设置，经请求头转发，不落盘）" % ("已配置（环境变量）" if env_key else "未配置（不影响，页面可填）"),
        " 停止服务 : 关闭本窗口 或 按 Ctrl+C",
        "=" * 62,
    ]
    _log("\n".join(banner))

    if not args.no_browser:
        _open_browser(host, port)

    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        _log("\n[提示] 已停止本地服务。")
    finally:
        try:
            httpd.server_close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

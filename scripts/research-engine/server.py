#!/usr/bin/env python3
"""Closure Unified Research Engine Sidecar (SearXNG + Trafilatura + curl_cffi).

Listens strictly on 127.0.0.1:0 with a per-launch random 32-byte hex token
required in header `X-Closure-Token`. Prints a single JSON handshake line to
stdout upon bind:
    {"port": <int>, "token": "<hex>", "pid": <int>, "version": "<str>"}

Zero-zombie lifecycle:
- On Windows, binds the process to a Win32 Job Object with KILL_ON_JOB_CLOSE
  (mirroring Closure's `mineruOwnedJob.py`).
- Watches `sys.stdin` in a background thread; when the parent closes stdin or
  exits/crashes, shuts down cleanly and terminates within <= 2 seconds.
"""

from __future__ import annotations

import ctypes
import hashlib
import hmac
import importlib
import json
import os
import re
import secrets
import signal
import sys
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

VERSION = "0.5.0"
DEFAULT_MAX_FETCH_BYTES = 5 * 1024 * 1024
HARD_MAX_FETCH_BYTES = 15 * 1024 * 1024
MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024
DEFAULT_SEARCH_ENGINES = [
    "bing",
    "duckduckgo",
    "startpage",
    "brave",
    "wikipedia",
    "moegirl",
    "qwant",
    "sogou",
    "baidu",
    "github",
    "arxiv",
]

_SHUTDOWN_LOCK = threading.Lock()
_SHUTDOWN_STARTED = False
_WIN_JOB_HANDLE: Any = None


def _log(msg: str) -> None:
    try:
        sys.stderr.write(f"[research-engine] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _resolve_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def _resolve_settings_path() -> Path:
    env_override = os.environ.get("SEARXNG_SETTINGS_PATH")
    if env_override and Path(env_override).is_file():
        return Path(env_override)
    base = _resolve_base_dir()
    candidate = base / "settings.yml"
    if candidate.is_file():
        return candidate
    return Path(__file__).resolve().parent / "settings.yml"


# Ensure SearXNG uses our local self-contained settings.yml before any import.
os.environ.setdefault("SEARXNG_SETTINGS_PATH", str(_resolve_settings_path()))
os.environ.setdefault("SEARXNG_SECRET", secrets.token_hex(24))


def _install_searx_version_frozen() -> None:
    """Prevent `searx.version` from spawning `git` subprocesses at import time.

    On Windows with piped stdin (watched by `_watch_stdin_eof`), spawning `git`
    inherits handles and can stall indefinitely inside a large repo; in frozen
    Nuitka builds `git` is also absent. SearXNG natively short-circuits git
    probing when `searx.version_frozen` is importable.
    """
    if "searx.version_frozen" in sys.modules:
        return
    mod = types.ModuleType("searx.version_frozen")
    mod.VERSION_STRING = f"closure-{VERSION}"  # type: ignore[attr-defined]
    mod.VERSION_TAG = VERSION  # type: ignore[attr-defined]
    mod.DOCKER_TAG = VERSION  # type: ignore[attr-defined]
    mod.GIT_URL = "https://github.com/AoharuCat/Closure"  # type: ignore[attr-defined]
    mod.GIT_BRANCH = "bundled"  # type: ignore[attr-defined]
    sys.modules["searx.version_frozen"] = mod


_install_searx_version_frozen()


# ── Win32 Job Object (mirrors apps/desktop/client/shell/main/runtime/mineruOwnedJob.py) ──

def _attach_win32_kill_on_close_job() -> None:
    global _WIN_JOB_HANDLE
    if sys.platform != "win32":
        return
    try:
        from ctypes import wintypes as w

        k = ctypes.WinDLL("kernel32", use_last_error=True)

        class Basic(ctypes.Structure):
            _fields_ = [
                ("processTime", ctypes.c_int64),
                ("jobTime", ctypes.c_int64),
                ("flags", w.DWORD),
                ("minimumWorkingSet", ctypes.c_size_t),
                ("maximumWorkingSet", ctypes.c_size_t),
                ("activeProcesses", w.DWORD),
                ("affinity", ctypes.c_size_t),
                ("priority", w.DWORD),
                ("scheduling", w.DWORD),
            ]

        class Io(ctypes.Structure):
            _fields_ = [
                (name, ctypes.c_uint64)
                for name in [
                    "readOps",
                    "writeOps",
                    "otherOps",
                    "readBytes",
                    "writeBytes",
                    "otherBytes",
                ]
            ]

        class Extended(ctypes.Structure):
            _fields_ = [
                ("basic", Basic),
                ("io", Io),
                ("processMemory", ctypes.c_size_t),
                ("jobMemory", ctypes.c_size_t),
                ("peakProcessMemory", ctypes.c_size_t),
                ("peakJobMemory", ctypes.c_size_t),
            ]

        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
        k.CreateJobObjectW.restype = w.HANDLE
        k.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
        k.SetInformationJobObject.restype = w.BOOL
        k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        k.AssignProcessToJobObject.restype = w.BOOL
        k.GetCurrentProcess.argtypes = []
        k.GetCurrentProcess.restype = w.HANDLE
        k.CloseHandle.argtypes = [w.HANDLE]
        k.CloseHandle.restype = w.BOOL

        job = k.CreateJobObjectW(None, None)
        if not job:
            return
        limits = Extended()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok_info = k.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
        if not ok_info:
            k.CloseHandle(job)
            return
        ok_assign = k.AssignProcessToJobObject(job, k.GetCurrentProcess())
        if not ok_assign:
            # May fail on legacy Windows if already assigned to a non-nested job; non-fatal.
            k.CloseHandle(job)
            return
        _WIN_JOB_HANDLE = job
    except Exception as exc:
        _log(f"win32 job object setup skipped: {exc}")


# ── Component 1: SearXNG Meta-Search ──────────────────────────────────────────

_SEARX_INIT_LOCK = threading.Lock()
_SEARX_INITIALIZED = False
_SEARX_INIT_ERROR: str | None = None
_SEARX_PROXY_NETWORK_LOCK = threading.Lock()
_SEARX_PROXY_NETWORKS: dict[str, Any] = {}
_SEARX_FLASK_APP: Any = None

CURATED_ENGINE_NAMES = frozenset(
    {
        "bing",
        "duckduckgo",
        "startpage",
        "brave",
        "qwant",
        "wikipedia",
        "wikidata",
        "moegirl",
        "sogou",
        "baidu",
        "github",
        "arxiv",
    }
)


def _ensure_searxng_initialized() -> tuple[bool, str | None]:
    global _SEARX_INITIALIZED, _SEARX_INIT_ERROR, _SEARX_FLASK_APP
    if _SEARX_INITIALIZED:
        return True, None
    with _SEARX_INIT_LOCK:
        if _SEARX_INITIALIZED:
            return True, None
        try:
            settings_path = _resolve_settings_path()
            os.environ["SEARXNG_SETTINGS_PATH"] = str(settings_path)

            from flask import Flask
            import searx
            import searx.engines
            import searx.network
            import searx.search
            from searx import settings as searx_settings

            if _SEARX_FLASK_APP is None:
                _SEARX_FLASK_APP = Flask("closure_research_engine")

            # Force disable Redis/Valkey/limiter/metrics in-memory as defense in depth.
            if isinstance(searx_settings.get("server"), dict):
                searx_settings["server"]["limiter"] = False
                searx_settings["server"]["image_proxy"] = False
            if isinstance(searx_settings.get("valkey"), dict):
                searx_settings["valkey"]["url"] = False
            if isinstance(searx_settings.get("redis"), dict):
                searx_settings["redis"]["url"] = False
            if isinstance(searx_settings.get("general"), dict):
                searx_settings["general"]["enable_metrics"] = False
                if not searx_settings["general"].get("contact_url"):
                    searx_settings["general"]["contact_url"] = "https://github.com/AoharuCat/Closure"

            # Restrict engine loading strictly to curated high-availability engines so cold
            # initialization takes ~1s instead of importing 350+ unused SearXNG engines.
            all_engines = searx_settings.get("engines", [])
            curated_engines = []
            for entry in all_engines:
                if not isinstance(entry, dict):
                    continue
                name = str(entry.get("name") or "").strip().lower()
                if name in CURATED_ENGINE_NAMES:
                    cloned = dict(entry)
                    cloned["disabled"] = False
                    curated_engines.append(cloned)
            if not curated_engines:
                curated_engines = all_engines

            init_fn = getattr(searx.search, "initialize", None)
            if callable(init_fn):
                try:
                    init_fn(settings_engines=curated_engines, check_network=False, enable_metrics=False)
                except TypeError:
                    try:
                        init_fn(settings_engines=curated_engines, enable_metrics=False)
                    except TypeError:
                        init_fn()
            else:
                if hasattr(searx.network, "initialize"):
                    searx.network.initialize(settings_engines=curated_engines)
                if hasattr(searx.engines, "load_engines"):
                    searx.engines.load_engines(curated_engines)

            _SEARX_INITIALIZED = True
            _SEARX_INIT_ERROR = None
            _log(f"searxng initialized ({len(getattr(searx.engines, 'engines', {}))} engines loaded)")
            return True, None
        except Exception as exc:
            _SEARX_INIT_ERROR = f"{type(exc).__name__}: {exc}"
            _log(f"searxng init failed: {_SEARX_INIT_ERROR}")
            return False, _SEARX_INIT_ERROR


def _get_or_create_proxy_network(proxy_url: str) -> Any | None:
    """Create or reuse a `searx.network.network.Network` configured with `proxy_url`."""
    try:
        from searx.network import network as sn_net

        key = hashlib.sha256(proxy_url.encode("utf-8")).hexdigest()[:16]
        with _SEARX_PROXY_NETWORK_LOCK:
            cached = _SEARX_PROXY_NETWORKS.get(key)
            if cached is not None:
                return cached
            network_cls = getattr(sn_net, "Network", None)
            if network_cls is None:
                return None
            net = None
            for proxies_arg in (
                {"http://": proxy_url, "https://": proxy_url},
                proxy_url,
            ):
                try:
                    net = network_cls(
                        enable_http=False,
                        proxies=proxies_arg,
                        enable_http2=True,
                        retries=1,
                        logger_name=f"closure_proxy_{key[:8]}",
                    )
                    break
                except TypeError:
                    continue
                except Exception:
                    continue
            if net is None:
                return None
            _SEARX_PROXY_NETWORKS[key] = net
            return net
    except Exception as exc:
        _log(f"searxng proxy network creation failed: {exc}")
        return None


def _run_searxng_search(payload: dict[str, Any]) -> dict[str, Any]:
    t0 = time.perf_counter()
    query = str(payload.get("query") or "").strip()
    if not query:
        return {"ok": False, "hits": [], "error": "query is required", "elapsedMs": 0}

    ok_init, init_err = _ensure_searxng_initialized()
    if not ok_init:
        return {
            "ok": False,
            "hits": [],
            "error": f"searxng unavailable: {init_err}",
            "elapsedMs": int((time.perf_counter() - t0) * 1000),
        }

    try:
        import searx.engines as searx_engines
        import searx.network as searx_network
        from searx.search import Search
        from searx.search.models import EngineRef, SearchQuery

        loaded_engines: dict[str, Any] = getattr(searx_engines, "engines", {})
        requested_engines = payload.get("engines")
        requested_categories = payload.get("categories")
        language = str(payload.get("language") or "all").strip() or "all"
        max_results = int(payload.get("maxResults") or 12)
        max_results = max(1, min(max_results, 50))
        timeout_ms = payload.get("timeoutMs")
        timeout_limit: float | None = None
        if timeout_ms is not None:
            try:
                timeout_limit = max(1.0, min(float(timeout_ms) / 1000.0, 30.0))
            except (TypeError, ValueError):
                timeout_limit = 10.0
        else:
            timeout_limit = 10.0

        proxy_url = str(payload.get("proxyUrl") or "").strip() or None

        engine_refs: list[EngineRef] = []
        if isinstance(requested_engines, list) and len(requested_engines) > 0:
            for raw_name in requested_engines:
                name = str(raw_name).strip().lower()
                eng = loaded_engines.get(name)
                if eng is not None:
                    cats = getattr(eng, "categories", None) or ["general"]
                    engine_refs.append(EngineRef(name, cats[0]))
        elif isinstance(requested_categories, list) and len(requested_categories) > 0:
            wanted_cats = {str(c).strip().lower() for c in requested_categories if str(c).strip()}
            for name, eng in loaded_engines.items():
                if getattr(eng, "disabled", False):
                    continue
                eng_cats = {str(c).lower() for c in (getattr(eng, "categories", None) or [])}
                matched = wanted_cats.intersection(eng_cats)
                if matched:
                    engine_refs.append(EngineRef(name, next(iter(matched))))
        else:
            for name in DEFAULT_SEARCH_ENGINES:
                eng = loaded_engines.get(name)
                if eng is not None and not getattr(eng, "disabled", False):
                    cats = getattr(eng, "categories", None) or ["general"]
                    engine_refs.append(EngineRef(name, cats[0]))
            if not engine_refs:
                for name, eng in loaded_engines.items():
                    if not getattr(eng, "disabled", False):
                        cats = getattr(eng, "categories", None) or ["general"]
                        engine_refs.append(EngineRef(name, cats[0]))
                        if len(engine_refs) >= 8:
                            break

        if not engine_refs:
            return {
                "ok": False,
                "hits": [],
                "enginesUsed": [],
                "error": "no matching SearXNG engines available",
                "elapsedMs": int((time.perf_counter() - t0) * 1000),
            }

        # Apply optional per-request proxy cleanly to SearXNG's NETWORKS registry
        proxy_net: Any | None = None
        if proxy_url:
            proxy_net = _get_or_create_proxy_network(proxy_url)

        search_query = SearchQuery(
            query=query,
            engineref_list=engine_refs,
            lang=language,
            safesearch=0,
            pageno=1,
            time_range=None,
            timeout_limit=timeout_limit,
        )

        def _execute_search() -> Any:
            if _SEARX_FLASK_APP is not None:
                with _SEARX_FLASK_APP.test_request_context("/"):
                    return Search(search_query).search()
            return Search(search_query).search()

        # Serialize proxy swap on SearXNG's NETWORKS map when proxyUrl is specified
        if proxy_net is not None:
            from searx.network import network as sn_net

            networks_map = getattr(sn_net, "NETWORKS", None)
            default_name = getattr(sn_net, "DEFAULT_NAME", "default")
            with _SEARX_PROXY_NETWORK_LOCK:
                saved_nets: dict[str, Any] = {}
                if isinstance(networks_map, dict):
                    keys_to_swap = [default_name, *(ref.name for ref in engine_refs)]
                    for k in keys_to_swap:
                        saved_nets[k] = networks_map.get(k)
                        networks_map[k] = proxy_net
                try:
                    result_container = _execute_search()
                finally:
                    if isinstance(networks_map, dict):
                        for k, orig in saved_nets.items():
                            if orig is None:
                                networks_map.pop(k, None)
                            else:
                                networks_map[k] = orig
        else:
            result_container = _execute_search()

        ordered = result_container.get_ordered_results()
        hits: list[dict[str, Any]] = []
        engines_used_set: set[str] = set()
        seen_urls: set[str] = set()

        for item in ordered:
            url = str(item.get("url") or "").strip()
            if not url or url in seen_urls:
                continue
            seen_urls.add(url)
            title = str(item.get("title") or "").strip()
            snippet = str(item.get("content") or item.get("snippet") or "").strip()
            engine = str(item.get("engine") or "").strip()
            item_engines = item.get("engines")
            if isinstance(item_engines, (list, set, tuple)):
                for e in item_engines:
                    if e:
                        engines_used_set.add(str(e))
            if engine:
                engines_used_set.add(engine)
            score_raw = item.get("score")
            hit: dict[str, Any] = {
                "title": title,
                "url": url,
                "snippet": snippet,
                "engine": engine or (next(iter(engines_used_set)) if engines_used_set else "searxng"),
            }
            if isinstance(score_raw, (int, float)):
                hit["score"] = float(score_raw)
            hits.append(hit)
            if len(hits) >= max_results:
                break

        if not engines_used_set:
            engines_used_set = {ref.name for ref in engine_refs}

        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "ok": True,
            "hits": hits,
            "enginesUsed": sorted(engines_used_set),
            "elapsedMs": elapsed_ms,
        }
    except Exception as exc:
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "ok": False,
            "hits": [],
            "error": f"{type(exc).__name__}: {exc}",
            "elapsedMs": elapsed_ms,
        }


# ── Component 2: curl_cffi TLS-Impersonating Fetch ────────────────────────────

_HEADER_CHARSET_RE = re.compile(r"charset\s*=\s*['\"]?([a-zA-Z0-9._-]+)", re.IGNORECASE)
_META_CHARSET_RE = re.compile(
    rb"<meta[^>]+charset\s*=\s*['\"]?\s*([a-zA-Z0-9._-]+)",
    re.IGNORECASE,
)

_CHALLENGE_BODY_MARKERS = (
    "cf-turnstile",
    "cdn-cgi/challenge-platform",
    "_cf_chl_opt",
    "just a moment...",
    "attention required! | cloudflare",
    "checking if the site connection is secure",
    "verify you are human",
    "g-recaptcha",
    "h-captcha",
    "captcha-delivery",
    "px-captcha",
    "datadome",
    "ddos-guard",
)


def _normalize_charset_name(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().strip("'\"").lower()
    if not cleaned:
        return None
    if cleaned in ("gb2312", "gbk", "gb_2312", "gb_2312-80", "x-gbk", "csgb2312"):
        return "gb18030"
    if cleaned in ("shift-jis", "shift_jis", "sjis", "x-sjis"):
        return "cp932"
    if cleaned in ("big5", "big-5", "csbig5"):
        return "big5hkscs"
    if cleaned in ("utf8", "utf-8"):
        return "utf-8"
    return cleaned


def _decode_response_bytes(raw: bytes, content_type: str) -> tuple[str, str]:
    if not raw:
        return "", "utf-8"

    # 1. BOM check
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig", errors="replace"), "utf-8"
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace"), "utf-16"

    candidates: list[str] = []

    # 2. HTTP Content-Type charset
    m_hdr = _HEADER_CHARSET_RE.search(content_type or "")
    if m_hdr:
        norm = _normalize_charset_name(m_hdr.group(1))
        if norm:
            candidates.append(norm)

    # 3. HTML <meta charset=...> sniff (first 8 KiB)
    head = raw[:8192]
    m_meta = _META_CHARSET_RE.search(head)
    if m_meta:
        try:
            meta_cs = _normalize_charset_name(m_meta.group(1).decode("ascii", errors="ignore"))
            if meta_cs and meta_cs not in candidates:
                candidates.append(meta_cs)
        except Exception:
            pass

    for cs in candidates:
        try:
            return raw.decode(cs, errors="strict"), cs
        except (LookupError, UnicodeDecodeError):
            continue

    # 4. charset_normalizer intelligent detection
    try:
        from charset_normalizer import from_bytes

        best = from_bytes(raw).best()
        if best is not None and best.encoding:
            detected = _normalize_charset_name(best.encoding) or best.encoding
            try:
                return str(best), detected
            except Exception:
                pass
    except Exception:
        pass

    # 5. Try first declared charset with replacement, then UTF-8 replacement
    for cs in candidates:
        try:
            return raw.decode(cs, errors="replace"), cs
        except LookupError:
            continue

    return raw.decode("utf-8", errors="replace"), "utf-8"


def _detect_challenge(status: int, headers: dict[str, str], html: str) -> bool:
    lower_headers = {k.lower(): str(v).lower() for k, v in headers.items()}
    if lower_headers.get("cf-mitigated") == "challenge":
        return True
    sample = html[:32768].lower()
    if status in (403, 429, 503):
        if "cloudflare" in lower_headers.get("server", "") and any(
            m in sample for m in ("cf-turnstile", "challenge-platform", "just a moment", "_cf_chl_opt", "attention required")
        ):
            return True
        if any(marker in sample for marker in _CHALLENGE_BODY_MARKERS):
            return True
    # Even on 200, short interstitial challenge pages with strong markers
    if len(html) < 40_000 and any(
        m in sample
        for m in (
            "cdn-cgi/challenge-platform",
            "_cf_chl_opt",
            "attention required! | cloudflare",
            "cf-turnstile",
            "captcha-delivery",
            "px-captcha",
        )
    ):
        return True
    return False


def _run_fetch(payload: dict[str, Any]) -> dict[str, Any]:
    t0 = time.perf_counter()
    url = str(payload.get("url") or "").strip()
    if not url:
        return {"ok": False, "error": "url is required", "elapsedMs": 0}

    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return {"ok": False, "error": f"unsupported or invalid url scheme: {parsed.scheme}", "elapsedMs": 0}

    timeout_ms = payload.get("timeoutMs", 15000)
    try:
        timeout_sec = max(1.0, min(float(timeout_ms) / 1000.0, 60.0))
    except (TypeError, ValueError):
        timeout_sec = 15.0

    impersonate = str(payload.get("impersonate") or "chrome").strip() or "chrome"
    proxy_url = str(payload.get("proxyUrl") or "").strip() or None

    raw_max_bytes = payload.get("maxBytes", DEFAULT_MAX_FETCH_BYTES)
    try:
        max_bytes = max(1024, min(int(raw_max_bytes), HARD_MAX_FETCH_BYTES))
    except (TypeError, ValueError):
        max_bytes = DEFAULT_MAX_FETCH_BYTES

    req_headers: dict[str, str] = {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7,ja;q=0.6",
        "Upgrade-Insecure-Requests": "1",
    }
    caller_headers = payload.get("headers")
    if isinstance(caller_headers, dict):
        for k, v in caller_headers.items():
            if isinstance(k, str) and isinstance(v, str) and k.strip():
                req_headers[k.strip()] = v

    proxies = {"http": proxy_url, "https": proxy_url} if proxy_url else None

    try:
        from curl_cffi import requests as curl_requests

        with curl_requests.Session(impersonate=impersonate) as session:
            resp = session.get(
                url,
                headers=req_headers,
                proxies=proxies,
                timeout=timeout_sec,
                allow_redirects=True,
                max_redirects=8,
                stream=True,
            )
            chunks: list[bytes] = []
            total = 0
            try:
                for chunk in resp.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    remaining = max_bytes - total
                    if remaining <= 0:
                        break
                    if len(chunk) > remaining:
                        chunks.append(chunk[:remaining])
                        total += remaining
                        break
                    chunks.append(chunk)
                    total += len(chunk)
            finally:
                try:
                    resp.close()
                except Exception:
                    pass

            raw_bytes = b"".join(chunks)
            content_type = str(resp.headers.get("content-type") or "")
            html_text, charset = _decode_response_bytes(raw_bytes, content_type)
            headers_dict = {str(k): str(v) for k, v in resp.headers.items()}
            challenge_detected = _detect_challenge(int(resp.status_code), headers_dict, html_text)
            elapsed_ms = int((time.perf_counter() - t0) * 1000)
            return {
                "ok": True,
                "status": int(resp.status_code),
                "finalUrl": str(resp.url or url),
                "contentType": content_type,
                "charset": charset,
                "html": html_text,
                "challengeDetected": challenge_detected,
                "elapsedMs": elapsed_ms,
            }
    except Exception as exc:
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "elapsedMs": elapsed_ms,
        }


# ── Component 3: Trafilatura Main-Content Extraction ──────────────────────────

_CJK_CHAR_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]")
_LATIN_WORD_RE = re.compile(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*")


def _count_words(text: str) -> int:
    if not text:
        return 0
    cjk_count = len(_CJK_CHAR_RE.findall(text))
    non_cjk = _CJK_CHAR_RE.sub(" ", text)
    latin_count = len(_LATIN_WORD_RE.findall(non_cjk))
    return cjk_count + latin_count


def _run_extract(payload: dict[str, Any]) -> dict[str, Any]:
    t0 = time.perf_counter()
    html = payload.get("html")
    if not isinstance(html, str) or not html.strip():
        return {"ok": False, "error": "html is required", "elapsedMs": 0}

    url = str(payload.get("url") or "").strip() or None
    include_tables = bool(payload.get("includeTables", True))
    include_links = bool(payload.get("includeLinks", True))
    favor_recall = bool(payload.get("favorRecall", True))

    try:
        import trafilatura

        markdown = trafilatura.extract(
            html,
            url=url,
            output_format="markdown",
            include_tables=include_tables,
            include_links=include_links,
            include_formatting=True,
            favor_recall=favor_recall,
        )
        meta = trafilatura.extract_metadata(html, default_url=url)
        md_text = (markdown or "").strip()
        elapsed_ms = int((time.perf_counter() - t0) * 1000)

        res: dict[str, Any] = {
            "ok": True,
            "markdown": md_text,
            "wordCount": _count_words(md_text),
            "elapsedMs": elapsed_ms,
        }
        if meta is not None:
            if getattr(meta, "title", None):
                res["title"] = str(meta.title)
            if getattr(meta, "author", None):
                res["author"] = str(meta.author)
            if getattr(meta, "date", None):
                res["date"] = str(meta.date)
            if getattr(meta, "language", None):
                res["language"] = str(meta.language)
            if getattr(meta, "sitename", None):
                res["siteName"] = str(meta.sitename)
        return res
    except Exception as exc:
        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "elapsedMs": elapsed_ms,
        }


# ── Health Check ──────────────────────────────────────────────────────────────

def _probe_module(mod_name: str) -> dict[str, Any]:
    try:
        mod = importlib.import_module(mod_name)
        ver = getattr(mod, "__version__", None) or getattr(mod, "VERSION", None)
        return {"ready": True, **({"version": str(ver)} if ver else {})}
    except Exception as exc:
        return {"ready": False, "error": f"{type(exc).__name__}: {exc}"}


def _build_health() -> dict[str, Any]:
    searx_probe = _probe_module("searx")
    searx_probe["initialized"] = _SEARX_INITIALIZED
    if _SEARX_INIT_ERROR:
        searx_probe["initError"] = _SEARX_INIT_ERROR
    return {
        "ok": True,
        "version": VERSION,
        "pid": os.getpid(),
        "components": {
            "searxng": searx_probe,
            "trafilatura": _probe_module("trafilatura"),
            "curl_cffi": _probe_module("curl_cffi"),
        },
    }


# ── HTTP Server ───────────────────────────────────────────────────────────────

class ResearchEngineServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], token: str) -> None:
        self.auth_token = token
        super().__init__(server_address, ResearchEngineRequestHandler)


class ResearchEngineRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress default stdout/stderr access noise; keep stdout strictly reserved for handshake.
        return

    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(encoded)

    def _verify_token(self) -> bool:
        expected = getattr(self.server, "auth_token", "")
        provided = self.headers.get("X-Closure-Token") or ""
        if not expected or not hmac.compare_digest(provided, expected):
            self._send_json(401, {"ok": False, "error": "unauthorized"})
            return False
        return True

    def _read_json_body(self) -> dict[str, Any] | None:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return {}
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(400, {"ok": False, "error": "invalid Content-Length"})
            return None
        if length < 0 or length > MAX_REQUEST_BODY_BYTES:
            self._send_json(413, {"ok": False, "error": "payload too large"})
            return None
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"invalid JSON: {exc}"})
            return None
        if not isinstance(parsed, dict):
            self._send_json(400, {"ok": False, "error": "JSON body must be an object"})
            return None
        return parsed

    def do_GET(self) -> None:
        if not self._verify_token():
            return
        route = urlparse(self.path).path
        if route == "/health":
            self._send_json(200, _build_health())
            return
        self._send_json(404, {"ok": False, "error": f"not found: {route}"})

    def do_POST(self) -> None:
        if not self._verify_token():
            return
        route = urlparse(self.path).path
        if route == "/shutdown":
            self._send_json(200, {"ok": True, "stopping": True})
            threading.Thread(
                target=_initiate_shutdown,
                args=(self.server, "http-/shutdown"),
                daemon=True,
            ).start()
            return

        payload = self._read_json_body()
        if payload is None:
            return

        if route == "/search":
            res = _run_searxng_search(payload)
            self._send_json(200, res)
            return
        if route == "/fetch":
            res = _run_fetch(payload)
            self._send_json(200, res)
            return
        if route == "/extract":
            res = _run_extract(payload)
            self._send_json(200, res)
            return

        self._send_json(404, {"ok": False, "error": f"not found: {route}"})


def _initiate_shutdown(server: ResearchEngineServer, reason: str) -> None:
    global _SHUTDOWN_STARTED
    with _SHUTDOWN_LOCK:
        if _SHUTDOWN_STARTED:
            return
        _SHUTDOWN_STARTED = True
    _log(f"shutting down ({reason})")

    def _hard_exit() -> None:
        time.sleep(1.5)
        os._exit(0)

    threading.Thread(target=_hard_exit, daemon=True).start()
    try:
        server.shutdown()
    except Exception:
        pass


def _watch_stdin_eof(server: ResearchEngineServer) -> None:
    """Exit immediately when parent process closes stdin or crashes."""
    try:
        stream = getattr(sys.stdin, "buffer", sys.stdin)
        if stream is None:
            return
        while True:
            chunk = stream.read(64)
            if not chunk:
                break
    except Exception:
        pass
    _initiate_shutdown(server, "stdin-eof")


def main() -> int:
    _attach_win32_kill_on_close_job()
    token = secrets.token_hex(32)
    server = ResearchEngineServer(("127.0.0.1", 0), token)
    port = int(server.server_address[1])

    def _handle_signal(signum: int, _frame: Any) -> None:
        threading.Thread(
            target=_initiate_shutdown,
            args=(server, f"signal-{signum}"),
            daemon=True,
        ).start()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _handle_signal)
            except Exception:
                pass

    stdin_watcher = threading.Thread(target=_watch_stdin_eof, args=(server,), daemon=True)
    stdin_watcher.start()

    # Handshake line: strictly single-line JSON on stdout, flushed immediately.
    handshake = json.dumps(
        {"port": port, "token": token, "pid": os.getpid(), "version": VERSION},
        separators=(",", ":"),
    )
    sys.stdout.write(handshake + "\n")
    sys.stdout.flush()

    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        try:
            server.server_close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

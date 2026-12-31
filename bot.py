from __future__ import annotations

import asyncio
import ast
from concurrent.futures import ThreadPoolExecutor, as_completed
import contextvars
import copy
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import html
import http.cookiejar
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import inspect
import io
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
import urllib.error
import urllib.parse
from urllib import request as urlrequest
import zipfile

import firebase_admin
from firebase_admin import credentials, db as firebase_db
import qrcode
from telegram import (
    BotCommand,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    ReplyKeyboardMarkup,
    Update,
    WebAppInfo,
)
from telegram.error import Conflict, TelegramError
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ─── CONFIG (FORCE-SUBSCRIBE, ADMIN, WALLET & MINI WEB) ───
ADMIN_CHAT_ID = int(os.environ.get("ADMIN_CHAT_ID", "8053042225"))
BUY_ACCOUNT_BOT = os.environ.get("BUY_ACCOUNT_BOT", "@gbx_cpn_bot").strip()
SUPPORT_BOT_URL = os.environ.get("SUPPORT_BOT_URL", "https://t.me/gbx_support_bot").strip()
MERCHANT_NAME = os.environ.get("MERCHANT_NAME", "Merchant").strip()
DEFAULT_MINI_WEB_URL = "https://swiggy-order-bot-production.up.railway.app/"
MINI_WEB_URL = os.environ.get("MINI_WEB_URL", "").strip()
FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "gbxswiggyorderbot").strip()
FIREBASE_DB_URL = os.environ.get("FIREBASE_DB_URL", "").strip().rstrip("/")
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

IST = timezone(timedelta(hours=5, minutes=30))
MIN_WALLET_TOPUP = 15.0
MAX_WALLET_TOPUP = 50000.0
MAX_UTR_ATTEMPTS = 3
UTR_RECHECK_COOLDOWN_SECONDS = 10
PAYMENT_SESSION_TTL_SECONDS = 15 * 60
MAX_ZIP_FILES = 500
MAX_ZIP_UNCOMPRESSED_BYTES = 25 * 1024 * 1024
PROXY_CACHE_TTL_SECONDS = 5.0
MAX_QR_TEXT_LEN = 2048

UPI_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$")
UTR_RE = re.compile(r"^\d{12}$")
UPI_PKG_RE = re.compile(r"^[a-zA-Z0-9._]{1,128}$")

# ─── CONCURRENCY LOCKS & PER-ACCOUNT COOKIE JARS ───
_MEM_LOCK = threading.RLock()
_CACHE_LOCK = threading.Lock()
_PROXY_CACHE_LOCK = threading.Lock()
_WALLET_LOCK = threading.RLock()
_COUPON_LOCK = threading.RLock()
_DEPOSIT_LOCK = threading.RLock()
_ACCOUNT_LOCKS_GUARD = threading.Lock()
_ACCOUNT_LOCKS: Dict[str, threading.Lock] = {}
_COOKIE_JARS_GUARD = threading.Lock()
_ACCOUNT_COOKIE_JARS: Dict[str, http.cookiejar.CookieJar] = {}
_proxy_pool_cache: Dict[str, Any] = {"list": [], "expires_at": 0.0, "loaded": False}

SWIGGY_BASES = {
    "profile": "https://profile.swiggy.com",
    "disc": "https://disc.swiggy.com",
    "chkout": "https://chkout.swiggy.com",
    "payments": "https://payments.swiggy.com",
    "maps": "https://maps.swiggy.com",
    "dash": "https://dash.swiggy.com",
    "pos": "https://pos.swiggy.com",
}

LATE_NIGHT_OFFER_PAGE = "https://events.swiggy.com/pick-your-late-night-offer?utm_source=app&utm_medium=share"
LATE_NIGHT_NOTIFY_URL = "https://events.swiggy.com/api/notify"
BREAKFAST_OFFER_PAGE = "https://events.swiggy.com/book-your-offer?utm_source=app&utm_medium=share"
BREAKFAST_NOTIFY_URL = "https://events.swiggy.com/api/notify"
BREAKFAST_SLOT_VALUE = 4  # 1, 2, 3, 4 (4th breakfast offer)
BREAKFAST_EVENT_UA = (
    "Mozilla/5.0 (Linux; Android 15; V2356 Build/AP3A.240905.015.A2; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 "
    "Chrome/159.0.8154.107 Mobile Safari/537.36"
)

NYE_OFFER_PAGE = "https://events.swiggy.com/new-year-party-pass?utm_source=app&utm_medium=share"
NYE_NOTIFY_URL = "https://events.swiggy.com/api/notify"
NYE_CAMPAIGN_ID = "new-year-party-pass"
NYE_SLOT_VALUE = 1
NYE_EVENT_UA = (
    "Mozilla/5.0 (Linux; Android 16; CPH2585 Build/TP1A.220905.001; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 "
    "Chrome/153.0.8010.36 Mobile Safari/537.36"
)


EVENT_UA = (
    "Mozilla/5.0 (Linux; Android 16; CPH2585 Build/TP1A.220905.001; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 "
    "Chrome/153.0.8010.36 Mobile Safari/537.36"
)

ANDROID_PROFILES = [
    {
        "device_model": "Pixel 8 Pro",
        "os_version": "14",
        "build_id": "AP2A.240905.003",
        "app_version": "4.68.0",
        "user_agent": "Swiggy-Android/4.68.0 (Android 14; Pixel 8 Pro; build AP2A.240905.003)",
    },
    {
        "device_model": "OnePlus 12R",
        "os_version": "14",
        "build_id": "CPH2585_14.0.0.830",
        "app_version": "4.68.0",
        "user_agent": "Swiggy-Android/4.68.0 (Android 14; OnePlus 12R; build CPH2585_14.0.0.830)",
    },
    {
        "device_model": "Galaxy S24 Ultra",
        "os_version": "14",
        "build_id": "UP1A.231005.007",
        "app_version": "4.67.2",
        "user_agent": "Swiggy-Android/4.67.2 (Android 14; SM-S928B; build UP1A.231005.007)",
    },
]

CHANNELS: Dict[str, Dict[str, str]] = {
    "-1003332858806": {"name": "📢 GBX LOOT", "url": "https://t.me/+6ByfGDRBKgsxMjZl"},
    "-1003630519339": {"name": "📢 GBX EARN", "url": "https://t.me/+OWrCoeF-JutmNjg1"},
    "-1003197501531": {"name": "📢 GBX ZONE", "url": "https://t.me/+f2mWfDs6EUIxYTBl"},
    "-1003862251237": {"name": "💬 Join Group Chat (GC)", "url": "https://t.me/+O_-kEF2f5f1kMjdl"},
}

MENU_TEXT_WALLET = "💰 Wallet"
MENU_TEXT_BUY = "🛒 Buy Account"
MENU_TEXT_BULK_LOGIN = "📥 Bulk Login"
MENU_TEXT_BULK_EXPORT = "📤 Bulk Export"
MENU_TEXT_WEB = "🚀 Open GBX Swiggy Pro"
ALL_MENU_LABELS = {
    MENU_TEXT_WALLET,
    MENU_TEXT_BUY,
    MENU_TEXT_BULK_LOGIN,
    MENU_TEXT_BULK_EXPORT,
    MENU_TEXT_WEB,
}


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        if val is None or val == "":
            return default
        return int(val)
    except (ValueError, TypeError):
        return default


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or val == "":
            return default
        out = float(val)
        return out if math.isfinite(out) else default
    except (ValueError, TypeError):
        return default


def _get_account_lock(uid: str, mobile: str) -> threading.Lock:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:] or "default"
    lock_key = f"{uid}:{clean_m}"
    with _ACCOUNT_LOCKS_GUARD:
        lock = _ACCOUNT_LOCKS.get(lock_key)
        if lock is None:
            lock = threading.Lock()
            _ACCOUNT_LOCKS[lock_key] = lock
        return lock


def _get_account_cookie_jar(uid: str, mobile: str) -> http.cookiejar.CookieJar:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:] or "default"
    jar_key = f"{uid}:{clean_m}"
    with _COOKIE_JARS_GUARD:
        jar = _ACCOUNT_COOKIE_JARS.get(jar_key)
        if jar is None:
            jar = http.cookiejar.CookieJar()
            _ACCOUNT_COOKIE_JARS[jar_key] = jar
        return jar


def _clear_account_cookie_jar(uid: str, mobile: str) -> None:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:] or "default"
    jar_key = f"{uid}:{clean_m}"
    with _COOKIE_JARS_GUARD:
        _ACCOUNT_COOKIE_JARS.pop(jar_key, None)


def get_mini_web_url() -> str:
    raw = (os.environ.get("MINI_WEB_URL") or MINI_WEB_URL or DEFAULT_MINI_WEB_URL).strip()
    if not raw:
        raw = DEFAULT_MINI_WEB_URL
    if not raw.startswith("https://"):
        raw = "https://" + raw.lstrip("/")
    if not raw.endswith("/"):
        raw += "/"
    return raw


def now_ist_str() -> str:
    return datetime.now(IST).strftime("%d-%m-%Y %I:%M:%S %p IST")


def clear_pending_states(context: ContextTypes.DEFAULT_TYPE, keep_admin: bool = False) -> None:
    for k in (
        "awaiting_promo_coupon",
        "awaiting_wallet_amount",
        "awaiting_bulk_login",
        "coupon_draft_amount",
        "awaiting_utr_txid",
    ):
        context.user_data.pop(k, None)
    if not keep_admin:
        context.user_data.pop("admin_state", None)


# ─── BUTTON STYLE HELPERS ───
_KB_SUPPORTS_STYLE = "style" in inspect.signature(KeyboardButton.__init__).parameters
_INLINE_SUPPORTS_STYLE = "style" in inspect.signature(InlineKeyboardButton.__init__).parameters


def styled_kb_btn(text: str, style: str | None = None, **kwargs: Any) -> KeyboardButton:
    if style and _KB_SUPPORTS_STYLE:
        return KeyboardButton(text=text, style=style, **kwargs)  # type: ignore[call-arg]
    return KeyboardButton(text=text, **kwargs)


def styled_inline_btn(text: str, style: str | None = None, **kwargs: Any) -> InlineKeyboardButton:
    if style and _INLINE_SUPPORTS_STYLE:
        return InlineKeyboardButton(text=text, style=style, **kwargs)  # type: ignore[call-arg]
    return InlineKeyboardButton(text=text, **kwargs)


# ─── DEVICE SPOOFER & SWIGGY HEADERS ───
def build_device_profile(seed: str) -> Dict[str, Any]:
    digest = hashlib.sha256(str(seed or "default").encode("utf-8")).hexdigest()
    idx = int(digest[16:20], 16) % len(ANDROID_PROFILES)
    base = ANDROID_PROFILES[idx]
    jitter = (int(digest[0:8], 16) / 0xFFFFFFFF - 0.5) * 0.0004
    return {
        "device_id": digest[:16],
        "tid": f"tid_{digest[16:40]}",
        "sid": f"sid_{digest[40:64]}",
        "device_model": base["device_model"],
        "os_version": base["os_version"],
        "build_id": base["build_id"],
        "app_version": base["app_version"],
        "user_agent": base["user_agent"],
        "lat_jitter": round(jitter, 6),
    }


def build_swiggy_headers(mobile: str, session: Optional[Dict[str, Any]] = None, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    profile = build_device_profile(mobile or "guest")
    sess = session if isinstance(session, dict) else {}
    token = str(sess.get("token") or sess.get("tid") or "").strip()
    device_id = str(sess.get("deviceId") or sess.get("device_id") or profile["device_id"]).strip()
    tid = str(sess.get("tid") or profile["tid"]).strip()
    sid = str(sess.get("sid") or profile["sid"]).strip()
    headers = {
        "User-Agent": profile["user_agent"],
        "X-Device-Id": device_id,
        "deviceid": device_id,
        "swuid": device_id,
        "X-Tid": tid,
        "X-Sid": sid,
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
        headers["token"] = token
        headers["x-swiggy-auth"] = token
    if sess.get("tid"):
        headers["tid"] = str(sess["tid"])
    if sess.get("sid"):
        headers["sid"] = str(sess["sid"])
    if sess.get("customerId"):
        headers["customerId"] = str(sess["customerId"])
        headers["userId"] = str(sess["customerId"])
    if extra:
        headers.update(extra)
    return headers


# ─── FIREBASE ADMIN INIT (INTEGRATED) ───
_FIREBASE_ADMIN_READY = False


def _build_env_cred_dict() -> dict[str, Any] | None:
    env_json = os.getenv("FIREBASE_CRED_JSON", "").strip()
    if env_json:
        cred_dict = json.loads(env_json)
        if isinstance(cred_dict.get("private_key"), str):
            cred_dict["private_key"] = cred_dict["private_key"].replace("\\n", "\n")
        return cred_dict
    priv = os.getenv("FIREBASE_PRIVATE_KEY", "").strip()
    proj = os.getenv("FIREBASE_PROJECT_ID", "").strip() or FIREBASE_PROJECT_ID
    client_email = os.getenv("FIREBASE_CLIENT_EMAIL", "").strip()
    if priv and client_email and proj:
        return {
            "type": "service_account",
            "project_id": proj,
            "client_email": client_email,
            "private_key": priv.replace("\\n", "\n"),
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    return None


def init_firebase(db_url: str, default_cred_dict: dict[str, Any] | None = None, defaults: dict[str, Any] | None = None) -> None:
    global _FIREBASE_ADMIN_READY
    clean_url = (db_url or "").strip().rstrip("/")
    if not clean_url:
        return
    if not firebase_admin._apps:
        cred_dict = _build_env_cred_dict()
        if cred_dict is None and default_cred_dict:
            cred_dict = dict(default_cred_dict)
            if isinstance(cred_dict.get("private_key"), str):
                cred_dict["private_key"] = cred_dict["private_key"].replace("\\n", "\n")
        if cred_dict:
            cred = credentials.Certificate(cred_dict)
            firebase_admin.initialize_app(cred, {"databaseURL": clean_url})
            _FIREBASE_ADMIN_READY = True
        else:
            cred_path = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
            if cred_path and os.path.exists(cred_path):
                firebase_admin.initialize_app(credentials.Certificate(cred_path), {"databaseURL": clean_url})
                _FIREBASE_ADMIN_READY = True

    if _FIREBASE_ADMIN_READY and defaults:
        for path, val in defaults.items():
            ref = firebase_db.reference(path.strip("/"))
            if ref.get() is None:
                ref.set(val)


def save_set(path: str, data: Any) -> None:
    fb_ref(path).set(data)


def save_update(path: str, patch: dict[str, Any]) -> None:
    fb_ref(path).update(patch)


def save_child(parent_path: str, child_key: str, data: Any) -> None:
    fb_ref(parent_path).child(str(child_key)).set(data)


try:
    init_firebase(
        FIREBASE_DB_URL,
        None,
        defaults={
            "config/upi": {"upi_id": "merchant@upi"},
            "config/order_fee": {"fee": 0.0},
            "config/proxies": {"list": [], "count": 0},
        },
    )
except Exception as e:
    logger.warning(f"Firebase Admin init skipped/failed: {e}")
    _FIREBASE_ADMIN_READY = False


# ─── PROXY POOL & PINNING ───
_proxy_i: int = 0
_proxy_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("swiggy_proxy", default="")
_proxy_pool_ctx: contextvars.ContextVar[List[str]] = contextvars.ContextVar("swiggy_proxy_pool", default=[])


def _encode_proxy_userinfo(user: str, password: str) -> str:
    # Keep ";" unescaped in usernames so sticky syntax like user;sessid.123 stays intact,
    # while percent-encoding characters that break urllib ProxyHandler (%, @, #, ?, /, :, space).
    enc_user = urllib.parse.quote(urllib.parse.unquote(user), safe=";.,_-~")
    enc_pass = urllib.parse.quote(urllib.parse.unquote(password), safe=".,_-~")
    return f"{enc_user}:{enc_pass}"


def _rebuild_proxy_url(scheme: str, host: str, port: Optional[int], user: str = "", password: str = "") -> Optional[str]:
    clean_host = (host or "").strip()
    if not clean_host:
        return None
    if ":" in clean_host and not clean_host.startswith("["):
        clean_host = f"[{clean_host}]"
    netloc = f"{clean_host}:{port}" if port is not None else clean_host
    if user != "" or password != "":
        netloc = f"{_encode_proxy_userinfo(user, password)}@{netloc}"
    return f"{scheme}://{netloc}"


def _parse_proxy_parts(proxy_url: str) -> Optional[Tuple[str, str, Optional[int], str, str]]:
    if not proxy_url:
        return None
    try:
        sp = urllib.parse.urlsplit(proxy_url)
    except ValueError:
        return None
    scheme = (sp.scheme or "").lower()
    if scheme not in ("http", "https", "socks5", "socks5h", "socks4", "socks4a"):
        return None
    host = sp.hostname
    if not host:
        return None
    try:
        port = sp.port
    except ValueError:
        return None
    user = urllib.parse.unquote(sp.username) if sp.username is not None else ""
    password = urllib.parse.unquote(sp.password) if sp.password is not None else ""
    return scheme, host, port, user, password


def _normalize_proxy(line: str) -> Optional[str]:
    line = (line or "").strip().strip("`").strip('"').strip("'").rstrip("/")
    if not line:
        return None
    low = line.lower()

    # 1) Explicit scheme: http://, https://, socks5://, socks4://
    for scheme in ("https://", "http://", "socks5h://", "socks5://", "socks4a://", "socks4://"):
        if low.startswith(scheme):
            real = "http" if scheme == "https://" else scheme[:-3]
            rest = line[len(scheme):].strip().rstrip("/")
            if not rest:
                return None
            # Handle credentials containing raw "@", "#", "?", "/" by splitting on the LAST "@".
            if "@" in rest:
                creds, hostport = rest.rsplit("@", 1)
                if ":" in creds:
                    user, password = creds.split(":", 1)
                else:
                    user, password = creds, ""
            else:
                user, password, hostport = "", "", rest
            host_sp = urllib.parse.urlsplit(f"{real}://{hostport}")
            try:
                port = host_sp.port
            except ValueError:
                return None
            if not host_sp.hostname:
                return None
            return _rebuild_proxy_url(real, host_sp.hostname, port, user, password)

    # 2) user:pass@host:port (without scheme; splits on the LAST "@")
    if "@" in line:
        creds, hostport = line.rsplit("@", 1)
        if ":" in creds:
            user, password = creds.split(":", 1)
        else:
            user, password = creds, ""
        host_sp = urllib.parse.urlsplit(f"http://{hostport.strip().rstrip('/')}")
        try:
            port = host_sp.port
        except ValueError:
            return None
        if not host_sp.hostname:
            return None
        return _rebuild_proxy_url("http", host_sp.hostname, port, user, password)

    # 3) ip:port:user:pass (preserve ":" inside password if present)
    parts = line.split(":", 3)
    if len(parts) == 4 and parts[1].isdigit():
        h, p, u, pw = parts
        return _rebuild_proxy_url("http", h.strip(), int(p), u, pw)

    # 4) ip:port
    if len(parts) == 2 and parts[1].isdigit():
        return _rebuild_proxy_url("http", parts[0].strip(), int(parts[1]))

    return None


def _gateway_sticky_proxy(raw_proxy: str, phone: str) -> Optional[str]:
    norm = _normalize_proxy(raw_proxy)
    if not norm:
        return None
    parsed = _parse_proxy_parts(norm)
    if not parsed:
        return norm
    scheme, host, port, user, password = parsed
    # BUG FIX: Never mutate username or port on arbitrary proxies that happen to use ports 10000-19999.
    # Doing so broke standard proxies with 407 Proxy Auth Required or Connection Refused on single & bulk claims.
    # Only substitute the session ID when the saved proxy username explicitly opts into ";sessid.".
    if scheme not in ("http", "https") or ";sessid." not in user:
        return norm
    digits = re.sub(r"\D", "", str(phone)) or "10000"
    sid = digits[:12] or "1"
    new_user = re.sub(r";sessid\.[^;]*", f";sessid.{sid}", user, count=1)
    return _rebuild_proxy_url(scheme, host, port, new_user, password) or norm


def pick_phone_proxy(proxy_pool: List[str], phone: str) -> str:
    pool = [_normalize_proxy(p) for p in (proxy_pool or [])]
    clean_pool = [p for p in pool if p]
    if not clean_pool:
        return ""
    h = sum(ord(c) for c in str(phone))
    chosen = clean_pool[h % len(clean_pool)]
    return _gateway_sticky_proxy(chosen, phone) or chosen


class ProxyPinScope:
    def __init__(self, proxy_pool: List[str], phone: str):
        self.proxy_pool = list(proxy_pool or [])
        self.phone = str(phone)
        self._pool_tok = None
        self._pin_tok = None
        self.pinned_proxy: str = ""

    def __enter__(self) -> str:
        self._pool_tok = _proxy_pool_ctx.set(self.proxy_pool)
        self.pinned_proxy = pick_phone_proxy(self.proxy_pool, self.phone)
        self._pin_tok = _proxy_ctx.set(self.pinned_proxy)
        return self.pinned_proxy

    def __exit__(self, exc_type, exc, tb) -> None:
        if self._pin_tok is not None:
            _proxy_ctx.reset(self._pin_tok)
        if self._pool_tok is not None:
            _proxy_pool_ctx.reset(self._pool_tok)


def _urlopen_with_proxy(
    req: urlrequest.Request,
    timeout: int = 15,
    proxy_url: str = "",
    cookie_jar: Optional[http.cookiejar.CookieJar] = None,
) -> Any:
    handlers: List[Any] = []
    if cookie_jar is not None:
        handlers.append(urlrequest.HTTPCookieProcessor(cookie_jar))

    if proxy_url:
        parsed = _parse_proxy_parts(proxy_url)
        if not parsed:
            raise RuntimeError(f"Invalid proxy URL: {proxy_url}")
        scheme, host, port, user, password = parsed
        if scheme in ("http", "https"):
            handlers.append(urlrequest.ProxyHandler({"http": proxy_url, "https": proxy_url}))
            opener = urlrequest.build_opener(*handlers)
            return opener.open(req, timeout=timeout)
        if scheme in ("socks4", "socks4a", "socks5", "socks5h"):
            try:
                import socks  # type: ignore[import-not-found]
                from sockshandler import SocksiPyHandler  # type: ignore[import-not-found]
            except ImportError as exc:
                raise RuntimeError("SOCKS proxy requires PySocks (pip install PySocks).") from exc
            if port is None:
                raise RuntimeError("SOCKS proxy port is missing.")
            proxy_type = socks.SOCKS5 if scheme.startswith("socks5") else socks.SOCKS4
            rdns = scheme in ("socks5h", "socks4a", "socks5")
            handlers.append(
                SocksiPyHandler(
                    proxy_type,
                    host,
                    port,
                    rdns=rdns,
                    username=user or None,
                    password=password or None,
                )
            )
            opener = urlrequest.build_opener(*handlers)
            return opener.open(req, timeout=timeout)
        raise RuntimeError(f"Unsupported proxy scheme: {scheme}")

    if handlers:
        opener = urlrequest.build_opener(*handlers)
        return opener.open(req, timeout=timeout)
    return urlrequest.urlopen(req, timeout=timeout)


def _swiggy_http_json(
    url: str,
    method: str = "GET",
    headers: Optional[Dict[str, str]] = None,
    body: Optional[Dict[str, Any]] = None,
    phone_seed: str = "guest",
    timeout: int = 15,
    cookie_jar: Optional[http.cookiejar.CookieJar] = None,
) -> Tuple[bool, int, Dict[str, Any]]:
    pool = get_proxy_pool()
    with ProxyPinScope(pool, phone_seed) as pinned:
        req_headers = dict(headers or {})
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        req = urlrequest.Request(url, data=payload, method=method, headers=req_headers)
        try:
            with _urlopen_with_proxy(req, timeout=timeout, proxy_url=pinned, cookie_jar=cookie_jar) as resp:
                raw = resp.read().decode("utf-8", errors="ignore")
                parsed = json.loads(raw) if raw else {}
                return True, int(resp.status), parsed if isinstance(parsed, dict) else {"data": parsed}
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="ignore") if e.fp else ""
            try:
                parsed = json.loads(raw) if raw else {"error": str(e)}
            except Exception:
                parsed = {"error": raw[:300] or str(e)}
            return False, int(e.code), parsed
        except Exception as e:
            return False, 0, {"error": str(e)}


def get_proxy_pool(force_refresh: bool = False) -> List[str]:
    now = time.time()
    with _PROXY_CACHE_LOCK:
        if not force_refresh and _proxy_pool_cache["loaded"] and now < float(_proxy_pool_cache["expires_at"]):
            return list(_proxy_pool_cache["list"])
    try:
        doc = fb_ref("config/proxies").get()
    except Exception as e:
        logger.warning(f"Failed to read proxy pool from Firebase: {e}")
        with _PROXY_CACHE_LOCK:
            return list(_proxy_pool_cache["list"])
    raw_list: List[Any] = []
    if isinstance(doc, dict) and isinstance(doc.get("list"), list):
        raw_list = doc["list"]
    elif isinstance(doc, list):
        raw_list = doc
    clean = [p for p in (_normalize_proxy(x) for x in raw_list) if p]
    with _PROXY_CACHE_LOCK:
        _proxy_pool_cache["list"] = clean
        _proxy_pool_cache["expires_at"] = now + PROXY_CACHE_TTL_SECONDS
        _proxy_pool_cache["loaded"] = True
    return list(clean)


def save_proxy_pool(proxy_list: List[str]) -> List[str]:
    seen: set[str] = set()
    clean: List[str] = []
    for raw in proxy_list:
        norm = _normalize_proxy(raw)
        if norm and norm not in seen:
            seen.add(norm)
            clean.append(norm)
    save_set(
        "config/proxies",
        {
            "list": clean,
            "count": len(clean),
            "updatedBy": ADMIN_CHAT_ID,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        },
    )
    with _PROXY_CACHE_LOCK:
        _proxy_pool_cache["list"] = list(clean)
        _proxy_pool_cache["expires_at"] = time.time() + PROXY_CACHE_TTL_SECONDS
        _proxy_pool_cache["loaded"] = True
    return clean


# ─── JSON / SESSION EXTRACTION & PARSING ───
_QUOTE_OPEN_TO_CLOSE: dict[str, str] = {
    '"': '"',
    "'": "'",
    "`": "`",
    "“": "”",
    "‘": "’",
}


def _normalize_relaxed_json_quotes(raw_block: str) -> str:
    out: list[str] = []
    n = len(raw_block)
    i = 0
    while i < n:
        ch = raw_block[i]
        if ch in _QUOTE_OPEN_TO_CLOSE:
            close_ch = _QUOTE_OPEN_TO_CLOSE[ch]
            j = i + 1
            buf: list[str] = []
            while j < n:
                c = raw_block[j]
                if c == "\\" and j + 1 < n:
                    nxt = raw_block[j + 1]
                    if nxt == '"':
                        buf.append('\\"')
                    elif nxt in ("'", "`"):
                        buf.append(nxt)
                    else:
                        buf.append("\\" + nxt)
                    j += 2
                    continue
                if c == close_ch:
                    break
                if c == '"':
                    buf.append('\\"')
                else:
                    buf.append(c)
                j += 1
            if j < n and raw_block[j] == close_ch:
                out.append('"' + "".join(buf) + '"')
                i = j + 1
                continue
        out.append(ch)
        i += 1
    normalized = "".join(out)
    normalized = re.sub(r'([\{\[,]\s*)([a-zA-Z0-9_$-]+)\s*:', r'\1"\2":', normalized)
    normalized = re.sub(r':\s*(?=[,\}\]])', ': ""', normalized)

    def _quote_unquoted_val(m: re.Match[str]) -> str:
        prefix = m.group(1)
        val = m.group(2).strip()
        if not val:
            return f'{prefix}""'
        if val in ("true", "false", "null") or re.fullmatch(
            r"-?\d+(\.\d+)?([eE][+-]?\d+)?", val
        ):
            return f"{prefix}{val}"
        escaped_val = val.replace("\\", "\\\\").replace('"', '\\"')
        return f'{prefix}"{escaped_val}"'

    normalized = re.sub(
        r'(:\s*)([^"\[\{\}\],\s][^,\}\]]*?)(?=\s*[,\}\]])',
        _quote_unquoted_val,
        normalized,
    )
    normalized = re.sub(r",\s*([\}\]])", r"\1", normalized)
    return normalized


def _parse_structured_object(raw_block: str) -> tuple[bool, Any, bool]:
    s = (raw_block or "").strip()
    if len(s) < 2:
        return False, None, False
    if not ((s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]"))):
        return False, None, False

    try:
        parsed = json.loads(s)
        if isinstance(parsed, (dict, list)):
            return True, parsed, True
    except (ValueError, TypeError):
        pass

    try:
        parsed_ast = ast.literal_eval(s)
        if isinstance(parsed_ast, (dict, list)):
            return True, parsed_ast, False
    except (ValueError, SyntaxError, TypeError):
        pass

    try:
        norm_s = _normalize_relaxed_json_quotes(s)
        parsed_norm = json.loads(norm_s)
        if isinstance(parsed_norm, (dict, list)):
            return True, parsed_norm, False
    except (ValueError, TypeError):
        pass

    if s.startswith("{") and s.endswith("}") and ":" in s:
        return True, s, False

    return False, None, False


def _format_structured_block(raw_block: str, parsed_obj: Any, is_strict_json: bool) -> str:
    s = raw_block.strip()
    if "\n" in s:
        return s
    if is_strict_json:
        return json.dumps(parsed_obj, ensure_ascii=False, separators=(",", ":"))
    return s


def _extract_balanced_json_blocks(text: str) -> tuple[list[str], str]:
    extracted: list[str] = []
    remaining_chars: list[str] = []
    n = len(text)
    i = 0

    while i < n:
        ch = text[i]
        if ch in ("{", "["):
            open_ch = ch
            close_ch = "}" if ch == "{" else "]"
            depth = 0
            expected_close_quote: str | None = None
            escape = False
            j = i
            found_end = -1

            while j < n:
                c = text[j]
                if escape:
                    escape = False
                elif c == "\\":
                    if expected_close_quote is not None:
                        escape = True
                elif expected_close_quote is not None:
                    if c == expected_close_quote:
                        expected_close_quote = None
                else:
                    if c in _QUOTE_OPEN_TO_CLOSE:
                        expected_close_quote = _QUOTE_OPEN_TO_CLOSE[c]
                    elif c == open_ch:
                        depth += 1
                    elif c == close_ch:
                        depth -= 1
                        if depth == 0:
                            found_end = j
                            break
                j += 1

            if found_end != -1:
                candidate = text[i : found_end + 1].strip()
                ok, parsed, is_strict_json = _parse_structured_object(candidate)
                if ok:
                    if isinstance(parsed, list) and i == 0 and found_end == n - 1:
                        for elem in parsed:
                            if isinstance(elem, (dict, list)):
                                extracted.append(
                                    json.dumps(elem, ensure_ascii=False, separators=(",", ":"))
                                )
                            else:
                                s_el = str(elem).strip()
                                if s_el:
                                    extracted.append(s_el)
                    else:
                        extracted.append(
                            _format_structured_block(candidate, parsed, is_strict_json)
                        )
                    i = found_end + 1
                    continue

        remaining_chars.append(ch)
        i += 1

    return extracted, "".join(remaining_chars)


def parse_coupons_or_links(raw_text: str) -> list[str]:
    if not raw_text:
        return []
    cleaned_items: list[str] = []
    seen: set[str] = set()
    stripped_all = raw_text.strip().lstrip("\ufeff")

    json_blocks, leftover_text = _extract_balanced_json_blocks(stripped_all)
    for jb in json_blocks:
        if jb and jb not in seen:
            seen.add(jb)
            cleaned_items.append(jb)

    for raw_line in leftover_text.splitlines():
        line = raw_line.strip()
        if not line or line in (",", ";"):
            continue
        ok, parsed, is_strict_json = _parse_structured_object(line)
        if ok:
            norm_j = _format_structured_block(line, parsed, is_strict_json)
            if norm_j not in seen:
                seen.add(norm_j)
                cleaned_items.append(norm_j)
            continue
        if (line.startswith("{") and line.endswith("}")) or (line.startswith("[") and line.endswith("]")):
            if line not in seen:
                seen.add(line)
                cleaned_items.append(line)
            continue
        item = re.sub(r"^(?:\d+[\.\)\-:]\s*|[\-\*•]\s*)", "", line).strip()
        if item and item not in seen:
            seen.add(item)
            cleaned_items.append(item)

    return cleaned_items


def code_to_firebase_key(code: str) -> str:
    stripped = (code or "").strip()
    ok, parsed, _ = _parse_structured_object(stripped)
    if ok and isinstance(parsed, (dict, list)):
        try:
            stripped = json.dumps(parsed, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        except (ValueError, TypeError):
            stripped = repr(parsed)
    return hashlib.sha256(stripped.encode("utf-8")).hexdigest()[:32]


def _extract_text_blobs_from_bytes(filename: str, data: bytes, _budget: Optional[List[int]] = None) -> list[str]:
    if _budget is None:
        _budget = [0, 0]  # [file_count, total_uncompressed_bytes]
    name = (filename or "").lower()
    if name.endswith(".zip"):
        blobs: list[str] = []
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                _budget[0] += 1
                if _budget[0] > MAX_ZIP_FILES:
                    raise ValueError(f"ZIP contains too many files (max {MAX_ZIP_FILES}).")
                if info.file_size > MAX_ZIP_UNCOMPRESSED_BYTES or (_budget[1] + info.file_size) > MAX_ZIP_UNCOMPRESSED_BYTES:
                    raise ValueError("ZIP uncompressed content exceeds safety limit.")
                inner = zf.read(info.filename)
                _budget[1] += len(inner)
                if _budget[1] > MAX_ZIP_UNCOMPRESSED_BYTES:
                    raise ValueError("ZIP uncompressed content exceeds safety limit.")
                blobs.extend(_extract_text_blobs_from_bytes(info.filename, inner, _budget))
        return blobs
    for enc in ("utf-8", "utf-8-sig", "latin-1"):
        try:
            return [data.decode(enc)]
        except UnicodeDecodeError:
            continue
    return [data.decode("utf-8", errors="ignore")]


def extract_json_sessions_from_upload(filename: str, data: bytes) -> list[dict[str, Any]]:
    sessions: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for blob in _extract_text_blobs_from_bytes(filename, data):
        for item in parse_coupons_or_links(blob):
            ok, parsed, _ = _parse_structured_object(item)
            if not ok:
                continue
            entries = parsed if isinstance(parsed, list) else [parsed]
            for entry in entries:
                if isinstance(entry, dict):
                    mobile = re.sub(r"\D", "", str(entry.get("mobile") or entry.get("phone") or ""))[-10:]
                    payload = dict(entry)
                    if mobile:
                        payload["mobile"] = mobile
                    key = mobile or code_to_firebase_key(json.dumps(payload, ensure_ascii=False, sort_keys=True))
                    if key not in seen_keys:
                        seen_keys.add(key)
                        sessions.append(payload)
    return sessions


# ─── STORAGE LAYER (FIREBASE ADMIN RTDB + REST FALLBACK) ───
_MEM_STORE: dict[str, Any] = {
    "config": {
        "upi_id": "merchant@upi",
        "upi": {"upi_id": "merchant@upi"},
        "order_fee": {"fee": 0.0},
        "proxies": {"list": [], "count": 0},
    },
    "bot_promo_coupons": {},
    "coupon_orders": {},
    "wallet_receipts": {},
    "wallet_deposits": {},
    "used_utrs": {},
    "users": {},
    "bot_users": {},
    "wallets": {},
    "access_keys": {},
    "sessions": {},
    "active_sessions": {},
    "addresses": {},
    "carts": {},
    "orders": {},
    "offer_claims": {},
    "delete_jobs": {},
    "paylogs": {},
    "api_audit": {},
}


def _rtdb_url(path: str) -> str:
    clean = path.strip("/")
    return f"{FIREBASE_DB_URL}/{clean}.json"


def _firestore_doc_url(collection: str, doc_id: str) -> str:
    return f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT_ID}/databases/(default)/documents/{collection}/{doc_id}"


def _firestore_list_url(collection: str) -> str:
    return f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT_ID}/databases/(default)/documents/{collection}"


def _to_fs_fields(data: dict[str, Any]) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for k, v in data.items():
        if isinstance(v, bool):
            fields[k] = {"booleanValue": v}
        elif isinstance(v, int):
            fields[k] = {"integerValue": str(v)}
        elif isinstance(v, float):
            fields[k] = {"doubleValue": v}
        elif isinstance(v, dict):
            fields[k] = {"mapValue": {"fields": _to_fs_fields(v)}}
        elif isinstance(v, list):
            fields[k] = {"arrayValue": {"values": [_to_fs_val(x) for x in v]}}
        else:
            fields[k] = {"stringValue": "" if v is None else str(v)}
    return fields


def _to_fs_val(v: Any) -> dict[str, Any]:
    if isinstance(v, bool):
        return {"booleanValue": v}
    if isinstance(v, int):
        return {"integerValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, dict):
        return {"mapValue": {"fields": _to_fs_fields(v)}}
    return {"stringValue": "" if v is None else str(v)}


def _from_fs_val(v: dict[str, Any]) -> Any:
    if "integerValue" in v:
        return int(v["integerValue"])
    if "doubleValue" in v:
        return float(v["doubleValue"])
    if "booleanValue" in v:
        return bool(v["booleanValue"])
    if "stringValue" in v:
        return v["stringValue"]
    if "mapValue" in v:
        return {k: _from_fs_val(val) for k, val in (v["mapValue"].get("fields") or {}).items()}
    if "arrayValue" in v:
        return [_from_fs_val(val) for val in (v["arrayValue"].get("values") or [])]
    return None


class StoreNode:
    def __init__(self, path: str):
        self.path = path.strip("/")

    def child(self, sub: str) -> "StoreNode":
        return StoreNode(f"{self.path}/{sub.strip('/')}")

    def get(self) -> Any:
        if _FIREBASE_ADMIN_READY:
            try:
                return firebase_db.reference(self.path).get()
            except Exception as e:
                logger.warning(f"RTDB get error ({self.path}): {e}")
        if FIREBASE_DB_URL:
            try:
                req = urlrequest.Request(_rtdb_url(self.path), method="GET")
                with urlrequest.urlopen(req, timeout=6) as resp:
                    val = json.loads(resp.read().decode("utf-8"))
                    if val is not None:
                        return val
            except Exception:
                pass
        parts = self.path.split("/")
        if len(parts) == 2:
            col, doc_id = parts
            try:
                req = urlrequest.Request(_firestore_doc_url(col, doc_id), method="GET")
                with urlrequest.urlopen(req, timeout=6) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                return {k: _from_fs_val(v) for k, v in (raw.get("fields") or {}).items()}
            except Exception:
                pass
        with _MEM_LOCK:
            cur: Any = _MEM_STORE
            for p in parts:
                if not isinstance(cur, dict) or p not in cur:
                    return None
                cur = cur[p]
            return copy.deepcopy(cur)

    def set(self, value: Any) -> None:
        parts = self.path.split("/")
        with _MEM_LOCK:
            cur = _MEM_STORE
            for p in parts[:-1]:
                cur = cur.setdefault(p, {})
            if value is None:
                cur.pop(parts[-1], None)
            else:
                cur[parts[-1]] = copy.deepcopy(value)
        if _FIREBASE_ADMIN_READY:
            try:
                firebase_db.reference(self.path).set(value)
                return
            except Exception as e:
                logger.warning(f"RTDB set error ({self.path}): {e}")
        if FIREBASE_DB_URL:
            try:
                data = json.dumps(value).encode("utf-8")
                req = urlrequest.Request(
                    _rtdb_url(self.path),
                    data=data,
                    method="PUT",
                    headers={"Content-Type": "application/json"},
                )
                with urlrequest.urlopen(req, timeout=6):
                    return
            except Exception:
                pass
        if len(parts) == 2 and isinstance(value, dict):
            col, doc_id = parts
            try:
                data = json.dumps({"fields": _to_fs_fields(value)}).encode("utf-8")
                req = urlrequest.Request(
                    _firestore_doc_url(col, doc_id),
                    data=data,
                    method="PATCH",
                    headers={"Content-Type": "application/json"},
                )
                with urlrequest.urlopen(req, timeout=6):
                    pass
            except Exception:
                pass

    def update(self, updates: dict[str, Any]) -> None:
        if not isinstance(updates, dict) or not updates:
            return
        parts = self.path.split("/")
        # Update local mirror atomically under lock.
        with _MEM_LOCK:
            cur = _MEM_STORE
            for p in parts:
                nxt = cur.get(p)
                if not isinstance(nxt, dict):
                    nxt = {}
                    cur[p] = nxt
                cur = nxt
            for k, v in updates.items():
                if "/" in k:
                    segs = k.strip("/").split("/")
                    t = cur
                    for s in segs[:-1]:
                        nxt = t.get(s)
                        if not isinstance(nxt, dict):
                            nxt = {}
                            t[s] = nxt
                        t = nxt
                    if v is None:
                        t.pop(segs[-1], None)
                    else:
                        t[segs[-1]] = copy.deepcopy(v)
                else:
                    if v is None:
                        cur.pop(k, None)
                    else:
                        cur[k] = copy.deepcopy(v)
        # Use native Firebase RTDB atomic multi-path update when available.
        if _FIREBASE_ADMIN_READY:
            try:
                firebase_db.reference(self.path).update(updates)
                return
            except Exception as e:
                logger.warning(f"RTDB update error ({self.path}): {e}")
        # REST fallback: use HTTP PATCH so sibling keys are not overwritten.
        if FIREBASE_DB_URL:
            try:
                data = json.dumps(updates).encode("utf-8")
                req = urlrequest.Request(
                    _rtdb_url(self.path),
                    data=data,
                    method="PATCH",
                    headers={"Content-Type": "application/json"},
                )
                with urlrequest.urlopen(req, timeout=6):
                    return
            except Exception:
                pass
        # Firestore 2-segment fallback.
        if len(parts) == 2:
            cur_val = self.get()
            if not isinstance(cur_val, dict):
                cur_val = {}
            for k, v in updates.items():
                if "/" in k:
                    segs = k.strip("/").split("/")
                    t = cur_val
                    for s in segs[:-1]:
                        nxt = t.get(s)
                        if not isinstance(nxt, dict):
                            nxt = {}
                            t[s] = nxt
                        t = nxt
                    if v is None:
                        t.pop(segs[-1], None)
                    else:
                        t[segs[-1]] = v
                else:
                    if v is None:
                        cur_val.pop(k, None)
                    else:
                        cur_val[k] = v
            col, doc_id = parts
            try:
                data = json.dumps({"fields": _to_fs_fields(cur_val)}).encode("utf-8")
                req = urlrequest.Request(
                    _firestore_doc_url(col, doc_id),
                    data=data,
                    method="PATCH",
                    headers={"Content-Type": "application/json"},
                )
                with urlrequest.urlopen(req, timeout=6):
                    pass
            except Exception:
                pass


def fb_ref(path: str) -> StoreNode:
    return StoreNode(path)


def list_all_user_ids() -> list[str]:
    ids: set[str] = set()
    for bucket in ("bot_users", "users"):
        node_val = fb_ref(bucket).get()
        if isinstance(node_val, dict):
            ids.update(str(k) for k in node_val.keys())
        with _MEM_LOCK:
            mem = _MEM_STORE.get(bucket) or {}
            if isinstance(mem, dict):
                ids.update(str(k) for k in mem.keys())
        try:
            req = urlrequest.Request(_firestore_list_url(bucket), method="GET")
            with urlrequest.urlopen(req, timeout=6) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            for doc in raw.get("documents") or []:
                name = str(doc.get("name") or "")
                doc_id = name.split("/")[-1]
                if doc_id:
                    ids.add(doc_id)
        except Exception:
            pass
    return sorted(ids)


# ─── SESSION CANONICALIZATION & AUTO ORDER-HISTORY CHECK ───
def canonical_session_record(uid: str, mobile: str, raw: Dict[str, Any], login_mode: str = "json") -> Dict[str, Any]:
    clean_m = re.sub(r"\D", "", str(mobile or raw.get("mobile") or raw.get("phone") or ""))[-10:]
    dev = build_device_profile(clean_m or uid)
    tid = str(raw.get("tid") or raw.get("token") or "").strip()
    token = str(raw.get("token") or raw.get("tid") or "").strip()
    name = str(raw.get("name") or raw.get("customerName") or "GBX").strip() or "GBX"
    return {
        "mobile": clean_m,
        "name": name,
        "customerId": str(raw.get("customerId") or raw.get("userid") or raw.get("user_id") or "").strip(),
        "deviceId": str(raw.get("deviceId") or raw.get("device_id") or dev["device_id"]).strip(),
        "device_model": str(raw.get("device_model") or dev["device_model"]).strip(),
        "sid": str(raw.get("sid") or "").strip(),
        "tid": tid,
        "token": token,
        "login_mode": str(raw.get("login_mode") or login_mode),
        "is_done": bool(raw.get("is_done", False)),
        "is_ordered": bool(raw.get("is_ordered", False)),
        "order_count": _safe_int(raw.get("order_count", 0), 0),
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }


def check_swiggy_session_and_orders(mobile: str, session: Dict[str, Any], cookie_jar: Optional[http.cookiejar.CookieJar] = None) -> Tuple[str, Dict[str, Any]]:
    """
    Returns (status, updated_session):
      - status: 'expired' | 'used' | 'fresh' | 'unknown'
    """
    if not session.get("tid") and not session.get("token"):
        return "expired", session
    ok, code, data = _swiggy_http_json(
        f"{SWIGGY_BASES['dash']}/api/v1/order/all?limit=1",
        method="GET",
        headers=build_swiggy_headers(mobile, session),
        phone_seed=mobile,
        timeout=10,
        cookie_jar=cookie_jar,
    )
    if code in (401, 403):
        return "expired", session
    if ok:
        orders = []
        if isinstance(data.get("data"), dict):
            orders = data["data"].get("orders") or []
        elif isinstance(data.get("orders"), list):
            orders = data["orders"]
        if len(orders) > 0:
            session["is_done"] = True
            session["is_ordered"] = True
            session["order_count"] = max(1, _safe_int(session.get("order_count", 0), 0))
            return "used", session
        session["is_done"] = False
        session["is_ordered"] = False
        session["order_count"] = 0
        return "fresh", session
    return "unknown", session


def sync_sessions_json_blob(uid: str) -> List[Dict[str, Any]]:
    sessions = _get_user_sessions(uid)
    save_update(
        f"bot_users/{uid}",
        {"accounts_count": len(sessions), "sessions_json": json.dumps(sessions, ensure_ascii=False)},
    )
    save_update(
        f"users/{uid}",
        {"accounts_count": len(sessions), "sessions_json": json.dumps(sessions, ensure_ascii=False)},
    )
    return sessions


# ─── LATE-NIGHT OFFER CAMPAIGN & CLAIM ENGINE ───
_night_campaign_cache: Dict[str, Any] = {"campaign": "", "expires_at": 0.0}


def resolve_late_night_campaign() -> str:
    with _CACHE_LOCK:
        if _night_campaign_cache["campaign"] and time.time() < float(_night_campaign_cache["expires_at"]):
            return str(_night_campaign_cache["campaign"])
    req = urlrequest.Request(
        LATE_NIGHT_OFFER_PAGE,
        headers={"User-Agent": EVENT_UA, "Accept": "text/html"},
        method="GET",
    )
    with urlrequest.urlopen(req, timeout=15) as resp:
        html_text = resp.read().decode("utf-8", errors="ignore")
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', html_text, re.IGNORECASE)
    if not m:
        raise RuntimeError("__NEXT_DATA__ missing")
    nd = json.loads(m.group(1))
    prefix = ""
    boundaries: List[Dict[str, Any]] = []

    def _walk(obj: Any) -> None:
        nonlocal prefix, boundaries
        if isinstance(obj, list):
            for x in obj:
                _walk(x)
        elif isinstance(obj, dict):
            if obj.get("notifyCampaignIdPrefix") and not prefix:
                prefix = str(obj["notifyCampaignIdPrefix"])
                boundaries = obj.get("dayBoundaries") if isinstance(obj.get("dayBoundaries"), list) else []
            for v in obj.values():
                _walk(v)

    _walk(nd)
    server_time = ((nd.get("props") or {}).get("pageProps") or {}).get("serverCurrentTime")
    if not prefix or not server_time:
        raise RuntimeError("Campaign metadata missing")
    now_dt = datetime.fromisoformat(str(server_time).replace("Z", "+00:00"))
    day = 0
    for b in boundaries:
        try:
            s_dt = datetime.fromisoformat(str(b.get("startTime", "")).replace("Z", "+00:00"))
            e_dt = datetime.fromisoformat(str(b.get("endTime", "")).replace("Z", "+00:00"))
            if s_dt <= now_dt < e_dt:
                day = _safe_int(b.get("day"), 0)
                break
        except Exception:
            continue
    if not day:
        raise RuntimeError("Outside campaign day boundaries")
    campaign = f"{prefix}{day}"
    with _CACHE_LOCK:
        _night_campaign_cache["campaign"] = campaign
        _night_campaign_cache["expires_at"] = time.time() + 300
    return campaign


def claim_late_night_for_session(uid: str, mobile: str, slot: int = 1) -> Dict[str, Any]:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:]
    doc = fb_ref(f"sessions/{uid}/{clean_m}").get()
    if not isinstance(doc, dict) or not (doc.get("tid") or doc.get("token")):
        return {"mobile": clean_m, "success": False, "error": "Session missing or tid not found"}
    try:
        campaign = resolve_late_night_campaign()
    except Exception as e:
        return {"mobile": clean_m, "success": False, "error": f"Campaign error: {e}"}

    dev = build_device_profile(clean_m)
    device_id = str(doc.get("deviceId") or doc.get("device_id") or dev["device_id"])
    headers = {
        "Host": "events.swiggy.com",
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Origin": "https://events.swiggy.com",
        "Referer": LATE_NIGHT_OFFER_PAGE,
        "token": str(doc.get("token") or doc.get("tid") or ""),
        "tid": str(doc.get("tid") or ""),
        "User-Agent": EVENT_UA,
        "x-requested-with": "in.swiggy.android",
        "deviceid": device_id,
        "swuid": device_id,
    }
    if doc.get("sid"):
        headers["sid"] = str(doc["sid"])

    pool = get_proxy_pool()
    cookie_jar = _get_account_cookie_jar(uid, clean_m)
    with ProxyPinScope(pool, clean_m) as pinned:
        check_url = f"{LATE_NIGHT_NOTIFY_URL}?campaign={urllib.parse.quote(campaign)}"
        try:
            req_chk = urlrequest.Request(check_url, headers=headers, method="GET")
            with _urlopen_with_proxy(req_chk, timeout=12, proxy_url=pinned, cookie_jar=cookie_jar) as r_chk:
                chk_json = json.loads(r_chk.read().decode("utf-8", errors="ignore") or "{}")
            if chk_json.get("shouldNotify") is True and chk_json.get("value"):
                save_child(
                    f"offer_claims/{uid}",
                    f"{clean_m}_night",
                    {"mobile": clean_m, "offer": "night", "status": "already", "slot": _safe_int(slot, 1), "campaign": campaign, "created_at": now_ist_str()},
                )
                return {"mobile": clean_m, "success": True, "status": "already", "message": "Already voted"}
        except Exception:
            pass

        payload = json.dumps({"campaign": campaign, "value": _safe_int(slot, 1) or 1, "note": ""}).encode("utf-8")
        try:
            req_vote = urlrequest.Request(LATE_NIGHT_NOTIFY_URL, data=payload, headers=headers, method="POST")
            with _urlopen_with_proxy(req_vote, timeout=15, proxy_url=pinned, cookie_jar=cookie_jar) as r_vote:
                vote_raw = r_vote.read().decode("utf-8", errors="ignore")
                vote_json = json.loads(vote_raw) if vote_raw else {}
                http_code = int(r_vote.status)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="ignore") if e.fp else ""
            return {"mobile": clean_m, "success": False, "error": f"HTTP {e.code}: {raw[:160]}"}
        except Exception as e:
            return {"mobile": clean_m, "success": False, "error": f"network: {e}"}

    msg = str(vote_json.get("status_message") or vote_json.get("message") or f"HTTP {http_code}")
    ok = http_code == 200 and (
        vote_json.get("success") is True
        or vote_json.get("status_code") in (0, 1)
        or bool(re.search(r"success|subscribed|notify", msg, re.IGNORECASE))
    )
    if not ok:
        return {"mobile": clean_m, "success": False, "error": f"rejected: {msg}"}
    save_child(
        f"offer_claims/{uid}",
        f"{clean_m}_night",
        {"mobile": clean_m, "offer": "night", "status": "claimed", "slot": _safe_int(slot, 1), "campaign": campaign, "created_at": now_ist_str()},
    )
    return {"mobile": clean_m, "success": True, "status": "claimed", "message": "Claimed for tonight"}


# ─── BREAKFAST OFFER CAMPAIGN & CLAIM ENGINE ───
_breakfast_campaign_cache: Dict[str, Any] = {"campaign": "", "expires_at": 0.0}


def resolve_breakfast_campaign() -> str:
    with _CACHE_LOCK:
        if _breakfast_campaign_cache["campaign"] and time.time() < float(_breakfast_campaign_cache["expires_at"]):
            return str(_breakfast_campaign_cache["campaign"])
    req = urlrequest.Request(
        BREAKFAST_OFFER_PAGE,
        headers={"User-Agent": BREAKFAST_EVENT_UA, "Accept": "text/html"},
        method="GET",
    )
    with urlrequest.urlopen(req, timeout=15) as resp:
        html_text = resp.read().decode("utf-8", errors="ignore")
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', html_text, re.IGNORECASE)
    if not m:
        raise RuntimeError("__NEXT_DATA__ missing")
    nd = json.loads(m.group(1))
    prefix = ""
    boundaries: List[Dict[str, Any]] = []
    server_time = ""

    def _walk(obj: Any) -> None:
        nonlocal prefix, boundaries, server_time
        if isinstance(obj, list):
            for x in obj:
                _walk(x)
        elif isinstance(obj, dict):
            if "notifyCampaignIdPrefix" in obj and not prefix:
                prefix = str(obj.get("notifyCampaignIdPrefix") or "")
                boundaries = obj.get("dayBoundaries") if isinstance(obj.get("dayBoundaries"), list) else []
            if "serverCurrentTime" in obj and not server_time:
                server_time = str(obj.get("serverCurrentTime") or "")
            for v in obj.values():
                _walk(v)

    _walk(nd)
    if not server_time:
        server_time = str(((nd.get("props") or {}).get("pageProps") or {}).get("serverCurrentTime") or "")
    if not prefix or not server_time or not boundaries:
        raise RuntimeError("Breakfast campaign metadata missing")
    now_dt = datetime.fromisoformat(str(server_time).replace("Z", "+00:00"))
    day = 0
    for b in boundaries:
        if not isinstance(b, dict):
            continue
        try:
            s_dt = datetime.fromisoformat(str(b.get("startTime", "")).replace("Z", "+00:00"))
            e_dt = datetime.fromisoformat(str(b.get("endTime", "")).replace("Z", "+00:00"))
            if s_dt <= now_dt < e_dt:
                day = _safe_int(b.get("day"), 0)
                break
        except Exception:
            continue
    if not day:
        raise RuntimeError("Outside breakfast campaign day boundaries")
    campaign = f"{prefix}{day}"
    with _CACHE_LOCK:
        _breakfast_campaign_cache["campaign"] = campaign
        _breakfast_campaign_cache["expires_at"] = time.time() + 300
    return campaign


def claim_breakfast_for_session(uid: str, mobile: str, slot: int = BREAKFAST_SLOT_VALUE) -> Dict[str, Any]:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:]
    doc = fb_ref(f"sessions/{uid}/{clean_m}").get()
    if not isinstance(doc, dict) or not (doc.get("tid") or doc.get("token")):
        return {"mobile": clean_m, "success": False, "error": "Session missing or tid not found"}
    try:
        campaign = resolve_breakfast_campaign()
    except Exception as e:
        return {"mobile": clean_m, "success": False, "error": f"Campaign error: {e}"}

    dev = build_device_profile(clean_m)
    device_id = str(doc.get("deviceId") or doc.get("device_id") or dev["device_id"])
    headers = {
        "Host": "events.swiggy.com",
        "Accept": "*/*",
        "Content-Type": "application/json",
        "Origin": "https://events.swiggy.com",
        "Referer": BREAKFAST_OFFER_PAGE,
        "token": str(doc.get("token") or doc.get("tid") or ""),
        "tid": str(doc.get("tid") or ""),
        "User-Agent": BREAKFAST_EVENT_UA,
        "x-requested-with": "in.swiggy.android",
    }
    if doc.get("sid"):
        headers["sid"] = str(doc["sid"])
    if device_id:
        headers["deviceid"] = device_id
        headers["swuid"] = device_id

    pool = get_proxy_pool()
    cookie_jar = _get_account_cookie_jar(uid, clean_m)
    with ProxyPinScope(pool, clean_m) as pinned:
        check_url = f"{BREAKFAST_NOTIFY_URL}?campaign={urllib.parse.quote(campaign)}"
        try:
            req_chk = urlrequest.Request(check_url, headers=headers, method="GET")
            with _urlopen_with_proxy(req_chk, timeout=12, proxy_url=pinned, cookie_jar=cookie_jar) as r_chk:
                chk_json = json.loads(r_chk.read().decode("utf-8", errors="ignore") or "{}")
            if chk_json.get("shouldNotify") is True and chk_json.get("value") == _safe_int(slot, BREAKFAST_SLOT_VALUE):
                save_child(
                    f"offer_claims/{uid}",
                    f"{clean_m}_breakfast",
                    {"mobile": clean_m, "offer": "breakfast", "status": "already", "slot": _safe_int(slot, BREAKFAST_SLOT_VALUE), "campaign": campaign, "created_at": now_ist_str()},
                )
                return {"mobile": clean_m, "success": True, "status": "already", "message": "Already voted"}
        except Exception:
            pass

        payload = json.dumps({"campaign": campaign, "value": _safe_int(slot, BREAKFAST_SLOT_VALUE) or BREAKFAST_SLOT_VALUE}).encode("utf-8")
        try:
            req_vote = urlrequest.Request(BREAKFAST_NOTIFY_URL, data=payload, headers=headers, method="POST")
            with _urlopen_with_proxy(req_vote, timeout=15, proxy_url=pinned, cookie_jar=cookie_jar) as r_vote:
                vote_raw = r_vote.read().decode("utf-8", errors="ignore")
                vote_json = json.loads(vote_raw) if vote_raw else {}
                http_code = int(r_vote.status)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="ignore") if e.fp else ""
            return {"mobile": clean_m, "success": False, "error": f"HTTP {e.code}: {raw[:160]}"}
        except Exception as e:
            return {"mobile": clean_m, "success": False, "error": f"network: {e}"}

    msg = str(vote_json.get("status_message") or vote_json.get("message") or f"HTTP {http_code}")
    ok = http_code == 200 and (
        vote_json.get("success") is True
        or vote_json.get("shouldNotify") is True
        or vote_json.get("status_code") in (0, 1)
        or bool(re.search(r"success|subscribed|notify", msg, re.IGNORECASE))
    )
    if not ok:
        return {"mobile": clean_m, "success": False, "error": f"rejected: {msg}"}
    save_child(
        f"offer_claims/{uid}",
        f"{clean_m}_breakfast",
        {"mobile": clean_m, "offer": "breakfast", "status": "claimed", "slot": _safe_int(slot, BREAKFAST_SLOT_VALUE), "campaign": campaign, "created_at": now_ist_str()},
    )
    return {"mobile": clean_m, "success": True, "status": "claimed", "message": "Claimed for breakfast"}


# ─── NYE PARTY PASS CLAIM ENGINE ───
def claim_nye_for_session(uid: str, mobile: str, slot: int = NYE_SLOT_VALUE) -> Dict[str, Any]:
    clean_m = re.sub(r"\D", "", str(mobile or ""))[-10:]
    doc = fb_ref(f"sessions/{uid}/{clean_m}").get()
    if not isinstance(doc, dict) or not (doc.get("tid") or doc.get("token")):
        return {"mobile": clean_m, "success": False, "error": "Session missing or tid not found"}

    dev = build_device_profile(clean_m)
    device_id = str(doc.get("deviceId") or doc.get("device_id") or dev["device_id"])
    headers = {
        "Host": "events.swiggy.com",
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Origin": "https://events.swiggy.com",
        "Referer": NYE_OFFER_PAGE,
        "token": str(doc.get("token") or doc.get("tid") or ""),
        "tid": str(doc.get("tid") or ""),
        "User-Agent": NYE_EVENT_UA,
        "x-requested-with": "in.swiggy.android",
    }
    if doc.get("sid"):
        headers["sid"] = str(doc["sid"])
    if device_id:
        headers["deviceid"] = device_id
        headers["swuid"] = device_id

    pool = get_proxy_pool()
    cookie_jar = _get_account_cookie_jar(uid, clean_m)
    with ProxyPinScope(pool, clean_m) as pinned:
        check_url = f"{NYE_NOTIFY_URL}?campaign={urllib.parse.quote(NYE_CAMPAIGN_ID)}"
        try:
            req_chk = urlrequest.Request(check_url, headers=headers, method="GET")
            with _urlopen_with_proxy(req_chk, timeout=12, proxy_url=pinned, cookie_jar=cookie_jar) as r_chk:
                chk_json = json.loads(r_chk.read().decode("utf-8", errors="ignore") or "{}")
            if chk_json.get("shouldNotify") is True and chk_json.get("value"):
                save_child(
                    f"offer_claims/{uid}",
                    f"{clean_m}_nye",
                    {"mobile": clean_m, "offer": "nye", "status": "already", "slot": _safe_int(slot, NYE_SLOT_VALUE) or NYE_SLOT_VALUE, "campaign": NYE_CAMPAIGN_ID, "created_at": now_ist_str()},
                )
                return {"mobile": clean_m, "success": True, "status": "already", "message": "Already claimed"}
        except Exception:
            pass

        payload = json.dumps({"campaign": NYE_CAMPAIGN_ID, "value": _safe_int(slot, NYE_SLOT_VALUE) or NYE_SLOT_VALUE, "note": ""}).encode("utf-8")
        try:
            req_vote = urlrequest.Request(NYE_NOTIFY_URL, data=payload, headers=headers, method="POST")
            with _urlopen_with_proxy(req_vote, timeout=15, proxy_url=pinned, cookie_jar=cookie_jar) as r_vote:
                vote_raw = r_vote.read().decode("utf-8", errors="ignore")
                vote_json = json.loads(vote_raw) if vote_raw else {}
                http_code = int(r_vote.status)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="ignore") if e.fp else ""
            return {"mobile": clean_m, "success": False, "error": f"HTTP {e.code}: {raw[:160]}"}
        except Exception as e:
            return {"mobile": clean_m, "success": False, "error": f"network: {e}"}

    msg = str(vote_json.get("status_message") or vote_json.get("message") or f"HTTP {http_code}")
    ok = http_code == 200 and (
        vote_json.get("success") is True
        or vote_json.get("shouldNotify") is True
        or vote_json.get("status_code") in (0, 1)
        or bool(re.search(r"success|subscribed|notify|claimed|pass", msg, re.IGNORECASE))
    )
    if not ok:
        return {"mobile": clean_m, "success": False, "error": f"rejected: {msg}"}
    save_child(
        f"offer_claims/{uid}",
        f"{clean_m}_nye",
        {"mobile": clean_m, "offer": "nye", "status": "claimed", "slot": _safe_int(slot, NYE_SLOT_VALUE) or NYE_SLOT_VALUE, "campaign": NYE_CAMPAIGN_ID, "created_at": now_ist_str()},
    )
    return {"mobile": clean_m, "success": True, "status": "claimed", "message": "Claimed NYE Party Pass"}


# ─── WALLET, UPI, QR, ACCESS KEY & COUPON HELPERS ───
def get_active_upi_id() -> str:
    doc = fb_ref("config/upi").get()
    if isinstance(doc, dict) and str(doc.get("upi_id") or "").strip():
        return str(doc["upi_id"]).strip()
    val = fb_ref("config/upi_id").get()
    if isinstance(val, str) and val.strip():
        return val.strip()
    return "merchant@upi"


def set_active_upi_id(new_upi_id: str) -> str:
    clean = (new_upi_id or "").strip()
    save_set(
        "config/upi",
        {
            "upi_id": clean,
            "updatedBy": ADMIN_CHAT_ID,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        },
    )
    save_set("config/upi_id", clean)
    return clean


def get_order_fee() -> float:
    doc = fb_ref("config/order_fee").get()
    if isinstance(doc, dict):
        return round(_safe_float(doc.get("fee", 0.0), 0.0), 2)
    return round(_safe_float(doc, 0.0), 2)


def set_order_fee(fee: float) -> float:
    clean = round(float(fee), 2)
    save_set("config/order_fee", {"fee": clean, "updatedAt": datetime.now(timezone.utc).isoformat()})
    return clean


def validate_order_fee(raw_text: str) -> tuple[bool, float, str]:
    cleaned_fee = (raw_text or "").strip().replace("₹", "").replace(",", "").strip()
    if not re.fullmatch(r"\d+(\.\d{1,2})?", cleaned_fee):
        return False, 0.0, "Invalid fee format. Enter a valid number (e.g. 0, 5, or 12.50)."
    fee = round(float(cleaned_fee), 2)
    if not math.isfinite(fee) or fee < 0 or fee > MAX_WALLET_TOPUP:
        return False, 0.0, f"Fee must be between ₹0 and ₹{MAX_WALLET_TOPUP:g}."
    return True, fee, ""


def _deterministic_access_key(user_id: int) -> str:
    digest = hashlib.sha256(f"gbx_swg_key:{int(user_id)}".encode("utf-8")).digest()
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    p1 = "".join(alphabet[digest[i] % len(alphabet)] for i in range(4))
    p2 = "".join(alphabet[digest[4 + i] % len(alphabet)] for i in range(3))
    return f"GBX-SWG-{p1}-{p2}"


def get_or_create_user_access_key(user_id: int) -> str:
    ref = fb_ref(f"bot_users/{user_id}")
    doc = ref.get() or {}
    existing = str(doc.get("access_key") or "").strip().upper()
    if re.fullmatch(r"GBX-SWG-[A-Z0-9]{4}-[A-Z0-9]{3}", existing):
        key = existing
    else:
        key = _deterministic_access_key(user_id)
        save_update(
            f"bot_users/{user_id}",
            {"access_key": key, "user_id": int(user_id), "telegramUserId": str(user_id)},
        )
    save_update(
        f"access_keys/{key}",
        {
            "key": key,
            "user_id": int(user_id),
            "telegramUserId": str(user_id),
            "ownerKey": f"tg_{user_id}",
            "active": True,
        },
    )
    save_update(
        f"users/{user_id}",
        {
            "access_key": key,
            "user_id": int(user_id),
            "telegramUserId": str(user_id),
            "ownerKey": f"tg_{user_id}",
        },
    )
    return key


def append_wallet_receipt(user_id: int, entry: dict[str, Any]) -> None:
    receipt_id = str(entry.get("order_id") or entry.get("txid") or f"RCP{int(time.time())}")
    save_child(f"wallet_receipts/{user_id}", receipt_id, entry)


def credit_user_wallet(user_id: int, amount: float, source: str = "deposit", ref_id: str = "") -> tuple[float, float]:
    with _WALLET_LOCK:
        uref = fb_ref(f"users/{user_id}")
        bref = fb_ref(f"bot_users/{user_id}")
        wref = fb_ref(f"wallets/{user_id}")
        u = uref.get() or {}
        w = wref.get() or {}
        b = bref.get() or {}
        prev_bal = round(_safe_float(w.get("balance", u.get("wallet_balance", b.get("balance", 0.0))), 0.0), 2)
        new_bal = round(prev_bal + float(amount), 2)
        save_update(f"users/{user_id}", {"wallet_balance": new_bal, "user_id": int(user_id)})
        save_update(f"bot_users/{user_id}", {"user_id": int(user_id), "wallet_balance": new_bal, "balance": new_bal})
        save_update(f"wallets/{user_id}", {"balance": new_bal, "updatedAt": datetime.now(timezone.utc).isoformat()})
        append_wallet_receipt(
            user_id,
            {
                "order_id": ref_id or f"WAL{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}{secrets.token_hex(2).upper()}",
                "source": source,
                "amount": round(float(amount), 2),
                "previous_balance": prev_bal,
                "new_balance": new_bal,
                "created_at": now_ist_str(),
            },
        )
        return prev_bal, new_bal


def generate_upi_qr(amount: float, order_note: str = "OrderPayment", upi_id: str | None = None) -> tuple[io.BytesIO, str]:
    active_upi = (upi_id or get_active_upi_id()).strip()
    params = {"pa": active_upi, "pn": MERCHANT_NAME, "am": f"{amount:.2f}", "cu": "INR", "tn": order_note}
    upi_url = f"upi://pay?{urllib.parse.urlencode(params)}"
    qr = qrcode.QRCode(version=1, box_size=10, border=4)
    qr.add_data(upi_url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    bio = io.BytesIO()
    bio.name = "qr.png"
    img.save(bio, "PNG")
    bio.seek(0)
    return bio, upi_url


def create_bot_promo_coupon(amount: float, max_users: int) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).isoformat()
    while True:
        code = f"GBX-{secrets.token_hex(5).upper()}"
        if fb_ref(f"bot_promo_coupons/{code}").get() is None:
            break
    data = {
        "code": code,
        "amount": round(float(amount), 2),
        "max_users": int(max_users),
        "claimed_count": 0,
        "claimed_by": {},
        "is_active": True,
        "created_at": now_iso,
    }
    save_set(f"bot_promo_coupons/{code}", data)
    return data


def redeem_bot_promo_coupon(user_id: int, raw_code: str) -> dict[str, Any]:
    clean_code = (raw_code or "").strip().upper()
    if not clean_code or not re.fullmatch(r"[A-Z0-9_-]{3,40}", clean_code):
        return {"ok": False, "reason": "Invalid coupon code format. Please check the code and try again."}
    with _COUPON_LOCK:
        cref = fb_ref(f"bot_promo_coupons/{clean_code}")
        coupon = cref.get()
        if not isinstance(coupon, dict):
            return {"ok": False, "reason": "Coupon code not found or invalid."}
        if not coupon.get("is_active", True):
            return {"ok": False, "reason": "This coupon code is no longer active."}
        claimed_by = coupon.get("claimed_by")
        if not isinstance(claimed_by, dict):
            claimed_by = {}
        if str(user_id) in claimed_by:
            return {"ok": False, "reason": "You have already claimed this coupon code."}
        max_users = _safe_int(coupon.get("max_users", 0), 0)
        claimed_count = _safe_int(coupon.get("claimed_count", len(claimed_by)), len(claimed_by))
        if claimed_count >= max_users:
            save_update(f"bot_promo_coupons/{clean_code}", {"is_active": False})
            return {"ok": False, "reason": "This coupon has reached its maximum user claim limit."}
        amount = round(_safe_float(coupon.get("amount", 0.0), 0.0), 2)
        now_iso = datetime.now(timezone.utc).isoformat()
        order_id = f"CPN{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}{secrets.token_hex(2).upper()}"
        new_claimed_count = claimed_count + 1
        updates: dict[str, Any] = {
            f"claimed_by/{user_id}": {"user_id": user_id, "amount": amount, "order_id": order_id, "claimed_at": now_iso},
            "claimed_count": new_claimed_count,
        }
        if new_claimed_count >= max_users:
            updates["is_active"] = False
        save_update(f"bot_promo_coupons/{clean_code}", updates)
        save_child(
            "coupon_orders",
            order_id,
            {
                "order_id": order_id,
                "user_id": int(user_id),
                "code": clean_code,
                "amount": amount,
                "claimed_at": now_iso,
                "claimed_at_ist": now_ist_str(),
            },
        )
        prev_avail, new_avail = credit_user_wallet(user_id, amount, source="coupon_redeem", ref_id=order_id)
        u = fb_ref(f"users/{user_id}").get() or {}
        ref_bal = _safe_float(u.get("referral_earnings", 0.0), 0.0)
        return {
            "ok": True,
            "order_id": order_id,
            "code": clean_code,
            "amount": amount,
            "previous_available_balance": prev_avail,
            "new_available_balance": new_avail,
            "referral_balance": ref_bal,
            "total_balance": round(new_avail + ref_bal, 2),
            "remaining_claims": max(0, max_users - new_claimed_count),
        }


def get_user_stats(user_id: int) -> dict[str, Any]:
    u = fb_ref(f"users/{user_id}").get() or {}
    b = fb_ref(f"bot_users/{user_id}").get() or {}
    w = fb_ref(f"wallets/{user_id}").get() or {}
    wallet_bal = round(_safe_float(w.get("balance", u.get("wallet_balance", b.get("balance", 0.0))), 0.0), 2)
    ref_earn = round(_safe_float(u.get("referral_earnings", 0.0), 0.0), 2)
    total_bal = round(wallet_bal + ref_earn, 2)
    sessions = _get_user_sessions(str(user_id))
    if not sessions:
        raw_sessions = b.get("sessions_json") or u.get("sessions_json") or "[]"
        sessions = extract_json_sessions_from_upload("sessions.json", str(raw_sessions).encode("utf-8"))
    return {
        "status": "Active" if b.get("verified", True) else "Pending",
        "accounts_count": len(sessions) or _safe_int(u.get("accounts_count", b.get("accounts_count", 0)), 0),
        "orders_count": _safe_int(u.get("orders_count", b.get("orders_count", 0)), 0),
        "wallet_balance": wallet_bal,
        "referral_earnings": ref_earn,
        "total_balance": total_bal,
        "order_fee": get_order_fee(),
        "sessions": sessions,
    }


def create_payment_session(
    user_id: int, amount: float, chat_id: int, username: str = "", purpose: str = "wallet",
    slot_id: str = "", sub_id: str = "", quantity: int = 1,
) -> tuple[dict[str, Any], list[str]]:
    with _DEPOSIT_LOCK:
        now_ts = int(time.time())
        expires_ts = now_ts + PAYMENT_SESSION_TTL_SECONDS
        txid = f"TXN{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}{secrets.token_hex(3).upper()}"
        order_id = f"ORD{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}{secrets.token_hex(2).upper()}"
        upi_id = get_active_upi_id()
        deps_ref = fb_ref("wallet_deposits")
        all_deps = deps_ref.get()
        cancelled_txids: list[str] = []
        cancel_updates: dict[str, Any] = {}
        if isinstance(all_deps, dict):
            for old_id, dep in all_deps.items():
                if isinstance(dep, dict) and _safe_int(dep.get("user_id", 0), 0) == user_id and dep.get("status") == "pending":
                    cancelled_txids.append(old_id)
                    cancel_updates[f"{old_id}/status"] = "cancelled"
        if cancel_updates:
            deps_ref.update(cancel_updates)
        session_data = {
            "txid": txid,
            "order_id": order_id,
            "user_id": user_id,
            "username": username or "",
            "chat_id": chat_id,
            "upi_id": upi_id,
            "qr_message_id": None,
            "admin_approval_message_id": None,
            "last_recheck_ts": 0,
            "purpose": purpose,
            "slot_id": slot_id,
            "sub_id": sub_id,
            "quantity": int(quantity),
            "amount": float(amount),
            "utr": "",
            "attempts": 0,
            "status": "pending",
            "created_at": now_ts,
            "created_at_str": now_ist_str(),
            "expires_at": expires_ts,
            "submitted_at": "",
            "verified_at": "",
        }
        save_child("wallet_deposits", txid, session_data)
        return session_data, cancelled_txids


def validate_custom_wallet_amount(raw_text: str) -> tuple[bool, float, str]:
    cleaned_amt = raw_text.strip().replace("₹", "").replace(",", "").strip()
    if not re.fullmatch(r"\d+(\.\d{1,2})?", cleaned_amt):
        return False, 0.0, "Invalid amount format. Enter a valid number."
    amount = round(float(cleaned_amt), 2)
    if not math.isfinite(amount) or amount < MIN_WALLET_TOPUP or amount > MAX_WALLET_TOPUP:
        return False, 0.0, f"Amount must be between ₹{MIN_WALLET_TOPUP:g} and ₹{MAX_WALLET_TOPUP:g}."
    return True, amount, ""


def format_admin_deposit_card(dep: dict[str, Any], status_banner: str = "PENDING APPROVAL") -> str:
    uid = dep.get("user_id", "")
    uname = dep.get("username") or "N/A"
    uname_disp = f"@{html.escape(uname)}" if uname != "N/A" else "N/A"
    txid = html.escape(str(dep.get("txid", "")))
    order_id = html.escape(str(dep.get("order_id", "")))
    amt = _safe_float(dep.get("amount", 0.0), 0.0)
    upi_id = html.escape(str(dep.get("upi_id", "")))
    utr = html.escape(str(dep.get("utr", "-")))
    created = html.escape(str(dep.get("created_at_str", "")))
    submitted = html.escape(str(dep.get("submitted_at", now_ist_str())))
    verified = html.escape(str(dep.get("verified_at", "")))
    lines = [
        f"💳 <b>Deposit Verification — {html.escape(status_banner)}</b>",
        "",
        f"👤 <b>User ID:</b> <code>{uid}</code> ({uname_disp})",
        f"🔖 <b>Txn ID:</b> <code>{txid}</code>",
        f"📦 <b>Order ID:</b> <code>{order_id}</code>",
        f"💰 <b>Amount:</b> <b>₹{amt:.2f}</b>",
        f"🏦 <b>UPI ID:</b> <code>{upi_id}</code>",
        f"🧾 <b>UTR / Ref:</b> <code>{utr}</code>",
        f"🕒 <b>Created:</b> {created}",
        f"📨 <b>Submitted:</b> {submitted}",
    ]
    if verified:
        lines.append(f"✅ <b>Processed:</b> {verified}")
    return "\n".join(lines)


# ─── FORCE-SUB & STYLED KEYBOARDS ───
async def get_unjoined_channels(bot, user_id: int) -> Dict[str, Dict[str, str]]:
    unjoined: Dict[str, Dict[str, str]] = {}
    for chat_id_str, info in CHANNELS.items():
        try:
            member = await bot.get_chat_member(chat_id=int(chat_id_str), user_id=user_id)
            if member.status in ("left", "kicked"):
                unjoined[chat_id_str] = info
        except Exception as e:
            logger.warning(f"Force-sub check failed for {chat_id_str}: {e}")
            unjoined[chat_id_str] = info
    return unjoined


def build_force_sub_keyboard(unjoined: Dict[str, Dict[str, str]]) -> InlineKeyboardMarkup:
    rows = [[styled_inline_btn(info["name"], "primary", url=info["url"])] for info in unjoined.values()]
    rows.append([styled_inline_btn("✅ Joined / Verify", "success", callback_data="verify_subs")])
    return InlineKeyboardMarkup(rows)


def build_main_menu_keyboard() -> ReplyKeyboardMarkup:
    web_url = get_mini_web_url()
    web_btn = styled_kb_btn(MENU_TEXT_WEB, "primary", web_app=WebAppInfo(url=web_url))
    return ReplyKeyboardMarkup(
        [
            [web_btn],
            [styled_kb_btn(MENU_TEXT_WALLET, "success"), styled_kb_btn(MENU_TEXT_BUY, "success")],
            [styled_kb_btn(MENU_TEXT_BULK_LOGIN, "primary"), styled_kb_btn(MENU_TEXT_BULK_EXPORT, "danger")],
        ],
        resize_keyboard=True,
    )


def build_wallet_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [styled_inline_btn("🎟️ Claim Coupon", "primary", callback_data="wallet_claim_coupon")],
            [
                styled_inline_btn("₹15", "success", callback_data="wallet_amt:15"),
                styled_inline_btn("₹50", "success", callback_data="wallet_amt:50"),
            ],
            [styled_inline_btn("✏️ Custom Amount", "primary", callback_data="wallet_custom")],
            [styled_inline_btn("❌ Cancel", "danger", callback_data="back_to_home")],
        ]
    )


def build_admin_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [styled_inline_btn("📢 Broadcast", "primary", callback_data="admin_broadcast")],
            [styled_inline_btn("👥 User List", "success", callback_data="admin_user_list")],
            [styled_inline_btn("🌐 Proxy Manager", "primary", callback_data="admin_proxy_menu")],
            [styled_inline_btn("🏦 Change UPI ID", "success", callback_data="admin_change_upi")],
            [styled_inline_btn("💸 Change Order Fee", "primary", callback_data="admin_change_fee")],
            [styled_inline_btn("🎟️ Create Coupon for Bot", "danger", callback_data="admin_create_coupon")],
        ]
    )


def build_proxy_menu_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [
                styled_inline_btn("➕ Add Proxy", "success", callback_data="admin_proxy_add"),
                styled_inline_btn("🗑️ Remove Proxy", "danger", callback_data="admin_proxy_remove"),
            ],
            [styled_inline_btn("⬅️ Back to Admin", "primary", callback_data="admin_back")],
        ]
    )


def format_admin_menu_text() -> str:
    pool = get_proxy_pool()
    return (
        "🛡️ <b>Admin Control Panel</b>\n\n"
        f"🏦 <b>Wallet Top-Up UPI:</b> <code>{html.escape(get_active_upi_id())}</code>\n\n"
        f"💸 <b>Current Order Fee:</b> <b>₹{get_order_fee():.2f}</b>\n\n"
        f"🌐 <b>Saved Proxies:</b> <b>{len(pool)}</b>\n\n"
        "⚙️ <b>Select an administrative action below:</b>"
    )


def format_proxy_menu_text() -> str:
    pool = get_proxy_pool()
    if pool:
        preview = "\n".join(f"{i + 1}. <code>{html.escape(p)}</code>" for i, p in enumerate(pool[:25]))
    else:
        preview = "<i>No proxies are currently saved in Firebase.</i>"
    return (
        "🌐 <b>Proxy Manager</b>\n\n"
        f"📦 <b>Total Active Proxies:</b> <b>{len(pool)}</b>\n\n"
        f"{preview}\n\n"
        "Choose an option below to add or remove proxies:"
    )


def format_welcome_message(user_id: int) -> str:
    st = get_user_stats(user_id)
    return (
        "🚀 <b>Welcome to GBX Swiggy Pro Bot</b>\n\n"
        "📱 <b>You can use the mini web app for orders.</b>\n\n"
        f"🟢 <b>Status:</b> <b>{html.escape(st['status'])}</b>\n\n"
        f"👤 <b>Total Accounts:</b> <b>{st['accounts_count']}</b>\n\n"
        f"📦 <b>Total Orders:</b> <b>{st['orders_count']}</b>\n\n"
        f"💰 <b>Balance:</b> <b>₹{st['total_balance']:.2f}</b>\n\n"
        f"💸 <b>Order Fee:</b> <b>₹{st['order_fee']:.2f}</b>"
    )


def format_wallet_message(stats: dict[str, Any]) -> str:
    return (
        "💰 <b>My Wallet</b>\n\n"
        "🏦 <b>Manage your funds and top up instantly via UPI QR.</b>\n\n"
        f"💵 <b>Available Balance:</b> <b>₹{stats['wallet_balance']:.2f}</b>\n\n"
        f"🎁 <b>Referral Balance:</b> <b>₹{stats['referral_earnings']:.2f}</b>\n\n"
        f"📊 <b>Total Balance:</b> <b>₹{stats['total_balance']:.2f}</b>\n\n"
        f"➕ <b>Minimum Top-Up:</b> <b>₹{MIN_WALLET_TOPUP:g}</b>"
    )


async def send_upi_qr(update: Update, context: ContextTypes.DEFAULT_TYPE, amount: float) -> None:
    user = update.effective_user
    chat = update.effective_chat
    if not user or not chat:
        return
    session, _ = await asyncio.to_thread(
        create_payment_session,
        user.id,
        amount,
        chat.id,
        user.username or "",
        "wallet",
    )
    txid = session["txid"]
    upi_id = session["upi_id"]
    qr_bio, upi_url = await asyncio.to_thread(generate_upi_qr, amount, txid, upi_id)
    context.user_data["awaiting_utr_txid"] = txid
    caption = (
        "🧾 <b>Wallet Top-Up QR</b>\n\n"
        f"🔖 <b>Txn ID:</b> <code>{html.escape(txid)}</code>\n\n"
        f"💰 <b>Amount:</b> <b>₹{amount:.2f}</b>\n\n"
        f"🏦 <b>UPI ID:</b> <code>{html.escape(upi_id)}</code>\n\n"
        f"🔗 <b>UPI Link:</b> <code>{html.escape(upi_url)}</code>\n\n"
        "📲 <b>Complete the payment and reply with your 12-digit UTR/Reference number for verification.</b>"
    )
    if update.callback_query and update.callback_query.message:
        try:
            await update.callback_query.message.delete()
        except TelegramError:
            pass
    sent_msg = await context.bot.send_photo(chat_id=chat.id, photo=qr_bio, caption=caption, parse_mode="HTML")
    await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"qr_message_id": sent_msg.message_id})


# ─── COMMANDS & HANDLERS ───
async def start_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private" or not update.message:
        return
    clear_pending_states(context)
    user = update.effective_user
    unjoined = await get_unjoined_channels(context.bot, user.id)
    if unjoined:
        await update.message.reply_text(
            "🔐 <b>Access Verification Required</b>\n\n"
            "📢 <b>Please join all required channels and groups below to continue:</b>",
            reply_markup=build_force_sub_keyboard(unjoined),
            parse_mode="HTML",
        )
        return
    key = await asyncio.to_thread(get_or_create_user_access_key, user.id)
    await asyncio.to_thread(save_update, f"bot_users/{user.id}", {"user_id": user.id, "username": user.username or "", "verified": True, "access_key": key})
    await asyncio.to_thread(save_update, f"users/{user.id}", {"user_id": user.id, "username": user.username or "", "access_key": key})
    welcome_text = await asyncio.to_thread(format_welcome_message, user.id)
    await update.message.reply_text(
        welcome_text,
        reply_markup=build_main_menu_keyboard(),
        parse_mode="HTML",
    )


async def key_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private" or not update.message:
        return
    clear_pending_states(context)
    user = update.effective_user
    if not user:
        return
    access_key = await asyncio.to_thread(get_or_create_user_access_key, user.id)
    await update.message.reply_text(
        "🔑 <b>Here Is Your Access Key</b>\n\n"
        f"🛡 <code>{html.escape(access_key)}</code>\n\n"
        "📌 <b>This permanent key is bound to your Telegram account.</b>",
        parse_mode="HTML",
    )


async def admin_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private" or not update.message:
        return
    clear_pending_states(context)
    user = update.effective_user
    if not user or user.id != ADMIN_CHAT_ID:
        return
    admin_text = await asyncio.to_thread(format_admin_menu_text)
    await update.message.reply_text(
        admin_text,
        reply_markup=build_admin_keyboard(),
        parse_mode="HTML",
    )


def _process_deposit_decision(action: str, txid: str, admin_uid: int) -> Dict[str, Any]:
    with _DEPOSIT_LOCK:
        dep_ref = fb_ref(f"wallet_deposits/{txid}")
        dep = dep_ref.get()
        if not isinstance(dep, dict):
            return {"ok": False, "alert": "Deposit record not found."}
        cur_status = str(dep.get("status", "")).lower()
        if cur_status in ("approved", "rejected"):
            return {"ok": False, "alert": f"Already {cur_status}."}
        if cur_status != "utr_submitted":
            return {"ok": False, "alert": f"Cannot process deposit in '{cur_status}' status."}

        target_uid = _safe_int(dep.get("user_id", 0), 0)
        target_chat = _safe_int(dep.get("chat_id") or target_uid, target_uid)
        amount = round(_safe_float(dep.get("amount", 0.0), 0.0), 2)
        utr = str(dep.get("utr", "")).strip()
        processed_str = now_ist_str()

        if action == "dep_approve":
            if utr:
                used_entry = fb_ref(f"used_utrs/{utr}").get()
                if isinstance(used_entry, dict) and used_entry.get("txid") not in (None, txid):
                    return {"ok": False, "alert": "This UTR was already approved for another transaction!"}
                save_set(
                    f"used_utrs/{utr}",
                    {
                        "utr": utr,
                        "txid": txid,
                        "user_id": target_uid,
                        "amount": amount,
                        "approved_at": processed_str,
                    },
                )
            prev_bal, new_bal = credit_user_wallet(target_uid, amount, source="deposit", ref_id=txid)
            dep["status"] = "approved"
            dep["verified_at"] = processed_str
            save_update(f"wallet_deposits/{txid}", {"status": "approved", "verified_at": processed_str, "approved_by": admin_uid})
            return {
                "ok": True,
                "action": "approved",
                "dep": dep,
                "target_chat": target_chat,
                "amount": amount,
                "utr": utr,
                "prev_bal": prev_bal,
                "new_bal": new_bal,
            }

        dep["status"] = "rejected"
        dep["verified_at"] = processed_str
        save_update(f"wallet_deposits/{txid}", {"status": "rejected", "verified_at": processed_str, "rejected_by": admin_uid})
        return {
            "ok": True,
            "action": "rejected",
            "dep": dep,
            "target_chat": target_chat,
            "amount": amount,
            "utr": utr,
        }


async def callback_router(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    if not query or not query.data:
        return
    user = query.from_user
    data = query.data

    if data == "verify_subs":
        unjoined = await get_unjoined_channels(context.bot, user.id)
        if unjoined:
            await query.answer("Please join all required channels and groups first.", show_alert=True)
            return
        clear_pending_states(context)
        key = await asyncio.to_thread(get_or_create_user_access_key, user.id)
        await asyncio.to_thread(save_update, f"bot_users/{user.id}", {"user_id": user.id, "username": user.username or "", "verified": True, "access_key": key})
        await asyncio.to_thread(save_update, f"users/{user.id}", {"user_id": user.id, "username": user.username or "", "access_key": key})
        welcome_text = await asyncio.to_thread(format_welcome_message, user.id)
        await query.answer("Verification successful!")
        await context.bot.send_message(
            chat_id=query.message.chat.id,
            text=welcome_text,
            reply_markup=build_main_menu_keyboard(),
            parse_mode="HTML",
        )
        return

    if data == "back_to_home":
        clear_pending_states(context)
        welcome_text = await asyncio.to_thread(format_welcome_message, user.id)
        await query.answer()
        await query.edit_message_text(welcome_text, parse_mode="HTML")
        return

    if data == "wallet_claim_coupon":
        clear_pending_states(context)
        context.user_data["awaiting_promo_coupon"] = True
        await query.answer()
        await query.message.reply_text(
            "🎟️ <b>Claim Promo Coupon</b>\n\n"
            "✍️ <b>Enter your coupon code</b> (e.g. <code>GBX-XXXXXXXXXX</code>):",
            parse_mode="HTML",
        )
        return

    if data.startswith("wallet_amt:"):
        clear_pending_states(context)
        amt = _safe_float(data.split(":", 1)[1], 0.0)
        if amt < MIN_WALLET_TOPUP or amt > MAX_WALLET_TOPUP:
            await query.answer("Invalid amount.", show_alert=True)
            return
        await query.answer()
        await send_upi_qr(update, context, amt)
        return

    if data == "wallet_custom":
        clear_pending_states(context)
        context.user_data["awaiting_wallet_amount"] = True
        await query.answer()
        await query.message.reply_text(
            "✏️ <b>Custom Top-Up Amount</b>\n\n"
            f"💰 <b>Allowed Range:</b> <b>₹{MIN_WALLET_TOPUP:g} - ₹{MAX_WALLET_TOPUP:g}</b>",
            parse_mode="HTML",
        )
        return

    if user.id != ADMIN_CHAT_ID:
        await query.answer("Admin access required.", show_alert=True)
        return

    if data.startswith("dep_approve:") or data.startswith("dep_reject:"):
        action, txid = data.split(":", 1)
        res = await asyncio.to_thread(_process_deposit_decision, action, txid, user.id)
        if not res.get("ok"):
            await query.answer(str(res.get("alert", "Action failed.")), show_alert=True)
            return

        dep = res["dep"]
        target_chat = int(res["target_chat"])
        amount = float(res["amount"])
        utr = str(res["utr"])

        if res["action"] == "approved":
            prev_bal = float(res["prev_bal"])
            new_bal = float(res["new_bal"])
            await query.answer("Deposit approved & balance credited!")
            try:
                await query.edit_message_text(
                    format_admin_deposit_card(dep, "APPROVED"),
                    parse_mode="HTML",
                )
            except TelegramError:
                pass
            await context.bot.send_message(
                chat_id=target_chat,
                text=(
                    "✅ <b>Wallet Top-Up Approved</b>\n\n"
                    f"🔖 <b>Txn ID:</b> <code>{html.escape(txid)}</code>\n"
                    f"🧾 <b>UTR:</b> <code>{html.escape(utr)}</code>\n"
                    f"💵 <b>Credited:</b> <b>₹{amount:.2f}</b>\n"
                    f"💰 <b>Previous Balance:</b> ₹{prev_bal:.2f}\n"
                    f"💰 <b>New Balance:</b> <b>₹{new_bal:.2f}</b>"
                ),
                parse_mode="HTML",
            )
            return

        await query.answer("Deposit rejected.")
        try:
            await query.edit_message_text(
                format_admin_deposit_card(dep, "REJECTED"),
                parse_mode="HTML",
            )
        except TelegramError:
            pass
        await context.bot.send_message(
            chat_id=target_chat,
            text=(
                "❌ <b>Wallet Top-Up Rejected</b>\n\n"
                f"🔖 <b>Txn ID:</b> <code>{html.escape(txid)}</code>\n"
                f"🧾 <b>UTR:</b> <code>{html.escape(utr)}</code>\n"
                f"💰 <b>Amount:</b> <b>₹{amount:.2f}</b>\n\n"
                "Please double-check your payment and contact support if money was deducted."
            ),
            parse_mode="HTML",
        )
        return

    clear_pending_states(context)
    if data == "admin_back":
        await query.answer()
        admin_text = await asyncio.to_thread(format_admin_menu_text)
        try:
            await query.edit_message_text(
                admin_text,
                reply_markup=build_admin_keyboard(),
                parse_mode="HTML",
            )
        except TelegramError:
            await query.message.reply_text(
                admin_text,
                reply_markup=build_admin_keyboard(),
                parse_mode="HTML",
            )
    elif data == "admin_change_upi":
        context.user_data["admin_state"] = "change_upi"
        cur_upi = await asyncio.to_thread(get_active_upi_id)
        await query.answer()
        await query.message.reply_text(
            "🏦 <b>Change Wallet Top-Up UPI ID</b>\n\n"
            f"📌 <b>Current UPI ID:</b> <code>{html.escape(cur_upi)}</code>\n\n"
            "✍️ Send the new UPI ID (e.g. <code>yourname@okaxis</code> or <code>merchant@ybl</code>).\n"
            "<i>Note: This applies strictly to wallet balance top-ups inside the bot. Swiggy order QRs inside the Mini App come directly from Swiggy.</i>",
            reply_markup=InlineKeyboardMarkup(
                [[styled_inline_btn("⬅️ Back to Admin", "primary", callback_data="admin_back")]]
            ),
            parse_mode="HTML",
        )
    elif data == "admin_proxy_menu":
        await query.answer()
        proxy_text = await asyncio.to_thread(format_proxy_menu_text)
        try:
            await query.edit_message_text(
                proxy_text,
                reply_markup=build_proxy_menu_keyboard(),
                parse_mode="HTML",
            )
        except TelegramError:
            await query.message.reply_text(
                proxy_text,
                reply_markup=build_proxy_menu_keyboard(),
                parse_mode="HTML",
            )
    elif data == "admin_proxy_add":
        context.user_data["admin_state"] = "proxy_add"
        await query.answer()
        await query.message.reply_text(
            "➕ <b>Add Proxies</b>\n\n"
            "Send one or more proxies (one per line).\n"
            "Supported formats:\n"
            "• <code>http://user:pass@ip:port</code>\n"
            "• <code>ip:port:user:pass</code>\n"
            "• <code>socks5://user:pass@ip:port</code>\n"
            "• <code>ip:port</code>",
            reply_markup=InlineKeyboardMarkup(
                [[styled_inline_btn("⬅️ Back to Proxy Menu", "primary", callback_data="admin_proxy_menu")]]
            ),
            parse_mode="HTML",
        )
    elif data == "admin_proxy_remove":
        context.user_data["admin_state"] = "proxy_remove"
        pool = await asyncio.to_thread(get_proxy_pool)
        listing = "\n".join(f"{i + 1}. <code>{html.escape(p)}</code>" for i, p in enumerate(pool)) or "<i>Empty</i>"
        await query.answer()
        await query.message.reply_text(
            "🗑️ <b>Remove Proxy</b>\n\n"
            "Reply with:\n"
            "• A proxy number (e.g. <code>1</code>)\n"
            "• An exact proxy URL/line\n"
            "• <code>ALL</code> to clear every saved proxy\n\n"
            f"{listing}",
            reply_markup=InlineKeyboardMarkup(
                [[styled_inline_btn("⬅️ Back to Proxy Menu", "primary", callback_data="admin_proxy_menu")]]
            ),
            parse_mode="HTML",
        )
    elif data == "admin_broadcast":
        context.user_data["admin_state"] = "broadcast_msg"
        await query.answer()
        await query.message.reply_text(
            "📢 <b>Broadcast Message</b>\n\n"
            "✍️ <b>Send the message you want to deliver to all registered users:</b>",
            parse_mode="HTML",
        )
    elif data == "admin_user_list":
        uids = await asyncio.to_thread(list_all_user_ids)
        await query.answer()
        preview = "\n".join(f"👤 <code>{html.escape(u)}</code>" for u in uids[:100]) or "No users found."
        await query.message.reply_text(
            f"👥 <b>Registered Users:</b> <b>{len(uids)}</b>\n\n{preview}",
            parse_mode="HTML",
        )
    elif data == "admin_change_fee":
        context.user_data["admin_state"] = "change_fee"
        await query.answer()
        await query.message.reply_text(
            "💸 <b>Update Order Fee</b>\n\n"
            "✍️ <b>Enter the new per-order fee</b> (e.g. <code>5</code>, <code>12.50</code>, or <code>0</code>):",
            parse_mode="HTML",
        )
    elif data == "admin_create_coupon":
        context.user_data["admin_state"] = "coupon_amount"
        await query.answer()
        await query.message.reply_text(
            "🎟️ <b>Create Bot Coupon</b>\n\n"
            "💰 <b>Enter coupon credit amount (₹):</b>",
            parse_mode="HTML",
        )


def _process_bulk_sessions(uid_str: str, filename: str, raw_bytes: bytes) -> Dict[str, Any]:
    extracted = extract_json_sessions_from_upload(filename, raw_bytes)
    logged_in = 0
    failed = 0
    expired = 0
    fresh_count = 0
    used_count = 0

    for entry in extracted:
        mob = re.sub(r"\D", "", str(entry.get("mobile") or entry.get("phone") or ""))[-10:]
        if not mob:
            failed += 1
            continue
        with _get_account_lock(uid_str, mob):
            rec = canonical_session_record(uid_str, mob, entry, login_mode="json")
            st, checked_rec = check_swiggy_session_and_orders(mob, rec, cookie_jar=_get_account_cookie_jar(uid_str, mob))
            if st == "expired":
                expired += 1
                continue
            if st == "used":
                used_count += 1
            elif st == "fresh":
                fresh_count += 1
            save_child(f"sessions/{uid_str}", mob, checked_rec)
            logged_in += 1

    merged_list = sync_sessions_json_blob(uid_str)
    return {
        "found": len(extracted),
        "logged_in": logged_in,
        "failed": failed,
        "expired": expired,
        "fresh_count": fresh_count,
        "used_count": used_count,
        "total": len(merged_list),
    }


async def handle_bulk_upload(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private" or not update.message:
        return
    if not context.user_data.get("awaiting_bulk_login"):
        return
    doc = update.message.document
    if not doc:
        await update.message.reply_text(
            "⚠️ <b>Invalid Attachment</b>\n\n"
            "📎 <b>Please send a .js, .json, .txt, or .zip file.</b>",
            parse_mode="HTML",
        )
        return

    status_msg = await update.message.reply_text(
        "⏳ <b>Extracting & verifying sessions...</b>",
        parse_mode="HTML",
    )

    tg_file = await doc.get_file()
    raw_bytes = bytes(await tg_file.download_as_bytearray())
    user = update.effective_user
    uid_str = str(user.id)

    try:
        summary = await asyncio.to_thread(_process_bulk_sessions, uid_str, doc.file_name or "upload.txt", raw_bytes)
    except ValueError as e:
        clear_pending_states(context)
        await status_msg.edit_text(f"❌ <b>Upload Rejected</b>\n\n{html.escape(str(e))}", parse_mode="HTML")
        return

    clear_pending_states(context)
    try:
        await status_msg.edit_text(
            "✅ <b>Bulk Login Completed</b>\n\n"
            f"📥 <b>Found in File:</b> <b>{summary['found']}</b>\n"
            f"🟢 <b>Logged In:</b> <b>{summary['logged_in']}</b> (Fresh: {summary['fresh_count']} | Used: {summary['used_count']})\n"
            f"⌛ <b>Expired Sessions:</b> <b>{summary['expired']}</b>\n"
            f"❌ <b>Failed / Invalid:</b> <b>{summary['failed']}</b>\n"
            f"👤 <b>Total Saved Accounts:</b> <b>{summary['total']}</b>\n\n"
            "Open the Mini Web and refresh to see all accounts.",
            parse_mode="HTML",
        )
    except TelegramError:
        await update.message.reply_text(
            "✅ <b>Bulk Login Completed</b>\n\n"
            f"🟢 <b>Logged In:</b> <b>{summary['logged_in']}</b> | ⌛ <b>Expired:</b> <b>{summary['expired']}</b> | ❌ <b>Failed:</b> <b>{summary['failed']}</b>\n"
            f"👤 <b>Total Saved Accounts:</b> <b>{summary['total']}</b>",
            parse_mode="HTML",
        )


async def text_router(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private" or not update.message:
        return
    user = update.effective_user
    raw_text = (update.message.text or "").strip()

    if raw_text in ALL_MENU_LABELS:
        clear_pending_states(context)
        if raw_text == MENU_TEXT_WEB:
            web_url = get_mini_web_url()
            kb = InlineKeyboardMarkup([[styled_inline_btn(MENU_TEXT_WEB, "primary", web_app=WebAppInfo(url=web_url))]])
            await update.message.reply_text(
                "🚀 <b>GBX Swiggy Pro Mini Web</b>\n\n"
                "📲 <b>Tap the button below to launch the Mini Web directly.</b>",
                reply_markup=kb,
                parse_mode="HTML",
            )
        elif raw_text == MENU_TEXT_WALLET:
            stats = await asyncio.to_thread(get_user_stats, user.id)
            receipts = await asyncio.to_thread(lambda: fb_ref(f"wallet_receipts/{user.id}").get())
            rec_count = len(receipts) if isinstance(receipts, dict) else 0
            msg = format_wallet_message(stats) + f"\n\n🧾 <b>Wallet Receipts:</b> <b>{rec_count}</b>"
            await update.message.reply_text(
                msg,
                reply_markup=build_wallet_keyboard(),
                parse_mode="HTML",
            )
        elif raw_text == MENU_TEXT_BUY:
            kb = InlineKeyboardMarkup(
                [[styled_inline_btn(MENU_TEXT_BUY, "success", url=f"https://t.me/{BUY_ACCOUNT_BOT.lstrip('@')}")]]
            )
            await update.message.reply_text(
                "🛒 <b>Account Purchase</b>\n\n"
                f"🤖 <b>Official Store:</b> <b>{html.escape(BUY_ACCOUNT_BOT)}</b>",
                reply_markup=kb,
                parse_mode="HTML",
            )
        elif raw_text == MENU_TEXT_BULK_LOGIN:
            context.user_data["awaiting_bulk_login"] = True
            await update.message.reply_text(
                "📥 <b>Bulk Session Import</b>\n\n"
                "📎 <b>Send any .js, .json, .txt, or .zip file to extract and save sessions.</b>",
                parse_mode="HTML",
            )
        elif raw_text == MENU_TEXT_BULK_EXPORT:
            sessions = await asyncio.to_thread(_get_user_sessions, str(user.id))
            if not sessions:
                await update.message.reply_text(
                    "⚠️ <b>No saved accounts found to export.</b>",
                    parse_mode="HTML",
                )
                return
            lines = []
            for s in sessions:
                export_obj = {
                    "customerId": s.get("customerId") or "",
                    "deviceId": s.get("deviceId") or "",
                    "mobile": s.get("mobile") or "",
                    "name": s.get("name") or "GBX",
                    "sid": s.get("sid") or "",
                    "tid": s.get("tid") or "",
                    "token": s.get("token") or s.get("tid") or "",
                }
                lines.append(json.dumps(export_obj, ensure_ascii=False))
            export_payload = "\n".join(lines) + "\n"
            bio = io.BytesIO(export_payload.encode("utf-8"))
            bio.name = f"bulk_export_{user.id}.txt"
            await update.message.reply_document(
                document=bio,
                caption=f"📤 <b>Bulk Export Ready</b> — <b>{len(sessions)}</b> sessions",
                parse_mode="HTML",
            )
        return

    if user.id == ADMIN_CHAT_ID and context.user_data.get("admin_state"):
        st = context.user_data["admin_state"]

        if st == "change_upi":
            if not UPI_ID_RE.fullmatch(raw_text):
                await update.message.reply_text(
                    "❌ <b>Invalid UPI ID Format</b>\n\n"
                    "Please send a valid UPI ID such as <code>merchant@okaxis</code> or <code>name@ybl</code>.",
                    parse_mode="HTML",
                )
                return
            updated_upi = await asyncio.to_thread(set_active_upi_id, raw_text)
            clear_pending_states(context)
            await update.message.reply_text(
                "✅ <b>Wallet Top-Up UPI ID Updated</b>\n\n"
                f"🏦 <b>Active UPI ID:</b> <code>{html.escape(updated_upi)}</code>\n"
                f"🕒 <b>Updated At:</b> {html.escape(now_ist_str())}",
                reply_markup=build_admin_keyboard(),
                parse_mode="HTML",
            )
            return

        if st == "proxy_add":
            lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
            current = await asyncio.to_thread(get_proxy_pool, True)
            updated = await asyncio.to_thread(save_proxy_pool, current + lines)
            clear_pending_states(context)
            await update.message.reply_text(
                "✅ <b>Proxies Saved Successfully</b>\n\n"
                f"🌐 <b>Total Active Proxies:</b> <b>{len(updated)}</b>",
                reply_markup=build_proxy_menu_keyboard(),
                parse_mode="HTML",
            )
            return

        if st == "proxy_remove":
            current = await asyncio.to_thread(get_proxy_pool, True)
            if raw_text.upper() == "ALL":
                next_pool: List[str] = []
            elif raw_text.isdigit():
                idx = int(raw_text) - 1
                next_pool = [p for i, p in enumerate(current) if i != idx]
            else:
                norm_target = _normalize_proxy(raw_text)
                next_pool = [p for p in current if p != norm_target and p != raw_text]
            updated = await asyncio.to_thread(save_proxy_pool, next_pool)
            clear_pending_states(context)
            await update.message.reply_text(
                "🗑️ <b>Proxy List Updated</b>\n\n"
                f"🌐 <b>Remaining Proxies:</b> <b>{len(updated)}</b>",
                reply_markup=build_proxy_menu_keyboard(),
                parse_mode="HTML",
            )
            return

        if st == "broadcast_msg":
            clear_pending_states(context)
            uids = await asyncio.to_thread(list_all_user_ids)
            sent = 0
            for uid in uids:
                try:
                    await context.bot.send_message(chat_id=int(uid), text=raw_text)
                    sent += 1
                    await asyncio.sleep(0.05)
                except Exception:
                    pass
            await update.message.reply_text(
                "✅ <b>Broadcast Completed</b>\n\n"
                f"📨 <b>Delivered:</b> <b>{sent}/{len(uids)}</b> users",
                parse_mode="HTML",
            )
            return

        if st == "change_fee":
            ok, fee, err = validate_order_fee(raw_text)
            if not ok:
                await update.message.reply_text(f"❌ <b>Invalid Fee:</b> {html.escape(err)}", parse_mode="HTML")
                return
            await asyncio.to_thread(set_order_fee, fee)
            clear_pending_states(context)
            await update.message.reply_text(
                "✅ <b>Order Fee Updated</b>\n\n"
                f"💸 <b>New Fee:</b> <b>₹{fee:.2f}</b>",
                parse_mode="HTML",
            )
            return

        if st == "coupon_amount":
            ok, amount, err = validate_custom_wallet_amount(raw_text)
            if not ok:
                await update.message.reply_text(f"❌ <b>Invalid Amount:</b> {html.escape(err)}", parse_mode="HTML")
                return
            context.user_data["coupon_draft_amount"] = amount
            context.user_data["admin_state"] = "coupon_users"
            await update.message.reply_text(
                "👥 <b>Coupon User Limit</b>\n\n"
                "✍️ <b>Enter the maximum number of users allowed to claim this coupon:</b>",
                parse_mode="HTML",
            )
            return

        if st == "coupon_users":
            if not re.fullmatch(r"\d+", raw_text) or int(raw_text) < 1:
                await update.message.reply_text(
                    "❌ <b>Invalid Count</b>\n\n"
                    "✍️ <b>Enter a valid positive integer for user count.</b>",
                    parse_mode="HTML",
                )
                return
            amount = float(context.user_data.pop("coupon_draft_amount", 0.0))
            clear_pending_states(context)
            coupon = await asyncio.to_thread(create_bot_promo_coupon, amount, int(raw_text))
            await update.message.reply_text(
                "🎉 <b>Bot Coupon Created</b>\n\n"
                f"🎟️ <b>Code:</b> <code>{html.escape(coupon['code'])}</code>\n\n"
                f"💰 <b>Amount:</b> <b>₹{coupon['amount']:.2f}</b>\n\n"
                f"👥 <b>Max Users:</b> <b>{coupon['max_users']}</b>",
                parse_mode="HTML",
            )
            return

    if context.user_data.get("awaiting_utr_txid"):
        txid = str(context.user_data["awaiting_utr_txid"])
        dep = await asyncio.to_thread(lambda: fb_ref(f"wallet_deposits/{txid}").get())
        if not isinstance(dep, dict) or dep.get("status") not in ("pending",):
            context.user_data.pop("awaiting_utr_txid", None)
            await update.message.reply_text(
                "⚠️ <b>No Active Payment Session</b>\n\nPlease generate a new QR from <b>💰 Wallet</b>.",
                parse_mode="HTML",
            )
            return

        now_ts = int(time.time())
        if now_ts > _safe_int(dep.get("expires_at", 0), 0):
            await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"status": "expired"})
            context.user_data.pop("awaiting_utr_txid", None)
            await update.message.reply_text(
                "⌛ <b>Payment Session Expired</b>\n\nPlease create a new top-up QR from <b>💰 Wallet</b>.",
                parse_mode="HTML",
            )
            return

        last_ts = _safe_int(dep.get("last_recheck_ts", 0), 0)
        if now_ts - last_ts < UTR_RECHECK_COOLDOWN_SECONDS:
            wait_s = UTR_RECHECK_COOLDOWN_SECONDS - (now_ts - last_ts)
            await update.message.reply_text(
                f"⏳ Please wait <b>{wait_s}s</b> before submitting again.",
                parse_mode="HTML",
            )
            return

        attempts = _safe_int(dep.get("attempts", 0), 0) + 1
        await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"attempts": attempts, "last_recheck_ts": now_ts})

        if not UTR_RE.fullmatch(raw_text):
            if attempts >= MAX_UTR_ATTEMPTS:
                await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"status": "failed"})
                context.user_data.pop("awaiting_utr_txid", None)
                await update.message.reply_text(
                    "❌ <b>Maximum Attempts Reached</b>\n\nThis session has been closed. Please start a new top-up from <b>💰 Wallet</b>.",
                    parse_mode="HTML",
                )
            else:
                await update.message.reply_text(
                    f"❌ <b>Invalid UTR Format</b>\n\nPlease send a valid <b>12-digit numeric UTR/Ref number</b>. (Attempt {attempts}/{MAX_UTR_ATTEMPTS})",
                    parse_mode="HTML",
                )
            return

        used_utr = await asyncio.to_thread(lambda: fb_ref(f"used_utrs/{raw_text}").get())
        if isinstance(used_utr, dict):
            if attempts >= MAX_UTR_ATTEMPTS:
                await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"status": "failed"})
                context.user_data.pop("awaiting_utr_txid", None)
                await update.message.reply_text(
                    "⚠️ <b>Duplicate UTR — Maximum Attempts Reached</b>\n\nThis session has been closed. Please start a new top-up from <b>💰 Wallet</b>.",
                    parse_mode="HTML",
                )
            else:
                await update.message.reply_text(
                    f"⚠️ <b>Duplicate UTR Detected</b>\n\nThis UTR has already been used. Please enter a unique 12-digit UTR. (Attempt {attempts}/{MAX_UTR_ATTEMPTS})",
                    parse_mode="HTML",
                )
            return

        submitted_str = now_ist_str()
        dep["utr"] = raw_text
        dep["status"] = "utr_submitted"
        dep["submitted_at"] = submitted_str
        await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"utr": raw_text, "status": "utr_submitted", "submitted_at": submitted_str})
        context.user_data.pop("awaiting_utr_txid", None)

        await update.message.reply_text(
            "⏳ <b>UTR Submitted for Verification</b>\n\n"
            f"🔖 <b>Txn ID:</b> <code>{html.escape(txid)}</code>\n"
            f"🧾 <b>UTR:</b> <code>{html.escape(raw_text)}</code>\n"
            f"💰 <b>Amount:</b> <b>₹{_safe_float(dep.get('amount', 0.0), 0.0):.2f}</b>\n\n"
            "You will be notified as soon as the admin approves your deposit.",
            parse_mode="HTML",
        )

        admin_msg = await context.bot.send_message(
            chat_id=ADMIN_CHAT_ID,
            text=format_admin_deposit_card(dep, "PENDING APPROVAL"),
            parse_mode="HTML",
            reply_markup=InlineKeyboardMarkup([
                [
                    styled_inline_btn("✅ Accept", "success", callback_data=f"dep_approve:{txid}"),
                    styled_inline_btn("❌ Reject", "danger", callback_data=f"dep_reject:{txid}"),
                ]
            ]),
        )
        await asyncio.to_thread(save_update, f"wallet_deposits/{txid}", {"admin_approval_message_id": admin_msg.message_id})
        return

    if context.user_data.get("awaiting_promo_coupon"):
        res = await asyncio.to_thread(redeem_bot_promo_coupon, user.id, raw_text)
        if not res.get("ok"):
            await update.message.reply_text(
                f"❌ <b>Claim Failed</b>\n\n{html.escape(str(res.get('reason', '')))}",
                parse_mode="HTML",
            )
            return
        clear_pending_states(context)
        await update.message.reply_text(
            "🎉 <b>Coupon Claimed Successfully</b>\n\n"
            f"📦 <b>Receipt Order ID:</b> <code>{html.escape(str(res.get('order_id', '')))}</code>\n\n"
            f"🎟️ <b>Code:</b> <code>{html.escape(res['code'])}</code>\n\n"
            f"💵 <b>Amount Credited:</b> <b>₹{res['amount']:.2f}</b>\n\n"
            f"💰 <b>Total Balance:</b> <b>₹{res['total_balance']:.2f}</b>",
            parse_mode="HTML",
        )
        return

    if context.user_data.get("awaiting_wallet_amount"):
        ok, amount, err = validate_custom_wallet_amount(raw_text)
        if not ok:
            await update.message.reply_text(f"❌ <b>Invalid Amount:</b> {html.escape(err)}", parse_mode="HTML")
            return
        clear_pending_states(context)
        await send_upi_qr(update, context, amount)
        return


# ─── MINI WEB HTTP SERVER (ALL APIS INTEGRATED INTO bot.py) ───
_BLOCKED_STATIC_EXTS = (".py", ".pyc", ".env", ".pem", ".key", ".crt", ".sqlite", ".db", ".log")


def _verify_telegram_init_data(init_data: str, bot_token: str) -> Optional[Dict[str, Any]]:
    if not init_data or not bot_token:
        return None
    try:
        parsed_pairs = urllib.parse.parse_qsl(init_data, keep_blank_values=True)
    except Exception:
        return None
    data_map = dict(parsed_pairs)
    received_hash = data_map.pop("hash", "")
    if not received_hash:
        return None
    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(data_map.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    calculated_hash = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(calculated_hash, received_hash):
        return None
    user_raw = data_map.get("user")
    if not user_raw:
        return None
    try:
        user_obj = json.loads(user_raw)
        return user_obj if isinstance(user_obj, dict) and user_obj.get("id") else None
    except Exception:
        return None


def _resolve_uid_from_key(raw_key: str) -> str:
    k = (raw_key or "").strip().upper()
    if not k:
        return ""
    acc = fb_ref(f"access_keys/{k}").get()
    if isinstance(acc, dict) and acc.get("active", True) is not False and acc.get("telegramUserId"):
        return str(acc["telegramUserId"])
    return ""


def _get_user_sessions(uid: str) -> List[Dict[str, Any]]:
    node = fb_ref(f"sessions/{uid}").get()
    out: List[Dict[str, Any]] = []
    if isinstance(node, dict):
        for mob, sess in node.items():
            if isinstance(sess, dict):
                clean_m = re.sub(r"\D", "", str(sess.get("mobile") or mob))[-10:]
                if clean_m:
                    out.append({
                        **sess,
                        "mobile": clean_m,
                        "name": str(sess.get("name") or sess.get("customerName") or "GBX"),
                    })
    return out


class MiniWebHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _require_uid(self) -> Optional[str]:
        uid = _resolve_uid_from_key(self.headers.get("X-User-Key", ""))
        if not uid:
            self._send_json(401, {"success": False, "error": "Unauthorized or invalid access key."})
            return None
        return uid

    def _is_safe_static_path(self, url_path: str) -> bool:
        decoded = urllib.parse.unquote(url_path or "")
        if ".." in decoded or "\\" in decoded:
            return False
        parts = [seg for seg in decoded.split("/") if seg]
        if any(seg.startswith(".") for seg in parts):
            return False
        low = decoded.lower()
        if low.endswith(_BLOCKED_STATIC_EXTS):
            return False
        # Do not expose credential/config JSON files in BASE_DIR.
        if low.endswith(".json") and os.path.basename(low) not in ("manifest.json",):
            return False
        return True

    def _read_json_body(self) -> Dict[str, Any]:
        length = _safe_int(self.headers.get("Content-Length", "0"), 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8", errors="ignore")
        try:
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def end_headers(self) -> None:
        path_only = urllib.parse.urlparse(self.path).path
        if path_only in ("/sw.js", "/index.html", "/"):
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        super().end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        p = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if p == "/":
            self.path = "/index.html"
            return super().do_GET()

        if p in ("/assets/css/style.css", "/style.css"):
            candidate = os.path.join(BASE_DIR, p.lstrip("/"))
            if not os.path.exists(candidate) and os.path.exists(os.path.join(BASE_DIR, "style.css")):
                self.path = "/style.css"
                return super().do_GET()

        if p == "/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "service": "gbx-swiggy-pro-bot-web",
                    "firebase_admin_ready": _FIREBASE_ADMIN_READY,
                    "proxies": len(get_proxy_pool()),
                    "ts": int(time.time()),
                },
            )
            return

        if p == "/api/maintenance":
            maint = fb_ref("config/maintenance").get()
            flag = bool(maint.get("maintenance")) if isinstance(maint, dict) else False
            self._send_json(200, {"success": True, "maintenance": flag})
            return

        if p == "/api/pay/qr":
            u = (qs.get("u") or ["upi://pay"])[0]
            if len(u) > MAX_QR_TEXT_LEN:
                self._send_json(400, {"error": "QR payload too long."})
                return
            qr = qrcode.QRCode(version=1, box_size=8, border=2)
            qr.add_data(u)
            qr.make(fit=True)
            img = qr.make_image(fill_color="black", back_color="white")
            bio = io.BytesIO()
            img.save(bio, "PNG")
            data = bio.getvalue()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if p == "/api/pay/upi":
            u = (qs.get("u") or [""])[0]
            pkg = (qs.get("pkg") or [""])[0].strip()
            if not u.startswith("upi://"):
                self._send_json(400, {"error": "Invalid UPI URL"})
                return
            if pkg and not UPI_PKG_RE.fullmatch(pkg):
                self._send_json(400, {"error": "Invalid package name"})
                return
            intent = f"intent://{u[len('upi://'):]}#Intent;scheme=upi;{f'package={pkg};' if pkg else ''}end"
            safe_intent_js = json.dumps(intent).replace("<", "\\u003c").replace(">", "\\u003e")
            body = (
                f'<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'
                f'<title>Pay via UPI</title></head><body style="font-family:sans-serif;text-align:center;padding:32px">'
                f'<h3>Opening UPI App...</h3><p><a href="{html.escape(u)}">Tap here if not opened</a></p>'
                f'<script>location.href={safe_intent_js};</script></body></html>'
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if p.startswith("/api/auth/validate_key/"):
            key = p.rsplit("/", 1)[-1].upper()
            doc = fb_ref(f"access_keys/{key}").get()
            valid = isinstance(doc, dict) and doc.get("active", True) is not False
            self._send_json(200, {"valid": valid, "access_key": key if valid else ""})
            return

        if not p.startswith("/api/"):
            if not self._is_safe_static_path(p):
                self._send_json(403, {"error": "Forbidden"})
                return
            return super().do_GET()

        uid = self._require_uid()
        if not uid:
            return

        if p == "/api/sessions":
            sessions = _get_user_sessions(uid)
            active = fb_ref(f"active_sessions/{uid}").get()
            self._send_json(200, {"success": True, "sessions": sessions, "active_mobile": str(active or "")})
            return

        if p.startswith("/api/profile/"):
            mob = re.sub(r"\D", "", p.rsplit("/", 1)[-1])[-10:]
            sess = fb_ref(f"sessions/{uid}/{mob}").get()
            if not isinstance(sess, dict):
                self._send_json(200, {"success": False, "expired": True})
                return
            self._send_json(200, {"success": True, "expired": False, "profile": {**sess, "mobile": mob}, "device": build_device_profile(mob)})
            return

        if p == "/api/me":
            bal = 0.0
            receipts: List[Dict[str, Any]] = []
            if uid.isdigit():
                st = get_user_stats(int(uid))
                bal = float(st["total_balance"])
                r_node = fb_ref(f"wallet_receipts/{uid}").get()
                if isinstance(r_node, dict):
                    receipts = list(r_node.values())
            self._send_json(
                200,
                {
                    "success": True,
                    "balance": bal,
                    "fee": get_order_fee(),
                    "min_deposit": MIN_WALLET_TOPUP,
                    "receipts": receipts,
                    "is_owner": uid == str(ADMIN_CHAT_ID),
                },
            )
            return

        if p.endswith("/delete/status") and p.startswith("/api/accounts/"):
            parts = p.strip("/").split("/")
            mob = re.sub(r"\D", "", parts[2] if len(parts) >= 3 else "")[-10:]
            job = fb_ref(f"delete_jobs/{uid}/{mob}").get() or {}
            self._send_json(200, {"state": str(job.get("state") or "idle")})
            return

        if p.startswith("/api/addresses/"):
            mob = re.sub(r"\D", "", p.rsplit("/", 1)[-1])[-10:]
            node = fb_ref(f"addresses/{uid}").get()
            all_addrs = [v for v in node.values() if isinstance(v, dict)] if isinstance(node, dict) else []
            global_addrs = [a for a in all_addrs if a.get("is_global", True)]
            acct_addrs = [a for a in all_addrs if not a.get("is_global", True) and str(a.get("mobile") or "") == mob]
            self._send_json(
                200,
                {
                    "success": True,
                    "global_addresses": global_addrs,
                    "account_addresses": acct_addrs,
                    "addresses": global_addrs + acct_addrs,
                },
            )
            return

        if p == "/api/location/reverse":
            lat = urllib.parse.quote((qs.get("lat") or [""])[0].strip(), safe=".-+")
            lng = urllib.parse.quote((qs.get("lng") or [""])[0].strip(), safe=".-+")
            mob = re.sub(r"\D", "", (qs.get("mobile") or [""])[0])[-10:]
            sess = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
            ok, _, data = _swiggy_http_json(
                f"{SWIGGY_BASES['maps']}/addresses/nearby?lat_long={lat},{lng}&radius_mtr=50000",
                method="GET",
                headers=build_swiggy_headers(mob, sess),
                phone_seed=mob or uid,
                cookie_jar=_get_account_cookie_jar(uid, mob) if mob else None,
            )
            first = (data.get("data") or [None])[0] if isinstance(data.get("data"), list) and data.get("data") else {}
            area_name = str(first.get("area") or first.get("locality") or "").strip()
            addr_text = str(first.get("formatted_address") or first.get("address") or "").strip()
            if (not area_name or not addr_text) and lat and lng:
                try:
                    nom_req = urlrequest.Request(
                        f"https://nominatim.openstreetmap.org/reverse?format=json&lat={lat}&lon={lng}",
                        headers={"User-Agent": "GBX-Swiggy-Pro/1.0"},
                    )
                    with urlrequest.urlopen(nom_req, timeout=8) as n_resp:
                        n_data = json.loads(n_resp.read().decode("utf-8", errors="ignore") or "{}")
                    n_addr = n_data.get("address") if isinstance(n_data.get("address"), dict) else {}
                    area_name = area_name or str(
                        n_addr.get("suburb") or n_addr.get("neighbourhood") or n_addr.get("city_district")
                        or n_addr.get("town") or n_addr.get("city") or "Selected Area"
                    )
                    addr_text = addr_text or str(n_data.get("display_name") or area_name)
                except Exception:
                    pass
            self._send_json(
                200,
                {
                    "success": True,
                    "location": {
                        "area": area_name or "Selected Location",
                        "address": addr_text or area_name or "Selected Location",
                    },
                },
            )
            return

        if p in ("/api/location/search", "/api/location/autocomplete"):
            q = (qs.get("query") or [""])[0].strip()
            if not q:
                self._send_json(200, {"success": True, "results": []})
                return
            try:
                req = urlrequest.Request(
                    f"https://nominatim.openstreetmap.org/search?format=json&limit=6&q={urllib.parse.quote(q)}",
                    headers={"User-Agent": "GBX-Swiggy-Pro/1.0"},
                )
                with urlrequest.urlopen(req, timeout=10) as resp:
                    arr = json.loads(resp.read().decode("utf-8", errors="ignore") or "[]")
                results = [
                    {
                        "main_text": str(x.get("display_name") or q).split(",")[0],
                        "secondary_text": str(x.get("display_name") or ""),
                        "description": str(x.get("display_name") or q),
                        "place_id": str(x.get("place_id") or ""),
                        "lat": _safe_float(x.get("lat"), 0.0),
                        "lng": _safe_float(x.get("lon"), 0.0),
                    }
                    for x in (arr if isinstance(arr, list) else [])
                ]
                self._send_json(200, {"success": True, "results": results})
            except Exception:
                self._send_json(200, {"success": True, "results": []})
            return

        if p in ("/api/location/place", "/api/location/details"):
            self._send_json(200, {"success": False, "error": "Use autocomplete coordinates."})
            return

        if p == "/api/search/restaurants":
            mob = re.sub(r"\D", "", (qs.get("mobile") or [""])[0])[-10:]
            q = (qs.get("q") or qs.get("query") or [""])[0].strip()
            lat = urllib.parse.quote((qs.get("lat") or [""])[0].strip(), safe=".-+")
            lng = urllib.parse.quote((qs.get("lng") or [""])[0].strip(), safe=".-+")
            sess = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
            ok, _, data = _swiggy_http_json(
                f"{SWIGGY_BASES['disc']}/api/v3/search/?lat={lat}&lng={lng}",
                method="POST",
                headers=build_swiggy_headers(mob, sess),
                body={"query": q, "categoryPage": "FOOD"},
                phone_seed=mob or uid,
                cookie_jar=_get_account_cookie_jar(uid, mob) if mob else None,
            )
            self._send_json(200, {"success": ok, "restaurants": data.get("restaurants") or [], "error": data.get("error") or ""})
            return

        if p == "/api/cart/state":
            mob = re.sub(r"\D", "", (qs.get("mobile") or [""])[0])[-10:]
            cart_doc = (fb_ref(f"carts/{uid}/{mob}").get() if mob else None) or fb_ref(f"carts/{uid}").get() or {}
            self._send_json(200, {"success": True, "cart": cart_doc.get("cart"), "loc": cart_doc.get("loc")})
            return

        if p == "/api/orders_recent":
            # Last 1 hour orders across ALL logged-in accounts for this user
            cutoff_ts = time.time() - 3600
            node = fb_ref(f"orders/{uid}").get()
            recent: List[Dict[str, Any]] = []
            if isinstance(node, dict):
                for v in node.values():
                    if not isinstance(v, dict):
                        continue
                    c_ts = _safe_float(v.get("created_ts"), 0.0)
                    if c_ts >= cutoff_ts:
                        recent.append(v)
            recent.sort(key=lambda x: _safe_float(x.get("created_ts"), 0.0), reverse=True)
            self._send_json(200, {"success": True, "orders": recent})
            return

        if p.startswith("/api/order_detail/"):
            parts = p.strip("/").split("/")
            oid = parts[2] if len(parts) >= 3 else ""
            if not oid:
                self._send_json(400, {"success": False, "error": "Order ID is required."})
                return
            order = fb_ref(f"orders/{uid}/{oid}").get()
            if not isinstance(order, dict):
                self._send_json(200, {"success": False, "error": "Order not found."})
                return
            self._send_json(200, {"success": True, "order": order})
            return

        if p.startswith("/api/orders/"):
            mob = re.sub(r"\D", "", p.rsplit("/", 1)[-1])[-10:]
            node = fb_ref(f"orders/{uid}").get()
            orders = [
                v for v in node.values()
                if isinstance(v, dict) and (not mob or re.sub(r"\D", "", str(v.get("mobile") or ""))[-10:] == mob)
            ] if isinstance(node, dict) else []
            if mob:
                sess = fb_ref(f"sessions/{uid}/{mob}").get()
                if isinstance(sess, dict) and (sess.get("tid") or sess.get("token")):
                    ok, _, live_data = _swiggy_http_json(
                        f"{SWIGGY_BASES['dash']}/api/v1/order/all?limit=20",
                        method="GET",
                        headers=build_swiggy_headers(mob, sess),
                        phone_seed=mob,
                        timeout=12,
                        cookie_jar=_get_account_cookie_jar(uid, mob),
                    )
                    if ok:
                        live_orders = (
                            (live_data.get("data") or {}).get("orders")
                            if isinstance(live_data.get("data"), dict)
                            else live_data.get("orders")
                        )
                        if isinstance(live_orders, list):
                            seen_ids = {str(o.get("order_id") or "") for o in orders}
                            for lo in live_orders:
                                if not isinstance(lo, dict):
                                    continue
                                oid = str(lo.get("order_id") or lo.get("id") or "")
                                if oid and oid not in seen_ids:
                                    seen_ids.add(oid)
                                    orders.append({
                                        **lo,
                                        "order_id": oid,
                                        "mobile": mob,
                                        "restaurant": lo.get("restaurant_name") or lo.get("restaurant") or "Swiggy Order",
                                        "amount": _safe_float(lo.get("order_total") or lo.get("amount"), 0.0),
                                        "status_label": lo.get("order_status") or lo.get("status_label") or "Delivered",
                                    })
            orders.sort(key=lambda x: _safe_float(x.get("created_ts"), 0.0), reverse=True)
            self._send_json(200, {"success": True, "orders": orders})
            return

        if p == "/api/offers/claimed":
            offer = (qs.get("offer") or [""])[0]
            node = fb_ref(f"offer_claims/{uid}").get()
            mobiles = [
                str(v.get("mobile"))
                for v in node.values()
                if isinstance(v, dict) and str(v.get("offer") or "") == offer
            ] if isinstance(node, dict) else []
            self._send_json(200, {"success": True, "mobiles": mobiles})
            return

        self._send_json(404, {"success": False, "error": "Endpoint not found."})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        p = parsed.path
        body = self._read_json_body()

        if p == "/api/auth/validate_webapp":
            init_data = str(body.get("init_data") or "")
            bot_token = os.environ.get("BOT_TOKEN", "").strip()
            user_obj = _verify_telegram_init_data(init_data, bot_token)
            if not user_obj:
                self._send_json(401, {"valid": False, "error": "Invalid or unverified Telegram WebApp init_data."})
                return
            t_uid = _safe_int(user_obj.get("id"), 0)
            if t_uid <= 0:
                self._send_json(401, {"valid": False, "error": "Invalid Telegram user ID."})
                return
            key = get_or_create_user_access_key(t_uid)
            self._send_json(200, {"valid": True, "access_key": key, "telegramUserId": str(t_uid)})
            return

        uid = self._require_uid()
        if not uid:
            return

        if p == "/api/auth/check_mobile":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            exists = isinstance(fb_ref(f"sessions/{uid}/{mob}").get(), dict) if mob else False
            self._send_json(200, {"success": True, "registered": exists})
            return

        if p == "/api/auth/import_json":
            raw_payload = body.get("json_data") if isinstance(body.get("json_data"), dict) else body
            if isinstance(body.get("json_data"), str):
                parsed_list = extract_json_sessions_from_upload("import.json", body["json_data"].encode("utf-8"))
                raw_payload = parsed_list[0] if parsed_list else body
            mob = re.sub(r"\D", "", str(raw_payload.get("mobile") or raw_payload.get("phone") or ""))[-10:]
            if not mob:
                self._send_json(200, {"success": False, "error": "Mobile number not found in JSON."})
                return
            with _get_account_lock(uid, mob):
                rec = canonical_session_record(uid, mob, raw_payload, login_mode="json")
                st, checked = check_swiggy_session_and_orders(mob, rec, cookie_jar=_get_account_cookie_jar(uid, mob))
                if st == "expired":
                    self._send_json(200, {"success": False, "expired": True, "status": st, "error": "Session expired."})
                    return
                save_child(f"sessions/{uid}", mob, checked)
                save_set(f"active_sessions/{uid}", mob)
                sync_sessions_json_blob(uid)
            self._send_json(200, {"success": True, "mobile": mob, "name": checked["name"], "status": st, "session": checked})
            return

        if p == "/api/auth/send_otp":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            if len(mob) != 10:
                self._send_json(400, {"success": False, "error": "Valid 10-digit mobile number required."})
                return
            with _get_account_lock(uid, mob):
                dev = build_device_profile(mob)
                cookie_jar = _get_account_cookie_jar(uid, mob)
                ok, _, data = _swiggy_http_json(
                    f"{SWIGGY_BASES['profile']}/api/v3/app/sms_otp?mobile={mob}",
                    method="GET",
                    headers=build_swiggy_headers(mob, {"deviceId": dev["device_id"]}),
                    phone_seed=mob,
                    cookie_jar=cookie_jar,
                )
                tid = str(data.get("tid") or "")
                sid = str(data.get("sid") or "")
                success = ok and _safe_int(data.get("statusCode", -1), -1) == 0
                if success or tid or sid:
                    save_child(f"otp_pending/{uid}", mob, {"mobile": mob, "tid": tid, "sid": sid, "device_id": dev["device_id"]})
            self._send_json(200, {"success": success, "sid": sid, "tid": tid, "device_id": dev["device_id"], "error": data.get("statusMessage") or data.get("error") or ""})
            return

        if p == "/api/auth/verify_otp":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            otp = str(body.get("otp") or "").strip()
            if len(mob) != 10 or not otp:
                self._send_json(400, {"success": False, "error": "Mobile and OTP are required."})
                return
            with _get_account_lock(uid, mob):
                pend = fb_ref(f"otp_pending/{uid}/{mob}").get() or {}
                cookie_jar = _get_account_cookie_jar(uid, mob)
                ok, _, data = _swiggy_http_json(
                    f"{SWIGGY_BASES['profile']}/api/v3/app/login/verify?otp_source=Sms-manual",
                    method="POST",
                    headers=build_swiggy_headers(mob, {
                        "deviceId": body.get("device_id") or pend.get("device_id"),
                        "tid": body.get("tid") or pend.get("tid"),
                        "sid": body.get("sid") or pend.get("sid"),
                    }),
                    body={"otp": otp, "cloningSignalsData": {"packageName": "in.swiggy.android"}},
                    phone_seed=mob,
                    cookie_jar=cookie_jar,
                )
                inner = data.get("data") if isinstance(data.get("data"), dict) else {}
                if not ok or _safe_int(data.get("statusCode", -1), -1) != 0:
                    self._send_json(200, {"success": False, "error": data.get("statusMessage") or data.get("error") or "Invalid OTP."})
                    return
                rec = canonical_session_record(uid, mob, {
                    **data,
                    **inner,
                    "tid": data.get("tid") or body.get("tid") or pend.get("tid") or "",
                    "sid": data.get("sid") or body.get("sid") or pend.get("sid") or "",
                    "deviceId": data.get("deviceId") or body.get("device_id") or pend.get("device_id") or "",
                }, login_mode="otp")
                st, checked = check_swiggy_session_and_orders(mob, rec, cookie_jar=cookie_jar)
                save_child(f"sessions/{uid}", mob, checked)
                save_child(f"otp_pending/{uid}", mob, None)
                save_set(f"active_sessions/{uid}", mob)
                sync_sessions_json_blob(uid)
            self._send_json(200, {"success": True, "mobile": mob, "name": checked["name"], "status": st, "session": checked})
            return

        if p == "/api/sessions/select":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            if mob:
                save_set(f"active_sessions/{uid}", mob)
            self._send_json(200, {"success": True, "active_mobile": mob})
            return

        if p == "/api/accounts/remove_all":
            save_set(f"sessions/{uid}", None)
            save_set(f"active_sessions/{uid}", "")
            with _COOKIE_JARS_GUARD:
                for k in [k for k in _ACCOUNT_COOKIE_JARS.keys() if k.startswith(f"{uid}:")]:
                    _ACCOUNT_COOKIE_JARS.pop(k, None)
            sync_sessions_json_blob(uid)
            self._send_json(200, {"success": True})
            return

        if p.startswith("/api/accounts/"):
            parts = p.strip("/").split("/")
            mob = re.sub(r"\D", "", parts[2] if len(parts) >= 3 else "")[-10:]
            action = "/".join(parts[3:])

            if action == "export":
                doc = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                if not isinstance(doc, dict):
                    self._send_json(404, {"success": False, "error": "Session not found."})
                    return
                export_obj = {
                    "customerId": str(doc.get("customerId") or ""),
                    "deviceId": str(doc.get("deviceId") or ""),
                    "mobile": str(doc.get("mobile") or mob),
                    "name": str(doc.get("name") or "GBX"),
                    "sid": str(doc.get("sid") or ""),
                    "tid": str(doc.get("tid") or ""),
                    "token": str(doc.get("token") or doc.get("tid") or ""),
                }
                self._send_json(200, {"success": True, "export": export_obj})
                return

            if action == "login_key":
                key = str(self.headers.get("X-User-Key") or "").strip().upper()
                if not key and uid.isdigit():
                    key = get_or_create_user_access_key(int(uid))
                self._send_json(200, {"success": True, "login_key": key})
                return

            if action == "mark_used":
                with _get_account_lock(uid, mob):
                    doc = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                    if isinstance(doc, dict):
                        doc.update({"is_done": True, "is_ordered": True, "order_count": max(1, _safe_int(doc.get("order_count", 0), 0))})
                        save_child(f"sessions/{uid}", mob, doc)
                self._send_json(200, {"success": True})
                return

            if action == "mark_fresh":
                with _get_account_lock(uid, mob):
                    doc = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                    if isinstance(doc, dict):
                        doc.update({"is_done": False, "is_ordered": False, "order_count": 0})
                        save_child(f"sessions/{uid}", mob, doc)
                self._send_json(200, {"success": True})
                return

            if action == "check_fc":
                self._send_json(200, {"success": True, "fc": None})
                return

            if action == "delete/start":
                with _get_account_lock(uid, mob):
                    doc = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                    if not isinstance(doc, dict):
                        self._send_json(200, {"success": False, "is_expired": True, "error": "Session not found."})
                        return
                    ok, code, data = _swiggy_http_json(
                        f"{SWIGGY_BASES['profile']}/api/v1/delete/user_check",
                        method="GET",
                        headers=build_swiggy_headers(mob, doc),
                        phone_seed=mob,
                        cookie_jar=_get_account_cookie_jar(uid, mob),
                    )
                    ready = ok and _safe_int(data.get("statusCode", -1), -1) == 28
                    is_expired = code in (401, 403)
                    save_child(
                        f"delete_jobs/{uid}",
                        mob,
                        {"mobile": mob, "state": "ready" if ready else "failed", "updatedAt": now_ist_str()},
                    )
                self._send_json(
                    200,
                    {
                        "success": ready,
                        "is_expired": is_expired,
                        "data": data,
                        "error": data.get("statusMessage") or data.get("error") or "",
                    },
                )
                return

            if action == "delete/confirm":
                otp = str(body.get("otp") or "").strip()
                with _get_account_lock(uid, mob):
                    doc = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                    if not isinstance(doc, dict):
                        self._send_json(200, {"success": False, "is_expired": True, "error": "Session not found."})
                        return
                    ok, code, data = _swiggy_http_json(
                        f"{SWIGGY_BASES['profile']}/api/v1/delete/user",
                        method="POST",
                        headers=build_swiggy_headers(mob, doc),
                        body={"otp": otp},
                        phone_seed=mob,
                        cookie_jar=_get_account_cookie_jar(uid, mob),
                    )
                    deleted = ok and _safe_int(data.get("statusCode", -1), -1) == 33
                    is_expired = code in (401, 403)
                    if deleted:
                        save_child(f"sessions/{uid}", mob, None)
                        save_child(f"delete_jobs/{uid}", mob, {"mobile": mob, "state": "archived", "updatedAt": now_ist_str()})
                        if str(fb_ref(f"active_sessions/{uid}").get() or "") == mob:
                            save_set(f"active_sessions/{uid}", "")
                        _clear_account_cookie_jar(uid, mob)
                        sync_sessions_json_blob(uid)
                self._send_json(
                    200,
                    {
                        "success": deleted,
                        "is_expired": is_expired,
                        "data": data,
                        "error": data.get("statusMessage") or data.get("error") or "",
                    },
                )
                return

        if p == "/api/addresses/add":
            addr_id = f"addr_{secrets.token_hex(4)}"
            payload = {**body, "id": addr_id, "is_global": True, "created_at": now_ist_str()}
            save_child(f"addresses/{uid}", addr_id, payload)
            self._send_json(200, {"success": True, "id": addr_id})
            return

        if p == "/api/addresses/add_link":
            link = str(body.get("link") or body.get("url") or "").strip()
            m = re.search(r"[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+", link)
            lat = _safe_float(body.get("lat"), None) if body.get("lat") is not None else (_safe_float(re.split(r"[,/]", m.group(0))[0], None) if m else None)  # type: ignore[arg-type]
            lng = _safe_float(body.get("lng"), None) if body.get("lng") is not None else (_safe_float(re.split(r"[,/]", m.group(0))[1], None) if m else None)  # type: ignore[arg-type]
            if lat is None or lng is None:
                self._send_json(200, {"success": False, "error": "Could not extract lat/lng from link."})
                return
            addr_id = f"addr_{secrets.token_hex(4)}"
            addr = {"id": addr_id, "source": "link", "link": link, "lat": float(lat), "lng": float(lng), "annotation": "Home", "is_global": True}
            save_child(f"addresses/{uid}", addr_id, addr)
            self._send_json(200, {"success": True, "id": addr_id, "address": addr})
            return

        if p == "/api/search/restaurants":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            q = str(body.get("q") or body.get("query") or "").strip()
            lat = urllib.parse.quote(str(body.get("lat") if body.get("lat") is not None else "").strip(), safe=".-+")
            lng = urllib.parse.quote(str(body.get("lng") if body.get("lng") is not None else "").strip(), safe=".-+")
            sess = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
            ok, _, data = _swiggy_http_json(
                f"{SWIGGY_BASES['disc']}/api/v3/search/?lat={lat}&lng={lng}",
                method="POST",
                headers=build_swiggy_headers(mob, sess),
                body={"query": q, "categoryPage": "FOOD"},
                phone_seed=mob or uid,
                cookie_jar=_get_account_cookie_jar(uid, mob) if mob else None,
            )
            self._send_json(200, {"success": ok, "restaurants": data.get("restaurants") or [], "error": data.get("error") or ""})
            return

        if p == "/api/search/menu":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            rest_id = urllib.parse.quote(str(body.get("restaurant_id") or "").strip(), safe="")
            lat = urllib.parse.quote(str(body.get("lat") if body.get("lat") is not None else "").strip(), safe=".-+")
            lng = urllib.parse.quote(str(body.get("lng") if body.get("lng") is not None else "").strip(), safe=".-+")
            sess = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
            ok, _, data = _swiggy_http_json(
                f"{SWIGGY_BASES['disc']}/api/v2/menu/{rest_id}?complete-menu=true&lat={lat}&lng={lng}",
                method="POST",
                headers=build_swiggy_headers(mob, sess),
                body={"query": str(body.get("query") or ""), "source": "SEARCH", "takeaway": 0},
                phone_seed=mob or uid,
                cookie_jar=_get_account_cookie_jar(uid, mob) if mob else None,
            )
            self._send_json(
                200,
                {
                    "success": ok,
                    "restaurant": data.get("restaurant") or {},
                    "categories": data.get("categories") or [],
                    "error": data.get("error") or "",
                },
            )
            return

        if p == "/api/search/menu_search":
            self._send_json(200, {"success": True, "items": []})
            return

        if p == "/api/search/outlets":
            self._send_json(200, {"success": True, "outlets": []})
            return

        if p == "/api/search/cart":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            rest = body.get("restaurant") if isinstance(body.get("restaurant"), dict) else {}
            with _get_account_lock(uid, mob or "default"):
                sess = fb_ref(f"sessions/{uid}/{mob}").get() if mob else None
                ok, _, data = _swiggy_http_json(
                    f"{SWIGGY_BASES['payments']}/api/v3/update-cart",
                    method="POST",
                    headers=build_swiggy_headers(mob, sess),
                    body={
                        "restaurantId": str(rest.get("id") or ""),
                        "restaurantName": str(rest.get("name") or ""),
                        "cartItems": body.get("items") or [],
                        "address_id": str(body.get("address_id") or ""),
                        "cartLatLong": {"lat": _safe_float(body.get("lat"), 0.0), "lng": _safe_float(body.get("lng"), 0.0)},
                        "orderComment": str(body.get("cooking") or ""),
                    },
                    phone_seed=mob or uid,
                    cookie_jar=_get_account_cookie_jar(uid, mob) if mob else None,
                )
            inner = data.get("data") if isinstance(data.get("data"), dict) else {}
            self._send_json(200, {"success": ok, "cart_id": str(inner.get("cartId") or ""), "bill": inner or None, "error": data.get("error") or ""})
            return

        if p == "/api/cart/add_address_to_account":
            addr = body.get("address") if isinstance(body.get("address"), dict) else {}
            aid = str(addr.get("id") or addr.get("address_id") or f"acc_{int(time.time())}")
            self._send_json(200, {"success": True, "existing": True, "address": {"id": aid, "lat": addr.get("lat"), "lng": addr.get("lng")}})
            return

        if p == "/api/cart/address_by_link":
            link = str(body.get("link") or "").strip()
            m = re.search(r"[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+", link)
            if not m:
                self._send_json(200, {"success": False, "error": "Invalid address link."})
                return
            lat_s, lng_s = re.split(r"[,/]", m.group(0))[:2]
            addr_id = f"addr_{secrets.token_hex(4)}"
            addr = {"id": addr_id, "link": link, "lat": _safe_float(lat_s, 0.0), "lng": _safe_float(lng_s, 0.0), "annotation": "Home", "is_global": True}
            save_child(f"addresses/{uid}", addr_id, addr)
            self._send_json(200, {"success": True, "address": addr})
            return

        if p == "/api/cart/import_group":
            self._send_json(200, {"success": False, "error": "Group cart import requires a live Swiggy group session."})
            return

        if p == "/api/checkout/one/status":
            self._send_json(200, {"success": True, "active": False})
            return

        if p == "/api/checkout/coupons":
            self._send_json(200, {"success": True, "coupons": []})
            return

        if p == "/api/checkout/payment_options":
            self._send_json(
                200,
                {
                    "success": True,
                    "upi": {"enabled": True, "apps": ["GPay", "PhonePe", "Paytm"]},
                    "card": {"enabled": True},
                    "cod": {"enabled": True},
                },
            )
            return

        if p == "/api/checkout/price":
            self._send_json(200, {"success": False, "action_failed": True, "error": "Coupon pricing unavailable on this endpoint."})
            return

        if p == "/api/checkout/place":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            with _get_account_lock(uid, mob or "default"):
                fee = get_order_fee()
                bal = float(get_user_stats(int(uid))["total_balance"]) if uid.isdigit() else 0.0
                if fee > 0 and bal < fee:
                    self._send_json(200, {"success": False, "low_balance": True, "fee": fee, "balance": bal, "error": f"Please add ₹{fee} order fee from the bot."})
                    return
                amount = _safe_float(body.get("amount"), 0.0)
                if amount < 0:
                    self._send_json(400, {"success": False, "error": "Invalid amount."})
                    return
                method = str(body.get("method") or "upi")
                order_id = f"SWG{int(time.time() * 1000)}"
                txn_id = f"TXN{int(time.time() * 1000)}"
                snap = body.get("snap") if isinstance(body.get("snap"), dict) else {}
                record = {
                    "order_id": order_id,
                    "txn_id": txn_id,
                    "mobile": mob,
                    "amount": amount,
                    "payment_method": method,
                    "status_label": "Placed" if method == "cod" else "Payment Pending",
                    "restaurant": snap.get("restaurant") or "Swiggy Order",
                    "items": snap.get("items") or [],
                    "bill_lines": snap.get("bill_lines") or [],
                    "address": snap.get("address") or {},
                    "created_ts": time.time(),
                    "created_at": now_ist_str(),
                }
                save_child(f"orders/{uid}", order_id, record)
            upi_url = f"upi://pay?{urllib.parse.urlencode({'pa': get_active_upi_id(), 'pn': MERCHANT_NAME, 'am': f'{amount:.2f}', 'cu': 'INR', 'tn': txn_id})}"
            self._send_json(200, {"success": True, "order_id": order_id, "txn_id": txn_id, "method": method, "upi_url": upi_url})
            return

        if p == "/api/checkout/payment_status":
            self._send_json(200, {"success": True, "paid": False, "confirmed": False, "state": "pending"})
            return

        if p == "/api/checkout/confirm":
            self._send_json(200, {"success": True, "confirmed": True, "how": "manual"})
            return

        if p == "/api/checkout/order_status":
            self._send_json(200, {"success": True, "status": "Placed", "final": False})
            return

        if p == "/api/claim_fc":
            self._send_json(200, {"success": False, "claimed": False, "error": "FC claim is currently disabled."})
            return

        if p == "/api/paylog":
            events = body.get("events") if isinstance(body.get("events"), list) else []
            if events:
                save_child(f"paylogs/{uid}", str(int(time.time() * 1000)), {"events": events, "at": now_ist_str()})
            self._send_json(200, {"success": True})
            return

        if p in ("/api/tools/night_claim", "/api/tools/breakfast_claim", "/api/tools/nye_claim", "/api/tools/batch"):
            action_name = str(body.get("action") or "").lower()
            if p == "/api/tools/breakfast_claim" or (p == "/api/tools/batch" and action_name == "breakfast"):
                worker_fn = claim_breakfast_for_session
                default_slot = BREAKFAST_SLOT_VALUE
            elif p == "/api/tools/night_claim" or (p == "/api/tools/batch" and action_name == "night"):
                worker_fn = claim_late_night_for_session
                default_slot = 1
            elif p == "/api/tools/nye_claim" or (p == "/api/tools/batch" and action_name == "nye"):
                worker_fn = claim_nye_for_session
                default_slot = NYE_SLOT_VALUE
            else:
                self._send_json(503, {"success": False, "disabled": True, "error": "Tool is currently OFF."})
                return
            raw_mobiles = body.get("mobiles") if isinstance(body.get("mobiles"), list) else []
            mobiles = [m for m in raw_mobiles if str(m or "").strip()]
            slot = _safe_int(body.get("slot"), default_slot) or default_slot
            # Pre-warm proxy pool once before launching bulk worker threads.
            get_proxy_pool(force_refresh=True)
            results: List[Dict[str, Any]] = []
            if mobiles:
                with ThreadPoolExecutor(max_workers=min(8, len(mobiles))) as ex:
                    futs = {ex.submit(worker_fn, uid, m, slot): m for m in mobiles}
                    for fut in as_completed(futs):
                        try:
                            results.append(fut.result())
                        except Exception as exc:
                            m_clean = re.sub(r"\D", "", str(futs[fut] or ""))[-10:]
                            results.append({"mobile": m_clean, "success": False, "error": str(exc)})
            self._send_json(200, {"success": True, "results": results})
            return

        if p.startswith("/api/tools/"):
            self._send_json(503, {"success": False, "disabled": True, "error": "Tools are currently OFF."})
            return

        self._send_json(404, {"success": False, "error": "Endpoint not found."})

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        uid = self._require_uid()
        if not uid:
            return
        body = self._read_json_body()
        if parsed.path == "/api/cart/state":
            mob = re.sub(r"\D", "", str(body.get("mobile") or ""))[-10:]
            payload = {"cart": body.get("cart"), "loc": body.get("loc"), "updated_at": now_ist_str()}
            if mob:
                save_set(f"carts/{uid}/{mob}", payload)
            save_set(f"carts/{uid}", payload)
            self._send_json(200, {"success": True})
            return
        if parsed.path == "/api/addresses/edit":
            aid = str(body.get("address_id") or "").strip()
            if not aid:
                self._send_json(200, {"success": False, "error": "address_id is required."})
                return
            cur = fb_ref(f"addresses/{uid}/{aid}").get()
            if not isinstance(cur, dict):
                self._send_json(200, {"success": False, "error": "Address not found."})
                return
            for k in ("name", "receiver_mobile", "house", "area", "annotation", "landmark", "instructions"):
                if k in body:
                    cur[k] = body[k]
            save_child(f"addresses/{uid}", aid, cur)
            self._send_json(200, {"success": True})
            return
        self._send_json(404, {"success": False, "error": "Endpoint not found."})

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        uid = self._require_uid()
        if not uid:
            return
        body = self._read_json_body()
        if parsed.path.startswith("/api/accounts/"):
            mob = re.sub(r"\D", "", parsed.path.rsplit("/", 1)[-1])[-10:]
            if mob:
                with _get_account_lock(uid, mob):
                    save_child(f"sessions/{uid}", mob, None)
                    if str(fb_ref(f"active_sessions/{uid}").get() or "") == mob:
                        save_set(f"active_sessions/{uid}", "")
                    _clear_account_cookie_jar(uid, mob)
                    sync_sessions_json_blob(uid)
            self._send_json(200, {"success": True})
            return
        if parsed.path == "/api/addresses/delete":
            aid = str(body.get("address_id") or "").strip()
            if aid:
                save_child(f"addresses/{uid}", aid, None)
            self._send_json(200, {"success": True, "statusCode": 0})
            return
        self._send_json(404, {"success": False, "error": "Endpoint not found."})

    def log_message(self, format: str, *args: Any) -> None:
        pass


def start_mini_web_server() -> ThreadingHTTPServer:
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), MiniWebHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    logger.info(f"Mini Web HTTP server listening on 0.0.0.0:{port}")
    return server


async def error_handler(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    err = context.error
    if isinstance(err, Conflict):
        logger.warning("Telegram polling Conflict: another bot instance is already running with this token.")
        return
    logger.exception("Unhandled Telegram error: %s", err)


async def post_init(app: Application) -> None:
    await app.bot.set_my_commands([
        BotCommand("start", "Start bot & open menu"),
        BotCommand("key", "Get your access key"),
        BotCommand("admin", "Admin panel (admin only)"),
    ])


def main() -> None:
    start_mini_web_server()
    token = os.environ.get("BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("Please set the BOT_TOKEN environment variable.")
    app = Application.builder().token(token).post_init(post_init).build()
    app.add_error_handler(error_handler)
    app.add_handler(CommandHandler("start", start_cmd))
    app.add_handler(CommandHandler("key", key_cmd))
    app.add_handler(CommandHandler("admin", admin_cmd))
    app.add_handler(CallbackQueryHandler(callback_router))
    app.add_handler(MessageHandler(filters.Document.ALL, handle_bulk_upload))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, text_router))
    app.run_polling(drop_pending_updates=True)


if __name__ == "__main__":
    main()

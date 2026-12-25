from __future__ import annotations

import contextvars
import json
import logging
import os
import re
from typing import Any, Dict, List, Optional, Tuple
from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup
from telegram.ext import Application, CommandHandler, CallbackQueryHandler, ContextTypes

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ─── CONFIG (FORCE-SUBSCRIBE CHANNELS & ADMIN) ───
ADMIN_CHAT_ID = 8053042225

CHANNELS: Dict[str, Dict[str, str]] = {
    "-1003332858806": {"name": "📢 GBX LOOT", "url": "https://t.me/+6ByfGDRBKgsxMjZl"},
    "-1003630519339": {"name": "📢 GBX EARN", "url": "https://t.me/+OWrCoeF-JutmNjg1"},
    "-1003197501531": {"name": "📢 GBX ZONE", "url": "https://t.me/+f2mWfDs6EUIxYTBl"},
    "-1003862251237": {"name": "💬 Join Group Chat (GC)", "url": "https://t.me/+O_-kEF2f5f1kMjdl"},
}


# ─── 1. CONTEXT VARS (TASK-ISOLATED PINNING) ───
_proxy_i: int = 0
_proxy_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("swiggy_proxy", default="")
_proxy_pool_ctx: contextvars.ContextVar[List[str]] = contextvars.ContextVar("swiggy_proxy_pool", default=[])


def _normalize_proxy(line: str) -> Optional[str]:
    line = (line or "").strip().strip("`").strip('"').strip("'")
    if not line:
        return None
    low = line.lower()
    for scheme in ("https://", "http://", "socks5://", "socks4://"):
        if low.startswith(scheme):
            real = "http" if scheme == "https://" else scheme[:-3]
            return f"{real}://{line[len(scheme):]}"
    parts = line.split(":")
    if len(parts) == 4 and parts[1].isdigit():
        h, p, u, pw = parts
        return f"http://{u}:{pw}@{h}:{p}"
    if "@" in line:
        return f"http://{line}"
    if len(parts) == 2 and parts[1].isdigit():
        return f"http://{line}"
    return None


# ─── 2. GATEWAY STICKY SESSION (SESSID / PORT-RANGE) ───
def _gateway_sticky_proxy(raw_proxy: str, phone: str) -> Optional[str]:
    norm = _normalize_proxy(raw_proxy)
    if not norm:
        return None
    m = re.match(r"^(https?://)([^:@/]+)(:)([^@]+)@(.+)$", norm)
    if not m:
        return norm
    scheme, user, colon, pw, host = m.groups()
    host_only, _, port_str = host.partition(":")
    try:
        port_int = int(port_str) if port_str else 0
    except ValueError:
        port_int = 0
    if not (10000 <= port_int <= 19999):
        return norm
    digits = re.sub(r"\D", "", str(phone)) or "10000"
    port = 10000 + (int(digits) % 10000)
    sid = digits[:12] or "1"
    base_user = user.split(";sessid.")[0]
    return f"{scheme}{base_user};sessid.{sid}{colon}{pw}@{host_only}:{port}"


# ─── 3. PER-PHONE DETERMINISTIC SELECTION ───
def pick_phone_proxy(proxy_pool: List[str], phone: str) -> str:
    pool = [_normalize_proxy(p) for p in (proxy_pool or [])]
    clean_pool = [p for p in pool if p]
    if not clean_pool:
        return ""
    h = sum(ord(c) for c in str(phone))
    chosen = clean_pool[h % len(clean_pool)]
    return _gateway_sticky_proxy(chosen, phone) or chosen


# ─── 4. PHASE-BOUND PINNING (LOGIN -> DELETE -> RECREATE) ───
class ProxyPinScope:
    """Keeps the same proxy pinned for a phone across a phase (e.g., check+delete, or signup)."""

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


def _next_proxy(use_proxy: bool = True) -> Optional[str]:
    global _proxy_i
    if not use_proxy:
        return None
    pinned = _proxy_ctx.get()
    if pinned:
        return _normalize_proxy(pinned)
    pool = _proxy_pool_ctx.get()
    if not pool:
        return None
    p = pool[_proxy_i % len(pool)]
    _proxy_i += 1
    return _normalize_proxy(p)


# ─── 5. USAGE EXAMPLE (LOGIN + DELETE SAME PIN; SIGNUP CAN RE-PIN OR SHARE) ───
async def run_phone_lifecycle(
    proxy_pool: List[str],
    phone: str,
    check_and_delete_fn,
    signup_fn,
    *,
    share_ip_for_recreate: bool = True,
) -> Tuple[Dict, Optional[Dict]]:
    # Phase A: Login + Delete (same pinned proxy)
    with ProxyPinScope(proxy_pool, phone) as auth_delete_proxy:
        del_res = await check_and_delete_fn(phone, auth_delete_proxy)

    if not del_res.get("ok"):
        return del_res, None

    # Phase B: Recreate / Re-login (same proxy if share_ip_for_recreate=True, else fresh pin)
    recreate_pool = proxy_pool if share_ip_for_recreate else [
        p for p in proxy_pool if _normalize_proxy(p) != _normalize_proxy(auth_delete_proxy)
    ] or proxy_pool
    with ProxyPinScope(recreate_pool, phone) as recreate_proxy:
        signup_res = await signup_fn(phone, recreate_proxy)

    return del_res, signup_res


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
    rows = [
        [InlineKeyboardButton(info["name"], url=info["url"])]
        for info in unjoined.values()
    ]
    rows.append([InlineKeyboardButton("✅ Joined / Verify", callback_data="verify_subs")])
    return InlineKeyboardMarkup(rows)


# ─── FIRESTORE SYNC (project: gbxswiggyorderbot) ───
FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "gbxswiggyorderbot")


def sync_user_to_firestore(user_id: int, username: str | None, verified: bool) -> None:
    try:
        import urllib.request
        url = f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT_ID}/databases/(default)/documents/bot_users/{user_id}"
        payload = json.dumps({
            "fields": {
                "user_id": {"integerValue": str(user_id)},
                "username": {"stringValue": username or ""},
                "verified": {"booleanValue": verified},
                "admin_chat_id": {"integerValue": str(ADMIN_CHAT_ID)},
            }
        }).encode("utf-8")
        req = urllib.request.Request(url, data=payload, method="PATCH", headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=5)
    except Exception as e:
        logger.debug(f"Firestore sync skipped: {e}")


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_chat or update.effective_chat.type != "private":
        return
    user = update.effective_user
    unjoined = await get_unjoined_channels(context.bot, user.id)
    if unjoined:
        await update.message.reply_text(
            "Bot use karne ke liye pehle niche diye gaye channels/group join karein:",
            reply_markup=build_force_sub_keyboard(unjoined),
        )
        return
    sync_user_to_firestore(user.id, user.username, True)
    await update.message.reply_text("Welcome! Aapka access verified hai.")


async def verify_subs_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    if not query:
        return
    user = query.from_user
    unjoined = await get_unjoined_channels(context.bot, user.id)
    if unjoined:
        await query.answer("Abhi sabhi channels/group join nahi hue hain.", show_alert=True)
        try:
            await query.edit_message_reply_markup(reply_markup=build_force_sub_keyboard(unjoined))
        except Exception:
            pass
        return
    await query.answer("Verified!", show_alert=False)
    sync_user_to_firestore(user.id, user.username, True)
    await query.edit_message_text("Sabhi channels join ho gaye hain. Ab aap /start ya bot commands use kar sakte hain.")


async def admin_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.effective_user or update.effective_user.id != ADMIN_CHAT_ID:
        return
    channels_preview = json.dumps(CHANNELS, indent=2, ensure_ascii=False)
    await update.message.reply_text(
        f"Admin ID: {ADMIN_CHAT_ID}\nActive Force-Sub Channels:\n{channels_preview}"
    )


def main() -> None:
    token = os.environ.get("BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("BOT_TOKEN environment variable set karein.")
    app = Application.builder().token(token).build()
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("admin", admin_cmd))
    app.add_handler(CallbackQueryHandler(verify_subs_callback, pattern="^verify_subs$"))
    app.run_polling()


if __name__ == "__main__":
    main()

import json
import logging
import os
from typing import Dict, Any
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

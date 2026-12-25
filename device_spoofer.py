import hashlib
import random
from typing import Dict, Any, Optional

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


def build_device_profile(seed: str) -> Dict[str, Any]:
    digest = hashlib.sha256((seed or "default").encode("utf-8")).hexdigest()
    rng = random.Random(int(digest[:16], 16))
    base = ANDROID_PROFILES[int(digest[16:20], 16) % len(ANDROID_PROFILES)]
    device_id = digest[:16]
    tid = f"tid_{digest[16:40]}"
    sid = f"sid_{digest[40:64]}"
    return {
        "device_id": device_id,
        "tid": tid,
        "sid": sid,
        "device_model": base["device_model"],
        "os_version": base["os_version"],
        "build_id": base["build_id"],
        "app_version": base["app_version"],
        "user_agent": base["user_agent"],
        "lat_jitter": round(rng.uniform(-0.0002, 0.0002), 6),
    }


def build_headers(mobile: str, session_token: Optional[str] = None, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    profile = build_device_profile(str(mobile or "guest"))
    headers = {
        "User-Agent": profile["user_agent"],
        "X-Device-Id": profile["device_id"],
        "X-Tid": profile["tid"],
        "X-Sid": profile["sid"],
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if session_token:
        headers["Authorization"] = f"Bearer {session_token}"
    if extra:
        headers.update(extra)
    return headers

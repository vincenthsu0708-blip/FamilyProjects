#!/usr/bin/env python3
"""Sync Taigi Podcast web assets to Android APK and GitHub Pages docs/, build APK, and update catalog.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = ROOT_DIR / "projects" / "taigi-podcast"
WEB_DIR = PROJECT_DIR / "web"
ANDROID_DIR = PROJECT_DIR / "android"
ANDROID_ASSETS_WWW = ANDROID_DIR / "app" / "src" / "main" / "assets" / "www"
ANDROID_BUILD_GRADLE = ANDROID_DIR / "app" / "build.gradle.kts"
APK_OUTPUT = ANDROID_DIR / "app" / "build" / "outputs" / "apk" / "debug" / "app-debug.apk"

DOCS_DIR = ROOT_DIR / "docs"
DOCS_APP_DIR = DOCS_DIR / "app"
DOCS_DOWNLOADS_DIR = DOCS_DIR / "downloads" / "taigi_podcast"
CATALOG_PATH = DOCS_DIR / "downloads" / "catalog.json"


def read_android_version() -> tuple[str, int]:
    text = ANDROID_BUILD_GRADLE.read_text(encoding="utf-8")
    vname_m = re.search(r'versionName\s*=\s*"([^"]+)"', text)
    vcode_m = re.search(r'versionCode\s*=\s*(\d+)', text)
    version_name = vname_m.group(1) if vname_m else "1.0.0"
    version_code = int(vcode_m.group(1)) if vcode_m else 1
    return version_name, version_code


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def mirror_dir(src: Path, dst: Path) -> None:
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)


def main() -> int:
    parser = argparse.ArgumentParser(description="同步網頁、建置 Android APK 並更新 GitHub Pages")
    parser.add_argument("--fetch", action="store_true", help="同步前先重新抓取最新 Podcast RSS")
    parser.add_argument("--skip-apk", action="store_true", help="跳過 Gradle APK 建置")
    args = parser.parse_args()

    if args.fetch:
        print("[1/4] 抓取最新台語 Podcast RSS...")
        subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "fetch_podcasts.py")], check=True)

    print("[2/4] 同步網頁至 Android assets 與 docs/app/...")
    mirror_dir(WEB_DIR, ANDROID_ASSETS_WWW)
    mirror_dir(WEB_DIR, DOCS_APP_DIR)
    (DOCS_DIR / ".nojekyll").touch()

    version_name, version_code = read_android_version()
    apk_filename = f"TaigiPodcast_v{version_name}.apk"
    apk_dest = DOCS_DOWNLOADS_DIR / apk_filename
    DOCS_DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)

    if not args.skip_apk:
        print(f"[3/4] 建置 Android APK (v{version_name})...")
        env = os.environ.copy()
        if "ANDROID_HOME" not in env and Path("/opt/android-sdk").exists():
            env["ANDROID_HOME"] = "/opt/android-sdk"
        subprocess.run(
            ["gradle", "-p", str(ANDROID_DIR), "assembleDebug", "--no-daemon"],
            check=True,
            env=env,
        )
        if not APK_OUTPUT.exists():
            raise FileNotFoundError(f"找不到編譯後的 APK: {APK_OUTPUT}")

        # Remove older versioned APKs so docs/downloads stays clean
        for old in DOCS_DOWNLOADS_DIR.glob("TaigiPodcast_v*.apk"):
            if old.name != apk_filename:
                old.unlink()

        shutil.copy2(APK_OUTPUT, apk_dest)
        print(f"[APK] 已匯出至 {apk_dest} ({apk_dest.stat().st_size / (1024 * 1024):.2f} MB)")

    print("[4/4] 更新 docs/downloads/catalog.json...")
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    index_json = WEB_DIR / "data" / "index.json"
    podcast_count = 8
    total_episodes = 0
    if index_json.exists():
        idx_data = json.loads(index_json.read_text(encoding="utf-8"))
        podcast_count = len(idx_data.get("podcasts", []))
        total_episodes = sum(int(p.get("episodeCount", 0)) for p in idx_data.get("podcasts", []))

    apk_entry = None
    if apk_dest.exists():
        apk_entry = {
            "filename": apk_filename,
            "path": f"./downloads/taigi_podcast/{apk_filename}",
            "version": version_name,
            "versionCode": version_code,
            "sizeBytes": apk_dest.stat().st_size,
            "sha256": sha256_file(apk_dest),
            "minAndroid": "Android 7.0+ (API 24+)",
            "updatedAt": now_iso,
        }

    catalog = {
        "hubTitle": "家人專用應用程式中心｜FamilyProjects",
        "updatedAt": now_iso,
        "apps": [
            {
                "id": "taigi_podcast",
                "name": "台語好聲電台（給家人的台語 Podcast）",
                "version": version_name,
                "summary": f"精選 {podcast_count} 檔優質台語 Podcast（共 {total_episodes} 集），大字體長輩友善設計，支援選集播放、自動記錄已播與續播進度、新集數更新提醒、語速調整與睡前定時。",
                "webAppUrl": "./app/",
                "apk": apk_entry,
                "podcastCount": podcast_count,
                "totalEpisodes": total_episodes,
                "features": [
                    "大字體三段切換（標準／大字／特大）",
                    "點進節目自由挑選集數，支援「最新優先」或「從第 1 集開始聽」",
                    "自動記錄已播過集數與上次聽到第幾分鐘，一鍵繼續收聽",
                    "首頁即時顯示「有新集數」更新狀態，Android 版支援一鍵直連官方 RSS 更新",
                    "倒退 15 秒／快轉 30 秒、0.85x～1.2x 語速、睡前定時關閉、關螢幕背景續播"
                ]
            }
        ]
    }
    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CATALOG_PATH.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("[DONE] 同步與建置全部完成！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

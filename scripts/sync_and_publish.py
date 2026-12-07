#!/usr/bin/env python3
"""Sync web assets, build Android APKs, and publish catalog.json for all FamilyProjects apps."""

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
DOCS_DIR = ROOT_DIR / "docs"
CATALOG_PATH = DOCS_DIR / "downloads" / "catalog.json"

APPS = {
    "podcast": {
        "id": "taigi_podcast",
        "project_dir": ROOT_DIR / "projects" / "taigi-podcast",
        "docs_web_dir": DOCS_DIR / "app",
        "docs_dl_dir": DOCS_DIR / "downloads" / "taigi_podcast",
        "apk_prefix": "TaigiPodcast_v",
        "web_app_url": "./app/",
    },
    "radio": {
        "id": "taigi_radio",
        "project_dir": ROOT_DIR / "projects" / "taigi-radio",
        "docs_web_dir": DOCS_DIR / "radio",
        "docs_dl_dir": DOCS_DIR / "downloads" / "taigi_radio",
        "apk_prefix": "TaigiRadio_v",
        "web_app_url": "./radio/",
    },
}


def read_android_version(gradle_file: Path) -> tuple[str, int]:
    text = gradle_file.read_text(encoding="utf-8")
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


def sync_and_build_app(key: str, skip_apk: bool) -> None:
    cfg = APPS[key]
    proj = cfg["project_dir"]
    web_dir = proj / "web"
    android_dir = proj / "android"
    assets_www = android_dir / "app" / "src" / "main" / "assets" / "www"
    gradle_file = android_dir / "app" / "build.gradle.kts"
    apk_out = android_dir / "app" / "build" / "outputs" / "apk" / "debug" / "app-debug.apk"

    # For radio, always sync stations.json into web/data/stations.json first
    if key == "radio":
        stations_src = proj / "stations.json"
        if stations_src.exists():
            (web_dir / "data").mkdir(parents=True, exist_ok=True)
            shutil.copy2(stations_src, web_dir / "data" / "stations.json")

    print(f"[{key}] 同步網頁至 Android assets 與 {cfg['docs_web_dir'].relative_to(ROOT_DIR)}...")
    mirror_dir(web_dir, assets_www)
    mirror_dir(web_dir, cfg["docs_web_dir"])
    (DOCS_DIR / ".nojekyll").touch()

    version_name, _ = read_android_version(gradle_file)
    apk_filename = f"{cfg['apk_prefix']}{version_name}.apk"
    dl_dir = cfg["docs_dl_dir"]
    dl_dir.mkdir(parents=True, exist_ok=True)
    apk_dest = dl_dir / apk_filename

    if not skip_apk:
        print(f"[{key}] 建置 Android APK (v{version_name})...")
        env = os.environ.copy()
        if "ANDROID_HOME" not in env and Path("/opt/android-sdk").exists():
            env["ANDROID_HOME"] = "/opt/android-sdk"
        subprocess.run(
            ["gradle", "-p", str(android_dir), "assembleDebug", "--no-daemon"],
            check=True,
            env=env,
        )
        if not apk_out.exists():
            raise FileNotFoundError(f"找不到編譯後的 APK: {apk_out}")

        for old in dl_dir.glob(f"{cfg['apk_prefix']}*.apk"):
            if old.name != apk_filename:
                old.unlink()

        shutil.copy2(apk_out, apk_dest)
        print(f"[{key}] 已匯出 APK -> {apk_dest} ({apk_dest.stat().st_size / (1024 * 1024):.2f} MB)")


def build_apk_meta(key: str, now_iso: str) -> tuple[str, dict | None]:
    cfg = APPS[key]
    gradle_file = cfg["project_dir"] / "android" / "app" / "build.gradle.kts"
    version_name, version_code = read_android_version(gradle_file)
    apk_filename = f"{cfg['apk_prefix']}{version_name}.apk"
    apk_path = cfg["docs_dl_dir"] / apk_filename
    if not apk_path.exists():
        return version_name, None
    rel_path = f"./downloads/{cfg['id']}/{apk_filename}"
    return version_name, {
        "filename": apk_filename,
        "path": rel_path,
        "version": version_name,
        "versionCode": version_code,
        "sizeBytes": apk_path.stat().st_size,
        "sha256": sha256_file(apk_path),
        "minAndroid": "Android 7.0+ (API 24+)",
        "updatedAt": now_iso,
    }


def write_catalog() -> None:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Podcast metadata
    pod_ver, pod_apk = build_apk_meta("podcast", now_iso)
    pod_index = APPS["podcast"]["project_dir"] / "web" / "data" / "index.json"
    podcast_count = 8
    total_episodes = 0
    if pod_index.exists():
        idx_data = json.loads(pod_index.read_text(encoding="utf-8"))
        podcast_count = len(idx_data.get("podcasts", []))
        total_episodes = sum(int(p.get("episodeCount", 0)) for p in idx_data.get("podcasts", []))

    # Radio metadata
    rad_ver, rad_apk = build_apk_meta("radio", now_iso)
    rad_json = APPS["radio"]["project_dir"] / "stations.json"
    station_count = 8
    if rad_json.exists():
        station_count = len(json.loads(rad_json.read_text(encoding="utf-8")))

    catalog = {
        "hubTitle": "家人專用應用程式中心｜FamilyProjects",
        "updatedAt": now_iso,
        "apps": [
            {
                "id": "taigi_podcast",
                "name": "台語好聲電台（給家人的台語 Podcast）",
                "version": pod_ver,
                "summary": f"精選 {podcast_count} 檔優質台語 Podcast（共 {total_episodes} 集），支援選集播放、自動記錄已播與續播進度、新集數更新提醒、語速調整與睡前定時。",
                "webAppUrl": "./app/",
                "apk": pod_apk,
                "podcastCount": podcast_count,
                "totalEpisodes": total_episodes,
                "features": [
                    "大字體三段切換（標準／大字／特大，依手機解析度自適應）",
                    "點進節目選集播放，支援「最新優先」或「從第 1 集開始聽」",
                    "自動記錄已播過集數與上次聽到第幾分鐘，首頁一鍵繼續收聽",
                    "節目卡片主動顯示「有新集數」更新狀態，Android 支援一鍵直連官方 RSS",
                    "支援快捷列／鎖定畫面播放控制（暫停、上一集、下一集、進度條）與關螢幕續播"
                ],
            },
            {
                "id": "taigi_radio",
                "name": "台語直播收音機（8 大本土台語電台）",
                "version": rad_ver,
                "summary": f"精選 {station_count} 大南台灣與本土台語廣播電台（領袖、曾文溪、下港之聲、寶島主人、快樂高雄、成功、神農、鳳鳴），點一下即刻收聽現場直播。",
                "webAppUrl": "./radio/",
                "apk": rad_apk,
                "stationCount": station_count,
                "features": [
                    "內建 Android 原生 Media3 ExoPlayer 音訊引擎，8 台全數一鍵秒播",
                    "自動處理 Revma 永久免過期轉址與備援串流切換，不怕連結過期",
                    "支援快捷列／鎖定畫面控制（上一台、暫停／播放、下一台）與關螢幕續播",
                    "大字體三段切換（標準／大字／特大）、常用電台 ★ 置頂與上次收聽快速啟動",
                    "內建 15～60 分鐘睡前定時關閉，散步或睡前聽廣播最安心"
                ],
            },
        ],
    }

    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CATALOG_PATH.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[CATALOG] 已更新 {CATALOG_PATH}")


def main() -> int:
    parser = argparse.ArgumentParser(description="同步網頁、建置 Android APK 並更新 GitHub Pages")
    parser.add_argument("--app", choices=["all", "podcast", "radio"], default="all", help="選擇要建置同步的 App")
    parser.add_argument("--fetch", action="store_true", help="同步前先重新抓取最新 Podcast RSS")
    parser.add_argument("--skip-apk", action="store_true", help="跳過 Gradle APK 建置")
    args = parser.parse_args()

    if args.fetch and args.app in ("all", "podcast"):
        print("[FETCH] 抓取最新台語 Podcast RSS...")
        subprocess.run([sys.executable, str(ROOT_DIR / "scripts" / "fetch_podcasts.py")], check=True)

    targets = ["podcast", "radio"] if args.app == "all" else [args.app]
    for key in targets:
        sync_and_build_app(key, skip_apk=args.skip_apk)

    write_catalog()
    print("[DONE] 所有同步與建置作業已完成！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

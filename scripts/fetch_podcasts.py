#!/usr/bin/env python3
"""Fetch latest RSS feeds for all curated Taigi podcasts and generate static JSON datasets."""

from __future__ import annotations

import argparse
import email.utils
import hashlib
import html
import json
import re
import shutil
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = ROOT_DIR / "projects" / "taigi-podcast"
PODCASTS_CONFIG = PROJECT_DIR / "podcasts.json"
WEB_DATA_DIR = PROJECT_DIR / "web" / "data"
DOCS_DATA_DIR = ROOT_DIR / "docs" / "app" / "data"

ITUNES_NS = "http://www.itunes.com/dtds/podcast-1.0.dtd"
CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s+")


def clean_text(raw: str | None, max_len: int = 240) -> str:
    if not raw:
        return ""
    text = html.unescape(raw)
    text = TAG_RE.sub(" ", text)
    text = WS_RE.sub(" ", text).strip()
    if len(text) > max_len:
        text = text[: max_len - 1].rstrip() + "…"
    return text


def parse_pub_date(raw: str | None) -> tuple[int, str]:
    if not raw:
        return 0, ""
    try:
        dt = email.utils.parsedate_to_datetime(raw.strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt_utc = dt.astimezone(timezone.utc)
        return int(dt_utc.timestamp()), dt_utc.strftime("%Y-%m-%d")
    except Exception:
        return 0, ""


def parse_duration(raw: str | None) -> tuple[int, str]:
    if not raw:
        return 0, ""
    val = raw.strip()
    secs = 0
    if ":" in val:
        parts = [p.strip() for p in val.split(":")]
        try:
            nums = [int(float(p)) for p in parts]
            if len(nums) == 3:
                secs = nums[0] * 3600 + nums[1] * 60 + nums[2]
            elif len(nums) == 2:
                secs = nums[0] * 60 + nums[1]
            elif len(nums) == 1:
                secs = nums[0]
        except ValueError:
            secs = 0
    else:
        try:
            secs = int(float(val))
        except ValueError:
            secs = 0

    if secs <= 0:
        return 0, ""

    hours, rem = divmod(secs, 3600)
    mins, s = divmod(rem, 60)
    if hours > 0:
        return secs, f"{hours}:{mins:02d}:{s:02d}"
    return secs, f"{mins}:{s:02d}"


def make_episode_id(podcast_id: str, guid: str, audio_url: str, title: str) -> str:
    seed = (guid or audio_url or title).strip()
    digest = hashlib.sha1(f"{podcast_id}::{seed}".encode("utf-8")).hexdigest()[:12]
    return f"{podcast_id}_{digest}"


def fetch_xml(url: str, timeout: int = 25) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "FamilyProjects-TaigiPodcast/1.0 (+https://github.com/vincenthsu0708-blip/FamilyProjects)",
            "Accept": "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def parse_rss_feed(podcast: dict, xml_bytes: bytes) -> tuple[dict, list[dict]]:
    root = ET.fromstring(xml_bytes)
    channel = root.find("./channel")
    if channel is None:
        raise ValueError("Missing <channel> in RSS feed")

    # Prefer verified artwork from RSS if available, else fallback to Apple iTunes artwork
    artwork = podcast.get("artworkUrl") or ""
    itunes_img = channel.find(f"{{{ITUNES_NS}}}image")
    if itunes_img is not None and itunes_img.attrib.get("href"):
        artwork = itunes_img.attrib["href"].strip()
    else:
        img_url = channel.findtext("./image/url")
        if img_url and img_url.strip():
            artwork = img_url.strip()

    episodes: list[dict] = []
    seen_ids: set[str] = set()

    for item in channel.findall("./item"):
        enc = item.find("./enclosure")
        audio_url = enc.attrib.get("url", "").strip() if enc is not None else ""
        if not audio_url:
            continue

        title = clean_text(item.findtext("title"), max_len=160) or "未命名單集"
        guid = (item.findtext("guid") or "").strip()
        pub_ts, pub_date = parse_pub_date(item.findtext("pubDate"))
        dur_raw = item.findtext(f"{{{ITUNES_NS}}}duration")
        dur_sec, dur_text = parse_duration(dur_raw)

        desc_raw = (
            item.findtext(f"{{{ITUNES_NS}}}summary")
            or item.findtext("description")
            or item.findtext(f"{{{CONTENT_NS}}}encoded")
            or ""
        )
        summary = clean_text(desc_raw, max_len=200)

        ep_id = make_episode_id(podcast["id"], guid, audio_url, title)
        if ep_id in seen_ids:
            continue
        seen_ids.add(ep_id)

        episodes.append(
            {
                "id": ep_id,
                "title": title,
                "audioUrl": audio_url,
                "pubTs": pub_ts,
                "pubDate": pub_date,
                "durationSec": dur_sec,
                "durationText": dur_text,
                "summary": summary,
            }
        )

    # Sort newest first by pubTs
    episodes.sort(key=lambda e: e["pubTs"], reverse=True)

    # Assign sequential episode number (oldest = 1, newest = N) for easy reference
    total = len(episodes)
    for idx, ep in enumerate(episodes):
        ep["seq"] = total - idx

    latest = episodes[0] if episodes else None
    recent_ts = [ep["pubTs"] for ep in episodes[:10] if ep["pubTs"] > 0]

    meta = {
        "order": podcast["order"],
        "id": podcast["id"],
        "name": podcast["name"],
        "category": podcast["category"],
        "description": podcast["description"],
        "appleId": podcast["appleId"],
        "webUrl": podcast["webUrl"],
        "rssUrl": podcast["rssUrl"],
        "fallbackRssUrl": podcast.get("fallbackRssUrl"),
        "artworkUrl": artwork,
        "accentColor": podcast.get("accentColor", "#B8532A"),
        "episodeCount": total,
        "latestEpisodeId": latest["id"] if latest else None,
        "latestEpisodeTitle": latest["title"] if latest else "",
        "latestPubTs": latest["pubTs"] if latest else 0,
        "latestPubDate": latest["pubDate"] if latest else "",
        "recentPubTimestamps": recent_ts,
    }
    return meta, episodes


def fetch_all(sync_docs: bool = False) -> int:
    podcasts = json.loads(PODCASTS_CONFIG.read_text(encoding="utf-8"))
    WEB_DATA_DIR.mkdir(parents=True, exist_ok=True)
    episodes_dir = WEB_DATA_DIR / "episodes"
    episodes_dir.mkdir(parents=True, exist_ok=True)

    # Load previous index so if one RSS temporarily fails we preserve its cached data
    prev_index_path = WEB_DATA_DIR / "index.json"
    prev_by_id: dict[str, dict] = {}
    if prev_index_path.exists():
        try:
            prev_data = json.loads(prev_index_path.read_text(encoding="utf-8"))
            for p in prev_data.get("podcasts", []):
                prev_by_id[p["id"]] = p
        except Exception:
            pass

    now_utc = datetime.now(timezone.utc)
    fetched_iso = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    fetched_ts = int(now_utc.timestamp())

    index_items: list[dict] = []
    success_count = 0

    for podcast in sorted(podcasts, key=lambda x: x["order"]):
        pid = podcast["id"]
        urls = [u for u in [podcast.get("rssUrl"), podcast.get("fallbackRssUrl")] if u]
        parsed_meta = None
        parsed_eps = None
        last_err = None

        for url in urls:
            try:
                xml_bytes = fetch_xml(url)
                parsed_meta, parsed_eps = parse_rss_feed(podcast, xml_bytes)
                if parsed_eps:
                    break
            except Exception as exc:
                last_err = exc

        if parsed_meta and parsed_eps:
            success_count += 1
            index_items.append(parsed_meta)
            ep_file = episodes_dir / f"{pid}.json"
            payload = {
                "podcastId": pid,
                "fetchedAt": fetched_iso,
                "fetchedTs": fetched_ts,
                "episodeCount": len(parsed_eps),
                "episodes": parsed_eps,
            }
            ep_file.write_text(
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
            print(
                f"[OK] #{podcast['order']} {podcast['name']} -> {len(parsed_eps)} 集 (最新: {parsed_meta['latestPubDate']})"
            )
        else:
            print(
                f"[WARN] #{podcast['order']} {podcast['name']} 抓取失敗: {last_err}",
                file=sys.stderr,
            )
            if pid in prev_by_id:
                index_items.append(prev_by_id[pid])
            else:
                index_items.append(
                    {
                        **podcast,
                        "episodeCount": 0,
                        "latestEpisodeId": None,
                        "latestEpisodeTitle": "",
                        "latestPubTs": 0,
                        "latestPubDate": "",
                        "recentPubTimestamps": [],
                    }
                )

    index_payload = {
        "schemaVersion": 1,
        "fetchedAt": fetched_iso,
        "fetchedTs": fetched_ts,
        "podcastCount": len(index_items),
        "podcasts": index_items,
    }
    prev_index_path.write_text(
        json.dumps(index_payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    if sync_docs:
        DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
        shutil.copytree(WEB_DATA_DIR, DOCS_DATA_DIR, dirs_exist_ok=True)
        print(f"[SYNC] 已同步至 {DOCS_DATA_DIR}")

    print(f"完成：{success_count}/{len(podcasts)} 檔節目更新成功 ({fetched_iso})")
    return 0 if success_count > 0 else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="抓取台語 Podcast 最新集數資料")
    parser.add_argument(
        "--sync-docs",
        action="store_true",
        help="同步將更新後的 data/ 複製到 docs/app/data/",
    )
    args = parser.parse_args()
    return fetch_all(sync_docs=args.sync_docs)


if __name__ == "__main__":
    raise SystemExit(main())

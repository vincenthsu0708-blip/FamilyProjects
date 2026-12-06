# FamilyProjects（家人專用應用程式集）

獨立於兒童專案（`M5KidsProjects`）之外，專門管理給爸媽與家人使用的長輩友善互動 App 與生活工具。

## 線上收聽與更新下載網頁 (GitHub Pages)

- **家人應用程式更新首頁**：https://vincenthsu0708-blip.github.io/FamilyProjects/
- **台語好聲電台（網頁 PWA 直接收聽）**：https://vincenthsu0708-blip.github.io/FamilyProjects/app/

## 專案列表

| 專案資料夾 | 名稱 | 支援形式 | 說明 |
|---|---|---|---|
| `projects/taigi-podcast` | 台語好聲電台（優質台語 Podcast） | 網頁 PWA ＋ Android APK | 收錄 8 檔精選優質台語 Podcast（共 2,100+ 集），支援大字體切換、選集播放、自動記錄已播與續播進度、新集數更新狀態提醒、語速與睡前定時，以及 Android 關螢幕背景收聽 |

## 自動更新與手動建置

- **RSS 集數自動同步**：`.github/workflows/update-podcasts.yml` 每 6 小時自動抓取 8 檔官方 RSS 最新集數並更新 GitHub Pages。
- **本機同步網頁、重新編譯 Android APK 並更新 GitHub Pages**：

```bash
python3 scripts/sync_and_publish.py --fetch
```

若僅重新抓取 RSS 並同步到 `docs/app/data/`（不重編 APK）：

```bash
python3 scripts/fetch_podcasts.py --sync-docs
```

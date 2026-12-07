# FamilyProjects（家人專用應用程式集）

獨立於兒童專案（`M5KidsProjects`）之外，專門管理給爸媽與家人使用的長輩友善互動 App 與生活工具。

## 線上收聽與更新下載網頁 (GitHub Pages)

- **家人應用程式更新首頁**：https://vincenthsu0708-blip.github.io/FamilyProjects/
- **台語直播收音機（8 大本土台語電台 PWA）**：https://vincenthsu0708-blip.github.io/FamilyProjects/radio/
- **台語好聲電台（台語 Podcast 網頁 PWA）**：https://vincenthsu0708-blip.github.io/FamilyProjects/app/

## 專案列表

| 專案資料夾 | 名稱 | 支援形式 | 說明 |
|---|---|---|---|
| `projects/taigi-radio` | 台語直播收音機（8 大本土台語電台） | Android APK (Media3 ExoPlayer) ＋ 網頁 PWA | 收錄領袖、曾文溪、下港之聲、寶島聯播網、快樂高雄、成功、神農、鳳鳴 8 大台語電台，一鍵秒播、快捷列換台、常用置頂與睡前定時 |
| `projects/taigi-podcast` | 台語好聲電台（優質台語 Podcast） | Android APK ＋ 網頁 PWA | 收錄 8 檔精選優質台語 Podcast（共 2,100+ 集），支援大字體切換、選集播放、自動記錄已播與續播進度、新集數更新提醒、語速與睡前定時，以及快捷列媒體控制 |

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

# FamilyProjects 工作規則 (AGENTS.md)

本倉庫專門管理給爸媽與家人使用的生活工具與互動 App（如「台語好聲電台」），完全獨立於 `M5KidsProjects`（兒童專案）與 `M5DeviceProjects`。

## 核心維護原則
1. **長輩友善優先**：
   - 所有介面維持高對比暖色調（護眼宣紙米白＋深胡桃墨字）、大按鈕、清晰繁體中文標示，並支援字體大小切換。
   - 保留使用者本機 `localStorage` 收聽紀錄的向後相容性（勿隨意更改儲存 key 或 `episodeId` 雜湊規則）。
2. **強制同步 GitHub Pages**：
   - 修改 `projects/taigi-podcast/web/`、`podcasts.json` 或 Android 程式碼後，務必執行 `python3 scripts/sync_and_publish.py` 重新同步 `docs/app/`、重編 Android APK 並更新 `docs/downloads/catalog.json`。
3. **RSS 資料來源**：
   - `scripts/fetch_podcasts.py` 維持 Python 標準函式庫零相依設計，確保 GitHub Actions 定時工作流程穩定快速執行。

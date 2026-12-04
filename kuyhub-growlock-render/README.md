# KuyHUB Growlock — Render.com Cloud Server (Gratis & Unlimited Request)

Server Node.js tanpa dependensi eksternal (`npm install` nol paket) untuk menampung **unlimited HTTP polling/report Roblox** di Render.com Free Tier (~30–40+ bot paralel di batas bandwidth 5 GB/bulan) dan me-backup metadata panel/guard ke KV `kuyhub-premium` supaya tetap persisten meski Render sleep saat kosong.

## Cara Deploy ke Render (Cukup Sekali)
1. Upload / push folder `kuyhub-growlock-render` ke repository GitHub baru (private atau public).
2. Login ke https://render.com -> **New +** -> **Blueprint** (atau **Web Service**):
   - Runtime: **Node**
   - Build Command: `echo ok` (atau kosong)
   - Start Command: `node src/index.js`
   - Plan: **Free**
3. Isi Environment Variables rahasia di dashboard Render (ambil dari `kuyhub-premium/private`):
   - `DISCORD_BOT_TOKEN`: isi `BOT_TOKEN` dari `kuyhub-premium/private/discord.env`
   - `RELAY_TOKEN`: isi token dari `kuyhub-premium/private/admin_token.txt`
   - *(Opsional)* `DISCORD_ADMIN_IDS`: isi `ADMIN_IDS` dari `kuyhub-premium/private/discord.env`
4. Setelah status di Render **Live** (`https://nama-service.onrender.com`), jalankan di PC sekali saja:
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\link-render.ps1" -RenderUrl "https://nama-service.onrender.com"
   ```
   Semua script KuyHUB (`AUTO`) dan `/growlock` di Discord otomatis langsung pindah ke server Render tersebut!

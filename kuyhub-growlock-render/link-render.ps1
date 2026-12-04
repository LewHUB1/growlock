param(
  [string]$RenderUrl = ""
)

$ErrorActionPreference = "Stop"
$premDir = Resolve-Path (Join-Path $PSScriptRoot "..\kuyhub-premium")
$adm = (Get-Content (Join-Path $premDir "private\admin_token.txt") -Raw).Trim()

if (-not $RenderUrl) {
  $RenderUrl = (Read-Host "Masukkan URL Render kamu (contoh: https://kuyhub-growlock-render.onrender.com)").Trim()
}
$RenderUrl = $RenderUrl.TrimEnd("/")

if (-not $RenderUrl.StartsWith("https://")) {
  throw "URL Render harus dimulai dengan https://"
}

Write-Host "[1/2] Mengecek $RenderUrl/health ..."
$h = Invoke-RestMethod -Uri "$RenderUrl/health" -TimeoutSec 45
if (-not $h.ok) { throw "Health check gagal pada $RenderUrl/health" }
Write-Host "      OK: $($h | ConvertTo-Json -Compress)"

Write-Host "[2/2] Menghubungkan Render ke kuyhub-premium (/remote-url & /growlock relay)..."
$res = Invoke-RestMethod -Method Post -Uri "https://kuyhub-premium.nafsu1121.workers.dev/admin/remote-url" `
  -Headers @{ "x-admin-token" = $adm } `
  -ContentType "application/json" `
  -Body (@{ url = $RenderUrl } | ConvertTo-Json -Compress)

Write-Host "[SELESAI] Semua user KuyHUB (mode AUTO) sekarang otomatis memakai Render: $($res.url)"

# start-vlm.ps1 - start llama.cpp llama-server with the Qwen2.5-VL GGUF model.
# Usage:
#   powershell -File scripts/start-vlm.ps1          # start on 127.0.0.1:8080 (default)
#   powershell -File scripts/start-vlm.ps1 -Port 8090 -GpuLayers 99
# The server exposes an OpenAI-compatible API at http://127.0.0.1:<port>/v1
param(
    [int]$Port = 8080,
    [int]$GpuLayers = 99,
    [int]$CtxSize = 8192,
    [switch]$NoSudo
)

$ErrorActionPreference = "Stop"
$modelsDir = Join-Path $env:USERPROFILE ".computer-use\models"
$model = Join-Path $modelsDir "Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf"
$mmproj = Join-Path $modelsDir "mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf"

if (-not (Test-Path $model) -or -not (Test-Path $mmproj)) {
    Write-Host "Models missing. Expected:" -ForegroundColor Yellow
    Write-Host "  $model"
    Write-Host "  $mmproj"
    Write-Host "Download with:"
    Write-Host '  curl -L -o "$env:USERPROFILE\.computer-use\models\Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf" "https://hf-mirror.com/unsloth/Qwen2.5-VL-7B-Instruct-GGUF/resolve/main/Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf"'
    Write-Host '  curl -L -o "$env:USERPROFILE\.computer-use\models\mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf" "https://hf-mirror.com/ggml-org/Qwen2.5-VL-7B-Instruct-GGUF/resolve/main/mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf"'
    exit 1
}

# locate llama-server: PATH first, then winget package dir
$server = (Get-Command llama-server -ErrorAction SilentlyContinue).Source
if (-not $server) {
    $candidates = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter "llama-server.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($candidates) { $server = $candidates.FullName }
}
if (-not $server) {
    Write-Host "llama-server.exe not found. Install llama.cpp first (winget install ggml.llamacpp)." -ForegroundColor Red
    exit 1
}

$existing = Get-Process -Name "llama-server" -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "llama-server already running (PID $($existing.Id)). Restart it manually if you changed options." -ForegroundColor Yellow
}

Write-Host "Starting llama-server:" -ForegroundColor Green
Write-Host "  model : $model"
Write-Host "  mmproj: $mmproj"
Write-Host "  port  : $Port  gpu-layers: $GpuLayers  ctx: $CtxSize"

& $server `
    -m $model `
    --mmproj $mmproj `
    --host 127.0.0.1 `
    --port $Port `
    -ngl $GpuLayers `
    -c $CtxSize `
    --log-file (Join-Path $modelsDir "llama-server.log")

# tip: configure the plugin afterwards:
#   echo '{"vlm":{"base_url":"http://127.0.0.1:8080/v1","model":"qwen2.5-vl"}}' > ~/.computer-use/config.json

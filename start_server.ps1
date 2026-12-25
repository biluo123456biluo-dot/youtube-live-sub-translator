param(
    [string]$HostAddr = "127.0.0.1",
    [int]$Port = 8765,
    [string]$Model = "small",
    [string]$Device = "auto"
)

$ErrorActionPreference = "Stop"
$ServerDir = Join-Path $PSScriptRoot "server"
Set-Location $ServerDir

Write-Host "==================================================" -ForegroundColor Cyan
Write-Host " YouTube 实时听译后端服务 (Local GPU Whisper)" -ForegroundColor Cyan
Write-Host " 地址: ws://$HostAddr`:$Port/ws" -ForegroundColor Gray
Write-Host " 健康检查: http://$HostAddr`:$Port/health" -ForegroundColor Gray
Write-Host " 模型: $Model | 设备: $Device" -ForegroundColor Gray
Write-Host "==================================================" -ForegroundColor Cyan

$VenvPython = Join-Path $ServerDir ".venv\Scripts\python.exe"
if (-not (Test-Path $VenvPython)) {
    Write-Host "[1/2] 首次运行：正在通过 uv 创建独立 Python 环境并安装 CUDA 依赖..." -ForegroundColor Yellow
    uv sync --python 3.12
}

Write-Host "[启动] 正在预加载 Whisper 模型并监听端口 $Port ..." -ForegroundColor Green
& $VenvPython server.py --host $HostAddr --port $Port --model $Model --device $Device

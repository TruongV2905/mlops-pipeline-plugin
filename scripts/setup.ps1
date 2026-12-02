$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js >= 22.5 is required for the independent core.'
}
if (-not (Get-Command py -ErrorAction SilentlyContinue)) {
  throw 'Python 3.11+ with the Windows py launcher is required.'
}

npm.cmd install --no-audit --no-fund
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 'Python 3.11+ is required')"
py -3 -m venv .venv
& .\.venv\Scripts\python.exe -m pip install --upgrade pip
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd run build

Write-Host 'Setup complete.'
Write-Host 'Set PYTHON_EXECUTABLE to .\.venv\Scripts\python.exe before running the plugin.'

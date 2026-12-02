$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js >= 22.5 is required for the independent core.'
}
if (-not (Get-Command py -ErrorAction SilentlyContinue)) {
  throw 'Python 3.11+ with the Windows py launcher is required.'
}

npm.cmd install --no-audit --no-fund
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 'Python 3.11+ is required')"
if (Get-Command uv -ErrorAction SilentlyContinue) {
  if (-not (Test-Path .\.venv\Scripts\python.exe)) {
    uv venv .venv --python 3.11
  }
  uv pip install --python .\.venv\Scripts\python.exe -r requirements.txt
} else {
  if (-not (Test-Path .\.venv\Scripts\python.exe)) {
    py -3 -m venv .venv
  }
  & .\.venv\Scripts\python.exe -m pip install --prefer-binary --disable-pip-version-check -r requirements.txt
}
npm.cmd run build

Write-Host 'Setup complete.'
Write-Host 'Set PYTHON_EXECUTABLE to .\.venv\Scripts\python.exe before running the plugin.'

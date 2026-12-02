$ErrorActionPreference = 'Stop'
$python = if ($env:PYTHON_EXECUTABLE) { $env:PYTHON_EXECUTABLE } else { 'py' }

npm.cmd run test:unit

$request = @{
  schemaVersion = '1.0'
  type = 'TOOL_REQUEST'
  tool = 'hello_world'
  workspaceId = 'smoke-workspace'
  runId = 'smoke-run'
  traceId = 'smoke-trace'
  timestamp = [DateTime]::UtcNow.ToString('o')
  data = @{ action = 'hello_world'; workspaceRoot = (Get-Location).Path; workspaceConfig = @{} }
} | ConvertTo-Json -Compress -Depth 8

$request | & $python tools\hello_world.py
if ($LASTEXITCODE -ne 0) { throw "Python smoke test failed with exit code $LASTEXITCODE" }

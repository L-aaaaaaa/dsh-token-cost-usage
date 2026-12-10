# 通过 GitHub REST API 把仓库内容推上去（本机 git 连不上 github.com:443，API 通）。
param(
  [string]$Repo = "L-aaaaaaa/dsh-usage-panel",
  [string]$Dir  = "E:\Code\AIProjects\dsh-usage-panel"
)
$ErrorActionPreference = "Stop"
$tok = (("protocol=https`nhost=github.com`n`n" | git credential fill) -split "`n" | Where-Object { $_ -like 'password=*' }) -replace 'password=',''
if (-not $tok) { throw "no github credential" }
$headers = @{
  Authorization = "Bearer $tok"
  "User-Agent"  = "dsh-publish"
  Accept        = "application/vnd.github+json"
}

function Api($method, $path, $body) {
  $params = @{ Method = $method; Uri = "https://api.github.com/repos/$Repo$path"; Headers = $headers }
  if ($null -ne $body) {
    $json = $body | ConvertTo-Json -Depth 20 -Compress
    $params.Body = [System.Text.Encoding]::UTF8.GetBytes($json)
    $params.ContentType = "application/json; charset=utf-8"
  }
  return Invoke-RestMethod @params
}

# 1) 空仓库不能创建 blob，先用 README 建出 main 分支
$readmeBytes = [System.IO.File]::ReadAllBytes((Join-Path $Dir "README.md"))
try {
  $init = Api "Put" "/contents/README.md" @{ message = "docs: seed readme"; content = [Convert]::ToBase64String($readmeBytes); branch = "main" }
  Write-Output "init commit $($init.commit.sha)"
} catch {
  Write-Output "init skipped: $($_.Exception.Message)"
}
$ref = Api "Get" "/git/ref/heads/main" $null
$baseCommit = $ref.object.sha
$base = Api "Get" "/git/commits/$baseCommit" $null

# 2) 其余文件逐个建 blob，再一次提交
$entries = @()
$files = Get-ChildItem $Dir -Recurse -File | Where-Object {
  $_.FullName -notmatch "\\\.git\\" -and $_.Extension -ne ".tgz" -and $_.Name -ne "README.md"
}
foreach ($file in $files) {
  $rel = $file.FullName.Substring($Dir.Length + 1).Replace("\", "/")
  $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
  $blob = Api "Post" "/git/blobs" @{ content = [Convert]::ToBase64String($bytes); encoding = "base64" }
  $entries += @{ path = $rel; mode = "100644"; type = "blob"; sha = $blob.sha }
  Write-Output "blob  $rel"
}
$tree = Api "Post" "/git/trees" @{ base_tree = $base.tree.sha; tree = $entries }
$commit = Api "Post" "/git/commits" @{ message = "feat: per-call usage and cost panel for DSH"; tree = $tree.sha; parents = @($baseCommit) }
$null = Api "Patch" "/git/refs/heads/main" @{ sha = $commit.sha; force = $false }
Write-Output "commit $($commit.sha)"
Write-Output "done"

# Scrapes the Saskatchewan Highway Hotline from this computer and pushes
# docs/sk-roads.json to GitHub. Meant to be run by Windows Task Scheduler.
# The log of the most recent run is saved in scrape-log.txt (not uploaded).

Set-Location -LiteralPath $PSScriptRoot
Start-Transcript -Path (Join-Path $PSScriptRoot 'scrape-log.txt') | Out-Null
Write-Host "Started: $(Get-Date)"

# 1. Get the latest version of the repo (keeps any local changes safe)
git pull --rebase --autostash origin main
if ($LASTEXITCODE -ne 0) {
    Write-Host 'git pull failed. Nothing was scraped or pushed.'
    Stop-Transcript | Out-Null
    exit 1
}

# 2. Scrape the Hotline
node scrape-sk-roads.mjs
if ($LASTEXITCODE -ne 0) {
    Write-Host 'Scrape failed. Nothing was pushed.'
    Stop-Transcript | Out-Null
    exit 1
}

# 3. Push the result only if the data changed
git add docs/sk-roads.json
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) {
    Write-Host 'No changes to push.'
} else {
    git -c user.name="road-conditions-bot" -c user.email="actions@users.noreply.github.com" commit -m "Update SK road conditions"
    git push origin main
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'git push failed.'
        Stop-Transcript | Out-Null
        exit 1
    }
    Write-Host 'Pushed new road data.'
}

Write-Host "Finished: $(Get-Date)"
Stop-Transcript | Out-Null

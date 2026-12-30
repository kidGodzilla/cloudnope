#!/usr/bin/env bash
# Runs in your copy, with the new version in .new. Brings it in and keeps your settings.
set -euo pipefail
node .new/scripts/merge-config.mjs wrangler.jsonc .new/wrangler.jsonc
for item in src migrations scripts test docs package.json package-lock.json README.md LICENSE .gitignore .dev.vars.example; do
  rm -rf "$item"
  cp -R ".new/$item" "$item"
done
rm -rf .new
version=$(node -p "require('./package.json').version")
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -A
summary=${GITHUB_STEP_SUMMARY:-/dev/stdout}
if git diff --cached --quiet; then echo "Already up to date." >> "$summary"; exit 0; fi
git commit -qm "Update CloudNope to $version"
git push -q
echo "Updated to $version. Cloudflare is deploying it now." >> "$summary"

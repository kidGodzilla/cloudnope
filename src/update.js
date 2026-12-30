// The Deploy button leaves workflow files out of the copy it makes, so the dashboard offers to add this one.
// Adding it runs the first update. Keep it short, because it travels in a link.
export const WORKFLOW = `name: Update CloudNope
on:
  workflow_dispatch:
  push:
    paths: [.github/workflows/update.yml]
permissions:
  contents: write
jobs:
  update:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          git clone -q --depth 1 https://github.com/kidGodzilla/cloudnope .new
          bash .new/scripts/update.sh
`

// Links into this install's own GitHub copy, or null when it has none.
export function updateLinks({ REPO = '', BRANCH = 'main' }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(REPO) || !/^[\w./-]+$/.test(BRANCH)) return null
  const repo = `https://github.com/${REPO}`
  return {
    run: `${repo}/actions/workflows/update.yml`,
    add: `${repo}/new/${BRANCH}?filename=${encodeURIComponent('.github/workflows/update.yml')}&value=${encodeURIComponent(WORKFLOW)}`,
  }
}

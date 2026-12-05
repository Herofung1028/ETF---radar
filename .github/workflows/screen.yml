name: 收息 ETF 篩選

on:
  workflow_dispatch:
  schedule:
    - cron: '17 1 2 * *'   # 每月 2 日香港時間早上 9:17

jobs:
  screen:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: 自測計算
        run: node screen.mjs --selftest
      - name: 用真實數據篩選
        run: node screen.mjs
      - name: 在頁面顯示報告
        run: cat report.md >> "$GITHUB_STEP_SUMMARY"
      - name: 上傳報告
        uses: actions/upload-artifact@v4
        with:
          name: etf-report
          path: |
            report.md
            data/report.json

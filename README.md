# dsh-token-cost-usage

Per-call usage panel for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): one bar per model call, a separate cost chart, and a hover card that tells you what that call actually did.

DSH 的逐次调用用量面板：每次模型调用一根柱，费用单独一条图，悬停能看到那一次调用到底做了什么。

> 仓库名、npm 包名都是 `dsh-token-cost-usage`（原名 `dsh-usage-panel` / `dsh-call-usage` 已弃用）。作者暂时没有 npm 账号，所以先只发 GitHub Release，安装用下面的 tarball 链接。

![Per-call usage panel](docs/ThisSession.png)

## What you get / 你能看到什么

- **One bar per model call** — stacked context (cache miss / cache hit), reasoning, answer; a thin line on top is the input-context trend (drops = compaction).
  **每次调用一根柱**：未命中缓存的输入 / 命中的缓存 / 思考 / 回答四段堆叠；细折线是输入上下文趋势（突降通常是压缩/摘要）。
- **A separate cost chart** — money and tokens have different units, so cost gets its own band with a right-side dollar axis, priced by DeepSeek's official rate card including **peak / off-peak** (peak = 2× off-peak, Beijing time Mon–Fri 09:00–12:00 and 14:00–18:00).
  **费用单独一条带**：按官方价目表折算，支持高峰/空闲双价（高峰为空闲两倍，北京时间工作日 9–12、14–18 点）。
- **Effective usage strip** — cache-missed input + output: the only part billed at full price, usually ~1% of total tokens, so it gets its own band instead of a one-pixel line.
  **有效用量条带**：未命中输入 + 输出，真正按全价计费的部分（通常只占总量 1%），单独占一条带。
- **Robust scales (p99.5)** — all three bands use the same threshold rule, so a single extreme call does not flatten the other hundreds. Outliers are clipped at the top and marked with a small triangle, and the note says how many were clipped.
  **三条带都用 p99.5 阈值**：一根极端值不会把其余几百根压平；越界的柱子截断并标三角，图注写明截断几根。

### Scopes / 三个视图

This session / today / this project. “Today” and “this project” merge calls across sessions, read from the persisted session logs; the merged session list is one click away.

本会话 / 今天 / 本项目。「今天」和「本项目」会跨会话合并调用，数据从落盘的会话日志里读；合并了哪些会话点一下就能看到。

![Today scope across sessions](docs/today.png)

![Project scope](docs/ThisProject.png)

### Budget and export / 预算与导出

Set a dollar budget per scope — the cost card shows a meter and turns red when exceeded (warning only, never blocks). Export per-call CSV (Excel-friendly, with BOM) or the current chart as a 2× PNG.

按视图各设一个美元上限，超了整张卡变红（只提醒，不拦截）；导出逐次明细 CSV（带 BOM，Excel 直接开）或当前视图 2× PNG。

### Hover card / 悬停卡片

Cost with its breakdown and price window, share / rank / running total, input split with hit rate and delta, output split, effective usage, window occupancy, model, and for aggregated views the session; below that the tool call trace or the user message and answer.

费用与分项、占比/排名/累计、输入拆分与命中率、输出拆分、有效用量、窗口占用、模型、会话；下面接着工具过程或用户消息与回答。

## Install / 安装

从 GitHub Release 装（当前可用，已验证）：

```bash
dsh plugin --profile web add https://github.com/L-aaaaaaa/dsh-token-cost-usage/releases/download/v0.2.1/dsh-token-cost-usage-0.2.1.tgz
```

或者在 DSH 里打开 **插件 / Plugins → 添加插件**，把上面那条 URL 粘进去。

装了本地目录做开发时也可以直接指向目录：

```bash
dsh plugin --profile web add ./dsh-token-cost-usage-0.2.1.tgz
```

> npm 版本待发布：等有 npm 账号后会发成 `dsh-token-cost-usage`，届时可以简写成 `dsh plugin --profile web add dsh-token-cost-usage`。安装来源不会影响功能，只影响升级方式。

## Configure pricing / 配置价目

`pricing.json` ships with DeepSeek `deepseek-flash` and `deepseek-v4-pro` at official CNY rates (per million tokens), with peak and off-peak entries:

```json
{
  "currency": "CNY",
  "usdPerCny": 0.139,
  "peak": { "windows": [["09:00", "12:00"], ["14:00", "18:00"]], "weekdaysOnly": true },
  "holidays": [],
  "models": {
    "deepseek-flash": {
      "peak":    { "input": 2, "cacheRead": 0.04, "cacheWrite": 2, "output": 8 },
      "offPeak": { "input": 1, "cacheRead": 0.02, "cacheWrite": 1, "output": 4 }
    }
  }
}
```

Add other vendors to the same file — the chart itself is model-agnostic (it reads the normalized `usage` fields). A model without a price entry hides the cost layer and shows `—` instead of pretending it is free. Vendors without peak pricing fill `peak` and `offPeak` with the same numbers; a single model can override the top-level `currency`.

其他厂商直接往 `models` 里加一条即可，图本身与厂商无关；没有价目的模型只会隐藏费用层并显示「—」，不会按 0 元计。没有峰谷价的厂商把 `peak`/`offPeak` 填成同一组数；单个模型可以用 `currency` 覆盖顶层货币。

## Limits / 已知边界

- DSH only. The panel reads `usage` records from session events; it never talks to a provider and makes no network requests.
- Cost is computed from tokens × the rates in `pricing.json`; it is an estimate, not a bill.
- "Today" merges sessions **created today** (the current one always included); cross-day sessions may be skipped.
- Aggregation is capped at 24 sessions / 4000 calls per view; the panel says when it truncated.
- Chinese public-holiday dates are not shipped; fill `holidays` with `["2027-01-01", …]` if peak pricing should skip them.

## License

MIT



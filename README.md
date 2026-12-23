<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-0969da?style=for-the-badge"></a>
  <a href="README.zh-CN.md"><img alt="简体中文" src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-6e7781?style=for-the-badge"></a>
</p>

# dsh-token-cost-usage

**Not a total. A trace.**

A per-call usage and cost panel for DeepSeek Harness. Every model request is one bar; clicking it opens the call's own story — what it read, what it reused, what it reasoned, what it answered, what tools it touched, and what it cost.

![Usage panel overview](docs/overview.png)

*Synthetic demo data: the usage view, session statistics, cache-recompute analysis and the tool-statistics entry.*

## Why not just a monthly total?

A total tells you *how much*. It does not tell you *why*. This panel makes each call a first-class object:

- **What it read** — input context, cache miss and cache hit are separate.
- **What it produced** — reasoning and answer are separate segments, not one output number.
- **What it cost** — every call gets its own cost, priced by the model's own rate card, with peak / off-peak support.
- **Why the cache missed** — when a call's cache hit is low, the panel compares consecutive requests and names the segment that changed: history append, cache expiry, model or model-parameter switch, permanent-tool change and more.
- **What happened around it** — user message, assistant answer, tool calls and tool results are kept with the call.

## Highlights

- **Cache misses now come with a reason** — below 95% hit rate the attribution engine compares request digests reconstructed from the DSH session log and names the changed segment. Cache expiry is only claimed when the cache is truly cold (expired gap and zero cached tokens); if anything hit, segment changes still have to explain the miss. Model changes include provider, model and model parameters; permanent-tool changes are tracked by the tools hash; same-turn switches are judged by the model that actually answered each round.
- **Unknown causes can be named** — if the rules cannot explain a miss, the detail window opens a manual-attribution editor and remembers the override for that session.
- **Consecutive requests are compared** — the same detail window shows a readable diff of the current request against the previous one, reconstructed from the session log.
- **Attribution is a rule file, not a commit** — threshold, expiry, archive ratio, append credibility and label text live in `cache-attribution-rules.json`; edit it and refresh the panel.
- **A fixed detail window** — click any bar; the panel stays put, can be dragged, hidden / shown, and remembers its last content. No more chasing a hover card.
- **Alt+wheel zooms width only** — the default wheel zooms both axes; hold **Alt** to keep the vertical window fixed and widen a long session horizontally (a Windows browser that reports Alt+wheel as horizontal scrolling is handled too).
- **Cards that do not jump** — global and selection summaries share one layout; selecting a range updates the second card in place.
- **Model runs are visible** — when the same view contains several models, continuous runs get model-name capsules, switches get dashed boundaries, and a model legend lists calls and cost.
- **Peak / off-peak belongs to the model** — only models with two rates get a peak background band; flat-price models stay fixed.
- **Live account balance** — the controls row shows the current DeepSeek account balance (signed-in account first, API key otherwise), with recharge and granted balances on hover; it is account-level data, not per-call billing.
- **Read-only tool statistics** — the tool card groups by call count and shows resident / essential markers, descriptions, invocation counts and result statistics; the usage plugin only reports tools, it does not load or unload them or change tool visibility.
- **Command evaluation** — shell calls are grouped by command pattern with run count, program count, failure rate, result tokens, repeated runs and the largest output, plus a notable-items callout; this evaluates operation cost without executing commands.
- **Compaction calls are on the bill** — context compaction / summary calls (`compaction/summary`) are model calls too; this panel counts them in the chart and cost, while dsh-context's chart does not include them.

## Tour

### 1. The panel at rest

One bar per model call. The bar is stacked from bottom to top: cache-missed input, cached input, reasoning, answer. The middle band is per-call cost and the bottom band is effective usage (missed input + output); all three bands share the x-axis and use p99.5 scales with clipped outliers marked by triangles. The controls above cover scope, budget, balance, cost unit and export.

### 2. Select a range

Drag across the cost or effective-usage band to mark a range. The second card updates in place with its own call count, cost total and average, share of the whole view, effective usage, input / cache / output split, peak / off-peak / fixed counts and the priciest call. The shaded range follows zoom and pan, and the PNG export names the selection.

![Range selection](docs/selection.png)

*Synthetic demo data: calls #2–#4 selected; the selection card, cost card and shaded range update together.*

### 3. Click any bar

The detail window is a fixed side panel. It shows cost and its breakdown, share / rank / running total, input split with hit rate and delta, output split, effective usage, context, model, and for aggregated views the session. Below that: the tool trace or the user message and answer.

![Fixed detail window](docs/detail-window.png)

*Synthetic demo data: the single-call side panel — usage split, cost, cache attribution, cache-recompute boundary and message content.*

### 4. When more than one model appears

Same view, different models: the chart groups continuous runs and labels them with model-name capsules. A dashed line marks each switch, and the model legend gives provider/model, call count and total cost. With a single model the chart stays clean.

### 5. Peak / off-peak pricing

The chart reads peak / off-peak metadata from the server. Models with two rates get background bands; fixed-price or unconfigured models do not get DeepSeek's time windows by mistake. Each call's cost is still calculated at its own timestamp.

### 6. Why the cache missed

When a call lands under 95% cache hit, the panel compares request digests reconstructed from the session log and attributes the drop. The rules are deliberately conservative: `cache-expired` is only used when the gap exceeds `expireMs` **and** cached tokens are zero; if anything hit, segment changes still have to explain the loss. `model-changed` compares provider, model and model parameters (temperature, top_p, maxTokens, reasoning effort and thinking settings); `tools-changed` watches the permanent tools hash, while temporary tools live in the message block. A same-turn model switch is judged by the model that actually answered each round. Unknown cases can be named in the detail window and the override is stored locally for that session. The summary bar groups calls by reason; clicking a reason highlights all matching bars, and clicking a call opens its details.

![Cache miss attribution](docs/attribution.png)

*Synthetic demo data: the cache attribution card lists the reason, the first change boundary and the actual cache hit.*

### 7. Naming an unknown cause

For a call that cannot be explained by the automatic rules, the detail window opens an editor. Saving a reason turns the call into a manual attribution; the panel reloads and shows the new label and summary count.

### 8. Comparing consecutive requests

With request archiving enabled, the detail window compares the current call with the selected earlier call using their **actually sent request snapshots**. It reports the first change across tools / system / messages, the share of tokens before that point, and compares it with the actual cache hit. The comparison opens in PyCharm's two-pane diff when available; a permanent built-in comparison entry is always offered, and when PyCharm is unavailable the built-in side-by-side page opens automatically. In DSH, a Markdown archive opens in the native right-side preview, where the preview's own open-with control can hand it to an external application; long documents do not have to go through Typora first. Other hosts fall back to the local application list or default application.

![Request diff summary](docs/context-diff.png)

*Synthetic demo data: cache-recompute boundary analysis and built-in comparison entry; the first change is at 90.5%.*

### 9. Scopes, budgets, balance and export

This session / today / this project; today and project merge calls from persisted session logs. The controls row queries the current DeepSeek account balance (signed-in account first, API key otherwise) and shows recharge and granted balances; it does not replace the per-call estimate. A budget belongs to the object it limits: a session budget is scoped to that session, while today and project budgets are shared across sessions. The cost card shows a meter and turns red when exceeded (never blocks). Budgets saved by older versions under a bare view name are migrated when that session/project is first opened. Export per-call CSV with BOM or the current chart as a 2× PNG.

![Today scope across sessions](docs/today.png)

*Example view: today's view merges calls from multiple sessions.*

The session view caches parsed calls and reuses per-call cache-miss analysis; after the first archive read, later page loads do not reread the whole history for attribution. Full request archives remain available on demand from the detail window.

![Project scope](docs/ThisProject.png)

*Example view: the same calls viewed through the project scope.*

### 10. Tool statistics and grouping

The tool card only reports and groups invocation statistics: calls sorted by count, resident / essential markers, descriptions, invocation counts and result tokens. There are no “load / unload”, “remove from resident” or “add to resident” actions here; tool visibility belongs to the compression plugin or another plugin. The usage panel answers how much a tool was used and what it cost.

In the same area, when the current view contains shell calls, the plugin shows Command evaluation: run count, program count, failure rate, result tokens, repeated commands and the largest output, grouped by command pattern with notable-item callouts.

![Command evaluation](docs/command-evaluation.png)

*Synthetic demo data: command evaluation groups by program and highlights failures, repeated runs and the largest output.*

## Install

From GitHub Release:

```bash
dsh plugin --profile web add https://github.com/L-aaaaaaa/dsh-token-cost-usage/releases/download/v0.5.0/dsh-token-cost-usage-0.5.0.tgz
```

Or open **Plugins → Add plugin** in DSH and paste the same URL.

For local development:

```bash
dsh plugin --profile web add ./dsh-token-cost-usage-0.5.0.tgz
```

> npm version is not available yet; publish as `dsh-token-cost-usage` once the npm account is ready.

### Jardias role attribution

If you use the Jardias role integration, point `CHARACTER_ROOT` at Jardias's
`character_data` directory. Role cache attribution then reads the host runtime
files under `runtime/<character-root-name>/<role>/`; it is independent of the
Jardias application package.

## Configure pricing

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

Add other vendors to the same file — the chart itself is model-agnostic. A model without a price entry hides the cost layer and shows `—`; it is never silently treated as free. A flat price is written as a single `input / cacheRead / cacheWrite / output` entry or as identical `peak` / `offPeak` rates. A single model can override the top-level `currency`.

## Limits

- This release targets DSH. Under DSH, usage, cost and cache attribution still read only `usage` records from session events; only the controls-row balance query contacts DeepSeek (or reads Platform wallets through DSH's account service), and it does not read per-call provider bills.
- Cache miss attribution, request-diff summaries and manual overrides are session-scoped; the today / project aggregate views show usage and cost without attribution.
- Cost is computed from tokens × `pricing.json` rates; it is an estimate, not a bill.
- Balance is account-level data (live query, including recharge and granted balances), can be affected by other sessions, devices or outside apps, and is not this view's actual cost.
- "Today" merges sessions **created today** (the current one always included); cross-day sessions may be skipped.
- Aggregation is capped at 24 sessions / 4000 calls per view; the panel says when it was truncated.
- Chinese public-holiday dates are not shipped; fill `holidays` with `["2027-01-01", …]` if peak pricing should skip them.
- Tool statistics are read-only: the usage plugin does not load, unload or otherwise change tool visibility.

## License

MIT

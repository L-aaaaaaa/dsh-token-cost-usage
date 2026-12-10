/**
 * 用量统计（DSH 浏览器半边）。
 *
 * 同一份代码装进佳递叶思和 DSH：入口按钮注册在会话头部工具区，面板注册在
 * shell.overlay。数据来源由宿主决定——佳递叶思用 /api/characters/<角色>/calls；
 * 其它宿主没有该接口时给出明确空态，而不是静默失败。
 */
window.__ModuleLoader__.load({
  id: "@local/dsh-usage",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    let translate = (key) => key;

  // ---- 宿主适配 -------------------------------------------------------

  /** 佳递叶思的当前角色；其它宿主没有这个概念。 */
  function currentCharacter() {
    const state = window.Jardias && window.Jardias.state;
    return state && typeof state.current === "string" ? state.current : null;
  }

  function fetchJson(url) {
    return fetch(url, { cache: "no-store" }).then((response) => {
      if (!response.ok) throw new Error("HTTP " + response.status + "：" + url);
      return response.json();
    });
  }

  const DEFAULT_TEXT = {
    usageTitle: "用量",
    usageCalls: "调用次数",
    usageTotal: "智点合计",
    usageBillable: "有效用量",
    usageCache: "缓存命中",
    usageContext: "当前上下文",
    usageHint: "柱：每次调用的上下文 / 思考 / 回答；线：上下文变化趋势；悬停看单次调用的内容与费用。",
    noCharacter: "这个宿主没有角色上下文，用量图没有数据源。",
    noCalls: "这个角色还没有带用量的模型调用。",
  };

  function t(key) {
    const value = translate(key);
    if (typeof value === "string" && value.length > 0 && value !== key) return value;
    return DEFAULT_TEXT[key] || key;
  }

  // ---- 面板渲染（命令式，挂进 React 容器） ------------------------------

  function mountUsage(container) {
      let calls = [];
      let contextLimit = null;
      // 聚合视图（今天 / 本项目）要跨会话取数，DSH 才有；佳递叶思按角色取。
      let scope = "session";
      let scopeMeta = { sessions: [], truncated: false };
      // 佳递叶思按智点记账；DSH 只有 provider 返回的 token，按原值画。
      const UNIT = window.Jardias && window.Jardias.state ? "智点" : "token";
      const totalLabel = UNIT === "智点" ? t("usageTotal") : "token 合计";

      function clockOf(ms) {
        if (!ms) return "";
        const date = new Date(ms);
        const pad = (value) => String(value).padStart(2, "0");
        return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
      }

      /** DSH 等宿主：从宿主会话日志读每次调用的 token 用量。 */
      async function buildSessionCalls(sessionId, viewScope = "session") {
        const query = `session=${encodeURIComponent(sessionId ?? "")}&scope=${encodeURIComponent(viewScope)}`;
        const payload = await fetchJson(`/dsh-token-cost-usage/series?${query}`);
        if (!payload || payload.available !== true) {
          throw new Error((payload && payload.reason) || t("noCalls"));
        }
        scopeMeta = {
          sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
          truncated: payload.truncated === true,
          scope: String(payload.scope ?? viewScope),
        };
        const rows = Array.isArray(payload.calls) ? payload.calls : [];
        return rows.map((row, index) => {
          const cached = Math.max(0, Number(row.cached ?? 0));
          const context = Math.max(0, Number(row.input ?? 0)) + cached;
          const reasoning = Math.max(0, Number(row.reasoning ?? 0));
          const answer = Math.max(0, Number(row.output ?? 0) - reasoning);
          const total = context + reasoning + answer;
          const toolRound = Number(row.step ?? 1) > 1;
          return {
            index: index + 1,
            turn: Number(row.turn ?? 0) || index + 1,
            kind: toolRound ? "tool" : "chat",
            toolRound,
            time: clockOf(Number(row.time ?? 0)),
            context,
            cached,
            reasoning,
            answer,
            total,
            totalIcp: total,
            // 宿主会话日志没有金额时就是 0，悬停面板据此不显示费用行。
            costUsd: Number(row.costUsd ?? 0),
            costWindow: String(row.costWindow ?? ""),
            costParts: row.costParts && typeof row.costParts === "object" ? row.costParts : null,
            session: String(row.session ?? ""),
            provider: String(row.provider ?? ""),
            model: String(row.model ?? ""),
            at: Number(row.time ?? 0),
            auxiliary: context < 2000 && total < 2500,
            type: toolRound ? "工具续调" : "对话",
            event: "",
            userText: String(row.userText ?? ""),
            // 会话日志里 assistant 消息的 tool-call 块与后续 tool/result，
            // 服务端已经成对整理好；这里原样带进悬停面板。
            tools: Array.isArray(row.toolCalls) ? row.toolCalls.map((call) => call.name).filter(Boolean) : [],
            toolCalls: Array.isArray(row.toolCalls) ? row.toolCalls : [],
            toolResults: Array.isArray(row.toolResults) ? row.toolResults : [],
            assistantText: String(row.assistantText ?? ""),
          };
        });
      }

      function formatNumber(value) {
        if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
        if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
        return String(Math.round(value));
      }
      // 参考汇率：调用接口只给美元，人民币只是面板里的参考值，真实结算按供应商账单。
      const USD_CNY_RATE = 7.2;
      /** 去掉定点表示末尾多余的 0：`1.2000` → `1.2`。 */
      function trimZeros(text) {
        return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
      }
      /**
       * 金额文字：小额多留有效数字（0.000391），大额用定点表示；
       * 避免把参考人民币压成 `¥0.00`，也不要出现 `4e-7` 这种指数写法。
       */
      function amountText(value) {
        const abs = Math.abs(value);
        // 超过一角就按分显示；一角以下保留三位有效数字，避免把 $0.000391 抹成 $0.00。
        if (abs >= 0.1) return value.toFixed(2);
        if (abs >= 0.0001) return trimZeros(value.toPrecision(3));
        return trimZeros(value.toFixed(7));
      }
      /** `$0.000391（约 ¥0.00281）`：美元是接口返回值，括号里是参考人民币。 */
      function costText(costUsd) {
        const usd = Number(costUsd);
        if (!Number.isFinite(usd) || usd <= 0) return "";
        return `$${amountText(usd)}（约 ¥${amountText(usd * USD_CNY_RATE)}）`;
      }
      /** 有效用量 = 没命中缓存的输入 + 输出，也就是按全价计费、真正决定费用的那部分。 */
      function billableOf(call) {
        return Math.max(0, Number(call?.total ?? 0) - Number(call?.cached ?? 0));
      }
      /**
       * 三条带共用的稳健上界：p99.5，且不低于 2×均值。
       * 几百次调用里只让三四个真正的异常值出界；调用很少时别把刻度缩得太紧。
       * 三个图（token / 单次费用 / 有效用量）各自算一遍，规则完全一致。
       */
      function robustTopOf(values) {
        const list = values
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value) && value > 0)
          .sort((left, right) => left - right);
        if (list.length === 0) return 0;
        const mean = list.reduce((sum, value) => sum + value, 0) / list.length;
        const p995 = list[Math.min(list.length - 1, Math.floor(list.length * 0.995))];
        return Math.max(mean * 2, p995);
      }
      /** 费用面板的刻度：和另外两条带用同一套阈值算法，只是额外返回均值与截断根数。 */
      function costScaleOf(list) {
        const costs = list.map((call) => Math.max(0, Number(call.costUsd) || 0));
        const positive = costs.filter((cost) => cost > 0);
        if (positive.length === 0) return { mean: 0, domain: 0, clipped: 0 };
        const mean = positive.reduce((sum, cost) => sum + cost, 0) / positive.length;
        const domain = robustTopOf(costs);
        return { mean, domain, clipped: costs.filter((cost) => cost > domain).length };
      }
      function kpi(label, value, note, detail) {
        const card = document.createElement("div");
        card.className = "usage-kpi";
        const title = document.createElement("span");
        title.textContent = label;
        const number = document.createElement("strong");
        number.textContent = value;
        const hint = document.createElement("small");
        hint.textContent = note ?? "";
        // 卡片里放不下的说明，悬停整张卡能看到全文。
        card.title = [label, value, detail ?? note ?? ""].filter(Boolean).join(" · ");
        card.append(title, number, hint);
        return card;
      }
      function legendItem(color, label) {
        const item = document.createElement("span");
        const dot = document.createElement("i");
        dot.style.background = color;
        item.append(dot, document.createTextNode(label));
        return item;
      }
      async function buildCalls(name) {
        // 优先用每次请求一条的 call_events；旧角色没有事件时才回退到历史 usage。
        try {
          const [callsPayload, historyPayload, runtimePayload] = await Promise.all([
            fetchJson(`/api/characters/${encodeURIComponent(name)}/calls`),
            fetchJson(`/api/characters/${encodeURIComponent(name)}/history?limit=1000`).catch(() => ({ messages: [] })),
            fetchJson(`/api/characters/${encodeURIComponent(name)}/runtime`).catch(() => ({})),
          ]);
          contextLimit = Number(runtimePayload.runtime?.contextTokens ?? runtimePayload.contextTokens ?? 0) || null;
          const events = Array.isArray(callsPayload.calls) ? callsPayload.calls : [];
          if (events.length > 0) {
            // 事件埋点前产生的旧事件没有内容字段；按请求顺序从历史补 user/tool/reply。
            let currentUser = "";
            let pendingToolResults = [];
            const contexts = [];
            for (const message of historyPayload.messages ?? []) {
              if (message.role === "user") {
                currentUser = String(message.text ?? message.content ?? "");
                pendingToolResults = [];
                continue;
              }
              if (message.role === "tool") {
                pendingToolResults.push({
                  name: message.toolName ?? message.name ?? "",
                  text: String(message.text ?? message.content ?? ""),
                });
                continue;
              }
              if (message.role !== "assistant") continue;
              contexts.push({
                userText: currentUser,
                assistantText: String(message.text ?? message.content ?? ""),
                toolCalls: Array.isArray(message.toolCalls)
                  ? message.toolCalls.map((call) => ({ name: call.name ?? "", arguments: call.arguments ?? "{}" }))
                  : [],
                toolResults: pendingToolResults,
              });
              pendingToolResults = [];
            }
            let turn = 0;
            let lastTurn = null;
            return events.map((event, index) => {
              if (event.turnId !== lastTurn) {
                turn += 1;
                lastTurn = event.turnId;
              }
              const reasoning = Number(event.reasoningTokens ?? 0);
              const output = Number(event.outputTokens ?? 0);
              const answer = Math.max(0, output - reasoning);
              const context = Number(event.inputTokens ?? 0);
              const cached = Math.min(context, Number(event.cachedInputTokens ?? 0));
              const legacy = contexts[index];
              return {
                index: index + 1,
                turn,
                kind: event.kind === "tool" ? "tool" : "chat",
                toolRound: event.kind === "tool",
                time: event.at ?? "",
                context,
                cached,
                reasoning,
                answer,
                total: context + reasoning + answer,
                totalIcp: Number(event.totalIcp ?? 0),
                costUsd: Number(event.costUsd ?? 0),
                auxiliary: false,
                type: event.kind === "tool" ? "工具续调" : "对话",
                event: "",
                userText: event.userText || legacy?.userText || "",
                tools: Array.isArray(event.tools) ? event.tools : (legacy?.toolCalls ?? []).map((call) => call.name),
                toolCalls: Array.isArray(event.toolCalls) ? event.toolCalls : (legacy?.toolCalls ?? []),
                toolResults: Array.isArray(event.toolResults)
                  ? event.toolResults
                  : (legacy?.toolResults ?? []),
                assistantText: event.assistantText || legacy?.assistantText || "",
              };
            });
          }
        } catch {
          // 事件接口不可用时保持旧历史的兼容路径。
        }
        const payload = await fetchJson(`/api/characters/${encodeURIComponent(name)}/history?limit=1000`);
        const list = [];
        let lastTool = "";
        let turn = 0;
        let turnHasAssistant = false;
        let previous = null;
        for (const message of payload.messages ?? []) {
          if (message.role === "user") {
            turn += 1;
            turnHasAssistant = false;
            previous = null;
            continue;
          }
          if (message.role === "tool") {
            lastTool = message.toolName ?? "";
            continue;
          }
          if (message.role !== "assistant" || !message.usage) continue;
          const usage = message.usage;
          const rawInputTokens = Number(usage.inputTokens ?? 0);
          const rawCachedTokens = Math.min(rawInputTokens, Number(usage.cachedInputTokens ?? 0));
          const outputTokens = Number(usage.outputTokens ?? 0);
          const reasoningTokens = Number(usage.reasoningTokens ?? 0);
          const rawInputIcp = Number(usage.inputIcp ?? 0);
          const reasoningIcp = Number(usage.reasoningIcp ?? 0);
          const answerIcp = Number(usage.answerIcp ?? 0);
          const rawCostUsd = Number(usage.costUsd ?? 0);
          const toolRound = turnHasAssistant || lastTool.length > 0;
          // 历史里的工具续调 input 是累计值；同一回合内做差，得到本次真实上下文。
          const delta = toolRound && previous && rawInputTokens > previous.rawInputTokens
            ? {
                tokens: rawInputTokens - previous.rawInputTokens,
                cached: Math.max(0, rawCachedTokens - previous.rawCachedTokens),
                icp: Math.max(0, rawInputIcp - previous.rawInputIcp),
                cost: Math.max(0, rawCostUsd - previous.rawCostUsd),
              }
            : null;
          // 柱高用体积（token），费用只作为柱内文字；两者不能混成一个高度。
          const context = delta?.tokens ?? (rawInputTokens || rawInputIcp);
          const cached = delta
            ? Math.min(context, delta.cached)
            : rawInputTokens
              ? rawCachedTokens
              : Math.min(context, Number(usage.cachedInputIcp ?? 0));
          const reasoning = rawInputTokens ? reasoningTokens : reasoningIcp;
          const answer = rawInputTokens
            ? Math.max(0, outputTokens - reasoningTokens)
            : answerIcp;
          const total = context + reasoning + answer;
          const totalIcp = delta
            ? delta.icp + reasoningIcp + answerIcp
            : Number(usage.totalIcp ?? (rawInputIcp + reasoningIcp + answerIcp));
          const costUsd = delta ? delta.cost : rawCostUsd;
          const auxiliary = context < 2000 && total < 2500;
          const call = {
            index: list.length + 1,
            turn,
            kind: toolRound ? "tool" : "chat",
            toolRound,
            delta: delta !== null,
            time: message.time ?? "",
            context,
            cached,
            reasoning,
            answer,
            total,
            totalIcp,
            costUsd,
            auxiliary,
            type: auxiliary ? "唤醒" : toolRound ? "工具续调" : "对话",
            event: lastTool === "summarize_conversation"
              ? "摘要"
              : lastTool === "recall_topic"
                ? "回忆"
                : "",
            rawInputTokens,
            rawCachedTokens,
            rawInputIcp,
            rawCostUsd,
          };
          list.push(call);
          previous = call;
          turnHasAssistant = true;
          lastTool = "";
        }
        return list;
      }
      function layoutOf(list) {
        const items = [];
        let cursor = 0;
        let previousTurn = null;
        for (const call of list) {
          if (previousTurn !== null && call.turn !== previousTurn) cursor += 0.55;
          items.push({ call, start: cursor });
          cursor += 1;
          previousTurn = call.turn;
        }
        return { items, total: cursor };
      }
      // 画布尺寸与边距：渲染与悬停命中都用这一份，避免两处各写一遍后对不上。
      const CHART_WIDTH = 1200;
      const CHART_HEIGHT = 520;
      // 右边距留给费用面板的刻度字（$0.0032 这种），不然刻度会压到最后一根柱上。
      // 左边距要放下三块竖排的图名（「token 用量」「单次费用」「有效用量」）加上刻度字。
      const CHART_MARGIN = { left: 74, right: 64, top: 38, bottom: 40 };

      function renderChart(list, view) {
        const width = CHART_WIDTH;
        const height = CHART_HEIGHT;
        const margin = CHART_MARGIN;
        const plotWidth = width - margin.left - margin.right;
        // 三条带从上到下：token 柱 / 费用面板 / 有效用量条带，共用同一条横轴。
        const stripHeight = 48;
        const stripGap = 16;
        const costHeight = 86;
        const costGap = 16;
        const stripTop = height - margin.bottom - stripHeight;
        const costTop = stripTop - stripGap - costHeight;
        const plotBottom = costTop - costGap;
        const plotHeight = plotBottom - margin.top;
        const layout = layoutOf(list);
        const viewStart = view?.start ?? 0;
        const viewEnd = view?.end ?? layout.total;
        const unit = plotWidth / Math.max(0.001, viewEnd - viewStart);
        const barWidth = unit;
        const visibleItems = layout.items.filter((item) => item.start + 1 >= viewStart && item.start <= viewEnd);
        const totalOf = (call) => call.context + call.reasoning + call.answer;
        // 纵轴是独立的一段值域 [bottom, top]，缩放时和横轴一起动。
        const visibleMax = Math.max(1, ...visibleItems.map((item) => totalOf(item.call)));
        const domainTop = Math.max(1, view?.top ?? visibleMax);
        // token 柱也用同一套阈值：取 p99.5（且不低于 2×均值），真正的异常柱截断并标出来。
        const tokenTop = robustTopOf(list.map(totalOf));
        const tokenClipped = list.filter((call) => totalOf(call) > tokenTop).length;
        const domainBottom = view?.bottom ?? 0;
        const domainSpan = Math.max(1e-6, domainTop - domainBottom);
        const yOf = (value) => plotBottom - ((value - domainBottom) / domainSpan) * plotHeight;
        const heightOf = (value) => (value / domainSpan) * plotHeight;
        /** 金额单独占一个面板，刻度用同一套 p99.5 阈值；出界的柱子截断并标小三角。 */
        const costScale = costScaleOf(list);
        const { mean: costMean, domain: costDomain, clipped: clippedCount } = costScale;
        const allCost = Math.max(0, ...list.map((call) => Number(call.costUsd) || 0));
        const showCost = allCost > 0;
        const yOfCost = (cost) => costTop + costHeight - Math.min(1, cost / Math.max(costDomain, 1e-12)) * costHeight;
        // 「有效用量」= 没命中缓存的输入 + 输出，也就是真正按全价计费、跟费用最相关的那部分。
        // 它只占总量 1% 上下（缓存命中 99%），画在 token 轴上只有一条线，所以单独占底部一条带，
        // 同样按 p99.5 定刻度，和上方的柱共用同一条时间轴。
        const stripDomain = robustTopOf(list.map(billableOf));
        const stripClipped = list.filter((call) => billableOf(call) > stripDomain).length;
        const allBillable = Math.max(1, ...list.map(billableOf));
        const baseline = plotBottom;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
        svg.setAttribute("class", "usage-svg");
        const ns = "http://www.w3.org/2000/svg";
        const add = (name, attrs = {}) => {
          const node = document.createElementNS(ns, name);
          for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
          return node;
        };
        /** 左边一整列竖排的图名：三块图各一个，读起来像三个独立面板。 */
        const bandTitle = (text, centerY, color) => {
          const x = 14;
          const node = add("text", {
            x, y: centerY, fill: color, "font-size": 10, "text-anchor": "middle",
            "dominant-baseline": "middle", transform: `rotate(-90 ${x} ${centerY})`,
          });
          node.textContent = text;
          svg.append(node);
        };
        const clipId = "usage-plot-clip";
        const defs = add("defs");
        const clip = add("clipPath", { id: clipId });
        clip.append(add("rect", {
          // 顶部留出柱顶类型字的旋转空间，否则放大到最高柱时会被裁掉。
          x: margin.left, y: 0, width: plotWidth, height: plotBottom,
        }));
        defs.append(clip);
        const stripClipId = "usage-strip-clip";
        const stripClip = add("clipPath", { id: stripClipId });
        stripClip.append(add("rect", { x: margin.left, y: stripTop, width: plotWidth, height: stripHeight }));
        defs.append(stripClip);
        const costClipId = "usage-cost-clip";
        const costClip = add("clipPath", { id: costClipId });
        costClip.append(add("rect", { x: margin.left, y: costTop, width: plotWidth, height: costHeight }));
        defs.append(costClip);
        // 费用柱用橙色斜线纹理：实心蓝绿柱是 token，斜线橙柱是金额，颜色不混。
        const costPatternId = "usage-cost-hatch";
        const costPattern = add("pattern", {
          id: costPatternId, width: 6, height: 6,
          patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)",
        });
        costPattern.append(add("rect", { width: 6, height: 6, fill: "rgba(249, 115, 22, 0.14)" }));
        costPattern.append(add("line", {
          x1: 3, y1: 0, x2: 3, y2: 6,
          stroke: "var(--usage-cost, #f97316)", "stroke-width": 1.2,
        }));
        defs.append(costPattern);
        svg.append(defs);
        const plot = add("g", { "clip-path": `url(#${clipId})` });
        svg.append(plot);
        for (let step = 0; step <= 4; step += 1) {
          const value = domainBottom + (domainSpan * step) / 4;
          const y = yOf(value);
          svg.append(add("line", { x1: margin.left, y1: y, x2: width - margin.right, y2: y, stroke: "var(--border)" }));
          const label = add("text", { x: margin.left - 8, y: y + 4, fill: "var(--muted)", "font-size": 10, "text-anchor": "end" });
          label.textContent = formatNumber(value);
          svg.append(label);
        }
        let contextPath = "";
        for (const item of visibleItems) {
          const call = item.call;
          const x = margin.left + (item.start - viewStart) * unit;
          const contextHeight = heightOf(call.context);
          const cachedHeight = heightOf(call.cached);
          const reasoningHeight = heightOf(call.reasoning);
          const answerHeight = heightOf(call.answer);
          const group = add("g", {});
          group.setAttribute("data-call-index", String(call.index));
          group.append(add("rect", {
            x, y: yOf(call.context), width: barWidth, height: Math.max(0, contextHeight),
            fill: "var(--usage-context, #2563eb)",
            stroke: "var(--border-strong, #cbd5e1)",
            "stroke-width": 0.6,
          }));
          if (cachedHeight > 0) {
            group.append(add("rect", {
              x, y: yOf(call.cached), width: barWidth, height: Math.max(0, cachedHeight),
              fill: "var(--usage-cache, #bfdbfe)",
            }));
          }
          // 输入与输出之间留一条实底分隔线：浅蓝柱体只表示输入上下文，不含顶部输出。
          group.append(add("line", {
            x1: x, y1: yOf(call.context), x2: x + barWidth, y2: yOf(call.context),
            stroke: "var(--surface, #ffffff)", "stroke-width": 1.4,
          }));
          group.append(add("rect", {
            x, y: yOf(call.context + call.reasoning), width: barWidth, height: Math.max(0, reasoningHeight),
            fill: "var(--usage-reasoning, #a78bfa)",
          }));
          group.append(add("rect", {
            x, y: yOf(call.context + call.reasoning + call.answer), width: barWidth, height: Math.max(0, answerHeight),
            fill: "var(--usage-answer, #34d399)",
          }));
          plot.append(group);
          // 折线只表示输入的上下文长度，不包含本次思考/回答。
          const barTop = yOf(call.context + call.reasoning + call.answer);
          contextPath += `${contextPath ? " L" : "M"}${x + barWidth / 2} ${yOf(call.context)}`;
          // 柱内竖排的用量字同样要柱子够宽才画，否则会和邻柱的字叠在一起。
          if (barWidth >= 20 && call.total > 0) {
            const costLabel = add("text", {
              x: x + barWidth / 2,
              y: yOf((call.context + call.reasoning + call.answer) / 2),
              fill: "#ffffff",
              stroke: "rgba(15, 23, 42, 0.55)",
              "stroke-width": 1.4,
              "paint-order": "stroke",
              "font-size": 9,
              "text-anchor": "middle",
              "dominant-baseline": "middle",
              transform: `rotate(-90 ${x + barWidth / 2} ${yOf((call.context + call.reasoning + call.answer) / 2)})`,
            });
            costLabel.textContent = call.costUsd > 0
              ? `$${call.costUsd < 0.01 ? call.costUsd.toFixed(4) : call.costUsd.toFixed(3)}`
              : `${formatNumber(call.totalIcp)} ${UNIT}`;
            // 放进柱子自己的组里：悬停到柱内文字时也能命中这条调用。
            group.append(costLabel);
          }
          const labelX = x + barWidth / 2;
          const labelY = Math.max(margin.top + 4, barTop - 4);
          // 柱顶类型字是竖排的，横向只占一个字号的宽度。柱子太窄时文字会连成
          // 一片互相压住的黑/橙字（整段会话缩放到全局时尤其明显），所以窄柱
          // 改成柱顶一个小色块，只有工具续调需要这个标记。
          if (barWidth >= 12) {
            const typeLabel = add("text", {
              x: labelX,
              y: labelY,
              fill: call.kind === "tool"
                ? "var(--usage-event, #f97316)"
                : call.type === "唤醒"
                  ? "var(--usage-cache, #2563eb)"
                  : "var(--muted)",
              stroke: "var(--surface)",
              "stroke-width": 2,
              "paint-order": "stroke",
              "font-size": 9,
              "text-anchor": "start",
              transform: `rotate(-90 ${labelX} ${labelY})`,
            });
            typeLabel.textContent = call.type;
            group.append(typeLabel);
          } else if (call.kind === "tool") {
            group.append(add("rect", {
              x: labelX - Math.min(2.5, barWidth / 2),
              y: barTop - 3,
              width: Math.min(5, Math.max(1.5, barWidth)),
              height: 3,
              rx: 1,
              fill: "var(--usage-event, #f97316)",
              "pointer-events": "none",
            }));
          }
          if (call.event) {
            plot.append(add("line", {
              x1: x, y1: margin.top, x2: x, y2: baseline,
              stroke: "var(--usage-event, #f97316)", "stroke-width": 1, "stroke-dasharray": "4 4",
            }));
            const mark = add("text", {
              x: x + 3, y: margin.top + 11, fill: "var(--usage-event, #f97316)", "font-size": 10,
            });
            mark.textContent = call.event;
            plot.append(mark);
          }
          // 真正超出刻度的 token 柱：柱顶截断处加一个小三角，说明它比刻度还高。
          if (totalOf(call) > tokenTop) {
            const centerX = x + barWidth / 2;
            group.append(add("path", {
              d: `M${centerX - 3} ${margin.top + 7} L${centerX + 3} ${margin.top + 7} L${centerX} ${margin.top + 2} Z`,
              fill: "var(--text)",
              "pointer-events": "none",
            }));
          }
        }
        if (visibleItems.length > 1) {
          plot.append(add("path", {
            d: contextPath, fill: "none", stroke: "var(--text)", "stroke-width": 1.4,
            "stroke-linejoin": "round", "stroke-linecap": "round",
          }));
        }
        // token 轴的刻度说明（右上角空白处）：超出刻度的柱子已经截断并用三角标出。
        if (tokenClipped > 0) {
          const tokenNote = add("text", {
            x: width - margin.right - 4, y: margin.top + 11,
            fill: "var(--muted)", "font-size": 9, "text-anchor": "end",
          });
          tokenNote.textContent = `刻度 p99.5 ${formatNumber(tokenTop)} · 截断 ${tokenClipped} 根`;
          svg.append(tokenNote);
        }
        // 第一块：token 用量（左上角的竖排图名）。
        bandTitle(`${UNIT} 用量`, margin.top + plotHeight / 2, "var(--muted)");
        // 费用面板：单独一条带，刻度按 p99.5，超出的柱子截断并加小三角。
        if (showCost) {
          bandTitle("单次费用（$）", costTop + costHeight / 2, "var(--usage-cost, #f97316)");
          svg.append(add("rect", {
            x: margin.left, y: costTop, width: plotWidth, height: costHeight,
            fill: "var(--usage-strip-bg, rgba(15, 23, 42, 0.04))",
          }));
          for (let step = 0; step <= 2; step += 1) {
            const value = (costDomain * step) / 2;
            const y = yOfCost(value);
            svg.append(add("line", {
              x1: margin.left, y1: y, x2: width - margin.right, y2: y,
              stroke: step === 0 ? "var(--border-strong, #cbd5e1)" : "var(--border)",
              "stroke-width": step === 0 ? 1 : 0.8,
            }));
            const money = add("text", {
              x: width - margin.right + 10, y: y + 3, fill: "var(--usage-cost, #f97316)",
              "font-size": 10, "text-anchor": "start",
            });
            money.textContent = `$${amountText(value)}`;
            svg.append(money);
          }
          // 均值线：图注说「刻度按均值」，画出来才对得上。
          const meanY = yOfCost(costMean);
          svg.append(add("line", {
            x1: margin.left, y1: meanY, x2: width - margin.right, y2: meanY,
            stroke: "var(--usage-cost, #f97316)", "stroke-width": 1, "stroke-dasharray": "3 3", "stroke-opacity": 0.7,
          }));
          const meanLabel = add("text", {
            x: width - margin.right - 4, y: meanY - 3, fill: "var(--usage-cost, #f97316)",
            "font-size": 9, "text-anchor": "end",
          });
          meanLabel.textContent = `均值 $${amountText(costMean)}`;
          svg.append(meanLabel);
          const costBand = add("g", { "clip-path": `url(#${costClipId})` });
          for (const item of visibleItems) {
            const cost = Math.max(0, Number(item.call.costUsd) || 0);
            if (cost <= 0) continue;
            const costX = margin.left + (item.start - viewStart) * unit;
            const barHeight = Math.min(costHeight, (cost / costDomain) * costHeight);
            const group = add("g", {});
            group.setAttribute("data-call-index", String(item.call.index));
            group.append(add("rect", {
              x: costX,
              y: costTop + costHeight - barHeight,
              width: barWidth,
              height: Math.max(0.4, barHeight),
              fill: `url(#${costPatternId})`,
              "data-cost-bar": "1",
              "pointer-events": "none",
            }));
            // 超过刻度的柱子：顶端一个小三角，说明它比刻度还高；真实金额看悬停。
            if (cost > costDomain) {
              const centerX = costX + barWidth / 2;
              group.append(add("path", {
                d: `M${centerX - 3} ${costTop + 7} L${centerX + 3} ${costTop + 7} L${centerX} ${costTop + 2} Z`,
                fill: "var(--usage-cost, #f97316)",
                "pointer-events": "none",
              }));
            }
            costBand.append(group);
          }
          svg.append(costBand);
          // 刻度说明压在柱子之上：截断柱会顶到最上面，先画文字会被盖住。
          const panelNote = add("text", {
            x: margin.left + 4, y: costTop + 11, fill: "var(--muted)", "font-size": 9,
          });
          panelNote.textContent = `刻度 p99.5 $${amountText(costDomain)} · 均值 $${amountText(costMean)}${clippedCount > 0 ? ` · 截断 ${clippedCount} 根` : ""}`;
          svg.append(panelNote);
        }
        // 底部「有效用量」带：没命中缓存的输入 + 输出，刻度同样取 p99.5，
        // 和上方的 token 柱、费用面板共用同一条时间轴，三者各占一块互不遮挡。
        if (stripDomain > 1) {
          svg.append(add("rect", {
            x: margin.left, y: stripTop, width: plotWidth, height: stripHeight,
            fill: "var(--usage-strip-bg, rgba(15, 23, 42, 0.04))",
          }));
          const strip = add("g", { "clip-path": `url(#${stripClipId})` });
          for (const item of visibleItems) {
            const billable = billableOf(item.call);
            if (billable <= 0) continue;
            const stripX = margin.left + (item.start - viewStart) * unit;
            const stripBarHeight = Math.min(stripHeight, (billable / stripDomain) * stripHeight);
            strip.append(add("rect", {
              x: stripX,
              y: stripTop + stripHeight - stripBarHeight,
              width: barWidth,
              height: Math.max(0.6, stripBarHeight),
              fill: "var(--usage-billable, #0d9488)",
              "data-billable-bar": "1",
              "pointer-events": "none",
            }));
            // 超出刻度的柱子：顶端小三角（会被 clip 在带内，所以画在带的上沿）。
            if (billable > stripDomain) {
              const centerX = stripX + barWidth / 2;
              strip.append(add("path", {
                d: `M${centerX - 3} ${stripTop + 7} L${centerX + 3} ${stripTop + 7} L${centerX} ${stripTop + 2} Z`,
                fill: "var(--usage-billable, #0d9488)",
                "pointer-events": "none",
              }));
            }
          }
          svg.append(strip);
          svg.append(add("line", {
            x1: margin.left, y1: stripTop + stripHeight, x2: margin.left + plotWidth, y2: stripTop + stripHeight,
            stroke: "var(--border-strong, #cbd5e1)", "stroke-width": 1,
          }));
          bandTitle("有效用量", stripTop + stripHeight / 2, "var(--usage-billable, #0d9488)");
          const stripMax = add("text", {
            x: margin.left + 4, y: stripTop + 10, fill: "var(--muted)", "font-size": 9,
          });
          stripMax.textContent = `刻度 p99.5 ${formatNumber(stripDomain)}${stripClipped > 0 ? ` · 截断 ${stripClipped} 根` : ""}`;
          svg.append(stripMax);
        }
        const tickEvery = Math.max(1, Math.ceil(visibleItems.length / 12));
        for (let index = 0; index < visibleItems.length; index += tickEvery) {
          const item = visibleItems[index];
          const x = margin.left + (item.start - viewStart) * unit + barWidth / 2;
          if (x < margin.left || x > width - margin.right) continue;
          const label = add("text", {
            x, y: height - 20, fill: "var(--muted)", "font-size": 10, "text-anchor": "middle",
          });
          label.textContent = `#${item.call.index}`;
          svg.append(label);
        }
        const axis = add("text", { x: margin.left, y: height - 4, fill: "var(--muted)", "font-size": 10 });
        axis.textContent = `调用序号（每根柱 = 一次模型调用；柱高 = ${UNIT}体积${showCost ? "；中间那条带 = 单次费用（$）" : ""}）· 三条带刻度都取 p99.5，越界的截断并标三角`;
        svg.append(axis);
        return svg;
      }
      /** 三种视图的人话名字；导出文件名也用它。 */
      const SCOPE_TEXT = { session: "本会话", today: "今天", project: "本项目" };
      const STORAGE_PREFIX = "dsh-usage";

      function readStorage(key) {
        try {
          return window.localStorage?.getItem(key) ?? null;
        } catch {
          return null;
        }
      }

      function writeStorage(key, value) {
        try {
          if (value === null) window.localStorage?.removeItem(key);
          else window.localStorage?.setItem(key, value);
        } catch {
          // 隐私模式下写不进去，只是记不住选择，不影响统计。
        }
      }

      /** 预算按视图分别记：本会话的预算和「今天」的预算不是一回事。 */
      function budgetOf(view) {
        const value = Number(readStorage(`${STORAGE_PREFIX}:budget:${view}`) ?? 0);
        return Number.isFinite(value) && value > 0 ? value : 0;
      }

      function setBudget(view, value) {
        writeStorage(`${STORAGE_PREFIX}:budget:${view}`, value > 0 ? String(value) : null);
      }

      /** 下载一个 Blob：两个宿主都是浏览器环境，用 a[download] 即可。 */
      function download(filename, blob) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      function csvCell(value) {
        const text = String(value ?? "").replace(/\r?\n/g, " ").replace(/"/g, '""');
        return `"${text}"`;
      }

      /** 逐次调用明细：一个调用一行，方便丢进表格里自己算。 */
      function exportCsv(rows, suffix) {
        const header = [
          "序号", "时间", "会话", "类型", "模型", "输入未命中", "缓存命中", "输出", "思考", "回答",
          "上下文合计", "有效用量", "费用USD", "人民币参考", "计价时段",
        ];
        const lines = [header.map(csvCell).join(",")];
        for (const call of rows) {
          const fresh = Math.max(0, call.context - call.cached);
          const billable = Math.max(0, call.total - call.cached);
          lines.push([
            call.index,
            call.time,
            call.session ? call.session.replace(/^session-/, "").slice(0, 8) : "",
            call.type,
            call.model || "",
            fresh,
            call.cached,
            call.answer + call.reasoning,
            call.reasoning,
            call.answer,
            call.total,
            billable,
            call.costUsd.toFixed(8),
            (call.costUsd * USD_CNY_RATE).toFixed(6),
            call.costWindow === "peak" ? "高峰" : call.costWindow === "offPeak" ? "空闲" : "",
          ].map(csvCell).join(","));
        }
        // BOM：Excel 直接双击打开不乱码。
        download(
          `用量-${SCOPE_TEXT[scope] ?? "会话"}-${suffix}.csv`,
          new Blob([`\ufeff${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" }),
        );
      }

      /**
       * 把当前视图的 SVG 画进 canvas 再导出 PNG。
       * SVG 里的颜色是 CSS 变量，序列化后变量会失效，所以把解析好的值写回一份 style。
       */
      function exportPng(svg, suffix) {
        const VAR_NAMES = [
          "--text", "--muted", "--border", "--usage-context", "--usage-cache", "--usage-reasoning",
          "--usage-answer", "--usage-billable", "--usage-event", "--usage-strip-bg",
        ];
        const computed = getComputedStyle(svg);
        const vars = VAR_NAMES
          .map((name) => `${name}:${(computed.getPropertyValue(name) || "").trim()}`)
          .filter((entry) => !entry.endsWith(":"))
          .join(";");
        const background = (computed.getPropertyValue("background-color") || "#fff").trim() || "#fff";
        const clone = svg.cloneNode(true);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(CHART_WIDTH));
        clone.setAttribute("height", String(CHART_HEIGHT));
        const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
        style.textContent = `svg{${vars}}`;
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("x", "0");
        rect.setAttribute("y", "0");
        rect.setAttribute("width", String(CHART_WIDTH));
        rect.setAttribute("height", String(CHART_HEIGHT));
        rect.setAttribute("fill", background);
        clone.insertBefore(style, clone.firstChild);
        clone.insertBefore(rect, style.nextSibling);
        const source = new XMLSerializer().serializeToString(clone);
        const image = new Image();
        const scale = 2;
        image.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = CHART_WIDTH * scale;
          canvas.height = CHART_HEIGHT * scale;
          const context = canvas.getContext("2d");
          if (!context) return;
          context.scale(scale, scale);
          context.drawImage(image, 0, 0, CHART_WIDTH, CHART_HEIGHT);
          canvas.toBlob((blob) => {
            if (blob) download(`用量-${SCOPE_TEXT[scope] ?? "会话"}-${suffix}.png`, blob);
          }, "image/png");
        };
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
      }

      async function load() {
        const name = currentCharacter();
        const sessionId = store.sessionId;
        if (!name && !sessionId) {
          container.textContent = "";
          const node = document.createElement("p");
          node.className = "stats";
          node.textContent = t("noCharacter");
          container.append(node);
          return;
        }
        const isDsh = !name;
        if (isDsh) {
          const saved = readStorage(`${STORAGE_PREFIX}:scope`);
          scope = saved === "today" || saved === "project" ? saved : "session";
        } else {
          scope = "session";
        }
        container.textContent = "";
        const body = document.createElement("div");
        body.className = "usage-body";
        container.append(body);

        // 视图切换 / 预算 / 导出：都放在 KPI 上面，先有操作再有数字。
        const controls = document.createElement("div");
        controls.className = "usage-controls";
        const reload = () => {
          void load();
        };
        if (isDsh) {
          const scopeBox = document.createElement("div");
          scopeBox.className = "usage-scopes";
          for (const [value, label, hint] of [
            ["session", "本会话", "只统计当前会话的模型调用"],
            ["today", "今天", "北京时间今天，跨所有会话"],
            ["project", "本项目", "当前会话所在工作目录下的所有会话"],
          ]) {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = `usage-scope${scope === value ? " active" : ""}`;
            chip.textContent = label;
            chip.title = hint;
            chip.addEventListener("click", () => {
              if (scope === value) return;
              scope = value;
              writeStorage(`${STORAGE_PREFIX}:scope`, value);
              reload();
            });
            scopeBox.append(chip);
          }
          controls.append(scopeBox);
        }
        const budgetWrap = document.createElement("label");
        budgetWrap.className = "usage-budget-input";
        budgetWrap.title = `${SCOPE_TEXT[scope]}的预算上限，只提醒不拦截`;
        const budgetLabel = document.createElement("span");
        budgetLabel.textContent = "预算 $";
        const budgetField = document.createElement("input");
        budgetField.type = "number";
        budgetField.min = "0";
        budgetField.step = "0.1";
        budgetField.placeholder = "不限";
        budgetField.value = budgetOf(scope) > 0 ? String(budgetOf(scope)) : "";
        budgetField.addEventListener("change", () => {
          const value = Number(budgetField.value);
          setBudget(scope, Number.isFinite(value) && value > 0 ? value : 0);
          reload();
        });
        budgetWrap.append(budgetLabel, budgetField);
        controls.append(budgetWrap);

        const exportBox = document.createElement("div");
        exportBox.className = "usage-exports";
        const csvButton = document.createElement("button");
        csvButton.type = "button";
        csvButton.className = "usage-export";
        csvButton.textContent = "导出 CSV";
        const pngButton = document.createElement("button");
        pngButton.type = "button";
        pngButton.className = "usage-export";
        pngButton.textContent = "导出 PNG";
        exportBox.append(csvButton, pngButton);
        controls.append(exportBox);
        body.append(controls);

        const loading = document.createElement("p");
        loading.className = "usage-loading";
        loading.textContent = scope === "session" ? "读取中…" : `读取${SCOPE_TEXT[scope]}的调用…`;
        body.append(loading);

        try {
          calls = name ? await buildCalls(name) : await buildSessionCalls(sessionId, scope);
        } catch (error) {
          loading.remove();
          const node = document.createElement("p");
          node.className = "stats";
          node.textContent = String(error);
          body.append(node);
          return;
        }
        loading.remove();
        if (calls.length === 0) {
          const empty = document.createElement("p");
          empty.className = "stats";
          empty.textContent = t("noCalls");
          body.append(empty);
          return;
        }
        const visible = calls;
        // 每个调用在本次视图里的排名与累计，悬停面板直接用。
        const byCost = [...visible].sort((left, right) => right.costUsd - left.costUsd);
        byCost.forEach((call, position) => {
          call.rankByCost = position + 1;
        });
        let running = 0;
        for (let index = 0; index < visible.length; index += 1) {
          const call = visible[index];
          running += call.costUsd;
          call.costUpTo = running;
          call.prevContext = index > 0 ? visible[index - 1].context : null;
        }
        const totalIcp = visible.reduce((sum, call) => sum + call.totalIcp, 0);
        const totalCost = visible.reduce((sum, call) => sum + call.costUsd, 0);
        const hasCost = visible.some((call) => Number(call.costUsd) > 0);
        // 有效 token：全价计费的输入 + 输出，费用基本由它决定。
        const billableTotal = visible.reduce((sum, call) => sum + Math.max(0, call.total - call.cached), 0);
        const tokenTotal = visible.reduce((sum, call) => sum + call.total, 0);
        const billableShare = tokenTotal > 0 ? (billableTotal / tokenTotal) * 100 : 0;
        const contextTotal = visible.reduce((sum, call) => sum + call.context, 0);
        const cachedTotal = visible.reduce((sum, call) => sum + call.cached, 0);
        const cacheRate = contextTotal > 0 ? Math.round((cachedTotal / contextTotal) * 100) : 0;
        const lastCall = visible[visible.length - 1];
        const lastRate = lastCall && lastCall.context > 0
          ? Math.round((lastCall.cached / lastCall.context) * 100)
          : 0;
        const peakCalls = visible.filter((call) => call.costWindow === "peak").length;
        const offPeakCalls = visible.filter((call) => call.costWindow === "offPeak").length;
        const budget = budgetOf(scope);
        const usedShare = budget > 0 ? (totalCost / budget) * 100 : 0;
        const overBudget = budget > 0 && totalCost > budget;
        // 费用面板的刻度基准：悬停里用同一套数，方便对照「这次是均值的几倍、有没有出界」。
        const costScale = costScaleOf(visible);
        const meanCost = costScale.mean;
        const cards = document.createElement("div");
        cards.className = "usage-kpis";
        // 费用卡带预算进度条：超了就整张卡变红。
        const costCard = kpi(
          "费用（$）",
          hasCost ? `$${totalCost.toFixed(4)}` : "—",
          hasCost ? `约 ¥${amountText(totalCost * USD_CNY_RATE)}` : "这个模型还没配价目",
          hasCost
            ? [
                `约 ¥${amountText(totalCost * USD_CNY_RATE)}`,
                budget > 0 ? `预算 $${amountText(budget)} · 已用 ${usedShare < 10 ? usedShare.toFixed(1) : usedShare.toFixed(0)}%` : "",
                `高峰 ${peakCalls} 次 · 空闲 ${offPeakCalls} 次`,
              ].filter(Boolean).join(" · ")
            : "这个模型还没配价目（pricing.json）",
        );
        if (overBudget) costCard.classList.add("over-budget");
        if (budget > 0) {
          const meter = document.createElement("div");
          meter.className = "usage-budget-meter";
          const fill = document.createElement("i");
          fill.style.width = `${Math.min(100, usedShare)}%`;
          fill.style.background = overBudget ? "var(--usage-over, #dc2626)" : "var(--usage-billable, #0d9488)";
          meter.append(fill);
          costCard.append(meter);
        }
        cards.append(
          kpi(
            t("usageCalls"),
            String(visible.length),
            peakCalls + offPeakCalls > 0 ? `高峰 ${peakCalls} · 空闲 ${offPeakCalls}` : "每次模型调用一根柱",
            `每次模型调用一根柱 · 高峰 ${peakCalls} 次 · 空闲 ${offPeakCalls} 次`,
          ),
          kpi(
            totalLabel,
            `${formatNumber(totalIcp)} ${UNIT}`,
            "柱内为单次用量",
          ),
          costCard,
          kpi(
            t("usageBillable"),
            `${formatNumber(billableTotal)} ${UNIT}`,
            `占总量 ${billableShare < 10 ? billableShare.toFixed(1) : billableShare.toFixed(0)}%`,
            `占总量 ${billableShare < 10 ? billableShare.toFixed(1) : billableShare.toFixed(0)}%（未命中缓存的输入 + 输出，真正按全价计费的部分）`,
          ),
          kpi(
            t("usageCache"),
            `${cacheRate}%`,
            `${formatNumber(cachedTotal)} / ${formatNumber(contextTotal)}`,
            `命中 ${formatNumber(cachedTotal)} / 输入合计 ${formatNumber(contextTotal)} ${UNIT} · 最近一次 ${lastRate}%`,
          ),
          kpi(
            t("usageContext"),
            `${formatNumber(lastCall?.context ?? 0)} ${UNIT}${lastCall && contextLimit ? `（${Math.min(100, Math.round((lastCall.context / contextLimit) * 100))}%）` : ""}`,
            contextLimit ? `${formatNumber(lastCall?.context ?? 0)} / ${formatNumber(contextLimit)}` : "最后一次调用",
            contextLimit ? `${formatNumber(lastCall?.context ?? 0)} / ${formatNumber(contextLimit)} ${UNIT}（当前视图最后一次调用的输入上下文）` : "当前视图最后一次调用的输入上下文",
          ),
        );
        // 聚合视图：告诉用户到底合并了哪些会话、有没有被截断。
        let scopeNote = null;
        if (scope !== "session") {
          // 默认只显示「已合并 N 个会话」，点开才列清单，不点不占地方。
          scopeNote = document.createElement("details");
          scopeNote.className = "usage-scope-meta";
          const summary = document.createElement("summary");
          summary.textContent = `已合并 ${scopeMeta.sessions.length} 个会话`;
          scopeNote.append(summary);
          const list = document.createElement("ul");
          for (const item of scopeMeta.sessions) {
            const entry = document.createElement("li");
            const shortId = String(item.id).replace(/^session-/, "").slice(0, 8);
            entry.textContent = `${item.label || "（无用户消息）"}（${shortId}）`;
            list.append(entry);
          }
          scopeNote.append(list);
          if (scopeMeta.truncated) {
            const truncated = document.createElement("p");
            truncated.className = "usage-scope-truncated";
            truncated.textContent = "调用过多，已截断到 4000 次。";
            scopeNote.append(truncated);
          }
        }
        const chartWrap = document.createElement("div");
        chartWrap.className = "usage-chart";
        const tooltip = document.createElement("div");
        tooltip.className = "usage-tooltip";
        tooltip.hidden = true;
        container.append(tooltip);
        const layout = layoutOf(visible);
        const totals = visible.map((call) => call.context + call.reasoning + call.answer);
        const maxAll = Math.max(1, ...totals);
        // 默认纵向窗口用稳健上界（p99.5）：一根极端值不会把其余柱子压平；
        // 想看到那根极端值，缩小到 maxAll 即可（滚轮往外滚或双击后再缩小）。
        const chartTop = Math.max(1, robustTopOf(totals) || maxAll);
        const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
        let viewStart = 0;
        let viewEnd = layout.total;
        let viewBottom = 0;
        let viewTop = chartTop;
        let animationFrame = null;
        const draw = () => {
          tooltip.hidden = true;
          chartWrap.textContent = "";
          chartWrap.append(renderChart(visible, { start: viewStart, end: viewEnd, bottom: viewBottom, top: viewTop }));
        };
        let pendingFrame = null;
        /** 一帧里可能来好几个滚轮事件，合并成最多每帧重画一次。 */
        const scheduleDraw = () => {
          if (pendingFrame !== null) return;
          pendingFrame = requestAnimationFrame(() => {
            pendingFrame = null;
            draw();
          });
        };
        /** 四个值（x 起止、y 下上）一起缓动，缩放和平移都是连续的。 */
        const animateTo = (target) => {
          if (animationFrame !== null) cancelAnimationFrame(animationFrame);
          const from = { start: viewStart, end: viewEnd, bottom: viewBottom, top: viewTop };
          const startedAt = performance.now();
          const step = (now) => {
            const t = Math.min(1, (now - startedAt) / 160);
            const eased = 1 - (1 - t) ** 3;
            viewStart = from.start + (target.start - from.start) * eased;
            viewEnd = from.end + (target.end - from.end) * eased;
            viewBottom = from.bottom + (target.bottom - from.bottom) * eased;
            viewTop = from.top + (target.top - from.top) * eased;
            draw();
            if (t < 1) animationFrame = requestAnimationFrame(step);
            else animationFrame = null;
          };
          animationFrame = requestAnimationFrame(step);
        };
        draw();
        /**
         * 滚轮缩放：横轴以指针为中心；纵轴以柱子的基线为准——放大只压顶、缩小只拉底。
         * 以前纵轴也跟着指针缩放，放大时基线被抬进窗口，柱子从底部被切掉，看上去
         * 反而越放大越矮；每个事件又从动画中间值重算，快速滚动就会忽大忽小。
         */
        const zoom = (event) => {
          event.preventDefault();
          // 不同设备的 deltaY 单位不同（像素 / 行 / 页），先归一成像素。
          const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 240 : 1);
          if (!Number.isFinite(delta) || delta === 0) return;
          if (animationFrame !== null) {
            cancelAnimationFrame(animationFrame);
            animationFrame = null;
          }
          const rect = chartWrap.getBoundingClientRect();
          const fx = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
          const factor = Math.exp(delta * 0.0012);
          // 按住 Alt 只缩放横向：纵向窗口不动，适合把很长的一段会话拉开看某几次调用。
          const onlyX = event.altKey === true;
          // 横轴：指针下的调用序号缩放前后不动。
          const spanX = viewEnd - viewStart;
          const nextSpanX = clamp(spanX * factor, Math.min(4, layout.total), layout.total);
          const anchorX = viewStart + fx * spanX;
          const nextStart = clamp(anchorX - fx * nextSpanX, 0, Math.max(0, layout.total - nextSpanX));
          let nextBottom = viewBottom;
          let nextTop = viewTop;
          if (!onlyX) {
            // 纵轴：窗口下沿（通常是 0）不动，只改上沿。
            const spanY = Math.max(1e-6, viewTop - viewBottom);
            const nextSpanY = clamp(spanY * factor, 2, maxAll);
            nextBottom = viewBottom;
            nextTop = Math.min(maxAll, viewBottom + nextSpanY);
            if (factor > 1) {
              // 缩小：上沿不动，下沿往下放到 0；放到 0 就正好是全局视图。
              nextBottom = Math.max(0, viewTop - nextSpanY);
              nextTop = nextBottom + nextSpanY;
            }
          }
          viewStart = nextStart;
          viewEnd = nextStart + nextSpanX;
          viewBottom = nextBottom;
          viewTop = nextTop;
          scheduleDraw();
        };
        let dragging = false;
        let dragX = 0;
        let dragY = 0;
        let dragStart = 0;
        let dragBottom = 0;
        let dragTop = 0;
        chartWrap.addEventListener("wheel", zoom, { passive: false });
        chartWrap.addEventListener("pointerdown", (event) => {
          dragging = true;
          dragX = event.clientX;
          dragY = event.clientY;
          dragStart = viewStart;
          dragBottom = viewBottom;
          dragTop = viewTop;
          chartWrap.classList.add("dragging");
          // 拖动时不要选中柱上的文字，否则整片文字带上选中底色。
          window.getSelection?.()?.removeAllRanges?.();
          document.body.classList.add("dsh-usage-dragging");
          chartWrap.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        });
        const handleDrag = (event) => {
          if (!dragging) return;
          const rect = chartWrap.getBoundingClientRect();
          const span = viewEnd - viewStart;
          const shift = ((dragX - event.clientX) / Math.max(1, rect.width)) * span;
          const nextStart = clamp(dragStart + shift, 0, Math.max(0, layout.total - span));
          const spanY = dragTop - dragBottom;
          const shiftY = ((event.clientY - dragY) / Math.max(1, rect.height)) * spanY;
          let nextTop = dragTop + shiftY;
          let nextBottom = dragBottom + shiftY;
          if (nextBottom < 0) {
            nextTop -= nextBottom;
            nextBottom = 0;
          }
          viewStart = nextStart;
          viewEnd = nextStart + span;
          viewTop = nextTop;
          viewBottom = nextBottom;
          draw();
        };
        chartWrap.addEventListener("pointermove", handleDrag);
        chartWrap.addEventListener("mousemove", handleDrag);
        const stopDrag = () => {
          dragging = false;
          chartWrap.classList.remove("dragging");
          document.body.classList.remove("dsh-usage-dragging");
        };
        chartWrap.addEventListener("pointerup", stopDrag);
        chartWrap.addEventListener("pointercancel", stopDrag);
        /** 指针落在哪次调用上：先看柱子分组，再退化成按横坐标找列。 */
        const callAtPointer = (event) => {
          const group = event.target?.closest?.("g[data-call-index]");
          if (group) {
            const byGroup = calls.find((item) => String(item.index) === group.getAttribute("data-call-index"));
            if (byGroup) return byGroup;
          }
          // 柱内用量字、柱顶类型字以前是直接挂在绘图组下的，鼠标落在字上
          // 找不到柱子分组；按横坐标找列后，整列都能悬停。
          const svg = chartWrap.querySelector("svg");
          if (!svg || typeof svg.getScreenCTM !== "function") return null;
          const matrix = svg.getScreenCTM();
          if (!matrix) return null;
          let point;
          try {
            point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
          } catch {
            return null;
          }
          const left = CHART_MARGIN.left;
          const plotRight = CHART_WIDTH - CHART_MARGIN.right;
          if (point.x < left || point.x > plotRight) return null;
          if (point.y < 0 || point.y > CHART_HEIGHT) return null;
          const unit = (plotRight - left) / Math.max(0.001, viewEnd - viewStart);
          const position = viewStart + (point.x - left) / unit;
          const hit = layout.items.find((item) => position >= item.start && position <= item.start + 1);
          return hit ? hit.call : null;
        };
        const showHover = (event) => {
          if (dragging) {
            tooltip.hidden = true;
            return;
          }
          const call = callAtPointer(event);
          if (!call) {
            tooltip.hidden = true;
            return;
          }
          const userText = String(call.userText ?? "")
            // DSH 把宿主附加的提醒拼在用户消息前面，悬停面板里只看用户自己说的话。
            .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
            .replace(/^##\s*本次用户消息[\s\S]*?###\s*\[[^\]]+\]\s*user[^\n]*:\s*/, "")
            .replace(/^```\w*\s*/, "")
            .replace(/```\s*$/, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
          tooltip.textContent = "";
          const head = document.createElement("strong");
          const sessionShort = call.session ? call.session.replace(/^session-/, "").slice(0, 8) : "";
          head.textContent = `#${call.index} · ${call.type} · ${call.time}${sessionShort && scope !== "session" ? ` · 会话 ${sessionShort}` : ""}`;
          const section = (label, text) => {
            if (!text) return null;
            const box = document.createElement("div");
            box.className = "usage-tooltip-section";
            const title = document.createElement("span");
            title.textContent = label;
            const body = document.createElement("p");
            body.textContent = text;
            box.append(title, body);
            return box;
          };
          tooltip.append(head);

          // 明细用两列表格排：左边标签，右边数字，比一行行文字好扫。
          const rows = document.createElement("div");
          rows.className = "usage-tooltip-rows";
          const row = (label, value) => {
            if (!value) return;
            const key = document.createElement("span");
            key.textContent = label;
            const val = document.createElement("b");
            val.textContent = value;
            rows.append(key, val);
          };

          const fresh = Math.max(0, call.context - call.cached);
          const out = Math.max(0, call.reasoning + call.answer);
          const billable = billableOf(call);
          const windowText = call.costWindow === "peak"
            ? " · 高峰价 ×2"
            : call.costWindow === "offPeak"
              ? " · 空闲价"
              : "";
          row("费用", call.costUsd > 0 ? `${costText(call.costUsd)}${windowText}` : "");
          if (call.costParts) {
            const detail = [
              call.costParts.input > 0 ? `输入 $${amountText(call.costParts.input)}` : "",
              call.costParts.cacheRead > 0 ? `缓存 $${amountText(call.costParts.cacheRead)}` : "",
              call.costParts.cacheWrite > 0 ? `缓存写 $${amountText(call.costParts.cacheWrite)}` : "",
              call.costParts.output > 0 ? `输出 $${amountText(call.costParts.output)}` : "",
            ].filter(Boolean).join(" · ");
            row("分项", detail);
          }
          if (call.costUsd > 0 && totalCost > 0) {
            const share = (call.costUsd / totalCost) * 100;
            row("占比", `占本次视图 ${share < 0.1 ? "<0.1" : share.toFixed(1)}% · 第 ${call.rankByCost ?? "-"} 贵 · 累计 $${amountText(call.costUpTo ?? call.costUsd)}`);
          }
          if (call.costUsd > 0 && meanCost > 0) {
            const ratio = call.costUsd / meanCost;
            row("对比均值", `均值 $${amountText(meanCost)} · 本次 ×${ratio < 10 ? ratio.toFixed(1) : Math.round(ratio)}${call.costUsd > costScale.domain ? " · 超出刻度（柱形截断）" : ""}`);
          }
          const deltaText = call.prevContext === null || call.prevContext === undefined
            ? ""
            : ` · 比上次 ${call.context >= call.prevContext ? "+" : "-"}${formatNumber(Math.abs(call.context - call.prevContext))}`;
          row(
            "输入",
            `${formatNumber(call.context)}（未命中 ${formatNumber(fresh)} · 缓存 ${formatNumber(call.cached)} · 命中 ${call.context > 0 ? Math.round((call.cached / call.context) * 100) : 0}%）${deltaText}`,
          );
          row("输出", call.reasoning > 0
            ? `${formatNumber(out)}（思考 ${formatNumber(call.reasoning)} + 回答 ${formatNumber(call.answer)}）`
            : formatNumber(out));
          if (billable > 0) {
            const share = call.total > 0 ? (billable / call.total) * 100 : 0;
            row("有效用量", `${formatNumber(billable)} ${UNIT}（未命中 ${formatNumber(fresh)} + 输出 ${formatNumber(out)}）· 占本次 ${share < 10 ? share.toFixed(1) : share.toFixed(0)}%`);
          }
          if (contextLimit && call.context > 0) {
            row("窗口占用", `${Math.min(100, (call.context / contextLimit) * 100).toFixed(1)}%（${formatNumber(contextLimit)}）`);
          }
          row("模型", call.model ? `${call.provider ? `${call.provider}/` : ""}${call.model}` : "");
          if (call.session && scope !== "session") {
            row("会话", `${sessionShort}${scopeMeta.sessions.find((item) => item.id === call.session)?.label ? ` · ${scopeMeta.sessions.find((item) => item.id === call.session).label}` : ""}`);
          }
          if (rows.childElementCount > 0) tooltip.append(rows);
          if (call.kind === "tool") {
            const names = [...new Set([
              ...(call.toolResults ?? []).map((result) => result.name),
              ...(call.toolCalls ?? []).map((tool) => tool.name),
              ...(call.tools ?? []),
            ].filter(Boolean))];
            const toolTitle = document.createElement("div");
            toolTitle.className = "usage-tooltip-tool";
            toolTitle.textContent = `工具：${names.length > 0 ? names.join("、") : "—"}`;
            tooltip.append(toolTitle);
            const processParts = [
              ...(call.toolCalls ?? []).map((tool) => {
                const args = String(tool.arguments ?? "");
                return `${tool.name}(${args.length > 100 ? `${args.slice(0, 100)}…` : args})`;
              }),
              ...(call.toolResults ?? []).map((result) => {
                const text = String(result.text ?? "").replace(/\s+/g, " ");
                return `${result.name}: ${text.length > 140 ? `${text.slice(0, 140)}…` : text}`;
              }),
            ];
            const processBox = section("过程", processParts.join("\n"));
            if (processBox) tooltip.append(processBox);
          } else {
            const user = section("用户", userText || "—");
            if (user) tooltip.append(user);
            const reply = String(call.assistantText ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
            const answer = reply.length > 0 ? section("回答", reply) : null;
            if (answer) tooltip.append(answer);
          }
          tooltip.hidden = false;
          const left = Math.min(window.innerWidth - 380, event.clientX + 14);
          const top = Math.min(window.innerHeight - 320, event.clientY + 14);
          tooltip.style.left = `${Math.max(8, left)}px`;
          tooltip.style.top = `${Math.max(8, top)}px`;
        };
        chartWrap.addEventListener("pointermove", showHover);
        chartWrap.addEventListener("mousemove", showHover);
        chartWrap.addEventListener("pointerleave", () => {
          tooltip.hidden = true;
        });
        chartWrap.addEventListener("dblclick", () => {
          animateTo({ start: 0, end: layout.total, bottom: 0, top: chartTop });
        });
        const legend = document.createElement("div");
        legend.className = "usage-legend";
        legend.append(
          legendItem("var(--usage-context, #2563eb)", `未命中缓存的输入（${UNIT}）`),
          legendItem("var(--usage-cache, #bfdbfe)", `命中的缓存（${UNIT}）`),
        );
        // 思考 token 要靠适配器从上游 usage 里映射出来；一条都没报时不留空图例。
        if (visible.some((call) => call.reasoning > 0)) {
          legend.append(legendItem("var(--usage-reasoning, #a78bfa)", `输出的思考（${UNIT}）`));
        }
        legend.append(legendItem("var(--usage-answer, #34d399)", `输出的回答（${UNIT}）`));
        legend.append(legendItem("var(--usage-billable, #0d9488)", "有效用量（未命中输入 + 输出，底部条带）"));
        if (hasCost) {
          legend.append(legendItem(
            "repeating-linear-gradient(45deg, #f97316 0 2px, rgba(249, 115, 22, 0.14) 2px 4px)",
            "单次费用（独立面板，刻度 p99.5，出界的截断）",
          ));
        }
        if (visible.some((call) => call.kind === "tool")) {
          legend.append(legendItem("var(--usage-event, #f97316)", "工具续调（柱顶标记）"));
        }
        legend.append(legendItem("var(--text)", `上下文变化趋势（${UNIT}）`));
        // 说明文字很长，默认折叠起来；展开后按条目分点，别堆成一整段灰字。
        const hintBox = document.createElement("details");
        hintBox.className = "usage-hint-box";
        const hintSummary = document.createElement("summary");
        hintSummary.textContent = "图表阅读提示";
        hintBox.append(hintSummary);
        const hintList = document.createElement("dl");
        hintList.className = "usage-hint-list";
        const hintItem = (term, text) => {
          const dt = document.createElement("dt");
          dt.textContent = term;
          const dd = document.createElement("dd");
          dd.textContent = text;
          hintList.append(dt, dd);
        };
        const trendLine = `细折线 = 输入的上下文长度变化（不含本次输出），突降处通常是压缩 / 摘要；同一回合的柱子紧挨，回合之间留间隔。`;
        hintItem("柱高", `每次模型请求一根柱，高度是 ${UNIT} 体积（左轴）：未命中缓存的输入 / 命中的缓存 / 思考 / 回答四段堆叠。工具执行本身不单独成柱。纵轴默认只画到 p99.5（且不低于 2×均值），比刻度高的柱子截断并在柱顶标三角，想看到极端值就缩小到底。`);
        hintItem("柱顶小字", "调用类型（对话 / 工具续调 / 唤醒）；柱子太窄放不下时，工具续调改用柱顶橙色小色块。");
        hintItem("趋势线", trendLine);
        if (hasCost) {
          hintItem("费用面板", "中间那条带是单次调用的美元费用。费用是长尾分布，所以刻度取 p99.5（只让三四个特异值出界，且不低于 2×均值），均值处画一条虚线；出界的柱子在顶端截断并加小三角，真实金额看悬停。");
        } else {
          hintItem("费用面板", "当前模型在 pricing.json 里没有价目，所以只画 token、不显示费用；补上价格后这一层会自动出现。");
        }
        hintItem("有效用量", "底部青色条带 = 没命中缓存的输入 + 输出，也就是真正按全价计费的那部分。它只占总量百分之一左右，所以单独占一条带，刻度同样取 p99.5，越界的截断并标三角。");
        hintItem("交互", "滚轮缩放（按住 Alt 只缩放横向），拖动平移，双击复位；悬停看单次调用的明细与费用。");
        hintBox.append(hintList);
        // 导出：CSV 是逐次明细，PNG 是当前视图。
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
        csvButton.addEventListener("click", () => exportCsv(visible, stamp));
        pngButton.addEventListener("click", () => {
          const svg = chartWrap.querySelector("svg");
          if (svg) exportPng(svg, stamp);
        });
        // 会话清单放在控件下面：它是「这些数字从哪些会话来」的注解，放最底下会被面板高度截掉。
        if (scopeNote) body.append(scopeNote);
        body.append(cards, chartWrap, legend, hintBox);
        container.append(body);
      }

    return {
      load: () => load(container),
    };
  }

  // ---- React 组件 ------------------------------------------------------

  const listeners = new Set();
  const store = { open: false, sessionId: null };

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[dsh-usage] 通知失败", error);
      }
    }
  }

  function setOpen(value) {
    store.open = value;
    notify();
  }

  function useStore() {
    const [, force] = React.useState(0);
    React.useEffect(() => {
      const listener = () => force((value) => value + 1);
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, []);
    return store;
  }

  /**
   * 自带样式表：两个宿主的主题变量都认（DSH 的 --dsw-alias-*，佳递叶思的 --surface/--text），
   * 面板高度写死，内容多寡不会改变页面布局。
   */
  const STYLE_ID = "dsh-usage-style";
  const STYLES = `
.dsh-usage-button{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2,var(--border-strong,#cbd5e1));border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.6;cursor:pointer}
.dsh-usage-button:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(15,23,42,.45);pointer-events:auto}
.dsh-usage-card{display:flex;flex-direction:column;width:min(1180px,96vw);height:min(880px,94vh);overflow:hidden;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:14px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 24px 60px rgba(15,23,42,.28)}
.dsh-usage-head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0))}
.dsh-usage-head h2{margin:0;font-size:16px;font-weight:600}
.dsh-usage-close{border:none;background:transparent;color:inherit;font-size:20px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:6px}
.dsh-usage-close:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 16px 16px}
.dsh-usage-card .usage-body{display:flex;flex-direction:column;gap:10px}
.dsh-usage-card .usage-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.dsh-usage-card .usage-kpi{display:flex;flex-direction:column;gap:2px;min-height:64px;padding:8px 10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:10px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-card .usage-kpi span,.dsh-usage-card .usage-kpi small{overflow:hidden;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-kpi strong{overflow:hidden;font-size:16px;font-weight:600;white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.dsh-usage-card .usage-scopes{display:inline-flex;padding:2px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-scope{padding:2px 10px;border:none;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.7;cursor:pointer}
.dsh-usage-card .usage-scope.active{background:var(--dsw-alias-bg-overlay,var(--surface,#fff));box-shadow:0 1px 2px rgba(15,23,42,.12);font-weight:600}
.dsh-usage-card .usage-scope:hover{color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-budget-input{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-budget-input input{width:78px;padding:2px 6px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));color:inherit;font:inherit;font-size:12px}
.dsh-usage-card .usage-budget-meter{height:4px;margin-top:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#e2e8f0));overflow:hidden}
.dsh-usage-card .usage-budget-meter i{display:block;height:100%;border-radius:999px;background:var(--usage-billable,#0d9488)}
.dsh-usage-card .usage-kpi.over-budget{border-color:var(--usage-over,#dc2626);background:rgba(220,38,38,.06)}
.dsh-usage-card .usage-kpi.over-budget strong{color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-exports{display:inline-flex;gap:6px;margin-left:auto}
.dsh-usage-card .usage-export{padding:2px 10px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.7;cursor:pointer}
.dsh-usage-card .usage-export:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-loading{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-scope-meta{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-scope-meta summary{display:inline-flex;align-items:center;gap:6px;list-style:none;cursor:pointer;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-scope-meta summary::-webkit-details-marker{display:none}
.dsh-usage-card .usage-scope-meta summary::before{content:"▸";font-size:10px}
.dsh-usage-card .usage-scope-meta[open] summary::before{content:"▾"}
.dsh-usage-card .usage-scope-meta summary:hover{text-decoration:underline}
.dsh-usage-card .usage-scope-meta ul{max-height:132px;margin:6px 0 0;padding:6px 12px 6px 26px;overflow:auto;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));line-height:1.7}
.dsh-usage-card .usage-scope-meta li{margin:0}
.dsh-usage-card .usage-scope-truncated{margin:4px 0 0;font-size:12px}
.dsh-usage-card .usage-chart{position:relative;height:auto;aspect-ratio:1200/520;min-height:280px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:10px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));cursor:default;touch-action:none;user-select:none;-webkit-user-select:none}
.dsh-usage-card .usage-chart.dragging{cursor:default}
.dsh-usage-card .usage-chart svg{display:block;width:100%;height:100%}
.dsh-usage-card .usage-chart svg text{user-select:none;-webkit-user-select:none}
.dsh-usage-card .usage-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-legend i{display:inline-block;width:10px;height:10px;margin-right:4px;border-radius:2px;vertical-align:middle}
.dsh-usage-card .usage-hint{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-hint-box summary{display:inline-flex;align-items:center;gap:6px;padding:2px 0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));list-style:none;cursor:pointer}
.dsh-usage-card .usage-hint-box summary::-webkit-details-marker{display:none}
.dsh-usage-card .usage-hint-box summary::before{content:"▸";font-size:10px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-hint-box[open] summary::before{content:"▾"}
.dsh-usage-card .usage-hint-box summary:hover{text-decoration:underline}
.dsh-usage-card .usage-hint-list{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 10px;margin:6px 0 0;padding:8px 12px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));font-size:12px;line-height:1.7}
.dsh-usage-card .usage-hint-list dt{font-weight:600;white-space:nowrap;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-hint-list dd{margin:0;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-tooltip{position:fixed;z-index:2147483001;max-width:380px;max-height:340px;overflow:auto;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 12px 30px rgba(15,23,42,.22);font-size:12px;pointer-events:none;user-select:none}
.dsh-usage-card .usage-tooltip[hidden]{display:none}
.dsh-usage-card .usage-tooltip strong{display:block;margin-bottom:4px}
.dsh-usage-card .usage-tooltip-cost{margin:2px 0 6px;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-tooltip-section span{display:block;font-weight:600}
.dsh-usage-card .usage-tooltip-section p{margin:2px 0 0;white-space:pre-wrap;word-break:break-word}
.dsh-usage-card .usage-tooltip-tool{margin-top:4px;font-weight:600}
.dsh-usage-card .usage-tooltip-rows{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;margin:2px 0 6px;font-variant-numeric:tabular-nums}
.dsh-usage-card .usage-tooltip-rows span{color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap}
.dsh-usage-card .usage-tooltip-rows b{font-weight:500;word-break:break-word}
.dsh-usage-card .stats{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
body.dsh-usage-dragging{user-select:none;-webkit-user-select:none;cursor:default}
`;

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return () => {};
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }

  function UsageButton(props) {
    const current = useStore();
    // 会话头部槽位会传 sessionId；宿主用会话维度取用量时需要它。
    React.useEffect(() => {
      const id = props && typeof props.sessionId === "string" ? props.sessionId : null;
      if (id !== store.sessionId) {
        store.sessionId = id;
        if (store.open) notify();
      }
    }, [props && props.sessionId]);
    return h(
      "button",
      {
        type: "button",
        id: "dsh-usage-toggle",
        className: "dsh-usage-button",
        title: t("usageTitle"),
        "aria-expanded": current.open ? "true" : "false",
        onClick: () => setOpen(!store.open),
      },
      t("usageTitle"),
    );
  }

  function UsagePanel() {
    const current = useStore();
    const bodyRef = React.useRef(null);
    React.useEffect(() => {
      if (!current.open || !bodyRef.current) return undefined;
      const instance = mountUsage(bodyRef.current);
      void instance.load();
      return () => {
        if (bodyRef.current) bodyRef.current.textContent = "";
      };
    }, [current.open, current.sessionId]);
    if (!current.open) return null;
    return h(
      "div",
      { className: "dsh-usage-backdrop", onClick: (event) => {
        if (event.target === event.currentTarget) setOpen(false);
      } },
      h(
        "section",
        { className: "dsh-usage-card", role: "dialog", "aria-label": t("usageTitle") },
        h(
          "header",
          { className: "dsh-usage-head" },
          h("h2", null, t("usageTitle")),
          h("button", { type: "button", className: "dsh-usage-close", "aria-label": "关闭", onClick: () => setOpen(false) }, "×"),
        ),
        h("div", { ref: bodyRef, className: "dsh-usage-body" }),
      ),
    );
  }

  return {
    inject: ["slots"],
    apply(ctx) {
      try {
        translate = typeof ctx.locale?.bind === "function" ? ctx.locale.bind("jardiasUsage") : (key) => key;
      } catch (error) {
        translate = (key) => key;
      }
      ctx.effect(() => ensureStyles());
      ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
        name: "conversation.session.header.utilities",
        id: "dsh-usage-toggle",
        order: 40,
      }, UsageButton));
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({
        name: "shell.overlay",
        id: "dsh-token-cost-usage",
        order: 40,
      }, UsagePanel));
    },
  };
  },
});





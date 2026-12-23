/**
 * 用量统计（DSH 浏览器半边）。
 *
 * 同一份代码装进佳递叶思和 DSH：入口按钮注册在会话头部工具区，面板注册在
 * shell.overlay。数据来源由宿主决定——佳递叶思用 /api/characters/<角色>/calls；
 * 其它宿主没有该接口时给出明确空态，而不是静默失败。
 */
window.__ModuleLoader__.load({
  id: "dsh-token-cost-usage",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    let translate = (key) => key;
    let openLocalFile = null;
    let listLocalApps = null;
    let openDshPreview = null;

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

  // ---- 峰谷时段 / 调用层 / 同层模型的纯函数 ----------------------------

  // 与 usage-pricing.js 的 DEFAULT_PEAK 一致；路由拿不到时用它兜底判峰谷。
  const DEFAULT_PEAK_META = {
    peak: { windows: [["09:00", "12:00"], ["14:00", "18:00"]], timeZone: "Asia/Shanghai", weekdaysOnly: true },
    holidays: [],
  };
  // 模型色条专用色板：避开 token 语义色（蓝 / 浅蓝 / 紫 / 绿 / 青 / 橙 / 红），
  // 并且模型色只出现在柱底色条与切换虚线 / 图例上，不与柱内堆叠段混用。
  const MODEL_COLORS = [
    "#db2777", "#ca8a04", "#7c3aed", "#0891b2",
    "#65a30d", "#be185d", "#4f46e5", "#a16207",
  ];
  const SEGMENT_COLORS = {
  system: "var(--usage-system, #D9BE9A)",
    tools: "var(--usage-tools, #D2F3E4)",
    history: "var(--usage-history, #FFF1B8)",
  thinking: "var(--usage-thinking, #D8B4FE)",
  answer: "var(--usage-answer, #BFE8A5)",
  };
  const SEGMENT_LABELS = {
    system: "系统提示词",
    tools: "工具定义",
    history: "历史",
    thinking: "输出思考",
    answer: "输出回答",
  };
  const SEGMENT_ORDER = ["system", "tools", "history", "thinking", "answer"];
  const segmentLabelOf = (segment) => segment?.instruction === true
    ? "压缩指令"
    : SEGMENT_LABELS[segment?.key] ?? String(segment?.key ?? "其他");
  const segmentColorOf = (segment) => SEGMENT_COLORS[segment?.key] ?? "#94a3b8";
  let pricingCache = null;

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function minutesOfClock(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? "").trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  /** 毫秒时间戳 → 北京时间的分钟 / 星期 / 日期键。 */
  function beijingMomentOfMs(ms) {
    const shifted = new Date(ms + 8 * 3_600_000);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth() + 1;
    const day = shifted.getUTCDate();
    return {
      minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
      weekday: shifted.getUTCDay(),
      dayKey: `${year}-${pad2(month)}-${pad2(day)}`,
    };
  }

  /**
   * 调用时间 → 北京时间绝对方位。数值按毫秒时间戳；不带时区的
   * `YYYY-MM-DD HH:mm[:ss]`（佳递叶思 calls 事件）按北京时间墙上时间读，
   * 避免浏览器所在时区把峰谷判错；带 Z / ±hh:mm 的再走 Date.parse。
   */
  function beijingMomentOfValue(value) {
    if (typeof value === "number" && Number.isFinite(value)) return beijingMomentOfMs(value);
    const text = String(value ?? "").trim();
    if (text.length === 0) return null;
    if (/^-?\d+$/.test(text)) return beijingMomentOfMs(Number(text));
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const parsed = Date.parse(text.includes("T") ? text : text.replace(" ", "T"));
      if (Number.isFinite(parsed)) return beijingMomentOfMs(parsed);
    }
    const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      return {
        minutes: Number(match[4]) * 60 + Number(match[5]),
        weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
        dayKey: `${year}-${pad2(month)}-${pad2(day)}`,
      };
    }
    const parsed = Date.parse(text.includes("T") ? text : text.replace(" ", "T"));
    if (Number.isFinite(parsed)) return beijingMomentOfMs(parsed);
    return null;
  }

  /** 与 usage-pricing.js 的 peakWindowOf 同一套规则（经典脚本无法 import）。 */
  function windowOfMoment(moment, meta) {
    if (!moment) return "";
    const peak = meta?.peak ?? {};
    const holidays = Array.isArray(meta?.holidays) ? meta.holidays : [];
    if (holidays.includes(moment.dayKey)) return "offPeak";
    if (peak.weekdaysOnly !== false && (moment.weekday === 0 || moment.weekday === 6)) return "offPeak";
    const windows = Array.isArray(peak.windows) ? peak.windows : [];
    for (const window of windows) {
      const start = minutesOfClock(window?.[0]);
      const end = minutesOfClock(window?.[1]);
      if (start === null || end === null) continue;
      if (moment.minutes >= start && moment.minutes < end) return "peak";
    }
    return "offPeak";
  }

  function peakWindowOfValue(value, meta) {
    return windowOfMoment(beijingMomentOfValue(value), meta && meta.peak ? meta : DEFAULT_PEAK_META);
  }

  /** 只接受服务端发来的峰谷元数据，缺字段时退回默认北京时间窗口。 */
  function normalizePricingPayload(payload) {
    const source = payload !== null && typeof payload === "object" ? payload : {};
    const peakSource = source.peak !== null && typeof source.peak === "object" ? source.peak : source;
    const windowsRaw = Array.isArray(peakSource.windows)
      ? peakSource.windows
      : Array.isArray(source.windows) ? source.windows : null;
    const windows = windowsRaw === null
      ? DEFAULT_PEAK_META.peak.windows.map((window) => [...window])
      : windowsRaw
        .filter((window) => Array.isArray(window) && window.length >= 2)
        .map((window) => [String(window[0]), String(window[1])]);
    return {
      modelWindows: Object.fromEntries(
        Object.entries(source.modelWindows && typeof source.modelWindows === "object" ? source.modelWindows : {})
          .filter(([, mode]) => mode === "peak" || mode === "fixed" || mode === "unknown")
          .map(([key, mode]) => [String(key), mode]),
      ),
      peak: {
        windows,
        timeZone: typeof peakSource.timeZone === "string" && peakSource.timeZone.trim().length > 0
          ? peakSource.timeZone
          : DEFAULT_PEAK_META.peak.timeZone,
        weekdaysOnly: peakSource.weekdaysOnly !== false,
      },
      holidays: Array.isArray(source.holidays)
        ? source.holidays.map(String)
        : Array.isArray(peakSource.holidays) ? peakSource.holidays.map(String) : [],
    };
  }

  function fallbackPricing() {
    return { available: false, ...normalizePricingPayload({}) };
  }

  /**
   * 峰谷元数据：成功拿到就缓存（同一页面里不重复请求）；失败不缓存，
   * 下次打开面板再试，本次用默认窗口判 costWindow 但不画背景带。
   */
  async function fetchPricingMeta() {
    if (pricingCache !== null) return pricingCache;
    try {
      const payload = await fetchJson("/dsh-token-cost-usage/pricing");
      if (!payload || payload.available !== true) return fallbackPricing();
      pricingCache = { available: true, ...normalizePricingPayload(payload) };
      return pricingCache;
    } catch {
      return fallbackPricing();
    }
  }

  /** 只接受余额接口返回的金额字符串；无效项丢弃，避免把坏数据当成 0 元。 */
  function normalizeBalancePayload(payload) {
    const source = payload !== null && typeof payload === "object" ? payload : {};
    if (source.available !== true) {
      return {
        available: false,
        reason: typeof source.reason === "string" && source.reason.length > 0 ? source.reason : "余额不可用",
      };
    }
    const amountOf = (value) => {
      if (typeof value !== "string" && typeof value !== "number") return null;
      const text = String(value).trim();
      return text.length > 0 && text.length <= 64 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)
        ? text
        : null;
    };
    const balances = (Array.isArray(source.balances) ? source.balances : [])
      .map((item) => {
        if (item === null || typeof item !== "object") return null;
        const currency = typeof item.currency === "string" ? item.currency.trim() : "";
        if (!/^[A-Z]{3}$/.test(currency)) return null;
        const total = amountOf(item.total);
        const toppedUp = amountOf(item.toppedUp);
        const granted = amountOf(item.granted);
        if (total === null && toppedUp === null && granted === null) return null;
        return { currency, total, toppedUp, granted };
      })
      .filter(Boolean);
    if (balances.length === 0) return { available: false, reason: "余额接口没有返回余额" };
    return {
      available: true,
      source: source.source === "api-key" ? "api-key" : "account",
      isAvailable: source.isAvailable !== false,
      fetchedAt: Number(source.fetchedAt) || 0,
      balances,
    };
  }

  async function fetchBalance() {
    try {
      const locale = typeof navigator !== "undefined" && typeof navigator.language === "string" && navigator.language.length > 0
        ? navigator.language
        : "zh-CN";
      const tzOffset = -new Date().getTimezoneOffset() * 60;
      const payload = await fetchJson(
        `/dsh-token-cost-usage/balance?locale=${encodeURIComponent(locale)}&tzOffset=${encodeURIComponent(String(tzOffset))}`,
      );
      return normalizeBalancePayload(payload);
    } catch {
      return { available: false, reason: "余额接口不可用" };
    }
  }

  function balanceTotalOf(balance) {
    if (balance.total !== null && balance.total !== undefined) return balance.total;
    const parts = [balance.toppedUp, balance.granted].filter((value) => value !== null && value !== undefined);
    if (parts.length === 0) return null;
    let total = 0;
    for (const value of parts) {
      const number = Number(value);
      if (!Number.isFinite(number)) return null;
      total += number;
    }
    return String(total);
  }

  function formatCurrencyAmount(currency, amount) {
    const number = Number(amount);
    if (!Number.isFinite(number)) return `${currency} ${amount ?? ""}`.trim();
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(number);
    } catch {
      return `${currency} ${number.toFixed(2)}`;
    }
  }

  function balanceTextOf(balance) {
    const total = balanceTotalOf(balance);
    return total === null ? "—" : formatCurrencyAmount(balance.currency, total);
  }

  function balanceDetailOf(balance, source) {
    const parts = [];
    if (balance.toppedUp !== null && balance.toppedUp !== undefined) {
      parts.push(`充值 ${formatCurrencyAmount(balance.currency, balance.toppedUp)}`);
    }
    if (balance.granted !== null && balance.granted !== undefined) {
      parts.push(`赠金 ${formatCurrencyAmount(balance.currency, balance.granted)}`);
    }
    parts.push(source === "api-key" ? "来源：DeepSeek API Key" : "来源：DeepSeek 账号");
    return parts.join(" · ");
  }

  /** 调用层：没有 lane 的旧事件按主意识处理；kind="instinct" 也算直觉层。 */
  function laneOfCall(call) {
    return call && (call.lane === "instinct" || call.kind === "instinct") ? "instinct" : "role";
  }

  function filterCallsByLane(list, lane) {
    const source = Array.isArray(list) ? list : [];
    return lane === "all" ? source : source.filter((call) => laneOfCall(call) === lane);
  }

  function normalizeCostWindow(value) {
    const text = String(value ?? "");
    return text === "peak" || text === "offPeak" || text === "fixed" || text === "unknown" ? text : "";
  }

  /** 某个模型是否按峰谷计价（peak）还是固定价（fixed）；未知返回空串。 */
  function modelWindowModeOf(call, meta) {
    const table = meta && meta.modelWindows && typeof meta.modelWindows === "object" ? meta.modelWindows : {};
    const provider = String(call?.provider ?? "").trim();
    const model = String(call?.model ?? "").trim();
    if (model) {
      const combined = provider ? `${provider}/${model}` : "";
      if (combined && Object.prototype.hasOwnProperty.call(table, combined)) return table[combined];
      if (Object.prototype.hasOwnProperty.call(table, model)) return table[model];
    }
    return "";
  }

  /**
   * 一次调用的计价时段：宿主给了就用宿主的；没给时只对真正按峰谷计价的模型
   * 按调用时刻补算，固定价模型返回 fixed，未配置模型的返回空（不硬套峰谷）。
   */
  function resolveCostWindowOf(call, fallbackAt, meta) {
    const given = normalizeCostWindow(call?.costWindow);
    if (given) return given;
    if (!meta || meta.available !== true) return "";
    const mode = modelWindowModeOf(call, meta);
    if (mode === "fixed") return "fixed";
    if (mode !== "peak") return "";
    const at = fallbackAt ?? call?.at ?? call?.time;
    if (at === undefined || at === null || at === "") return "";
    return peakWindowOfValue(at, meta);
  }

  function modelKeyOf(call) {
    const provider = String(call?.provider ?? "").trim();
    const model = String(call?.model ?? "").trim();
    if (model && provider) return `${provider}/${model}`;
    return model || provider || "未知模型";
  }

  function modelSummaryOf(list) {
    const byKey = new Map();
    for (const call of Array.isArray(list) ? list : []) {
      const key = modelKeyOf(call);
      let entry = byKey.get(key);
      if (!entry) {
        entry = { key, label: key, count: 0, cost: 0, first: Number(call.index ?? 0), color: "" };
        byKey.set(key, entry);
      }
      entry.count += 1;
      entry.cost += Math.max(0, Number(call.costUsd) || 0);
    }
    const entries = [...byKey.values()].sort((left, right) => left.first - right.first || left.key.localeCompare(right.key));
    entries.forEach((entry, index) => {
      entry.color = MODEL_COLORS[index % MODEL_COLORS.length];
    });
    return { entries, byKey, multi: entries.length > 1 };
  }

  function modelShortLabel(key) {
    const text = String(key ?? "");
    const tail = text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
    return tail.length > 18 ? `${tail.slice(0, 17)}…` : tail;
  }

  const DEFAULT_TEXT = {
    usageTitle: "用量",
    usageCalls: "调用次数",
    usageTotal: "token 合计",
    usageBillable: "有效用量",
    usageCache: "缓存命中",
    usageContext: "当前上下文",
    usageHint: "柱：每次调用的上下文 / 思考 / 回答；点击柱子看详情（固定悬浮窗，可拖动/开关）。",
    noCharacter: "这个宿主没有会话上下文，用量图没有数据源。",
    noCalls: "这个会话还没有带用量的模型调用。",
  };

  function t(key) {
    const value = translate(key);
    if (typeof value === "string" && value.length > 0 && value !== key) return value;
    return DEFAULT_TEXT[key] || key;
  }

  // ---- 面板渲染（命令式，挂进 React 容器） ------------------------------

  function mountUsage(container) {
      const viewMode = Boolean(container && container.classList && container.classList.contains("dsh-usage-view-body"));
      let calls = [];
      // 缓存归因（<95%）：服务端按 calls.jsonl 的 requestDigest 算好，这里只负责画。
      let cacheAttribution = null;
      let insights = null;
      let contextLimit = null;
      // 聚合视图（今天 / 本项目）要跨会话取数，DSH 才有；佳递叶思按角色取。
      let scope = "session";
      // 调用层：主意识（role）/ 直觉层（instinct）/ 全部，默认主意识。
      let laneView = "role";
      let scopeMeta = { sessions: [], truncated: false, projectCwd: "" };
      // 峰谷元数据（来自 /dsh-token-cost-usage/pricing）；拿不到时 available=false，
      // 仍用默认北京时间窗口判 costWindow，但不画背景带。
      let pricing = fallbackPricing();
      // 佳递叶思按智点记账；DSH 只有 provider 返回的 token，按原值画。
      const UNIT = window.Jardias && window.Jardias.state ? "智点" : "token";
      const totalLabel = UNIT === "智点" ? t("usageTotal") : "token 合计";
      let closeHintOverlay = () => {};
      let chartHoverTip = null;

      function clockOf(ms) {
        if (!ms) return "";
        const date = new Date(ms);
        const pad = (value) => String(value).padStart(2, "0");
        return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
      }

      function dateTimeText(ms) {
        const value = Number(ms);
        if (!Number.isFinite(value) || value <= 0) return "";
        const date = new Date(value);
        const pad = (part) => String(part).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clockOf(value)}`;
      }

      /** DSH 等宿主：从宿主会话日志读每次调用的 token 用量。 */
      /**
       * 佳递叶思的跨角色聚合：按角色逐个读 /calls，再按时间合并。
       * `today` 只看本地时区今天；`all` 看全部角色（封顶 4000 条）。
       */
      async function buildAggregateCalls(view, currentName) {
        // 聚合视图跨角色合并，id 不再唯一；标记只在「本角色」视图里画。
        cacheAttribution = null;
        const payload = await fetchJson("/api/characters").catch(() => ({ characters: [] }));
        const all = Array.isArray(payload.characters) ? payload.characters : [];
        const names = all
          .filter((item) => item && item.name && !item.archived)
          .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
          .map((item) => String(item.name))
          .slice(0, 24);
        if (currentName && !names.includes(currentName)) names.unshift(currentName);
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        const since = midnight.getTime();
        const rows = [];
        for (const name of names) {
          const calls = await fetchJson(`/api/characters/${encodeURIComponent(name)}/calls`).catch(() => ({ calls: [] }));
          for (const event of Array.isArray(calls.calls) ? calls.calls : []) {
            const at = Date.parse(String(event.at ?? "").replace(" ", "T"));
            if (view === "today" && Number.isFinite(at) && at < since) continue;
            rows.push({ event: { ...event, character: name }, at: Number.isFinite(at) ? at : 0 });
          }
        }
        rows.sort((left, right) => left.at - right.at);
        const limited = rows.slice(-4000);
        scopeMeta = {
          sessions: names
            .filter((name) => limited.some((row) => row.event.character === name))
            .map((name) => ({ id: name, label: name })),
          truncated: rows.length > limited.length,
          scope: view,
        };
        return limited.map((row, index) => mapCallRow(row.event, index, 0, null));
      }
      async function buildSessionCalls(sessionId, viewScope = "session") {
        const query = `session=${encodeURIComponent(sessionId ?? "")}&scope=${encodeURIComponent(viewScope)}`;
        const payload = await fetchJson(`/dsh-token-cost-usage/series?${query}`);
        if (!payload || payload.available !== true) {
          throw new Error((payload && payload.reason) || t("noCalls"));
        }
        cacheAttribution = payload.attribution && payload.attribution.available === true ? payload.attribution : null;
        insights = payload.insights && payload.insights.available === true ? payload.insights : null;
        scopeMeta = {
          sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
          truncated: payload.truncated === true,
          scope: String(payload.scope ?? viewScope),
          projectCwd: String(payload.projectCwd ?? ""),
        };
        const rows = Array.isArray(payload.calls) ? payload.calls : [];
        return rows.map((row, index) => {
          const cached = Math.max(0, Number(row.cached ?? 0));
          const context = Math.max(0, Number(row.input ?? 0)) + cached;
          const reasoning = Math.max(0, Number(row.reasoning ?? 0));
          const answer = Math.max(0, Number(row.output ?? 0) - reasoning);
          const total = context + reasoning + answer;
          const compaction = row.kind === "compaction";
          const lane = row.lane === "instinct" || row.kind === "instinct" ? "instinct" : "role";
          const toolRound = !compaction && lane === "role" && Number(row.step ?? 1) > 1;
          const at = Number(row.time ?? 0);
          // DSH 服务端通常自带 costWindow；万一没有，按模型自身的峰谷模式补算。
          const costWindow = resolveCostWindowOf(row, at, pricing);
          const turn = compaction
            ? (index > 0 ? Number(rows[index - 1]?.turn ?? 0) || index + 1 : index + 1)
            : Number(row.turn ?? 0) || index + 1;
          const segments = Array.isArray(row.segments)
            ? row.segments.map((segment) => ({
                key: String(segment?.key ?? "unknown"),
                tokens: Math.max(0, Number(segment?.tokens ?? 0)),
              })).filter((segment) => segment.tokens > 0)
            : null;
          return {
            index: index + 1,
            id: String(row.id ?? ""),
            cacheTag: row.cacheTag && typeof row.cacheTag === "object" ? row.cacheTag : null,
            turn,
            lane,
            kind: compaction ? "compaction" : lane === "instinct" ? "instinct" : toolRound ? "tool" : "chat",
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
            costWindow,
            costParts: row.costParts && typeof row.costParts === "object" ? row.costParts : null,
            session: String(row.session ?? ""),
            provider: String(row.provider ?? ""),
            model: String(row.model ?? ""),
            at,
            capability: String(row.capability ?? ""),
            purpose: String(row.purpose ?? ""),
            auxiliary: compaction || context < 2000 && total < 2500,
            type: compaction ? "压缩摘要" : lane === "instinct" ? "直觉" : toolRound ? "工具续调" : "对话",
            event: "",
            userText: String(row.userText ?? ""),
            // 会话日志里 assistant 消息的 tool-call 块与后续 tool/result，
            // 服务端已经成对整理好；这里原样带进悬停面板。
            tools: Array.isArray(row.toolCalls) ? row.toolCalls.map((call) => call.name).filter(Boolean) : [],
            toolCalls: Array.isArray(row.toolCalls) ? row.toolCalls : [],
            toolResults: Array.isArray(row.toolResults) ? row.toolResults : [],
            assistantText: String(row.assistantText ?? ""),
            segments: segments && segments.length > 0 ? segments : null,
          };
        });
      }

      function formatNumber(value) {
        if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
        if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
        return String(Math.round(value));
      }
      function formatDuration(ms) {
        const seconds = Math.max(0, Math.round(Number(ms) / 1000));
        if (seconds < 60) return `${seconds}s`;
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return `${minutes}m${seconds % 60}s`;
        return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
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
      /** 费用只返回纯数字，单位由标题里的费用单位模式声明。 */
      function costText(costUsd) {
        const usd = Number(costUsd);
        if (!Number.isFinite(usd) || usd <= 0) return "";
        return costDisplayText(usd);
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
      function legendItem(color, label) {
        const item = document.createElement("span");
        const dot = document.createElement("i");
        dot.style.background = color;
        item.append(dot, document.createTextNode(label));
        return item;
      }
      /** 缓存归因 chip 与柱子的对应键：命名原因 / 正常首轮 / 未知。 */
      function cacheTagKeyOf(call) {
        const tag = call && call.cacheTag;
        if (!tag) return null;
        if (typeof tag.label === "string" && tag.label.length > 0) return tag.label;
        return tag.normal === true ? "normal" : "unknown";
      }
      /** 佳递叶思的一次调用事件 → 图表用的一条记录（单角色与跨角色聚合共用）。 */
      function mapCallRow(event, index, turn, legacy) {
        const reasoning = Number(event.reasoningTokens ?? 0);
        const output = Number(event.outputTokens ?? 0);
        const answer = Math.max(0, output - reasoning);
        const context = Number(event.inputTokens ?? 0);
        const cached = Math.min(context, Number(event.cachedInputTokens ?? 0));
        // 没有 lane 的旧事件按主意识处理；kind="instinct" 同样是直觉层。
        const lane = event.lane === "instinct" || event.kind === "instinct" ? "instinct" : "role";
        const kind = lane === "instinct" ? "instinct" : event.kind === "tool" ? "tool" : "chat";
        // 佳递叶思的 calls 事件可能没带 costWindow：按模型峰谷模式与调用时刻补算。
        const costWindow = resolveCostWindowOf(event, event.at ?? event.time, pricing);
          return {
          index: index + 1,
          id: String(event.id ?? ""),
          cacheTag: null,
          turn,
          lane,
          kind,
          toolRound: kind === "tool",
          time: event.at ?? "",
          context,
          cached,
          reasoning,
          answer,
          total: context + reasoning + answer,
          totalIcp: Number(event.totalIcp ?? 0),
          costUsd: Number(event.costUsd ?? 0),
          costWindow,
          costParts: null,
          session: String(event.character ?? ""),
          provider: String(event.provider ?? ""),
          model: String(event.model ?? ""),
          at: event.at ?? event.time ?? "",
          capability: String(event.capability ?? ""),
          purpose: String(event.purpose ?? ""),
          auxiliary: false,
          type: lane === "instinct" ? "直觉" : kind === "tool" ? "工具续调" : "对话",
          event: "",
          userText: event.userText || legacy?.userText || "",
          tools: Array.isArray(event.tools) ? event.tools : (legacy?.toolCalls ?? []).map((call) => call.name),
          toolCalls: Array.isArray(event.toolCalls) ? event.toolCalls : (legacy?.toolCalls ?? []),
          toolResults: Array.isArray(event.toolResults) ? event.toolResults : (legacy?.toolResults ?? []),
          assistantText: event.assistantText || legacy?.assistantText || "",
        };
      }
      async function buildCalls(name) {
        // 优先用每次请求一条的 call_events；旧角色没有事件时才回退到历史 usage。
        try {
          const [callsPayload, historyPayload, runtimePayload] = await Promise.all([
            fetchJson(`/api/characters/${encodeURIComponent(name)}/calls`),
            fetchJson(`/api/characters/${encodeURIComponent(name)}/history?limit=1000`).catch(() => ({ messages: [] })),
            fetchJson(`/api/characters/${encodeURIComponent(name)}/runtime`).catch(() => ({})),
          ]);
          // 归因接口只读 calls.jsonl；拿不到就静默退回「不标记」，不影响用量图本身。
          const attribution = await fetchJson(`/dsh-token-cost-usage/cache-attribution?character=${encodeURIComponent(name)}`).catch(() => null);
          cacheAttribution = attribution && attribution.available === true ? attribution : null;
          const tagById = new Map();
          for (const tag of cacheAttribution?.low ?? []) {
            if (tag.kind !== "instinct") tagById.set(String(tag.id), tag);
          }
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
              const legacy = contexts[index];
              const row = mapCallRow(event, index, turn, legacy);
              // 直觉层没有请求摘要，不参与缓存归因，也不挂缓存标签。
              row.cacheTag = row.lane === "role" ? tagById.get(String(event.id ?? "")) ?? null : null;
              return row;
            });
          }
        } catch {
          // 事件接口不可用时保持旧历史的兼容路径。
        }
        cacheAttribution = null;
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
            lane: "role",
            kind: toolRound ? "tool" : "chat",
            toolRound,
            delta: delta !== null,
            time: message.time ?? "",
            at: message.time ?? "",
            costWindow: resolveCostWindowOf(message, message.time, pricing),
            context,
            cached,
            reasoning,
            answer,
            total,
            totalIcp,
            costUsd,
            capability: "",
            purpose: "",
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
      // 右边距留给费用面板的刻度字（$0.0032 这种）和每块图右侧的操作提示。
      // 左边距要放下三块竖排的图名（「token 用量」「单次费用」「有效用量」）加上刻度字。
      const CHART_MARGIN = { left: 74, right: 170, top: 52, bottom: 40 };

      /**
       * 三条带的纵向几何：token 柱（margin.top ~ plotBottom）/ 费用面板 / 有效用量条带。
       * 抽成纯函数是因为渲染和指针命中（判断按下的点落在哪条带上）必须用同一份几何，
       * 两处各算一遍迟早会不一致。常量值与原来完全相同（48 / 16 / 86 / 16）。
       * 注意：费用带在 showCost === false 时**不渲染**，但几何位置照样算得出来，
       * 命中判定据此知道「原费用带位置」在哪，从而正确地什么都不做（而不是误判成 token 带）。
       */
      function bandLayout(height = CHART_HEIGHT, margin = CHART_MARGIN) {
        const stripHeight = 48;
        const stripGap = 16;
        const costHeight = 86;
        const costGap = 16;
        const stripTop = height - margin.bottom - stripHeight;
        const costTop = stripTop - stripGap - costHeight;
        const plotBottom = costTop - costGap;
        return {
          stripHeight,
          stripGap,
          costHeight,
          costGap,
          stripTop,
          costTop,
          plotBottom,
          plotHeight: plotBottom - margin.top,
        };
      }

      function renderChart(list, view) {
        const width = CHART_WIDTH;
        const height = CHART_HEIGHT;
        const margin = CHART_MARGIN;
        const plotWidth = width - margin.left - margin.right;
        // 三条带从上到下：token 柱 / 费用面板 / 有效用量条带，共用同一条横轴。
        const {
          stripHeight,
          costHeight,
          stripTop,
          costTop,
          plotBottom,
          plotHeight,
        } = bandLayout(height, margin);
        const layout = layoutOf(list);
        const viewStart = view?.start ?? 0;
        const viewEnd = view?.end ?? layout.total;
        const unit = plotWidth / Math.max(0.001, viewEnd - viewStart);
        const barWidth = unit;
        const visibleItems = layout.items.filter((item) => item.start + 1 >= viewStart && item.start <= viewEnd);
        const selectedId = view?.selectedCallId ?? null;
        // 同层（当前 lane/view）出现多个模型时才加模型色条、切换虚线/标签与图例。
        const modelInfo = modelSummaryOf(list);
        const multiModel = modelInfo.multi;
        const modelColorOf = (call) => modelInfo.byKey.get(modelKeyOf(call))?.color ?? "var(--muted, #64748b)";
        /** 画峰谷背景带用的时段：只认调用已解析出的 peak/offPeak（固定价模型不画）。 */
        const bandWindowOf = (call) => (
          call.costWindow === "peak" || call.costWindow === "offPeak" ? call.costWindow : ""
        );
        const showPeakBands = pricing.available === true
          && visibleItems.some((item) => {
            const window = bandWindowOf(item.call);
            return window === "peak" || window === "offPeak";
          });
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
        /** 每块图右侧的操作提示；与左侧图名成对，提示只占右边距，不盖住数据。 */
        const bandHint = (text, centerY) => {
          const node = add("text", {
            x: width - 14, y: centerY + 3, fill: "var(--muted)", "font-size": 9, "text-anchor": "end",
          });
          node.textContent = text;
          svg.append(node);
        };
        const clipId = "usage-plot-clip";
        const defs = add("defs");
        const clip = add("clipPath", { id: clipId });
        clip.append(add("rect", {
          // 顶部留出标注行（模型切换 / 缓存归因），柱子只画在绘图区内。
          x: margin.left, y: margin.top, width: plotWidth, height: Math.max(0, plotBottom - margin.top),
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
        costPattern.append(add("rect", { width: 6, height: 6, fill: "var(--usage-cost-bg, rgba(217, 181, 106, 0.18))" }));
        costPattern.append(add("line", {
          x1: 3, y1: 0, x2: 3, y2: 6,
          stroke: "var(--usage-cost, #D9B56A)", "stroke-width": 1.2,
        }));
        defs.append(costPattern);
        const segmentMissPatternId = "usage-segment-miss";
        const segmentMissPattern = add("pattern", {
          id: segmentMissPatternId, width: 6, height: 6,
          patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)",
        });
        segmentMissPattern.append(add("rect", { width: 6, height: 6, fill: "var(--usage-miss, #FF9F1C)" }));
        segmentMissPattern.append(add("line", {
          x1: 3, y1: 0, x2: 3, y2: 6,
          stroke: "var(--usage-miss-stripe, #FFF7DC)", "stroke-width": 2,
        }));
        defs.append(segmentMissPattern);
        svg.append(defs);
        // 峰谷时段背景带：按每条调用自己的时刻分段，连续同为高峰/空闲的调用合成一条带。
        // 颜色很淡，只做背景提示，不盖住 token 语义色与模型色条；图例里给出时段说明。
        if (showPeakBands) {
          const peakBands = add("g", { "pointer-events": "none", "data-usage-peak-bands": "1" });
          const bandTop = margin.top;
          const bandHeight = Math.max(0, stripTop + stripHeight - bandTop);
          let run = null;
          const flushRun = () => {
            if (!run) return;
            const left = Math.max(margin.left, margin.left + (run.start - viewStart) * unit);
            const right = Math.min(width - margin.right, margin.left + (run.end - viewStart) * unit);
            if (right > left) {
              peakBands.append(add("rect", {
                x: left,
                y: bandTop,
                width: right - left,
                height: bandHeight,
                fill: run.window === "peak" ? "rgba(217, 181, 106, 0.12)" : "rgba(100, 116, 139, 0.03)",
                "data-peak-band": run.window,
              }));
            }
            run = null;
          };
          for (const item of visibleItems) {
            const window = bandWindowOf(item.call);
            if (window !== "peak" && window !== "offPeak") {
              flushRun();
              continue;
            }
            if (run && run.window === window) {
              run.end = item.start + 1;
            } else {
              flushRun();
              run = { window, start: item.start, end: item.start + 1 };
            }
          }
          flushRun();
          const peakBoundaryIcons = add("g", { "data-usage-peak-boundaries": "1" });
          let lastWindow = "";
          for (const item of visibleItems) {
            const window = bandWindowOf(item.call);
            if (!window) {
              lastWindow = "";
              continue;
            }
            if (lastWindow && window !== lastWindow) {
              const x = margin.left + (item.start - viewStart) * unit;
              if (x > margin.left + 4 && x < width - margin.right - 4) {
                const iconColor = window === "peak" ? "#D9B56A" : "#94A3B8";
                peakBoundaryIcons.append(add("line", {
                  x1: x, y1: margin.top, x2: x, y2: stripTop + stripHeight,
                  stroke: window === "peak" ? "rgba(217,181,106,0.62)" : "rgba(100,116,139,0.42)",
                  "stroke-width": 1, "stroke-dasharray": "4 4", "pointer-events": "none",
                }));
                const label = window === "peak" ? "DeepSeek 价格进入高峰价格" : "DeepSeek 价格进入低谷价格";
                const icon = add("g", {
                  "data-peak-boundary": window,
                  transform: `translate(${x} ${margin.top - 12})`,
                  role: "img",
                  "aria-label": label,
                });
                icon.append(add("circle", {
                  cx: 0, cy: 0, r: 9, fill: "#fff", stroke: iconColor, "stroke-width": 1.2,
                }));
                if (window === "peak") {
                  icon.append(add("circle", { cx: 0, cy: 0, r: 2.6, fill: iconColor }));
                  for (let ray = 0; ray < 8; ray += 1) {
                    const angle = (Math.PI * 2 * ray) / 8;
                    icon.append(add("line", {
                      x1: Math.cos(angle) * 4.2, y1: Math.sin(angle) * 4.2,
                      x2: Math.cos(angle) * 6.4, y2: Math.sin(angle) * 6.4,
                      stroke: iconColor, "stroke-width": 1.2, "stroke-linecap": "round",
                    }));
                  }
                } else {
                  icon.append(add("circle", { cx: 0, cy: 0, r: 4.8, fill: iconColor }));
                  icon.append(add("circle", { cx: 2.2, cy: -1.2, r: 4.2, fill: "#fff" }));
                }
                peakBoundaryIcons.append(icon);
              }
            }
            lastWindow = window;
          }
          svg.append(peakBands);
          svg.append(peakBoundaryIcons);
        }
        const plot = add("g", { "clip-path": `url(#${clipId})` });
        svg.append(plot);
        // 顶部标注层：缓存归因短标签固定放在两行里，不与柱高、费用字互相挤压。
        const topLabels = add("g", { "pointer-events": "none", "data-usage-top-labels": "1" });
        svg.append(topLabels);
        for (let step = 0; step <= 4; step += 1) {
          const value = domainBottom + (domainSpan * step) / 4;
          const y = yOf(value);
          svg.append(add("line", { x1: margin.left, y1: y, x2: width - margin.right, y2: y, stroke: "var(--border)" }));
          const label = add("text", { x: margin.left - 8, y: y + 4, fill: "var(--muted)", "font-size": 10, "text-anchor": "end" });
          label.textContent = formatNumber(value);
          svg.append(label);
        }
        // 缓存标签固定在顶部两行里，按「红 > 蓝 > 灰」优先占位；放不下就只留柱顶色点。
        // 不再跟随柱高走，避免高矮柱的标签互相压住。
        const tagSpecs = new Map();
        {
          const rows = [[], []];
          const priority = { danger: 0, warn: 1, normal: 2 };
          const candidates = visibleItems
            .filter((item) => item.call.cacheTag?.tone === "danger")
            .sort((left, right) => {
              const a = priority[left.call.cacheTag.tone] ?? 3;
              const b = priority[right.call.cacheTag.tone] ?? 3;
              return a !== b ? a - b : left.start - right.start;
            });
          for (const item of candidates) {
            const tag = item.call.cacheTag;
            const text = tag.text;
            if (!text) continue; // 正常首轮只保留柱顶色点，不占顶部标注行
            const textWidth = [...text].reduce((sum, char) => sum + (char.codePointAt(0) > 255 ? 8.5 : 4.6), 0);
            const centerX = margin.left + (item.start - viewStart) * unit + barWidth / 2;
            if (centerX < margin.left || centerX > width - margin.right) continue;
            // 灰色追加默认不挤占顶栏；放大到一根柱 8px 以上再显示文字。
            if (tag.tone === "normal" && barWidth < 8) continue;
            // 标签比柱子还宽时，pill 会横跨到邻柱、压住别的柱子的边。
            // 这种柱子只留柱顶那个色块，文字留给悬停提示；放大到放得下再露字。
            if (textWidth + 6 > barWidth + 4) continue;
            const left = centerX - textWidth / 2;
            const right = centerX + textWidth / 2;
            if (left < margin.left + 1 || right > width - margin.right - 1) continue;
            let row = 0;
            for (; row < rows.length; row += 1) {
              if (!rows[row].some((range) => left < range.right + 3 && right > range.left - 3)) break;
            }
            if (row >= rows.length) continue;
            rows[row].push({ left, right });
            tagSpecs.set(item.call.index, { centerX, textWidth, row });
          }
        }
        for (const item of visibleItems) {
          const call = item.call;
          const x = margin.left + (item.start - viewStart) * unit;
          const segmentList = Array.isArray(call.segments) && call.segments.length > 0 ? call.segments : null;
          const group = add("g", { class: "usage-token-bar" });
          group.setAttribute("data-call-index", String(call.index));
          const cacheFocus = view?.cacheFocus ?? null;
          const cachePickId = view?.cachePickId ?? null;
          const cacheKey = cacheTagKeyOf(call);
          const focused = cacheFocus !== null
            && (cachePickId !== null ? String(call.id ?? "") === String(cachePickId) : cacheKey === cacheFocus);
          const selected = selectedId !== null && String(call.id ?? "") === String(selectedId);
          const dimmed = cacheFocus !== null && !focused;
          if (dimmed) group.setAttribute("opacity", "0.2");
          if (segmentList) {
            let segmentCursor = 0;
            for (const segment of segmentList) {
              const segmentTokens = Math.max(0, Number(segment.tokens) || 0);
              if (segmentTokens <= 0) continue;
              const segmentY = yOf(segmentCursor + segmentTokens);
              const segmentHeight = heightOf(segmentTokens);
              group.append(add("rect", {
                x, y: segmentY, width: barWidth, height: Math.max(0, segmentHeight),
                fill: segmentColorOf(segment),
                stroke: "rgba(255, 255, 255, 0.55)",
                "stroke-width": 0.35,
              }));
              segmentCursor += segmentTokens;
            }
            // 缓存命中是整次调用的全局前缀结果，不是按内容块判断。
            // 命中区保持实心；未命中输入在整根柱子上统一叠一层斜纹。
            if (call.context > call.cached) {
              group.append(add("rect", {
                x, y: yOf(call.context), width: barWidth,
                height: Math.max(0, heightOf(call.context - call.cached)),
                fill: `url(#${segmentMissPatternId})`,
                "pointer-events": "none",
              }));
            }
            if (call.cached > 0) {
              group.append(add("line", {
                x1: x, y1: yOf(call.cached), x2: x + barWidth, y2: yOf(call.cached),
                stroke: "var(--usage-boundary, #FFD23F)", "stroke-width": 1.4,
                "pointer-events": "none",
              }));
            }
          } else {
            const contextHeight = heightOf(call.context);
            const cachedHeight = heightOf(call.cached);
            const reasoningHeight = heightOf(call.reasoning);
            const answerHeight = heightOf(call.answer);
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
            group.append(add("rect", {
              x, y: yOf(call.context + call.reasoning), width: barWidth, height: Math.max(0, reasoningHeight),
              fill: "var(--usage-reasoning, #a78bfa)",
            }));
            group.append(add("rect", {
              x, y: yOf(call.context + call.reasoning + call.answer), width: barWidth, height: Math.max(0, answerHeight),
              fill: "var(--usage-answer, #34d399)",
            }));
          }
          // 输入与输出之间留一条实底分隔线：浅蓝柱体只表示输入上下文，不含顶部输出。
          group.append(add("line", {
            x1: x, y1: yOf(call.context), x2: x + barWidth, y2: yOf(call.context),
            stroke: "var(--surface, #ffffff)", "stroke-width": 1.4,
          }));
          plot.append(group);
          const barTop = yOf(call.context + call.reasoning + call.answer);
          if (focused || selected) {
            const top = Math.max(margin.top, barTop);
            group.append(add("rect", {
              x, y: top, width: barWidth, height: Math.max(0, plotBottom - top),
              fill: "none",
              stroke: selected
                ? "var(--usage-miss, #FF9F1C)"
                : call.cacheTag?.tone === "danger"
                  ? "var(--usage-over, #dc2626)"
                  : "var(--usage-attribution, #3b82f6)",
              "stroke-width": 1.6,
              "pointer-events": "none",
            }));
          }
          // 浮到柱子上给一个明确的可点击反馈；真正选中后另有橙色描边和“已聚焦”标签。
          group.append(add("rect", {
            class: "usage-bar-hover",
            x, y: Math.max(margin.top, barTop), width: barWidth,
            height: Math.max(0, plotBottom - Math.max(margin.top, barTop)),
            fill: "rgba(59,130,246,0.06)",
            stroke: "var(--usage-attribution,#3b82f6)",
            "stroke-width": 1.5,
            rx: 5,
            "pointer-events": "none",
          }));
          if (selected) {
            const labelText = `#${call.index} 已聚焦`;
            const labelWidth = [...labelText].reduce((sum, char) => sum + (char.codePointAt(0) > 255 ? 8.5 : 4.6), 0) + 12;
            const labelX = Math.min(
              Math.max(x + barWidth / 2 - labelWidth / 2, margin.left + 2),
              width - margin.right - labelWidth - 2,
            );
            const labelTop = Math.max(margin.top + 2, Math.min(barTop - 26, plotBottom - 22));
            const marker = add("g", { "data-focus-label": String(call.index) });
            marker.append(add("rect", {
              x: labelX, y: labelTop, width: labelWidth, height: 20, rx: 6,
              fill: "var(--usage-miss, #FF9F1C)",
            }));
            const label = add("text", {
              x: labelX + labelWidth / 2, y: labelTop + 14,
              fill: "#fff", "font-size": 9, "font-weight": 700, "text-anchor": "middle",
            });
            label.textContent = labelText;
            marker.append(label);
            topLabels.append(marker);
          }
          // 柱顶不再叠费用/类型文字：只留紧凑标记，类型看悬停，费用看中间面板。
          if (call.type === "唤醒") {
            group.append(add("rect", {
              x, y: Math.max(margin.top + 1, barTop - 3),
              width: Math.max(barWidth, 1), height: 2,
              fill: "var(--usage-event, #D9B56A)",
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
          // 缓存命中归因：柱顶一个色块 + 放得下时的短标签。红色 = 归不了因。
          if (call.cacheTag && call.cacheTag.tone === "danger") {
            const tag = call.cacheTag;
            // warn（未知 / 归档 / 系统提示词变更）原来用 #f97316，和费用斜纹同色，
            // 不看图例分不出来；改成蓝色，和橙色费用带一眼可辨。
            const color = tag.tone === "danger"
              ? "var(--usage-over, #dc2626)"
              : tag.tone === "warn"
                ? "var(--usage-attribution, #3b82f6)"
                : "var(--muted, #64748b)";
            const tagX = x + barWidth / 2;
            const markerY = Math.max(margin.top + 1, barTop - 6);
            // 再窄的柱子也画一个 2~3px 的色块，保证“哪几根被标了”一眼可见。
            group.append(add("rect", {
              x: tagX - Math.min(1.5, barWidth / 2),
              y: markerY,
              width: Math.max(2, Math.min(3, barWidth)),
              height: 3,
              rx: 1,
              fill: color,
              "pointer-events": "none",
            }));
            const spec = tagSpecs.get(call.index);
            if (spec) {
              const textWidth = spec.textWidth;
              const centerX = spec.centerX;
              const left = centerX - textWidth / 2;
              // 标签固定在顶部两行里（模型切换标签下方），不随柱高移动。
              const pillTop = 18 + spec.row * 14;
              const pill = add("g", { "data-cache-label": String(call.index) });
              pill.append(add("rect", {
                x: left - 3,
                y: pillTop,
                width: textWidth + 6,
                height: 12,
                rx: 6,
                fill: tag.tone === "danger" ? "rgba(220, 38, 38, 0.13)" : "rgba(148, 163, 184, 0.14)",
                stroke: color,
                "stroke-width": 0.8,
              }));
              const label = add("text", {
                x: centerX,
                y: pillTop + 9,
                fill: color,
                "font-size": 8.5,
                "font-weight": tag.tone === "danger" ? 700 : 500,
                "text-anchor": "middle",
              });
              label.textContent = tag.text;
              pill.append(label);
              topLabels.append(pill);
            }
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
        // 同层多模型：把连续同模型的柱子合成一段，在柱底用带模型名的胶囊标出（不再用容易
        // 被误认成 token 类型的细色条）；模型切换处仍画竖向虚线，并在顶部留白里放短标签。
        if (multiModel) {
          const railY = Math.min(height - 4, plotBottom + 2);
          const runs = [];
          for (const item of visibleItems) {
            const key = modelKeyOf(item.call);
            const tail = runs[runs.length - 1];
            if (tail && tail.key === key) {
              tail.end = item.start + 1;
            } else {
              runs.push({ key, start: item.start, end: item.start + 1, call: item.call });
            }
          }
          for (const run of runs) {
            const left = Math.max(margin.left, margin.left + (run.start - viewStart) * unit);
            const right = Math.min(width - margin.right, margin.left + (run.end - viewStart) * unit);
            if (right <= left) continue;
            const text = modelShortLabel(run.key);
            const textWidth = [...text].reduce((sum, char) => sum + (char.codePointAt(0) > 255 ? 8.5 : 4.6), 0);
            const pillWidth = Math.max(18, textWidth + 8);
            const runWidth = right - left;
            // 宽度不够时不硬塞模型名，避免相邻胶囊重叠；放大后会自动出现。
            if (runWidth < pillWidth) continue;
            const pillLeft = left + (runWidth - pillWidth) / 2;
            const pill = add("g", { "pointer-events": "none", "data-model-pill": "1" });
            pill.append(add("rect", {
              x: pillLeft, y: railY, width: pillWidth, height: 11, rx: 5.5,
              fill: "var(--surface, #ffffff)", "fill-opacity": 0.92,
              stroke: modelColorOf(run.call), "stroke-width": 0.8,
            }));
            const label = add("text", {
              x: pillLeft + pillWidth / 2, y: railY + 8, fill: modelColorOf(run.call),
              "font-size": 8, "font-weight": 600, "text-anchor": "middle",
            });
            label.textContent = text;
            pill.append(label);
            svg.append(pill);
          }
          const placedLabels = [];
          for (let index = 1; index < layout.items.length; index += 1) {
            const previous = layout.items[index - 1];
            const current = layout.items[index];
            if (modelKeyOf(previous.call) === modelKeyOf(current.call)) continue;
            if (current.start + 1 < viewStart || current.start > viewEnd) continue;
            const boundaryX = margin.left + (current.start - viewStart) * unit;
            if (boundaryX < margin.left || boundaryX > width - margin.right) continue;
            svg.append(add("line", {
              x1: boundaryX, y1: margin.top, x2: boundaryX, y2: plotBottom,
              stroke: modelColorOf(current.call), "stroke-width": 1,
              "stroke-dasharray": "3 3", "stroke-opacity": 0.75,
              "pointer-events": "none", "data-model-boundary": "1",
            }));
            const text = `→ ${modelShortLabel(modelKeyOf(current.call))}`;
            const textWidth = [...text].reduce((sum, char) => sum + (char.codePointAt(0) > 255 ? 8.5 : 4.6), 0);
            const pillWidth = textWidth + 8;
            let left = boundaryX + 2;
            if (left + pillWidth > width - margin.right - 1) left = boundaryX - pillWidth - 2;
            left = Math.max(margin.left + 1, left);
            const right = left + pillWidth;
            if (left < margin.left + 1 || right > width - margin.right - 1) continue;
            if (placedLabels.some((range) => left < range.right + 2 && right > range.left - 2)) continue;
            placedLabels.push({ left, right });
            const pill = add("g", { "pointer-events": "none", "data-model-boundary-label": "1" });
            pill.append(add("rect", {
              x: left, y: 4, width: pillWidth, height: 12, rx: 6,
              fill: "var(--surface, #ffffff)", "fill-opacity": 0.9,
              stroke: modelColorOf(current.call), "stroke-width": 0.8,
            }));
            const label = add("text", {
              x: left + pillWidth / 2, y: 13, fill: modelColorOf(current.call),
              "font-size": 8.5, "font-weight": 600, "text-anchor": "middle",
            });
            label.textContent = text;
            pill.append(label);
            svg.append(pill);
          }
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
        bandHint("滚轮缩放 · 拖拽平移", margin.top + plotHeight / 2);
        // 费用面板：单独一条带，刻度按 p99.5，超出的柱子截断并加小三角。
        if (showCost) {
        bandTitle("单次费用", costTop + costHeight / 2, "var(--usage-cost, #f97316)");
          bandHint("拖拽选区", costTop + costHeight / 2);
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
          money.textContent = costDisplayText(value);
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
          meanLabel.textContent = `均值 ${costDisplayText(costMean)}`;
          svg.append(meanLabel);
          const costBand = add("g", { "clip-path": `url(#${costClipId})` });
          for (const item of visibleItems) {
            const cost = Math.max(0, Number(item.call.costUsd) || 0);
            if (cost <= 0) continue;
            const costX = margin.left + (item.start - viewStart) * unit;
            const barHeight = Math.min(costHeight, (cost / costDomain) * costHeight);
            const group = add("g", { class: "usage-cost-bar" });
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
            group.append(add("rect", {
              x: costX, y: costTop + costHeight - barHeight, width: barWidth,
              height: Math.max(0.4, barHeight), fill: "transparent", "pointer-events": "all",
            }));
            group.append(add("rect", {
              class: "usage-bar-hover",
              x: costX, y: costTop + costHeight - barHeight, width: barWidth,
              height: Math.max(0.4, barHeight),
              fill: "rgba(59,130,246,0.06)",
              stroke: "var(--usage-attribution,#3b82f6)",
              "stroke-width": 1.5,
              rx: 5,
              "pointer-events": "none",
            }));
            costBand.append(group);
          }
          svg.append(costBand);
          // 刻度说明压在柱子之上：截断柱会顶到最上面，先画文字会被盖住。
          const panelNote = add("text", {
            x: margin.left + 4, y: costTop + 11, fill: "var(--muted)", "font-size": 9,
          });
          panelNote.textContent = `刻度 p99.5 ${costDisplayText(costDomain)} · 均值 ${costDisplayText(costMean)}${clippedCount > 0 ? ` · 截断 ${clippedCount} 根` : ""}`;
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
            const group = add("g", { class: "usage-billable-bar" });
            group.setAttribute("data-call-index", String(item.call.index));
            group.append(add("rect", {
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
              group.append(add("path", {
                d: `M${centerX - 3} ${stripTop + 7} L${centerX + 3} ${stripTop + 7} L${centerX} ${stripTop + 2} Z`,
                fill: "var(--usage-billable, #0d9488)",
                "pointer-events": "none",
              }));
            }
            group.append(add("rect", {
              x: stripX, y: stripTop + stripHeight - stripBarHeight, width: barWidth,
              height: Math.max(0.6, stripBarHeight), fill: "transparent", "pointer-events": "all",
            }));
            group.append(add("rect", {
              class: "usage-bar-hover",
              x: stripX, y: stripTop + stripHeight - stripBarHeight, width: barWidth,
              height: Math.max(0.6, stripBarHeight),
              fill: "rgba(59,130,246,0.06)",
              stroke: "var(--usage-attribution,#3b82f6)",
              "stroke-width": 1.5,
              rx: 4,
              "pointer-events": "none",
            }));
            strip.append(group);
          }
          svg.append(strip);
          svg.append(add("line", {
            x1: margin.left, y1: stripTop + stripHeight, x2: margin.left + plotWidth, y2: stripTop + stripHeight,
            stroke: "var(--border-strong, #cbd5e1)", "stroke-width": 1,
          }));
          bandTitle("有效用量", stripTop + stripHeight / 2, "var(--usage-billable, #0d9488)");
          bandHint("拖拽选区", stripTop + stripHeight / 2);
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
        axis.textContent = `调用序号（每根柱 = 一次模型调用；柱高 = ${UNIT}体积${showCost ? "；中间那条带 = 单次费用" : ""}）· 三条带刻度都取 p99.5，越界的截断并标三角`;
        svg.append(axis);
        // 选区矩形：横跨 token 带、费用带、有效用量带三块，只在有选区时画。
        // 位置由 view.selection（layout 坐标的 start/end）换算成像素，所以缩放、平移
        // 之后重画会自动跟着柱走；颜色用字面 rgba 而不是 CSS 变量，这样 exportPng
        // 的 VAR_NAMES 白名单不用改也能导出正确的颜色。
        const selection = view?.selection;
        if (selection && Number.isFinite(selection.start) && Number.isFinite(selection.end)) {
          const selLeft = margin.left + (Math.min(selection.start, selection.end) - viewStart) * unit;
          const selRight = margin.left + (Math.max(selection.start, selection.end) - viewStart) * unit;
          const selX = Math.max(margin.left, Math.min(selLeft, width - margin.right));
          const selW = Math.max(0, Math.min(selRight, width - margin.right) - selX);
          if (selW > 0) {
            const selTop = margin.top;
            const selBottom = stripTop + stripHeight;
            svg.append(add("rect", {
              "data-usage-selection": "1",
              x: selX, y: selTop, width: selW, height: Math.max(0, selBottom - selTop),
              fill: "rgba(37, 99, 235, 0.14)",
              stroke: "rgba(37, 99, 235, 0.55)",
              "stroke-width": 1,
              "stroke-dasharray": "4 3",
              "pointer-events": "none",
            }));
          }
        }
        // 透明命中层：这两条带承担框选，token 带仍然走平移（老逻辑），
        // 所以只给费用带和有效用量带铺一层 pointer-events:all 的矩形，让
        // pointerdown 的 event.target 能带上 data-usage-band。
        // 费用带只在 showCost 时才有；没有价目时这块位置不铺任何东西，
        // 因此落在那里既不会框选、也不会被误判成 token 带平移。
        if (showCost) {
          svg.append(add("rect", {
            "data-usage-band": "cost",
            x: margin.left, y: costTop, width: plotWidth, height: costHeight,
            fill: "transparent",
            "pointer-events": "all",
          }));
        }
        if (stripDomain > 1) {
          svg.append(add("rect", {
            "data-usage-band": "billable",
            x: margin.left, y: stripTop, width: plotWidth, height: stripHeight,
            fill: "transparent",
            "pointer-events": "all",
          }));
        }
        return svg;
      }
      /** 三种视图的人话名字；导出文件名也用它。 */
      const SCOPE_TEXT = { session: "本会话", today: "今天", project: "本项目", character: "本角色", all: "全部角色" };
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

      /**
       * 预算跟着「被限制的对象」走，而不是跟着当前看数据的视图名称走：
       * - 本会话预算只属于当前会话，换会话不会沿用；
       * - 今天 / 本项目预算跨会话共享，适合作为日常或项目上限；
       * - 本角色预算只属于当前角色。
       */
      function budgetStorageKey(view) {
        if (view === "session") return store.sessionId ? `session:${store.sessionId}` : null;
        if (view === "character") {
          const character = currentCharacter();
          return character ? `character:${character}` : null;
        }
        if (view === "project") {
          const cwd = scopeMeta.projectCwd
            || scopeMeta.sessions?.find((item) => item && item.cwd)?.cwd
            || "";
          return cwd ? `project:${cwd}` : null;
        }
        return view;
      }

      /** 旧版预算只按视图名存一份；首次进入具体对象时迁移一次，避免升级后丢设置。 */
      function migrateLegacyBudget(view) {
        const legacyView = view === "session" || view === "project" || view === "character"
          ? view
          : "";
        const key = budgetStorageKey(view);
        if (!legacyView || !key) return;
        const newKey = `${STORAGE_PREFIX}:budget:${key}`;
        const oldKey = `${STORAGE_PREFIX}:budget:${legacyView}`;
        if (readStorage(newKey) !== null) return;
        const oldValue = readStorage(oldKey);
        if (oldValue === null) return;
        writeStorage(newKey, oldValue);
        writeStorage(oldKey, null);
      }

      function budgetOf(key) {
        if (!key) return 0;
        const value = Number(readStorage(`${STORAGE_PREFIX}:budget:${key}`) ?? 0);
        return Number.isFinite(value) && value > 0 ? value : 0;
      }

      function setBudget(key, value) {
        if (!key) return;
        writeStorage(`${STORAGE_PREFIX}:budget:${key}`, value > 0 ? String(value) : null);
      }

      const COST_UNIT_KEY = `${STORAGE_PREFIX}:cost-unit`;
      const COST_UNITS = {
        "usd": { label: "美元*1", rate: 1, scale: 1 },
        "usd-milli": { label: "美元*0.001", rate: 1, scale: 0.001 },
        "cny": { label: "人民币*1", rate: USD_CNY_RATE, scale: 1 },
        "cny-milli": { label: "人民币*0.001", rate: USD_CNY_RATE, scale: 0.001 },
      };
      let costUnit = readStorage(COST_UNIT_KEY) ?? "usd";
      if (!COST_UNITS[costUnit]) costUnit = "usd";
      const costUnitInfo = () => COST_UNITS[costUnit] ?? COST_UNITS.usd;
      function costUnitLabel() {
        return costUnitInfo().label;
      }
      function costDisplayNumber(costUsd) {
        const info = costUnitInfo();
        return Number(costUsd) * info.rate / info.scale;
      }
      function costDisplayText(costUsd) {
        return amountText(costDisplayNumber(costUsd));
      }
      function costUsdFromDisplay(displayNumber) {
        const info = costUnitInfo();
        return Number(displayNumber) * info.scale / info.rate;
      }
      function costTitle(label) {
        return `${label}（${costUnitLabel()}）`;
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
          "上下文合计", "有效用量", costTitle("费用"), "计价时段", "缓存归因",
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
            costDisplayNumber(call.costUsd).toFixed(8),
              call.costWindow === "peak" ? "高峰" : call.costWindow === "offPeak" ? "空闲" : call.costWindow === "fixed" ? "固定价" : "",
            call.cacheTag ? call.cacheTag.text : "",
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
          "--usage-tools", "--usage-system", "--usage-history", "--usage-thinking",
          "--usage-miss", "--usage-miss-stripe", "--usage-boundary", "--usage-cost",
          "--usage-cost-bg", "--usage-over", "--usage-attribution",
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

      async function copyTextToClipboard(text) {
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {
          // Fall back to the textarea path below.
        }
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "readonly");
        area.style.position = "fixed";
        area.style.left = "-9999px";
        document.body.append(area);
        area.select();
        let copied = false;
        try {
          copied = document.execCommand("copy");
        } catch {
          copied = false;
        }
        area.remove();
        return copied;
      }

      function recommendationItem(rec) {
        const item = document.createElement("details");
        item.className = "usage-recommendation";
        item.open = false;
        const summary = document.createElement("summary");
        const action = document.createElement("span");
        const tone = rec.id === "tool-promote" ? "good" : rec.id === "tool-demote" ? "warn" : "info";
        action.className = `usage-recommendation-action ${tone}`;
        action.textContent = String(rec.actionLabel ?? "");
        const title = document.createElement("strong");
        title.textContent = String(rec.title ?? "");
        const impact = document.createElement("span");
        impact.className = "usage-recommendation-impact";
        impact.textContent = String(rec.impact ?? "");
        summary.append(action, title);
        if (impact.textContent.length > 0) summary.append(impact);
        const body = document.createElement("div");
        body.className = "usage-recommendation-body";
        const evidence = rec.evidence && typeof rec.evidence === "object" ? rec.evidence : {};
        let evidenceSummary = String(evidence.summary ?? "");
        if (rec.id === "tool-demote" && Number(rec.extraTokens) > 0) {
          const cost = Number(rec.costUsd) > 0
            ? `，费用约 ${costText(rec.costUsd)}（${costUnitLabel()}，按缓存命中价格）`
            : "";
          evidenceSummary = `当前累计额外消耗 ${formatNumber(Number(rec.extraTokens))} token${cost}。${evidenceSummary}`;
        }
        if (evidenceSummary.length > 0) {
          const summaryLine = document.createElement("p");
          summaryLine.className = "usage-recommendation-summary";
          summaryLine.textContent = evidenceSummary;
          body.append(summaryLine);
        }
        if (Array.isArray(evidence.rows) && evidence.rows.length > 0) {
          const table = document.createElement("div");
          table.className = "usage-recommendation-table";
          for (const row of evidence.rows) {
            const line = document.createElement("div");
            line.className = "usage-recommendation-row";
            const label = document.createElement("span");
            label.className = "usage-recommendation-row-label";
            label.textContent = String(row?.label ?? "");
            const value = document.createElement("span");
            value.className = "usage-recommendation-row-value";
            value.textContent = String(row?.value ?? "");
            const note = document.createElement("span");
            note.className = "usage-recommendation-row-note";
            note.textContent = String(row?.note ?? "");
            line.append(label, value, note);
            table.append(line);
          }
          body.append(table);
        }
        if (rec.confidence) {
          const confidence = document.createElement("span");
          confidence.className = "usage-recommendation-confidence";
          confidence.textContent = `置信度：${rec.confidence}`;
          body.append(confidence);
        }
        item.append(summary, body);
        return item;
      }

      function renderRecommendations(payload) {
        const recommendations = Array.isArray(payload?.recommendations) ? payload.recommendations.slice(0, 3) : [];
        if (recommendations.length === 0) return [];
        const groups = new Map();
        for (const rec of recommendations) {
          const kind = String(rec.kind ?? "other");
          if (!groups.has(kind)) groups.set(kind, []);
          groups.get(kind).push(rec);
        }
        const labels = { tool: "工具", command: "命令", skill: "技能", plugin: "插件" };
        const order = ["tool", "command", "skill", "plugin"];
        const kinds = [...groups.keys()].sort((left, right) => {
          const leftIndex = order.indexOf(left);
          const rightIndex = order.indexOf(right);
          return (leftIndex < 0 ? order.length : leftIndex) - (rightIndex < 0 ? order.length : rightIndex);
        });
        const cards = [];
        for (const kind of kinds) {
          const section = document.createElement("section");
          section.className = "usage-recommendations";
          section.dataset.recommendationKind = kind;
          const head = document.createElement("div");
          head.className = "usage-recommendations-head";
          const heading = document.createElement("strong");
          heading.textContent = labels[kind] ?? "其他";
          const meta = document.createElement("span");
          meta.textContent = `基于当前 ${formatNumber(Number(payload.calls ?? 0))} 次调用`;
          head.append(heading, meta);
          const list = document.createElement("div");
          list.className = "usage-recommendation-list";
          for (const rec of groups.get(kind)) list.append(recommendationItem(rec));
          section.append(head, list);
          cards.push(section);
        }
        return cards;
      }

      function toolCallBucket(calls) {
        if (calls <= 0) return "0 次";
        if (calls <= 5) return "1-5 次";
        if (calls <= 20) return "6-20 次";
        if (calls <= 50) return "21-50 次";
        if (calls <= 100) return "51-100 次";
        if (calls <= 500) return "101-500 次";
        return "501 次以上";
      }

      function renderToolInventoryCard(payload) {
        const inventory = Array.isArray(payload?.toolPriority?.inventory) ? payload.toolPriority.inventory : [];
        if (inventory.length === 0) return null;
        const section = document.createElement("section");
        section.className = "usage-recommendations";
        section.dataset.recommendationKind = "tool";
        const head = document.createElement("div");
        head.className = "usage-recommendations-head";
        const heading = document.createElement("strong");
        heading.textContent = "工具";
        const meta = document.createElement("span");
        meta.textContent = "调用统计 · 按调用次数分组";
        head.append(heading, meta);

        const rangeLabel = (min, max) => {
          if (min === max) return min + " 次";
          if (max === Infinity) return min + " 次以上";
          return min + "-" + max + " 次";
        };
        const grouped = [
          { min: 0, max: 0, tools: [] },
          { min: 1, max: 5, tools: [] },
          { min: 6, max: 7, tools: [] },
          { min: 8, max: Infinity, tools: [] },
        ];
        for (const tool of inventory) {
          const calls = Number(tool.calls ?? 0);
          const bucket = calls === 0 ? 0 : calls <= 5 ? 1 : calls <= 7 ? 2 : 3;
          grouped[bucket].tools.push(tool);
        }
        const renderedGroups = [];
        const mergeInto = (target, incoming) => {
          target.tools.push(...incoming.tools);
          target.min = Math.min(target.min, incoming.min);
          target.max = Math.max(target.max, incoming.max);
        };
        let pendingSmall = null;
        for (const group of grouped) {
          if (group.tools.length === 0) continue;
          if (group.tools.length < 2) {
            if (renderedGroups.length > 0) mergeInto(renderedGroups[renderedGroups.length - 1], group);
            else pendingSmall = group;
            continue;
          }
          if (pendingSmall) {
            mergeInto(group, pendingSmall);
            pendingSmall = null;
          }
          renderedGroups.push(group);
        }
        if (pendingSmall) {
          if (renderedGroups.length > 0) mergeInto(renderedGroups[renderedGroups.length - 1], pendingSmall);
          else renderedGroups.push(pendingSmall);
        }
        const groupsRoot = document.createElement("div");
        groupsRoot.className = "usage-tool-groups";
        for (const bucket of renderedGroups) {
          const label = rangeLabel(bucket.min, bucket.max);
          const tools = bucket.tools;
          const group = document.createElement("details");
          group.className = "usage-tool-group";
          group.open = false;
          const groupHead = document.createElement("summary");
          groupHead.className = "usage-tool-group-head";
          const groupTitle = document.createElement("strong");
          groupTitle.textContent = label + "（" + tools.length + " 个）";
          groupHead.append(groupTitle);
          const groupBody = document.createElement("div");
          groupBody.className = "usage-tool-group-body";
          const list = document.createElement("div");
          list.className = "usage-tool-picker-list";
          for (const tool of tools) {
            const row = document.createElement("div");
            row.className = "usage-tool-picker-item usage-tool-stat-item";
            const text = document.createElement("span");
            text.className = "usage-tool-picker-text";
            const name = document.createElement("span");
            name.className = "usage-tool-picker-name";
            name.textContent = String(tool.name ?? "") + "（" + formatNumber(Number(tool.calls ?? 0)) + " 次）";
            const state = tool.resident ? "常驻中" : "未常驻";
            const detail = document.createElement("span");
            detail.className = "usage-tool-picker-meta usage-tool-picker-desc";
            detail.textContent = String(tool.description ?? "").trim() || "暂无功能说明";
            text.append(name, detail);
            row.append(text);
            row.title = "当前状态：" + state;
            if (!tool.resident) row.classList.add("is-inactive");
            if (tool.essential && Number(tool.calls ?? 0) === 0) {
              row.classList.add("is-essential");
              row.title = "必要工具 · 当前状态：" + state;
            }
            list.append(row);
          }
          groupBody.append(list);
          group.append(groupHead, groupBody);
          groupsRoot.append(group);
        }
        section.append(head, groupsRoot);
        return section;
      }

      function renderCommandEvaluation(payload) {
        const evaluation = payload?.commandEvaluation;
        if (!evaluation || Number(evaluation.shellCalls ?? 0) === 0) return null;
        const shellCalls = Number(evaluation.shellCalls ?? 0);
        const failures = Number(evaluation.shellFailures ?? 0);
        const failureRate = shellCalls > 0 ? (failures / shellCalls) * 100 : 0;
        const section = document.createElement("section");
        section.className = "usage-recommendations";
        section.dataset.recommendationKind = "command";
        const head = document.createElement("div");
        head.className = "usage-recommendations-head";
        const heading = document.createElement("strong");
        heading.textContent = "命令评价";
        const meta = document.createElement("span");
        meta.textContent = `基于当前 ${formatNumber(Number(payload.calls ?? 0))} 次调用`;
        head.append(heading, meta);

        const summary = document.createElement("div");
        summary.className = "usage-command-summary";
        const metric = (label, value, note) => {
          const box = document.createElement("div");
          box.className = "usage-command-metric";
          const labelNode = document.createElement("span");
          labelNode.textContent = label;
          const valueNode = document.createElement("strong");
          valueNode.textContent = value;
          box.append(labelNode, valueNode);
          if (note) {
            const noteNode = document.createElement("span");
            noteNode.textContent = note;
            box.append(noteNode);
          }
          return box;
        };
        summary.append(
          metric("运行记录", formatNumber(shellCalls)),
          metric("程序", formatNumber(Number(evaluation.totalPrograms ?? 0))),
          metric("失败", formatNumber(failures), `${failureRate.toFixed(1)}%`),
          metric("结果 token", formatNumber(Number(evaluation.shellResultTokens ?? 0))),
        );

        const notable = evaluation.notable && typeof evaluation.notable === "object" ? evaluation.notable : {};
        const notableItems = [];
        if (Number(notable.mostFailed?.failures ?? 0) > 0) {
          notableItems.push(["失败最多", notable.mostFailed.label, `×${formatNumber(Number(notable.mostFailed.failures))}`]);
        }
        if (Number(notable.repeated?.calls ?? 0) >= 2) {
          notableItems.push(["重复最多", notable.repeated.label, `×${formatNumber(Number(notable.repeated.calls))}`]);
        }
        if (Number(notable.mostOutput?.resultTokens ?? 0) > 0) {
          notableItems.push(["输出最大", notable.mostOutput.label, formatNumber(Number(notable.mostOutput.resultTokens))]);
        }
        const notableBox = document.createElement("div");
        notableBox.className = "usage-command-notable";
        if (notableItems.length > 0) {
          const title = document.createElement("strong");
          title.textContent = "值得注意";
          notableBox.append(title);
          for (const [kind, label, value] of notableItems) {
            const line = document.createElement("div");
            line.className = "usage-command-notable-row";
            const kindNode = document.createElement("span");
            kindNode.className = "usage-command-notable-kind";
            kindNode.textContent = kind;
            const labelNode = document.createElement("span");
            labelNode.className = "usage-command-notable-label";
            labelNode.textContent = String(label ?? "");
            const valueNode = document.createElement("span");
            valueNode.className = "usage-command-notable-value";
            valueNode.textContent = value;
            line.append(kindNode, labelNode, valueNode);
            notableBox.append(line);
          }
        }

        const programs = Array.isArray(evaluation.programs) ? evaluation.programs : [];
        const listHead = document.createElement("div");
        listHead.className = "usage-command-list-head";
        const listTitle = document.createElement("strong");
        listTitle.textContent = `程序 · ${formatNumber(Number(evaluation.totalPrograms ?? programs.length))}`;
        const filter = document.createElement("input");
        filter.type = "search";
        filter.className = "usage-command-filter";
        filter.placeholder = "过滤程序";
        filter.setAttribute("aria-label", "过滤程序");
        listHead.append(listTitle, filter);
        const list = document.createElement("div");
        list.className = "usage-command-list";
        const rows = [];
        const maxCalls = programs.reduce((max, item) => Math.max(max, Number(item.calls ?? 0)), 1);
        for (const item of programs) {
          const row = document.createElement("div");
          row.className = "usage-command-row";
          const label = document.createElement("span");
          label.className = "usage-command-label";
          label.textContent = String(item.name ?? "");
          const count = document.createElement("span");
          count.className = "usage-command-count";
          count.textContent = `×${formatNumber(Number(item.calls ?? 0))} · ${formatNumber(Number(item.records ?? 0))} 条记录`;
          const bar = document.createElement("i");
          bar.className = "usage-command-bar";
          bar.style.width = `${Math.max(3, (Number(item.calls ?? 0) / Math.max(1, maxCalls)) * 100)}%`;
          row.append(label, count, bar);
          list.append(row);
          rows.push({ row, item });
        }
        if (Number(evaluation.totalPrograms ?? 0) > programs.length) {
          const note = document.createElement("div");
          note.className = "usage-command-note";
          note.textContent = `按调用次数显示前 ${formatNumber(programs.length)} 个程序`;
          list.append(note);
        }
        filter.addEventListener("input", () => {
          const query = filter.value.trim().toLowerCase();
          for (const { row, item } of rows) {
            const haystack = String(item.name ?? "").toLowerCase();
            row.hidden = query.length > 0 && !haystack.includes(query);
          }
        });
        section.append(head, summary);
        if (notableItems.length > 0) section.append(notableBox);
        section.append(listHead, list);
        return section;
      }

      async function load() {
        if (chartHoverTip?.isConnected) chartHoverTip.remove();
        chartHoverTip = null;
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
        // 两边的视图词汇不同：DSH 按会话/工作目录，佳递叶思按角色。
        const scopeOptions = isDsh
          ? [
              ["session", "本会话", "只统计当前会话的模型调用"],
              ["today", "今天", "北京时间今天，跨所有会话"],
              ["project", "本项目", "当前会话所在工作目录下的所有会话"],
            ]
          : [
              ["character", "本角色", "只统计当前角色的模型调用"],
              ["today", "今天", "今天所有角色的模型调用"],
              ["all", "全部角色", "所有角色的全部模型调用"],
            ];
        const scopeValues = scopeOptions.map(([value]) => value);
        const savedScope = readStorage(`${STORAGE_PREFIX}:scope`);
        if (isDsh) {
          scope = savedScope === "today" || savedScope === "project" ? savedScope : "session";
        } else {
          scope = savedScope === "today" || savedScope === "all" ? savedScope : "character";
        }
        if (!SCOPE_TEXT[scope]) scope = scopeValues[0];
        const savedLane = readStorage(`${STORAGE_PREFIX}:lane`);
        laneView = !isDsh && (savedLane === "instinct" || savedLane === "all") ? savedLane : "role";
        container.textContent = "";
        insights = null;
        const body = document.createElement("div");
        body.className = "usage-body";
        container.append(body);

        // 视图切换 / 预算 / 导出：都放在 KPI 上面，先有操作再有数字。
        const controls = document.createElement("div");
        controls.className = "usage-controls";
        const reload = () => {
          void load();
        };
        {
          const scopeBox = document.createElement("div");
          scopeBox.className = "usage-scopes";
          for (const [value, label, hint] of scopeOptions) {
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
        if (!isDsh) {
          // 调用层切换：默认主意识，保持老行为；直觉层与主意识分开统计，互不混在一起。
          const laneBox = document.createElement("div");
          laneBox.className = "usage-lanes";
          laneBox.title = "调用层：主意识（正式对话 / 工具续调）、直觉层（后台直觉调用）、全部";
          for (const [value, label, hint] of [
            ["role", "主意识", "只看主意识层的模型调用（默认）"],
            ["instinct", "直觉层", "只看直觉层的模型调用；没有缓存归因"],
            ["all", "全部", "主意识 + 直觉层全部调用"],
          ]) {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = `usage-scope${laneView === value ? " active" : ""}`;
            chip.textContent = label;
            chip.title = hint;
            chip.addEventListener("click", () => {
              if (laneView === value) return;
              laneView = value;
              writeStorage(`${STORAGE_PREFIX}:lane`, value);
              reload();
            });
            laneBox.append(chip);
          }
          controls.append(laneBox);
        }
        let budgetKey = budgetStorageKey(scope);
        if (scope !== "project") migrateLegacyBudget(scope);
        const budgetWrap = document.createElement("label");
        budgetWrap.className = "usage-budget-input";
        budgetWrap.title = scope === "session" || scope === "character"
          ? `${SCOPE_TEXT[scope]}的预算只作用于当前${scope === "session" ? "会话" : "角色"}；需要跨会话限额请切到「今天」或「本项目」。只提醒不拦截。`
          : `${SCOPE_TEXT[scope]}的预算跨会话共享，只提醒不拦截。`;
        const budgetLabel = document.createElement("span");
        budgetLabel.textContent = costTitle(`${SCOPE_TEXT[scope]}预算`);
        const budgetField = document.createElement("input");
        budgetField.type = "number";
        budgetField.min = "0";
        budgetField.step = "0.1";
        budgetField.placeholder = "不限";
        budgetField.value = budgetKey && budgetOf(budgetKey) > 0 ? costDisplayText(budgetOf(budgetKey)) : "";
        budgetField.addEventListener("change", () => {
          const value = Number(budgetField.value);
          setBudget(budgetKey, Number.isFinite(value) && value > 0 ? costUsdFromDisplay(value) : 0);
          reload();
        });
        const budgetUsed = document.createElement("span");
        budgetUsed.className = "usage-budget-used";
        const budgetMeter = document.createElement("span");
        budgetMeter.className = "usage-budget-meter";
        const budgetFill = document.createElement("i");
        budgetMeter.append(budgetFill);
        budgetWrap.append(budgetLabel, budgetField, budgetUsed, budgetMeter);
        controls.append(budgetWrap);

        const balanceWrap = document.createElement("div");
        balanceWrap.className = "usage-balance";
        const balanceCaption = document.createElement("span");
        balanceCaption.textContent = "余额";
        const balanceValue = document.createElement("strong");
        balanceValue.className = "usage-balance-value";
        balanceValue.textContent = "查询中…";
        const balanceRefresh = document.createElement("button");
        balanceRefresh.type = "button";
        balanceRefresh.className = "usage-balance-refresh";
        balanceRefresh.textContent = "刷新";
        balanceRefresh.title = "重新查询 DeepSeek 账户余额";
        balanceWrap.append(balanceCaption, balanceValue, balanceRefresh);
        controls.append(balanceWrap);
        let balanceLoading = false;
        const renderBalance = (payload) => {
          const unavailable = payload.available !== true;
          balanceWrap.classList.toggle("unavailable", unavailable);
          if (unavailable) {
            balanceValue.textContent = "—";
            balanceWrap.title = `当前 DeepSeek 账户余额不可用：${payload.reason || "未知原因"}。余额是账户级数据，费用仍按每次调用估算。`;
            return;
          }
          balanceValue.textContent = payload.balances.map(balanceTextOf).join(" · ");
          const details = payload.balances.map((balance) => balanceDetailOf(balance, payload.source)).join("；");
          balanceWrap.title = [
            "当前 DeepSeek 账户余额（实时查询，含充值与赠金）",
            details,
            "余额是账户级数据，不等于当前视图的按次估算费用",
            payload.isAvailable === false ? "平台标记当前余额不可用" : "",
          ].filter(Boolean).join(" · ");
        };
        const refreshBalance = async () => {
          if (balanceLoading) return;
          balanceLoading = true;
          balanceRefresh.disabled = true;
          balanceValue.textContent = "查询中…";
          try {
            renderBalance(await fetchBalance());
          } finally {
            balanceLoading = false;
            balanceRefresh.disabled = false;
          }
        };
        balanceRefresh.addEventListener("click", () => {
          void refreshBalance();
        });

        const costUnitWrap = document.createElement("label");
        costUnitWrap.className = "usage-cost-unit";
        costUnitWrap.title = "全局费用单位；所有金额只用纯数字显示，单位写在标题里";
        const costUnitCaption = document.createElement("span");
        costUnitCaption.textContent = "费用单位";
        const costUnitSelect = document.createElement("select");
        costUnitSelect.className = "usage-cost-unit-select";
        for (const [id, info] of Object.entries(COST_UNITS)) {
          const option = document.createElement("option");
          option.value = id;
          option.textContent = info.label;
          costUnitSelect.append(option);
        }
        costUnitSelect.value = costUnit;
        costUnitSelect.addEventListener("change", () => {
          costUnit = COST_UNITS[costUnitSelect.value] ? costUnitSelect.value : "usd";
          writeStorage(COST_UNIT_KEY, costUnit);
          reload();
        });
        costUnitWrap.append(costUnitCaption, costUnitSelect);
        controls.append(costUnitWrap);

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
        loading.textContent = scope === "session" || scope === "character"
          ? "读取中…"
          : `读取${SCOPE_TEXT[scope]}的调用…`;
        body.append(loading);

        try {
          // 峰谷元数据先拿到再映射调用，佳递叶思的 calls 事件缺 costWindow 时才能补算。
          pricing = await fetchPricingMeta();
          let callsPromise;
          if (!name) {
            callsPromise = buildSessionCalls(sessionId, scope);
          } else if (scope === "character") {
            callsPromise = buildCalls(name);
          } else {
            callsPromise = buildAggregateCalls(scope, name);
          }
          // 余额是补充信息，查询慢时不阻塞调用数据渲染。
          void fetchBalance().then((payload) => renderBalance(payload));
          calls = await callsPromise;
          const nextBudgetKey = budgetStorageKey(scope);
          budgetKey = nextBudgetKey;
          migrateLegacyBudget(scope);
          budgetField.value = budgetKey && budgetOf(budgetKey) > 0 ? costDisplayText(budgetOf(budgetKey)) : "";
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
        const visible = filterCallsByLane(calls, laneView);
        if (visible.length === 0) {
          const empty = document.createElement("p");
          empty.className = "stats";
          empty.textContent = isDsh
            ? "当前范围没有调用。"
            : laneView === "instinct"
              ? "当前范围没有直觉层调用。"
              : laneView === "role" ? "当前范围没有主意识调用。" : "当前范围没有调用。";
          body.append(empty);
          return;
        }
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
        const fixedCalls = visible.filter((call) => call.costWindow === "fixed").length;
        const windowCountsText = (peak, offPeak, fixed) => {
          const parts = [];
          if (peak + offPeak > 0) parts.push(`高峰 ${peak} · 空闲 ${offPeak}`);
          if (fixed > 0) parts.push(`固定价 ${fixed}`);
          return parts.join(" · ");
        };
        const instinctLane = laneView === "instinct";
        const budget = budgetOf(budgetKey);
        const usedShare = budget > 0 ? (totalCost / budget) * 100 : 0;
        const overBudget = budget > 0 && totalCost > budget;
        if (budget > 0) {
          budgetUsed.textContent = `已用 ${usedShare < 10 ? usedShare.toFixed(1) : usedShare.toFixed(0)}%`;
          budgetUsed.classList.toggle("over-budget", overBudget);
          budgetMeter.hidden = false;
          budgetFill.style.width = `${Math.min(100, usedShare)}%`;
          budgetFill.style.background = overBudget ? "var(--usage-over, #dc2626)" : "var(--usage-miss, #FF9F1C)";
        } else {
          budgetUsed.textContent = "未设置预算";
          budgetUsed.classList.add("muted");
          budgetMeter.hidden = false;
          budgetFill.style.width = "0%";
          budgetFill.style.background = "var(--dsw-alias-border-l3, var(--border, #cbd5e1))";
        }
        // 费用面板的刻度基准：悬停里用同一套数，方便对照「这次是均值的几倍、有没有出界」。
        const costScale = costScaleOf(visible);
        const meanCost = costScale.mean;
        const makeInfoCard = (kind, title, subtitle) => {
          const card = document.createElement("section");
          card.className = `usage-info-card ${kind}`;
          const head = document.createElement("div");
          head.className = "usage-info-head";
          const titleNode = document.createElement("span");
          titleNode.className = "usage-info-title";
          titleNode.textContent = title;
          const subNode = document.createElement("span");
          subNode.className = "usage-info-sub";
          subNode.textContent = subtitle ?? "";
          head.append(titleNode, subNode);
          const grid = document.createElement("div");
          grid.className = "usage-info-grid";
          card.append(head, grid);
          return { card, head, sub: subNode, grid };
        };
        const makeInfoCell = (label, value, note, detail) => {
          const cell = document.createElement("div");
          cell.className = "usage-info-cell";
          const labelNode = document.createElement("span");
          labelNode.className = "usage-info-label";
          labelNode.textContent = label;
          const valueNode = document.createElement("strong");
          valueNode.className = "usage-info-value";
          valueNode.textContent = value;
          cell.append(labelNode, valueNode);
          if (note) {
            const noteNode = document.createElement("small");
            noteNode.className = "usage-info-note";
            noteNode.textContent = note;
            cell.append(noteNode);
          }
          cell.title = [label, value, detail ?? note ?? ""].filter(Boolean).join(" · ");
          return { cell, valueNode };
        };
        const summaryRow = document.createElement("div");
        summaryRow.className = "usage-summary-row";
        const overview = makeInfoCard(
          "usage-overview",
          "累计统计",
          isDsh ? "全部调用" : laneView === "instinct" ? "直觉层" : laneView === "all" ? "主意识 + 直觉层" : "主意识",
        );
        overview.grid.classList.add("usage-info-grid-6");
        const overviewCells = [
          makeInfoCell(
            t("usageCalls"),
            String(visible.length),
            windowCountsText(peakCalls, offPeakCalls, fixedCalls) || "每次模型调用一根柱",
            `每次模型调用一根柱 · ${windowCountsText(peakCalls, offPeakCalls, fixedCalls) || "未配置时段价"}`,
          ),
          makeInfoCell(totalLabel, `${formatNumber(totalIcp)} ${UNIT}`, "柱内为单次用量"),
          makeInfoCell(
            costTitle("费用"),
            hasCost ? costDisplayText(totalCost) : "—",
            hasCost ? "按单次调用计费" : "这个模型还没配价目",
            hasCost
              ? [
                  "按单次调用计费",
                  budget > 0 ? `预算 ${costDisplayText(budget)} · 已用 ${usedShare < 10 ? usedShare.toFixed(1) : usedShare.toFixed(0)}%` : "",
                  windowCountsText(peakCalls, offPeakCalls, fixedCalls),
                ].filter(Boolean).join(" · ")
              : "这个模型还没配价目（pricing.json）",
          ),
          makeInfoCell(
            t("usageBillable"),
            `${formatNumber(billableTotal)} ${UNIT}`,
            `占总量 ${billableShare < 10 ? billableShare.toFixed(1) : billableShare.toFixed(0)}%`,
            `占总量 ${billableShare < 10 ? billableShare.toFixed(1) : billableShare.toFixed(0)}%（未命中缓存的输入 + 输出，真正按全价计费的部分）`,
          ),
          makeInfoCell(
            t("usageCache"),
            instinctLane ? "—" : `${cacheRate}%`,
            instinctLane ? "直觉层不适用" : `${formatNumber(cachedTotal)} / ${formatNumber(contextTotal)}`,
            instinctLane
              ? "直觉层调用不带经验文档前缀，不参与缓存命中统计与归因。"
              : `命中 ${formatNumber(cachedTotal)} / 输入合计 ${formatNumber(contextTotal)} ${UNIT} · 最近一次 ${lastRate}%`,
          ),
          makeInfoCell(
            t("usageContext"),
            instinctLane
              ? "—"
              : `${formatNumber(lastCall?.context ?? 0)} ${UNIT}${lastCall && contextLimit ? `（${Math.min(100, Math.round((lastCall.context / contextLimit) * 100))}%）` : ""}`,
            instinctLane
              ? "不进入角色上下文"
              : contextLimit ? `${formatNumber(lastCall?.context ?? 0)} / ${formatNumber(contextLimit)}` : "最后一次调用",
            instinctLane
              ? "直觉层调用不进入角色经验文档，也不计入上下文占用。"
              : contextLimit ? `${formatNumber(lastCall?.context ?? 0)} / ${formatNumber(contextLimit)} ${UNIT}（当前视图最后一次调用的输入上下文）` : "当前视图最后一次调用的输入上下文",
          ),
        ];
        for (const entry of overviewCells) overview.grid.append(entry.cell);
        if (overBudget) overviewCells[2].cell.classList.add("over-budget");
        summaryRow.append(overview.card);

        const selectionCard = makeInfoCard("usage-selection-card", "区间累计统计", `未选择 · 费用：${costUnitLabel()}`);
        selectionCard.grid.classList.add("usage-info-grid-5");
        const selectionClear = document.createElement("button");
        selectionClear.type = "button";
        selectionClear.className = "usage-selection-clear";
        selectionClear.textContent = "清除选区";
        selectionClear.disabled = true;
        selectionCard.head.append(selectionClear);
        selectionClear.addEventListener("click", () => clearSelection());
        const selectionFields = [
          ["cost", "费用合计"],
          ["avg", "均价"],
          ["share", "占视图费用"],
          ["billable", "有效用量"],
          ["billableShare", "占选区 token"],
          ["context", "输入"],
          ["cached", "缓存"],
          ["output", "输出"],
          ["peak", "峰/谷/固定"],
          ["priciest", "最贵一次"],
        ];
        const selectionCells = new Map();
        for (const [key, label] of selectionFields) {
          const cell = makeInfoCell(label, "—");
          selectionCells.set(key, cell.valueNode);
          selectionCard.grid.append(cell.cell);
        }
        summaryRow.append(selectionCard.card);
        // 聚合视图：告诉用户到底合并了哪些会话、有没有被截断。
        let scopeNote = null;
        if (scope === "today" || scope === "project" || scope === "all") {
          // 默认只显示「已合并 N 个会话/角色」，点开才列清单，不点不占地方。
          const unitWord = isDsh ? "会话" : "角色";
          scopeNote = document.createElement("details");
          scopeNote.className = "usage-scope-meta";
          const summary = document.createElement("summary");
          summary.textContent = `已合并 ${scopeMeta.sessions.length} 个${unitWord}`;
          scopeNote.append(summary);
          const list = document.createElement("ul");
          for (const item of scopeMeta.sessions) {
            const entry = document.createElement("li");
            if (isDsh) {
              const shortId = String(item.id).replace(/^session-/, "").slice(0, 8);
              entry.textContent = `${item.label || "（无用户消息）"}（${shortId}）`;
            } else {
              entry.textContent = item.label || String(item.id);
            }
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
        // 选区信息在固定卡片里更新：无选区也保持固定高度，不挤压下方图表。
        let updateSelectionBar;
        /** 按当前 selection 更新选区卡片：没有选区或 0 个调用时全部显示「—」。 */
        updateSelectionBar = () => {
          const items = itemsInSelection(selection);
          const stats = items.length > 0 ? selectionStats(items) : null;
          if (stats === null) {
          selectionCard.sub.textContent = `未选择 · 费用：${costUnitLabel()}`;
            selectionClear.disabled = true;
            selectionCard.card.classList.add("empty");
            for (const node of selectionCells.values()) node.textContent = "—";
            return;
          }
          selectionCard.sub.textContent = `已选 #${stats.first.index} ~ #${stats.last.index} · ${stats.count} 次 · 费用：${costUnitLabel()}`;
          selectionClear.disabled = false;
          selectionCard.card.classList.remove("empty");
          const share = totalCost > 0 ? (stats.sumCost / totalCost) * 100 : 0;
          const setCell = (key, value) => {
            const node = selectionCells.get(key);
            if (node) node.textContent = value;
          };
          setCell("cost", stats.sumCost > 0 ? costDisplayText(stats.sumCost) : "—");
          setCell("avg", stats.sumCost > 0 ? costDisplayText(stats.avgCost) : "—");
          setCell("share", stats.sumCost > 0 ? `${share < 0.1 ? "<0.1" : share.toFixed(1)}%` : "—");
          setCell("billable", `${formatNumber(stats.sumBillable)} ${UNIT}`);
          setCell("billableShare", `${stats.billableShare < 10 ? stats.billableShare.toFixed(1) : stats.billableShare.toFixed(0)}%`);
          setCell("context", formatNumber(stats.sumContext));
          setCell("cached", formatNumber(stats.sumCached));
          setCell("output", formatNumber(stats.sumOutput));
          setCell(
            "peak",
            stats.peak + stats.offPeak + (stats.fixed ?? 0) > 0
              ? `${stats.peak}/${stats.offPeak}/${stats.fixed ?? 0}`
              : "—",
          );
          setCell(
            "priciest",
            stats.priciest && Number(stats.priciest.costUsd) > 0
              ? `#${stats.priciest.index} ${costDisplayText(stats.priciest.costUsd)}`
              : "—",
          );
        };
        let detailCall = null;
        let detailRequestToken = 0;
        let detailLeft = null;
        let detailTop = null;
        try {
          const saved = JSON.parse(readStorage(`${STORAGE_PREFIX}:detail-position`) ?? "null");
          if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
            detailLeft = saved.left;
            detailTop = saved.top;
          }
        } catch {
          // 旧位置损坏就用默认位置。
        }
        const tooltip = document.createElement("div");
        tooltip.className = "usage-tooltip";
        tooltip.hidden = true;
        container.append(tooltip);
        const syncDetailLayout = () => {
          if (viewMode) container.classList.toggle("has-detail", !tooltip.hidden);
        };
        const detailToggle = document.createElement("button");
        detailToggle.type = "button";
        detailToggle.className = "usage-export";
        detailToggle.textContent = "详情";
        detailToggle.title = viewMode
          ? "显示/隐藏右侧单次调用信息"
          : "显示/隐藏单次调用信息悬浮窗（点击柱子查看，窗口可拖动）";
        detailToggle.disabled = true;
        controls.insertBefore(detailToggle, exportBox);
        const setDetailVisible = (visible) => {
          tooltip.hidden = !visible;
          detailToggle.textContent = visible ? "隐藏详情" : "详情";
          syncDetailLayout();
        };
        const hideDetail = () => setDetailVisible(false);
        /** 悬浮窗口的位置：拖动后记住；默认靠右上，限制在视口内。 */
        const applyDetailPosition = () => {
          if (viewMode) return;
          const width = tooltip.offsetWidth || 440;
          const maxLeft = Math.max(8, window.innerWidth - width - 8);
          const maxTop = Math.max(8, window.innerHeight - 60);
          const left = Number.isFinite(detailLeft) ? detailLeft : window.innerWidth - width - 24;
          const top = Number.isFinite(detailTop) ? detailTop : 72;
          tooltip.style.left = `${Math.min(Math.max(8, left), maxLeft)}px`;
          tooltip.style.top = `${Math.min(Math.max(8, top), maxTop)}px`;
        };
        detailToggle.addEventListener("click", () => {
          if (!tooltip.hidden) {
            hideDetail();
            return;
          }
          if (!detailCall) return;
          tooltip.hidden = false;
          detailToggle.textContent = "隐藏详情";
          syncDetailLayout();
          applyDetailPosition();
        });
        // 点柱子后常驻的归因明细：悬停浮层会跟指针跑，点开的那一条需要一个不跑的落点。
        const cacheDetail = document.createElement("div");
        cacheDetail.className = "usage-cache-detail";
        cacheDetail.hidden = true;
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
        // ---- 选区（框选）状态：都用 layout 坐标存，不是像素 ----
        // 存 layout 坐标的原因是 draw() 每次都重建 SVG，只有把选区存在闭包里、
        // 每次按当前 viewStart/viewEnd 重新换算像素，缩放/平移后选区才会跟着柱走。
        let selection = null;      // { start, end }，两端可交换，null 表示没有选区
        let cacheFocus = null;     // 归因原因筛选：只高亮命中该原因（或正常首轮）的柱子
        let cachePickId = null;    // 在某个原因下具体选中的那一次调用（密集柱子时用列表精确选）
        let selectedCallId = null; // 最近点击/聚焦的调用：图上给明确的描边和标签
        let cachePicker = null;    // 选中原因后的具体调用清单
        let selDragging = false;   // 是否正在框选
        let selAnchor = null;      // 框选起点（layout 坐标）
        let selMoved = false;      // 按下后是否真的拖动过（没拖动就松开 = 点击空白 = 清除）
        /**
         * 选区内的调用：按「柱中心点落在选区横坐标内」归属。
         * 注意不要复用 visibleItems 的判定（那是「柱子与视图有交集」），两者语义不同。
         * selection 为 null / 两端相等 / 一个都没落进来都返回空数组，不抛错。
         */
        const itemsInSelection = (sel) => {
          if (!sel || !Number.isFinite(sel.start) || !Number.isFinite(sel.end)) return [];
          const lo = Math.min(sel.start, sel.end);
          const hi = Math.max(sel.start, sel.end);
          if (hi - lo < 1e-9) return [];
          return layout.items.filter((item) => {
            const center = item.start + 0.5;
            return center >= lo && center <= hi;
          });
        };
        /**
         * 选区统计：纯函数，只读传入的 items 与视图总费用。
         * 费用相关项在没有价目（sumCost === 0）时由调用方显示「—」。
         */
        const selectionStats = (items) => {
          const list = Array.isArray(items) ? items : [];
          const callList = list.map((item) => item.call);
          const count = callList.length;
          if (count === 0) return { count: 0 };
          const sumCost = callList.reduce((sum, call) => sum + (Number(call.costUsd) || 0), 0);
          const sumBillable = callList.reduce((sum, call) => sum + billableOf(call), 0);
          const sumTotal = callList.reduce((sum, call) => sum + call.total, 0);
          const sumContext = callList.reduce((sum, call) => sum + call.context, 0);
          const sumCached = callList.reduce((sum, call) => sum + call.cached, 0);
          const sumOutput = callList.reduce((sum, call) => sum + call.reasoning + call.answer, 0);
          const peak = callList.filter((call) => call.costWindow === "peak").length;
          const offPeak = callList.filter((call) => call.costWindow === "offPeak").length;
          const fixed = callList.filter((call) => call.costWindow === "fixed").length;
          let priciest = null;
          for (const call of callList) {
            if (!priciest || (Number(call.costUsd) || 0) > (Number(priciest.costUsd) || 0)) priciest = call;
          }
          return {
            count,
            first: callList[0],
            last: callList[count - 1],
            sumCost,
            avgCost: sumCost / count,
            sumBillable,
            billableShare: sumTotal > 0 ? (sumBillable / sumTotal) * 100 : 0,
            sumContext,
            sumCached,
            sumOutput,
            peak,
            offPeak,
            fixed,
            priciest,
          };
        };
        /** 清空选区：所有触发点都走这里，避免四处各写一遍。 */
        const clearSelection = () => {
          if (selection === null && !selDragging) return;
          selection = null;
          selDragging = false;
          selAnchor = null;
          selMoved = false;
          scheduleDraw();
          updateSelectionBar();
        };
        /**
         * 指针 → SVG 用户坐标（viewBox 坐标）。
         * 用 getScreenCTM().inverse() 而不是按 rect 比例算，是因为 rect 含左右边距，
         * 直接按比例算会把选区错位到柱子之外（现有平移就有这个轻微误差，这里不复制它）。
         */
        const pointerPoint = (event) => {
          const svg = chartWrap.querySelector("svg");
          if (!svg || typeof svg.getScreenCTM !== "function") return null;
          const matrix = svg.getScreenCTM();
          if (!matrix) return null;
          try {
            return new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
          } catch {
            return null;
          }
        };
        /**
         * 指针横坐标 → layout 坐标（调用序号轴）。
         * 先把 SVG 坐标按左边距与绘图宽度归一成 0~1，再映射到 [viewStart, viewEnd]，
         * 最后夹回当前视图内（选区不允许超出可见范围）。
         */
        const xToPosition = (event) => {
          const point = pointerPoint(event);
          if (!point) return null;
          const left = CHART_MARGIN.left;
          const plotWidth = CHART_WIDTH - left - CHART_MARGIN.right;
          const fx = clamp((point.x - left) / Math.max(1e-6, plotWidth), 0, 1);
          return clamp(viewStart + fx * (viewEnd - viewStart), viewStart, viewEnd);
        };
        /**
         * 指针落在哪条带上：
         * - "token"：token 主图区（含上方留白），走平移；
         * - "cost" / "billable"：两条可框选的带；
         * - null：其他区域（轴区、边距），什么都不做。
         * 费用带在没有价目时几何位置仍然占着，这里返回 "cost"，但调用方会再查
         * showCost 决定是否真的响应——这样就不会误判成 token 带平移。
         */
        const bandAt = (event) => {
          const point = pointerPoint(event);
          if (!point) return null;
          const geo = bandLayout(CHART_HEIGHT, CHART_MARGIN);
          const left = CHART_MARGIN.left;
          const right = CHART_WIDTH - CHART_MARGIN.right;
          if (point.x < left || point.x > right) return null;
          if (point.y >= geo.stripTop && point.y <= geo.stripTop + geo.stripHeight) return "billable";
          if (point.y >= geo.costTop && point.y <= geo.costTop + geo.costHeight) return "cost";
          if (point.y >= 0 && point.y <= geo.plotBottom) return "token";
          return null;
        };
        const draw = () => {
          chartWrap.textContent = "";
          chartWrap.append(renderChart(visible, {
            start: viewStart,
            end: viewEnd,
            bottom: viewBottom,
            top: viewTop,
            selection,
            cacheFocus,
            cachePickId,
            selectedCallId,
          }));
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
          // 滚轮只响应最上面的 token 主图；费用带、有效用量带、边距和轴文字都让页面正常滚动。
          if (bandAt(event) !== "token") return;
          event.preventDefault();
          // 缩放会改变横轴范围，旧选区不再对应原来的调用，直接清掉。
          if (selection !== null) {
            selection = null;
            updateSelectionBar();
          }
          // 不同设备的 deltaY 单位不同（像素 / 行 / 页），先归一成像素。
          // Windows 上 Alt+滚轮常被浏览器转成横向 deltaX，这里一并接住，否则
          // “按住 Alt 只缩放宽度”在部分鼠标/浏览器组合下会完全没有反应。
          const rawDelta = event.altKey === true && event.deltaY === 0 ? event.deltaX : event.deltaY;
          const delta = rawDelta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 240 : 1);
          if (!Number.isFinite(delta) || delta === 0) return;
          if (animationFrame !== null) {
            cancelAnimationFrame(animationFrame);
            animationFrame = null;
          }
          // 用和点选、框选同一套 SVG 坐标，把“指针下的那一根调用”当作缩放中心；
          // 不能直接拿整个容器的 clientX，否则左侧 y 轴和右边距会把缩放锚点带偏。
          const point = pointerPoint(event);
          if (!point) return;
          const plotLeft = CHART_MARGIN.left;
          const plotWidth = CHART_WIDTH - plotLeft - CHART_MARGIN.right;
          const fx = clamp((point.x - plotLeft) / Math.max(1e-6, plotWidth), 0, 1);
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
        // 拖动平移后松手也会触发 click；用这个标记把“点一下柱子”和“拖了一下”分开。
        let clickMoved = false;
        let dragX = 0;
        let dragY = 0;
        let dragStart = 0;
        let dragBottom = 0;
        let dragTop = 0;
        chartWrap.addEventListener("wheel", zoom, { passive: false });
        chartWrap.addEventListener("pointerdown", (event) => {
          const band = bandAt(event);
          // 费用带位置：有价目时框选，没有价目时这块位置什么都不做
          // （不能落到 token 带平移里，也不能当成框选，因为看不到任何费用柱）。
          if (band === "cost" || band === "billable") {
            if (band === "cost" && !visible.some((call) => Number(call.costUsd) > 0)) return;
            const position = xToPosition(event);
            if (position === null) return;
            selDragging = true;
            selAnchor = position;
            selMoved = false;
            window.getSelection?.()?.removeAllRanges?.();
            chartWrap.setPointerCapture?.(event.pointerId);
            event.preventDefault();
            return;
          }
          if (band !== "token") return;
          // token 带上按下就丢掉旧选区：框选区只对「上一次框出来的那段」有意义，
          // 用户改在 token 带上操作（哪怕只是点一下空白），都说明不再看那段选区了。
          if (selection !== null) {
            selection = null;
            updateSelectionBar();
            scheduleDraw();
          }
          dragging = true;
          clickMoved = false;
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
          if (!dragging && !selDragging) {
            const band = bandAt(event);
            chartWrap.style.cursor = band === "cost" || band === "billable" ? "crosshair" : "";
          }
          if (selDragging) {
            const position = xToPosition(event);
            if (position === null) return;
            if (Math.abs(position - selAnchor) > 0.05) selMoved = true;
            selection = {
              start: Math.min(selAnchor, position),
              end: Math.max(selAnchor, position),
            };
        // 框选时合并帧重画（SVG 全量重建很贵）。
        scheduleDraw();
            updateSelectionBar();
            return;
          }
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
          // 平移了就把选区清掉：选区是「当前视图里的一段」，视图动了它就没意义了。
          if (Math.abs(dragX - event.clientX) > 2) {
            selection = null;
            clickMoved = true;
          }
          draw();
          if (selection === null) updateSelectionBar();
        };
        chartWrap.addEventListener("pointermove", handleDrag);
        chartWrap.addEventListener("mousemove", handleDrag);
        chartWrap.addEventListener("pointerleave", () => {
          chartWrap.style.cursor = "";
        });
        const stopDrag = () => {
          if (selDragging) {
            selDragging = false;
            // 按下后没拖动就松开 = 点击空白 = 清除选区。
            if (!selMoved) selection = null;
            selAnchor = null;
            selMoved = false;
            if (!selection) updateSelectionBar();
            else scheduleDraw();
          }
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
            const byGroup = visible.find((item) => String(item.index) === group.getAttribute("data-call-index"));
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
        let hoveredBarKey = null;
        let hoveredBarNodes = [];
        const clearHoveredBars = () => {
          for (const group of hoveredBarNodes) group.classList.remove("usage-bar-hover-on");
          hoveredBarNodes = [];
          hoveredBarKey = null;
        };
        const highlightHoveredBars = (call) => {
          const key = String(call.index);
          if (hoveredBarKey === key && hoveredBarNodes.length > 0 && hoveredBarNodes.every((group) => group.isConnected)) return;
          clearHoveredBars();
          hoveredBarNodes = [...chartWrap.querySelectorAll("g[data-call-index]")].filter(
            (group) => group.getAttribute("data-call-index") === key,
          );
          for (const group of hoveredBarNodes) group.classList.add("usage-bar-hover-on");
          hoveredBarKey = key;
        };
        const ensureChartHoverTip = () => {
          if (chartHoverTip && chartHoverTip.isConnected) return chartHoverTip;
          chartHoverTip = document.createElement("div");
          chartHoverTip.className = "usage-chart-hover-tip";
          chartHoverTip.hidden = true;
          chartHoverTip.setAttribute("aria-hidden", "true");
          document.body.append(chartHoverTip);
          return chartHoverTip;
        };
        const hideChartHoverTip = () => {
          if (chartHoverTip) chartHoverTip.hidden = true;
          clearHoveredBars();
        };
        const showChartHoverTip = (call, event) => {
          const tip = ensureChartHoverTip();
          const key = String(call.index);
          if (tip.dataset.callKey !== key) {
            const index = document.createElement("strong");
            index.textContent = `#${call.index}`;
            const when = document.createElement("span");
            when.textContent = dateTimeText(call.at) || String(call.time ?? "");
            tip.replaceChildren(index, when);
            tip.dataset.callKey = key;
            delete tip.dataset.peakKey;
          }
          tip.hidden = false;
          highlightHoveredBars(call);
          const rect = { width: tip.offsetWidth, height: tip.offsetHeight };
          let left = event.clientX + 14;
          let top = event.clientY + 14;
          if (left + rect.width > window.innerWidth - 8) left = Math.max(8, event.clientX - rect.width - 14);
          if (top + rect.height > window.innerHeight - 8) top = Math.max(8, event.clientY - rect.height - 14);
          tip.style.left = `${left}px`;
          tip.style.top = `${top}px`;
        };
        const showPeakBoundaryTip = (kind, event) => {
          const tip = ensureChartHoverTip();
          const key = `peak:${kind}`;
          if (tip.dataset.peakKey !== key) {
            const text = document.createElement("strong");
            text.textContent = kind === "peak" ? "DeepSeek 价格进入高峰价格" : "DeepSeek 价格进入低谷价格";
            tip.replaceChildren(text);
            tip.dataset.peakKey = key;
            delete tip.dataset.callKey;
          }
          tip.hidden = false;
          clearHoveredBars();
          const rect = { width: tip.offsetWidth, height: tip.offsetHeight };
          let left = event.clientX + 14;
          let top = event.clientY + 14;
          if (left + rect.width > window.innerWidth - 8) left = Math.max(8, event.clientX - rect.width - 14);
          if (top + rect.height > window.innerHeight - 8) top = Math.max(8, event.clientY - rect.height - 14);
          tip.style.left = `${left}px`;
          tip.style.top = `${top}px`;
        };
        const updateChartHoverTip = (event) => {
          if (dragging || selDragging) {
            hideChartHoverTip();
            return;
          }
          const boundary = event.target && typeof event.target.closest === "function"
            ? event.target.closest("[data-peak-boundary]")
            : null;
          if (boundary) {
            showPeakBoundaryTip(boundary.getAttribute("data-peak-boundary"), event);
            return;
          }
          const call = callAtPointer(event);
          if (!call) {
            hideChartHoverTip();
            return;
          }
          showChartHoverTip(call, event);
        };
        chartWrap.addEventListener("pointermove", updateChartHoverTip);
        chartWrap.addEventListener("pointerleave", hideChartHoverTip);
        /** DSH 请求存档：按会话、调用事件时间和用途定位该次调用的 git 存档。 */
        const loadArchiveContext = async (target, call, requestToken, moreTarget = null) => {
          if (name) return;
          const session = String(call.session || store.sessionId || "");
          if (!session || !(Number(call.at) > 0)) return;
          const box = document.createElement("div");
          box.className = "usage-cache-context usage-archive-context";
          const title = document.createElement("span");
          title.className = "usage-archive-title";
          title.textContent = "请求存档";
          const status = document.createElement("span");
          status.className = "usage-archive-status";
          status.textContent = "正在查找本次调用…";
          box.append(title, status);
          target.append(box);
          const showStatus = (text) => {
            status.hidden = false;
            status.textContent = text;
          };
          const query = new URLSearchParams({
            session,
            time: String(call.at),
            kind: call.kind === "compaction" ? "compaction" : "chat",
            provider: String(call.provider ?? ""),
            model: String(call.model ?? ""),
          });
          try {
            const response = await fetch(`/dsh-token-cost-usage/context-archive?${query.toString()}&format=meta`, { cache: "no-store" });
            const payload = await response.json().catch(() => null);
            if (requestToken !== detailRequestToken || !box.isConnected) return;
            if (!response.ok || !payload || payload.available !== true) {
              status.textContent = payload?.reason || "没有找到本次调用的请求存档（只有启用存档后的新调用才有）";
              return;
            }
            status.hidden = true;
            const action = (label, hint, onClick) => {
              const button = document.createElement("button");
              button.type = "button";
              button.className = "usage-archive-action";
              button.textContent = label;
              button.title = hint;
              button.addEventListener("click", onClick);
              return button;
            };
            const showOpenApps = (button, path, apps) => {
              const chooser = document.createElement("span");
              chooser.className = "usage-archive-open-pick";
              const select = document.createElement("select");
              select.className = "usage-archive-select";
              select.title = "选择本机应用打开；Typora 打不开长文档时换一个应用";
              select.setAttribute("aria-label", "选择打开 Markdown 的本机应用");
              for (const app of apps) {
                const option = document.createElement("option");
                option.value = String(app.id);
                option.textContent = `${app.name}${app.default ? "（默认）" : ""}`;
                select.append(option);
              }
              const preferred = apps.find((app) => app.default) ?? apps[0];
              if (preferred) select.value = String(preferred.id);
              const openButton = document.createElement("button");
              openButton.type = "button";
              openButton.className = "usage-archive-action";
              openButton.textContent = "打开";
              openButton.title = "用所选应用打开本次请求的 Markdown 存档";
              openButton.addEventListener("click", async () => {
                if (openButton.disabled) return;
                openButton.disabled = true;
                try {
                  const opened = await openLocalFile(path, select.value);
                  if (!opened || opened.ok !== true) throw new Error(opened?.reason || "本机打开失败");
                  status.hidden = true;
                } catch (error) {
                  showStatus(`本机打开失败：${error instanceof Error ? error.message : String(error)}`);
                } finally {
                  openButton.disabled = false;
                }
              });
              chooser.append(select, openButton);
              const label = document.createElement("span");
              label.className = "usage-archive-status";
              label.textContent = "MD 打开方式：";
              chooser.prepend(label);
              button.replaceWith(chooser);
            };
            const jsonQuery = new URLSearchParams(query);
            jsonQuery.set("format", "json");
            const jsonLink = document.createElement("a");
            jsonLink.href = `/dsh-token-cost-usage/context-archive?${jsonQuery.toString()}`;
            jsonLink.target = "_blank";
            jsonLink.rel = "noopener";
            jsonLink.textContent = viewMode ? "JSON" : "原始请求（JSON）";
            jsonLink.title = viewMode
              ? "JSON格式完全对应原始请求，MD格式有少量渲染适配"
              : "在浏览器查看这次调用实际发送的请求对象原文";
            if (viewMode) jsonLink.className = "usage-archive-json";
            const mdButton = action(
              typeof openDshPreview === "function"
                ? (viewMode ? "MD" : "查看请求上下文（MD）")
                : (viewMode ? "MD" : "本次请求上下文（MD）"),
              viewMode
                ? "JSON格式完全对应原始请求，MD格式有少量渲染适配"
                : typeof openDshPreview === "function"
                ? "在 DSH 侧边预览中打开本次请求的 Markdown；长文档可直接在内置预览里看，需要外部应用时用预览顶部的打开方式"
                : "选择本机应用打开这次调用实际发送的请求对象（可读 Markdown）；Typora 打不开长文档时换一个应用",
              async () => {
                if (mdButton.disabled) return;
                mdButton.disabled = true;
                try {
                  const localResponse = await fetch(
                    `/dsh-token-cost-usage/context-archive?${query.toString()}&format=local&file=md`,
                    { cache: "no-store" },
                  );
                  const local = await localResponse.json().catch(() => null);
                  if (!localResponse.ok || !local || local.available !== true) {
                    throw new Error(local?.reason || "请求存档不可用");
                  }
                  if (typeof openDshPreview === "function" && openDshPreview(session, local.path)) {
                    setOpen(false);
                    hideDetail();
                    return;
                  }
                  let apps = [];
                  if (typeof listLocalApps === "function") {
                    try {
                      apps = await listLocalApps(local.path);
                    } catch {
                      apps = [];
                    }
                  }
                  if (!Array.isArray(apps)) apps = [];
                  if (apps.length > 1) {
                    showOpenApps(mdButton, local.path, apps);
                    status.hidden = true;
                    return;
                  }
                  if (typeof openLocalFile !== "function") {
                    throw new Error("当前宿主没有提供本机打开能力");
                  }
                  const opened = await openLocalFile(local.path, apps.length === 1 ? apps[0].id : undefined);
                  if (!opened || opened.ok !== true) throw new Error(opened?.reason || "本机打开失败");
                  status.hidden = true;
                } catch (error) {
                  showStatus(`本机打开失败：${error instanceof Error ? error.message : String(error)}`);
                } finally {
                  mdButton.disabled = false;
                }
              },
            );
            if (viewMode) mdButton.classList.add("usage-archive-md");
            if (viewMode) {
              const requestRow = document.createElement("div");
              requestRow.className = "usage-request-row";
              const requestLabel = document.createElement("span");
              requestLabel.className = "usage-request-label";
              requestLabel.textContent = "上下文全文";
              requestLabel.title = "JSON格式完全对应原始请求，MD格式有少量渲染适配";
              const requestActions = document.createElement("div");
              requestActions.className = "usage-request-actions";
              requestActions.append(mdButton, jsonLink);
              requestRow.append(requestLabel, requestActions);
              box.append(requestRow);
            } else {
              box.append(mdButton, jsonLink);
            }
            const earlierCalls = [];
            if (Array.isArray(visible)) {
              const at = visible.indexOf(call);
              const callSession = String(call.session || store.sessionId || "");
              for (let index = at - 1; index >= 0; index -= 1) {
                const candidate = visible[index];
                if (candidate && String(candidate.session || store.sessionId || "") === callSession) {
                  earlierCalls.push(candidate);
                }
              }
            }
            if (earlierCalls.length > 0) {
              const archiveCompareQuery = (previousCall, targetFormat) => {
                const params = new URLSearchParams(query);
                params.set("format", targetFormat);
                params.set("previousSession", String(previousCall.session || store.sessionId || session));
                params.set("previousTime", String(previousCall.at));
                params.set("previousKind", previousCall.kind === "compaction" ? "compaction" : "chat");
                params.set("previousProvider", String(previousCall.provider ?? ""));
                params.set("previousModel", String(previousCall.model ?? ""));
                return params;
              };
              const versionSelect = document.createElement("select");
              versionSelect.className = "usage-archive-select";
              versionSelect.title = "选择要对比的历史调用";
              versionSelect.setAttribute("aria-label", "选择要对比的历史调用");
              earlierCalls.forEach((candidate, index) => {
                const option = document.createElement("option");
                option.value = String(index);
                option.textContent = viewMode ? `#${candidate.index}` : `#${candidate.index} · ${candidate.time}`;
                if (viewMode) option.title = `#${candidate.index} · ${candidate.time}`;
                versionSelect.append(option);
              });
              const summary = document.createElement("div");
              summary.className = "usage-archive-summary";
              const fillSummaryFacts = (diffPayload, previousIndex) => {
                summary.textContent = "";
                const percentText = (value) => {
                  const number = Number(value);
                  if (!Number.isFinite(number)) return "—";
                  return number.toFixed(1).replace(/\.0$/, "");
                };
                const estimate = diffPayload.estimate;
                const createChangeBar = (percentValue) => {
                  const bar = document.createElement("div");
                  bar.className = "usage-change-bar";
                  const track = document.createElement("div");
                  track.className = "usage-change-track";
                  const segmentDefs = [
                    { key: "system", label: "系统提示词", color: "var(--usage-system, #D9BE9A)" },
                    { key: "tools", label: "工具", color: "var(--usage-tools, #D2F3E4)" },
                    { key: "history", label: "历史", color: "var(--usage-history, #FFF1B8)" },
                  ];
                  const segments = Array.isArray(call.segments) ? call.segments : [];
                  const counts = segmentDefs.map((def) => {
                    const found = segments.find((segment) => segment && segment.key === def.key);
                    return Math.max(0, Number(found?.tokens) || 0);
                  });
                  const total = counts.reduce((sum, count) => sum + count, 0);
                  segmentDefs.forEach((def, index) => {
                    const part = document.createElement("span");
                    part.className = "usage-change-segment";
                    part.style.background = def.color;
                    if (total > 0) part.style.width = `${(counts[index] / total) * 100}%`;
                    part.title = total > 0 ? `${def.label}：${formatNumber(counts[index])} token` : def.label;
                    track.append(part);
                  });
                  bar.append(track);
                  const marker = document.createElement("span");
                  marker.className = "usage-change-marker";
                  const clamped = Math.min(100, Math.max(0, Number(percentValue) || 0));
                  marker.style.left = `${clamped}%`;
                  marker.title = `首个变化位于 ${percentText(clamped)}%`;
                  bar.append(marker);
                  return bar;
                };
                if (diffPayload.identical) {
                  const noChange = document.createElement("div");
                  noChange.className = "usage-archive-first-change";
                  noChange.textContent = "上下文完全一致，没有变化";
                  summary.append(noChange);
                } else if (diffPayload.firstChange) {
                  const first = diffPayload.firstChange;
                  const firstLine = document.createElement("div");
                  firstLine.className = "usage-archive-first-change usage-change-row";
                  const percent = estimate && Number.isFinite(Number(estimate.percent))
                    ? `${percentText(estimate.percent)}%`
                    : "未知";
                  const firstText = document.createElement("span");
                  firstText.className = "usage-change-title";
                  firstText.textContent = `首个变化位于 ${percent}`;
                  const tokenText = estimate
                    && Number.isFinite(Number(estimate.prefixTokens))
                    && Number.isFinite(Number(estimate.totalTokens))
                    ? `${formatNumber(Number(estimate.prefixTokens))}/${formatNumber(Number(estimate.totalTokens))} token`
                    : "";
                  firstText.title = `第 ${first.line}/${first.totalLines} 行${tokenText ? `，${tokenText}` : ""}，第 ${call.index} 次调用`;
                  firstLine.append(firstText);
                  if (estimate && Number.isFinite(Number(estimate.percent))) {
                    firstLine.append(createChangeBar(Number(estimate.percent)));
                  }
                  summary.append(firstLine);
                }
                const totalInput = Number(call.context ?? 0);
                const cachedInput = Math.min(totalInput, Math.max(0, Number(call.cached ?? 0)));
                if (totalInput > 0) {
                  const actual = (cachedInput / totalInput) * 100;
                  const actualText = percentText(actual);
                  const line = document.createElement("div");
                  line.className = "usage-archive-summary-line";
                  const expected = Number(estimate?.percent);
                  if (!diffPayload.identical && previousIndex === 0 && Number.isFinite(expected)) {
                    const delta = actual - expected;
                    line.textContent = Math.abs(delta) <= 2
                      ? `实际缓存命中${actualText}%，在预期范围内。`
                      : `实际缓存命中${actualText}%，${delta > 0 ? "高于" : "低于"}预估 ${Math.abs(delta).toFixed(1)} 个百分点。`;
                    line.title = `预估缓存命中 ${percentText(expected)}%，实际缓存命中 ${actualText}%`;
                  } else {
                    line.textContent = `实际缓存命中${actualText}%。`;
                  }
                  summary.append(line);
                }
              };
              const diffButton = action(
                viewMode ? "本地PyCharm" : "版本对比",
                "用 PyCharm 打开本次与所选调用的双栏对比；不可用时自动改用浏览器对比页",
                async () => {
                  if (diffButton.disabled) return;
                  const previousIndex = Number(versionSelect.value) || 0;
                  const previousCall = earlierCalls[previousIndex] ?? earlierCalls[0];
                  if (!previousCall) return;
                  diffButton.disabled = true;
                  showStatus("正在生成对比并打开…");
                    try {
                    const diffQuery = archiveCompareQuery(previousCall, "pycharm");
                    const diffResponse = await fetch(
                      `/dsh-token-cost-usage/context-archive?${diffQuery.toString()}`,
                      { cache: "no-store" },
                    );
                    const diffPayload = await diffResponse.json().catch(() => null);
                    if (!diffResponse.ok || !diffPayload || diffPayload.available !== true) {
                      throw new Error(diffPayload?.reason || "版本存档不可用");
                    }
                    fillSummaryFacts(diffPayload, previousIndex);
                    let launchMessage = "";
                    if (diffPayload.identical) {
                      launchMessage = "上下文一致，未生成对比";
                    } else if (diffPayload.launched) {
                      const toolName = diffPayload.launchedWith === "pycharm" ? "PyCharm" : "本机差异工具";
                      launchMessage = `已在 ${toolName} 打开双栏对比`;
                    } else {
                      let openedFallback = false;
                      let fallbackError = "";
                      if (diffPayload.fallback?.path && typeof openLocalFile === "function") {
                        try {
                          const opened = await openLocalFile(diffPayload.fallback.path);
                          openedFallback = Boolean(opened && opened.ok === true);
                          if (!openedFallback) fallbackError = opened?.reason || "本机打开失败";
                        } catch (error) {
                          fallbackError = error instanceof Error ? error.message : String(error);
                        }
                      }
                      if (openedFallback) {
                        launchMessage = "PyCharm 不可用，已打开内置对比页";
                      } else if (diffPayload.fallback?.path) {
                        launchMessage = `PyCharm 不可用，内置对比页打开失败：${fallbackError || "未知原因"}`;
                      } else {
                        launchMessage = `PyCharm 不可用，内置对比页也没有生成：${diffPayload.fallbackError || diffPayload.launchError || "未知原因"}`;
                      }
                    }
                    if (launchMessage) showStatus(launchMessage);
                    else status.hidden = true;
                  } catch (error) {
                    showStatus(`版本对比失败：${error instanceof Error ? error.message : String(error)}`);
                  } finally {
                    diffButton.disabled = false;
                  }
                },
              );
              if (viewMode) diffButton.classList.add("usage-archive-secondary");
              const builtinLink = document.createElement("a");
              builtinLink.className = "usage-archive-action";
              builtinLink.textContent = viewMode ? "内置对比器" : "内置对比";
              builtinLink.title = "在浏览器打开本次与所选调用的左右并排对比页";
              builtinLink.target = "_blank";
              builtinLink.rel = "noopener";
              const updateBuiltinLink = () => {
                const current = earlierCalls[Number(versionSelect.value)] ?? earlierCalls[0];
                if (!current) {
                  builtinLink.removeAttribute("href");
                  return;
                }
                versionSelect.title = `当前对比对象：#${current.index} · ${current.time}`;
                builtinLink.href = `/dsh-token-cost-usage/context-archive?${archiveCompareQuery(current, "html").toString()}`;
              };
              versionSelect.addEventListener("change", updateBuiltinLink);
              updateBuiltinLink();
              if (viewMode) {
                builtinLink.classList.add("usage-archive-primary");
                const compareRow = document.createElement("div");
                compareRow.className = "usage-request-row usage-request-compare";
                const compareLabel = document.createElement("span");
                compareLabel.className = "usage-request-label";
                compareLabel.textContent = "变化对比";
                const compareActions = document.createElement("div");
                compareActions.className = "usage-request-actions";
                compareActions.append(builtinLink, diffButton, versionSelect);
                compareRow.append(compareLabel, compareActions);
                box.append(compareRow, summary);
              } else {
                box.append(versionSelect, diffButton, builtinLink, summary);
              }
              if (viewMode) {
                const autoPrevious = earlierCalls[0];
                if (autoPrevious) {
                  void (async () => {
                    try {
                      const response = await fetch(
                        `/dsh-token-cost-usage/context-archive?${archiveCompareQuery(autoPrevious, "summary").toString()}`,
                        { cache: "no-store" },
                      );
                      const result = await response.json().catch(() => null);
                      if (requestToken !== detailRequestToken || !summary.isConnected) return;
                      if (!response.ok || !result || result.available !== true) return;
                      fillSummaryFacts(result, 0);
                    } catch {
                      // 自动摘要失败时留空，按钮仍可手动生成对比。
                    }
                  })();
                }
              }
            }
            const meta = document.createElement("span");
            meta.className = "usage-cache-context-id";
            meta.textContent = `存档 ${String(payload.commit ?? "").slice(0, 8)} · ${payload.time ?? ""}`;
            meta.title = payload.archivePath || "";
            if (moreTarget) moreTarget.append(meta);
            else box.append(meta);
          } catch {
            if (requestToken !== detailRequestToken || !box.isConnected) return;
            status.textContent = "请求存档查询失败";
          }
        };
        /** 本次/上次两份真实上下文快照的入口，供模型或脚本继续比对。 */
        const appendContextLinks = (target, call, requestToken, moreTarget = null) => {
          if (!name) {
            const summary = call.cacheTag?.analysis?.summary;
            if (summary) {
              const analysisBox = document.createElement("div");
              analysisBox.className = "usage-deep-analysis";
              analysisBox.textContent = `相邻请求对比：${summary}`;
              target.append(analysisBox);
            }
            void loadArchiveContext(target, call, requestToken, moreTarget);
            return;
          }
          const tag = call.cacheTag;
          if (!tag || !tag.turnId || !(Number(tag.round) > 0)) return;
          const contextBox = document.createElement("div");
          contextBox.className = "usage-cache-context";
          const contextLink = (label, turnId, round) => {
            if (!turnId || !Number.isInteger(Number(round)) || Number(round) <= 0) return null;
            const link = document.createElement("a");
            link.href = `/dsh-token-cost-usage/context-file?character=${encodeURIComponent(name)}&turnId=${encodeURIComponent(turnId)}&round=${Number(round)}&format=md`;
            link.target = "_blank";
            link.rel = "noopener";
            link.textContent = label;
            return link;
          };
          const currentLink = contextLink("本次上下文", tag.turnId, tag.round);
          const previousLink = contextLink("上次上下文", tag.previousTurnId, tag.previousRound);
          if (currentLink) contextBox.append(currentLink);
          if (previousLink) contextBox.append(previousLink);
          if (currentLink) {
            const both = document.createElement("a");
            both.href = `/dsh-token-cost-usage/cache-context?character=${encodeURIComponent(name)}&currentId=${encodeURIComponent(call.id ?? "")}`;
            both.target = "_blank";
            both.rel = "noopener";
            both.textContent = "两份文档（JSON）";
            both.title = "返回本次与上次的完整快照文档、文件路径和事件元数据，可供模型/脚本进一步比对";
            contextBox.append(both);
          }
          const idLine = document.createElement("span");
          idLine.className = "usage-cache-context-id";
          idLine.textContent = `调用 id：${call.id ?? ""}`;
          contextBox.append(idLine);
          target.append(contextBox);
          const analysisBox = document.createElement("div");
          analysisBox.className = "usage-deep-analysis";
          analysisBox.textContent = "正在对比两份上下文，生成用户可读的差异摘要…";
          target.append(analysisBox);
        };
        /** 原因未知的人工复核入口：保存后归因改写为【手动归因】并刷新面板。 */
        const appendManualAttributionEditor = (call, target = tooltip) => {
          const subject = name || store.sessionId;
          if (!subject || !call?.id) return;
          const box = document.createElement("div");
          box.className = "usage-manual-attribution";
          const title = document.createElement("strong");
          title.textContent = "原因未知：手动归因";
          const hint = document.createElement("p");
          hint.textContent = `写下真实原因，保存后这条归因会改为【手动归因】，并写入${name ? "角色" : "会话"}的覆盖表。`;
          const input = document.createElement("textarea");
          input.className = "usage-manual-input";
          input.rows = 2;
          input.placeholder = "例如：切换了温度参数，状态块变化导致缓存重算";
          const actions = document.createElement("div");
          actions.className = "usage-manual-actions";
          const save = document.createElement("button");
          save.type = "button";
          save.className = "usage-export";
          save.textContent = "保存为手动归因";
          const status = document.createElement("span");
          status.className = "usage-manual-status";
          save.addEventListener("click", async () => {
            const reason = input.value.trim();
            if (!reason) {
              status.textContent = "请先填写原因";
              input.focus();
              return;
            }
            save.disabled = true;
            status.textContent = "保存中…";
            try {
              const response = await fetch("/dsh-token-cost-usage/cache-attribution-override", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(name
                  ? { character: name, callId: call.id, reason }
                  : { session: store.sessionId, callId: call.id, reason }),
              });
              const payload = await response.json();
              if (!response.ok || payload?.available !== true) {
                throw new Error(payload?.reason || `HTTP ${response.status}`);
              }
              status.textContent = "已保存为【手动归因】，正在刷新…";
              await load();
            } catch (error) {
              save.disabled = false;
              status.textContent = `保存失败：${error instanceof Error ? error.message : String(error)}`;
            }
          });
          actions.append(save, status);
          box.append(title, hint, input, actions);
          target.append(box);
          return box;
        };
        const renderDetail = (call) => {
          if (!call) return;
          detailCall = call;
          detailRequestToken += 1;
          const requestToken = detailRequestToken;
          tooltip.textContent = "";
          // 固定悬浮窗的标题栏：拖动这里改变位置；关闭按钮只隐藏，不丢最后一份内容。
          const bar = document.createElement("div");
          bar.className = "usage-detail-head";
          const barTitle = document.createElement("span");
          barTitle.className = "usage-detail-title";
          barTitle.textContent = viewMode ? "单次调用信息" : "单次调用信息（拖动标题栏移动）";
          const close = document.createElement("button");
          close.type = "button";
          close.className = "usage-tooltip-close";
          close.textContent = "×";
          close.title = "关闭详情";
          close.setAttribute("aria-label", "关闭详情");
          close.addEventListener("click", (event) => {
            event.stopPropagation();
            hideDetail();
          });
          bar.append(barTitle, close);
          bar.addEventListener("pointerdown", (event) => {
            if (viewMode || event.button !== 0 || event.target === close) return;
            event.preventDefault();
            const rect = tooltip.getBoundingClientRect();
            const offsetX = event.clientX - rect.left;
            const offsetY = event.clientY - rect.top;
            const move = (moveEvent) => {
              detailLeft = moveEvent.clientX - offsetX;
              detailTop = moveEvent.clientY - offsetY;
              applyDetailPosition();
            };
            const up = () => {
              window.removeEventListener("pointermove", move);
              window.removeEventListener("pointerup", up);
              try {
                writeStorage(`${STORAGE_PREFIX}:detail-position`, JSON.stringify({ left: detailLeft, top: detailTop }));
              } catch {
                // 位置存不下不影响本次拖动。
              }
            };
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", up);
          });
          const detailGroup = (title, open) => {
            const details = document.createElement("details");
            details.className = "usage-tooltip-group";
            details.open = open;
            const summary = document.createElement("summary");
            summary.textContent = title;
            details.append(summary);
            return details;
          };
          tooltip.append(bar);
          const userText = String(call.userText ?? "")
            // DSH 把宿主附加的提醒拼在用户消息前面，悬停面板里只看用户自己说的话。
            .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
            .replace(/^##\s*本次用户消息[\s\S]*?###\s*\[[^\]]+\]\s*user[^\n]*:\s*/, "")
            .replace(/^```\w*\s*/, "")
            .replace(/```\s*$/, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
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
          if (viewMode) {
            const stamp = Number(call.at);
            let stampText = call.time || "";
            if (Number.isFinite(stamp) && stamp > 0) {
              const date = new Date(stamp);
              const pad = (value) => String(value).padStart(2, "0");
              stampText = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clockOf(stamp)}`;
            }
            const summary = document.createElement("div");
            summary.className = "usage-detail-summary";
            const topLine = document.createElement("div");
            topLine.className = "usage-detail-summary-top";
            const indexNode = document.createElement("strong");
            indexNode.className = "usage-detail-index";
            indexNode.textContent = `#${call.index}`;
            const metaNode = document.createElement("span");
            metaNode.className = "usage-detail-meta";
            metaNode.textContent = `${stampText}${call.type ? ` · ${call.type}` : ""}${sessionShort && scope !== "session" ? ` · 会话 ${sessionShort}` : ""}`;
            topLine.append(indexNode, metaNode);
            if (call.context > 0) {
              const hitPct = (call.cached / call.context) * 100;
              const hitPill = document.createElement("span");
              hitPill.className = `usage-detail-hit${hitPct < 95 ? " low" : ""}`;
              hitPill.textContent = `命中 ${hitPct.toFixed(1)}%`;
              topLine.append(hitPill);
            }
            const modelLine = document.createElement("div");
            modelLine.className = "usage-detail-model";
            modelLine.textContent = call.model ? `${call.provider ? `${call.provider}/` : ""}${call.model}` : "";
            summary.append(topLine, modelLine);
            tooltip.append(summary);
          } else {
            tooltip.append(head);
          }

          // 明细用两列表格排：左边标签，右边数字，比一行行文字好扫。
          const rows = document.createElement("div");
          rows.className = "usage-tooltip-rows";
          const row = (label, value) => {
            if (!value) return;
            // 新版把四项主指标单独做成概念图的三列行，其余指标全部收进“更多指标”。
            if (viewMode && (label === costTitle("费用") || label === "输入" || label === "输出" || label === "有效用量")) return;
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
              : call.costWindow === "fixed"
                ? " · 固定价（无峰谷）"
                : "";
            row(costTitle("费用"), call.costUsd > 0 ? `${costText(call.costUsd)}${windowText}` : "");
          if (call.costParts) {
            const detail = [
              call.costParts.input > 0 ? `输入 ${costDisplayText(call.costParts.input)}` : "",
              call.costParts.cacheRead > 0 ? `缓存 ${costDisplayText(call.costParts.cacheRead)}` : "",
              call.costParts.cacheWrite > 0 ? `缓存写 ${costDisplayText(call.costParts.cacheWrite)}` : "",
              call.costParts.output > 0 ? `输出 ${costDisplayText(call.costParts.output)}` : "",
            ].filter(Boolean).join(" · ");
            row(costTitle("分项"), detail);
          }
          if (call.costUsd > 0 && totalCost > 0) {
            const share = (call.costUsd / totalCost) * 100;
            row(costTitle("占比"), `占本次视图 ${share < 0.1 ? "<0.1" : share.toFixed(1)}% · 第 ${call.rankByCost ?? "-"} 贵 · 累计 ${costDisplayText(call.costUpTo ?? call.costUsd)}`);
          }
          if (call.costUsd > 0 && meanCost > 0) {
            const ratio = call.costUsd / meanCost;
            row(costTitle("对比均值"), `均值 ${costDisplayText(meanCost)} · 本次 ×${ratio < 10 ? ratio.toFixed(1) : Math.round(ratio)}${call.costUsd > costScale.domain ? " · 超出刻度（柱形截断）" : ""}`);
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
          if (laneView !== "role" || call.lane === "instinct") {
            row("层", call.lane === "instinct" ? "直觉层" : "主意识");
          }
          if (call.capability) row("能力", call.capability);
          if (call.purpose) row("用途", call.purpose);
          row("模型", call.model ? `${call.provider ? `${call.provider}/` : ""}${call.model}` : "");
          if (call.session && scope !== "session") {
            row("会话", `${sessionShort}${scopeMeta.sessions.find((item) => item.id === call.session)?.label ? ` · ${scopeMeta.sessions.find((item) => item.id === call.session).label}` : ""}`);
          }
          if (viewMode) {
            const metricBox = document.createElement("div");
            metricBox.className = "usage-detail-metrics";
            const metric = (label, value, sub) => {
              const line = document.createElement("div");
              line.className = "usage-detail-metric";
              const key = document.createElement("span");
              key.className = "usage-detail-metric-label";
              key.textContent = label;
              const val = document.createElement("strong");
              val.className = "usage-detail-metric-value";
              val.textContent = value;
              line.append(key, val);
              if (sub) {
                const note = document.createElement("span");
                note.className = "usage-detail-metric-sub";
                note.textContent = sub;
                line.append(note);
              }
              metricBox.append(line);
            };
            metric(
              "输入",
              formatNumber(call.context),
              `未命中 ${formatNumber(fresh)} · 缓存 ${formatNumber(call.cached)}${deltaText}`,
            );
            metric(
              "输出",
              formatNumber(out),
              call.reasoning > 0 ? `思考 ${formatNumber(call.reasoning)} + 回答 ${formatNumber(call.answer)}` : "",
            );
            if (billable > 0) {
              const share = call.total > 0 ? (billable / call.total) * 100 : 0;
              metric(
                "有效用量",
                `${formatNumber(billable)} ${UNIT}`,
                `占本次 ${share < 10 ? share.toFixed(1) : share.toFixed(0)}% · 未命中输入 + 输出`,
              );
            }
            metric(
              costTitle("费用"),
              call.costUsd > 0 ? costText(call.costUsd) : "—",
              [
                windowText.replace(/^ · /, ""),
                call.costUsd > 0 && meanCost > 0 && call.costUsd > meanCost ? "本次偏高" : "",
              ].filter(Boolean).join(" · "),
            );
            tooltip.append(metricBox);
          }
          let moreSection = null;
          if (rows.childElementCount > 0) {
            if (viewMode) {
              moreSection = detailGroup("更多指标", false);
              moreSection.append(rows);
            } else {
              tooltip.append(rows);
            }
          }
          let cacheSection = null;
          if (call.cacheTag) {
            const tagBox = document.createElement("div");
            tagBox.className = `usage-tooltip-cache${call.cacheTag.red ? " red" : ""}`;
            const tagTitle = document.createElement("span");
            tagTitle.textContent = viewMode ? (call.cacheTag.short || call.cacheTag.text) : call.cacheTag.text;
            const tagReason = document.createElement("p");
            tagReason.textContent = call.cacheTag.reason;
            tagBox.append(tagTitle, tagReason);
            if (viewMode) {
              cacheSection = detailGroup("缓存归因", true);
              cacheSection.classList.add("usage-tooltip-cache-group");
              if (call.cacheTag.red) cacheSection.classList.add("red");
              cacheSection.append(tagBox);
              tooltip.append(cacheSection);
            } else {
              tooltip.append(tagBox);
            }
          }
          const requestTarget = viewMode ? detailGroup("缓存重算分界点分析", true) : tooltip;
          if (viewMode) tooltip.append(requestTarget);
          appendContextLinks(requestTarget, call, requestToken, viewMode ? moreSection : null);
          if (viewMode) {
            const analysis = [...requestTarget.children].find((child) => child.classList.contains("usage-deep-analysis"));
            if (analysis) {
              if (!moreSection) {
                moreSection = detailGroup("更多指标", false);
              }
              moreSection.append(analysis);
            }
          }
          if (call.cacheTag?.red && !call.cacheTag.override) {
            const why = document.createElement("p");
            why.className = "usage-cache-detail-why";
            why.textContent = "判为未知：段变化本身存在，但它只能解释新增部分，解释不了这次缺失的缓存量；间隔又不到 1 小时，所以不归入【缓存过期】。";
            if (viewMode && cacheSection) cacheSection.append(why);
            else tooltip.append(why);
          }
          if (call.kind === "tool") {
            const names = [...new Set([
              ...(call.toolResults ?? []).map((result) => result.name),
              ...(call.toolCalls ?? []).map((tool) => tool.name),
              ...(call.tools ?? []),
            ].filter(Boolean))];
            const toolTitle = document.createElement("div");
            toolTitle.className = "usage-tooltip-tool";
            toolTitle.textContent = `工具：${names.length > 0 ? names.join("、") : "—"}`;
            const processTarget = viewMode ? detailGroup("工具与过程", false) : tooltip;
            if (viewMode) tooltip.append(processTarget);
            processTarget.append(toolTitle);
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
            if (processBox) processTarget.append(processBox);
          } else {
            const messageTarget = viewMode ? detailGroup("消息", true) : tooltip;
            if (viewMode) tooltip.append(messageTarget);
            const user = section("用户", userText || "—");
            if (user) messageTarget.append(user);
            const reply = String(call.assistantText ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
            const answer = reply.length > 0 ? section("回答", reply) : null;
            if (answer) messageTarget.append(answer);
          }
          if (String(call.cacheTag?.label ?? "") === "unknown") {
            if (viewMode && cacheSection) {
              const editor = appendManualAttributionEditor(call, cacheSection);
              if (editor && editor.parentNode) {
                editor.hidden = true;
                const toggle = document.createElement("button");
                toggle.type = "button";
                toggle.className = "usage-manual-toggle";
                toggle.textContent = "手动归因 →";
                toggle.addEventListener("click", () => {
                  editor.hidden = !editor.hidden;
                  toggle.textContent = editor.hidden ? "手动归因 →" : "收起手动归因";
                });
                editor.parentNode.insertBefore(toggle, editor);
              }
            } else {
              appendManualAttributionEditor(call, tooltip);
            }
          }
          if (viewMode && moreSection) tooltip.append(moreSection);
          tooltip.hidden = false;
          syncDetailLayout();
          tooltip.scrollTop = 0;
          detailToggle.disabled = false;
          detailToggle.textContent = "隐藏详情";
          applyDetailPosition();
          void loadDeepAnalysis(call, requestToken);
        };
        /** 取两份真实上下文的自动差异摘要，填入详情窗口。 */
        const loadDeepAnalysis = async (call, requestToken) => {
          if (!name || !call?.id) return;
          try {
            const payload = await fetchJson(
              `/dsh-token-cost-usage/cache-context?character=${encodeURIComponent(name)}&currentId=${encodeURIComponent(call.id)}`,
            );
            if (requestToken !== detailRequestToken) return;
            const box = tooltip.querySelector(".usage-deep-analysis");
            if (!box) return;
            if (!payload || payload.available !== true) {
              box.textContent = payload?.reason || "上下文快照不可用，无法生成差异摘要。";
              return;
            }
            // cache-context 的 available 只表示「找到了这次调用」，不代表两份快照都在；
            // 缺快照/缺上一次调用时要把具体缺哪边说清楚，不能笼统说「已取到」。
            const currentMissing = payload.current?.snapshotAvailable !== true;
            const previousMissing = !payload.previous || payload.previous?.snapshotAvailable !== true;
            if (currentMissing || previousMissing) {
              const missing = [];
              if (currentMissing) missing.push(`本次上下文快照${payload.current?.error ? `：${payload.current.error}` : "缺失"}`);
              if (!payload.previous) missing.push("没有上一次调用（这是该角色的第一次调用）");
              else if (previousMissing) missing.push(`上次上下文快照${payload.previous?.error ? `：${payload.previous.error}` : "缺失"}`);
              box.textContent = `深度分析未生成：${missing.join("；")}。`;
              return;
            }
            const summary = payload.analysis && typeof payload.analysis.summary === "string"
              ? payload.analysis.summary
              : "深度分析未生成：两份快照都在，但服务端没有返回摘要（可能还在运行旧版本，重启 npm run web 后再试）。";
            box.textContent = `深度分析：${summary}`;
          } catch {
            if (requestToken !== detailRequestToken) return;
            const box = tooltip.querySelector(".usage-deep-analysis");
            if (box) box.textContent = "上下文对比分析获取失败。";
          }
        };
        /**
         * 点柱子 → 常驻的归因明细。红色未知要能说清「为什么判成未知」：
         * 给出命中率、上一次请求、间隔、首个不同段与段长变化，再给一句人话结论。
         */
        const showCacheDetail = (call) => {
          cacheDetail.textContent = "";
          cacheDetail.hidden = false;
          // 悬停浮层跟着指针跑，会盖住下方常驻的明细；点开时先收起。
          tooltip.hidden = true;
          syncDetailLayout();
          cacheDetail.classList.toggle("red", call.cacheTag?.red === true);
          const head = document.createElement("strong");
          head.textContent = `#${call.index} · ${call.time} · ${call.cacheTag ? call.cacheTag.text : "未被标记"}`;
          cacheDetail.append(head);
          const tag = call.cacheTag;
          if (!tag) {
            const p = document.createElement("p");
            const rate = call.context > 0 ? Math.round((call.cached / call.context) * 100) : 0;
            p.textContent = `这次命中率 ${rate}%，没有触发 <95% 的缓存标记。`;
            cacheDetail.append(p);
            return;
          }
          const reason = document.createElement("p");
          reason.className = "usage-cache-detail-reason";
          reason.textContent = tag.reason;
          cacheDetail.append(reason);
          const meta = document.createElement("div");
          meta.className = "usage-cache-detail-meta";
          const detail = tag.detail ?? {};
          const role = detail.after?.role ?? detail.before?.role ?? "";
          const bits = [
            `命中率 ${(Number(tag.hitRate) * 100).toFixed(1)}%（缓存 ${formatNumber(tag.cached)} / 输入 ${formatNumber(tag.input)}）`,
            `上一次 ${detail.previousAt || "无"}`,
            Number.isFinite(detail.gapMs) ? `间隔 ${(detail.gapMs / 60_000).toFixed(1)} 分钟` : "",
            detail.firstDiff === null || detail.firstDiff === undefined ? "没有可比对的段差异" : `首个不同段 #${detail.firstDiff}${role ? `（${role}）` : ""}`,
            detail.before ? `第 ${detail.firstDiff} 段长度 ${detail.before.length} → ${detail.after?.length ?? 0}` : "",
            detail.expectedCached > 0 ? `上次输入 ${formatNumber(detail.expectedCached)}，本次命中 ${formatNumber(detail.cached)}` : "",
          ].filter(Boolean);
          meta.textContent = bits.join(" · ");
          cacheDetail.append(meta);
          // 真实上下文对比材料：本次与上次两份原始快照，交给模型/脚本继续比对。
          if (tag.turnId && Number(tag.round) > 0) {
            const contextBox = document.createElement("div");
            contextBox.className = "usage-cache-context";
            const contextLink = (label, turnId, round) => {
              if (!turnId || !Number.isInteger(Number(round)) || Number(round) <= 0) return null;
              const link = document.createElement("a");
              link.href = `/dsh-token-cost-usage/context-file?character=${encodeURIComponent(name)}&turnId=${encodeURIComponent(turnId)}&round=${Number(round)}&format=md`;
              link.target = "_blank";
              link.rel = "noopener";
              link.textContent = label;
              return link;
            };
            const currentLink = contextLink("本次上下文", tag.turnId, tag.round);
            const previousLink = contextLink("上次上下文", tag.previousTurnId, tag.previousRound);
            if (currentLink) contextBox.append(currentLink);
            if (previousLink) contextBox.append(previousLink);
            if (currentLink) {
              const both = document.createElement("a");
              both.href = `/dsh-token-cost-usage/cache-context?character=${encodeURIComponent(name)}&currentId=${encodeURIComponent(call.id ?? "")}`;
              both.target = "_blank";
              both.rel = "noopener";
              both.textContent = "两份文档（JSON）";
              both.title = "返回本次与上次的完整快照文档、文件路径和事件元数据，可供模型/脚本进一步比对";
              contextBox.append(both);
            }
            const idLine = document.createElement("span");
            idLine.className = "usage-cache-context-id";
            idLine.textContent = `调用 id：${call.id ?? ""}`;
            contextBox.append(idLine);
            cacheDetail.append(contextBox);
          }
          if (tag.red && !tag.override) {
            const why = document.createElement("p");
            why.className = "usage-cache-detail-why";
            why.textContent = "判为未知：段变化本身存在，但它只能解释新增部分，解释不了这次缺失的缓存量；间隔又不到 1 小时，所以不归入【缓存过期】。";
            cacheDetail.append(why);
          }
          // 明细在图表下方，点完自动滚到能看见的位置（面板本身有固定高度）。
          cacheDetail.scrollIntoView({ block: "nearest", behavior: "smooth" });
        };
        chartWrap.addEventListener("click", (event) => {
          if (clickMoved) return;
          if (bandAt(event) !== "token") return;
          const call = callAtPointer(event);
          if (!call) return;
          // 点柱子：更新右侧固定悬浮窗（可拖动、可开关、可滚动），不再跟随鼠标。
          selectedCallId = call.id;
          scheduleDraw();
          renderDetail(call);
        });
        chartWrap.addEventListener("dblclick", () => {
          if (selection !== null) {
            selection = null;
            updateSelectionBar();
          }
          animateTo({ start: 0, end: layout.total, bottom: 0, top: chartTop });
        });
        const legend = document.createElement("div");
        legend.className = "usage-legend";
        const legendGroup = (title, items) => {
          const group = document.createElement("div");
          group.className = "usage-legend-group";
          const heading = document.createElement("strong");
          heading.textContent = title;
          const list = document.createElement("div");
          list.className = "usage-legend-items";
          for (const item of items) if (item) list.append(item);
          group.append(heading, list);
          return group;
        };
        // 用量构成：有分段数据时按内容类型着色，花纹表示缓存命中；旧会话退回原图例。
        const hasSegments = visible.some((call) => Array.isArray(call.segments) && call.segments.length > 0);
        if (hasSegments) {
          const keys = [];
          for (const call of visible) {
            for (const segment of call.segments ?? []) {
              if (!keys.includes(segment.key)) keys.push(segment.key);
            }
          }
          const orderedKeys = SEGMENT_ORDER.filter((key) => keys.includes(key))
            .concat(keys.filter((key) => !SEGMENT_ORDER.includes(key)));
          const contentGroup = document.createElement("div");
          contentGroup.className = "usage-legend-group";
          const contentHeading = document.createElement("strong");
          contentHeading.textContent = "内容类型";
          const contentRows = document.createElement("div");
          contentRows.className = "usage-legend-rows";
          const addContentRow = (label, keys) => {
            if (keys.length === 0) return;
            const row = document.createElement("div");
            row.className = "usage-legend-row";
            const rowLabel = document.createElement("span");
            rowLabel.className = "usage-legend-row-label";
            rowLabel.textContent = label;
            const items = document.createElement("div");
            items.className = "usage-legend-items";
            for (const key of keys) {
              const label = key === "thinking" ? "思考" : key === "answer" ? "回答" : SEGMENT_LABELS[key] ?? key;
              items.append(legendItem(SEGMENT_COLORS[key] ?? "#94a3b8", label));
            }
            row.append(rowLabel, items);
            contentRows.append(row);
          };
          addContentRow("输入", orderedKeys.filter((key) => key !== "thinking" && key !== "answer"));
          addContentRow("输出", orderedKeys.filter((key) => key === "thinking" || key === "answer"));
          contentGroup.append(contentHeading, contentRows);
          legend.append(contentGroup);
          legend.append(legendGroup("缓存状态", [
            legendItem("var(--usage-history, #FFF1B8)", "缓存命中"),
            legendItem("repeating-linear-gradient(45deg, var(--usage-miss, #FF9F1C) 0 2px, var(--usage-miss-stripe, #FFF7DC) 2px 4px)", "缓存未命中"),
          ]));
        } else {
          const usageLegendItems = [
            legendItem("var(--usage-context, #2563eb)", `未命中缓存的输入（${UNIT}）`),
            legendItem("var(--usage-cache, #bfdbfe)", `命中的缓存（${UNIT}）`),
          ];
          if (visible.some((call) => call.reasoning > 0)) {
            usageLegendItems.push(legendItem("var(--usage-reasoning, #a78bfa)", `输出的思考（${UNIT}）`));
          }
          usageLegendItems.push(
            legendItem("var(--usage-answer, #34d399)", `输出的回答（${UNIT}）`),
            legendItem("var(--usage-billable, #0d9488)", "有效用量（底部条带）"),
          );
          legend.append(legendGroup("用量构成", usageLegendItems));
        }

        // 标记与归因：柱顶短横与归因色点。
        const markerLegendItems = [];
        if (visible.some((call) => call.type === "唤醒")) {
          markerLegendItems.push(legendItem("var(--usage-event, #D9B56A)", "唤醒（柱顶横条）"));
        }
        if (visible.some((call) => call.cacheTag?.tone === "danger")) {
          markerLegendItems.push(legendItem("var(--usage-over, #dc2626)", "缓存归因：原因未知（强提醒）"));
        }
        if (markerLegendItems.length > 0) legend.append(legendGroup("标记与归因", markerLegendItems));
        // 同层多模型：图例列出每个模型（provider/model、次数、费用），颜色与柱底色条 /
        // 切换虚线一致；只有单模型时不加这些条目，避免无意义的杂乱。
        const modelInfo = modelSummaryOf(visible);
        if (modelInfo.multi) {
          const modelItems = modelInfo.entries.map((entry) => {
            const cost = entry.cost > 0 ? costDisplayText(entry.cost) : "无价目";
            return legendItem(entry.color, `${entry.label} · ${entry.count} 次 · ${cost}`);
          });
          legend.append(legendGroup(`${isDsh ? "模型" : "当前层模型"}（费用：${costUnitLabel()}）`, modelItems));
        }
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
        hintItem("柱高", `每次模型请求一根柱，高度是 ${UNIT} 体积（左轴）：未命中缓存的输入 / 命中的缓存 / 思考 / 回答四段堆叠。工具执行本身不单独成柱。纵轴默认只画到 p99.5（且不低于 2×均值），比刻度高的柱子截断并在柱顶标三角，想看到极端值就缩小到底。`);
          hintItem("柱顶与标注", "柱顶不再叠费用/类型文字：工具续调用橙色短横、唤醒用暖色短横，缓存归因用柱顶色点；归因短标签固定在图表上方两行里（放不下时只留色点），调用类型与费用点击柱子看详情窗口。");
        if (!isDsh) {
          hintItem("调用层", "顶部「主意识 / 直觉层 / 全部」切换调用层，默认只画主意识（保持老口径）。切换后图表、KPI、选区统计、预算进度、图例与导出都只包含当前层的调用；直觉层没有 requestDigest，不参与缓存归因，也不显示缓存标签与归因汇总。");
        }
        hintItem("缓存低命中归因", viewMode
          ? "汇总条里的每个原因都是按钮：点一下列出该原因的具体调用，可逐条单独高亮并把视图移到它附近、同时更新右侧「单次调用信息」（再点原因取消）；点柱子也会直接选中并更新右侧单次调用信息，控件行「隐藏详情」可开关。归因短标签固定在图表上方两行里，放不下时只留柱顶色点。"
          : "汇总条里的每个原因都是按钮：点一下列出该原因的具体调用，可逐条单独高亮并把视图移到它附近、同时打开详情（再点原因取消）；点柱子也直接打开右侧固定悬浮窗（标题栏可拖动，控件行「详情」开关显示/隐藏）。归因短标签固定在图表上方两行里，放不下时只留柱顶色点。");
        if (hasCost) {
        hintItem("费用面板", `中间那条带是单次调用的费用（当前单位：${costUnitLabel()}）。费用是长尾分布，所以刻度取 p99.5（只让三四个特异值出界，且不低于 2×均值），均值处画一条虚线；出界的柱子在顶端截断并加小三角，真实金额点击柱子看详情窗口。`);
        } else {
          hintItem("费用面板", "当前模型在 pricing.json 里没有价目，所以只画 token、不显示费用；补上价格后这一层会自动出现。");
        }
        hintItem("余额", "控件行的「余额」实时查询当前 DeepSeek 账户余额（优先已登录账号，其次 API Key），显示充值余额与赠金余额；接口不返回逐次扣费。余额是账户级数据，会受其他会话、设备与外部应用影响，不能替代按 token × pricing.json 估算的单次可视化费用。");
        hintItem("有效用量", "底部青色条带 = 没命中缓存的输入 + 输出，也就是真正按全价计费的那部分。它只占总量百分之一左右，所以单独占一条带，刻度同样取 p99.5，越界的截断并标三角。");
        if (modelInfo.multi) {
          hintItem(isDsh ? "模型" : "同层模型", `${isDsh ? "当前视图" : "当前层"}用到多个模型：柱底细色条标出每次调用的模型，模型切换处画竖向虚线并在顶部标短模型名（挤不下时只留虚线）；下方图例列出每个模型的 provider/model、次数与费用。单模型时不显示这些标记。`);
        }
        hintItem("峰谷时段", "只有价目里同时给出不同 peak/offPeak 价格的模型才按峰谷分档（例如 DeepSeek）；扁平单档价模型（例如未配置峰谷的 MiniMax）按固定价显示，不画峰谷背景带。峰谷窗口来自 pricing.json 的 peak.windows / timeZone / holidays，背景带按每条调用自身时刻判定；没有价目的模型不猜时段。峰谷分界线上的三角小标记悬停可看进入高峰价或低谷价的说明。");
        hintItem("选区统计", "在**费用带**或**有效用量带**上横向拖动，会在三条带上画出一段半透明选区；上方固定的「区间累计统计」卡实时给出：费用合计 / 均价 / 占视图费用、有效用量与占选区 token 比例、输入 / 缓存 / 输出、高峰与空闲次数、最贵一次。没有选区时卡片保留占位并显示「—」。只有**柱中心点落在选区里**的调用才计入。反向拖动同样有效，选区不会超出当前可见范围。");
        hintItem("清除选区", "点 token 带上的空白（或带内任意位置按下）、点选区卡片右上角「清除选区」、滚轮缩放、拖动平移、双击复位，都会清掉选区；切换统计范围会重开面板，选区自然消失。");
        hintItem("导出与选区", "有选区时导出 CSV 只输出选区内那几次调用，CSV / PNG 文件名都带「选区」；没有选区时导出当前可见范围。");
        hintItem("交互", viewMode
          ? "滚轮缩放（按住 Alt 只缩放横向），在 token 带上拖动平移，双击复位；在费用带 / 有效用量带上拖动是框选，不是平移；点击柱子更新右侧「单次调用信息」，控件行「隐藏详情」可开关。"
          : "滚轮缩放（按住 Alt 只缩放横向），在 token 带上拖动平移，双击复位；在费用带 / 有效用量带上拖动是框选，不是平移；点击柱子更新详情悬浮窗，控件行「详情」可开关；窗口标题栏可拖动改位置。");
        hintBox.append(hintList);
        let hintTrigger = null;
        if (viewMode) {
          hintTrigger = document.createElement("button");
          hintTrigger.type = "button";
          hintTrigger.className = "usage-hint-trigger";
          hintTrigger.textContent = "图表阅读提示";
          hintTrigger.title = "打开图表阅读提示";
          hintTrigger.addEventListener("click", () => {
            const existing = document.querySelector(".dsh-usage-hint-overlay");
            if (existing) existing.remove();
            const overlay = document.createElement("div");
            overlay.className = "dsh-usage-hint-overlay";
            const panel = document.createElement("section");
            panel.className = "dsh-usage-hint-modal";
            panel.setAttribute("role", "dialog");
            panel.setAttribute("aria-modal", "true");
            panel.setAttribute("aria-label", "图表阅读提示");
            const header = document.createElement("div");
            header.className = "usage-hint-modal-head";
            const heading = document.createElement("strong");
            heading.textContent = "图表阅读提示";
            const close = document.createElement("button");
            close.type = "button";
            close.className = "usage-hint-modal-close";
            close.textContent = "×";
            close.setAttribute("aria-label", "关闭图表阅读提示");
            const body = document.createElement("div");
            body.className = "usage-hint-modal-body";
            body.append(hintList.cloneNode(true));
            header.append(heading, close);
            panel.append(header, body);
            overlay.append(panel);
            const onKey = (event) => {
              if (event.key === "Escape") closeModal();
            };
            const closeModal = () => {
              document.removeEventListener("keydown", onKey);
              overlay.remove();
              closeHintOverlay = () => {};
            };
            closeHintOverlay = closeModal;
            close.addEventListener("click", closeModal);
            overlay.addEventListener("click", (event) => {
              if (event.target === overlay) closeModal();
            });
            document.addEventListener("keydown", onKey);
            document.body.append(overlay);
            close.focus();
          });
        }
        // 导出：CSV 是逐次明细，PNG 是当前视图。
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
        csvButton.addEventListener("click", () => {
          // 有选区时导出选区，否则导出当前可见范围（与图上一眼看到的一致）。
          const selected = itemsInSelection(selection).map((item) => item.call);
          if (selected.length > 0) exportCsv(selected, `${stamp}-选区`);
          else exportCsv(visible, stamp);
        });
        pngButton.addEventListener("click", () => {
          const svg = chartWrap.querySelector("svg");
          if (!svg) return;
          // PNG 导出的是「图上画了什么」：有选区时选区矩形已经在 SVG 里，
          // 文件名也带「选区」，避免和整视图的图混在一起分不清。
          const hasSelection = itemsInSelection(selection).length > 0;
          exportPng(svg, hasSelection ? `${stamp}-选区` : stamp);
        });
        // 会话清单放在控件下面：它是「这些数字从哪些会话来」的注解，放最底下会被面板高度截掉。
        if (scopeNote) body.append(scopeNote);
        // 缓存归因汇总：一条横条，把“低命中几条、各判成什么、几条红色未知”摆出来。
        let cacheSummary = null;
        if (laneView !== "instinct" && cacheAttribution?.summary && cacheAttribution.summary.low > 0) {
          cacheSummary = document.createElement("div");
          cacheSummary.className = "usage-cache-summary";
          const title = document.createElement("span");
          title.className = "usage-cache-summary-title";
          title.textContent = `缓存低命中归因(<${Math.round((cacheAttribution.threshold ?? 0.95) * 100)}%)：${cacheAttribution.summary.low}次`;
          cacheSummary.append(title);
          const byLabel = cacheAttribution.summary.byLabel ?? {};
          // 归因键与文案以服务端返回的行为准：规则标签和人工覆盖的 custom 标签都能直接显示。
          const metaByKey = new Map();
          for (const row of cacheAttribution.low ?? []) {
            const key = row.label ?? (row.normal ? "normal" : "unknown");
            if (metaByKey.has(key)) continue;
            metaByKey.set(key, {
              text: key === "normal" ? "正常首轮" : key === "unknown" ? "原因未知" : (row.short || row.text || String(key)),
              red: row.tone === "danger" || key === "unknown",
            });
          }
          const preferredOrder = [
            "archive",
            "compaction",
            "system-prompt",
            "history-append",
            "tail-append",
            "message-history",
            "cache-expired",
            "model-changed",
            "tools-changed",
            "manual",
            "normal",
            "unknown",
          ];
          const keys = Object.keys(byLabel)
            .filter((key) => byLabel[key] > 0)
            .sort((left, right) => {
              const leftOrder = preferredOrder.indexOf(left);
              const rightOrder = preferredOrder.indexOf(right);
              return (leftOrder === -1 ? preferredOrder.length : leftOrder)
                - (rightOrder === -1 ? preferredOrder.length : rightOrder)
                || left.localeCompare(right);
            });
          cachePicker = document.createElement("div");
          cachePicker.className = "usage-cache-picker";
          cachePicker.hidden = true;
          const renderCachePicker = (key) => {
            if (!cachePicker) return;
            cachePicker.textContent = "";
            const matches = visible.filter((call) => cacheTagKeyOf(call) === key);
            cachePicker.hidden = matches.length === 0;
            if (matches.length === 0) return;
            const head = document.createElement("div");
            head.className = "usage-cache-picker-head";
            const titleNode = document.createElement("span");
            titleNode.textContent = `${metaByKey.get(key)?.text ?? key} 具体调用（${matches.length} 次）`;
            const allButton = document.createElement("button");
            allButton.type = "button";
            allButton.className = `usage-cache-pick-item${cachePickId === null ? " active" : ""}`;
            allButton.textContent = "全部高亮";
            allButton.addEventListener("click", () => {
              cachePickId = null;
              selectedCallId = null;
              renderCachePicker(key);
              scheduleDraw();
            });
            head.append(titleNode, allButton);
            cachePicker.append(head);
            const list = document.createElement("div");
            list.className = "usage-cache-picker-list";
            for (const call of matches) {
              const tag = call.cacheTag ?? {};
              const hitRate = Number.isFinite(Number(tag.hitRate))
                ? Number(tag.hitRate)
                : (call.context > 0 ? call.cached / call.context : 0);
              const entry = document.createElement("button");
              entry.type = "button";
              entry.className = `usage-cache-pick-item${cachePickId === call.id ? " active" : ""}`;
              entry.textContent = `#${call.index} · ${call.time} · 命中 ${(hitRate * 100).toFixed(1)}%`;
              entry.title = "只高亮这一根，并把视图移到它附近，同时打开详情窗口";
              entry.addEventListener("click", () => {
                cachePickId = call.id;
                selectedCallId = call.id;
                const item = layout.items.find((candidate) => candidate.call.id === call.id);
                if (item) {
                  const span = Math.min(layout.total, Math.max(10, Math.min(24, viewEnd - viewStart)));
                  const start = clamp(item.start - (span - 1) / 2, 0, Math.max(0, layout.total - span));
                  animateTo({ start, end: start + span, bottom: viewBottom, top: viewTop });
                }
                renderCachePicker(key);
                scheduleDraw();
                renderDetail(call);
              });
              list.append(entry);
            }
            cachePicker.append(list);
          };
          const chips = [];
          for (const key of keys) {
            const meta = metaByKey.get(key) ?? {
              text: key === "normal" ? "正常首轮" : key === "unknown" ? "原因未知" : String(key),
              red: key === "unknown",
            };
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = `usage-cache-chip${meta.red ? " red" : ""}${cacheFocus === key ? " active" : ""}`;
            chip.textContent = `${meta.text} ${byLabel[key]}`;
            chip.title = key === "unknown"
              ? "归不了因；点开可逐条选择柱子，点柱子看判定依据"
              : "点击列出具体调用并高亮；再点一次取消";
            chip.addEventListener("click", () => {
              cacheFocus = cacheFocus === key ? null : key;
              cachePickId = null;
              for (const [key, node] of chips) node.classList.toggle("active", cacheFocus === key);
              if (cacheFocus === null) {
                if (cachePicker) cachePicker.hidden = true;
                scheduleDraw();
              } else {
                const firstMatch = visible.find((candidate) => cacheTagKeyOf(candidate) === key);
                renderCachePicker(key);
                if (firstMatch) {
                  cachePickId = firstMatch.id;
                  selectedCallId = firstMatch.id;
                  const item = layout.items.find((candidate) => candidate.call.id === firstMatch.id);
                  if (item) {
                    const span = Math.min(layout.total, Math.max(10, Math.min(24, viewEnd - viewStart)));
                    const start = clamp(item.start - (span - 1) / 2, 0, Math.max(0, layout.total - span));
                    animateTo({ start, end: start + span, bottom: viewBottom, top: viewTop });
                  }
                  renderCachePicker(key);
                  scheduleDraw();
                  renderDetail(firstMatch);
                } else {
                  scheduleDraw();
                }
              }
            });
            chips.push([key, chip]);
            cacheSummary.append(chip);
          }
        }
        if (viewMode) {
          const chartSection = document.createElement("section");
          chartSection.className = "usage-chart-card";
          const chartHead = document.createElement("div");
          chartHead.className = "usage-chart-card-head";
          const titleWrap = document.createElement("span");
          titleWrap.className = "usage-dashboard-title-wrap";
          const chartTitle = document.createElement("strong");
          chartTitle.className = "usage-dashboard-title";
          chartTitle.textContent = "仪表盘";
          chartTitle.tabIndex = 0;
          const chartTip = document.createElement("span");
          chartTip.className = "usage-dashboard-tip";
          chartTip.setAttribute("role", "tooltip");
          chartTip.id = "usage-dashboard-tip";
          const peakSub = peakCalls + offPeakCalls > 0 ? ` · 高峰 ${peakCalls} / 空闲 ${offPeakCalls}` : "";
          chartTip.textContent = `每次模型调用一根柱 · 命中前缀浅色，未命中输入橙色斜纹 · 费用单位 ${costUnitLabel()}${peakSub}`;
          chartTitle.setAttribute("aria-describedby", chartTip.id);
          titleWrap.append(chartTitle, chartTip);
          chartHead.append(titleWrap);
          if (hintTrigger) chartHead.append(hintTrigger);
          chartSection.append(chartHead, chartWrap);
          if (legend) chartSection.append(legend);
          const attributionArea = document.createElement("div");
          attributionArea.className = "usage-attribution-card";
          if (cacheSummary) attributionArea.append(cacheSummary);
          if (cachePicker) attributionArea.append(cachePicker);
          const recommendations = renderRecommendations(insights);
          const toolCard = renderToolInventoryCard(insights);
          const commandCard = renderCommandEvaluation(insights);
          body.append(
            ...[
              chartSection,
              attributionArea.childElementCount > 0 ? attributionArea : null,
              summaryRow,
              toolCard,
              commandCard,
              ...recommendations,
            ].filter(Boolean),
          );
        } else {
          body.append(...[summaryRow, cacheSummary, cachePicker, chartWrap, legend, hintBox].filter(Boolean));
        }
        if (viewMode && visible.length > 0) {
          const latest = visible[visible.length - 1];
          selectedCallId = latest.id;
          scheduleDraw();
          renderDetail(latest);
        }
        // body 在 load() 开头已经挂到容器；这里不能再 append 一次，
        // 否则会把正文移到详情后面，详情打开时左右两栏会反过来。
      }

    return {
      load: () => load(container),
      closeOverlays: () => {
        closeHintOverlay();
        if (chartHoverTip?.isConnected) chartHoverTip.remove();
        chartHoverTip = null;
      },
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
.dsh-usage-card{--usage-tools:#D2F3E4;--usage-system:#D9BE9A;--usage-history:#FFF1B8;--usage-thinking:#D8B4FE;--usage-answer:#BFE8A5;--usage-miss:#FF9F1C;--usage-miss-stripe:#FFF7DC;--usage-boundary:#FFD23F;--usage-cost:#D9B56A;--usage-cost-bg:rgba(217,181,106,.18);--usage-context:#FF9F1C;--usage-cache:#FFF1B8;--usage-reasoning:#D8B4FE;--usage-event:#D9B56A;--usage-billable:#59C7B4}
.dsh-usage-button{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2,var(--border-strong,#cbd5e1));border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.6;cursor:pointer}
.dsh-usage-button:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:12px;background:rgba(15,23,42,.45);pointer-events:auto}
.dsh-usage-card{display:flex;flex-direction:column;width:min(1180px,96vw);height:auto;max-height:calc(100vh - 24px);overflow:hidden;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:14px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 24px 60px rgba(15,23,42,.28)}
.dsh-usage-head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0))}
.dsh-usage-head h2{margin:0;font-size:16px;font-weight:600}
.dsh-usage-close{border:none;background:transparent;color:inherit;font-size:20px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:6px}
.dsh-usage-close:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 16px 16px}
.dsh-usage-card .usage-body{display:flex;flex-direction:column;gap:10px}
.dsh-usage-card .usage-summary-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:10px;align-items:stretch}
.dsh-usage-card .usage-info-card{display:flex;flex-direction:column;min-width:0;min-height:146px;padding:10px 12px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:10px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-card .usage-info-head{display:flex;align-items:center;gap:8px;min-height:20px;margin-bottom:8px}
.dsh-usage-card .usage-info-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));white-space:nowrap}
.dsh-usage-card .usage-info-sub{min-width:0;overflow:hidden;font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-info-grid{display:grid;gap:8px 10px;flex:1 1 auto}
.dsh-usage-card .usage-info-grid-6{grid-template-columns:repeat(3,minmax(0,1fr))}
.dsh-usage-card .usage-info-grid-5{grid-template-columns:repeat(5,minmax(0,1fr))}
.dsh-usage-card .usage-info-cell{display:flex;flex-direction:column;gap:1px;min-width:0;min-height:50px;overflow:hidden}
.dsh-usage-card .usage-info-label{overflow:hidden;font-size:12px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary,var(--text,#0f172a));white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-info-value{overflow:hidden;font-size:14px;font-weight:400;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-info-grid-5 .usage-info-value{font-size:12px}
.dsh-usage-card .usage-info-note{overflow:hidden;font-size:10px;line-height:1.35;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap;text-overflow:ellipsis}
.dsh-usage-card .usage-info-cell.over-budget .usage-info-value{color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-selection-card.empty .usage-info-value{color:var(--muted,#94a3b8)}
.dsh-usage-card .usage-selection-card .usage-selection-clear{margin-left:auto}
.dsh-usage-card .usage-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.dsh-usage-card .usage-scopes{display:inline-flex;padding:2px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-lanes{display:inline-flex;padding:2px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-scope{padding:2px 10px;border:none;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.7;cursor:pointer}
.dsh-usage-card .usage-scope.active{background:var(--dsw-alias-bg-overlay,var(--surface,#fff));box-shadow:0 1px 2px rgba(15,23,42,.12);font-weight:600}
.dsh-usage-card .usage-scope:hover{color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-budget-input{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-budget-input input{width:78px;padding:2px 6px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));color:inherit;font:inherit;font-size:12px}
.dsh-usage-card .usage-budget-meter{height:4px;margin-top:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#e2e8f0));overflow:hidden}
.dsh-usage-card .usage-budget-meter i{display:block;height:100%;border-radius:999px;background:var(--usage-billable,#0d9488)}
.dsh-usage-card .usage-balance{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-balance-value{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));font-variant-numeric:tabular-nums}
.dsh-usage-card .usage-balance.unavailable .usage-balance-value{font-weight:400;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-card .usage-balance-refresh{padding:0 6px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:11px;line-height:1.6;cursor:pointer}
.dsh-usage-card .usage-balance-refresh:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-balance-refresh:disabled{opacity:.5;cursor:default}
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
.dsh-usage-card .usage-selection-clear{flex:0 0 auto;padding:1px 8px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:inherit;font:inherit;font-size:12px;line-height:1.7;cursor:pointer}
.dsh-usage-card .usage-selection-clear:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-selection-clear:disabled{opacity:.4;cursor:default}
.dsh-usage-card .usage-legend{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:8px 18px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-legend-group{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-usage-card .usage-legend-group strong{font-size:12px;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-legend-items{display:flex;flex-wrap:wrap;gap:3px 12px}
.dsh-usage-card .usage-legend-rows{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsh-usage-card .usage-legend-row{display:flex;align-items:flex-start;gap:8px;min-width:0}
.dsh-usage-card .usage-legend-row-label{flex:0 0 auto;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-card .usage-legend-row .usage-legend-items{flex:1 1 auto;min-width:0}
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
.dsh-usage-card .usage-tooltip{position:fixed;z-index:2147483001;max-width:min(440px,92vw);max-height:min(70vh,560px);overflow:auto;padding:8px 30px 8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 12px 30px rgba(15,23,42,.22);font-size:12px;pointer-events:auto;user-select:text}
.dsh-usage-card .usage-tooltip.pinned{z-index:2147483003;max-width:min(460px,92vw);border-color:var(--usage-attribution,#3b82f6);box-shadow:0 18px 44px rgba(15,23,42,.32)}
.dsh-usage-card .usage-detail-head{position:sticky;top:-8px;z-index:3;display:flex;align-items:center;justify-content:space-between;margin:-8px -30px 6px -10px;padding:5px 30px 5px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));background:var(--dsw-alias-bg-overlay,var(--surface,#fff));cursor:move;user-select:none;border-radius:8px 8px 0 0}
.dsh-usage-card .usage-detail-title{font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-tooltip-close{position:absolute;top:4px;right:6px;width:22px;height:22px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));font-size:16px;line-height:1;cursor:pointer}
.dsh-usage-card .usage-tooltip-close:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9));color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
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
.dsh-usage-card .usage-cache-summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:5px 10px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-cache-summary-title{font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));white-space:nowrap}
.dsh-usage-card .usage-cache-chip{padding:0 7px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:999px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:inherit;font:inherit;line-height:1.6;white-space:nowrap;cursor:pointer}
.dsh-usage-card .usage-cache-chip:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-cache-chip.active{border-color:var(--usage-attribution,#3b82f6);background:rgba(59,130,246,.12);color:var(--usage-attribution,#3b82f6);font-weight:600}
.dsh-usage-card .usage-cache-chip.red.active{border-color:var(--usage-over,#dc2626);background:rgba(220,38,38,.14);color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-cache-picker{display:flex;flex-direction:column;gap:6px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));max-height:150px;overflow:auto}
.dsh-usage-card .usage-cache-picker[hidden]{display:none}
.dsh-usage-card .usage-cache-picker-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-cache-picker-list{display:flex;flex-wrap:wrap;gap:4px}
.dsh-usage-card .usage-cache-pick-item{padding:1px 8px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:999px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:inherit;font:inherit;font-size:11px;line-height:1.6;white-space:nowrap;cursor:pointer}
.dsh-usage-card .usage-cache-pick-item:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9))}
.dsh-usage-card .usage-cache-pick-item.active{border-color:var(--usage-attribution,#3b82f6);background:rgba(59,130,246,.12);color:var(--usage-attribution,#3b82f6);font-weight:600}
.dsh-usage-card .usage-cache-chip.red{border-color:var(--usage-over,#dc2626);background:rgba(220,38,38,.08);color:var(--usage-over,#dc2626);font-weight:600}
.dsh-usage-card .usage-cache-detail{padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));font-size:12px;line-height:1.6}
.dsh-usage-card .usage-cache-detail[hidden]{display:none}
.dsh-usage-card .usage-cache-detail.red{border-color:var(--usage-over,#dc2626);background:rgba(220,38,38,.06)}
.dsh-usage-card .usage-cache-detail strong{display:block;margin-bottom:3px}
.dsh-usage-card .usage-cache-detail.red strong{color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-cache-detail p{margin:2px 0}
.dsh-usage-card .usage-cache-detail-reason{font-weight:500;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-cache-detail-meta{font-variant-numeric:tabular-nums;color:var(--muted,#64748b)}
.dsh-usage-card .usage-cache-detail-why{color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-cache-context{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin-top:6px;font-size:12px}
.dsh-usage-card .usage-cache-context a{color:var(--usage-attribution,#3b82f6);text-decoration:underline;cursor:pointer}
.dsh-usage-card .usage-cache-context-id{margin-left:auto;color:var(--muted,#64748b);font-size:11px;font-family:ui-monospace,Consolas,monospace}
.dsh-usage-card .usage-archive-title{font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));white-space:nowrap}
.dsh-usage-card .usage-archive-status{color:var(--muted,#64748b)}
.dsh-usage-card .usage-archive-action{padding:0;border:none;background:transparent;color:var(--usage-attribution,#3b82f6);font:inherit;text-decoration:underline;cursor:pointer}
.dsh-usage-card .usage-archive-action:disabled{opacity:.5;cursor:default}
.dsh-usage-card .usage-archive-select{padding:1px 4px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:var(--surface,#fff);color:inherit;font:inherit;font-size:11px}
.dsh-usage-card .usage-archive-open-pick{display:inline-flex;align-items:center;gap:4px;vertical-align:middle}
.dsh-usage-card .usage-archive-summary{flex-basis:100%;margin-top:6px;padding:6px 8px;border-left:3px solid var(--usage-attribution,#3b82f6);border-radius:4px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));font-size:12px;line-height:1.6}
.dsh-usage-card .usage-archive-first-change{font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-card .usage-archive-summary-line{color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-deep-analysis{margin-top:6px;padding:6px 8px;border:1px dashed var(--dsw-alias-border-l2,var(--border,#e2e8f0));border-radius:6px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-manual-attribution{margin-top:8px;padding:8px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-card .usage-manual-attribution strong{display:block;font-size:12px;font-weight:600}
.dsh-usage-card .usage-manual-attribution p{margin:2px 0 6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-manual-input{box-sizing:border-box;width:100%;min-height:44px;resize:vertical;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:6px;background:var(--surface,#fff);color:inherit;font:inherit;font-size:12px;line-height:1.5}
.dsh-usage-card .usage-manual-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:6px}
.dsh-usage-card .usage-manual-status{font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-card .usage-tooltip-cache{margin-top:4px;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0))}
.dsh-usage-card .usage-tooltip-cache span{display:block;font-weight:600}
.dsh-usage-card .usage-tooltip-cache.red span{color:var(--usage-over,#dc2626)}
.dsh-usage-card .usage-tooltip-cache p{margin:2px 0 0;white-space:pre-wrap;word-break:break-word}
.dsh-usage-view.dsh-usage-card{width:auto;max-width:none;height:100%;max-height:none;box-sizing:border-box;padding-bottom:calc(var(--dsh-composer-height,152px) + 8px);border:0;border-radius:0;background:var(--dsw-alias-bg-base,transparent);box-shadow:none;overflow:hidden}
body.dsh-usage-view-active [data-conversation-region="composer"]{display:none!important}
body.dsh-usage-view-active .dsh-usage-view.dsh-usage-card{padding-bottom:0}
.dsh-usage-view-body{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);overflow:hidden}
.dsh-usage-view-body.has-detail{grid-template-columns:minmax(0,1fr) minmax(360px,430px)}
.dsh-usage-view-body > .usage-body{min-width:0;min-height:0;height:100%;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:14px 18px 24px}
.dsh-usage-view-body > .usage-tooltip{position:static!important;left:auto!important;top:auto!important;width:auto;max-width:none;max-height:none;min-width:0;min-height:0;height:100%;overflow:auto;padding:12px 18px 20px 16px;border:0;border-left:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:0;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));box-shadow:none}
.dsh-usage-view-body > .usage-tooltip.pinned{border-color:var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-left-color:var(--usage-attribution,#3b82f6);box-shadow:none}
.dsh-usage-view .usage-info-card{border-color:#e5eaf2;border-radius:12px;box-shadow:0 4px 16px rgba(15,23,42,.04)}
.dsh-usage-view .usage-attribution-card{display:flex;flex-direction:column;padding:10px 14px;border:1px solid #e5eaf2;border-radius:12px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));box-shadow:0 4px 16px rgba(15,23,42,.04)}
.dsh-usage-view .usage-attribution-card .usage-cache-summary{padding:0;border:0;border-radius:0;background:transparent;box-shadow:none}
.dsh-usage-view .usage-attribution-card .usage-cache-picker{margin-top:8px;padding:8px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:0;background:transparent}
.dsh-usage-view .usage-chart-card{display:flex;flex-direction:column;gap:10px;padding:16px 18px 10px;border:1px solid #e5eaf2;border-radius:12px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));box-shadow:0 4px 16px rgba(15,23,42,.04)}
.dsh-usage-view .usage-chart-card-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.dsh-usage-view .usage-chart-card-head strong{font-size:16px;font-weight:700}
.dsh-usage-view .usage-chart-card-head span{font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-dashboard-title-wrap{position:relative;display:inline-flex;align-items:center;min-width:0}
.dsh-usage-view .usage-dashboard-title{outline-offset:3px;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-dashboard-tip{position:absolute;top:calc(100% + 8px);left:0;z-index:20;width:max-content;max-width:min(540px,80vw);padding:8px 10px;border:1px solid var(--usage-border);border-radius:8px;background:var(--dsw-alias-bg-layer-3,var(--surface,#fff));color:var(--dsw-alias-label-secondary,var(--muted,#64748b));box-shadow:0 8px 24px rgba(15,23,42,.14);font-size:11px;line-height:1.55;text-align:left;white-space:normal;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .12s ease}
.dsh-usage-view .usage-dashboard-title-wrap:hover .usage-dashboard-tip,.dsh-usage-view .usage-dashboard-title-wrap:focus-within .usage-dashboard-tip{opacity:1;visibility:visible}
.dsh-usage-view .usage-recommendations{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--usage-border);border-radius:12px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));box-shadow:var(--usage-card-shadow)}
.dsh-usage-view .usage-recommendations-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsh-usage-view .usage-recommendations-head strong{font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-recommendations-head span{font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-recommendation-list{display:flex;flex-direction:column;gap:6px}
.dsh-usage-view .usage-recommendation{border:1px solid var(--usage-border);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 98%,#3b82f6 2%);overflow:hidden}
.dsh-usage-view .usage-recommendation summary{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;cursor:pointer;list-style:none}
.dsh-usage-view .usage-recommendation summary::-webkit-details-marker{display:none}
.dsh-usage-view .usage-recommendation summary::after{content:"▸";margin-left:auto;font-size:10px;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-recommendation[open] summary::after{content:"▾"}
.dsh-usage-view .usage-recommendation summary strong{font-size:12.5px;font-weight:600;line-height:1.45;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-recommendation-action{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:20px;padding:0 8px;border:1px solid transparent;border-radius:10px;font-size:10.5px;font-weight:500;line-height:1;white-space:nowrap}
.dsh-usage-view .usage-recommendation-action.good{border-color:#BFE5C8;background:#EEF9F1;color:#1F7A3B}
.dsh-usage-view .usage-recommendation-action.warn{border-color:#F2D39B;background:#FFF6E5;color:#8A5A00}
.dsh-usage-view .usage-recommendation-action.info{border-color:#BFDBFE;background:#EEF4FF;color:#2563EB}
.dsh-usage-view .usage-recommendation-impact{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-recommendation-body{padding:8px 12px 10px;border-top:1px solid var(--usage-border);background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-view .usage-recommendation-summary{margin:0 0 6px;font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-recommendation-table{display:flex;flex-direction:column;gap:4px}
.dsh-usage-view .usage-recommendation-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:1px 10px;font-size:11px;line-height:1.45}
.dsh-usage-view .usage-recommendation-row-label{font-weight:500;color:var(--dsw-alias-label-primary,var(--text,#0f172a));overflow-wrap:anywhere}
.dsh-usage-view .usage-recommendation-row-value{color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap}
.dsh-usage-view .usage-recommendation-row-note{grid-column:1/-1;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8));overflow-wrap:anywhere}
.dsh-usage-view .usage-tool-groups{display:flex;flex-direction:column;gap:8px}
.dsh-usage-view .usage-tool-group{display:block;padding-top:8px;border-top:1px solid var(--usage-border)}
.dsh-usage-view .usage-tool-group:first-child{border-top:0;padding-top:0}
.dsh-usage-view .usage-tool-group-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;list-style:none}
.dsh-usage-view .usage-tool-group-head::-webkit-details-marker{display:none}
.dsh-usage-view .usage-tool-group-head::after{content:"▸";margin-left:auto;font-size:10px;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-tool-group[open] .usage-tool-group-head::after{content:"▾"}
.dsh-usage-view .usage-tool-group-body{padding-top:4px}
.dsh-usage-view .usage-tool-group-head strong{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-tool-picker-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px 12px;padding-right:4px}
.dsh-usage-view .usage-tool-picker-item{display:flex;align-items:flex-start;gap:6px;min-width:0;padding:3px 0;font-size:11px;line-height:1.35;cursor:pointer}
.dsh-usage-view .usage-tool-picker-item.usage-tool-stat-item{cursor:default}
.dsh-usage-view .usage-tool-picker-text{display:flex;flex-direction:column;min-width:0;gap:1px}
.dsh-usage-view .usage-tool-picker-name{font-weight:500;color:var(--dsw-alias-label-primary,var(--text,#0f172a));overflow-wrap:anywhere}
.dsh-usage-view .usage-tool-picker-meta{font-size:10px;line-height:1.4;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8));overflow-wrap:anywhere}
.dsh-usage-view .usage-tool-picker-desc{display:block;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:normal;overflow-wrap:anywhere}
.dsh-usage-view .usage-tool-picker-item.is-inactive{opacity:.58}
.dsh-usage-view .usage-tool-picker-item.is-essential .usage-tool-picker-name,.dsh-usage-view .usage-tool-picker-item.is-essential .usage-tool-picker-desc{color:#dc2626}
.dsh-usage-view .usage-recommendation-confidence{display:block;margin-top:6px;font-size:10px;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-command-summary{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.dsh-usage-view .usage-command-metric{display:flex;flex-direction:column;gap:2px;min-height:62px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f6f8fb))}
.dsh-usage-view .usage-command-metric span{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-command-metric strong{font-size:20px;font-weight:600;line-height:1.25;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-command-metric span:last-child{font-size:10px}
.dsh-usage-view .usage-command-notable{display:flex;flex-direction:column;gap:0;margin-top:4px}
.dsh-usage-view .usage-command-notable > strong{font-size:14px;font-weight:600;margin-bottom:4px;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-command-notable-row{display:grid;grid-template-columns:58px minmax(0,1fr) auto;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f6f8fb));margin-top:4px;font-size:11px}
.dsh-usage-view .usage-command-notable-kind{color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-command-notable-label{overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-command-notable-value{color:var(--usage-attribution,#2563eb);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-usage-view .usage-command-list-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:4px}
.dsh-usage-view .usage-command-list-head strong{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-command-filter{width:220px;height:30px;padding:0 10px;border:1px solid var(--usage-border);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,var(--text,#0f172a));font:inherit;font-size:11px}
.dsh-usage-view .usage-command-list{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto;padding-right:4px}
.dsh-usage-view .usage-command-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;padding:7px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f6f8fb));font-size:11px}
.dsh-usage-view .usage-command-label{overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-command-count{color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-usage-view .usage-command-bar{grid-column:1/-1;display:block;height:3px;border-radius:2px;background:#59C7B4}
.dsh-usage-view .usage-command-note{padding:2px 2px 0;font-size:10px;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-chart-card .usage-chart{border:0;border-radius:10px;min-height:240px;background:transparent}
.dsh-usage-view .usage-chart-card .usage-legend{grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}
.dsh-usage-view-body > .usage-tooltip .usage-detail-head{top:-12px;margin:-12px -18px 10px -16px;padding:7px 18px 7px 16px;cursor:default;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-view-body > .usage-tooltip .usage-detail-title{font-size:12px}
.dsh-usage-card .usage-chart g.usage-token-bar,.dsh-usage-card .usage-chart g.usage-cost-bar,.dsh-usage-card .usage-chart g.usage-billable-bar{cursor:pointer}
.dsh-usage-card .usage-chart .usage-bar-hover{opacity:0}
.dsh-usage-card .usage-chart g.usage-token-bar:hover .usage-bar-hover,.dsh-usage-card .usage-chart g.usage-cost-bar:hover .usage-bar-hover,.dsh-usage-card .usage-chart g.usage-billable-bar:hover .usage-bar-hover{opacity:1}
.dsh-usage-card .usage-chart g.usage-bar-hover-on .usage-bar-hover{opacity:1}
.usage-chart-hover-tip{position:fixed;z-index:2147483010;display:inline-flex;align-items:baseline;gap:8px;padding:5px 9px;border:1px solid var(--dsw-alias-border-l2,var(--border,#cbd5e1));border-radius:8px;background:var(--dsw-alias-bg-layer-3,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 6px 20px rgba(15,23,42,.14);font-size:11px;line-height:1.4;white-space:nowrap;pointer-events:none}
.usage-chart-hover-tip[hidden]{display:none}
.usage-chart-hover-tip strong{font-weight:600;color:var(--usage-attribution,#2563eb)}
.usage-chart-hover-tip span{color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-detail-summary{padding:4px 0 14px;border-bottom:1px solid var(--usage-border)}
.dsh-usage-view .usage-detail-summary-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsh-usage-view .usage-detail-summary .usage-detail-index{display:inline;margin:0;font-size:28px;line-height:1.05;font-weight:700;letter-spacing:-.02em;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-detail-meta{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-detail-hit{display:inline-flex;align-items:center;box-sizing:border-box;height:24px;margin-left:auto;padding:0 11px;border:1px solid #a7f3d0;border-radius:12px;background:#ecfdf5;color:#047857;font-size:11px;font-weight:500;line-height:1;white-space:nowrap}
.dsh-usage-view .usage-detail-hit.low{border-color:#fecaca;background:#fee2e2;color:#dc2626}
.dsh-usage-view .usage-detail-model{margin-top:5px;font-size:11px;font-weight:400;letter-spacing:.02em;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-detail-metrics{display:flex;flex-direction:column;gap:0;margin:8px 0 4px}
.dsh-usage-view .usage-detail-metric{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:2px 12px;padding:10px 0;border-bottom:1px solid rgba(15,23,42,.07);font-size:12px;line-height:1.45}
.dsh-usage-view .usage-detail-metric:last-child{border-bottom:0}
.dsh-usage-view .usage-detail-metric-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap}
.dsh-usage-view .usage-detail-metric .usage-detail-metric-value{display:block;margin:0;font-size:18px;font-weight:600;line-height:1.15;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;letter-spacing:-.01em;color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-view .usage-detail-metric-sub{grid-column:1/-1;font-size:11px;font-weight:400;line-height:1.55;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));word-break:break-word}
.dsh-usage-card .usage-tooltip-cache-group{border-color:#fee2e2;background:#fffafa}
.dsh-usage-card .usage-tooltip-cache-group.red{border-color:#fecaca;background:#fff5f5}
.dsh-usage-view .usage-tooltip-cache-group .usage-tooltip-cache{margin:0;padding:12px 12px 4px;border-top:0}
.dsh-usage-view .usage-tooltip-cache-group .usage-tooltip-cache > span{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:20px;margin-bottom:6px;padding:0 12px;border:1px solid #fecaca;border-radius:10px;background:#fee2e2;color:#b91c1c;font-size:11px;font-weight:700;line-height:1}
.dsh-usage-view .usage-tooltip-cache-group.red .usage-tooltip-cache p{color:#7f1d1d}
.dsh-usage-view .usage-manual-toggle{display:block;margin:10px 0 0 auto;padding:0;border:0;background:transparent;color:var(--usage-attribution,#3b82f6);font:inherit;font-size:11px;cursor:pointer}
.dsh-usage-view .usage-manual-toggle:hover{text-decoration:underline}
.dsh-usage-view .usage-manual-attribution[hidden]{display:none}
.dsh-usage-view .usage-archive-context{gap:10px 9px;margin-top:0;padding:12px 14px 12px;font-size:12px}
.dsh-usage-view .usage-archive-context > .usage-archive-title{display:none}
.dsh-usage-view .usage-request-row{display:flex;flex:1 1 100%;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.dsh-usage-view .usage-request-label{flex:0 0 62px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap}
.dsh-usage-view .usage-request-actions{display:flex;flex:1 1 auto;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.dsh-usage-view .usage-archive-note{flex-basis:100%;margin-top:-1px;font-size:10px;color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-archive-action{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:30px;padding:0 10px;border:1px solid #d8e0ea;border-radius:8px;background:#fff;color:var(--dsw-alias-label-primary,var(--text,#1e293b));font:inherit;font-size:12px;font-weight:500;line-height:1;text-decoration:none;white-space:nowrap;cursor:pointer}
.dsh-usage-view .usage-archive-action:hover{background:#f5f8fc}
.dsh-usage-view a.usage-archive-primary{border-color:#f08a00;background:#FF9F1C;color:#332200;font-weight:600}
.dsh-usage-view a.usage-archive-primary:hover{background:#FFB53A}
.dsh-usage-view .usage-archive-secondary{border-color:#d8e0ea;background:#fff;color:var(--dsw-alias-label-primary,var(--text,#1e293b));font-weight:500}
.dsh-usage-view .usage-archive-secondary:hover{background:#f5f8fc}
.dsh-usage-view a.usage-archive-json{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:30px;padding:0 10px;border:1px solid #d8e0ea;border-radius:8px;background:#fff;color:var(--dsw-alias-label-primary,var(--text,#1e293b));font-size:12px;font-weight:500;line-height:1;text-decoration:none;white-space:nowrap}
.dsh-usage-view a.usage-archive-json:hover{background:#f5f8fc}
.dsh-usage-view .usage-archive-select{height:30px;padding:0 8px;border:1px solid #d8e0ea;border-radius:8px;background:#fff;color:var(--dsw-alias-label-primary,var(--text,#1e293b));font-size:12px;font-weight:500}
.dsh-usage-view .usage-request-actions :is(button,a,select):focus-visible{outline:2px solid #3b82f6;outline-offset:2px}
.dsh-usage-view .usage-archive-summary{flex-basis:100%;margin-top:0;padding:12px 14px;border:2px solid #f2ce93;border-left:2px solid #FF9F1C;border-radius:8px;background:#fff6e5;font-size:12px;line-height:1.55}
.dsh-usage-view .usage-archive-summary:empty{display:none}
.dsh-usage-view .usage-archive-first-change{font-size:12.5px;font-weight:600;color:#5b3600}
.dsh-usage-view .usage-change-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsh-usage-view .usage-change-title{flex:0 0 auto}
.dsh-usage-view .usage-change-bar{position:relative;display:flex;flex:1 1 150px;align-items:center;min-width:120px;height:14px}
.dsh-usage-view .usage-change-track{display:flex;width:100%;height:10px;overflow:hidden;border:1px solid rgba(91,54,0,.18);border-radius:5px;background:#fff}
.dsh-usage-view .usage-change-segment{display:block;min-width:0;height:100%;border-right:1px solid rgba(255,255,255,.65)}
.dsh-usage-view .usage-change-segment:last-child{border-right:0}
.dsh-usage-view .usage-change-marker{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;border-radius:1px;background:#5b3600;box-shadow:0 0 0 1px rgba(255,255,255,.75)}
.dsh-usage-view .usage-archive-summary-line{margin-top:4px;font-size:12px;font-weight:400;color:#7c4a03;line-height:1.55}
.dsh-usage-card .usage-tooltip-group{margin-top:8px;border:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0));border-radius:8px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));overflow:hidden}
.dsh-usage-card .usage-tooltip-group > summary{cursor:pointer;padding:7px 10px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,var(--text,#0f172a));user-select:none}
.dsh-usage-card .usage-tooltip-group > summary:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc))}
.dsh-usage-card .usage-tooltip-group[open] > summary{border-bottom:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0))}
.dsh-usage-card .usage-tooltip-group > :not(summary){margin-left:10px;margin-right:10px}
.dsh-usage-card .usage-tooltip-group > :last-child:not(summary){margin-bottom:8px}
/* 新版视觉统一：统一的边框、阴影、圆角、字号和间距；线条用 l2，避免在白底上消失。 */
.dsh-usage-view.dsh-usage-card{container-type:inline-size;container-name:usage-view;--usage-border:var(--dsw-alias-border-l3,var(--border,#cbd5e1));--usage-card-shadow:0 4px 16px rgba(15,23,42,.05);--usage-strip-bg:rgba(15,23,42,.025);background:color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 95%,var(--dsw-alias-label-primary,#0f172a) 5%)}
body.dsh-usage-view-active [data-width-handle]{display:none!important}
body.dsh-usage-view-active [data-sidebar-right-panel][data-sidebar-right-open]{border-left:1px solid var(--dsw-alias-border-l3,var(--border,#cbd5e1));box-shadow:-8px 0 24px rgba(15,23,42,.06)}
.dsh-usage-view .usage-info-card,.dsh-usage-view .usage-attribution-card,.dsh-usage-view .usage-chart-card{border:1px solid var(--usage-border);background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));box-shadow:var(--usage-card-shadow)}
.dsh-usage-view .usage-summary-row{gap:12px}
.dsh-usage-view .usage-info-card{padding:14px 16px;min-height:152px}
.dsh-usage-view .usage-info-head{margin-bottom:10px}
.dsh-usage-view .usage-info-title{font-size:13px}
.dsh-usage-view .usage-info-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-info-value{font-size:15px;font-weight:500}
.dsh-usage-view .usage-info-grid-5 .usage-info-value{font-size:12px}
.dsh-usage-view .usage-attribution-card{padding:12px 16px}
.dsh-usage-view .usage-cache-summary{gap:8px}
.dsh-usage-view .usage-cache-summary-title{flex:0 0 100%;font-size:13px;font-weight:700}
.dsh-usage-view .usage-cache-chip{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:21px;padding:0 15px;border:1px solid #E2E7EE;border-radius:10.5px;background:#EEF1F5;font-size:11px;line-height:1}
.dsh-usage-view .usage-cache-chip:hover{background:#E5EAF1}
.dsh-usage-view .usage-cache-chip.active{border-color:#bfdbfe;background:#eef4ff;color:var(--usage-attribution,#2563eb)}
.dsh-usage-view .usage-cache-chip.red{border-color:#fecaca;background:#fee2e2;color:#b91c1c}
.dsh-usage-view .usage-cache-chip.red.active{border-color:#fca5a5;background:#fee2e2;color:#b91c1c;box-shadow:0 0 0 2px rgba(220,38,38,.06)}
.dsh-usage-view .usage-cache-pick-item{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:20px;padding:0 13px;border-color:var(--usage-border);border-radius:10px;font-size:11px;line-height:1}
.dsh-usage-view .usage-cache-pick-item.active{border-color:#bfdbfe;background:#eef4ff}
.dsh-usage-view .usage-attribution-card .usage-cache-picker{border-top-color:var(--usage-border)}
.dsh-usage-view .usage-chart-card{padding:18px 20px 12px;gap:12px}
.dsh-usage-view .usage-chart-card-head strong{font-size:17px}
.dsh-usage-view .usage-chart-card-head span{font-size:11px}
.dsh-usage-view .usage-hint-trigger{margin-left:auto;padding:4px 10px;border:1px solid var(--usage-border);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));font:inherit;font-size:11px;line-height:1.4;white-space:nowrap;cursor:pointer}
.dsh-usage-view .usage-hint-trigger:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.dsh-usage-hint-overlay{position:fixed;inset:0;z-index:2147483005;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.42);backdrop-filter:blur(2px)}
.dsh-usage-hint-modal{display:flex;flex-direction:column;width:min(760px,94vw);max-height:82vh;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,var(--border,#cbd5e1));border-radius:14px;background:var(--dsw-alias-bg-overlay,var(--surface,#fff));color:var(--dsw-alias-label-primary,var(--text,#0f172a));box-shadow:0 24px 60px rgba(15,23,42,.28)}
.usage-hint-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--border,#e2e8f0))}
.usage-hint-modal-head strong{font-size:14px;font-weight:600}
.usage-hint-modal-close{width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));font:inherit;font-size:20px;line-height:1;cursor:pointer}
.usage-hint-modal-close:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f1f5f9));color:var(--dsw-alias-label-primary,var(--text,#0f172a))}
.usage-hint-modal-body{overflow:auto;padding:16px 18px 20px}
.dsh-usage-hint-modal .usage-hint-list{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px 16px;margin:0;padding:0;border:0;border-radius:0;background:transparent;font-size:12px;line-height:1.65}
.dsh-usage-hint-modal .usage-hint-list dt{color:var(--dsw-alias-label-primary,var(--text,#0f172a));font-weight:600;white-space:nowrap}
.dsh-usage-hint-modal .usage-hint-list dd{margin:0;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view-body > .usage-body{gap:12px;padding:16px 20px 28px}
.dsh-usage-view-body > .usage-tooltip{border-left:1px solid var(--usage-border);box-shadow:-8px 0 24px rgba(15,23,42,.06);padding:16px 20px 24px 18px}
.dsh-usage-view-body > .usage-tooltip .usage-detail-head{top:-16px;margin:-16px -20px 12px -18px;padding:10px 20px 10px 18px;border-bottom-color:var(--usage-border);background:var(--dsw-alias-bg-layer-1,var(--surface,#fff))}
.dsh-usage-view .usage-detail-summary{border-bottom-color:var(--usage-border);padding:4px 0 14px}
.dsh-usage-view .usage-detail-metrics{gap:0}
.dsh-usage-card .usage-tooltip-group{margin-top:10px;border:2px solid #E6D4BB;border-radius:12px}
.dsh-usage-card .usage-tooltip-group > summary{padding:8px 12px}
.dsh-usage-view .usage-tooltip-group > summary{padding:10px 14px;font-size:13px;font-weight:600}
.dsh-usage-card .usage-tooltip-group[open] > summary{border-bottom-color:var(--usage-border)}
.dsh-usage-card .usage-tooltip-group[open]{padding-bottom:10px}
.dsh-usage-view .usage-tooltip-group{background:color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 98%,#3b82f6 2%)}
.dsh-usage-card .usage-tooltip-group > :not(summary){margin-left:12px;margin-right:12px}
.dsh-usage-card .usage-tooltip-cache-group{border-color:#fecaca;background:#fffafa}
.dsh-usage-card .usage-tooltip-cache-group.red{border-color:#fca5a5;background:#fff3f3}
.dsh-usage-view .usage-controls{gap:10px 12px}
.dsh-usage-view .usage-scopes,.dsh-usage-view .usage-lanes{border-color:var(--usage-border)}
.dsh-usage-view .usage-budget-input{padding:5px 10px;border:1px solid var(--usage-border);border-radius:9px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));gap:6px}
.dsh-usage-view .usage-budget-input input{border:0;border-radius:0;background:transparent;width:72px;padding:0;line-height:1.4}
.dsh-usage-view .usage-budget-input input:focus{outline:none}
.dsh-usage-view .usage-balance{padding:5px 10px;border:1px solid var(--usage-border);border-radius:9px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));gap:6px}
.dsh-usage-view .usage-budget-used{font-size:11px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b));white-space:nowrap}
.dsh-usage-view .usage-budget-used.over-budget{color:var(--usage-over,#dc2626)}
.dsh-usage-view .usage-budget-used.muted{color:var(--dsw-alias-label-caption,var(--faint,#94a3b8))}
.dsh-usage-view .usage-budget-input .usage-budget-meter{display:inline-block;flex:0 0 auto;width:104px;height:8px;margin:0 0 0 2px;border-radius:999px;background:#ECE6DC;box-shadow:inset 0 0 0 1px rgba(91,54,0,.12);overflow:hidden}
.dsh-usage-view .usage-budget-input .usage-budget-meter[hidden]{display:none}
.dsh-usage-view .usage-cost-unit{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--muted,#64748b))}
.dsh-usage-view .usage-cost-unit-select{padding:5px 8px;border:1px solid var(--usage-border);border-radius:8px;background:var(--dsw-alias-bg-layer-1,var(--surface,#fff));color:inherit;font:inherit;font-size:12px}
.dsh-usage-view .usage-budget-input input,.dsh-usage-view .usage-export{border-color:var(--usage-border);border-radius:8px}
.dsh-usage-view .usage-export{padding:5px 12px;transition:background .12s ease,border-color .12s ease}
.dsh-usage-view .usage-export{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:30px;padding:0 12px;border-color:#d8e0ea;border-radius:8px;background:#fff;color:var(--dsw-alias-label-primary,var(--text,#1e293b));font-size:12px;font-weight:500;line-height:1}
.dsh-usage-view .usage-export:hover{background:#f5f8fc;border-color:#d8e0ea}
.dsh-usage-view .usage-export:hover{background:var(--dsw-alias-bg-layer-2,var(--surface-2,#f8fafc));border-color:var(--dsw-alias-border-l3,var(--border,#cbd5e1))}
@container usage-view (max-width:1080px){
  .dsh-usage-view-body.has-detail{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto;position:static;overflow:auto}
  .dsh-usage-view-body.has-detail > .usage-body{height:auto;overflow:visible}
  .dsh-usage-view-body.has-detail > .usage-tooltip{position:static!important;top:auto;right:auto;bottom:auto;left:auto!important;width:auto;max-width:none;height:auto;min-height:0;max-height:none;z-index:auto;overflow:visible;border:0;border-top:1px solid var(--usage-border);box-shadow:none;padding:16px 20px 24px}
  .dsh-usage-view-body.has-detail > .usage-tooltip .usage-detail-head{top:0;margin:0 0 12px;padding:0 0 10px;background:transparent}
}
@container usage-view (max-width:900px){
  .dsh-usage-view .usage-summary-row{grid-template-columns:minmax(0,1fr)}
  .dsh-usage-view-body > .usage-body{padding:12px 14px 20px}
}
@container usage-view (max-width:700px){
  .dsh-usage-view-body > .usage-body{padding:10px 10px 18px}
  .dsh-usage-view-body.has-detail > .usage-tooltip{padding:14px 12px 22px}
  .dsh-usage-view .usage-info-card{padding:12px}
  .dsh-usage-view .usage-info-grid-5{grid-template-columns:repeat(3,minmax(0,1fr))}
  .dsh-usage-view .usage-chart-card{padding:14px 12px 10px}
  .dsh-usage-view .usage-hint-trigger{margin-left:0}
  .dsh-usage-view .usage-exports{margin-left:0;flex-wrap:wrap}
  .dsh-usage-view .usage-tool-picker-list{grid-template-columns:minmax(0,1fr)}
  .dsh-usage-view .usage-command-list-head{flex-wrap:wrap}
  .dsh-usage-view .usage-command-filter{width:100%}
}
body.dsh-usage-dragging{user-select:none;-webkit-user-select:none;cursor:default}
`;

  function ensureStyles() {
    let style = document.getElementById(STYLE_ID);
    if (style) {
      if (style.textContent !== STYLES) style.textContent = STYLES;
      return () => {};
    }
    style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLES;
    document.head.append(style);
    return () => style.remove();
  }

  function UsageButton(props) {
    const current = useStore();
    const label = currentCharacter() === null ? `${t("usageTitle")}（经典）` : t("usageTitle");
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
        title: currentCharacter() === null
          ? "打开用量（经典弹窗）；新版用量在会话视图的“用量”标签页"
          : t("usageTitle"),
        "aria-expanded": current.open ? "true" : "false",
        onClick: () => setOpen(!store.open),
      },
      label,
    );
  }

  /** DSH 新版用量主视图：沿用同一套渲染器和数据，只换容器与详情布局。 */
  function UsageView(props) {
    const sessionId = props && typeof props.usageSessionId === "string"
      ? props.usageSessionId
      : (props && typeof props.sessionId === "string" ? props.sessionId : null);
    const bodyRef = React.useRef(null);
    React.useEffect(() => {
      if (!bodyRef.current || !sessionId) return undefined;
      store.sessionId = sessionId;
      document.body.classList.add("dsh-usage-view-active");
      const instance = mountUsage(bodyRef.current);
      void instance.load();
      return () => {
        if (typeof instance.closeOverlays === "function") instance.closeOverlays();
        document.body.classList.remove("dsh-usage-view-active");
        if (bodyRef.current) bodyRef.current.textContent = "";
      };
    }, [sessionId]);
    return h(
      "div",
      { className: "dsh-usage-view dsh-usage-card" },
      h("div", { ref: bodyRef, className: "dsh-usage-view-body" }),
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
        if (typeof instance.closeOverlays === "function") instance.closeOverlays();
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
      try {
        const remoteSessionOf = () => {
          try {
            if (typeof ctx.get === "function") {
              const direct = ctx.get("remote.session");
              if (direct && typeof direct.openWorkspacePath === "function") return direct;
            }
            const remote = typeof ctx.get === "function" ? ctx.get("remote") : ctx.remote;
            const sessionRemote = remote && remote.session;
            return sessionRemote && typeof sessionRemote.openWorkspacePath === "function" ? sessionRemote : null;
          } catch {
            return null;
          }
        };
        openLocalFile = async (path, application) => {
          const sessionRemote = remoteSessionOf();
          if (!sessionRemote) return { ok: false, reason: "没有找到本机打开服务" };
          try {
            const request = application ? { path, application } : { path };
            const result = await sessionRemote.openWorkspacePath(request);
            if (result?.ok === true) return { ok: true };
            const error = result?.error;
            const code = error && typeof error.code === "string" ? error.code : "";
            const message = error && typeof error.message === "string" ? error.message : "本机打开失败";
            return { ok: false, reason: code ? `${message}（${code}）` : message };
          } catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : String(error) };
          }
        };
        listLocalApps = async (path) => {
          const sessionRemote = remoteSessionOf();
          if (!sessionRemote || typeof sessionRemote.workspacePathApplications !== "function") return [];
          try {
            const result = await sessionRemote.workspacePathApplications({ path });
            if (result?.ok !== true || !Array.isArray(result.value)) return [];
            return result.value.filter((app) => app && typeof app.id === "string" && typeof app.name === "string");
          } catch {
            return [];
          }
        };
        if (currentCharacter() === null) {
          openDshPreview = (sessionId, absolutePath) => {
            if (!sessionId || !absolutePath) return false;
            const sidebarRight = typeof ctx.get === "function" ? ctx.get("sidebarRight") : ctx.sidebarRight;
            if (!sidebarRight || typeof sidebarRight.openResource !== "function") return false;
            try {
              const encode = (part) => encodeURIComponent(part).replace(/%3A/gi, ":");
              const normalized = String(absolutePath).replace(/\\/g, "/");
              const address = `dsh-resource://file/session/${encode(String(sessionId))}/${normalized.split("/").map(encode).join("/")}`;
              sidebarRight.openResource(address);
              return true;
            } catch {
              return false;
            }
          };
        }
      } catch {
        openLocalFile = null;
        listLocalApps = null;
        openDshPreview = null;
      }
      ctx.effect(() => ensureStyles());
      if (currentCharacter() === null) {
        try {
          ctx.slots.inject("conversation.view", () => ctx.slots.register({
            name: "conversation.view",
            id: "dsh-usage",
            order: 20,
            label: () => `📊 ${t("usageTitle")}`,
            inject: (sessionId) => ({ usageSessionId: String(sessionId) }),
          }, UsageView));
        } catch (error) {
          // Other hosts may not provide the conversation view slot; the classic popup still works.
          console.warn("[dsh-usage] conversation view unavailable", error);
        }
      }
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

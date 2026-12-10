/**
 * 用量统计的服务端半边。
 *
 * 两条精确路由：
 * - `GET /dsh-token-cost-usage/ping` 健康探针；
 * - `GET /dsh-token-cost-usage/series?session=<id>&scope=session|today|project` 读出每次模型调用的用量。
 *
 * 会话数据来自宿主标准服务：`sessions`（内存里的活会话）优先，跨会话聚合再借助
 * `sessionPersistence.list/open` 读已落盘的会话。两者都不可用时接口返回
 * available:false，浏览器半边据此显示明确空态。
 *
 * 费率按官方价目表（人民币 / 百万 token）折算：高峰价是空闲价的两倍，
 * 北京时间周一至周五 9:00-12:00、14:00-18:00 为高峰，其余（含周末、法定节假日）为空闲。
 * pricing.json 可覆盖价目、窗口、节假日与美元汇率。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const PACKAGE = "dsh-token-cost-usage";

/** Cordis：没有 webServer 服务就等待，而不是在 apply 里裸取属性。 */
export const inject = ["webServer"];

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

/** 宿主对会话 id 的写法不完全一致：带不带 `session-` 前缀都试一遍。 */
function findSession(sessions, sessionId) {
  const candidates = [sessionId, `session-${sessionId}`, sessionId.replace(/^session-/, "")];
  for (const id of candidates) {
    const session = sessions.get(id);
    if (session) return session;
  }
  return undefined;
}

/** 悬停面板最多展示这么多字；会话日志里的长参数/长结果不该整段发到浏览器。 */
const TEXT_LIMIT = 500;
const ARGUMENT_LIMIT = 300;
/** 聚合视图会一次带回很多调用，文字截得更短，避免几 MB 的响应。 */
const AGGREGATE_TEXT_LIMIT = 220;
const AGGREGATE_RESULT_LIMIT = 200;
/** 单次请求最多合并的会话数与调用数。 */
const MAX_SESSIONS = 24;
const MAX_CALLS = 4000;

function clip(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 消息内容里只取正文文本块（图片、思考、工具调用各有自己的块类型）。 */
function joinedText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string" && block.text.length > 0) parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function textOfContent(content, limit = TEXT_LIMIT) {
  return clip(joinedText(content), limit);
}

/**
 * 用户消息：宿主会把系统提醒作为用户消息注入，面板里只留用户自己说的话。
 * 整条都是提醒时返回空串，调用方据此保留上一条真正的用户消息。
 */
function userTextOf(content, limit = TEXT_LIMIT) {
  const text = joinedText(content)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clip(text, limit);
}

function textOfMessage(message, limit = TEXT_LIMIT) {
  if (message === null || typeof message !== "object") return "";
  return textOfContent(message.content, limit);
}

// ---- 价目表 ------------------------------------------------------------

/**
 * 官方价（人民币 / 百万 token），高峰价是空闲价的两倍。
 * deepseek-flash 与 deepseek-v4-pro 与官方文档一致；同目录 pricing.json 可覆盖。
 */
const DEFAULT_PRICING = {
  currency: "CNY",
  usdPerCny: 0.139,
  peak: { windows: [["09:00", "12:00"], ["14:00", "18:00"]], timeZone: "Asia/Shanghai", weekdaysOnly: true },
  holidays: [],
  models: {
    "deepseek-flash": {
      peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
      offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    },
    "deepseek-v4-pro": {
      peak: { input: 9, cacheRead: 0.3, cacheWrite: 9, output: 27 },
      offPeak: { input: 4.5, cacheRead: 0.15, cacheWrite: 4.5, output: 13.5 },
    },
  },
};
const PRICE_FIELDS = ["input", "cacheRead", "cacheWrite", "output"];
let pricingTable = null;

/** 数字字段只采纳非负有限值，缺的字段沿用兜底价。 */
function numbersOf(value) {
  const entry = {};
  for (const field of PRICE_FIELDS) {
    const number = Number(value?.[field]);
    if (Number.isFinite(number) && number >= 0) entry[field] = number;
  }
  return entry;
}

function pricingOf() {
  if (pricingTable !== null) return pricingTable;
  const table = {
    currency: DEFAULT_PRICING.currency,
    usdPerCny: DEFAULT_PRICING.usdPerCny,
    peak: { ...DEFAULT_PRICING.peak },
    holidays: [...DEFAULT_PRICING.holidays],
    models: {},
  };
  for (const [key, value] of Object.entries(DEFAULT_PRICING.models)) table.models[key] = { ...value };
  try {
    const parsed = JSON.parse(readFileSync(join(import.meta.dirname, "pricing.json"), "utf8"));
    if (parsed !== null && typeof parsed === "object") {
      if (typeof parsed.currency === "string") table.currency = parsed.currency;
      const rate = Number(parsed.usdPerCny);
      if (Number.isFinite(rate) && rate > 0) table.usdPerCny = rate;
      if (parsed.peak && typeof parsed.peak === "object") table.peak = { ...table.peak, ...parsed.peak };
      if (Array.isArray(parsed.holidays)) table.holidays = parsed.holidays.map(String);
      // 兼容两种写法：v2 的 models.{峰/谷}，以及老的扁平单档价。
      const models = parsed.models && typeof parsed.models === "object" ? parsed.models : parsed;
      for (const [key, value] of Object.entries(models)) {
        if (key === "models" || key === "peak" || key === "currency" || value === null || typeof value !== "object") continue;
        const peak = numbersOf(value.peak);
        const offPeak = numbersOf(value.offPeak);
        // 单个模型可以带自己的计价货币（例如人民币价目的表里混一条美元价的第三方模型）。
        const modelCurrency = typeof value.currency === "string" ? { currency: value.currency } : {};
        if (Object.keys(peak).length > 0 || Object.keys(offPeak).length > 0) {
          const base = table.models[key] ?? {};
          table.models[key] = {
            ...modelCurrency,
            peak: { ...(base.peak ?? {}), ...peak },
            offPeak: { ...(base.offPeak ?? {}), ...offPeak },
          };
          continue;
        }
        const flat = numbersOf(value);
        if (Object.keys(flat).length > 0) {
          // 老格式：单一价，全天同一档（peak 与 offPeak 都填同一个值）。
          table.models[key] = { ...modelCurrency, peak: { ...flat }, offPeak: { ...flat } };
        }
      }
    }
  } catch {
    // 没有 pricing.json：只用内置单价。
  }
  pricingTable = table;
  return table;
}

/** 北京时间 = UTC+8（无夏令时）；返回小时、分钟、星期（0=周日）与日期键。 */
function beijingOf(timeMs) {
  const shifted = new Date(timeMs + 8 * 3_600_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
    dayKey: key,
  };
}

function minutesOfClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? "").trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 这一次调用落在高峰还是空闲时段。 */
function windowOf(timeMs) {
  const pricing = pricingOf();
  const peak = pricing.peak ?? {};
  const moment = beijingOf(Number.isFinite(timeMs) ? timeMs : Date.now());
  if (pricing.holidays.includes(moment.dayKey)) return "offPeak";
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

function priceOf(provider, model) {
  const table = pricingOf();
  const entry = table.models[`${provider}/${model}`] ?? table.models[model];
  if (!entry) return null;
  const currency = entry.currency ?? table.currency;
  const toUsd = currency === "CNY" ? (pricing) => {
    const out = {};
    for (const field of PRICE_FIELDS) {
      if (entry[pricing]?.[field] !== undefined) out[field] = entry[pricing][field] * table.usdPerCny;
    }
    return out;
  } : (pricing) => ({ ...(entry[pricing] ?? {}) });
  return { peak: toUsd("peak"), offPeak: toUsd("offPeak") };
}

/**
 * 一次调用的美元费用，带分项与所在时段。
 * 宿主以后真返回金额时直接用它，不再按单价折算。
 */
function costOf(provider, model, usage, timeMs) {
  const provided = Number(usage.costUsd ?? usage.cost);
  if (Number.isFinite(provided) && provided > 0) {
    return { costUsd: provided, window: "fixed", parts: null };
  }
  const pair = priceOf(provider, model);
  if (!pair) return { costUsd: 0, window: "unknown", parts: null };
  const window = windowOf(timeMs);
  const unit = pair[window] ?? pair.offPeak ?? pair.peak ?? {};
  const input = Math.max(0, Number(usage.inputTokens ?? 0));
  const cacheRead = Math.max(0, Number(usage.cacheReadTokens ?? 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWriteTokens ?? 0));
  const output = Math.max(0, Number(usage.outputTokens ?? 0));
  const parts = {
    input: (input * (unit.input ?? 0)) / 1_000_000,
    cacheRead: (cacheRead * (unit.cacheRead ?? unit.input ?? 0)) / 1_000_000,
    cacheWrite: (cacheWrite * (unit.cacheWrite ?? unit.input ?? 0)) / 1_000_000,
    output: (output * (unit.output ?? 0)) / 1_000_000,
  };
  return {
    costUsd: parts.input + parts.cacheRead + parts.cacheWrite + parts.output,
    window,
    parts,
  };
}

// ---- 会话日志 → 调用列表 ------------------------------------------------

/**
 * 读一段事件，挑出带 usage 的 assistant 消息，并补齐上下文：
 * 同回合最近一条用户消息、消息里的 tool-call 块、随后 tool/result 产出的工具结果。
 */
function callsOf(events, options = {}) {
  const textLimit = options.compact ? AGGREGATE_TEXT_LIMIT : TEXT_LIMIT;
  const argumentLimit = options.compact ? 160 : ARGUMENT_LIMIT;
  const resultLimit = options.compact ? AGGREGATE_RESULT_LIMIT : TEXT_LIMIT;
  const calls = [];
  const namesByCallId = new Map();
  let currentUser = "";
  let pendingResults = [];
  // 每条 assistant 消息的计费路由：优先消息自带的 provider/model，其次最近的请求头。
  let route = { provider: "", model: "" };
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const data = event.data !== null && typeof event.data === "object" ? event.data : {};
    if (event.type === "user/message") {
      const text = userTextOf(data.content, textLimit);
      if (text.length > 0) currentUser = text;
      pendingResults = [];
      continue;
    }
    if (event.type === "tool/call") {
      if (data.callId !== undefined) namesByCallId.set(String(data.callId), String(data.name ?? ""));
      continue;
    }
    if (event.type === "tool/result") {
      const callId = String(data.toolCallId ?? data.message?.source?.callId ?? "");
      pendingResults.push({
        name: namesByCallId.get(callId) ?? String(data.name ?? ""),
        text: clip(textOfMessage(data.message), resultLimit),
      });
      continue;
    }
    if (event.type === "request/header") {
      const config = data.header?.config ?? {};
      if (config.provider !== undefined) route = { ...route, provider: String(config.provider) };
      if (config.model !== undefined) route = { ...route, model: String(config.model) };
      continue;
    }
    if (event.type !== "assistant/message") continue;
    const usage = data.usage;
    if (!usage || typeof usage !== "object") continue;
    const message = data.message !== null && typeof data.message === "object" ? data.message : {};
    const messageRoute = message.source !== null && typeof message.source === "object" ? message.source : {};
    const provider = String(messageRoute.provider ?? route.provider ?? "");
    const model = String(messageRoute.model ?? route.model ?? "");
    const toolCalls = [];
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || block.type !== "tool-call") continue;
        const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
        toolCalls.push({ name: String(block.name ?? ""), arguments: clip(args, argumentLimit) });
      }
    }
    const time = Number(event.time ?? 0);
    const cost = costOf(provider, model, usage, time);
    calls.push({
      seq: Number(event.seq ?? 0),
      turn: Number(data.turn ?? 0),
      step: Number(data.step ?? 0),
      time,
      input: Number(usage.inputTokens ?? 0),
      cached: Number(usage.cacheReadTokens ?? 0),
      cacheWrite: Number(usage.cacheWriteTokens ?? 0),
      output: Number(usage.outputTokens ?? 0),
      reasoning: Number(usage.reasoningTokens ?? 0),
      provider,
      model,
      costUsd: cost.costUsd,
      costWindow: cost.window,
      costParts: cost.parts,
      userText: currentUser,
      assistantText: textOfMessage(message, textLimit),
      toolCalls,
      toolResults: pendingResults,
    });
    pendingResults = [];
  }
  return calls;
}

// ---- 跨会话聚合 --------------------------------------------------------

/** 每会话解析结果的缓存：key 是「id@revision」，revision 变了才重读日志。 */
const callCache = new Map();

function sessionLabelOf(calls) {
  const first = calls.find((call) => call.userText.length > 0);
  const text = first ? first.userText.replace(/\s+/g, " ").trim() : "";
  return text.length > 0 ? clip(text, 32) : "（无用户消息）";
}

/** 一个会话的事件：活会话直接快照，落盘的走 sessionPersistence 读句柄。 */
async function eventsOf(ctx, id) {
  const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
  const live = sessions && typeof sessions.get === "function" ? sessions.get(id) : undefined;
  if (live && typeof live.snapshotEvents === "function") {
    const events = live.snapshotEvents();
    return { events, revision: `live:${events.length}`, total: events.length };
  }
  const persistence = typeof ctx.get === "function" ? ctx.get("sessionPersistence") : undefined;
  if (!persistence || typeof persistence.open !== "function") return null;
  const handle = await persistence.open(id, "read");
  try {
    const read = await handle.read(0);
    return { events: read.events, revision: `disk:${read.events.length}`, total: read.events.length };
  } finally {
    try {
      await handle.close();
    } catch {
      // 读句柄关闭失败不影响本次结果。
    }
  }
}

/**
 * 只读「今天」那一段：事件按时间递增，从末尾按块回溯，找到第一条早于起点的事件就停。
 * 会话日志动辄几 MB，整天全量解析会让第一次打开面板等十几秒。
 */
async function eventsSince(ctx, id, since, knownTotal) {
  const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
  const live = sessions && typeof sessions.get === "function" ? sessions.get(id) : undefined;
  if (live && typeof live.snapshotEvents === "function") {
    const events = live.snapshotEvents();
    return { events: eventsSinceIn(events, since), revision: `live:${events.length}` };
  }
  const persistence = typeof ctx.get === "function" ? ctx.get("sessionPersistence") : undefined;
  if (!persistence || typeof persistence.open !== "function") return null;
  const total = Number(knownTotal ?? 0);
  const handle = await persistence.open(id, "read");
  try {
    if (!(total > 0)) {
      const read = await handle.read(0);
      return { events: eventsSinceIn(read.events, since), revision: `disk:${read.events.length}` };
    }
    let size = Math.min(1500, total);
    for (;;) {
      const offset = Math.max(0, total - size);
      const read = await handle.read(offset, total - offset);
      const events = read.events;
      if (offset === 0) return { events: eventsSinceIn(events, since), revision: `disk:${total}` };
      const first = Number(events[0]?.time ?? 0);
      if (first > 0 && first >= since) {
        // 整块都落在今天之内，说明还得往前多看一段。
        size = Math.min(total, size * 2);
        continue;
      }
      return { events: eventsSinceIn(events, since), revision: `disk:${total}` };
    }
  } finally {
    try {
      await handle.close();
    } catch {
      // 读句柄关闭失败不影响本次结果。
    }
  }
}

/** 截出时间 >= since 的一段，并往前多带一点，保证第一条调用还能拿到所属用户消息。 */
function eventsSinceIn(events, since) {
  const list = Array.isArray(events) ? events : [];
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    if (Number(list[index]?.time ?? 0) >= since) {
      start = index;
      break;
    }
    start = index + 1;
  }
  return list.slice(Math.max(0, start - 40));
}

/** 候选会话列表：落盘快照 + 内存里的活会话，按创建时间倒序。 */
async function candidateSessions(ctx, currentId) {
  const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
  const persistence = typeof ctx.get === "function" ? ctx.get("sessionPersistence") : undefined;
  const byId = new Map();
  if (persistence && typeof persistence.list === "function") {
    try {
      for (const snapshot of await persistence.list()) {
        const header = snapshot?.header;
        if (!header || header.id === undefined) continue;
        byId.set(String(header.id), {
          id: String(header.id),
          createdAt: Number(header.createdAt ?? 0),
          cwd: header.cwd === undefined ? "" : String(header.cwd),
          origin: header.origin ? String(header.origin) : "",
          revision: String(snapshot.revision ?? ""),
          eventCount: Number(snapshot.eventCount ?? 0),
        });
      }
    } catch {
      // 后台不支持列举时退回活会话。
    }
  }
  if (sessions && typeof sessions.list === "function") {
    for (const session of sessions.list()) {
      const id = String(session?.id ?? "");
      if (id.length === 0) continue;
      const header = session.header ?? {};
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          createdAt: Number(header.createdAt ?? 0),
          cwd: header.cwd === undefined ? "" : String(header.cwd),
          origin: header.origin ? String(header.origin) : "",
          revision: "",
        });
      }
    }
  }
  const list = [...byId.values()].sort((left, right) => right.createdAt - left.createdAt);
  // 当前会话永远排第一，其余按创建时间倒序。
  const index = list.findIndex((item) => item.id === currentId);
  if (index > 0) list.unshift(...list.splice(index, 1));
  return list;
}

async function callsForSession(ctx, entry, options = {}) {
  const { compact = false, since = 0 } = options;
  // 「今天」只读尾部一段，缓存也要按起点区分。
  const key = `${entry.id}@${entry.revision}@${since > 0 ? `since:${since}` : "all"}`;
  const cached = callCache.get(key);
  if (cached) return cached;
  let parsed = [];
  try {
    const found = since > 0
      ? await eventsSince(ctx, entry.id, since, entry.eventCount)
      : await eventsOf(ctx, entry.id);
    if (found) parsed = callsOf(found.events, { compact });
  } catch {
    parsed = [];
  }
  // 缓存键用的是列举时看到的 revision；活会话的 revision 由事件数兜底。
  callCache.set(key, parsed);
  if (callCache.size > 64) {
    const oldest = callCache.keys().next().value;
    if (oldest !== undefined) callCache.delete(oldest);
  }
  return parsed;
}

/** 北京时间「今天」的起点（毫秒）。 */
function todayStart() {
  const now = Date.now() + 8 * 3_600_000;
  const midnight = Math.floor(now / 86_400_000) * 86_400_000;
  return midnight - 8 * 3_600_000;
}

function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 会话视图：一个会话的全部调用。
 * 聚合视图：`today`（今天的调用）与 `project`（同一工作目录下的会话）。
 */
async function seriesOf(ctx, options) {
  const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
  const persistence = typeof ctx.get === "function" ? ctx.get("sessionPersistence") : undefined;
  if (!sessions && !persistence) return { available: false, reason: "宿主没有 sessions 服务" };
  const scope = options.scope === "today" || options.scope === "project" ? options.scope : "session";
  const sessionId = options.sessionId;

  if (scope === "session") {
    if (sessionId.length === 0) {
      const live = sessions && typeof sessions.list === "function"
        ? sessions.list().map((item) => ({ id: String(item.id), label: String(item.header?.cwd ?? "") }))
        : [];
      return { available: false, reason: "缺少 session 参数", sessions: live };
    }
    const session = sessions && typeof sessions.get === "function" ? findSession(sessions, sessionId) : undefined;
    if (!session) {
      // 会话可能已归档：还能从落盘日志里读出来。
      const found = persistence ? await eventsOf(ctx, sessionId).catch(() => null) : null;
      if (!found) return { available: false, reason: "找不到这个会话（可能已归档或不属于当前进程）" };
      const calls = callsOf(found.events, {});
      return { available: true, scope, calls, sessions: [{ id: sessionId, label: sessionLabelOf(calls) }] };
    }
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
    const calls = callsOf(events, {});
    return { available: true, scope, calls, sessions: [{ id: String(session.id), label: sessionLabelOf(calls) }] };
  }

  // 聚合视图：先把当前会话的 cwd 当作项目根。
  let projectCwd = options.cwd;
  if (scope === "project" && !projectCwd) {
    const current = sessions && typeof sessions.get === "function" ? findSession(sessions, sessionId) : undefined;
    projectCwd = current?.header?.cwd ?? "";
  }
  const entries = await candidateSessions(ctx, sessionId);
  const start = todayStart();
  const merged = [];
  const usedSessions = [];
  for (const entry of entries) {
    if (usedSessions.length >= MAX_SESSIONS || merged.length >= MAX_CALLS) break;
    // 先按便宜的元数据过滤：子代理会话不计入聚合（它们是把主会话的活干成另一条线）。
    if (entry.origin === "subagent") continue;
    if (scope === "project" && projectCwd && normalizePath(entry.cwd) !== normalizePath(projectCwd)) continue;
    // 「今天」的会话不可能早于今天创建；跨天的长会话靠调用时间再筛一次。
    if (scope === "today" && entry.createdAt > 0 && entry.createdAt < start && entry.id !== sessionId) continue;
    const calls = await callsForSession(ctx, entry, { compact: true, since: scope === "today" ? start : 0 });
    if (calls.length === 0) continue;
    const relevant = scope === "today"
      ? calls.filter((call) => call.time >= start)
      : calls;
    if (relevant.length === 0) continue;
    usedSessions.push({ id: entry.id, label: sessionLabelOf(relevant), createdAt: entry.createdAt, cwd: entry.cwd });
    for (const call of relevant) merged.push({ ...call, session: entry.id });
  }
  merged.sort((left, right) => left.time - right.time);
  const calls = merged.slice(0, MAX_CALLS);
  return {
    available: true,
    scope,
    calls,
    sessions: usedSessions,
    truncated: merged.length > calls.length,
  };
}

export function apply(ctx) {
  // 每条路由都交给 ctx.effect 管理：重载/卸载时宿主会调用返回的 disposer，
  // 否则同名精确路由会冲突，重载后新路由注册不上。
  const register = (route) => {
    try {
      ctx.effect(() => ctx.webServer.register(route));
    } catch (error) {
      ctx.logger?.warn?.(`${PACKAGE}：注册 ${route.path} 失败`, error);
    }
  };

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/ping",
    auth: "anonymous",
    handler(_request, response) {
      sendJson(response, 200, { ok: true, plugin: PACKAGE });
    },
  });

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/series",
    auth: "anonymous",
    async handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const sessionId = (url.searchParams.get("session") ?? "").trim();
        const scope = (url.searchParams.get("scope") ?? "session").trim();
        const cwd = (url.searchParams.get("cwd") ?? "").trim();
        sendJson(response, 200, await seriesOf(ctx, { sessionId, scope, cwd }));
      } catch (error) {
        sendJson(response, 200, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}




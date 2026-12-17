/**
 * 用量统计的服务端半边。
 *
 * 精确路由：
 * - `GET /dsh-token-cost-usage/ping` 健康探针；
 * - `GET /dsh-token-cost-usage/series?session=<id>&scope=session|today|project` 读出每次模型调用的用量。
 * - `GET /dsh-token-cost-usage/cache-attribution?character=<角色>` 读 runtime/<角色根目录名>/<角色>/calls.jsonl 做缓存归因；
 * - `GET /dsh-token-cost-usage/pricing` 只发峰谷时段元数据（窗口 / 时区 / 节假日）。
 *
 * 会话数据来自宿主标准服务：`sessions`（内存里的活会话）优先，跨会话聚合再借助
 * `sessionPersistence.list/open` 读已落盘的会话。两者都不可用时接口返回
 * available:false，浏览器半边据此显示明确空态。
 *
 * 费率按官方价目表（人民币 / 百万 token）折算：高峰价是空闲价的两倍，
 * 北京时间周一至周五 9:00-12:00、14:00-18:00 为高峰，其余（含周末、法定节假日）为空闲。
 * pricing.json 可覆盖价目、窗口、节假日与美元汇率。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { applyAttributionOverrides, attributeCacheMisses } from "./cache-attribution.js";
import { hasPeakPricing, peakWindowOf, sanitizePricing } from "./usage-pricing.js";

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

const MAX_BODY_BYTES = 64 * 1024;
async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("请求体过大");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求体必须是 JSON 对象");
  return parsed;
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
/** 缓存归因一次最多读这么多调用：calls.jsonl 通常几百行，5000 足够覆盖。 */
const MAX_ATTRIBUTION_CALLS = 5000;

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

/** 这一次调用落在高峰还是空闲时段（与 client.js 内联的判定规则一致）。 */
function windowOf(timeMs) {
  return peakWindowOf(timeMs, pricingOf());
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

/** 某个模型的价格条目；没有配置价目的模型返回 null。 */
function priceEntryOf(provider, model) {
  const table = pricingOf();
  return table.models[`${provider}/${model}`] ?? table.models[model] ?? null;
}

/** 价目元数据里只暴露每个模型的峰谷模式（不暴露价格）：peak=峰谷两档，fixed=固定价。 */
function modelWindowModesOf() {
  const modes = {};
  for (const [key, entry] of Object.entries(pricingOf().models)) {
    modes[key] = hasPeakPricing(entry) ? "peak" : "fixed";
  }
  return modes;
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
  const entry = priceEntryOf(provider, model);
  const pair = priceOf(provider, model);
  if (!entry || !pair) return { costUsd: 0, window: "unknown", parts: null };
  // 峰谷是模型价目自己的属性：只有 peak/offPeak 两档价不同时才按时段切换；
  // 扁平价（含 MiniMax 等不区分峰谷的模型）全天同一档，并标记 fixed。
  const window = hasPeakPricing(entry) ? windowOf(timeMs) : "fixed";
  const unit = window === "peak"
    ? (pair.peak ?? pair.offPeak ?? {})
    : window === "offPeak"
      ? (pair.offPeak ?? pair.peak ?? {})
      : (pair.offPeak ?? pair.peak ?? {});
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

function shortHash(text) {
  return createHash("sha1").update(String(text)).digest("hex").slice(0, 12);
}

function contentKey(content) {
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function messageLine(role, content) {
  return `${role}\u0000${contentKey(content)}`;
}

function hasMessageContent(content) {
  if (content === null || content === undefined) return false;
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) return content.length > 0;
  return true;
}

function modelParamsOf(config) {
  const source = config !== null && typeof config === "object" ? config : {};
  const params = {};
  for (const key of ["temperature", "topP", "maxTokens", "reasoningEffort", "thinkingMode", "thinkingEnabled"]) {
    if (source[key] !== undefined) params[key] = source[key];
  }
  return params;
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
  const sessionId = String(options.sessionId ?? "session");
  const attribute = options.attribute !== false;
  const calls = [];
  const namesByCallId = new Map();
  let currentUser = "";
  let pendingResults = [];
  // 每条 assistant 消息的计费路由：优先消息自带的 provider/model，其次最近的请求头。
  let route = { provider: "", model: "" };
  let header = null;
  const systemMessages = [];
  const historyLines = [];
  const historyMessages = [];
  let previousDoc = null;
  let previousCallInfo = null;
  const attributionRules = attribute ? cacheRulesOf() : null;
  const attributionThreshold = Number(attributionRules?.threshold) || 0.95;
  let callIndex = 0;
  const rememberHistory = (role, content) => {
    historyLines.push(messageLine(role, content));
    historyMessages.push({ role, content });
  };
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const data = event.data !== null && typeof event.data === "object" ? event.data : {};
    if (event.type === "user/message") {
      const text = userTextOf(data.content, textLimit);
      if (text.length > 0) currentUser = text;
      pendingResults = [];
      if (hasMessageContent(data.content)) rememberHistory("user", data.content);
      continue;
    }
    if (event.type === "system/message") {
      const content = data.message?.content ?? data.content;
      if (hasMessageContent(content)) systemMessages.push(contentKey(content));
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
      if (hasMessageContent(data.message?.content)) rememberHistory("tool", data.message.content);
      continue;
    }
    if (event.type === "request/header") {
      header = data.header !== null && typeof data.header === "object" ? data.header : header;
      const config = header?.config ?? {};
      if (config.provider !== undefined) route = { ...route, provider: String(config.provider) };
      if (config.model !== undefined) route = { ...route, model: String(config.model) };
      continue;
    }
    if (event.type !== "assistant/message") continue;
    const message = data.message !== null && typeof data.message === "object" ? data.message : {};
    const usage = data.usage;
    if (usage && typeof usage === "object") {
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
      const uncached = Math.max(0, Number(usage.inputTokens ?? 0));
      const cached = Math.max(0, Number(usage.cacheReadTokens ?? 0));
      const systemText = typeof header?.system === "string" && header.system.length > 0
        ? header.system
        : systemMessages.join("\n");
      const historyText = historyLines.join("\n");
      const tools = Array.isArray(header?.tools) ? header.tools : [];
      const step = Number(data.step ?? 1);
      const totalInput = uncached + cached;
      const hitRate = totalInput > 0 ? cached / totalInput : 0;
      let analysis = null;
      if (attribute) {
        const currentDoc = {
          messages: [
            { role: "system", content: systemText },
            ...historyMessages.map((item) => ({ role: item.role, content: item.content })),
          ],
          tools: [...tools],
        };
        const currentCallInfo = { provider, model };
        if (hitRate < attributionThreshold && previousDoc !== null) {
          analysis = analyzeContextPair(previousCallInfo, currentCallInfo, previousDoc, currentDoc);
        }
        previousDoc = currentDoc;
        previousCallInfo = currentCallInfo;
      }
      callIndex += 1;
      const call = {
        id: `${sessionId}:${event.seq ?? callIndex}`,
        seq: Number(event.seq ?? 0),
        turn: Number(data.turn ?? 0),
        step: Number(data.step ?? 0),
        time,
        input: uncached,
        cached,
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
      };
      Object.defineProperty(call, "__attribution", {
        enumerable: false,
        value: {
          id: call.id,
          at: "",
          time,
          turnId: `${sessionId}:turn:${Number(data.turn ?? callIndex)}`,
          round: step,
          kind: step > 1 ? "tool" : "chat",
          provider,
          model,
          modelPerRound: true,
          modelParams: modelParamsOf(header?.config),
          inputTokens: uncached + cached,
          cachedInputTokens: cached,
          requestDigest: [
            { role: "system", length: systemText.length, hash: shortHash(systemText) },
            { role: "history", length: historyText.length, hash: shortHash(historyText) },
          ],
          contextDigest: { toolsHash: shortHash(JSON.stringify(tools)) },
        },
      });
      if (analysis) {
        Object.defineProperty(call, "__analysis", {
          enumerable: false,
          value: analysis,
        });
      }
      calls.push(call);
      pendingResults = [];
    }
    if (hasMessageContent(message.content)) rememberHistory("assistant", message.content);
  }
  if (attribute) {
    const result = attributeCacheMisses(calls.map((call) => call.__attribution), attributionRules ?? cacheRulesOf());
    const callById = new Map(calls.map((call) => [String(call.id), call]));
    for (const row of result.low) {
      const call = callById.get(String(row.id));
      if (call?.__analysis) row.analysis = call.__analysis;
    }
    applyAttributionOverrides(result, dshOverridesOf(sessionId));
    const byId = new Map(result.low.map((row) => [String(row.id), row]));
    for (const call of calls) {
      const tag = byId.get(String(call.id));
      if (tag) call.cacheTag = tag;
    }
    Object.defineProperty(calls, "attribution", {
      enumerable: false,
      value: {
        available: true,
        threshold: result.threshold,
        low: result.low,
        summary: result.summary,
      },
    });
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
    if (found) parsed = callsOf(found.events, { compact, sessionId: entry.id, attribute: false });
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

// ---- 缓存命中归因（只读 calls.jsonl） ------------------------------------

/**
 * 角色数据根目录。佳递叶思用 CHARACTER_ROOT；插件跑在同一个进程里，能直接拿到。
 * 其它宿主没有这个变量时退回 <cwd>/character_data。
 */
function characterDataRoot() {
  const configured = process.env.CHARACTER_ROOT;
  if (typeof configured === "string" && configured.trim().length > 0) return resolve(configured.trim());
  return resolve(process.cwd(), "character_data");
}

/** 角色运行时根目录：角色数据根目录的兄弟 runtime/<角色根目录名>/。 */
function roleRuntimeRoot() {
  const root = characterDataRoot();
  return join(dirname(root), "runtime", basename(root));
}

/** 角色名来自 URL，必须挡掉路径穿越；只允许落在角色 runtime 根目录之内。 */
function callsFileOf(character) {
  const name = String(character ?? "").trim();
  if (name.length === 0) return null;
  const root = roleRuntimeRoot();
  const directory = resolve(root, name);
  const inside = relative(root, directory);
  if (inside.length === 0 || inside.startsWith("..") || /[\\/]/.test(name)) return null;
  return join(directory, "calls.jsonl");
}

/** 角色 runtime 目录（和 callsFileOf 同样的路径穿越校验）。 */
function characterRuntimeDirectoryOf(character) {
  const name = String(character ?? "").trim();
  if (name.length === 0) return null;
  const root = roleRuntimeRoot();
  const directory = resolve(root, name);
  const inside = relative(root, directory);
  if (inside.length === 0 || inside.startsWith("..") || /[\\/]/.test(name)) return null;
  return directory;
}

/** 可编辑规则：阈值、过期时间与标签文案；文件改动按 mtime 生效，无需改代码。 */
let cacheRulesState = { mtimeMs: -1, size: -1, rules: {} };
function cacheRulesOf() {
  const path = join(import.meta.dirname, "cache-attribution-rules.json");
  try {
    const stat = statSync(path);
    if (stat.mtimeMs !== cacheRulesState.mtimeMs || stat.size !== cacheRulesState.size) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      cacheRulesState = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        rules: parsed !== null && typeof parsed === "object" ? parsed : {},
      };
    }
  } catch {
    cacheRulesState = { mtimeMs: -1, size: -1, rules: {} };
  }
  return cacheRulesState.rules;
}

/** 角色 runtime 目录下的人工复核覆盖：call id → 覆盖项；坏文件按无覆盖处理。 */
function overridesOf(character) {
  const directory = characterRuntimeDirectoryOf(character);
  if (directory === null) return {};
  try {
    const parsed = JSON.parse(readFileSync(join(directory, "cache-attribution-overrides.json"), "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function dshOverridesPath() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "dsh-token-cost-usage", "overrides.json");
}

function readDshOverrideStore() {
  try {
    const parsed = JSON.parse(readFileSync(dshOverridesPath(), "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function dshOverridesOf(sessionId) {
  const store = readDshOverrideStore();
  const session = store[String(sessionId ?? "")];
  return session !== null && typeof session === "object" && !Array.isArray(session) ? session : {};
}

function writeDshOverride(sessionId, callId, override) {
  const path = dshOverridesPath();
  mkdirSync(dirname(path), { recursive: true });
  const store = readDshOverrideStore();
  const sessionKey = String(sessionId ?? "");
  const current = store[sessionKey] !== null && typeof store[sessionKey] === "object" && !Array.isArray(store[sessionKey])
    ? store[sessionKey]
    : {};
  current[String(callId)] = override;
  store[sessionKey] = current;
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

/** 按 mtime + size 缓存：同一份 calls.jsonl 不重复解析。 */
const callsFileCache = new Map();

function readCallsFile(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  const cached = callsFileCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.events;
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events = [];
  for (const line of lines.slice(-MAX_ATTRIBUTION_CALLS)) {
    try {
      const parsed = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") events.push(parsed);
    } catch {
      // 单行坏掉不影响其它行；回放脚本会把坏行单独报出来。
    }
  }
  callsFileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, events });
  if (callsFileCache.size > 32) {
    const oldest = callsFileCache.keys().next().value;
    if (oldest !== undefined) callsFileCache.delete(oldest);
  }
  return events;
}

/**
 * 一次归因结果。客户端只拿得到标记、原因和段长度，不拿消息正文（digest 里的 preview
 * 留在服务端，避免把角色上下文发到浏览器）。
 */
function cacheAttributionOf(character) {
  const path = callsFileOf(character);
  if (path === null) return { available: false, reason: "角色名不合法" };
  const events = readCallsFile(path);
  if (events === null) return { available: false, reason: `找不到 ${character} 的 calls.jsonl` };
  if (events.length === 0) return { available: true, character, calls: 0, low: [], summary: { low: 0, attributed: 0, normal: 0, unknown: 0, red: 0, byLabel: {} } };
  const result = attributeCacheMisses(events, cacheRulesOf());
  applyAttributionOverrides(result, overridesOf(character));
  return {
    available: true,
    character,
    calls: result.total,
    threshold: result.threshold,
    low: result.low,
    summary: result.summary,
  };
}

/** 某次请求的上下文快照文件：runtime/<角色根目录名>/<角色>/context-snapshots/<turnId>/round-<round>-request.{json,md}。 */
function snapshotFilesOf(character, turnId, round) {
  const directory = characterRuntimeDirectoryOf(character);
  if (directory === null) return null;
  const turn = String(turnId ?? "").trim();
  if (turn.length === 0 || turn.includes("/") || turn.includes("\\") || turn.includes("..")) return null;
  const roundNumber = Number(round);
  if (!Number.isInteger(roundNumber) || roundNumber < 1 || roundNumber > 1000) return null;
  const snapshotDirectory = resolve(directory, "context-snapshots", turn);
  const inside = relative(directory, snapshotDirectory);
  if (inside.length === 0 || inside.startsWith("..")) return null;
  return {
    jsonPath: join(snapshotDirectory, `round-${roundNumber}-request.json`),
    markdownPath: join(snapshotDirectory, `round-${roundNumber}.md`),
  };
}

/** 一次调用的上下文快照状态（不存在时返回原因，不抛错）。 */
function snapshotInfoOf(character, event) {
  const files = snapshotFilesOf(character, event?.turnId, event?.round);
  const base = {
    id: String(event?.id ?? ""),
    turnId: String(event?.turnId ?? ""),
    round: Number(event?.round ?? 0),
    at: String(event?.at ?? ""),
    kind: String(event?.kind ?? ""),
  };
  if (files === null) {
    return { ...base, snapshotAvailable: false, error: "快照路径不合法或缺少 turnId/round" };
  }
  let document = null;
  let error = "";
  try {
    document = JSON.parse(readFileSync(files.jsonPath, "utf8"));
  } catch {
    error = "没有找到这次请求的上下文快照（可能生成于快照功能之前、快照被清理，或本轮没有写快照）";
  }
  return {
    ...base,
    snapshotAvailable: document !== null,
    document,
    snapshotPath: files.jsonPath,
    markdownPath: files.markdownPath,
    markdownAvailable: existsSync(files.markdownPath),
    ...(error ? { error } : {}),
  };
}

function previewText(value, limit = 80) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function toolNameOf(tool) {
  const fn = tool && typeof tool === "object"
    ? (tool.function && typeof tool.function === "object" ? tool.function : tool)
    : {};
  return String(fn.name ?? "").trim() || "(未命名工具)";
}

/** 对比常驻工具（tools 字段）的列表：区分末尾追加、删除与中间修改。 */
function analyzeTools(previousDoc, currentDoc) {
  const previous = Array.isArray(previousDoc?.tools) ? previousDoc.tools : [];
  const current = Array.isArray(currentDoc?.tools) ? currentDoc.tools : [];
  if (JSON.stringify(previous) === JSON.stringify(current)) return { changed: false };
  const previousNames = previous.map(toolNameOf);
  const currentNames = current.map(toolNameOf);
  const previousByName = new Map(previous.map((tool, index) => [previousNames[index], JSON.stringify(tool)]));
  const currentByName = new Map(current.map((tool, index) => [currentNames[index], JSON.stringify(tool)]));
  const added = currentNames.filter((name) => !previousByName.has(name));
  const removed = previousNames.filter((name) => !currentByName.has(name));
  const modified = currentNames.filter((name) => previousByName.has(name) && previousByName.get(name) !== currentByName.get(name));
  let prefix = 0;
  while (prefix < previous.length && prefix < current.length && JSON.stringify(previous[prefix]) === JSON.stringify(current[prefix])) prefix += 1;
  if (prefix === previous.length && current.length > previous.length) {
    return {
      changed: true,
      prefixTools: prefix,
      added,
      removed,
      modified,
      summary: `常驻工具在列表末尾追加了 ${current.length - previous.length} 个：${added.join("、")}；前 ${previous.length} 个工具未变（其前缀仍可复用），从追加位置起后续内容需要重算，属预期。`,
    };
  }
  if (prefix === current.length && previous.length > current.length) {
    return {
      changed: true,
      prefixTools: prefix,
      added,
      removed,
      modified,
      summary: `常驻工具删除了末尾 ${previous.length - current.length} 个：${removed.join("、")}；前 ${current.length} 个工具未变（其前缀仍可复用），之后的缓存需要重算，属预期。`,
    };
  }
  const changedNames = [...new Set([...modified, ...added, ...removed])];
  const firstPrev = previous[prefix] ? toolNameOf(previous[prefix]) : "";
  const firstCur = current[prefix] ? toolNameOf(current[prefix]) : "";
  const parts = [];
  if (modified.length > 0) parts.push(`修改了 ${modified.join("、")}`);
  if (added.length > 0) parts.push(`新增了 ${added.join("、")}`);
  if (removed.length > 0) parts.push(`删除了 ${removed.join("、")}`);
  let detail = "";
  if (modified.length > 0 && modified[0] === firstCur) {
    const oldTool = previous[prefix];
    const newTool = current[prefix];
    const oldFn = oldTool?.function ?? oldTool ?? {};
    const newFn = newTool?.function ?? newTool ?? {};
    if (String(oldFn.description ?? "") !== String(newFn.description ?? "")) {
      detail = `（${firstCur} 描述：${previewText(oldFn.description, 50)} → ${previewText(newFn.description, 50)}）`;
    }
  }
  return {
    changed: true,
    prefixTools: prefix,
    added,
    removed,
    modified,
    summary: `常驻工具从第 ${prefix + 1} 个${firstCur || firstPrev ? `（${firstCur || firstPrev}）` : ""}起发生变化：${parts.join("、")}${detail}；前面 ${prefix} 个工具未变，从该位置起后续（含消息）需要重算，常驻工具变化属预期${changedNames.length === 0 ? "（顺序或参数变化）" : ""}。`,
  };
}

function flattenMessages(doc) {
  const messages = Array.isArray(doc?.messages) ? doc.messages : [];
  let text = "";
  const parts = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] ?? {};
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const chunk = `[${String(message.role ?? "")}]\n${content}\n`;
    const heading = /^\s*#\s+([^\n]+)/.exec(content);
    parts.push({
      index,
      role: String(message.role ?? ""),
      label: heading ? heading[1].trim() : "",
      start: text.length,
      end: text.length + chunk.length,
    });
    text += chunk;
  }
  return { text, parts };
}

/** 对比两份消息正文：给出相对上次上下文的百分比位置、操作类型与一句话摘要。 */
function analyzeMessages(previousDoc, currentDoc) {
  const previous = flattenMessages(previousDoc);
  const current = flattenMessages(currentDoc);
  if (previous.text === current.text) return { changed: false };
  const previousChars = previous.text.length;
  const currentChars = current.text.length;
  const shorter = Math.min(previousChars, currentChars);
  let common = 0;
  while (common < shorter && previous.text[common] === current.text[common]) common += 1;
  const atPreviousEnd = common === previousChars;
  const atCurrentEnd = common === currentChars;
  let operation = "replace";
  if (atPreviousEnd && currentChars > previousChars) operation = "append";
  else if (atCurrentEnd && previousChars > currentChars) operation = "remove";
  const probe = common > 0 ? common - 1 : 0;
  const part = previous.parts.find((item) => probe >= item.start && probe < item.end) ?? previous.parts.at(-1);
  const messageIndex = part ? part.index + 1 : 0;
  const role = part ? part.role : "";
  const blockLabel = part ? part.label : "";
  const positionRatio = previousChars > 0 ? common / previousChars : 0;
  const percent = (positionRatio * 100).toFixed(1);
  const addedChars = Math.max(0, currentChars - previousChars);
  const removedChars = Math.max(0, previousChars - currentChars);
  const addedSnippet = operation === "append" ? previewText(current.text.slice(common, common + 80)) : "";
  const changedSnippet = operation === "replace" ? previewText(current.text.slice(common, common + 80)) : "";
  let summary;
  if (operation === "append") {
    summary = `消息正文在上次约 ${percent}% 处之后追加了 ${addedChars} 字，前面的 ${common} 字一致${addedSnippet ? `；新增开头：「${addedSnippet}」` : ""}。`;
  } else if (operation === "remove") {
    summary = `消息正文在上次约 ${percent}% 处删除了约 ${removedChars} 字，前面的 ${common} 字一致。`;
  } else {
    summary = `消息正文在上次约 ${percent}% 处开始变化，前 ${common} 字一致${changedSnippet ? `；差异开头：「${changedSnippet}」` : ""}。`;
  }
  return {
    changed: true,
    previousChars,
    currentChars,
    commonPrefixChars: common,
    positionRatio: Math.round(positionRatio * 10000) / 10000,
    operation,
    messageIndex,
    role,
    blockLabel,
    summary,
  };
}

function analyzeContextPair(previousEvent, currentEvent, previousDoc, currentDoc) {
  const parts = [];
  const previousModel = `${previousEvent?.provider ? `${previousEvent.provider}/` : ""}${previousEvent?.model ?? ""}`;
  const currentModel = `${currentEvent?.provider ? `${currentEvent.provider}/` : ""}${currentEvent?.model ?? ""}`;
  const modelChanged = Boolean(previousModel && currentModel && previousModel !== currentModel);
  if (modelChanged) parts.push(`模型/供应商从 ${previousModel} 变为 ${currentModel}`);
  const tools = analyzeTools(previousDoc, currentDoc);
  if (tools.changed) parts.push(tools.summary);
  const messages = analyzeMessages(previousDoc, currentDoc);
  if (messages.changed) parts.push(messages.summary);
  if (parts.length === 0) parts.push("两份快照中的常驻工具与消息正文完全一致（差异可能来自请求参数或元数据）。");
  return {
    modelChanged,
    previousModel,
    currentModel,
    tools,
    messages,
    summary: parts.join("；"),
  };
}

/** 某次低命中调用与上一次调用的两份真实上下文快照，供面板/模型/脚本进一步比对。 */
function cacheContextOf(character, currentId) {
  const path = callsFileOf(character);
  if (path === null) return { available: false, reason: "角色名不合法" };
  const events = readCallsFile(path);
  if (events === null) return { available: false, reason: `找不到 ${character} 的 calls.jsonl` };
  const roleEvents = events.filter((event) => event?.lane !== "instinct" && event?.kind !== "instinct");
  const index = roleEvents.findIndex((event) => String(event.id ?? "") === String(currentId ?? ""));
  if (index === -1) return { available: false, reason: "找不到这次调用（id 不匹配）" };
  const current = roleEvents[index];
  const previous = index > 0 ? roleEvents[index - 1] : null;
  const currentInfo = snapshotInfoOf(character, current);
  const previousInfo = previous ? snapshotInfoOf(character, previous) : null;
  const analysis = currentInfo.document && previousInfo?.document
    ? analyzeContextPair(previous, current, previousInfo.document, currentInfo.document)
    : null;
  return {
    available: true,
    character,
    currentId: String(current.id ?? ""),
    current: currentInfo,
    previous: previousInfo,
    ...(analysis ? { analysis } : {}),
  };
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
      const calls = callsOf(found.events, { sessionId, attribute: true });
      return {
        available: true,
        scope,
        calls,
        sessions: [{ id: sessionId, label: sessionLabelOf(calls) }],
        attribution: calls.attribution ?? { available: false, reason: "没有可用于归因的调用" },
      };
    }
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
    const calls = callsOf(events, { sessionId: String(session.id), attribute: true });
    return {
      available: true,
      scope,
      calls,
      sessions: [{ id: String(session.id), label: sessionLabelOf(calls) }],
      attribution: calls.attribution ?? { available: false, reason: "没有可用于归因的调用" },
    };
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

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/cache-attribution",
    auth: "anonymous",
    handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const character = (url.searchParams.get("character") ?? "").trim();
        sendJson(response, 200, cacheAttributionOf(character));
      } catch (error) {
        sendJson(response, 200, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/cache-attribution-override",
    auth: "anonymous",
    async handler(request, response) {
      try {
        if (request.method !== "POST") {
          sendJson(response, 405, { available: false, reason: "只接受 POST" });
          return;
        }
        const body = await readJsonBody(request);
        const character = String(body.character ?? "").trim();
        const session = String(body.session ?? "").trim();
        const callId = String(body.callId ?? "").trim();
        const reason = String(body.reason ?? "").trim().slice(0, 2000);
        if (!character && session.length > 0) {
          if (callId.length === 0) {
            sendJson(response, 400, { available: false, reason: "缺少调用 id" });
            return;
          }
          if (reason.length === 0) {
            sendJson(response, 400, { available: false, reason: "请填写归因原因" });
            return;
          }
          if (session.length > 512) {
            sendJson(response, 400, { available: false, reason: "会话 id 过长" });
            return;
          }
          const override = {
            label: "manual",
            text: "【手动归因】",
            short: "手动归因",
            tone: "warn",
            reason,
            by: "user",
            at: new Date().toISOString(),
          };
          writeDshOverride(session, callId, override);
          sendJson(response, 200, { available: true, session, callId, override });
          return;
        }
        const directory = characterRuntimeDirectoryOf(character);
        if (directory === null) {
          sendJson(response, 400, { available: false, reason: "角色名不合法" });
          return;
        }
        if (callId.length === 0) {
          sendJson(response, 400, { available: false, reason: "缺少调用 id" });
          return;
        }
        if (reason.length === 0) {
          sendJson(response, 400, { available: false, reason: "请填写归因原因" });
          return;
        }
        const callsPath = callsFileOf(character);
        const events = callsPath ? readCallsFile(callsPath) : null;
        if (!Array.isArray(events) || !events.some((event) => String(event?.id ?? "") === callId)) {
          sendJson(response, 404, { available: false, reason: "找不到这次调用（id 不匹配）" });
          return;
        }
        const overridePath = join(directory, "cache-attribution-overrides.json");
        let overrides = {};
        try {
          const parsed = JSON.parse(readFileSync(overridePath, "utf8"));
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) overrides = parsed;
        } catch {
          // 文件还不存在或损坏时从空覆盖表开始。
        }
        const override = {
          label: "manual",
          text: "【手动归因】",
          short: "手动归因",
          tone: "warn",
          reason,
          by: "user",
          at: new Date().toISOString(),
        };
        overrides[callId] = override;
        writeFileSync(overridePath, `${JSON.stringify(overrides, null, 2)}\n`, "utf8");
        sendJson(response, 200, { available: true, callId, override });
      } catch (error) {
        sendJson(response, 400, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/context-file",
    auth: "anonymous",
    handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const character = (url.searchParams.get("character") ?? "").trim();
        const turnId = (url.searchParams.get("turnId") ?? "").trim();
        const round = Number(url.searchParams.get("round") ?? "0");
        const format = (url.searchParams.get("format") ?? "md").trim() === "json" ? "json" : "md";
        const files = snapshotFilesOf(character, turnId, round);
        if (files === null) {
          sendJson(response, 400, { available: false, reason: "角色名/ turnId / round 不合法" });
          return;
        }
        const path = format === "json" ? files.jsonPath : files.markdownPath;
        if (!existsSync(path)) {
          sendJson(response, 404, { available: false, reason: "快照文件不存在" });
          return;
        }
        const body = readFileSync(path);
        response.writeHead(200, {
          "content-type": format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(body);
      } catch (error) {
        sendJson(response, 500, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/cache-context",
    auth: "anonymous",
    handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const character = (url.searchParams.get("character") ?? "").trim();
        const currentId = (url.searchParams.get("currentId") ?? "").trim();
        sendJson(response, 200, cacheContextOf(character, currentId));
      } catch (error) {
        sendJson(response, 200, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/pricing",
    auth: "anonymous",
    handler(_request, response) {
      try {
        const meta = sanitizePricing(pricingOf());
        sendJson(response, 200, {
          available: true,
          // 摊平的字段方便客户端直接读；peak 里是同一份数据，兼容按组读取。
          windows: meta.peak.windows,
          timeZone: meta.peak.timeZone,
          weekdaysOnly: meta.peak.weekdaysOnly,
          holidays: meta.holidays,
          peak: meta.peak,
          // 每个模型是否按峰谷计价；客户端据此决定是否显示峰谷标签与背景带。
          modelWindows: modelWindowModesOf(),
        });
      } catch (error) {
        sendJson(response, 200, { available: false, reason: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}

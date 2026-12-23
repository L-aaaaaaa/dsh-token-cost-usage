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
import { execFile, execFileSync, spawn } from "node:child_process";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { getTokenizer } from "@cyberlangke/tokkit-deepseek";
import { promisify } from "node:util";
import { CACHE_LABELS, applyAttributionOverrides, attributeCacheMisses } from "./cache-attribution.js";
import { hasPeakPricing, peakWindowOf, sanitizePricing } from "./usage-pricing.js";

const PACKAGE = "dsh-token-cost-usage";
const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
const BALANCE_TIMEOUT_MS = 15_000;
const execFileAsync = promisify(execFile);

let deepseekTokenizer = null;
let tokenizerLoad = null;
const tokenTextCache = new Map();
const toolsTokenCache = new WeakMap();
const toolTokenCache = new WeakMap();

/** Load the DeepSeek tokenizer once; until then, estimates fall back to the fixed-density heuristic. */
async function ensureTokenizer() {
  if (deepseekTokenizer !== null) return deepseekTokenizer;
  if (tokenizerLoad === null) {
    tokenizerLoad = getTokenizer("deepseek-v3.2")
      .then((tokenizer) => {
        deepseekTokenizer = tokenizer;
        return tokenizer;
      })
      .catch(() => null);
  }
  return tokenizerLoad;
}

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

const ESTIMATE_CHARS_PER_TOKEN = 4;
const ESTIMATE_BLOCK_OVERHEAD = 4;
const ESTIMATE_ROLE_OVERHEAD = 4;
const COMPACTION_INSTRUCTION_TOKENS = 400;

function estimateTextTokens(text) {
  if (deepseekTokenizer === null) return Math.ceil(text.length / ESTIMATE_CHARS_PER_TOKEN);
  const cached = tokenTextCache.get(text);
  if (cached !== undefined) return cached;
  const count = deepseekTokenizer.encode(text, { addSpecialTokens: false }).length;
  if (tokenTextCache.size >= 4096) tokenTextCache.clear();
  tokenTextCache.set(text, count);
  return count;
}

function estimateContentTokens(content) {
  const blocks = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
  let tokens = 0;
  for (const block of blocks) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text" || block.type === "reasoning") {
      tokens += estimateTextTokens(String(block.text ?? "")) + ESTIMATE_BLOCK_OVERHEAD;
    } else if (block.type === "tool-call") {
      const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
      tokens += estimateTextTokens(String(block.name ?? ""))
        + estimateTextTokens(args)
        + ESTIMATE_BLOCK_OVERHEAD;
    } else if (block.type === "thinking") {
      tokens += estimateTextTokens(String(block.thinking ?? "")) + ESTIMATE_BLOCK_OVERHEAD;
    } else {
      tokens += ESTIMATE_BLOCK_OVERHEAD + estimateTextTokens(JSON.stringify(block));
    }
  }
  return tokens;
}

function estimateSystemTokens(content) {
  if (typeof content === "string") {
    return content.length === 0 ? 0 : estimateTextTokens(content) + ESTIMATE_ROLE_OVERHEAD;
  }
  const blocks = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
  const parts = [];
  for (const block of blocks) {
    const text = block && block.type === "text" ? String(block.text ?? "").trim() : JSON.stringify(block ?? "");
    if (text.length === 0) continue;
    parts.push(text);
  }
  return parts.length === 0 ? 0 : estimateTextTokens(parts.join("\n\n")) + ESTIMATE_ROLE_OVERHEAD;
}

function estimateMessageTokens(message) {
  if (!message || typeof message !== "object") return 0;
  if (message.role === "system") return estimateSystemTokens(message.content);
  return estimateContentTokens(message.content) + ESTIMATE_ROLE_OVERHEAD;
}

function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  const cached = toolsTokenCache.get(tools);
  if (cached !== undefined) return cached;
  const count = estimateTextTokens(JSON.stringify(tools)) + ESTIMATE_BLOCK_OVERHEAD;
  toolsTokenCache.set(tools, count);
  return count;
}

function residentToolNameOf(tool) {
  if (!tool || typeof tool !== "object") return "";
  return String(tool.name ?? tool.function?.name ?? "");
}

function toolSchemaTokensOf(tool) {
  if (!tool || typeof tool !== "object") return 0;
  const cached = toolTokenCache.get(tool);
  if (cached !== undefined) return cached;
  const count = estimateTextTokens(JSON.stringify(tool)) + ESTIMATE_BLOCK_OVERHEAD;
  toolTokenCache.set(tool, count);
  return count;
}

function parseToolArguments(text) {
  if (typeof text !== "string") return text && typeof text === "object" ? text : null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function commandPatternOf(toolName, args) {
  if (!args || typeof args !== "object" || typeof args.command !== "string") return null;
  const command = args.command;
  const firstLine = command.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith("#")) ?? "";
  const description = typeof args.description === "string" ? args.description.replace(/\s+/g, " ").trim() : "";
  const scriptLike = /^[$#>]|^(if|foreach|for|while|function|param|try|switch)\b/i.test(firstLine)
    || firstLine.includes("=")
    || /(^|\s)\$\w+/.test(firstLine);
  if (scriptLike) {
    return {
      label: description ? `${toolName} 脚本 · ${description}` : `${toolName} 脚本`,
      command: command.slice(0, 220),
      programs: programsOfCommand(command),
    };
  }
  const tokens = firstLine.match(/[^\s]+/g) ?? [];
  if (tokens.length === 0) return null;
  const executable = tokens[0].split(/[\\/]/).pop().toLowerCase();
  const subcommand = tokens[1] && !tokens[1].startsWith("-") ? tokens[1] : "";
  return {
    label: [executable, subcommand].filter(Boolean).join(" "),
    command: command.slice(0, 220),
    programs: programsOfCommand(command),
  };
}

function programsOfCommand(command) {
  const counts = new Map();
  const add = (name) => {
    if (!name) return;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  for (const match of String(command).matchAll(/\b[A-Z][a-z]+-[A-Za-z][A-Za-z0-9]*\b/g)) {
    add(match[0]);
  }
  const executables = /\b(node|git|python|py|npm|pnpm|npx|yarn|bun|deno|pwsh|powershell|cmd|rg|grep|findstr|curl|wget|pip|tsx|bash)\b/gi;
  for (const match of String(command).matchAll(executables)) {
    add(match[1].toLowerCase());
  }
  if (counts.size === 0) add("pwsh 脚本");
  return [...counts];
}

function userMessageCategory(source) {
  const kind = source !== null && typeof source === "object" ? String(source.kind ?? "") : "";
  if (kind === "compact-checkpoint") return "checkpoint";
  if (kind === "user") return "user";
  return "injected";
}

 /** 把各段估算值缩放到 provider 报的输入总量，再按 cacheRead 切出命中/未命中。 */
function segmentsForCall(options) {
  const {
    systemContent,
    tools,
    targetInput,
    outputTokens,
    reasoningTokens,
    compactionInstruction = false,
  } = options;
  const totals = new Map();
  const add = (key, tokens) => {
    if (tokens > 0) totals.set(key, (totals.get(key) ?? 0) + tokens);
  };
  const systemTokens = estimateSystemTokens(systemContent);
  add("system", systemTokens);
  const toolsTokens = estimateToolsTokens(tools);
  add("tools", toolsTokens);
  // provider 已经给了真实输入总量，历史消息不再逐条重新分词：
  // 直接取「输入总量 - system - tools」的余额，三段之和仍严格等于实际输入，
  // 避免每次打开面板都把整段历史重新 tokenize 一遍。
  const historyTokens = Math.max(0, Number(targetInput ?? 0) - systemTokens - toolsTokens);
  add("history", historyTokens);
  const blockOrder = ["system", "tools", "history"];
  let scaled = blockOrder
    .map((key) => ({ key, tokens: totals.get(key) ?? 0 }))
    .filter((segment) => segment.tokens > 0);
  const source = scaled;
  const sourceTotal = source.reduce((sum, segment) => sum + segment.tokens, 0);
  if (sourceTotal > 0 && targetInput > 0) {
    if (targetInput > sourceTotal) {
      // 工具 schema 与 system 的 provider framing 主要落在头部；把差额钉在头部，
      // 比把所有段按比例放大更贴近实际请求。
      const extra = targetInput - sourceTotal;
      const headIndex = scaled.findIndex((segment) => segment.key === "tools");
      const targetIndex = headIndex >= 0 ? headIndex : scaled.findIndex((segment) => segment.key === "system");
      if (targetIndex >= 0) scaled[targetIndex].tokens += extra;
      else scaled.push({ key: "system", tokens: extra });
    } else if (targetInput < sourceTotal) {
      const factor = targetInput / sourceTotal;
      let allocated = 0;
      scaled = source.map((segment, index) => {
        const tokens = index === source.length - 1
          ? Math.max(0, targetInput - allocated)
          : Math.max(0, Math.round(segment.tokens * factor));
        allocated += tokens;
        return { ...segment, tokens };
      });
    }
  } else if (targetInput > 0) {
    scaled = [{ key: "system", tokens: targetInput }];
  }

  const segments = scaled.map((segment) => ({ key: segment.key, tokens: segment.tokens }));
  const reasoning = Math.max(0, Number(reasoningTokens ?? 0));
  const answer = Math.max(0, Number(outputTokens ?? 0) - reasoning);
  if (reasoning > 0) segments.push({ key: "thinking", tokens: reasoning });
  if (answer > 0) segments.push({ key: "answer", tokens: answer });
  return segments;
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
  const analyze = options.analyze !== false;
  const calls = [];
  const namesByCallId = new Map();
  const callStartedAt = new Map();
  let currentUser = "";
  let pendingResults = [];
  // 每条 assistant 消息的计费路由：优先消息自带的 provider/model，其次最近的请求头。
  let route = { provider: "", model: "" };
  let header = null;
  let lastSystemText = null;
  let lastSystemHash = "";
  let lastTools = null;
  let lastToolsHash = "";
  const systemMessages = [];
  let currentSystemContent = null;
  const surface = [];
  let pendingCheckpointIndex = null;
  const historyHash = createHash("sha1");
  let historyLength = 0;
  let historyCount = 0;
  const historyMessages = [];
  let previousDoc = null;
  let previousCallInfo = null;
  const attributionRules = attribute ? cacheRulesOf() : null;
  const attributionThreshold = Number(attributionRules?.threshold) || 0.95;
  let callIndex = 0;
  const rememberHistory = (role, content) => {
    const line = messageLine(role, content);
    if (historyCount > 0) {
      historyHash.update("\n");
      historyLength += 1;
    }
    historyHash.update(line);
    historyLength += line.length;
    historyCount += 1;
    historyMessages.push({ role, content });
  };
  const rememberSurface = (entry) => {
    if (entry.category === "checkpoint" && pendingCheckpointIndex !== null) {
      const index = Math.max(0, Math.min(pendingCheckpointIndex, surface.length));
      surface.splice(index, 0, entry);
      pendingCheckpointIndex = null;
      return;
    }
    surface.push(entry);
  };
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const data = event.data !== null && typeof event.data === "object" ? event.data : {};
    if (event.type === "user/message") {
      const text = userTextOf(data.content, textLimit);
      const sourceKind = data.source !== null && typeof data.source === "object" ? data.source.kind : undefined;
      // 只把真正由用户输入的消息当作「用户消息」；系统提醒、技能目录和 engram 记忆等
      // 注入内容同样是 user/message，不能用它们覆盖当前用户问题。
      if (text.length > 0 && (sourceKind === "user" || sourceKind === undefined)) currentUser = text;
      pendingResults = [];
      rememberSurface({
        seq: Number(event.seq ?? 0),
        role: "user",
        category: userMessageCategory(data.source),
        content: data.content,
      });
      if (hasMessageContent(data.content)) rememberHistory("user", data.content);
      continue;
    }
    if (event.type === "system/message") {
      const content = data.message?.content ?? data.content;
      if (hasMessageContent(content)) {
        currentSystemContent = content;
        systemMessages.push(contentKey(content));
      }
      continue;
    }
    if (event.type === "tool/call") {
      if (data.callId !== undefined) {
        const callId = String(data.callId);
        namesByCallId.set(callId, String(data.name ?? ""));
        if (Number.isFinite(Number(event.time))) callStartedAt.set(callId, Number(event.time));
      }
      continue;
    }
    if (event.type === "tool/result") {
      const callId = String(data.toolCallId ?? data.message?.source?.callId ?? "");
      const startedAt = callStartedAt.get(callId);
      const durationMs = startedAt !== undefined && Number.isFinite(Number(event.time))
        ? Math.max(0, Number(event.time) - startedAt)
        : 0;
      pendingResults.push({
        callId,
        name: namesByCallId.get(callId) ?? String(data.name ?? ""),
        text: clip(textOfMessage(data.message), resultLimit),
        isError: data.message?.isError === true,
        durationMs,
      });
      rememberSurface({
        seq: Number(event.seq ?? 0),
        role: "tool",
        category: "tool-result",
        content: data.message?.content ?? data.content,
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
    if (event.type === "compaction/summary") {
      const shadowedSet = new Set(
        (Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [])
          .map((value) => Number(value))
          .filter(Number.isFinite),
      );
      const shadowedSurface = shadowedSet.size > 0
        ? surface.filter((entry) => shadowedSet.has(entry.seq))
        : [...surface];
      let insertIndex = null;
      if (shadowedSet.size > 0) {
        const index = surface.findIndex((entry) => shadowedSet.has(entry.seq));
        if (index >= 0) insertIndex = index;
      }
      const usage = data.usage;
      if (usage && typeof usage === "object") {
        const provider = String(data.provider ?? route.provider ?? "");
        const model = String(data.model ?? route.model ?? "");
        const time = Number(event.time ?? 0);
        const cost = costOf(provider, model, usage, time);
        const uncached = Math.max(0, Number(usage.inputTokens ?? 0));
        const cached = Math.max(0, Number(usage.cacheReadTokens ?? 0));
        const outputTokens = Number(usage.outputTokens ?? 0);
        const reasoningTokens = Number(usage.reasoningTokens ?? 0);
        const segments = segmentsForCall({
          systemContent: currentSystemContent ?? (typeof header?.system === "string" ? header.system : null),
          tools: Array.isArray(header?.tools) ? header.tools : [],
          targetInput: uncached + cached,
          outputTokens,
          reasoningTokens,
          compactionInstruction: true,
        });
        callIndex += 1;
        const call = {
          id: `${sessionId}:${event.seq ?? callIndex}`,
          seq: Number(event.seq ?? 0),
          turn: 0,
          step: 0,
          time,
          input: uncached,
          cached,
          cacheWrite: Number(usage.cacheWriteTokens ?? 0),
          output: outputTokens,
          reasoning: reasoningTokens,
          provider,
          model,
          costUsd: cost.costUsd,
          costWindow: cost.window,
          costParts: cost.parts,
          userText: "压缩摘要",
          assistantText: textOfContent(data.summary, textLimit),
          toolCalls: [],
          toolResults: [],
          kind: "compaction",
          auxiliary: true,
          segments,
        };
        Object.defineProperty(call, "__attribution", {
          enumerable: false,
          value: {
            id: call.id,
            at: "",
            time,
            turnId: `${sessionId}:compaction:${data.compactionId ?? event.seq ?? callIndex}`,
            round: 0,
            kind: "compaction",
            provider,
            model,
            modelPerRound: true,
            modelParams: modelParamsOf(header?.config),
            inputTokens: uncached + cached,
            cachedInputTokens: cached,
            requestDigest: [],
            contextDigest: {},
          },
        });
        calls.push(call);
      }
      for (let index = surface.length - 1; index >= 0; index -= 1) {
        if (shadowedSet.has(surface[index].seq)) {
          surface.splice(index, 1);
        }
      }
      pendingCheckpointIndex = insertIndex === null ? surface.length : insertIndex;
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
          const toolCall = {
            callId: String(block.id ?? ""),
            name: String(block.name ?? ""),
            arguments: clip(args, argumentLimit),
          };
          const command = commandPatternOf(toolCall.name, parseToolArguments(block.arguments));
          if (command) {
            Object.defineProperty(toolCall, "__command", {
              enumerable: false,
              value: command,
            });
          }
          toolCalls.push(toolCall);
        }
      }
      const time = Number(event.time ?? 0);
      const cost = costOf(provider, model, usage, time);
      const uncached = Math.max(0, Number(usage.inputTokens ?? 0));
      const cached = Math.max(0, Number(usage.cacheReadTokens ?? 0));
      const systemText = currentSystemContent !== null
        ? contentKey(currentSystemContent)
        : typeof header?.system === "string" && header.system.length > 0
          ? header.system
          : systemMessages.join("\n");
      const tools = Array.isArray(header?.tools) ? header.tools : [];
      if (systemText !== lastSystemText) {
        lastSystemText = systemText;
        lastSystemHash = shortHash(systemText);
      }
      if (tools !== lastTools) {
        lastTools = tools;
        lastToolsHash = shortHash(JSON.stringify(tools));
      }
      const step = Number(data.step ?? 1);
      const totalInput = uncached + cached;
      const hitRate = totalInput > 0 ? cached / totalInput : 0;
      const segments = segmentsForCall({
        systemContent: currentSystemContent ?? (typeof header?.system === "string" ? header.system : null),
        tools,
        targetInput: totalInput,
        outputTokens: Number(usage.outputTokens ?? 0),
        reasoningTokens: Number(usage.reasoningTokens ?? 0),
      });
      let analysis = null;
      if (attribute && analyze) {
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
        segments,
      };
      const residentTools = [];
      for (const item of tools) {
        const name = residentToolNameOf(item);
        if (name.length === 0) continue;
        residentTools.push({
          name,
          tokens: toolSchemaTokensOf(item),
          description: shortToolDescription(item?.description ?? item?.function?.description),
        });
      }
      Object.defineProperty(call, "__residentTools", {
        enumerable: false,
        value: residentTools,
      });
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
            { role: "system", length: systemText.length, hash: lastSystemHash },
            { role: "history", length: historyLength, hash: historyHash.copy().digest("hex").slice(0, 12) },
          ],
          contextDigest: { toolsHash: lastToolsHash },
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
    if (hasMessageContent(message.content)) {
      rememberHistory("assistant", message.content);
      rememberSurface({
        seq: Number(event.seq ?? 0),
        role: "assistant",
        category: "assistant",
        content: message.content,
      });
    }
  }
  if (attribute) {
    // 是否进入低命中归因只看真实命中率；带 usage 的调用都先补齐归因素材，
    // 避免以后新增调用类型时因为漏写 __attribution 而整类消失。
    for (const call of calls) {
      if (call.__attribution !== undefined) continue;
      const inputTokens = Math.max(0, Number(call.input ?? 0)) + Math.max(0, Number(call.cached ?? 0));
      if (inputTokens <= 0) continue;
      Object.defineProperty(call, "__attribution", {
        enumerable: false,
        value: {
          id: call.id,
          at: "",
          time: Number(call.time ?? 0),
          turnId: `${sessionId}:turn:${Number(call.turn ?? 0) || callIndex}`,
          round: Number(call.step ?? 0) || 1,
          kind: String(call.kind ?? "chat"),
          provider: String(call.provider ?? ""),
          model: String(call.model ?? ""),
          modelPerRound: true,
          modelParams: null,
          inputTokens,
          cachedInputTokens: Math.max(0, Number(call.cached ?? 0)),
          requestDigest: [],
          contextDigest: {},
        },
      });
    }
    const attributable = calls.filter((call) => call.__attribution !== undefined);
    const result = attributeCacheMisses(attributable.map((call) => call.__attribution), attributionRules ?? cacheRulesOf());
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
/** 新版用量视图单会话结果的短期缓存：同一事件数直接复用整份结果。 */
const liveSeriesCache = new Map();
/** 低命中归因的逐调用校正结果：同一调用跨请求复用，避免每次重读历史存档。 */
const attributionCorrectionCache = new Map();

function invalidateLiveSeries(sessionId) {
  const prefix = `${String(sessionId)}@`;
  for (const key of [...liveSeriesCache.keys()]) {
    if (key.startsWith(prefix)) liveSeriesCache.delete(key);
  }
}

function invalidateAllLiveSeries() {
  liveSeriesCache.clear();
}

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
  await ensureTokenizer();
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

/** DSH 请求存档根目录：与 llm 包的 context-archive helper 使用同一个位置。 */
function archiveDirectoryOf() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "context-archives");
}

/** 会话 id 到存档目录名的转义规则，与 context-archive.ts 的 safeFilePart 保持一致。 */
function archiveSessionDirOf(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 100);
}

/** 取该会话的存档提交，按提交消息还原请求时间、provider/model 与 purpose。 */
function archiveCallsOf(sessionId, cache = null) {
  const root = archiveDirectoryOf();
  if (!existsSync(join(root, ".git"))) return null;
  const session = archiveSessionDirOf(sessionId);
  if (session.length === 0) return [];
  const cached = cache?.commits?.get(session);
  if (cached !== undefined) return cached;
  let raw;
  try {
    raw = execFileSync("git", [
      "-C", root, "log", "--format=%H%x1f%B%x1e", "--", `sessions/${session}/context.md`,
    ], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    return null;
  }
  const commits = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (trimmed.length === 0) continue;
    const separator = trimmed.indexOf("\x1f");
    if (separator < 0) continue;
    const hash = trimmed.slice(0, separator);
    const body = trimmed.slice(separator + 1);
    const first = body.split(/\r?\n/, 1)[0] ?? "";
    const line = /^call (\S+) (.+)$/.exec(first);
    if (!line) continue;
    const time = Date.parse(line[1]);
    if (!Number.isFinite(time)) continue;
    const rest = line[2];
    const space = rest.indexOf(" ");
    const providerModel = space < 0 ? rest : rest.slice(0, space);
    const purpose = space < 0 ? "" : rest.slice(space + 1).trim();
    const slash = providerModel.indexOf("/");
    const provider = slash < 0 ? "" : providerModel.slice(0, slash);
    const model = slash < 0 ? providerModel : providerModel.slice(slash + 1);
    commits.push({ hash, time, provider, model, purpose });
  }
  cache?.commits?.set(session, commits);
  return commits;
}

/**
 * 把一次用量柱对应到请求存档 commit。普通对话柱匹配没有 purpose 的请求，
 * 压缩柱匹配 purpose=compaction；请求时间不晚于该柱的事件时间，取最近一次匹配，
 * 这样失败重试后的成功请求仍对应最后一次捕获。
 */
function archiveMatchOf(options) {
  const session = String(options.session ?? "").trim();
  const time = Number(options.time);
  if (session.length === 0) return { available: false, reason: "缺少会话 id" };
  if (!Number.isFinite(time) || time <= 0) return { available: false, reason: "缺少调用事件时间" };
  const root = archiveDirectoryOf();
  if (!existsSync(join(root, ".git"))) {
    return { available: false, reason: "请求存档尚未启用（首次发送请求前会创建 context-archives 仓库）" };
  }
  const commits = archiveCallsOf(session, options.archiveCache ?? null);
  if (commits === null) return { available: false, reason: "无法读取请求存档（git 不可用或仓库损坏）" };
  const expectedPurpose = String(options.kind ?? "") === "compaction" ? "compaction" : "";
  const provider = String(options.provider ?? "");
  const model = String(options.model ?? "");
  let best = null;
  for (const commit of commits) {
    if (commit.purpose !== expectedPurpose) continue;
    if (provider.length > 0 && commit.provider !== provider) continue;
    if (model.length > 0 && commit.model !== model) continue;
    if (commit.time > time) continue;
    if (best === null || commit.time > best.time) best = commit;
  }
  if (best === null) {
    return { available: false, reason: "没有找到这次调用的请求存档（只有启用存档后的新调用才有）" };
  }
  const dir = `sessions/${archiveSessionDirOf(session)}`;
  return {
    available: true,
    session,
    commit: best.hash,
    time: new Date(best.time).toISOString(),
    provider: best.provider,
    model: best.model,
    purpose: best.purpose,
    markdownPath: `${dir}/context.md`,
    jsonPath: `${dir}/request.json`,
    archivePath: root,
  };
}

/** 从匹配 commit 读取原始请求或渲染后的 Markdown。 */
function archiveContentOf(match, format, cache = null) {
  const path = format === "json" ? match.jsonPath : match.markdownPath;
  const cacheKey = cache ? `${match.archivePath}|${match.commit}|${format}` : "";
  const cached = cache?.contents?.get(cacheKey);
  if (cached !== undefined) return cached;
  const content = execFileSync("git", ["-C", match.archivePath, "show", `${match.commit}:${path}`], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  cache?.contents?.set(cacheKey, content);
  return content;
}

/** 异步读取存档内容，供一次请求内并行预取多个历史版本。 */
async function archiveContentAsync(match, format, cache) {
  const path = format === "json" ? match.jsonPath : match.markdownPath;
  const cacheKey = `${match.archivePath}|${match.commit}|${format}`;
  const cached = cache?.contents?.get(cacheKey);
  if (cached !== undefined) return cached;
  const { stdout } = await execFileAsync("git", [
    "-C", match.archivePath, "show", `${match.commit}:${path}`,
  ], {
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  cache?.contents?.set(cacheKey, stdout);
  return stdout;
}

/** 本机查看器打开的缓存目录：从 git 某个版本取出的文件落在这里，不改动存档仓库。 */
function archiveViewsDirectoryOf() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "context-archive-views");
}

/** 把匹配到的某个版本物化成磁盘文件，返回给客户端交给本机默认程序打开。 */
function archiveLocalFileOf(match, format) {
  const fileName = format === "json" ? "request.json" : "context.md";
  const session = archiveSessionDirOf(match.session) || "no-session";
  const directory = join(archiveViewsDirectoryOf(), session);
  mkdirSync(directory, { recursive: true });
  const stamp = String(match.time).replace(/[^0-9A-Za-z]+/g, "-").replace(/^-+|-+$/g, "");
  const path = join(directory, `${stamp}_${match.commit.slice(0, 8)}_${fileName}`);
  if (!existsSync(path)) writeFileSync(path, archiveContentOf(match, format === "json" ? "json" : "md"));
  return path;
}

/** 对比当前调用和上一版的 Markdown 存档；上一版由客户端按相邻柱传入。 */
function archiveDiffOf(options) {
  const after = archiveMatchOf(options);
  if (!after.available) return after;
  const before = archiveMatchOf({
    archiveCache: options.archiveCache,
    session: options.previousSession || options.session,
    time: options.previousTime,
    kind: options.previousKind,
    provider: options.previousProvider,
    model: options.previousModel,
  });
  if (!before.available) return before;
  return {
    available: true,
    before: { ...before, text: archiveContentOf(before, "md").toString("utf8") },
    after: { ...after, text: archiveContentOf(after, "md").toString("utf8") },
  };
}

/** 只保留模型输入顺序的请求文本：tools → system → messages。 */
function compareDocumentOf(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      text: String(raw).replace(/\r\n/g, "\n"),
      tools: null,
      system: null,
      messages: null,
      messagesValue: undefined,
      messageOffsets: [],
    };
  }
  const toolsValue = body.tools;
  const systemValue = body.system !== undefined ? body.system : body.instructions;
  const messagesValue = body.messages !== undefined ? body.messages : body.input;
  const tools = toolsValue === undefined ? null : JSON.stringify(toolsValue, null, 2);
  const system = systemValue === undefined ? null : typeof systemValue === "string" ? systemValue : JSON.stringify(systemValue, null, 2);
  const messages = messagesValue === undefined ? null : JSON.stringify(messagesValue, null, 2);
  let text = "";
  const sectionOffsets = {};
  const messageOffsets = [];
  const appendSection = (key, block) => {
    if (text.length > 0) text += "\n\n";
    sectionOffsets[key] = text.length;
    text += block;
  };
  if (system !== null) appendSection("system", `## system\n\n${system}`);
  if (tools !== null) appendSection("tools", `## tools\n\n${tools}`);
  if (messages !== null) {
    if (Array.isArray(messagesValue)) {
      let block = "## messages";
      const localMessageOffsets = [];
      for (let index = 0; index < messagesValue.length; index += 1) {
        const message = messagesValue[index];
        const role = message && typeof message === "object" && typeof message.role === "string" ? message.role : "message";
        localMessageOffsets.push(block.length + 2);
        block += `\n\n### [${index}] ${role}\n\n${JSON.stringify(message, null, 2)}`;
      }
      appendSection("messages", block);
      for (const offset of localMessageOffsets) messageOffsets.push(sectionOffsets.messages + offset);
    } else {
      appendSection("messages", `## messages\n\n${messages}`);
    }
  }
  return {
    text: `${text.length > 0 ? text : JSON.stringify(body, null, 2)}\n`,
    tools,
    system,
    messages,
    messagesValue,
    messageOffsets,
  };
}

/** 判断第一个发生变化的输入段，并能落到 messages 的具体下标。 */
function firstSemanticChangeOf(before, after) {
  if (before.system !== after.system) return { section: "system" };
  if (before.tools !== after.tools) return { section: "tools" };
  if (before.messages !== after.messages) {
    if (Array.isArray(before.messagesValue) && Array.isArray(after.messagesValue)) {
      let index = 0;
      const limit = Math.min(before.messagesValue.length, after.messagesValue.length);
      while (index < limit && JSON.stringify(before.messagesValue[index]) === JSON.stringify(after.messagesValue[index])) index += 1;
      return {
        section: "messages",
        messageIndex: index < after.messagesValue.length ? index : Math.max(0, after.messagesValue.length - 1),
      };
    }
    return { section: "messages" };
  }
  if (before.text !== after.text) return { section: "request" };
  return null;
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

function firstChangePositionOf(text, offset) {
  const position = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  let totalLines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    totalLines += 1;
    if (index < position) {
      line += 1;
      lineStart = index + 1;
    }
  }
  const lineEnd = text.indexOf("\n", lineStart);
  const lineText = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  return {
    line,
    column: position - lineStart + 1,
    totalLines,
    lineText: lineText.length > 240 ? `${lineText.slice(0, 240)}…` : lineText,
  };
}

/** 把用于对比的规范化文本物化成 PyCharm 可直接打开的文件。 */
function archiveCompareFileOf(before, after, side, content) {
  const session = archiveSessionDirOf(after.session) || "no-session";
  const directory = join(archiveViewsDirectoryOf(), session);
  mkdirSync(directory, { recursive: true });
  const path = join(
    directory,
    `${before.commit.slice(0, 8)}_to_${after.commit.slice(0, 8)}_${side}_context-compare.md`,
  );
  if (!existsSync(path)) writeFileSync(path, content, "utf8");
  return path;
}

/** 启动 PyCharm 的双文件差异窗口；不等待 IDE 退出。 */
function launchPyCharmDiff(beforePath, afterPath) {
  const command = (process.env.PYCHARM_PATH || process.env.DSH_PYCHARM_PATH || "pycharm64.exe").trim();
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(command, ["diff", beforePath, afterPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolvePromise();
    });
  });
}

/**
 * 比较两次调用的请求上下文（tools/system/messages）并给出首个变化点；
 * 同时把两个规范化版本文本写到缓存目录，供本机差异工具打开。
 */
async function archiveCompareCoreOf(options) {
  const after = archiveMatchOf(options);
  if (!after.available) return after;
  const before = archiveMatchOf({
    session: options.previousSession || options.session,
    time: options.previousTime,
    kind: options.previousKind,
    provider: options.previousProvider,
    model: options.previousModel,
  });
  if (!before.available) return before;
  const beforeDoc = compareDocumentOf(archiveContentOf(before, "json").toString("utf8"));
  const afterDoc = compareDocumentOf(archiveContentOf(after, "json").toString("utf8"));
  const prefixLength = commonPrefixLength(beforeDoc.text, afterDoc.text);
  const identical = prefixLength === beforeDoc.text.length && prefixLength === afterDoc.text.length;
  const semantic = identical ? null : firstSemanticChangeOf(beforeDoc, afterDoc);
  const messageMarker = semantic?.section === "messages" && Number.isInteger(semantic.messageIndex)
    ? afterDoc.messageOffsets[Math.min(semantic.messageIndex, afterDoc.messageOffsets.length - 1)]
    : undefined;
  const markerOffset = messageMarker ?? prefixLength;
  const position = firstChangePositionOf(afterDoc.text, markerOffset);
  let estimate = {
    percent: 100,
    prefixChars: afterDoc.text.length,
    totalChars: afterDoc.text.length,
  };
  if (!identical) {
    await ensureTokenizer();
    const prefixTokens = estimateTextTokens(beforeDoc.text.slice(0, prefixLength));
    const totalTokens = estimateTextTokens(afterDoc.text);
    estimate = {
      prefixTokens,
      totalTokens,
      percent: totalTokens > 0 ? (prefixTokens / totalTokens) * 100 : 0,
      prefixChars: prefixLength,
      totalChars: afterDoc.text.length,
    };
  }
  const result = {
    available: true,
    identical,
    firstChange: semantic ? { ...semantic, ...position } : null,
    estimate,
    before: {
      session: before.session,
      commit: before.commit,
      time: before.time,
      provider: before.provider,
      model: before.model,
      purpose: before.purpose,
    },
    after: {
      session: after.session,
      commit: after.commit,
      time: after.time,
      provider: after.provider,
      model: after.model,
      purpose: after.purpose,
    },
  };
  if (identical) return result;
  const keepContextLines = 20;
  const beforeAnchor = firstChangePositionOf(beforeDoc.text, Math.min(prefixLength, beforeDoc.text.length)).line;
  const startLine = Math.max(0, Math.min(beforeAnchor, position.line) - 1 - keepContextLines);
  const beforeText = beforeDoc.text.split("\n").slice(startLine).join("\n");
  const afterText = afterDoc.text.split("\n").slice(startLine).join("\n");
  const beforePath = archiveCompareFileOf(before, after, "before", beforeText);
  const afterPath = archiveCompareFileOf(before, after, "after", afterText);
  result.files = { before: beforePath, after: afterPath };
  result.trimmed = { contextLines: keepContextLines, startLine: startLine + 1 };
  return result;
}

/** 运行 git diff 读取两个已裁剪版本的差异文本；有差异时退出码为 1，差异仍在 stdout。 */
function gitDiffTextOf(beforePath, afterPath) {
  try {
    return execFileSync("git", [
      "diff", "--no-index", "--no-color", "--unified=5", "--", beforePath, afterPath,
    ], {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    const out = error && typeof error === "object" && "stdout" in error ? error.stdout : "";
    if (typeof out === "string" && out.length > 0) return out;
    if (Buffer.isBuffer(out) && out.length > 0) return out.toString("utf8");
    throw error;
  }
}

/** 把 git 的 unified diff 转成左右并排的行，过滤掉大段未变化区域。 */
function diffRowsOfFiles(beforePath, afterPath) {
  let diffText;
  try {
    diffText = gitDiffTextOf(beforePath, afterPath);
  } catch (error) {
    return [{ kind: "note", text: `无法生成逐行差异：${error instanceof Error ? error.message : String(error)}` }];
  }
  const lines = diffText.split(/\r?\n/);
  const rows = [];
  let cursor = 0;
  let hunkCount = 0;
  while (cursor < lines.length) {
    const header = lines[cursor];
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!match) {
      cursor += 1;
      continue;
    }
    cursor += 1;
    if (hunkCount > 0) rows.push({ kind: "gap", text: "⋯ 未变化片段 ⋯" });
    hunkCount += 1;
    let oldNo = Number(match[1]);
    let newNo = Number(match[3]);
    const operations = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.startsWith("@@ ") || line.startsWith("diff --git ")) break;
      cursor += 1;
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        operations.push({ kind: "add", no: newNo, text: line.slice(1) });
        newNo += 1;
      } else if (line.startsWith("-")) {
        operations.push({ kind: "del", no: oldNo, text: line.slice(1) });
        oldNo += 1;
      } else if (line.startsWith(" ")) {
        operations.push({ kind: "ctx", oldNo, newNo, text: line.slice(1) });
        oldNo += 1;
        newNo += 1;
      }
    }
    let index = 0;
    while (index < operations.length) {
      const operation = operations[index];
      if (operation.kind === "ctx") {
        rows.push({
          kind: "ctx",
          left: { no: operation.oldNo, text: operation.text, side: "ctx" },
          right: { no: operation.newNo, text: operation.text, side: "ctx" },
        });
        index += 1;
        continue;
      }
      const deletions = [];
      const additions = [];
      while (index < operations.length && operations[index].kind !== "ctx") {
        if (operations[index].kind === "del") deletions.push(operations[index]);
        else additions.push(operations[index]);
        index += 1;
      }
      const count = Math.max(deletions.length, additions.length);
      for (let pair = 0; pair < count; pair += 1) {
        const deleted = deletions[pair];
        const added = additions[pair];
        rows.push({
          kind: "chg",
          left: deleted ? { no: deleted.no, text: deleted.text, side: "del" } : null,
          right: added ? { no: added.no, text: added.text, side: "add" } : null,
        });
      }
    }
  }
  if (rows.length === 0) rows.push({ kind: "note", text: "没有可显示的差异片段" });
  const first = rows.find((row) => row.kind === "chg");
  if (first) first.first = true;
  return rows;
}

function escapeCompareHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

/** 没有 PyCharm 时使用的全屏并排对比页；数据来自真实请求存档。 */
function compareHtmlPageOf(result) {
  const rows = result.identical ? [] : diffRowsOfFiles(result.files.before, result.files.after);
  const rowsJson = JSON.stringify(rows).replace(/</g, "\\u003c");
  const before = result.before ?? {};
  const after = result.after ?? {};
  const first = result.firstChange;
  const section = first
    ? `${first.section ? ` · ${first.section}` : ""}${Number.isInteger(first.messageIndex) ? `[${first.messageIndex}]` : ""}`
    : "";
  const firstLine = result.identical
    ? "上下文没有变化（tools / system / messages 完全一致）"
    : first
      ? `首个变化点：第 ${first.line} / ${first.totalLines} 行${section}`
      : "已生成差异";
  const percent = !result.identical && result.estimate && Number.isFinite(Number(result.estimate.percent))
    ? ` · 变化点前约占 ${Number(result.estimate.percent).toFixed(1)}%`
    : "";
  const beforeTime = escapeCompareHtml(before.time ?? "");
  const afterTime = escapeCompareHtml(after.time ?? "");
  const beforeCommit = escapeCompareHtml(String(before.commit ?? "").slice(0, 8));
  const afterCommit = escapeCompareHtml(String(after.commit ?? "").slice(0, 8));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeCompareHtml(result.identical ? "上下文没有变化" : "模型请求对比")}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f8fafc;color:#0f172a;font-family:"Segoe UI","Microsoft YaHei",sans-serif}
header{position:sticky;top:0;z-index:3;padding:14px 20px;border-bottom:1px solid #e2e8f0;background:#fff;box-shadow:0 2px 8px rgba(15,23,42,.04)}
h1{margin:0;font-size:18px}
.subtitle{margin:6px 0 0;font-size:13px;color:#475569}
.meta{display:flex;gap:18px;flex-wrap:wrap;margin-top:8px;font-size:12px;color:#64748b}
.columns{position:sticky;top:127px;z-index:2;display:grid;grid-template-columns:1fr 1fr;background:#f1f5f9;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:600;color:#334155}
.columns div{padding:6px 10px}
.columns div:first-child{border-right:1px solid #e2e8f0}
.diff{font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,"Cascadia Mono",monospace;background:#fff}
.row{display:grid;grid-template-columns:1fr 1fr;border-bottom:1px solid #f1f5f9}
.side{display:flex;min-width:0;padding:1px 8px;white-space:pre-wrap;overflow-wrap:anywhere}
.side.left{border-right:1px solid #e2e8f0}
.side .no{flex:0 0 48px;padding-right:8px;color:#94a3b8;text-align:right;user-select:none}
.side .text{min-width:0;white-space:pre-wrap}
.side.add{background:#ecfdf5}
.side.del{background:#fef2f2}
.row.first .side{background:#fff7cc}
.row.gap,.row.note{display:block;padding:6px 10px;color:#94a3b8;background:#f8fafc;font-family:"Segoe UI","Microsoft YaHei",sans-serif;text-align:center}
#sentinel{height:1px}
#more{display:block;margin:12px auto 24px;padding:6px 14px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#334155;cursor:pointer;font:inherit}
</style>
</head>
<body>
<header>
  <h1>${escapeCompareHtml(result.identical ? "上下文没有变化" : "模型请求对比")}</h1>
  <p class="subtitle">${escapeCompareHtml(firstLine)}${escapeCompareHtml(percent)}</p>
  <div class="meta"><span>Before：${beforeTime} · ${beforeCommit}</span><span>Current：${afterTime} · ${afterCommit}</span><span>只展示差异附近的内容，首处变化标记为黄色</span></div>
</header>
<div class="columns"><div>Before</div><div>Current</div></div>
<main id="diff-body" class="diff"></main>
<div id="sentinel"></div>
<button id="more" type="button">加载更多</button>
<script id="diff-data" type="application/json">${rowsJson}</script>
<script>
(() => {
  const rows = JSON.parse(document.getElementById("diff-data").textContent || "[]");
  const body = document.getElementById("diff-body");
  const sentinel = document.getElementById("sentinel");
  const more = document.getElementById("more");
  let cursor = 0;
  const CHUNK = 300;
  const sideNode = (side) => {
    const cell = document.createElement("div");
    cell.className = "side " + (side ? side.side : "empty");
    const no = document.createElement("span");
    no.className = "no";
    no.textContent = side ? String(side.no) : "";
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = side ? side.text : "";
    cell.append(no, text);
    return cell;
  };
  const rowNode = (row) => {
    const element = document.createElement("div");
    if (row.kind === "gap" || row.kind === "note") {
      element.className = "row " + row.kind;
      element.textContent = row.text || (row.kind === "gap" ? "⋯" : "");
      return element;
    }
    element.className = "row " + row.kind + (row.first ? " first" : "");
    element.append(sideNode(row.left), sideNode(row.right));
    return element;
  };
  const renderMore = () => {
    if (cursor >= rows.length) {
      more.hidden = true;
      sentinel.hidden = true;
      return;
    }
    const end = Math.min(rows.length, cursor + CHUNK);
    for (; cursor < end; cursor += 1) body.append(rowNode(rows[cursor]));
    if (cursor >= rows.length) {
      more.hidden = true;
      sentinel.hidden = true;
    }
  };
  if (rows.length === 0) {
    body.textContent = "没有可显示的差异";
    more.hidden = true;
  } else {
    renderMore();
    more.addEventListener("click", renderMore);
    if ("IntersectionObserver" in window) {
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) renderMore();
      }, { rootMargin: "600px" });
      observer.observe(sentinel);
    }
  }
})();
</script>
</body>
</html>`;
}

/** 把对比页写到缓存目录，交给本机默认应用（通常是浏览器）打开。 */
function archiveCompareHtmlFileOf(result, html) {
  const session = archiveSessionDirOf(result.after.session) || "no-session";
  const directory = join(archiveViewsDirectoryOf(), session);
  mkdirSync(directory, { recursive: true });
  const path = join(
    directory,
    `${result.before.commit.slice(0, 8)}_to_${result.after.commit.slice(0, 8)}_compare.html`,
  );
  writeFileSync(path, html, "utf8");
  return path;
}

/** 直接在浏览器里打开的完整对比页；没有 PyCharm 时也作为可点击的备选入口。 */
async function archiveCompareHtmlOf(options) {
  const result = await archiveCompareCoreOf(options);
  if (!result.available) return result;
  return { available: true, html: compareHtmlPageOf(result) };
}

/** 先尝试 PyCharm；没有 PyCharm 时生成内置并排对比页，供客户端用默认浏览器打开。 */
async function archiveCompareWithPycharmOf(options) {
  const result = await archiveCompareCoreOf(options);
  if (!result.available || result.identical) return result;
  try {
    await launchPyCharmDiff(result.files.before, result.files.after);
    result.launched = true;
    result.launchedWith = "pycharm";
    return result;
  } catch (error) {
    result.launched = false;
    result.launchError = error instanceof Error ? error.message : String(error);
  }
  try {
    result.fallback = {
      kind: "html",
      path: archiveCompareHtmlFileOf(result, compareHtmlPageOf(result)),
    };
  } catch (error) {
    result.fallbackError = error instanceof Error ? error.message : String(error);
  }
  return result;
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
  if (changedNames.length === 0) {
    return {
      changed: true,
      prefixTools: prefix,
      added,
      removed,
      modified,
      reordered: true,
      summary: `常驻工具顺序被重排：前 ${prefix} 个工具相同，第 ${prefix + 1} 个从「${firstPrev || "—"}」变成「${firstCur || "—"}」；工具集合本身未变，但从该位置起后续缓存前缀全部失效。`,
    };
  }
  const parts = [];
  if (modified.length > 0) {
    parts.push(
      modified.length > 8
        ? `修改了 ${modified.length} 个工具定义（例如 ${modified.slice(0, 4).join("、")} 等）`
        : `修改了 ${modified.join("、")}`,
    );
  }
  if (added.length > 0) parts.push(`新增了 ${added.join("、")}`);
  if (removed.length > 0) parts.push(`删除了 ${removed.join("、")}`);
  const orderNote = firstPrev && firstCur && firstPrev !== firstCur
    ? `；工具列表顺序也被重排（第 ${prefix + 1} 个从「${firstPrev}」变成「${firstCur}」）`
    : "";
  let detail = "";
  if (modified.length > 0 && modified[0] === firstCur && firstPrev === firstCur) {
    const oldTool = previous[prefix];
    const newTool = current[prefix];
    const oldFn = oldTool?.function ?? oldTool ?? {};
    const newFn = newTool?.function ?? newTool ?? {};
    if (String(oldFn.description ?? "") !== String(newFn.description ?? "")) {
      detail = `（${firstCur} 描述：${previewText(oldFn.description, 50)} → ${previewText(newFn.description, 50)}）`;
    }
  }
  const prefixText = prefix > 0
    ? `前面 ${prefix} 个工具未变，`
    : "列表从第 1 个起就与上次不同，";
  return {
    changed: true,
    prefixTools: prefix,
    added,
    removed,
    modified,
    summary: `常驻工具从第 ${prefix + 1} 个${firstCur || firstPrev ? `（${firstCur || firstPrev}）` : ""}起发生变化：${parts.join("、")}${orderNote}${detail}；${prefixText}从该位置起后续（历史消息）需要重算，系统提示词位于工具之前仍可复用，常驻工具变化属预期。`,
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
  // DSH 的 tool-result pruner 会把旧工具结果中段替换为固定标记；这属于历史内容被裁剪，
  // 不是尾部追加，必须和普通追加分开描述。
  const pruneMarker = "[... tool result middle pruned ...]";
  const pruneCount = (text) => text.split(pruneMarker).length - 1;
  const pruned = pruneCount(current.text) > pruneCount(previous.text);
  let operation = "replace";
  if (pruned) {
    operation = "prune";
  } else if (atPreviousEnd && currentChars > previousChars) {
    operation = "append";
  } else if (atCurrentEnd && previousChars > currentChars) {
    operation = "remove";
  } else {
    let suffix = 0;
    const maxSuffix = shorter - common;
    while (
      suffix < maxSuffix
      && previous.text[previousChars - 1 - suffix] === current.text[currentChars - 1 - suffix]
    ) suffix += 1;
    const removedMiddle = previousChars - common - suffix;
    const addedMiddle = currentChars - common - suffix;
    if (removedMiddle === 0 && addedMiddle > 0) operation = "insert";
    else if (addedMiddle === 0 && removedMiddle > 0) operation = "remove";
    else operation = "replace";
  }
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
  } else if (operation === "prune") {
    summary = `历史消息第 ${messageIndex} 条（${role || "消息"}）中的工具结果被裁剪掉中段，替换为「${pruneMarker}」；从该处起后续缓存前缀失效。`;
  } else if (operation === "remove") {
    summary = `消息正文在上次约 ${percent}% 处删除了约 ${removedChars} 字，前面的 ${common} 字一致。`;
  } else if (operation === "insert") {
    summary = `消息正文在上次约 ${percent}% 处插入了约 ${Math.max(0, currentChars - previousChars)} 字，前面的 ${common} 字一致；插入开头：「${previewText(current.text.slice(common, common + 80))}」。`;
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

/** 读取两份真实请求存档，生成工具/消息的行为了解摘要（不启动外部应用）。 */
function archiveSemanticAnalysisOf(options) {
  const after = archiveMatchOf(options);
  if (!after.available) return after;
  const before = archiveMatchOf({
    session: options.previousSession || options.session,
    time: options.previousTime,
    kind: options.previousKind,
    provider: options.previousProvider,
    model: options.previousModel,
  });
  if (!before.available) return before;
  const requestOf = (match) => {
    try {
      const text = archiveContentOf(match, "json", options.archiveCache ?? null).toString("utf8");
      return { text, parsed: JSON.parse(text) };
    } catch {
      return { text: "", parsed: null };
    }
  };
  const beforeRequest = requestOf(before);
  const afterRequest = requestOf(after);
  const docOf = (request) => ({
    messages: Array.isArray(request.parsed?.messages) ? request.parsed.messages : [],
    tools: Array.isArray(request.parsed?.tools) ? request.parsed.tools : [],
  });
  let firstChange = null;
  try {
    if (beforeRequest.text && afterRequest.text) {
      firstChange = firstSemanticChangeOf(
        compareDocumentOf(beforeRequest.text),
        compareDocumentOf(afterRequest.text),
      );
    }
  } catch {
    firstChange = null;
  }
  return {
    available: true,
    analysis: analyzeContextPair(before, after, docOf(beforeRequest), docOf(afterRequest)),
    firstChange,
  };
}

/**
 * 用真实请求存档修正旧摘要的误判：工具顺序/定义变化、历史工具结果裁剪、
 * 历史开头整体压缩，以及被旧摘要误判为“系统提示词”的压缩边界。
 * 只处理 low 行里 label=unknown 或 system-prompt 的项。
 */
async function correctUnknownAttribution(calls, sessionId, archiveCache = null) {
  const attribution = calls.attribution;
  if (!attribution || attribution.available !== true) return;
  const cache = archiveCache ?? { commits: new Map(), contents: new Map() };
  const byId = new Map(calls.map((call) => [String(call.id), call]));
  const labels = cacheRulesOf().labels ?? CACHE_LABELS;
  let changed = false;
  const candidates = [];
  for (const row of attribution.low) {
    if (row.label !== "unknown" && row.label !== "system-prompt") continue;
    const current = byId.get(String(row.id));
    const previous = byId.get(String(row.previousId));
    if (!current || !previous) continue;
    const cacheKey = `${sessionId}|${row.id}|${row.previousId}`;
    const cached = attributionCorrectionCache.get(cacheKey);
    if (cached) {
      Object.assign(row, cached);
      changed = true;
      continue;
    }
    candidates.push({ row, current, previous, cacheKey });
  }
  const semanticOptions = (current, previous) => ({
    archiveCache: cache,
    session: String(sessionId),
    time: current.time,
    kind: current.kind === "compaction" ? "compaction" : "chat",
    provider: String(current.provider ?? ""),
    model: String(current.model ?? ""),
    previousSession: String(sessionId),
    previousTime: previous.time,
    previousKind: previous.kind === "compaction" ? "compaction" : "chat",
    previousProvider: String(previous.provider ?? ""),
    previousModel: String(previous.model ?? ""),
  });
  // 归因校正要读多份 git 存档。先在并发请求里取回同一批历史版本，
  // 后面的语义比较直接命中 cache，避免每个调用各 spawn 两次 git show。
  const matches = new Map();
  for (const item of candidates) {
    for (const match of [
      archiveMatchOf(semanticOptions(item.current, item.previous)),
      archiveMatchOf({
        ...semanticOptions(item.current, item.previous),
        time: item.previous.time,
        kind: item.previous.kind === "compaction" ? "compaction" : "chat",
        provider: String(item.previous.provider ?? ""),
        model: String(item.previous.model ?? ""),
      }),
    ]) {
      if (!match.available) continue;
      matches.set(`${match.archivePath}|${match.commit}|json`, match);
    }
  }
  await Promise.all([...matches.values()].map((match) => (
    archiveContentAsync(match, "json", cache).catch(() => null)
  )));
  for (const { row, current, previous, cacheKey } of candidates) {
    let semantic = null;
    try {
      semantic = await archiveSemanticAnalysisOf(semanticOptions(current, previous));
    } catch {
      semantic = null;
    }
    if (!semantic || semantic.available !== true || !semantic.analysis) continue;
    const analysis = semantic.analysis;
    const firstChange = semantic.firstChange;
    const section = String(firstChange?.section ?? "");
    const messageIndex = Number(firstChange?.messageIndex);
    let label = null;
    let behaviorSummary = "";
    if (section === "system") {
      label = "system-prompt";
      behaviorSummary = "系统提示词内容改变；系统提示词位于请求最前，工具定义和历史消息的缓存前缀全部失效。";
    } else if (section === "tools" || analysis.tools?.changed) {
      label = "tools-changed";
      behaviorSummary = analysis.tools?.summary ?? analysis.summary;
    } else if (analysis.messages?.changed || section === "messages") {
      const operation = String(analysis.messages?.operation ?? "");
      const compactionBoundary = section === "messages" && Number.isInteger(messageIndex) && messageIndex === 0;
      if (compactionBoundary) {
        label = "message-history";
        behaviorSummary = "历史消息从开头起被整体压缩/归档（触发了上下文压缩）；首个变化位于历史部分开头，后续缓存只能复用之前的前缀。";
      } else if (operation === "append") {
        label = "tail-append";
        behaviorSummary = analysis.messages?.summary ?? "历史消息在尾部追加了新内容。";
      } else if (analysis.messages?.changed) {
        label = "message-history";
        behaviorSummary = analysis.messages.summary;
      } else {
        label = "message-history";
        behaviorSummary = "历史消息内容发生变化。";
      }
    } else if (analysis.modelChanged) {
      label = "model-changed";
      behaviorSummary = analysis.summary;
    }
    if (!label) continue;
    const meta = labels[label] ?? CACHE_LABELS[label];
    if (!meta) continue;
    const hitPercent = Number.isFinite(Number(row.hitRate))
      ? Number(row.hitRate) * 100
      : (Number(current.cached) / Math.max(1, Number(current.input) + Number(current.cached))) * 100;
    row.label = label;
    row.text = meta.text;
    row.short = meta.short;
    row.tone = meta.tone;
    row.red = false;
    row.normal = false;
    row.reason = `${behaviorSummary} 本次实际缓存命中 ${hitPercent.toFixed(1)}%。`;
    row.analysis = analysis;
    attributionCorrectionCache.set(cacheKey, {
      label: row.label,
      text: row.text,
      short: row.short,
      tone: row.tone,
      normal: row.normal,
      red: row.red,
      reason: row.reason,
      analysis,
    });
    changed = true;
  }
  if (!changed) return;
  const byLabel = { normal: 0 };
  for (const row of attribution.low) {
    const key = row.normal ? "normal" : (row.label ?? "unknown");
    byLabel[key] = (byLabel[key] ?? 0) + 1;
  }
  attribution.summary.byLabel = byLabel;
  attribution.summary.normal = byLabel.normal ?? 0;
  attribution.summary.unknown = byLabel.unknown ?? 0;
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

function tokenCountText(value) {
  const number = Math.max(0, Number(value) || 0);
  return number >= 1000 ? Math.round(number).toLocaleString("en-US") : String(Math.round(number));
}

function essentialToolNames() {
  try {
    const parsed = JSON.parse(readFileSync(join(import.meta.dirname, "tool-essentials.json"), "utf8"));
    return new Set(
      (Array.isArray(parsed?.tools) ? parsed.tools : [])
        .map((name) => String(name ?? "").trim())
        .filter((name) => name.length > 0),
    );
  } catch {
    return new Set();
  }
}

function visibleToolNamesOf(ctx, sessionId) {
  try {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
    const agent = agents?.get?.(sessionId);
    const tools = agent?.ctx?.get?.("tools");
    const list = tools?.getAll?.(agent);
    return Array.isArray(list) ? list.map((item) => String(item?.name ?? item)).filter((name) => name.length > 0) : [];
  } catch {
    return [];
  }
}

function localToolDescriptionsOf(ctx, sessionId) {
  const result = new Map();
  try {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : undefined;
    const agent = agents?.get?.(sessionId);
    const tools = agent?.ctx?.get?.("tools");
    const list = tools?.getAll?.(agent);
    for (const item of Array.isArray(list) ? list : []) {
      const name = String(item?.name ?? item);
      if (name.length > 0) result.set(name, shortToolDescription(item?.description));
    }
  } catch {
    // Description is enrichment only.
  }
  return result;
}

function shortToolDescription(description) {
  const text = String(description ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return "";
  return text.split(/(?<=[.!?。！？])\s+/)[0] ?? text;
}

function toolPriorityOf(calls, options = {}) {
  const totalCalls = calls.length;
  const tools = new Map();
  const ensure = (name) => {
    const key = String(name ?? "");
    if (!tools.has(key)) {
      tools.set(key, {
        name: key,
        description: "",
        schemaTokens: 0,
        residentCalls: 0,
        usedCalls: 0,
        invocations: 0,
        nonResidentUses: 0,
        resultCount: 0,
        resultTokens: 0,
        cacheCostUsd: 0,
        lastAt: 0,
      });
    }
    return tools.get(key);
  };
  for (const call of calls) {
    const residents = Array.isArray(call.__residentTools) ? call.__residentTools : [];
    const cacheReadRate = costOf(
      call.provider,
      call.model,
      { cacheReadTokens: 1_000_000 },
      call.time,
    ).costUsd / 1_000_000;
    for (const resident of residents) {
      const record = ensure(resident.name);
      record.schemaTokens = Math.max(record.schemaTokens, Number(resident.tokens) || 0);
      if (!record.description && resident.description) record.description = String(resident.description);
      record.residentCalls += 1;
      record.cacheCostUsd += (Number(resident.tokens) || 0) * cacheReadRate;
    }
    const residentNames = new Set(residents.map((resident) => resident.name));
    const used = new Set();
    for (const toolCall of call.toolCalls ?? []) {
      const record = ensure(toolCall.name);
      record.invocations += 1;
      if (!residentNames.has(record.name)) record.nonResidentUses += 1;
      record.lastAt = Math.max(record.lastAt, Number(call.time) || 0);
      if (!used.has(record.name)) {
        used.add(record.name);
        record.usedCalls += 1;
      }
    }
    for (const result of call.toolResults ?? []) {
      const record = ensure(result.name);
      record.resultCount += 1;
      record.resultTokens += estimateTextTokens(String(result.text ?? ""));
    }
  }
  const rows = [...tools.values()];
  const used = rows.filter((item) => item.invocations > 0).sort((left, right) => right.invocations - left.invocations);
  const unused = rows
    .filter((item) => item.invocations === 0 && item.residentCalls > 0 && item.schemaTokens > 0)
    .sort((left, right) => right.schemaTokens * right.residentCalls - left.schemaTokens * left.residentCalls);
  const unusedTokens = unused.reduce((sum, item) => sum + item.schemaTokens * item.residentCalls, 0);
  const usedTokens = used.reduce((sum, item) => sum + item.schemaTokens * item.residentCalls, 0);
  const lowCutoff = Math.max(2, Math.ceil(totalCalls * 0.003));
  const highCutoff = Math.max(3, Math.ceil(totalCalls * 0.01));
  const lowFrequency = rows
    .filter((item) => item.residentCalls > 0 && item.invocations <= lowCutoff)
    .sort((left, right) => right.schemaTokens * right.residentCalls - left.schemaTokens * left.residentCalls);
  const highFrequencyNonResident = used
    .filter((item) => item.nonResidentUses > 0 && item.invocations >= highCutoff)
    .sort((left, right) => right.invocations - left.invocations);
  const lowFrequencyTokens = lowFrequency.reduce((sum, item) => sum + item.schemaTokens * item.residentCalls, 0);
  const lowFrequencyCostUsd = lowFrequency.reduce((sum, item) => sum + item.cacheCostUsd, 0);
  const residentNames = rows.filter((item) => item.residentCalls > 0).length;
  const confidence = totalCalls >= 100 ? "高" : totalCalls >= 20 ? "中" : "低";
  const localNames = new Set(options.localNames ?? []);
  const localDescriptions = options.localDescriptions instanceof Map ? options.localDescriptions : new Map();
  const essential = new Set(options.essential ?? []);
  const byName = new Map(rows.map((item) => [item.name, item]));
  const allNames = new Set([
    ...rows.map((item) => item.name),
    ...localNames,
  ]);
  const inventory = [...allNames].map((name) => {
    const item = byName.get(name);
    return {
      name,
      calls: item?.invocations ?? 0,
      residentCalls: item?.residentCalls ?? 0,
      tokens: item?.schemaTokens ?? 0,
      description: item?.description ?? localDescriptions.get(name) ?? "",
      resident: localNames.size > 0 ? localNames.has(name) : (item?.residentCalls ?? 0) > 0,
      essential: essential.has(name),
    };
  }).sort((left, right) => {
    const leftEssential = left.essential && left.calls === 0 ? 0 : 1;
    const rightEssential = right.essential && right.calls === 0 ? 0 : 1;
    return leftEssential - rightEssential || right.calls - left.calls || left.name.localeCompare(right.name);
  });
  const recommendations = [];
  return {
    totalCalls,
    residentTools: residentNames,
    usedTools: used.length,
    unusedTools: unused.length,
    lowFrequencyTools: lowFrequency.length,
    highFrequencyNonResidentTools: highFrequencyNonResident.length,
    lowFrequencyTokens,
    lowFrequencyCostUsd,
    inventory,
    residentSchemaTokens: usedTokens + unusedTokens,
    unusedSchemaTokens: unusedTokens,
    recommendations,
  };
}

function commandEvaluationOf(calls) {
  const results = new Map();
  for (const call of calls) {
    for (const result of call.toolResults ?? []) {
      if (result.callId) results.set(String(result.callId), result);
    }
  }
  const commands = new Map();
  const programs = new Map();
  let shellCalls = 0;
  let shellResultTokens = 0;
  let shellFailures = 0;
  let shellDurationMs = 0;
  for (const call of calls) {
    for (const toolCall of call.toolCalls ?? []) {
      const pattern = toolCall.__command ?? commandPatternOf(toolCall.name, parseToolArguments(toolCall.arguments));
      if (!pattern) continue;
      shellCalls += 1;
      const key = pattern.label;
      if (!commands.has(key)) {
        commands.set(key, {
          label: key,
          command: pattern.command,
          calls: 0,
          resultTokens: 0,
          maxResultTokens: 0,
          failures: 0,
          durationMs: 0,
          maxDurationMs: 0,
          lastAt: 0,
        });
      }
      const record = commands.get(key);
      record.calls += 1;
      record.lastAt = Math.max(record.lastAt, Number(call.time) || 0);
      const result = toolCall.callId ? results.get(String(toolCall.callId)) : null;
      for (const [programName, uses] of pattern.programs ?? []) {
        if (!programs.has(programName)) {
          programs.set(programName, { name: programName, calls: 0, records: 0, failures: 0 });
        }
        const program = programs.get(programName);
        program.calls += Number(uses) || 1;
        program.records += 1;
        if (result?.isError === true) program.failures += 1;
      }
      if (result) {
        const tokens = estimateTextTokens(String(result.text ?? ""));
        record.resultTokens += tokens;
        shellResultTokens += tokens;
        record.maxResultTokens = Math.max(record.maxResultTokens, tokens);
        if (result.isError === true) {
          record.failures += 1;
          shellFailures += 1;
        }
        const durationMs = Math.max(0, Number(result.durationMs) || 0);
        record.durationMs += durationMs;
        record.maxDurationMs = Math.max(record.maxDurationMs, durationMs);
        shellDurationMs += durationMs;
      }
    }
  }
  const rows = [...commands.values()];
  const programRows = [...programs.values()].sort((left, right) => right.calls - left.calls || right.records - left.records);
  const byCalls = [...rows].sort((left, right) => right.calls - left.calls || right.resultTokens - left.resultTokens);
  const slowest = [...rows].sort((left, right) => right.maxDurationMs - left.maxDurationMs)[0] ?? null;
  const mostFailed = [...rows].sort((left, right) => right.failures - left.failures)[0] ?? null;
  const mostOutput = [...rows].sort((left, right) => right.resultTokens - left.resultTokens)[0] ?? null;
  return {
    shellCalls,
    shellResultTokens,
    shellFailures,
    shellDurationMs,
    totalCommands: rows.length,
    totalPrograms: programRows.length,
    commands: byCalls.slice(0, 80),
    programs: programRows.slice(0, 80),
    notable: {
      repeated: byCalls[0] ?? null,
      slowest,
      mostFailed,
      mostOutput,
    },
    recommendations: [],
  };
}

function insightsOf(calls, ctx, sessionId) {
  if (!Array.isArray(calls) || calls.length === 0) return null;
  const localNames = ctx && sessionId ? visibleToolNamesOf(ctx, sessionId) : [];
  const localDescriptions = ctx && sessionId ? localToolDescriptionsOf(ctx, sessionId) : new Map();
  const toolPriority = toolPriorityOf(calls, {
    localNames,
    localDescriptions,
    essential: essentialToolNames(),
  });
  const commandEvaluation = commandEvaluationOf(calls);
  return {
    available: true,
    calls: calls.length,
    toolPriority,
    commandEvaluation,
    recommendations: [...toolPriority.recommendations, ...commandEvaluation.recommendations].slice(0, 3),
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
  await ensureTokenizer();
  const scope = options.scope === "today" || options.scope === "project" ? options.scope : "session";
  const sessionId = options.sessionId;
  const archiveCache = { commits: new Map(), contents: new Map() };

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
      const calls = callsOf(found.events, { sessionId, attribute: true, analyze: false });
      await correctUnknownAttribution(calls, sessionId, archiveCache);
      return {
        available: true,
        scope,
        projectCwd: "",
        calls,
        sessions: [{ id: sessionId, label: sessionLabelOf(calls) }],
        attribution: calls.attribution ?? { available: false, reason: "没有可用于归因的调用" },
        insights: insightsOf(calls, ctx, sessionId),
      };
    }
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
    const lastSeq = events.length > 0 ? Number(events[events.length - 1]?.seq ?? 0) : 0;
    const cacheKey = `${String(session.id)}@live:${events.length}:${lastSeq}`;
    const cachedSeries = liveSeriesCache.get(cacheKey);
    if (cachedSeries) return cachedSeries;
    const calls = callsOf(events, { sessionId: String(session.id), attribute: true, analyze: false });
    await correctUnknownAttribution(calls, String(session.id), archiveCache);
    const result = {
      available: true,
      scope,
      projectCwd: String(session.header?.cwd ?? ""),
      calls,
      sessions: [{ id: String(session.id), label: sessionLabelOf(calls) }],
      attribution: calls.attribution ?? { available: false, reason: "没有可用于归因的调用" },
      insights: insightsOf(calls, ctx, String(session.id)),
    };
    liveSeriesCache.set(cacheKey, result);
    if (liveSeriesCache.size > 16) {
      const oldest = liveSeriesCache.keys().next().value;
      if (oldest !== undefined) liveSeriesCache.delete(oldest);
    }
    return result;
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
    for (const call of relevant) {
      const mergedCall = { ...call, session: entry.id };
      if (Array.isArray(call.__residentTools)) {
        Object.defineProperty(mergedCall, "__residentTools", {
          enumerable: false,
          value: call.__residentTools,
        });
      }
      merged.push(mergedCall);
    }
  }
  merged.sort((left, right) => left.time - right.time);
  const calls = merged.slice(0, MAX_CALLS);
  return {
    available: true,
    scope,
    projectCwd,
    calls,
    sessions: usedSessions,
    truncated: merged.length > calls.length,
    insights: insightsOf(calls, ctx, sessionId),
  };
}

/** 把余额接口返回的十进制金额保留为字符串；非金额返回 null。 */
function decimalTextOf(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (text.length === 0 || text.length > 64) return null;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ? text : null;
}

/** 账号登录余额：把充值钱包与赠金钱包按币种合并成一项。 */
function accountBalancesOf(balance) {
  const wallets = new Map();
  const add = (list, field) => {
    for (const wallet of Array.isArray(list) ? list : []) {
      const currency = typeof wallet?.currency === "string" ? wallet.currency : "";
      const amount = decimalTextOf(wallet?.balance);
      if (!/^[A-Z]{3}$/.test(currency) || amount === null) continue;
      const entry = wallets.get(currency) ?? { currency };
      if (entry[field] === undefined) entry[field] = amount;
      wallets.set(currency, entry);
    }
  };
  add(balance.value, "toppedUp");
  add(balance.bonusWallets, "granted");
  return [...wallets.values()];
}

/** API Key 余额：DeepSeek /user/balance 的 balance_infos。 */
function apiKeyBalancesOf(body) {
  const balances = [];
  for (const info of Array.isArray(body?.balance_infos) ? body.balance_infos : []) {
    const currency = typeof info?.currency === "string" ? info.currency : "";
    const total = decimalTextOf(info?.total_balance);
    if (!/^[A-Z]{3}$/.test(currency) || total === null) continue;
    const toppedUp = decimalTextOf(info?.topped_up_balance);
    const granted = decimalTextOf(info?.granted_balance);
    balances.push({
      currency,
      total,
      ...(toppedUp === null ? {} : { toppedUp }),
      ...(granted === null ? {} : { granted }),
    });
  }
  return balances;
}

function balanceMetadataOf(options) {
  return {
    version: PLUGIN_VERSION,
    locale: typeof options?.locale === "string" && options.locale.length > 0 ? options.locale : "zh-CN",
    timezoneOffsetSeconds: Number.isFinite(options?.timezoneOffsetSeconds)
      ? options.timezoneOffsetSeconds
      : -new Date().getTimezoneOffset() * 60,
  };
}

/**
 * 当前 DeepSeek 账户余额：优先读已登录账号（Platform 钱包），没有可用账号时用
 * API Key 查官方 /user/balance。返回的是账户级余额，不是某次调用的扣费。
 */
async function balanceOf(ctx, options) {
  const service = (name) => (typeof ctx.get === "function" ? ctx.get(name) : undefined);
  const account = service("deepseekAccount");
  let accountFailed = false;
  if (account && typeof account.getBalance === "function") {
    try {
      const result = await account.getBalance(balanceMetadataOf(options));
      if (result && result.status === "ready") {
        const balances = accountBalancesOf(result);
        if (balances.length > 0) {
          return { available: true, source: "account", fetchedAt: Date.now(), balances };
        }
        accountFailed = true;
      } else if (result && result.status === "failed") {
        accountFailed = true;
      }
    } catch {
      accountFailed = true;
    }
  }

  const auth = service("deepseekAuth");
  if (!auth || typeof auth.authorize !== "function") {
    return {
      available: false,
      reason: accountFailed ? "DeepSeek 账号余额查询失败，当前宿主也没有 API Key 鉴权服务" : "当前宿主不支持余额查询",
    };
  }
  let authorization;
  try {
    authorization = await auth.authorize({
      consumer: PACKAGE,
      accepts: ["api-key"],
      billing: "api-key",
      route: "deepseek-official",
      destination: { path: "/user/balance" },
    }, AbortSignal.timeout(BALANCE_TIMEOUT_MS));
  } catch {
    return { available: false, reason: accountFailed ? "DeepSeek 账号余额查询失败，API Key 余额也不可用" : "API Key 余额查询失败" };
  }
  if (!authorization) {
    return {
      available: false,
      reason: accountFailed ? "DeepSeek 账号余额查询失败，也没有配置 API Key" : "未登录 DeepSeek 账号，也没有配置 DeepSeek API Key",
    };
  }
  try {
    const response = await fetch(authorization.endpoint, {
      headers: { ...authorization.headers, accept: "application/json" },
      signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { available: false, reason: `DeepSeek 余额接口返回 HTTP ${response.status}` };
    }
    const body = await response.json();
    const balances = apiKeyBalancesOf(body);
    if (balances.length === 0) {
      return { available: false, reason: "DeepSeek 余额接口没有返回余额" };
    }
    return {
      available: true,
      source: "api-key",
      ...(body && typeof body.is_available === "boolean" ? { isAvailable: body.is_available } : {}),
      fetchedAt: Date.now(),
      balances,
    };
  } catch {
    return { available: false, reason: "DeepSeek 余额接口请求失败" };
  }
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
    path: "/dsh-token-cost-usage/balance",
    auth: "required",
    async handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const locale = (url.searchParams.get("locale") ?? "zh-CN").trim();
        const timezoneOffsetSeconds = Number(url.searchParams.get("tzOffset"));
        sendJson(response, 200, await balanceOf(ctx, {
          locale: /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$/.test(locale) ? locale : "zh-CN",
          timezoneOffsetSeconds: Number.isFinite(timezoneOffsetSeconds)
            ? timezoneOffsetSeconds
            : -new Date().getTimezoneOffset() * 60,
        }));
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
          invalidateLiveSeries(session);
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

  register({
    kind: "exact",
    path: "/dsh-token-cost-usage/context-archive",
    auth: "anonymous",
    async handler(request, response) {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const format = (url.searchParams.get("format") ?? "meta").trim();
        const options = {
          session: (url.searchParams.get("session") ?? "").trim(),
          time: Number(url.searchParams.get("time") ?? "0"),
          kind: (url.searchParams.get("kind") ?? "chat").trim(),
          provider: (url.searchParams.get("provider") ?? "").trim(),
          model: (url.searchParams.get("model") ?? "").trim(),
          previousSession: (url.searchParams.get("previousSession") ?? "").trim(),
          previousTime: Number(url.searchParams.get("previousTime") ?? "0"),
          previousKind: (url.searchParams.get("previousKind") ?? "chat").trim(),
          previousProvider: (url.searchParams.get("previousProvider") ?? "").trim(),
          previousModel: (url.searchParams.get("previousModel") ?? "").trim(),
          file: (url.searchParams.get("file") ?? "md").trim(),
        };
        if (options.session.length === 0 || options.session.length > 512) {
          sendJson(response, 400, { available: false, reason: "缺少或非法的 session 参数" });
          return;
        }
        if (format !== "meta" && format !== "md" && format !== "json" && format !== "diff" && format !== "summary" && format !== "local" && format !== "pycharm" && format !== "html") {
          sendJson(response, 400, { available: false, reason: "format 只能是 meta、md、json、diff、summary、local、pycharm 或 html" });
          return;
        }
        if (format === "diff") {
          sendJson(response, 200, archiveDiffOf(options));
          return;
        }
        if (format === "summary") {
          sendJson(response, 200, await archiveCompareCoreOf(options));
          return;
        }
        if (format === "pycharm") {
          sendJson(response, 200, await archiveCompareWithPycharmOf(options));
          return;
        }
        if (format === "html") {
          const built = await archiveCompareHtmlOf(options);
          if (!built.available) {
            sendJson(response, 404, built);
            return;
          }
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          });
          response.end(built.html);
          return;
        }
        const match = archiveMatchOf(options);
        if (!match.available) {
          sendJson(response, format === "meta" ? 200 : 404, match);
          return;
        }
        if (format === "meta") {
          sendJson(response, 200, match);
          return;
        }
        if (format === "local") {
          const fileFormat = options.file === "json" ? "json" : "md";
          sendJson(response, 200, {
            available: true,
            session: match.session,
            commit: match.commit,
            time: match.time,
            path: archiveLocalFileOf(match, fileFormat),
          });
          return;
        }
        const body = archiveContentOf(match, format);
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
}

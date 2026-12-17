/**
 * 峰谷时段的纯函数：服务端路由与测试共用，不依赖 Node / DOM。
 *
 * 规则与官方价目一致：北京时间（UTC+8，无夏令时）周一至周五
 * 09:00-12:00、14:00-18:00 为高峰，其余时段（含周末与 holidays 里的法定节假日）为空闲。
 * 浏览器半边 client.js 是经典脚本，不能 import 这个 ESM 模块，因此内联了同一套
 * 判定规则；改这里的窗口边界或节假日语义时，要同步 client.js 里的 peakWindowOfValue。
 */

export const DEFAULT_PEAK = {
  windows: [["09:00", "12:00"], ["14:00", "18:00"]],
  timeZone: "Asia/Shanghai",
  weekdaysOnly: true,
};

/**
 * 该模型是否真的按峰谷两档计价：只有 peak 与 offPeak 里同一字段给出不同价格才算。
 * 扁平单档价（两边相同或只给一侧）一律按固定价处理，不能套用 DeepSeek 的峰谷时段。
 */
export function hasPeakPricing(entry) {
  if (entry === null || typeof entry !== "object") return false;
  const peak = entry.peak !== null && typeof entry.peak === "object" ? entry.peak : null;
  const offPeak = entry.offPeak !== null && typeof entry.offPeak === "object" ? entry.offPeak : null;
  if (!peak || !offPeak) return false;
  return ["input", "cacheRead", "cacheWrite", "output"].some((field) => (
    peak[field] !== undefined
    && offPeak[field] !== undefined
    && Number(peak[field]) !== Number(offPeak[field])
  ));
}

/**
 * 只保留可公开的峰谷配置：windows / timeZone / weekdaysOnly / holidays。
 * 价目、汇率、备注等字段一律丢弃，路由只把这份元数据发给浏览器。
 */
export function sanitizePricing(pricing) {
  const raw = pricing !== null && typeof pricing === "object" ? pricing : {};
  const peak = raw.peak !== null && typeof raw.peak === "object" ? raw.peak : {};
  const windows = Array.isArray(peak.windows)
    ? peak.windows
      .filter((window) => Array.isArray(window) && window.length >= 2)
      .map((window) => [String(window[0]), String(window[1])])
    : DEFAULT_PEAK.windows.map((window) => [...window]);
  return {
    peak: {
      windows,
      timeZone: typeof peak.timeZone === "string" && peak.timeZone.trim().length > 0
        ? peak.timeZone
        : DEFAULT_PEAK.timeZone,
      weekdaysOnly: peak.weekdaysOnly !== false,
    },
    holidays: Array.isArray(raw.holidays) ? raw.holidays.map(String) : [],
  };
}

/** 北京时间 = UTC+8（无夏令时）；返回小时、分钟、星期（0=周日）与日期键。 */
export function beijingOf(timeMs) {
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

/** 这一次调用落在高峰还是空闲时段。pricing 形状是 { peak:{...}, holidays:[] }。 */
export function peakWindowOf(timeMs, pricing) {
  const { peak, holidays } = sanitizePricing(pricing);
  const moment = beijingOf(Number.isFinite(timeMs) ? timeMs : Date.now());
  if (holidays.includes(moment.dayKey)) return "offPeak";
  if (peak.weekdaysOnly !== false && (moment.weekday === 0 || moment.weekday === 6)) return "offPeak";
  for (const window of peak.windows) {
    const start = minutesOfClock(window?.[0]);
    const end = minutesOfClock(window?.[1]);
    if (start === null || end === null) continue;
    if (moment.minutes >= start && moment.minutes < end) return "peak";
  }
  return "offPeak";
}

/**
 * 缓存命中归因：把「命中率低」翻译成「哪一段变了」。
 *
 * `calls.jsonl` 的每次请求都带 `requestDigest`：每段消息的 role + 长度 + sha1 前 12 位。
 * 相邻两次调用逐段比 hash，第一个不同的下标就是失效起点（0 系统提示词 / 1 历史 /
 * 2 临时工具 / 3 状态 / 4 本轮消息，之后是工具过程消息）。
 *
 * 只有能解释「缓存损失量级」的变化才算归因成功。像「历史只多了 0.1%、缓存却几乎全丢」
 * 这种，尾部追加解释不了缺失，会落进【缓存命中率降低原因未知】并标红——不许静默吞掉。
 *
 * 本文件不依赖 Node / DOM，服务端路由（index.js）和回放脚本共用同一份规则。
 */

/** 标记文案与色调。tone 交给浏览器半边决定颜色：warn=橙、normal=灰、danger=红。 */
export const CACHE_LABELS = {
  "system-prompt": { text: "【系统提示词改变】", short: "系统提示词改变", tone: "warn" },
  archive: { text: "【历史压缩/归档】", short: "历史压缩/归档", tone: "warn" },
  compaction: { text: "【压缩摘要请求】", short: "压缩摘要请求", tone: "warn" },
  "history-append": { text: "【尾部追加量大】", short: "尾部追加量大", tone: "normal" },
  "tail-append": { text: "【尾部追加量大】", short: "尾部追加量大", tone: "normal" },
  "message-history": { text: "【消息历史变化】", short: "消息历史变化", tone: "normal" },
  "cache-expired": { text: "【缓存过期】", short: "缓存过期", tone: "normal" },
  "model-changed": { text: "【模型改变】", short: "模型改变", tone: "warn" },
  "tools-changed": { text: "【常驻工具改变】", short: "常驻工具改变", tone: "normal" },
  manual: { text: "【手动归因】", short: "手动归因", tone: "warn" },
  unknown: { text: "【原因未知，无法解释】", short: "原因未知", tone: "danger" },
};

export const CACHE_LABEL_ORDER = [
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
  "unknown",
];

/** 尾部追加与历史内部变化分开；裁剪/替换/归档等都归入消息历史变化。 */
const TAIL_LABEL_KEYS = new Set(["history-append", "tail-append"]);
const HISTORY_LABEL_KEYS = new Set([
  "archive",
  "history-pruned",
  "history-inserted",
  "history-removed",
  "history-replaced",
]);

export const DEFAULT_CACHE_OPTIONS = {
  /** 低于这个命中率才进入归因。 */
  threshold: 0.95,
  /** 距上次调用超过这么久且无其他解释 → 缓存过期。 */
  expireMs: 3_600_000,
  /** 历史块长度下降超过这个比例 → 归档。 */
  archiveDropRatio: 0.05,
  /** 分界点要真的落在上一次输入末尾：缓存必须几乎覆盖上次全部输入，才算尾部追加。 */
  appendCredibleFloor: 0.98,
};

/** 会写进角色状态块、从而影响模型请求前缀的模型参数。 */
const MODEL_PARAM_KEYS = ["temperature", "topP", "maxTokens", "maxIcp", "thinkingMode", "reasoningEffort", "thinkingEnabled"];

/** 一次调用的命中率；没有输入（不能算命中率）时返回 1，避免被误判成低命中。 */
export function cacheHitRate(event) {
  const input = Math.max(0, Number(event?.inputTokens ?? 0));
  if (!(input > 0)) return 1;
  const cached = Math.max(0, Math.min(input, Number(event?.cachedInputTokens ?? 0)));
  return cached / input;
}

function timeOf(event) {
  const at = typeof event?.at === "string" ? event.at.trim() : "";
  if (at.length > 0) {
    const text = at.includes("T") ? at : at.replace(" ", "T");
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  const time = Number(event?.time ?? 0);
  return Number.isFinite(time) ? time : 0;
}

function segmentText(segment) {
  if (!segment) return "（无）";
  const role = typeof segment.role === "string" && segment.role.length > 0 ? segment.role : "?";
  return `${role} ${Number(segment.length ?? 0)} 字`;
}

/**
 * 相邻两次请求的第一个不同段。
 * kind=changed 表示两边都有这一段但 hash 不同；kind=tail 表示差异落在较短数组的末尾之后，
 * 也就是「只有尾部追加」；两边完全一致时返回 null。
 */
export function firstDigestDiff(before, after) {
  const left = Array.isArray(before) ? before : [];
  const right = Array.isArray(after) ? after : [];
  if (left.length === 0 && right.length === 0) return null;
  const shorter = Math.min(left.length, right.length);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) {
      return { index, kind: "tail", before: a ?? null, after: b ?? null };
    }
    if (a.hash !== b.hash) {
      return { index, kind: index >= shorter ? "tail" : "changed", before: a, after: b };
    }
  }
  return null;
}

function percent(value, digits = 1) {
  if (!Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

function rowOf(event, index, previous, diff, label, detail, reason, normal, labels) {
  const displayLabel = label && TAIL_LABEL_KEYS.has(label)
    ? "tail-append"
    : label && HISTORY_LABEL_KEYS.has(label)
    ? "message-history"
    : label;
  const meta = displayLabel ? (labels?.[displayLabel] ?? { text: `【${displayLabel}】`, short: displayLabel, tone: "warn" }) : null;
  return {
    id: String(event?.id ?? `${index}`),
    index,
    at: String(event?.at ?? ""),
    time: timeOf(event),
    turnId: String(event?.turnId ?? ""),
    round: Number(event?.round ?? 0),
    kind: String(event?.kind ?? ""),
    previousId: String(previous?.id ?? ""),
    previousTurnId: String(previous?.turnId ?? ""),
    previousRound: Number(previous?.round ?? 0),
    input: Math.max(0, Number(event?.inputTokens ?? 0)),
    cached: Math.max(0, Math.min(Number(event?.inputTokens ?? 0), Number(event?.cachedInputTokens ?? 0))),
    hitRate: Math.round(cacheHitRate(event) * 10_000) / 10_000,
    label: displayLabel ?? null,
    text: meta ? meta.text : "",
    short: meta ? meta.short : "",
    tone: meta ? meta.tone : "normal",
    red: displayLabel === "unknown",
    normal: normal === true,
    reason,
    detail,
  };
}

/**
 * 给一整串调用做归因。
 *
 * @param {Array<object>} events calls.jsonl 顺序的调用（必须包含未命中的调用，才能拿到
 *   真正的「上一次请求」；函数只返回低命中的行）。
 * @param {object} [options] 见 DEFAULT_CACHE_OPTIONS。
 * @returns {{ threshold:number, total:number, low:Array<object>, summary:object }}
 */
export function attributeCacheMisses(events, options = {}) {
  const config = { ...DEFAULT_CACHE_OPTIONS, ...(options ?? {}) };
  const labels = { ...CACHE_LABELS, ...(options?.labels && typeof options.labels === "object" ? options.labels : {}) };
  // 直觉层调用不参与角色主意识的缓存归因：它们没有同一套经验文档前缀，
  // 混进相邻对比会把「上一次」换成另一个模型，制造假的红标。
  const list = (Array.isArray(events) ? events : []).filter(
    (event) => event?.lane !== "instinct" && event?.kind !== "instinct",
  );
  // 一个回合内的所有工具续轮共用回合开始时捕获的模型；记录侧如果因 update_runtime
  // 把后几轮写成了新模型，归因时要还原成该回合第一次调用记录的模型/参数。
  const firstEventByTurn = new Map();
  for (const event of list) {
    const turnId = String(event?.turnId ?? "");
    if (turnId.length > 0 && !firstEventByTurn.has(turnId)) firstEventByTurn.set(turnId, event);
  }
  const effectiveModelOf = (event) => {
    if (!event) return { provider: "", model: "", modelParams: null };
    if (event.modelPerRound === true) {
      return {
        provider: String(event.provider ?? ""),
        model: String(event.model ?? ""),
        modelParams: event.modelParams ?? null,
      };
    }
    const first = firstEventByTurn.get(String(event?.turnId ?? "")) ?? event;
    return {
      provider: String(first?.provider ?? event?.provider ?? ""),
      model: String(first?.model ?? event?.model ?? ""),
      modelParams: first?.modelParams ?? event?.modelParams ?? null,
    };
  };
  const low = [];
  const byLabel = { normal: 0 };
  const seenTurns = new Set();
  let previous = null;

  for (let position = 0; position < list.length; position += 1) {
    const event = list[position];
    const index = position + 1;
    const rate = cacheHitRate(event);
    // 压缩摘要同样以真实命中率决定是否进入低命中列表；这里只决定它不参与普通对话的前后对比。
    if (event?.kind === "compaction") {
      if (rate < config.threshold) {
        const reason = "压缩摘要请求复用了当前对话前缀并追加压缩指令；该次低命中单独列出，不作为下一次普通请求的对比基线。";
        const row = rowOf(event, index, previous, null, "compaction", { auxiliary: true }, reason, false, labels);
        low.push(row);
        const key = row.label ?? "normal";
        byLabel[key] = (byLabel[key] ?? 0) + 1;
      }
      continue;
    }
    const turnId = String(event?.turnId ?? "");
    const isTurnFirst = event?.round === 1 || event?.round === undefined || !seenTurns.has(turnId);
    if (turnId.length > 0) seenTurns.add(turnId);

    if (rate >= config.threshold) {
      previous = event;
      continue;
    }

    const currentTime = timeOf(event);
    const previousTime = previous ? timeOf(previous) : 0;
    const gapMs = previous ? Math.max(0, currentTime - previousTime) : Number.POSITIVE_INFINITY;
    const previousInput = Math.max(0, Number(previous?.inputTokens ?? 0));
    const cached = Math.max(0, Math.min(Number(event?.inputTokens ?? 0), Number(event?.cachedInputTokens ?? 0)));
    // 只有尾部/历史追加时，上一次的整段输入理应还在缓存里；低于这个比例说明追加解释不了。
    const appendCredible = previousInput <= 0
      ? true
      : cached >= previousInput * config.appendCredibleFloor;
    const diff = previous ? firstDigestDiff(previous.requestDigest, event.requestDigest) : null;
    const comparable = Boolean(previous)
      && Array.isArray(previous.requestDigest) && previous.requestDigest.length > 0
      && Array.isArray(event.requestDigest) && event.requestDigest.length > 0;
    // 除消息段外，再检查两类会直接让前缀缓存失效的原因：模型/供应商切换、工具定义变化。
    const previousModelMeta = effectiveModelOf(previous);
    const currentModelMeta = effectiveModelOf(event);
    const previousModel = previousModelMeta.model;
    const currentModel = currentModelMeta.model;
    const previousProvider = previousModelMeta.provider;
    const currentProvider = currentModelMeta.provider;
    const modelIdentityChanged = previousModel.length > 0 && currentModel.length > 0
      && (
        previousModel !== currentModel
        || (previousProvider.length > 0 && currentProvider.length > 0 && previousProvider !== currentProvider)
      );
    const previousParams = previousModelMeta.modelParams && typeof previousModelMeta.modelParams === "object"
      ? previousModelMeta.modelParams
      : null;
    const currentParams = currentModelMeta.modelParams && typeof currentModelMeta.modelParams === "object"
      ? currentModelMeta.modelParams
      : null;
    const changedParams = previousParams && currentParams
      ? MODEL_PARAM_KEYS.filter((key) => (previousParams[key] ?? null) !== (currentParams[key] ?? null))
      : [];
    const paramsChanged = changedParams.length > 0;
    const modelChanged = Boolean(previous) && (modelIdentityChanged || paramsChanged);
    const previousToolsHash = typeof previous?.contextDigest?.toolsHash === "string" ? previous.contextDigest.toolsHash : "";
    const currentToolsHash = typeof event?.contextDigest?.toolsHash === "string" ? event.contextDigest.toolsHash : "";
    const toolsChanged = Boolean(previous)
      && previousToolsHash.length > 0 && currentToolsHash.length > 0
      && previousToolsHash !== currentToolsHash;

    let label = null;
    let normal = false;
    let reason = "";
    const detail = {
      previousAt: String(previous?.at ?? ""),
      gapMs: Number.isFinite(gapMs) ? gapMs : null,
      expired: Number.isFinite(gapMs) && gapMs > config.expireMs && cached === 0,
      previousInput,
      cached,
      expectedCached: previousInput,
      appendCredible,
      firstDiff: diff ? diff.index : null,
      diffKind: diff ? diff.kind : null,
      before: diff?.before
        ? { role: String(diff.before.role ?? ""), length: Number(diff.before.length ?? 0), hash: String(diff.before.hash ?? "") }
        : null,
      after: diff?.after
        ? { role: String(diff.after.role ?? ""), length: Number(diff.after.length ?? 0), hash: String(diff.after.hash ?? "") }
        : null,
      beforeSegments: Array.isArray(previous?.requestDigest) ? previous.requestDigest.length : 0,
      afterSegments: Array.isArray(event.requestDigest) ? event.requestDigest.length : 0,
      modelChanged,
      paramsChanged,
      changedParams,
      toolsChanged,
      previousModel: previousModel.length > 0 ? `${previousProvider ? `${previousProvider}/` : ""}${previousModel}` : "",
      currentModel: currentModel.length > 0 ? `${currentProvider ? `${currentProvider}/` : ""}${currentModel}` : "",
    };

    if (!previous) {
      normal = true;
      reason = "当前会话/进程的第一次调用，没有可对比的上一次请求（冷启动首轮）。";
    } else if (modelChanged) {
      label = "model-changed";
      const changes = [];
      if (modelIdentityChanged) {
        changes.push(`模型 ${detail.previousModel} → ${detail.currentModel}`);
      }
      if (paramsChanged) {
        const paramText = changedParams
          .map((key) => `${key}: ${JSON.stringify(previousParams?.[key] ?? null)} → ${JSON.stringify(currentParams?.[key] ?? null)}`)
          .join("，");
        changes.push(`模型参数 ${paramText}`);
      }
      reason = `${changes.join("；")}；模型/供应商或模型参数变化会让缓存前缀不可复用，低命中属正常。`;
    } else if (diff && diff.index === 0) {
      label = "system-prompt";
      reason = `系统提示词内容改变：${segmentText(diff.before)} → ${segmentText(diff.after)}；系统提示词位于请求最前，工具定义和历史消息的缓存前缀全部失效。`;
    } else if (toolsChanged) {
      label = "tools-changed";
      reason = `常驻工具定义发生变化（${previousToolsHash.slice(0, 12)} → ${currentToolsHash.slice(0, 12)}）；常驻工具位于系统提示词之后，系统提示词前缀仍可复用，从变化位置起工具和历史消息的缓存全部失效。`;
    } else if (Number.isFinite(gapMs) && gapMs > config.expireMs && cached === 0) {
      // 过期会让缓存 100% 重算；只要还有部分缓存命中，就说明没有完全过期。
      // 系统提示词等变化即使同时存在，也无法解释 0 命中——0 命中由过期唯一解释。
      label = "cache-expired";
      reason = `距上次调用 ${(gapMs / 60_000).toFixed(1)} 分钟（超过 ${Math.round(config.expireMs / 60_000)} 分钟），且本次缓存命中为 0（100% 重算）；判定为缓存过期。`;
    } else if (!comparable) {
      // 没有 digest 就无从归因；首轮/重启首轮属于已知的正常低命中，不标红。
      if (isTurnFirst) {
        normal = true;
        reason = "这次请求没有 requestDigest（或上一次没有），又落在回合首轮，按冷启动首轮处理。";
      } else {
        label = "unknown";
        reason = "本次或上一次调用缺少 requestDigest，无法逐段比对失效起点。";
      }
    } else if (diff && diff.index === 1) {
      const beforeLength = Number(diff.before?.length ?? 0);
      const afterLength = Number(diff.after?.length ?? 0);
      const ratio = beforeLength > 0 ? (afterLength - beforeLength) / beforeLength : 0;
      detail.historyDelta = Math.round(ratio * 10_000) / 10_000;
      if (ratio < -config.archiveDropRatio) {
        label = "archive";
        reason = `历史消息被压缩/归档：长度从 ${beforeLength} 字降到 ${afterLength} 字（下降 ${percent(-ratio)}），从压缩处起缓存前缀失效。`;
      } else if (ratio > 0 && appendCredible) {
        label = "history-append";
        reason = `历史消息尾部追加了新内容：长度从 ${beforeLength} 字升到 ${afterLength} 字（增加 ${percent(ratio, 2)}）；缓存覆盖了上次输入的 ${percent(Math.min(1, previousInput > 0 ? cached / previousInput : 1))}（${cached}/${previousInput}），分界点在上次输入末尾，符合尾部追加特征。`;
      } else if (ratio > 0 && !appendCredible) {
        label = "unknown";
        reason = `第 1 段（历史）只上升 ${percent(ratio, 2)}（${beforeLength} → ${afterLength} 字），但缓存只命中上次输入的 ${percent(previousInput > 0 ? cached / previousInput : 0)}（${cached}/${previousInput}）；追加解释不了这么大的缺失。`;
      } else {
        label = "unknown";
        reason = `第 1 段（历史）hash 变化，长度 ${beforeLength} → ${afterLength} 字（变化 ${percent(ratio, 2)}），既不是上升追加，也没达到归档的 5% 下降。`;
      }
    } else if (diff && diff.kind === "tail" && appendCredible) {
      label = "tail-append";
      reason = `历史消息在尾部追加了新内容（前 ${diff.index} 段未变化）；缓存覆盖了上次输入的 ${percent(Math.min(1, previousInput > 0 ? cached / previousInput : 1))}（${cached}/${previousInput}），分界点在上次输入末尾，从追加位置之后需要重算。`;
    } else if (diff) {
      label = "unknown";
      reason = diff.kind === "tail"
        ? `只有尾部段变化（第 ${diff.index} 段起），但缓存只命中上次输入的 ${percent(previousInput > 0 ? cached / previousInput : 0)}（${cached}/${previousInput}），尾部追加解释不了这么大的缺失。`
        : `失效起点在第 ${diff.index} 段（${segmentText(diff.after)}），既不是系统提示词也不是历史块，现有规则无法归因。`;
    } else {
      reason = "相邻两次的 requestDigest 完全相同，但命中率仍低于阈值；没有段变化可以解释这次缓存缺失。";
      // 先不判未知：交给下面的「>1 小时 → 缓存过期 / 首轮 → 正常」兜底。
    }

    if (label === null && !normal) {
      if (gapMs > config.expireMs && cached === 0) {
        label = "cache-expired";
        reason = `距上次调用 ${(gapMs / 60_000).toFixed(1)} 分钟（> 60 分钟），且没有可归因的段变化，判定为缓存过期。`;
      } else if (isTurnFirst) {
        // 真正的冷启动首轮：没有 digest 变化可看，也不算异常。
        normal = true;
        reason = reason || "回合首轮；没有可归因的段变化，按正常低命中处理。";
      } else {
        label = "unknown";
        const gapText = gapMs > config.expireMs
          ? `距上次调用 ${(gapMs / 60_000).toFixed(1)} 分钟（超过阈值）但本次仍有 ${cached} 缓存命中，说明缓存没有完全过期`
          : `距上次调用只有 ${(gapMs / 60_000).toFixed(1)} 分钟（≤ 60）`;
        reason = `${reason || "没有可归因的段变化"}；${gapText}，也不是回合首轮。`;
      }
    }

    const row = rowOf(event, index, previous, diff, label, detail, reason, normal, labels);
    low.push(row);
    const key = row.label ?? "normal";
    byLabel[key] = (byLabel[key] ?? 0) + 1;
    previous = event;
  }

  const unknown = low.filter((row) => row.red).length;
  return {
    threshold: config.threshold,
    total: list.length,
    low,
    summary: {
      low: low.length,
      attributed: low.length - unknown - (byLabel.normal ?? 0),
      normal: byLabel.normal ?? 0,
      unknown,
      red: unknown,
      byLabel,
    },
  };
}

/**
 * 人工/模型复核结论覆盖：按调用 id 覆盖某条低命中的文案、标签、色调与理由。
 * overrides 形如 { "<call id>": { label, text, short, tone, reason, by, at } }；
 * 不传或为空时原样返回。覆盖后重算 summary，供面板动态分组。
 */
export function applyAttributionOverrides(result, overrides) {
  if (!result || typeof result !== "object" || !Array.isArray(result.low)) return result;
  const map = overrides && typeof overrides === "object" ? overrides : {};
  for (const row of result.low) {
    const override = map[String(row.id)];
    if (!override || typeof override !== "object") continue;
    const oldLabel = row.label;
    const hasLabel = Object.prototype.hasOwnProperty.call(override, "label");
    const label = hasLabel ? override.label : row.label;
    const tone = override.tone === "normal" || override.tone === "warn" || override.tone === "danger"
      ? override.tone
      : (label === null ? "normal" : (hasLabel && label !== oldLabel ? "warn" : row.tone));
    row.label = label;
    row.normal = label === null && (override.normal === true || row.normal === true);
    row.tone = tone;
    row.red = tone === "danger";
    if (label === null) {
      row.text = "";
      row.short = "";
    } else {
      if (typeof override.text === "string" && override.text.length > 0) row.text = override.text;
      else if (label !== oldLabel || !row.text) row.text = `【${String(label)}】`;
      if (typeof override.short === "string" && override.short.length > 0) row.short = override.short;
      else if (label !== oldLabel || !row.short) row.short = String(label);
    }
    if (typeof override.reason === "string") row.reason = override.reason;
    if (typeof override.by === "string") row.overrideBy = override.by;
    if (typeof override.at === "string") row.overrideAt = override.at;
    row.override = true;
  }
  const byLabel = { normal: 0 };
  let red = 0;
  let normal = 0;
  for (const row of result.low) {
    const key = row.label === null || row.label === undefined ? (row.normal ? "normal" : "unknown") : String(row.label);
    byLabel[key] = (byLabel[key] ?? 0) + 1;
    if (row.red) red += 1;
    if (row.normal) normal += 1;
  }
  result.summary = {
    low: result.low.length,
    attributed: result.low.length - red - normal,
    normal,
    unknown: red,
    red,
    byLabel,
  };
  return result;
}

/** 把一行归因压成一句人话（回放脚本与回执共用）。 */
export function describeCacheRow(row) {
  const rate = `${(Number(row?.hitRate ?? 0) * 100).toFixed(1)}%`;
  const label = row?.text || (row?.normal ? "（正常低命中，不标记）" : CACHE_LABELS.unknown.text);
  return `${row?.at ?? ""} 命中 ${rate} → ${label}`;
}

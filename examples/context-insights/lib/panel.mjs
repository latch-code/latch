// src/format.ts
var sources = [
  ["instructions", "instructions"],
  ["skills", "skills", "skills"],
  ["toolSchemas", "toolSchemas", "tools"],
  ["user", "user", "userMessages"],
  ["assistant", "assistant", "assistantMessages"],
  ["toolResults", "toolResults", "toolResults"]
];
var seriesKeys = ["guide", "toolSchemas", "conversation", "toolResults"];
var sum = (values) => values.reduce((total, value) => total + value, 0);
function formatters(locale) {
  const number = new Intl.NumberFormat(locale);
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 4 });
  const partPercent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const signed = new Intl.NumberFormat(locale, { signDisplay: "exceptZero" });
  const date = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  return {
    number: (value) => number.format(value),
    decimal: (value) => decimal.format(value),
    percent: (value) => {
      const distanceFromFull = Math.abs(value - 1) * 100;
      return distanceFromFull > 0 && distanceFromFull < 0.1 ? new Intl.NumberFormat(locale, {
        style: "percent",
        maximumFractionDigits: Math.max(2, Math.ceil(-Math.log10(distanceFromFull)))
      }).format(value) : percent.format(value);
    },
    partPercent: (ratio) => {
      if (ratio > 0 && ratio < 1e-3) return `<${partPercent.format(1e-3)}`;
      if (ratio > 0.999 && ratio < 1) return `>${partPercent.format(0.999)}`;
      return partPercent.format(ratio);
    },
    exactBytes: (value) => `${number.format(value)} B`,
    signedBytes: (value) => `${signed.format(value)} B`,
    signedTokens: (value) => `${signed.format(value)} ${Math.abs(value) === 1 ? "token" : "tokens"}`,
    time: (at) => {
      const time = Date.parse(at);
      return Number.isFinite(time) ? date.format(time) : "";
    },
    bytes: (n) => {
      if (n < 1e3) return `${number.format(n)} B`;
      if (n < 1e6) return `${decimal.format(n / 1e3)} kB`;
      return `${decimal.format(n / 1e6)} MB`;
    },
    tokens: (n) => `${number.format(n)} ${n === 1 ? "token" : "tokens"}`,
    chartTokens: (n) => {
      if (n < 1e3) return number.format(n);
      if (n < 1e6) return `${decimal.format(n / 1e3)}k`;
      return `${decimal.format(n / 1e6)}M`;
    },
    duration: (ms) => {
      if (ms < 1e3) return `${number.format(ms)} ms`;
      if (ms < 6e4) return `${decimal.format(ms / 1e3)} s`;
      const seconds = Math.floor(ms / 1e3);
      if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
    },
    cost: (amount, currency) => {
      try {
        return new Intl.NumberFormat(locale, {
          style: "currency",
          currency,
          minimumFractionDigits: amount > 0 && amount < 0.01 ? 4 : 2,
          maximumFractionDigits: amount > 0 && amount < 0.01 ? 4 : 2
        }).format(amount);
      } catch {
        return `${decimal.format(amount)} ${currency}`;
      }
    }
  };
}
function windowReading(fmt, used, size) {
  return size !== void 0 && size > 0 ? `${fmt.number(used)} / ${fmt.tokens(size)}` : fmt.tokens(used);
}
function sourceLabel(t, source) {
  return source === "claude-sdk" ? t.claude : t.fromHarness;
}
function tokenSourceLabel(t, source) {
  if (source === "gateway") return t.fromGateway;
  if (source === "standard") return t.fromModelService;
  return t.fromHarness;
}
var usedCategoryOrder = [
  "system_prompt",
  "system_tools",
  "mcp_tools",
  "messages",
  "mcp_instructions",
  "custom_agents",
  "memory_files",
  "skills",
  "used"
];
var chartColors = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"];
var partColor = ({ series }) => series === void 0 ? "var(--faint)" : chartColors[series] ?? "var(--faint)";
var sumParts = (parts) => sum(parts.map((part) => part.tokens));
function categoryParts(categories, t) {
  const totals = /* @__PURE__ */ new Map();
  for (const { kind, id, tokens } of categories) {
    const key = id ?? kind;
    const label = t.categories[id] ?? t[kind === "used" ? "usedOther" : kind];
    totals.set(key, { label, tokens: (totals.get(key)?.tokens ?? 0) + tokens, series: usedCategoryOrder.indexOf(key) });
  }
  return [...totals.values()].toSorted((a, b) => a.series - b.series);
}
function requestColumn(step, title) {
  const { sequence, bytes } = step;
  return {
    key: String(sequence),
    label: String(sequence),
    title,
    values: [bytes.instructions + bytes.skills, bytes.toolSchemas, bytes.user + bytes.assistant, bytes.toolResults]
  };
}
function tokenShareParts(tokens, t) {
  const cacheRead = Math.min(tokens.inputTokens, Math.max(0, tokens.cacheReadTokens ?? 0));
  const cacheWrite = Math.min(Math.max(0, tokens.inputTokens - cacheRead), Math.max(0, tokens.cacheWriteTokens ?? 0));
  const uncachedInput = Math.max(0, tokens.inputTokens - cacheRead - cacheWrite);
  const reasoning = Math.min(tokens.outputTokens, Math.max(0, tokens.reasoningTokens ?? 0));
  const directOutput = Math.max(0, tokens.outputTokens - reasoning);
  const hasCache = tokens.cacheReadTokens !== void 0 || tokens.cacheWriteTokens !== void 0;
  const parts = [];
  if (hasCache) {
    parts.push({ key: "cacheRead", label: t.cacheRead, name: t.cacheRead, value: cacheRead, series: 0 });
    if (cacheWrite > 0) parts.push({ key: "cacheWrite", label: t.cacheWrite, name: t.cacheWrite, value: cacheWrite, series: 1 });
    parts.push({ key: "uncachedInput", label: t.uncachedInput, name: t.uncachedInput, value: uncachedInput, series: 3 });
  } else {
    parts.push({ key: "input", label: t.input, name: t.input, value: tokens.inputTokens, series: 3 });
  }
  parts.push({ key: "output", label: t.output, name: t.output, value: directOutput, series: 2 });
  if (reasoning > 0) parts.push({ key: "reasoning", label: t.reasoning, name: t.reasoning, value: reasoning, series: "rest" });
  return parts.filter((part) => part.value > 0);
}
function timingShareParts(timing, t) {
  const toolMs = Math.min(timing.activeMs, Math.max(0, timing.toolMs ?? 0));
  const remainingActive = Math.max(0, timing.activeMs - toolMs);
  const reasoningMs = Math.min(remainingActive, Math.max(0, timing.reasoningMs ?? 0));
  const modelMs = Math.max(0, remainingActive - reasoningMs);
  const waitMs = Math.max(0, timing.waitMs ?? 0);
  const parts = [];
  if (modelMs > 0) parts.push({ key: "model", label: t.modelTime, name: t.modelTime, value: modelMs, series: 0 });
  if (reasoningMs > 0) parts.push({ key: "reasoning", label: t.reasoningTime, name: t.reasoningTime, value: reasoningMs, series: 1 });
  if (toolMs > 0) parts.push({ key: "tool", label: t.toolExecTime, name: t.toolExecTime, value: toolMs, series: 3 });
  if (waitMs > 0) parts.push({ key: "wait", label: t.approvalWaitTime, name: t.approvalWaitTime, value: waitMs, series: "rest" });
  return parts;
}
function stepColumns(steps, mode, titleFor) {
  return steps.map((step) => {
    const used = step.used ?? step.usage?.inputTokens ?? 0;
    if (mode === "total") {
      const cached = step.usage?.cacheReadTokens !== void 0 ? Math.min(used, Math.max(0, step.usage.cacheReadTokens)) : 0;
      const rest = Math.max(0, used - cached);
      return {
        key: String(step.sequence),
        label: String(step.sequence),
        title: titleFor(step),
        values: cached > 0 ? [cached, rest] : [used]
      };
    }
    const delta = step.delta ?? 0;
    return {
      key: String(step.sequence),
      label: String(step.sequence),
      title: titleFor(step),
      values: [Math.max(0, delta), Math.max(0, -delta)]
    };
  });
}
var ANATOMY_SERIES_MAP = {
  toolOutputs: 0,
  toolSchemas: 1,
  reasoning: 1,
  assistant: 3,
  userAndRefs: 2,
  instructionsAndSkills: -1
};
function anatomyColor(catId) {
  const idx = ANATOMY_SERIES_MAP[catId];
  return idx >= 0 ? chartColors[idx] ?? "var(--faint)" : "var(--faint)";
}
function layoutTreemapRects(blocks, x = 0, y = 0, w = 100, h = 100) {
  if (blocks.length === 0 || w <= 0 || h <= 0) return [];
  if (blocks.length === 1) return [{ block: blocks[0], x, y, w, h }];
  const total = blocks.reduce((acc2, b) => acc2 + b.bytes, 0);
  if (total <= 0) return [];
  const half = total / 2;
  let acc = 0;
  let splitIdx = 1;
  let bestDiff = Infinity;
  for (let i = 0; i < blocks.length - 1; i++) {
    acc += blocks[i].bytes;
    const diff = Math.abs(acc - half);
    if (diff <= bestDiff) {
      bestDiff = diff;
      splitIdx = i + 1;
    } else {
      break;
    }
  }
  const left = blocks.slice(0, splitIdx);
  const right = blocks.slice(splitIdx);
  const leftSum = left.reduce((s, b) => s + b.bytes, 0);
  const ratio = Math.min(0.92, Math.max(0.08, leftSum / total));
  if (w >= h * 1.08) {
    const leftW = w * ratio;
    return [
      ...layoutTreemapRects(left, x, y, leftW, h),
      ...layoutTreemapRects(right, x + leftW, y, w - leftW, h)
    ];
  }
  const topH = h * ratio;
  return [
    ...layoutTreemapRects(left, x, y, w, topH),
    ...layoutTreemapRects(right, x, y + topH, w, h - topH)
  ];
}

// src/activity.ts
function seriesFill(series) {
  return typeof series === "number" ? chartColors[series] ?? "var(--faint)" : "var(--faint)";
}
function donutRing(env, label, centerValue, centerSub, parts, formatVal) {
  const { h, fmt } = env;
  const total = sum(parts.map((p) => p.value));
  if (total <= 0) return null;
  const size = 92;
  const stroke = 8;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const gap = parts.length > 1 ? 1.5 : 0;
  let offset = 0;
  return h(
    "div",
    { className: "context-donut-layout" },
    h(
      "div",
      { className: "context-donut-box" },
      h(
        "svg",
        { viewBox: `0 0 ${size} ${size}`, width: size, height: size, role: "img", "aria-label": label },
        h("circle", { cx: size / 2, cy: size / 2, r: radius, fill: "none", stroke: "var(--track)", strokeWidth: stroke }),
        parts.map((part) => {
          const rawLen = part.value / total * circumference;
          const visibleLen = Math.max(0.5, rawLen - gap);
          const currentOffset = offset;
          offset += rawLen;
          return h("circle", {
            key: part.key,
            cx: size / 2,
            cy: size / 2,
            r: radius,
            fill: "none",
            stroke: seriesFill(part.series),
            strokeWidth: stroke,
            strokeDasharray: `${visibleLen} ${circumference}`,
            strokeDashoffset: -currentOffset,
            transform: `rotate(-90 ${size / 2} ${size / 2})`
          });
        })
      ),
      h(
        "div",
        { className: "context-donut-center", "aria-hidden": true },
        h("strong", null, centerValue),
        h("span", null, centerSub)
      )
    ),
    h(
      "ul",
      { className: "context-donut-legend" },
      parts.map(
        (part) => h(
          "li",
          { key: part.key },
          h(
            "span",
            { className: "context-donut-legend-name" },
            h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: seriesFill(part.series) } }),
            h("span", null, part.label)
          ),
          h(
            "span",
            { className: "context-donut-legend-vals" },
            h("span", null, formatVal(part.value)),
            h("span", { className: "context-donut-legend-pct" }, fmt.partPercent(part.value / total))
          )
        )
      )
    )
  );
}
function phaseSliceColor(kind) {
  switch (kind) {
    case "model":
      return chartColors[0];
    case "reasoning":
      return chartColors[1];
    case "tool":
      return chartColors[3];
    case "failed":
      return "var(--red)";
    case "wait":
      return "var(--faint)";
  }
}
function phaseKindLabel(t, kind) {
  switch (kind) {
    case "model":
      return t.modelTime;
    case "reasoning":
      return t.reasoningTime;
    case "tool":
      return t.toolExecTime;
    case "failed":
      return t.failedToolTime;
    case "wait":
      return t.approvalWaitTime;
  }
}
function phaseRibbon(env, slices, totalMs, revealTool) {
  if (!slices || slices.length < 2) return null;
  const { h, t, fmt, counted } = env;
  return h(
    "div",
    { className: "context-phase-ribbon-wrap" },
    h(
      "div",
      { className: "context-phase-ribbon", role: "group", "aria-label": t.phaseRibbonLabel },
      slices.map((slice, idx) => {
        const showDuration = slice.kind === "model" || slice.kind === "reasoning" || slice.durationMs >= 1e3;
        const title = [
          slice.label ?? phaseKindLabel(t, slice.kind),
          ...showDuration ? [fmt.duration(slice.durationMs)] : [],
          ...slice.turn ? [counted("turn", slice.turn.number)] : []
        ].join(" · ");
        const style = { width: `${Math.max(0.8, slice.share * 100)}%`, background: phaseSliceColor(slice.kind) };
        return slice.toolRef && revealTool ? h("button", {
          key: idx,
          type: "button",
          className: "context-phase-slice context-phase-slice-btn",
          style,
          title,
          "aria-label": title,
          onClick: () => revealTool(slice.toolRef)
        }) : h("span", { key: idx, className: "context-phase-slice", style, title });
      })
    ),
    h(
      "div",
      { className: "context-phase-ticks", "aria-hidden": true },
      h("span", null, t.phaseStart),
      h("span", null, t.phaseRibbonLabel),
      h("span", null, fmt.duration(totalMs))
    )
  );
}
function diagnosticsSection(env, diagnostics, revealTurn, revealTool, revealFile) {
  if (!diagnostics) return null;
  const { h, t, fmt, fragment, counted } = env;
  const { acquisition, execution, hygiene } = diagnostics;
  const hasAcq = acquisition.readCalls > 0 || acquisition.writeCalls > 0 || acquisition.searchCalls > 0;
  const hasExec = execution.settledCalls > 0 || execution.slowCalls > 0;
  const hasHyg = hygiene.activeBytes > 0 || hygiene.largestSpikeSeq !== void 0;
  if (!hasAcq && !hasExec && !hasHyg) return null;
  const touchLabel = acquisition.filesRead > 0 || acquisition.filesModified > 0 ? t.filesTouchSummary(fmt.number(acquisition.filesRead), fmt.number(acquisition.filesModified)) : t.opsTouchSummary(fmt.number(acquisition.readCalls), fmt.number(acquisition.writeCalls));
  const effectiveRatio = hygiene.activeBytes > 0 ? Math.max(0, (hygiene.activeBytes - hygiene.noiseBytes) / hygiene.activeBytes) : void 0;
  const largestOutputNode = hygiene.largestToolBytes > 0 ? (() => {
    const text = [
      t.largestSingleOutput(fmt.bytes(hygiene.largestToolBytes)),
      ...hygiene.largestToolLines ? [counted("lineCount", hygiene.largestToolLines)] : []
    ].join(" · ");
    return hygiene.largestToolRef && revealTool ? h("button", { type: "button", className: "context-inline-jump", onClick: () => revealTool(hygiene.largestToolRef) }, text) : h("span", { className: "context-badge" }, text);
  })() : null;
  return h(
    "section",
    { className: "context-diagnostics context-span-full" },
    h(
      "header",
      { className: "context-heading" },
      h("h3", null, t.diagnosticsTitle),
      hygiene.activeFromTurn !== void 0 && h("span", { className: "context-badge" }, counted("activeSinceTurn", hygiene.activeFromTurn))
    ),
    h(
      "div",
      { className: "context-diag-list" },
      hasAcq && h(
        "div",
        { className: "context-diag-row" },
        h(
          "div",
          { className: "context-diag-head" },
          h("span", { className: "context-diag-title" }, t.diagAcquisition),
          h(
            "span",
            { className: "context-diag-fact" },
            [touchLabel, ...acquisition.searchCalls > 0 ? [counted("searchCount", acquisition.searchCalls)] : []].join(" · ")
          )
        ),
        h(
          "div",
          { className: "context-diag-signals" },
          acquisition.redundantReads > 0 ? h(
            fragment,
            null,
            h("span", { className: "context-badge context-badge-warn" }, counted("redundantReadsCount", acquisition.redundantReads)),
            acquisition.repeatedFiles.slice(0, 2).map((rep, idx) => {
              const jump = rep.fileRef && revealFile ? () => revealFile(rep.fileRef) : rep.toolRef && revealTool ? () => revealTool(rep.toolRef) : void 0;
              const text = `${rep.path} ×${fmt.number(rep.reads)}`;
              const key = rep.fileRef ?? `${rep.path}-${idx}`;
              return jump ? h("button", { key, type: "button", className: "context-inline-jump", onClick: jump }, text) : h("span", { key, className: "context-code-tag" }, text);
            })
          ) : acquisition.readCalls > 0 && h("span", { className: "context-badge context-badge-ok" }, t.zeroRedundant),
          acquisition.failedLookups > 0 && (acquisition.failedLookupRef && revealTool ? h(
            "button",
            {
              type: "button",
              className: "context-inline-jump context-inline-jump-err",
              onClick: () => revealTool(acquisition.failedLookupRef)
            },
            counted("failedLookupsCount", acquisition.failedLookups)
          ) : h("span", { className: "context-badge context-badge-err" }, counted("failedLookupsCount", acquisition.failedLookups)))
        )
      ),
      hasExec && h(
        "div",
        { className: "context-diag-row" },
        h(
          "div",
          { className: "context-diag-head" },
          h("span", { className: "context-diag-title" }, t.diagExecution),
          execution.settledCalls > 0 && h(
            "span",
            { className: "context-diag-fact" },
            t.firstTryRate(
              fmt.partPercent(execution.succeededCalls / execution.settledCalls),
              fmt.number(execution.succeededCalls),
              fmt.number(execution.settledCalls)
            )
          )
        ),
        h(
          "div",
          { className: "context-diag-signals" },
          execution.unresolvedFailure ? execution.unresolvedRef && revealTool ? h(
            "button",
            {
              type: "button",
              className: "context-inline-jump context-inline-jump-err",
              onClick: () => revealTool(execution.unresolvedRef)
            },
            t.unresolvedFail
          ) : h("span", { className: "context-badge context-badge-err" }, t.unresolvedFail) : execution.maxFailureStreak >= 2 ? execution.streakRef && revealTool ? h(
            "button",
            {
              type: "button",
              className: "context-inline-jump context-inline-jump-warn",
              onClick: () => revealTool(execution.streakRef)
            },
            counted("failStreak", execution.maxFailureStreak)
          ) : h("span", { className: "context-badge context-badge-warn" }, counted("failStreak", execution.maxFailureStreak)) : execution.failedCalls > 0 && execution.recoveredStreaks > 0 ? h(
            fragment,
            null,
            h("span", { className: "context-badge" }, counted("selfHealed", execution.failedCalls)),
            execution.streakRef && revealTool && h(
              "button",
              { type: "button", className: "context-inline-jump", onClick: () => revealTool(execution.streakRef) },
              t.jumpFailure
            )
          ) : execution.settledCalls > 0 && h("span", { className: "context-badge context-badge-ok" }, t.allFirstTry),
          execution.slowCalls > 0 && (execution.slowestRef && revealTool ? h(
            "button",
            { type: "button", className: "context-inline-jump", onClick: () => revealTool(execution.slowestRef) },
            t.slowSummary(fmt.number(execution.slowCalls), fmt.duration(execution.longestCallMs))
          ) : h(
            "span",
            { className: "context-badge" },
            t.slowSummary(fmt.number(execution.slowCalls), fmt.duration(execution.longestCallMs))
          ))
        )
      ),
      hasHyg && h(
        "div",
        { className: "context-diag-row" },
        h(
          "div",
          { className: "context-diag-head" },
          h("span", { className: "context-diag-title" }, t.diagHygiene),
          effectiveRatio !== void 0 && h("span", { className: "context-diag-fact" }, t.effectivePayloadRate(fmt.partPercent(effectiveRatio)))
        ),
        h(
          "div",
          { className: "context-diag-signals" },
          hygiene.activeBytes > 0 && (hygiene.noiseBytes > 0 ? h("span", { className: "context-badge context-badge-warn" }, t.noisePayload(fmt.bytes(hygiene.noiseBytes))) : h("span", { className: "context-badge context-badge-ok" }, t.cleanPayload)),
          largestOutputNode,
          hygiene.reasoningOutputRatio !== void 0 && hygiene.reasoningOutputRatio > 0 && h("span", { className: "context-badge" }, t.thinkingShare(fmt.partPercent(hygiene.reasoningOutputRatio))),
          hygiene.largestSpikeTurn && hygiene.largestSpikeTokens !== void 0 && revealTurn && h(
            "button",
            {
              type: "button",
              className: "context-inline-jump",
              onClick: () => revealTurn(hygiene.largestSpikeTurn.ref)
            },
            `${counted("turnShort", hygiene.largestSpikeTurn.number)} +${fmt.chartTokens(hygiene.largestSpikeTokens)}`
          )
        )
      )
    )
  );
}
function anatomyCatName(t, id) {
  switch (id) {
    case "toolOutputs":
      return t.catToolOutputs;
    case "toolSchemas":
      return t.catToolSchemas;
    case "reasoning":
      return t.catReasoning;
    case "assistant":
      return t.catAssistant;
    case "userAndRefs":
      return t.catUserAndRefs;
    case "instructionsAndSkills":
      return t.catInstructions;
  }
}
function anatomyItemLabel(env, item, catId) {
  const { t, counted } = env;
  if (item.id.startsWith("brief-")) return t.entryAgentBrief;
  if (item.id === "std-instr") return t.entryInstructions;
  if (item.id === "std-skills") return t.entrySkills;
  if (item.id === "std-schemas") {
    const n = Number.parseInt(item.label, 10);
    return Number.isFinite(n) && n > 0 ? counted("entrySchemas", n) : t.catToolSchemas;
  }
  if (catId === "userAndRefs" && item.label.startsWith("#")) {
    const rest = item.label.slice(1);
    const dot = rest.indexOf(" · ");
    const num = Number.parseInt(dot >= 0 ? rest.slice(0, dot) : rest, 10);
    if (Number.isFinite(num)) return `${counted("turn", num)}${dot >= 0 ? rest.slice(dot) : ""}`;
  }
  if ((catId === "reasoning" || catId === "assistant") && item.label.startsWith("#")) {
    const parts = item.label.split(" · ");
    const tNum = Number.parseInt(parts[0].slice(1), 10);
    const kindWord = catId === "reasoning" ? t.catReasoning : t.catAssistant;
    if (Number.isFinite(tNum)) return `${counted("turn", tNum)} · ${kindWord}`;
  }
  return item.label;
}
function buildAnatomyBlocks(env, anatomy) {
  const { t, counted } = env;
  const candidates = [];
  for (const cat of anatomy.categories) {
    let entrySum = 0;
    const topSlice = cat.entries.slice(0, 4);
    for (const entry of topSlice) {
      entrySum += entry.bytes;
      candidates.push({
        id: `${cat.id}:${entry.id}`,
        catId: cat.id,
        label: anatomyItemLabel(env, entry, cat.id),
        bytes: entry.bytes,
        ...entry.lines !== void 0 ? { lines: entry.lines } : {},
        ...entry.status ? { status: entry.status } : {},
        ...entry.turn ? { turn: entry.turn } : {},
        ...entry.toolRef ? { toolRef: entry.toolRef } : {},
        ...entry.fileRef ? { fileRef: entry.fileRef } : {}
      });
    }
    const restBytes = cat.bytes - entrySum;
    const restItems = Math.max(1, cat.items - topSlice.length);
    if (restBytes > 0) {
      candidates.push({
        id: `${cat.id}:rest`,
        catId: cat.id,
        label: topSlice.length > 0 ? `${anatomyCatName(t, cat.id)} · ${counted("otherEntries", restItems)}` : anatomyCatName(t, cat.id),
        bytes: restBytes
      });
    }
  }
  const sorted = candidates.sort((a, b) => b.bytes - a.bytes);
  if (sorted.length <= 12) return sorted;
  const head = sorted.slice(0, 11);
  const tail = sorted.slice(11);
  const tailBytes = sum(tail.map((item) => item.bytes));
  if (tailBytes > 0) {
    head.push({
      id: "__other__",
      catId: tail[0].catId,
      label: counted("otherEntries", tail.length),
      bytes: tailBytes
    });
  }
  return head;
}
function anatomySection(env, anatomy, revealTurn, revealTool, revealFile, state) {
  if (!anatomy || anatomy.totalBytes <= 0 || anatomy.categories.length === 0) return null;
  const { h, t, fmt, fragment, counted } = env;
  const { viewMode, setViewMode, selectedId, setSelectedId, openCatId, setOpenCatId } = state;
  const blocks = buildAnatomyBlocks(env, anatomy);
  const rects = layoutTreemapRects(blocks);
  const activeBlock = blocks.find((b) => b.id === selectedId) ?? blocks[0];
  const effectiveOpenCat = openCatId === null ? null : openCatId && anatomy.categories.some((c) => c.id === openCatId) ? openCatId : anatomy.categories[0].id;
  return h(
    "section",
    { className: "context-anatomy context-span-full" },
    h(
      "header",
      { className: "context-heading" },
      h(
        "div",
        { className: "context-title-row" },
        h("h3", null, t.anatomyTitle),
        h("span", null, fmt.bytes(anatomy.totalBytes))
      ),
      h(
        "div",
        { className: "context-mode-switch", role: "group", "aria-label": t.anatomyTitle },
        ["treemap", "tree"].map(
          (option) => h(
            "button",
            {
              key: option,
              type: "button",
              className: "context-pill",
              "aria-pressed": viewMode === option,
              onClick: () => setViewMode(option)
            },
            option === "treemap" ? t.viewTreemap : t.viewTree
          )
        )
      )
    ),
    h(
      "p",
      { className: "context-anatomy-caption" },
      [t.anatomyBasis, ...anatomy.activeFromTurn !== void 0 ? [counted("activeSinceTurn", anatomy.activeFromTurn)] : []].join(" · ")
    ),
    viewMode === "treemap" ? h(
      fragment,
      null,
      h(
        "div",
        { className: "context-treemap-stage", role: "group", "aria-label": t.viewTreemap },
        rects.map(({ block, x, y, w, h: cellH }) => {
          const isSelected = activeBlock?.id === block.id;
          const color = anatomyColor(block.catId);
          const shareText = fmt.partPercent(block.bytes / anatomy.totalBytes);
          const showTitle = w >= 18 && cellH >= 18;
          const showMeta = w >= 24 && cellH >= 28;
          return h(
            "button",
            {
              key: block.id,
              type: "button",
              className: "context-treemap-cell",
              "data-status": block.status,
              "aria-pressed": isSelected,
              title: `${anatomyCatName(t, block.catId)} · ${block.label} · ${fmt.bytes(block.bytes)} (${shareText})`,
              style: { left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${cellH}%`, "--treemap-hue": color },
              onClick: () => setSelectedId(block.id)
            },
            showTitle && h("span", { className: "context-treemap-title" }, block.label),
            showMeta && h("span", { className: "context-treemap-size" }, `${fmt.bytes(block.bytes)} · ${shareText}`)
          );
        })
      ),
      h(
        "ul",
        { className: "context-anatomy-legend" },
        anatomy.categories.map(
          (cat) => h(
            "li",
            { key: cat.id },
            h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: anatomyColor(cat.id) } }),
            h("span", null, anatomyCatName(t, cat.id)),
            h("span", { className: "context-anatomy-legend-pct" }, fmt.partPercent(cat.bytes / anatomy.totalBytes))
          )
        )
      ),
      activeBlock && h(
        "div",
        { className: "context-treemap-inspector" },
        h(
          "div",
          { className: "context-treemap-inspector-head" },
          h(
            "span",
            { className: "context-title-row" },
            h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: anatomyColor(activeBlock.catId) } }),
            h("strong", null, activeBlock.label),
            activeBlock.status === "failed" && h("span", { className: "context-badge context-badge-err" }, t.statusFailed),
            activeBlock.status === "redundant" && h("span", { className: "context-badge context-badge-warn" }, t.statusRedundant)
          ),
          h(
            "span",
            { className: "context-activity-meta" },
            [
              anatomyCatName(t, activeBlock.catId),
              fmt.bytes(activeBlock.bytes),
              ...activeBlock.lines !== void 0 ? [counted("lineCount", activeBlock.lines)] : [],
              fmt.partPercent(activeBlock.bytes / anatomy.totalBytes)
            ].join(" · ")
          )
        ),
        (activeBlock.toolRef && revealTool || activeBlock.turn && revealTurn || activeBlock.fileRef && revealFile) && h(
          "div",
          { className: "context-tool-jumps" },
          activeBlock.toolRef && revealTool ? h(
            "button",
            { type: "button", className: "context-inline-jump", onClick: () => revealTool(activeBlock.toolRef) },
            t.locateInChat
          ) : activeBlock.turn && revealTurn && h(
            "button",
            { type: "button", className: "context-inline-jump", onClick: () => revealTurn(activeBlock.turn.ref) },
            counted("locateTurn", activeBlock.turn.number)
          ),
          activeBlock.fileRef && revealFile && h(
            "button",
            { type: "button", className: "context-inline-jump", onClick: () => revealFile(activeBlock.fileRef) },
            t.openFilePreview
          )
        )
      )
    ) : h(
      "div",
      { className: "context-anatomy-tree" },
      anatomy.categories.map((cat) => {
        const isOpen = effectiveOpenCat === cat.id;
        return h(
          "div",
          { key: cat.id, className: "context-anatomy-cat" },
          h(
            "button",
            {
              type: "button",
              className: "context-anatomy-cat-btn",
              "aria-expanded": isOpen,
              onClick: () => setOpenCatId(isOpen ? null : cat.id)
            },
            h(
              "span",
              { className: "context-title-row" },
              h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: anatomyColor(cat.id) } }),
              h("strong", null, anatomyCatName(t, cat.id)),
              h("span", { className: "context-activity-meta" }, counted("itemCount", cat.items)),
              cat.noiseBytes !== void 0 && cat.noiseBytes > 0 && h("span", { className: "context-badge context-badge-warn" }, fmt.bytes(cat.noiseBytes))
            ),
            h(
              "span",
              { className: "context-activity-meta" },
              `${fmt.bytes(cat.bytes)} · ${fmt.partPercent(cat.bytes / anatomy.totalBytes)}`
            )
          ),
          isOpen && cat.entries.length > 0 && h(
            "div",
            { className: "context-anatomy-entries" },
            cat.entries.map((entry) => {
              const onJump = entry.fileRef && revealFile ? () => revealFile(entry.fileRef) : entry.toolRef && revealTool ? () => revealTool(entry.toolRef) : entry.turn && revealTurn ? () => revealTurn(entry.turn.ref) : void 0;
              const inner = h(
                "div",
                { className: "context-activity-row-head" },
                h(
                  "span",
                  { className: "context-title-row" },
                  h("bdi", { className: "context-file-path" }, anatomyItemLabel(env, entry, cat.id)),
                  entry.status === "failed" && h("span", { className: "context-badge context-badge-err" }, t.statusFailed),
                  entry.status === "redundant" && h("span", { className: "context-badge context-badge-warn" }, t.statusRedundant)
                ),
                h(
                  "span",
                  { className: "context-activity-meta" },
                  [...entry.lines !== void 0 ? [counted("lineCount", entry.lines)] : [], fmt.bytes(entry.bytes)].join(" · ")
                )
              );
              return onJump ? h("button", { key: entry.id, type: "button", className: "context-activity-button", onClick: onJump }, inner) : h("div", { key: entry.id, className: "context-activity-static" }, inner);
            })
          )
        );
      })
    )
  );
}
function vitalsSection(env, vitals, timelineRibbon, revealTool) {
  if (!vitals) return null;
  const { h, t, fmt } = env;
  const hasTokens = vitals.tokens !== void 0 && vitals.tokens.totalTokens > 0;
  const hasTiming = vitals.timing !== void 0 && vitals.timing.activeMs > 0;
  const hasActivity = hasTokens || hasTiming || vitals.turns > 0 || vitals.steps > 0 || vitals.toolCalls > 0 || vitals.subagents > 0 || vitals.compactions > 0;
  if (!hasActivity) return null;
  const kpis = [
    [t.turnsLabel, fmt.number(vitals.turns)],
    [t.stepsLabel, fmt.number(vitals.steps)],
    [t.toolCallsLabel, fmt.number(vitals.toolCalls)]
  ];
  if (vitals.skills > 0) kpis.push([t.skills, fmt.number(vitals.skills)]);
  if (vitals.subagents > 0) kpis.push([t.subagentsLabel, fmt.number(vitals.subagents)]);
  if (vitals.compactions > 0) kpis.push([t.compactionsLabel, fmt.number(vitals.compactions)]);
  if (vitals.resets > 0) kpis.push([t.resetsLabel, fmt.number(vitals.resets)]);
  const tokenParts = hasTokens ? tokenShareParts(vitals.tokens, t) : [];
  const timingParts = hasTiming ? timingShareParts(vitals.timing, t) : [];
  return h(
    "section",
    { className: "context-vitals-section" },
    h("header", { className: "context-heading" }, h("h3", null, t.vitalsTitle)),
    h(
      "dl",
      { className: "context-kpi-grid" },
      kpis.map(([label, value]) => h("div", { key: label, className: "context-kpi-card" }, h("dt", null, label), h("dd", null, value)))
    ),
    (tokenParts.length > 0 || timingParts.length > 0) && h(
      "div",
      { className: "context-vitals-split" },
      tokenParts.length > 0 && vitals.tokens && h(
        "div",
        { className: "context-subcard" },
        h(
          "div",
          { className: "context-subcard-head" },
          h("h4", null, t.tokenComposition),
          h("span", null, tokenSourceLabel(t, vitals.tokens.source))
        ),
        h(
          "div",
          { className: "context-subcard-hero" },
          h("strong", null, fmt.tokens(vitals.tokens.totalTokens)),
          vitals.tokens.cacheHitRatio !== void 0 && h("span", { className: "context-badge context-badge-ok" }, t.cacheHit(fmt.partPercent(vitals.tokens.cacheHitRatio))),
          vitals.cost && h(
            "span",
            { className: "context-badge", title: t.costNote },
            `${t.reportedCost} ${fmt.cost(vitals.cost.amount, vitals.cost.currency)}`
          )
        ),
        donutRing(env, t.tokenComposition, fmt.chartTokens(vitals.tokens.totalTokens), t.totalShort, tokenParts, fmt.chartTokens)
      ),
      timingParts.length > 0 && vitals.timing && h(
        "div",
        { className: "context-subcard" },
        h(
          "div",
          { className: "context-subcard-head" },
          h("h4", null, t.timingTitle),
          vitals.timing.outputTokensPerSec !== void 0 && h("span", { className: "context-badge" }, t.streamRate(fmt.decimal(vitals.timing.outputTokensPerSec)))
        ),
        h(
          "div",
          { className: "context-subcard-hero" },
          h("strong", null, fmt.duration(vitals.timing.activeMs)),
          h("span", null, t.activeTime)
        ),
        donutRing(env, t.timingTitle, fmt.duration(vitals.timing.activeMs), t.activeTime, timingParts, fmt.duration),
        phaseRibbon(env, timelineRibbon, vitals.timing.activeMs, revealTool)
      )
    )
  );
}
function milestoneLabel(env, milestone, seq) {
  switch (milestone) {
    case "spike":
      return env.counted("milestoneSpike", seq);
    case "compacted":
      return env.counted("milestoneCompacted", seq);
    case "slow":
      return env.counted("milestoneSlow", seq);
    case "failed":
      return env.counted("milestoneFailed", seq);
    case "reset":
      return env.counted("milestoneReset", seq);
  }
}
function stepTimelineSection(env, steps, revealTurn, state, revealTool) {
  const { h, ui, t, fmt, counted } = env;
  const { mode, setMode, pinnedSeq, setPinnedSeq } = state;
  if (!steps || steps.length < 2) return null;
  const hasDeltas = steps.some((step) => step.delta !== void 0 && step.delta !== 0);
  const activeMode = mode === "delta" && !hasDeltas ? "total" : mode;
  const lastIndex = steps.length - 1;
  const matched = pinnedSeq === void 0 ? -1 : steps.findIndex((step) => step.sequence === pinnedSeq);
  const index = matched < 0 ? lastIndex : matched;
  const current = steps[index];
  const titleFor = (step) => step.turn && step.stepInTurn !== void 0 ? `${counted("stepLabel", step.sequence)}（${t.turnStep(fmt.number(step.turn.number), fmt.number(step.stepInTurn))}）` : counted("stepLabel", step.sequence);
  const columns = stepColumns(steps, activeMode, titleFor);
  const hasCachedSeries = activeMode === "total" && columns.some((col) => col.values.length > 1);
  const normalizedColumns = activeMode === "total" && hasCachedSeries ? columns.map((col) => col.values.length === 1 ? { ...col, values: [0, col.values[0]] } : col) : columns;
  const series = activeMode === "delta" ? [t.stepIncrease, t.stepDecrease] : hasCachedSeries ? [t.cacheRead, t.uncachedInput] : [t.usedTokens];
  const selectIndex = (target) => setPinnedSeq(target === lastIndex ? void 0 : steps[target]?.sequence);
  const move = (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('g[role="button"]'));
    const focused = buttons.indexOf(event.target);
    if (focused === -1) return;
    event.preventDefault();
    const targets = {
      Home: 0,
      End: lastIndex,
      ArrowLeft: Math.max(0, focused - 1),
      ArrowRight: Math.min(lastIndex, focused + 1)
    };
    const target = targets[event.key];
    selectIndex(target);
    buttons[target]?.focus();
  };
  const milestones = steps.map((st, idx) => ({ st, idx })).filter((item) => item.st.milestone !== void 0).slice(-4);
  const turnSpans = [];
  for (let i = 0; i < steps.length; i++) {
    const tNum = steps[i].turn?.number;
    if (tNum === void 0) continue;
    const prevSpan = turnSpans.at(-1);
    if (prevSpan && prevSpan.turnNumber === tNum) {
      prevSpan.count++;
      prevSpan.lastIdx = i;
    } else {
      turnSpans.push({ turnNumber: tNum, count: 1, lastIdx: i });
    }
  }
  const used = current.used ?? current.usage?.inputTokens;
  return h(
    "section",
    { className: "context-step-timeline context-span-full" },
    h(
      "header",
      { className: "context-heading" },
      h(
        "div",
        { className: "context-title-row" },
        h("h3", null, t.stepTimeline),
        h("span", null, counted("stepCount", steps.length))
      ),
      hasDeltas && h(
        "div",
        { className: "context-mode-switch", role: "group", "aria-label": t.stepTimeline },
        ["total", "delta"].map(
          (option) => h(
            "button",
            {
              key: option,
              type: "button",
              className: "context-pill",
              "aria-pressed": activeMode === option,
              onClick: () => setMode(option)
            },
            option === "total" ? t.modeTotal : t.modeDelta
          )
        )
      )
    ),
    milestones.length > 0 && h(
      "div",
      { className: "context-milestone-strip" },
      milestones.map(
        ({ st, idx }) => h(
          "button",
          {
            key: st.sequence,
            type: "button",
            className: "context-pill",
            "data-milestone": st.milestone,
            "aria-pressed": index === idx,
            onClick: () => selectIndex(idx)
          },
          milestoneLabel(env, st.milestone, st.sequence)
        )
      )
    ),
    h(
      "div",
      { onKeyDown: move },
      h(ui.BarChart, {
        label: t.stepTimeline,
        columns: normalizedColumns,
        series,
        selected: String(current.sequence),
        format: fmt.chartTokens,
        height: 120,
        onSelect: (key) => selectIndex(key === void 0 ? lastIndex : normalizedColumns.findIndex((col) => col.key === key))
      })
    ),
    turnSpans.length >= 2 && h(
      "div",
      { className: "context-turn-band" },
      turnSpans.map(
        (span, sIdx) => h(
          "button",
          {
            key: `${span.turnNumber}-${sIdx}`,
            type: "button",
            className: "context-turn-band-seg",
            "aria-pressed": current.turn?.number === span.turnNumber,
            style: { flexGrow: span.count },
            onClick: () => selectIndex(span.lastIdx)
          },
          counted(span.count >= 3 || turnSpans.length <= 4 ? "turn" : "turnShort", span.turnNumber)
        )
      )
    ),
    h(
      "div",
      { className: "context-step-detail" },
      h(
        "div",
        { className: "context-step-detail-head" },
        h(
          "div",
          { className: "context-title-row" },
          h("strong", null, counted("stepLabel", current.sequence)),
          current.turn && current.stepInTurn !== void 0 && h("span", null, t.turnStep(fmt.number(current.turn.number), fmt.number(current.stepInTurn))),
          current.freshContext && h("span", { className: "context-badge" }, t.reset),
          current.compacted && h("span", { className: "context-badge" }, t.compacted)
        ),
        h("time", { dateTime: current.at }, fmt.time(current.at))
      ),
      h(
        "div",
        { className: "context-step-detail-figures" },
        used !== void 0 && h("span", { className: "context-step-reading" }, windowReading(fmt, used, current.size)),
        current.delta !== void 0 && h(
          "span",
          { className: current.delta > 0 ? "context-delta-up" : "context-delta-down" },
          fmt.signedTokens(current.delta)
        ),
        current.durationMs !== void 0 && h("span", null, fmt.duration(current.durationMs)),
        current.toolCalls !== void 0 && current.toolCalls > 0 && h("span", null, counted("callCount", current.toolCalls))
      ),
      current.usage && h(
        "p",
        { className: "context-step-tokens" },
        [
          `${t.input} ${fmt.number(current.usage.inputTokens)}`,
          ...current.usage.cacheReadTokens !== void 0 ? [`${t.cacheRead} ${fmt.number(current.usage.cacheReadTokens)}`] : [],
          `${t.output} ${fmt.number(current.usage.outputTokens)}`,
          ...current.usage.reasoningTokens !== void 0 && current.usage.reasoningTokens > 0 ? [`${t.reasoning} ${fmt.number(current.usage.reasoningTokens)}`] : []
        ].join(" · ")
      ),
      current.actions && current.actions.length > 0 && h(
        "div",
        { className: "context-step-actions", "aria-label": t.stepActionsLabel },
        current.actions.map((act, aIdx) => {
          const meta = [
            ...act.durationMs !== void 0 && act.durationMs >= 1e3 ? [fmt.duration(act.durationMs)] : [],
            ...act.bytes !== void 0 ? [fmt.bytes(act.bytes)] : []
          ].join(" · ");
          const inner = [
            h(
              "span",
              { key: "title", className: "context-title-row" },
              h("span", {
                className: `context-status-dot ${act.failed ? "context-status-failed" : "context-status-completed"}`,
                "aria-hidden": true
              }),
              h("bdi", { className: "context-file-path" }, act.label)
            ),
            meta && h("span", { key: "meta", className: "context-activity-meta" }, meta)
          ];
          return act.toolRef && revealTool ? h(
            "button",
            {
              key: `${act.label}-${aIdx}`,
              type: "button",
              className: "context-step-action-row context-step-action-btn",
              onClick: () => revealTool(act.toolRef)
            },
            ...inner
          ) : h("div", { key: `${act.label}-${aIdx}`, className: "context-step-action-row" }, ...inner);
        })
      ),
      (current.turn && revealTurn || index < lastIndex) && h(
        "div",
        { className: "context-window-actions" },
        current.turn && revealTurn && h(
          ui.Button,
          { variant: "ghost", size: "sm", onClick: () => revealTurn(current.turn.ref) },
          counted("locateTurn", current.turn.number)
        ),
        index < lastIndex && h(ui.Button, { variant: "ghost", size: "sm", onClick: () => selectIndex(lastIndex) }, t.returnLatestStep)
      )
    )
  );
}
function toolActivitySection(env, tools, toolDetails, revealTool) {
  const { h, t, fmt, counted } = env;
  const { total, failures } = tools;
  const sourceRows = toolDetails && toolDetails.length > 0 ? toolDetails : tools.groups;
  const visible = sourceRows.length > 4 ? sourceRows.slice(0, 3) : sourceRows;
  const rest = sourceRows.slice(visible.length);
  const restCalls = sum(rest.map((tool) => tool.calls));
  const restFailures = sum(rest.map((tool) => tool.failed));
  const segments = visible.map((tool, i) => ({ calls: tool.calls, color: chartColors[i] }));
  if (rest.length) segments.push({ calls: restCalls, color: "var(--faint)" });
  const isDetail = (row) => "totalMs" in row;
  const toolRows = (rows, grouped = false) => h(
    "ul",
    { className: "context-tool-rows" },
    rows.map((tool, i) => {
      const duration = tool.longestMs >= 1e3 ? t.longest(fmt.duration(tool.longestMs)) : "";
      const totalDuration = isDetail(tool) && tool.calls > 1 && tool.totalMs >= 1e3 && tool.totalMs > tool.longestMs ? t.totalTime(fmt.duration(tool.totalMs)) : "";
      const name = tool.name || t.unknownTool;
      const detail = isDetail(tool) ? tool : void 0;
      const showFailedJump = Boolean(revealTool && detail?.failedRef && tool.failed > 0);
      const showSlowestJump = Boolean(revealTool && detail?.longestRef && tool.longestMs >= 1e3);
      return h(
        "li",
        { key: `${tool.name}-${i}` },
        h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: grouped ? "var(--faint)" : chartColors[i] } }),
        h("bdi", { title: name }, name),
        h("strong", null, counted("callCount", tool.calls)),
        h("span", { className: "context-tool-share" }, fmt.partPercent(tool.calls / total)),
        (tool.failed > 0 || duration) && h(
          "small",
          null,
          tool.failed > 0 && h("span", { className: "context-tool-failed-count" }, counted("failures", tool.failed)),
          tool.failed > 0 && duration && " · ",
          duration
        ),
        (totalDuration || showFailedJump || showSlowestJump) && h(
          "div",
          { className: "context-tool-jumps" },
          totalDuration && h("span", { className: "context-tool-total-ms" }, totalDuration),
          showFailedJump && h(
            "button",
            {
              type: "button",
              className: "context-inline-jump context-inline-jump-err",
              onClick: () => revealTool(detail.failedRef)
            },
            t.jumpFailed
          ),
          showSlowestJump && h(
            "button",
            {
              type: "button",
              className: "context-inline-jump",
              onClick: () => revealTool(detail.longestRef)
            },
            t.jumpSlowest
          )
        )
      );
    })
  );
  return h(
    "section",
    { className: "context-tool-activity" },
    h(
      "header",
      { className: "context-heading" },
      h("h3", null, t.toolActivity),
      total > 0 && h("span", null, counted("calls", total), failures > 0 && ` · ${counted("failures", failures)}`)
    ),
    total > 0 ? h(
      env.fragment,
      null,
      h(
        "div",
        { className: "context-tool-composition", "aria-hidden": true },
        segments.map(
          ({ calls, color }, idx) => h("span", { key: `${color}-${idx}`, style: { width: `${100 * calls / total}%`, background: color } })
        )
      ),
      toolRows(visible)
    ) : h("p", null, t.noCalls),
    rest.length > 0 && h(
      "details",
      null,
      h(
        "summary",
        null,
        counted("more", rest.length),
        " · ",
        counted("callCount", restCalls),
        " · ",
        fmt.partPercent(restCalls / total),
        restFailures > 0 && h("span", { className: "context-tool-failed-count" }, " · ", counted("failures", restFailures))
      ),
      toolRows(rest, true)
    )
  );
}
function commandsSection(env, commands, revealTool, state) {
  const { h, t, fmt, counted } = env;
  const { statusFilter, setStatusFilter, programFilter, setProgramFilter } = state;
  if (!commands || commands.runs === 0) return null;
  const activeStatus = statusFilter === "failed" && commands.failed === 0 || statusFilter === "slow" && commands.slow === 0 ? "all" : statusFilter;
  const activeProgram = commands.programs.some((p) => p.name === programFilter) ? programFilter : void 0;
  const filtered = commands.records.filter((run) => {
    if (activeStatus === "failed" && run.status !== "failed") return false;
    if (activeStatus === "slow" && (run.durationMs ?? 0) < 5e3) return false;
    if (activeProgram && run.program !== activeProgram) return false;
    return true;
  });
  const renderRows = (rows) => h(
    "div",
    { className: "context-activity-rows" },
    rows.map((run, idx) => {
      const inner = [
        h(
          "div",
          { key: "top", className: "context-activity-row-head" },
          h(
            "span",
            { className: "context-title-row" },
            h("span", {
              className: `context-status-dot context-status-${run.status}`,
              "aria-hidden": true
            }),
            run.program && h("span", { className: "context-code-tag" }, run.program),
            run.exitCode !== void 0 && run.exitCode !== 0 && h("span", { className: "context-badge context-badge-err" }, t.exitCode(fmt.number(run.exitCode)))
          ),
          h(
            "span",
            { className: "context-activity-meta" },
            [
              ...run.durationMs !== void 0 ? [fmt.duration(run.durationMs)] : [],
              ...run.turn ? [counted("turn", run.turn.number)] : []
            ].join(" · ")
          )
        ),
        run.command && h("code", { key: "cmd", className: "context-command-preview" }, run.command)
      ];
      return revealTool ? h(
        "button",
        {
          key: `${run.toolRef}-${idx}`,
          type: "button",
          className: "context-activity-button",
          onClick: () => revealTool(run.toolRef)
        },
        ...inner
      ) : h("div", { key: `${run.toolRef}-${idx}`, className: "context-activity-static" }, ...inner);
    })
  );
  const summaryParts = [
    counted("commandRuns", commands.runs),
    ...commands.failed > 0 ? [counted("failures", commands.failed)] : [],
    ...commands.slow > 0 ? [counted("slowCommands", commands.slow)] : [],
    ...commands.totalMs >= 1e3 ? [t.totalTime(fmt.duration(commands.totalMs))] : []
  ];
  return h(
    "section",
    { className: "context-commands" },
    h(
      "header",
      { className: "context-heading" },
      h("h3", null, t.commandsTitle),
      h("span", null, summaryParts.join(" · "))
    ),
    (commands.programs.length > 0 || commands.failed > 0 || commands.slow > 0) && h(
      "div",
      { className: "context-filter-bar" },
      (commands.failed > 0 || commands.slow > 0) && h(
        "div",
        { className: "context-pills" },
        h(
          "button",
          {
            type: "button",
            className: "context-pill",
            "aria-pressed": activeStatus === "all" && !activeProgram,
            onClick: () => {
              setStatusFilter("all");
              setProgramFilter(void 0);
            }
          },
          t.filterAll
        ),
        commands.failed > 0 && h(
          "button",
          {
            type: "button",
            className: "context-pill",
            "aria-pressed": activeStatus === "failed",
            onClick: () => setStatusFilter(activeStatus === "failed" ? "all" : "failed")
          },
          `${t.filterFailed} ${fmt.number(commands.failed)}`
        ),
        commands.slow > 0 && h(
          "button",
          {
            type: "button",
            className: "context-pill",
            "aria-pressed": activeStatus === "slow",
            onClick: () => setStatusFilter(activeStatus === "slow" ? "all" : "slow")
          },
          `${t.filterSlow} ${fmt.number(commands.slow)}`
        )
      ),
      commands.programs.length > 0 && h(
        "div",
        { className: "context-pills" },
        commands.programs.slice(0, 8).map(
          (prog) => h(
            "button",
            {
              key: prog.name,
              type: "button",
              className: "context-pill",
              "aria-pressed": activeProgram === prog.name,
              onClick: () => setProgramFilter(activeProgram === prog.name ? void 0 : prog.name)
            },
            prog.name,
            " ",
            h("span", { className: "context-pill-count" }, fmt.number(prog.runs))
          )
        )
      )
    ),
    filtered.length > 0 && renderRows(filtered.slice(0, 6)),
    filtered.length > 6 && h(
      "details",
      null,
      h("summary", null, counted("moreCommands", filtered.length - 6)),
      renderRows(filtered.slice(6))
    )
  );
}
function filesSection(env, files, revealFile, revealTool, state) {
  const { h, t, fmt, counted } = env;
  const { opFilter, setOpFilter, query, setQuery } = state;
  if (!files || files.entries.length === 0) return null;
  const detailedPaths = files.entries.some((entry) => entry.fileRef !== void 0 || entry.path.includes("/"));
  const redundantFileCount = files.entries.filter((entry) => (entry.redundantReads ?? 0) > 0).length;
  const opKindsCount = [files.writes > 0, files.reads > 0, files.searches > 0, redundantFileCount > 0].filter(Boolean).length;
  const activeOp = opFilter === "write" && files.writes === 0 || opFilter === "read" && files.reads === 0 || opFilter === "redundant" && redundantFileCount === 0 || opFilter === "search" && files.searches === 0 ? "all" : opFilter;
  const needle = query.trim().toLowerCase();
  const filtered = files.entries.filter((entry) => {
    if (activeOp === "write" && entry.writes === 0) return false;
    if (activeOp === "read" && entry.reads === 0) return false;
    if (activeOp === "redundant" && !(entry.redundantReads && entry.redundantReads > 0)) return false;
    if (activeOp === "search" && entry.searches === 0) return false;
    if (needle && !entry.path.toLowerCase().includes(needle)) return false;
    return true;
  });
  const renderRows = (rows) => h(
    "div",
    { className: "context-activity-rows" },
    rows.map((entry, idx) => {
      const ops = [];
      if (entry.writes > 0) ops.push(counted("opWrites", entry.writes));
      if (entry.reads > 0) ops.push(counted("opReads", entry.reads));
      if (entry.searches > 0) ops.push(counted("opSearches", entry.searches));
      const hasDiff = entry.addedLines > 0 || entry.removedLines > 0;
      const onActivate = entry.fileRef && revealFile ? () => revealFile(entry.fileRef) : entry.toolRef && revealTool ? () => revealTool(entry.toolRef) : void 0;
      const rowKey = entry.fileRef ?? `${entry.path}-${idx}`;
      const inner = [
        h(
          "div",
          { key: "main", className: "context-file-row-main" },
          entry.ext && h("span", { className: "context-code-tag" }, entry.ext),
          h("bdi", { className: "context-file-path", title: entry.path }, entry.path)
        ),
        h(
          "div",
          { key: "stats", className: "context-file-row-stats" },
          entry.redundantReads !== void 0 && entry.redundantReads > 0 && h("span", { className: "context-badge context-badge-warn" }, counted("opRedundant", entry.redundantReads)),
          hasDiff && h(
            "span",
            { className: "context-diff-stat" },
            h("span", { className: "context-diff-add" }, `+${fmt.number(entry.addedLines)}`),
            " ",
            h("span", { className: "context-diff-del" }, `-${fmt.number(entry.removedLines)}`)
          ),
          ops.length > 0 && h("span", { className: "context-activity-meta" }, ops.join(" · "))
        )
      ];
      return onActivate ? h(
        "button",
        {
          key: rowKey,
          type: "button",
          className: "context-activity-button context-file-row",
          onClick: onActivate
        },
        ...inner
      ) : h("div", { key: rowKey, className: "context-activity-static context-file-row" }, ...inner);
    })
  );
  return h(
    "section",
    { className: "context-files" },
    h(
      "header",
      { className: "context-heading" },
      h("h3", null, t.filesTitle),
      h(
        "span",
        { className: "context-title-row" },
        h("span", null, counted(detailedPaths ? "fileCount" : "fileTypesCount", files.totalFiles)),
        (files.addedLines > 0 || files.removedLines > 0) && h(
          "span",
          { className: "context-diff-stat" },
          h("span", { className: "context-diff-add" }, `+${fmt.number(files.addedLines)}`),
          " ",
          h("span", { className: "context-diff-del" }, `-${fmt.number(files.removedLines)}`)
        )
      )
    ),
    (opKindsCount > 1 || detailedPaths && files.entries.length > 6) && h(
      "div",
      { className: "context-filter-bar" },
      opKindsCount > 1 && h(
        "div",
        { className: "context-pills" },
        h(
          "button",
          { type: "button", className: "context-pill", "aria-pressed": activeOp === "all", onClick: () => setOpFilter("all") },
          t.filterAll
        ),
        files.writes > 0 && h(
          "button",
          { type: "button", className: "context-pill", "aria-pressed": activeOp === "write", onClick: () => setOpFilter("write") },
          `${t.filterModified} ${fmt.number(files.writes)}`
        ),
        files.reads > 0 && h(
          "button",
          { type: "button", className: "context-pill", "aria-pressed": activeOp === "read", onClick: () => setOpFilter("read") },
          `${t.filterRead} ${fmt.number(files.reads)}`
        ),
        redundantFileCount > 0 && h(
          "button",
          {
            type: "button",
            className: "context-pill",
            "aria-pressed": activeOp === "redundant",
            onClick: () => setOpFilter("redundant")
          },
          `${t.filterRedundant} ${fmt.number(redundantFileCount)}`
        ),
        files.searches > 0 && h(
          "button",
          { type: "button", className: "context-pill", "aria-pressed": activeOp === "search", onClick: () => setOpFilter("search") },
          `${t.filterSearch} ${fmt.number(files.searches)}`
        )
      ),
      detailedPaths && files.entries.length > 6 && h("input", {
        type: "search",
        className: "context-search-input",
        value: query,
        placeholder: t.filterFilesPlaceholder,
        "aria-label": t.filterFilesPlaceholder,
        onChange: (event) => setQuery(event.target.value)
      })
    ),
    filtered.length > 0 && renderRows(filtered.slice(0, 8)),
    filtered.length > 8 && h(
      "details",
      null,
      h("summary", null, counted("moreFiles", filtered.length - 8)),
      renderRows(filtered.slice(8))
    )
  );
}
function subagentsSection(env, subagents, revealTool) {
  const { h, t, fmt, counted } = env;
  if (!subagents || subagents.length === 0) return null;
  return h(
    "section",
    { className: "context-subagents" },
    h(
      "header",
      { className: "context-heading" },
      h("h3", null, t.subagentsLabel),
      h("span", null, fmt.number(subagents.length))
    ),
    h(
      "div",
      { className: "context-activity-rows" },
      subagents.map((item) => {
        const totalTokens = item.usage ? item.usage.inputTokens + item.usage.outputTokens : void 0;
        const meta = [
          counted("callCount", item.toolCalls),
          ...item.durationMs !== void 0 ? [fmt.duration(item.durationMs)] : [],
          ...totalTokens !== void 0 && totalTokens > 0 ? [fmt.tokens(totalTokens)] : []
        ].join(" · ");
        const inner = [
          h(
            "div",
            { key: "head", className: "context-activity-row-head" },
            h(
              "span",
              { className: "context-title-row" },
              h("span", { className: "context-badge" }, t.subagentStatus[item.status]),
              h("strong", null, item.label)
            ),
            h("span", { className: "context-activity-meta" }, meta)
          )
        ];
        return item.toolRef && revealTool ? h(
          "button",
          {
            key: item.index,
            type: "button",
            className: "context-activity-button",
            onClick: () => revealTool(item.toolRef)
          },
          ...inner
        ) : h("div", { key: item.index, className: "context-activity-static" }, ...inner);
      })
    )
  );
}

// src/copy.ts
var copy = {
  "zh-CN": {
    unavailable: "当前版本无法提供上下文统计，请更新 Latch。",
    loadingOlder: "正在加载更早的会话记录…",
    trend: "上下文演变",
    composition: "请求组成",
    textInput: "输入文本 · UTF-8",
    detail: "请求明细",
    instructions: "指令",
    skills: "技能",
    toolSchemas: "工具定义",
    user: "用户消息",
    assistant: "Agent 消息",
    toolResults: "工具结果",
    guide: "指令与技能",
    conversation: "对话消息",
    images: "图片",
    creator: "含创作指引",
    source: "来源",
    items: "项数",
    bytes: "UTF-8 字节",
    note: "按提交给模型服务的 UTF-8 文本计量。图片单独计数，token 由模型服务报告。",
    prev: "上一次请求",
    next: "下一次请求",
    latest: "回到最新请求",
    latestMark: "最新",
    viewTurn: (n) => `查看第 ${n} 轮对话`,
    sequence: (n) => `第 ${n} 次请求`,
    requests: (n) => `${n} 次请求`,
    retained: (n) => `最近 ${n} 次请求`,
    input: "输入 token",
    output: "输出 token",
    cacheRead: "缓存读取",
    cacheWrite: "缓存写入",
    reasoning: "思考推理",
    uncachedInput: "未缓存输入",
    duration: "请求耗时",
    missing: "未报告",
    change: "较上次",
    grew: (name, size) => `${name}增加 ${size}`,
    shrank: (name, size) => `${name}减少 ${size}`,
    unchanged: "各来源文本大小与上次相同",
    first: "首次记录",
    reset: "重新开始上下文",
    running: "进行中",
    failed: "请求失败",
    cancelled: "已取消",
    interrupted: "已中断",
    partial: (n) => `${n} 个工具定义未计入文本大小。`,
    callsRequested: (n) => `请求了 ${n} 次工具调用`,
    biggest: "此时占得最多",
    growth: "较上次增长最多",
    reduction: "较上次减少最多",
    net: (size) => `净变化 ${size}`,
    requestTools: "本次请求的工具结果",
    largest: "最大的工具结果",
    added: "本次新增结果",
    additional: "其余新增结果",
    unnamed: "工具结果",
    viewTool: (name) => `查看工具输出：${name}`,
    inclusion: {
      new: "本次新增",
      replayed: "已在上次带入",
      unknown: "未知何时首次带入"
    },
    claude: "Claude SDK 测量",
    breakdown: "窗口组成",
    usedCategories: "已用上下文",
    classified: (value) => `已分类 ${value}`,
    usedTotal: (value) => `已用 ${value}`,
    capacityParts: "窗口容量分配",
    capacityTotal: (value) => `容量 ${value}`,
    usedOther: "其他已用上下文",
    free: "空闲空间",
    buffer: "压缩预留",
    deferred: "延迟加载",
    deferredNote: "未计入窗口占用",
    messageBreakdown: "其中，消息包含",
    messageTotal: (value) => `消息共 ${value}`,
    unitemized: "未细分",
    providerUsage: "最近一次模型服务用量",
    providerSource: "同一次请求，由 Claude SDK 转报",
    providerInput: "输入 tokens",
    providerOutput: "输出 tokens",
    compaction: "上下文压缩",
    compacted: "已压缩",
    auto: "自动",
    manual: "手动",
    before: "压缩前",
    after: "压缩后",
    compactionDuration: "耗时",
    older: "更早的轮次",
    latestWindow: "回到最新报告",
    windowDelta: (value) => `较上一轮净变化 ${value}`,
    largestWindowGrowth: "单轮增长最多",
    reportCount: (n) => `${n} 份报告`,
    compactionStatus: {
      in_progress: "进行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      unknown: "结果未报告"
    },
    categories: {
      system_prompt: "系统提示词",
      system_tools: "内置工具",
      mcp_tools: "MCP 工具",
      mcp_instructions: "MCP 指令",
      mcp_tools_deferred: "MCP 工具（延迟加载）",
      system_tools_deferred: "内置工具（延迟加载）",
      custom_agents: "自定义 Agent",
      memory_files: "记忆文件",
      skills: "技能",
      messages: "消息",
      autocompact_buffer: "自动压缩预留",
      compact_buffer: "压缩预留",
      free_space: "空闲空间"
    },
    messageParts: {
      toolCalls: "工具调用",
      toolResults: "工具结果",
      attachments: "附件",
      assistantMessages: "Agent 消息",
      userMessages: "用户消息",
      redirectedContext: "重定向上下文",
      unattributed: "未归类"
    },
    window: "上下文窗口",
    noWindow: "Harness 尚未报告窗口占用。",
    used: "已用",
    capacity: "窗口容量",
    usedOfCapacity: "已用 / 总容量",
    remainingCapacity: "剩余容量",
    overCapacity: "超出容量",
    includesBuffer: "含压缩预留",
    fromHarness: "Harness 报告",
    fromGateway: "网关计量",
    fromModelService: "模型服务报告",
    configuredWindow: "容量来自模型设置",
    windowHistory: "逐轮窗口占用",
    usedTokens: "已用 tokens",
    turn: (n) => `第 ${n} 轮`,
    recent: "最近一次模型请求",
    tools: "可用工具",
    messagesCount: (n) => `${n} 条对话消息`,
    toolsCount: (n) => `${n} 个可用工具`,
    skillsCount: (n) => `${n} 项技能`,
    submitted: "已提交给模型服务",
    record: "会话记录",
    fresh: "最近一次重新开始上下文",
    toolActivity: "会话工具调用",
    unknownTool: "未命名工具",
    noCalls: "会话中还没有工具调用记录。",
    calls: (n) => `共 ${n} 次`,
    callCount: (n) => `${n} 次`,
    failures: (n) => `${n} 次失败`,
    longest: (time) => `单次最长实测 ${time}`,
    totalTime: (time) => `累计 ${time}`,
    jumpFailed: "定位失败",
    jumpSlowest: "定位最慢",
    more: (n) => `其余 ${n} 种工具`,
    vitalsTitle: "会话概览",
    turnsLabel: "对话轮次",
    stepsLabel: "请求步数",
    toolCallsLabel: "工具调用",
    subagentsLabel: "子 Agent",
    compactionsLabel: "压缩次数",
    resetsLabel: "重置次数",
    tokenComposition: "Token 与缓存效率",
    totalTokens: "累计 tokens",
    cacheHit: (rate) => `缓存命中 ${rate}`,
    reportedCost: "报告费用",
    costNote: "由上游返回，非账单金额",
    timingTitle: "耗时与吞吐",
    activeTime: "活跃耗时",
    streamRate: (rate) => `${rate} tok/s`,
    modelTime: "模型生成",
    reasoningTime: "思考推理",
    toolExecTime: "工具执行",
    approvalWaitTime: "等待批准",
    stepTimeline: "逐步窗口占用",
    stepCount: (n) => `${n} 步记录`,
    modeTotal: "总量",
    modeDelta: "增量",
    stepLabel: (n) => `第 ${n} 步`,
    turnStep: (turn, step) => `第 ${turn} 轮 · 步 ${step}`,
    stepIncrease: "单步增长",
    stepDecrease: "单步回落",
    latestStep: "最新步",
    locateTurn: (n) => `定位第 ${n} 轮对话`,
    returnLatestStep: "回到最新步",
    commandsTitle: "命令执行",
    commandRuns: (n) => `${n} 条命令`,
    slowCommands: (n) => `${n} 次慢命令`,
    filterAll: "全部",
    filterFailed: "失败",
    filterSlow: "慢命令",
    exitCode: (code) => `退出码 ${code}`,
    moreCommands: (n) => `其余 ${n} 条命令记录`,
    filesTitle: "文件活动",
    fileCount: (n) => `${n} 个文件`,
    fileTypesCount: (n) => `${n} 类文件`,
    filterModified: "修改",
    filterRead: "读取",
    filterSearch: "搜索",
    filterFilesPlaceholder: "筛选文件路径…",
    opReads: (n) => `读 ${n}`,
    opWrites: (n) => `改 ${n}`,
    opSearches: (n) => `搜 ${n}`,
    opRedundant: (n) => `重复 ×${n}`,
    filterRedundant: "重复读",
    moreFiles: (n) => `其余 ${n} 项文件记录`,
    subagentStatus: {
      running: "运行中",
      waiting: "等待中",
      done: "已完成",
      failed: "失败",
      cancelled: "已取消",
      unknown: "未知"
    },
    diagnosticsTitle: "执行质量与信息获取",
    diagAcquisition: "信息获取",
    diagExecution: "执行闭环",
    diagHygiene: "载荷信噪比",
    filesTouchSummary: (readFiles, modFiles) => `读 ${readFiles} 文件 · 改 ${modFiles} 文件`,
    opsTouchSummary: (reads, writes) => `读取 ${reads} 次 · 修改 ${writes} 次`,
    searchCount: (n) => `搜 ${n} 次`,
    zeroRedundant: "零重复读取",
    redundantReadsCount: (n) => `重复读取 ${n} 次`,
    failedLookupsCount: (n) => `检索失败 ${n} 次`,
    firstTryRate: (rate, ok, total) => `成功率 ${rate}（${ok}/${total}）`,
    allFirstTry: "全程一次通过",
    unresolvedFail: "末尾失败未恢复",
    failStreak: (n) => `连续失败 ${n} 次`,
    selfHealed: (n) => `${n} 次失败已自愈`,
    jumpFailure: "查看失败点",
    slowSummary: (n, maxText) => `慢调用 ${n} 次 · 最慢 ${maxText}`,
    effectivePayloadRate: (rate) => `有效载荷 ${rate}`,
    cleanPayload: "无报错与重复载荷",
    noisePayload: (bytesText) => `冗余与报错 ${bytesText}`,
    largestSingleOutput: (bytesText) => `最大单条 ${bytesText}`,
    lineCount: (n) => `${n} 行`,
    thinkingShare: (rate) => `思考占输出 ${rate}`,
    anatomyTitle: "上下文载荷解剖",
    anatomyBasis: "当前上下文对话载荷 · UTF-8",
    activeSinceTurn: (n) => `自第 ${n} 轮重置起`,
    viewTreemap: "面积图",
    viewTree: "分类树",
    catToolOutputs: "工具输出",
    catToolSchemas: "工具定义",
    catReasoning: "思考推理",
    catAssistant: "Agent 回复",
    catUserAndRefs: "用户消息与引用",
    catInstructions: "指令与技能",
    entryAgentBrief: "Agent 指令",
    entryInstructions: "系统指令",
    entrySkills: "已启用技能",
    entrySchemas: (n) => `${n} 项工具定义`,
    otherEntries: (n) => `其余 ${n} 项`,
    itemCount: (n) => `${n} 项`,
    statusFailed: "失败",
    statusRedundant: "重复读取",
    locateInChat: "定位到对话",
    openFilePreview: "查看文件",
    phaseRibbonLabel: "时序执行带",
    phaseStart: "0s",
    totalShort: "总计",
    failedToolTime: "失败调用",
    milestoneSpike: (n) => `最大增长 #${n}`,
    milestoneCompacted: (n) => `已压缩 #${n}`,
    milestoneSlow: (n) => `最慢 #${n}`,
    milestoneFailed: (n) => `失败 #${n}`,
    milestoneReset: (n) => `重置 #${n}`,
    stepActionsLabel: "本步执行动作",
    turnShort: (n) => `T${n}`
  },
  en: {
    unavailable: "Context statistics require a newer version of Latch. Update Latch to view them.",
    loadingOlder: "Loading earlier session history…",
    trend: "Context history",
    composition: "Request composition",
    textInput: "Input text · UTF-8",
    detail: "Request details",
    instructions: "Instructions",
    skills: "Skills",
    toolSchemas: "Tool definitions",
    user: "User messages",
    assistant: "Agent messages",
    toolResults: "Tool results",
    guide: "Instructions and skills",
    conversation: "Chat messages",
    images: "Images",
    creator: "Creator instructions included",
    source: "Source",
    items: "Items",
    bytes: "UTF-8 bytes",
    note: "Text sent to the model service is measured in UTF-8 bytes. Images are counted separately. Tokens come from the model service.",
    prev: "Previous request",
    next: "Next request",
    latest: "Return to latest request",
    latestMark: "Latest",
    viewTurn: (n) => `View turn ${n} in chat`,
    sequence: (n) => `Request ${n}`,
    requests: (n, count) => `${n} ${count === 1 ? "request" : "requests"}`,
    retained: (n, count) => count === 1 ? "Last request" : `Last ${n} requests`,
    input: "Input tokens",
    output: "Output tokens",
    cacheRead: "Cache read",
    cacheWrite: "Cache write",
    reasoning: "Reasoning",
    uncachedInput: "Uncached input",
    duration: "Request time",
    missing: "Not reported",
    change: "vs previous",
    grew: (name, size) => `${name} grew by ${size}`,
    shrank: (name, size) => `${name} fell by ${size}`,
    unchanged: "Same text size for every source",
    first: "First observation",
    reset: "Fresh context",
    running: "In progress",
    failed: "Request failed",
    cancelled: "Cancelled",
    interrupted: "Interrupted",
    partial: (n, count) => `${n} tool ${count === 1 ? "definition" : "definitions"} excluded from text size.`,
    callsRequested: (n, count) => `Requested ${n} tool ${count === 1 ? "call" : "calls"}`,
    biggest: "Largest in this request",
    growth: "Biggest growth vs previous",
    reduction: "Biggest drop vs previous",
    net: (size) => `Net change ${size}`,
    requestTools: "Tool results in this request",
    largest: "Largest tool results",
    added: "New tool results",
    additional: "Other new tool results",
    unnamed: "Tool result",
    viewTool: (name) => `View tool output: ${name}`,
    inclusion: {
      new: "New in this request",
      replayed: "Already in previous request",
      unknown: "First inclusion unknown"
    },
    claude: "Measured by Claude SDK",
    breakdown: "Window breakdown",
    usedCategories: "Context in use",
    classified: (value) => `Classified ${value}`,
    usedTotal: (value) => `Used ${value}`,
    capacityParts: "Window capacity allocation",
    capacityTotal: (value) => `Capacity ${value}`,
    usedOther: "Other context in use",
    free: "Free space",
    buffer: "Compaction buffer",
    deferred: "Deferred",
    deferredNote: "Excluded from window usage",
    messageBreakdown: "Within messages",
    messageTotal: (value) => `Messages total ${value}`,
    unitemized: "Not itemized",
    providerUsage: "Latest provider usage",
    providerSource: "Same request, as reported by the Claude SDK",
    providerInput: "Input tokens",
    providerOutput: "Output tokens",
    compaction: "Context compaction",
    compacted: "Compacted",
    auto: "Automatic",
    manual: "Manual",
    before: "Before compaction",
    after: "After compaction",
    compactionDuration: "Duration",
    older: "Earlier turns",
    latestWindow: "Return to latest report",
    windowDelta: (value) => `Net change from previous turn ${value}`,
    largestWindowGrowth: "Largest increase in one turn",
    reportCount: (n, count) => `${n} ${count === 1 ? "report" : "reports"}`,
    compactionStatus: {
      in_progress: "In progress",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
      unknown: "Outcome not reported"
    },
    categories: {
      system_prompt: "System prompt",
      system_tools: "Built-in tools",
      mcp_tools: "MCP tools",
      mcp_instructions: "MCP instructions",
      mcp_tools_deferred: "MCP tools (deferred)",
      system_tools_deferred: "Built-in tools (deferred)",
      custom_agents: "Custom agents",
      memory_files: "Memory files",
      skills: "Skills",
      messages: "Messages",
      autocompact_buffer: "Automatic compaction buffer",
      compact_buffer: "Compaction buffer",
      free_space: "Free space"
    },
    messageParts: {
      toolCalls: "Tool calls",
      toolResults: "Tool results",
      attachments: "Attachments",
      assistantMessages: "Agent messages",
      userMessages: "User messages",
      redirectedContext: "Redirected context",
      unattributed: "Unattributed"
    },
    window: "Context window",
    noWindow: "The Harness has not reported window usage.",
    used: "Used",
    capacity: "Window capacity",
    usedOfCapacity: "Used / total capacity",
    remainingCapacity: "Remaining capacity",
    overCapacity: "Over capacity",
    includesBuffer: "Includes compaction reserve",
    fromHarness: "Reported by Harness",
    fromGateway: "Counted by gateway",
    fromModelService: "Reported by model service",
    configuredWindow: "Capacity from model settings",
    windowHistory: "Window usage by turn",
    usedTokens: "Tokens in use",
    turn: (n) => `Turn ${n}`,
    recent: "Latest model request",
    tools: "Available tools",
    messagesCount: (n, count) => `${n} chat ${count === 1 ? "message" : "messages"}`,
    toolsCount: (n, count) => `${n} available ${count === 1 ? "tool" : "tools"}`,
    skillsCount: (n, count) => `${n} ${count === 1 ? "skill" : "skills"}`,
    submitted: "Sent to the model service",
    record: "Session history",
    fresh: "Last fresh context",
    toolActivity: "Tool calls in this chat",
    unknownTool: "Unnamed tool",
    noCalls: "No tool calls recorded in this chat yet.",
    calls: (n, count) => `${n} ${count === 1 ? "call" : "calls"}`,
    callCount: (n, count) => `${n} ${count === 1 ? "call" : "calls"}`,
    failures: (n, count) => `${n} ${count === 1 ? "failure" : "failures"}`,
    longest: (time) => `Longest measured call ${time}`,
    totalTime: (time) => `Total ${time}`,
    jumpFailed: "View failure",
    jumpSlowest: "View slowest",
    more: (n, count) => `${n} more ${count === 1 ? "tool" : "tools"}`,
    vitalsTitle: "Session overview",
    turnsLabel: "Turns",
    stepsLabel: "Steps",
    toolCallsLabel: "Tool calls",
    subagentsLabel: "Subagents",
    compactionsLabel: "Compactions",
    resetsLabel: "Resets",
    tokenComposition: "Tokens and cache efficiency",
    totalTokens: "Total tokens",
    cacheHit: (rate) => `Cache hit ${rate}`,
    reportedCost: "Reported cost",
    costNote: "Reported by upstream, not a bill",
    timingTitle: "Time and throughput",
    activeTime: "Active time",
    streamRate: (rate) => `${rate} tok/s`,
    modelTime: "Model output",
    reasoningTime: "Reasoning",
    toolExecTime: "Tool execution",
    approvalWaitTime: "Approval wait",
    stepTimeline: "Window usage by step",
    stepCount: (n, count) => `${n} ${count === 1 ? "step" : "steps"}`,
    modeTotal: "Total",
    modeDelta: "Delta",
    stepLabel: (n) => `Step ${n}`,
    turnStep: (turn, step) => `Turn ${turn} · Step ${step}`,
    stepIncrease: "Step increase",
    stepDecrease: "Step drop",
    latestStep: "Latest step",
    locateTurn: (n) => `Locate turn ${n} in chat`,
    returnLatestStep: "Return to latest step",
    commandsTitle: "Command runs",
    commandRuns: (n, count) => `${n} ${count === 1 ? "run" : "runs"}`,
    slowCommands: (n, count) => `${n} slow ${count === 1 ? "run" : "runs"}`,
    filterAll: "All",
    filterFailed: "Failed",
    filterSlow: "Slow",
    exitCode: (code) => `Exit ${code}`,
    moreCommands: (n, count) => `${n} more command ${count === 1 ? "run" : "runs"}`,
    filesTitle: "File activity",
    fileCount: (n, count) => `${n} ${count === 1 ? "file" : "files"}`,
    fileTypesCount: (n, count) => `${n} file ${count === 1 ? "type" : "types"}`,
    filterModified: "Modified",
    filterRead: "Read",
    filterSearch: "Search",
    filterFilesPlaceholder: "Filter file path…",
    opReads: (n) => `R ${n}`,
    opWrites: (n) => `W ${n}`,
    opSearches: (n) => `S ${n}`,
    opRedundant: (n) => `Re-read ×${n}`,
    filterRedundant: "Re-read",
    moreFiles: (n, count) => `${n} more file ${count === 1 ? "entry" : "entries"}`,
    subagentStatus: {
      running: "Running",
      waiting: "Waiting",
      done: "Done",
      failed: "Failed",
      cancelled: "Cancelled",
      unknown: "Unknown"
    },
    diagnosticsTitle: "Execution quality & signal acquisition",
    diagAcquisition: "Signal acquisition",
    diagExecution: "Execution loop",
    diagHygiene: "Payload signal-to-noise",
    filesTouchSummary: (readFiles, modFiles) => `Read ${readFiles} files · Edited ${modFiles}`,
    opsTouchSummary: (reads, writes) => `${reads} reads · ${writes} edits`,
    searchCount: (n, count) => `${n} ${count === 1 ? "search" : "searches"}`,
    zeroRedundant: "No redundant reads",
    redundantReadsCount: (n, count) => `${n} redundant ${count === 1 ? "re-read" : "re-reads"}`,
    failedLookupsCount: (n, count) => `${n} failed ${count === 1 ? "lookup" : "lookups"}`,
    firstTryRate: (rate, ok, total) => `Success ${rate} (${ok}/${total})`,
    allFirstTry: "Passed on first try",
    unresolvedFail: "Unrecovered trailing failure",
    failStreak: (n, count) => `${n} consecutive ${count === 1 ? "failure" : "failures"}`,
    selfHealed: (n, count) => `Recovered from ${n} ${count === 1 ? "failure" : "failures"}`,
    jumpFailure: "Locate failure",
    slowSummary: (n, maxText) => `${n} slow · max ${maxText}`,
    effectivePayloadRate: (rate) => `Effective payload ${rate}`,
    cleanPayload: "Zero failed or redundant bytes",
    noisePayload: (bytesText) => `Noise & errors ${bytesText}`,
    largestSingleOutput: (bytesText) => `Largest item ${bytesText}`,
    lineCount: (n, count) => `${n} ${count === 1 ? "line" : "lines"}`,
    thinkingShare: (rate) => `Thinking ${rate} of output`,
    anatomyTitle: "Active context anatomy",
    anatomyBasis: "Active context payload · UTF-8",
    activeSinceTurn: (n) => `Since reset at turn ${n}`,
    viewTreemap: "Treemap",
    viewTree: "Categories",
    catToolOutputs: "Tool outputs",
    catToolSchemas: "Tool definitions",
    catReasoning: "Reasoning",
    catAssistant: "Agent replies",
    catUserAndRefs: "User prompts & refs",
    catInstructions: "Instructions & skills",
    entryAgentBrief: "Agent instructions",
    entryInstructions: "System instructions",
    entrySkills: "Active skills",
    entrySchemas: (n, count) => `${n} tool ${count === 1 ? "definition" : "definitions"}`,
    otherEntries: (n, count) => `${n} other ${count === 1 ? "item" : "items"}`,
    itemCount: (n, count) => `${n} ${count === 1 ? "item" : "items"}`,
    statusFailed: "Failed",
    statusRedundant: "Redundant read",
    locateInChat: "Locate in chat",
    openFilePreview: "Open file",
    phaseRibbonLabel: "Execution timeline",
    phaseStart: "0s",
    totalShort: "Total",
    failedToolTime: "Failed call",
    milestoneSpike: (n) => `Peak +Δ #${n}`,
    milestoneCompacted: (n) => `Compacted #${n}`,
    milestoneSlow: (n) => `Slowest #${n}`,
    milestoneFailed: (n) => `Failed #${n}`,
    milestoneReset: (n) => `Reset #${n}`,
    stepActionsLabel: "Actions in this step",
    turnShort: (n) => `T${n}`
  }
};

// src/styles.ts
var styles = `
.context-insights {
  container-type: inline-size;
  box-sizing: border-box;
  width: 100%;
  font-variant-numeric: tabular-nums;
  color: var(--ink);

  .context-insights-grid {
    display: grid;
    align-content: start;
    gap: var(--sp-16);
    padding: var(--sp-16);
  }
  .context-insights-grid > section {
    min-width: 0;
    padding: var(--sp-12);
    border: 1px solid var(--line);
    border-radius: var(--r-12);
    background: var(--canvas);
  }
  h3 { margin: 0 0 var(--sp-8); font-size: var(--fs-heading); font-weight: 600; line-height: var(--lh-heading); }
  h4 { margin: 0; font-size: var(--fs-caption); font-weight: 500; line-height: var(--lh-caption); color: var(--muted); }
  :where(p) { margin: 0; color: var(--muted); font-size: var(--fs-caption); line-height: var(--lh-caption); }
  :where(dl, dd) { margin: 0; }
  details { margin-top: var(--sp-8); }
  summary {
    width: fit-content;
    padding-block: var(--sp-6);
    color: var(--ink-2);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    cursor: pointer;
  }
  summary:hover { color: var(--ink); }
  summary:focus-visible { outline: 1px solid var(--ink); outline-offset: 2px; }
  .context-loading-note {
    padding: var(--sp-6) var(--sp-10);
    border-radius: var(--r-8);
    background: var(--sunken);
    color: var(--muted);
    font-size: var(--fs-caption);
  }
  .context-heading, .context-section-heading, .context-step-nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--sp-4) var(--sp-12);
    color: var(--muted);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  :is(.context-heading, .context-section-heading) { margin-bottom: var(--sp-12); }
  :is(.context-heading, .context-section-heading) h3 { margin: 0; color: var(--ink); }
  .context-title-row {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-6);
    min-width: 0;
  }
  .context-badge {
    display: inline-flex;
    align-items: center;
    padding: var(--sp-2) var(--sp-6);
    border-radius: var(--r-6);
    background: var(--sunken);
    color: var(--ink-2);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    font-weight: 500;
    white-space: nowrap;
  }
  .context-badge-ok { color: var(--green); }
  .context-badge-warn { color: var(--amber); }
  .context-badge-err { color: var(--red); }
  .context-code-tag {
    display: inline-flex;
    align-items: center;
    padding: var(--sp-2) var(--sp-6);
    border-radius: var(--r-4);
    background: var(--sunken);
    color: var(--ink-2);
    font-family: var(--mono);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    white-space: nowrap;
  }
  .context-kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 84px), 1fr));
    gap: var(--sp-8);
  }
  .context-kpi-card {
    padding: var(--sp-8) var(--sp-10);
    border-radius: var(--r-8);
    background: var(--sunken);
  }
  .context-kpi-card dt {
    color: var(--muted);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
  }
  .context-kpi-card dd {
    margin-top: var(--sp-2);
    color: var(--ink);
    font-size: var(--fs-ui);
    line-height: var(--lh-ui);
    font-weight: 600;
  }
  .context-vitals-split {
    display: grid;
    gap: var(--sp-12);
    margin-top: var(--sp-12);
  }
  .context-subcard {
    display: grid;
    gap: var(--sp-8);
    padding-top: var(--sp-12);
    border-top: 1px solid var(--line);
  }
  .context-subcard-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
    font-size: var(--fs-caption);
    color: var(--muted);
  }
  .context-subcard-hero {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-6) var(--sp-8);
    font-size: var(--fs-caption);
    color: var(--muted);
  }
  .context-subcard-hero strong {
    color: var(--ink);
    font-size: var(--fs-heading);
    line-height: var(--lh-heading);
    font-weight: 600;
  }
  .context-mode-switch, .context-pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-4);
  }
  .context-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-2) var(--sp-8);
    border: 1px solid var(--line);
    border-radius: var(--r-full);
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: var(--fs-meta);
    line-height: var(--lh-caption);
    cursor: pointer;
  }
  .context-pill:hover { background: var(--hover); color: var(--ink); }
  .context-pill:focus-visible { outline: 1px solid var(--ink); outline-offset: 2px; }
  .context-pill[aria-pressed='true'] {
    border-color: var(--line-strong);
    background: var(--sunken);
    color: var(--ink);
    font-weight: 600;
  }
  .context-pill-count { color: var(--muted); font-weight: 400; }
  .context-step-detail {
    display: grid;
    gap: var(--sp-6);
    margin-top: var(--sp-10);
    padding: var(--sp-10);
    border-radius: var(--r-8);
    background: var(--sunken);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-step-detail-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
    color: var(--muted);
  }
  .context-step-detail-head strong { color: var(--ink); font-weight: 600; }
  .context-step-detail-figures {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-4) var(--sp-10);
    color: var(--muted);
  }
  .context-step-reading { color: var(--ink); font-weight: 500; }
  .context-delta-up { color: var(--ink-2); font-weight: 500; }
  .context-delta-down { color: var(--green); font-weight: 500; }
  .context-step-tokens { color: var(--muted); }
  .context-filter-bar {
    display: grid;
    gap: var(--sp-8);
    margin-bottom: var(--sp-10);
  }
  .context-search-input {
    box-sizing: border-box;
    width: 100%;
    padding: var(--sp-6) var(--sp-10);
    border: 1px solid var(--line);
    border-radius: var(--r-8);
    background: var(--sunken);
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-search-input:focus-visible { outline: 1px solid var(--ink); outline-offset: 1px; }
  .context-activity-rows {
    display: grid;
    gap: var(--sp-4);
  }
  .context-activity-button, .context-activity-static {
    box-sizing: border-box;
    display: grid;
    gap: var(--sp-4);
    width: 100%;
    padding: var(--sp-8);
    border: 1px solid var(--line);
    border-radius: var(--r-8);
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    text-align: start;
  }
  .context-activity-button { cursor: pointer; }
  .context-activity-button:hover { background: var(--hover); }
  .context-activity-button:focus-visible { outline: 1px solid var(--ink); outline-offset: 2px; }
  .context-activity-row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
  }
  .context-activity-meta { color: var(--muted); font-size: var(--fs-meta); }
  .context-status-dot {
    width: var(--sp-6);
    height: var(--sp-6);
    border-radius: var(--r-full);
    background: var(--faint);
  }
  .context-status-completed { background: var(--green); }
  .context-status-failed { background: var(--red); }
  .context-status-running { background: var(--amber-icon); }
  .context-command-preview {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--ink-2);
    font-family: var(--mono);
    font-size: var(--fs-meta);
  }
  .context-file-row {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--sp-6) var(--sp-8);
  }
  .context-file-row-main {
    display: flex;
    align-items: center;
    gap: var(--sp-6);
    min-width: 0;
  }
  .context-file-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--mono);
    font-size: var(--fs-meta);
  }
  .context-file-row-stats {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sp-6);
  }
  .context-diff-stat {
    font-family: var(--mono);
    font-size: var(--fs-meta);
    white-space: nowrap;
  }
  .context-diff-add { color: var(--green); }
  .context-diff-del { color: var(--red); }
  .context-history-figure, .context-legacy-request-figure {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--sp-8);
    color: var(--muted);
    font-size: var(--fs-caption);
  }
  .context-history-figure strong, .context-legacy-request-figure strong { color: var(--ink); font-weight: 600; }
  .context-history-figure strong { font-size: var(--fs-hero); line-height: var(--lh-hero); }
  .context-legacy-request-figure strong { font-size: var(--fs-title); }
  .context-step-nav { margin-top: var(--sp-6); }
  .context-step-selector { display: inline-flex; align-items: center; gap: var(--sp-4); color: var(--ink-2); }
  .context-step-selector button > span { font-size: var(--fs-title); }
  .context-counts > div {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-12);
    padding-block: var(--sp-6);
    border-bottom: 1px solid var(--line);
    font-size: var(--fs-ui);
    line-height: var(--lh-ui);
  }
  .context-counts dt { color: var(--ink-2); }
  .context-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 88px), 1fr)); gap: var(--sp-8); margin-top: var(--sp-16); }
  .context-metrics dt { color: var(--muted); font-size: var(--fs-caption); line-height: var(--lh-caption); }
  .context-metrics dd { margin-top: var(--sp-4); font-size: var(--fs-ui); line-height: var(--lh-ui); font-weight: 500; overflow-wrap: anywhere; }
  .context-composition .ui-share-parts { gap: var(--sp-6); }
  .context-composition .ui-share-percent { color: var(--ink-2); }
  .context-report-time, .context-request-note { margin-top: var(--sp-8); }
  .context-request-actions { display: flex; justify-content: space-between; align-items: baseline; gap: var(--sp-4) var(--sp-12); flex-wrap: wrap; }
  .context-request-actions > details[open] { flex-basis: 100%; }
  table { width: 100%; border-collapse: collapse; margin: var(--sp-4) 0 var(--sp-8); font-size: var(--fs-caption); }
  :is(td, th) { padding: var(--sp-4) var(--sp-6); text-align: end; font-weight: 400; border-bottom: 1px solid var(--line); }
  :is(td, th):first-child { padding-inline-start: 0; text-align: start; }
  :is(td, th):last-child { padding-inline-end: 0; }
  thead { color: var(--muted); }
  .context-tool-composition {
    display: flex;
    height: var(--sp-10);
    margin-block: var(--sp-8);
    overflow: hidden;
    border-radius: var(--r-full);
  }
  .context-tool-composition > span + span { box-shadow: inset 1px 0 var(--canvas); }
  .context-tool-rows { margin: 0; padding: 0; list-style: none; }
  .context-tool-rows li {
    display: grid;
    grid-template-columns: var(--sp-8) minmax(0, 1fr) auto minmax(6ch, auto);
    align-items: center;
    gap: var(--sp-2) var(--sp-8);
    padding-block: var(--sp-8);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-tool-rows li + li { border-top: 1px solid var(--line); }
  .context-tool-rows bdi { overflow-wrap: anywhere; }
  .context-tool-rows strong { font-weight: 600; }
  .context-tool-share { color: var(--muted); text-align: end; }
  .context-tool-rows small { grid-column: 2 / -1; color: var(--muted); font-size: inherit; }
  .context-tool-failed-count { color: var(--red); }
  .context-tool-jumps {
    grid-column: 2 / -1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-6);
    margin-top: var(--sp-2);
  }
  .context-tool-total-ms { color: var(--muted); font-size: var(--fs-meta); }
  .context-inline-jump {
    padding: var(--sp-2) var(--sp-6);
    border: 1px solid var(--line);
    border-radius: var(--r-6);
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    cursor: pointer;
  }
  .context-inline-jump:hover { background: var(--hover); color: var(--ink); }
  .context-inline-jump:focus-visible { outline: 1px solid var(--ink); outline-offset: 2px; }
  .context-inline-jump-err { color: var(--red); border-color: var(--red-line); }
  .context-inline-jump-warn { color: var(--amber); border-color: var(--amber-line); }
  .context-window-figure {
    display: grid;
    gap: var(--sp-8);
  }
  .context-window-figures {
    display: flex;
    justify-content: flex-start;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-4) var(--sp-8);
    color: var(--muted);
    font-size: var(--fs-caption);
  }
  .context-window-figures strong {
    color: var(--ink);
    font-size: var(--fs-hero);
    line-height: var(--lh-hero);
    font-weight: 600;
  }
  .context-window-amounts {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--sp-8) var(--sp-12);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    overflow-wrap: anywhere;
  }
  .context-window-amounts dt, .context-window-amounts small {
    color: var(--muted);
    font-size: inherit;
  }
  .context-window-amounts dd {
    margin-top: var(--sp-2);
    color: var(--ink);
    font-weight: 500;
  }
  .context-window-amounts small { display: block; font-weight: 400; }
  .context-window-meter {
    display: flex;
    height: var(--sp-10);
    overflow: hidden;
    border-radius: var(--r-full);
    background: var(--track);
  }
  .context-window-meter > span, .context-window-choice-meter > span {
    display: block;
    flex: none;
    height: 100%;
    background: var(--chart-1);
  }
  .context-window-meter-seg {
    display: block;
    flex: none;
    height: 100%;
  }
  .context-window-meter-seg + .context-window-meter-seg {
    box-shadow: inset 1px 0 var(--canvas);
  }
  .context-window-meter-reserve {
    display: block;
    flex: none;
    height: 100%;
    margin-inline-start: auto;
    border-inline-start: 1px dashed var(--amber-icon);
    background: repeating-linear-gradient(-45deg, var(--amber-line) 0 3px, transparent 3px 6px);
  }
  .context-window-choice-meter {
    grid-column: 1 / -1;
    height: var(--sp-4);
    margin-block: var(--sp-2);
    border-radius: var(--r-full);
    overflow: hidden;
    background: var(--track);
  }
  .context-window-growth {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
    margin-block: var(--sp-8);
    color: var(--muted);
    font-size: var(--fs-caption);
  }
  .context-window-growth .ui-button {
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .window-plot-unit {
    padding-bottom: var(--sp-4);
  }
  .context-window-choices,
  .context-compactions ul,
  .context-tool-result-rows {
    display: grid;
    gap: var(--sp-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .context-window-choices {
    margin-top: var(--sp-8);
  }
  .context-window-choice,
  .context-window-missing,
  .context-tool-result,
  .context-tool-result-link {
    box-sizing: border-box;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: baseline;
    gap: var(--sp-2) var(--sp-8);
    width: 100%;
    padding: var(--sp-8);
    border: 1px solid transparent;
    border-radius: var(--r-8);
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    text-align: start;
  }
  .context-window-choice,
  .context-tool-result-link {
    cursor: pointer;
  }
  .context-window-choice:hover,
  .context-tool-result-link:hover {
    background: var(--hover);
  }
  .context-window-choice:focus-visible,
  .context-tool-result-link:focus-visible {
    outline: 1px solid var(--ink);
    outline-offset: 2px;
  }
  .context-window-choice[aria-pressed='true'] {
    border-color: var(--line);
    background: var(--hover);
    font-weight: 600;
  }
  .context-window-turn {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2) var(--sp-6);
  }
  .window-compaction-badge {
    padding-inline: var(--sp-6);
    border-radius: var(--r-6);
    background: var(--sunken);
    color: var(--ink-2);
    font-weight: 500;
    white-space: nowrap;
  }
  .context-window-choice small {
    grid-column: 1 / -1;
    color: var(--muted);
    font-size: inherit;
    font-weight: 400;
  }
  .context-window-missing {
    color: var(--muted);
  }
  .context-window-reset {
    margin-block: var(--sp-8) var(--sp-4);
    border-top: 1px dashed var(--line);
    padding-top: var(--sp-4);
    color: var(--muted);
    font-size: var(--fs-caption);
  }
  .context-window-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-4);
    margin-top: var(--sp-8);
  }
  .context-window-breakdown,
  .context-request-tools {
    display: grid;
    gap: var(--sp-12);
  }
  .context-window-breakdown h3,
  .context-request-tools h3 {
    margin-bottom: 0;
  }
  .context-window-breakdown h4,
  .context-request-tools h4 {
    margin: 0 0 var(--sp-4);
    color: var(--muted);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    font-weight: 500;
  }
  .context-window-breakdown .context-window-messages {
    margin-top: 0;
    padding-inline-start: var(--sp-12);
    border-inline-start: 1px solid var(--line);
  }
  .context-window-parts {
    margin-top: var(--sp-6);
  }
  .context-window-parts-bar {
    display: flex;
    height: var(--sp-8);
    overflow: hidden;
    border-radius: var(--r-full);
    background: var(--track);
  }
  .context-window-parts-bar > span {
    flex: none;
  }
  .context-window-parts-bar > span + span {
    box-shadow: inset 1px 0 var(--canvas);
  }
  .context-window-parts .ui-share-parts > li {
    grid-template-columns: var(--sp-8) minmax(0, 1fr) auto minmax(6ch, auto);
  }
  .context-window-parts .ui-share-name {
    display: block;
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .context-window-provider-counts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-12);
    padding-top: var(--sp-6);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    color: var(--muted);
  }
  .context-window-provider-counts dd {
    color: var(--ink);
    font-size: var(--fs-ui);
    line-height: var(--lh-ui);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .context-compactions li + li {
    border-top: 1px solid var(--line);
    margin-top: var(--sp-8);
    padding-top: var(--sp-8);
  }
  .context-compactions li .context-section-heading {
    margin-bottom: var(--sp-4);
  }
  .context-compactions li strong {
    color: var(--ink);
  }
  .context-compactions li .ui-button {
    margin-top: var(--sp-4);
  }
  .context-history .context-history-marker {
    margin-block: var(--sp-4) var(--sp-8);
  }
  .context-request-summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr));
    gap: var(--sp-8);
    margin-bottom: var(--sp-12);
  }
  .context-request-summary > div {
    padding: var(--sp-8);
    border: 1px solid var(--line);
    border-radius: var(--r-8);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-request-summary dt,
  .context-request-summary .context-net-change {
    color: var(--muted);
    font-weight: 400;
  }
  .context-request-summary dd {
    color: var(--ink);
    font-weight: 600;
  }
  .context-tool-result,
  .context-tool-result-link {
    border-color: var(--line);
    grid-template-columns: minmax(0, 1fr);
    overflow-wrap: anywhere;
  }
  .context-tool-result-link bdi {
    text-decoration: underline;
    text-underline-offset: 0.2em;
  }
  .context-tool-result span,
  .context-tool-result-link span {
    color: var(--muted);
  }
  .context-diag-list { display: grid; gap: var(--sp-8); }
  .context-diag-row {
    display: grid;
    gap: var(--sp-6);
    padding: var(--sp-8) var(--sp-10);
    border-radius: var(--r-8);
    background: var(--sunken);
  }
  .context-diag-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-diag-title { color: var(--ink); font-weight: 600; }
  .context-diag-fact { color: var(--muted); font-size: var(--fs-meta); line-height: var(--lh-meta); }
  .context-diag-signals { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-6); }
  .context-diag-row .context-badge { background: var(--tag); }
  .context-diag-row .context-inline-jump { background: var(--canvas); }
  .context-diag-row .context-inline-jump:hover { border-color: var(--line-strong); background: var(--hover); }
  .context-donut-layout {
    display: grid;
    grid-template-columns: 92px minmax(0, 1fr);
    align-items: center;
    gap: var(--sp-12);
  }
  .context-donut-box { position: relative; width: 92px; height: 92px; display: grid; place-items: center; }
  .context-donut-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: var(--sp-8);
    text-align: center;
    pointer-events: none;
  }
  .context-donut-center strong {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--ink);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    font-weight: 600;
  }
  .context-donut-center span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
  }
  .context-donut-legend {
    display: grid;
    gap: var(--sp-4);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-donut-legend li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-8);
    min-width: 0;
  }
  .context-donut-legend-name {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-6);
    min-width: 0;
    color: var(--ink-2);
  }
  .context-donut-legend-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .context-donut-legend-vals {
    display: inline-flex;
    align-items: baseline;
    gap: var(--sp-6);
    flex: none;
    color: var(--ink);
    font-weight: 500;
  }
  .context-donut-legend-pct { min-width: 4.5ch; text-align: end; color: var(--muted); font-weight: 400; }
  .context-phase-ribbon-wrap { display: grid; gap: var(--sp-4); margin-top: var(--sp-4); }
  .context-phase-ribbon {
    display: flex;
    height: var(--sp-10);
    overflow: hidden;
    border-radius: var(--r-4);
    background: var(--track);
  }
  .context-phase-slice { display: block; min-width: var(--sp-2); height: 100%; padding: 0; border: 0; }
  .context-phase-slice + .context-phase-slice { box-shadow: inset 1px 0 var(--canvas); }
  .context-phase-slice-btn { cursor: pointer; }
  .context-phase-slice-btn:focus-visible { outline: 1px solid var(--ink); outline-offset: -1px; }
  .context-phase-ticks {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: var(--muted);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
  }
  .context-anatomy-caption { margin-bottom: var(--sp-8); }
  .context-treemap-stage {
    position: relative;
    width: 100%;
    height: 168px;
    overflow: hidden;
    border-radius: var(--r-8);
    background: var(--sunken);
  }
  .context-treemap-cell {
    --treemap-hue: var(--faint);
    position: absolute;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
    padding: var(--sp-4) var(--sp-6);
    border: 0;
    border-inline-start: 3px solid var(--treemap-hue);
    box-shadow: inset 0 0 0 1px var(--canvas);
    background: color-mix(in srgb, var(--treemap-hue) 15%, var(--sunken));
    color: var(--ink);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .context-treemap-cell:hover { background: color-mix(in srgb, var(--treemap-hue) 24%, var(--sunken)); }
  .context-treemap-cell[data-status='failed'] {
    border-inline-start-color: var(--red);
    background: color-mix(in srgb, var(--red) 16%, var(--sunken));
  }
  .context-treemap-cell[data-status='failed']:hover { background: color-mix(in srgb, var(--red) 24%, var(--sunken)); }
  .context-treemap-cell[data-status='redundant'] {
    border-inline-start-color: var(--amber-icon);
    background: color-mix(in srgb, var(--amber-icon) 14%, var(--sunken));
  }
  .context-treemap-cell[data-status='redundant']:hover { background: color-mix(in srgb, var(--amber-icon) 22%, var(--sunken)); }
  .context-treemap-cell[aria-pressed='true'] {
    z-index: 2;
    box-shadow: inset 0 0 0 1.5px var(--ink), inset 0 0 0 2.5px var(--canvas);
  }
  .context-treemap-cell:focus-visible { z-index: 3; outline: 2px solid var(--ink); outline-offset: -2px; }
  .context-treemap-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    font-weight: 600;
  }
  .context-treemap-size {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--ink-2);
    font-family: var(--mono);
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
  }
  .context-anatomy-legend {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-6) var(--sp-12);
    margin: var(--sp-8) 0 0;
    padding: 0;
    list-style: none;
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    color: var(--ink-2);
  }
  .context-anatomy-legend li { display: inline-flex; align-items: center; gap: var(--sp-4); }
  .context-anatomy-legend-pct { color: var(--muted); }
  .context-treemap-inspector {
    display: grid;
    gap: var(--sp-6);
    margin-top: var(--sp-8);
    padding: var(--sp-8) var(--sp-10);
    border-radius: var(--r-8);
    background: var(--sunken);
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
  }
  .context-treemap-inspector-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
  }
  .context-anatomy-tree { display: grid; gap: var(--sp-6); }
  .context-anatomy-cat { overflow: hidden; border: 1px solid var(--line); border-radius: var(--r-8); }
  .context-anatomy-cat-btn {
    box-sizing: border-box;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4) var(--sp-8);
    width: 100%;
    padding: var(--sp-8) var(--sp-10);
    border: 0;
    background: var(--sunken);
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-caption);
    line-height: var(--lh-caption);
    text-align: start;
    cursor: pointer;
  }
  .context-anatomy-cat-btn:hover { background: var(--hover); }
  .context-anatomy-cat-btn:focus-visible { outline: 1px solid var(--ink); outline-offset: -1px; }
  .context-anatomy-entries { display: grid; gap: var(--sp-4); padding: var(--sp-6); border-top: 1px solid var(--line); }
  .context-milestone-strip { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-4); margin-bottom: var(--sp-8); }
  .context-turn-band { display: flex; gap: var(--sp-2); margin-top: var(--sp-4); }
  .context-turn-band-seg {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: var(--sp-2) var(--sp-4);
    border: 1px solid var(--line);
    border-radius: var(--r-4);
    background: var(--sunken);
    color: var(--muted);
    font: inherit;
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    text-align: center;
    cursor: pointer;
  }
  .context-turn-band-seg:hover { background: var(--hover); color: var(--ink); }
  .context-turn-band-seg[aria-pressed='true'] { border-color: var(--line-strong); color: var(--ink); font-weight: 600; }
  .context-turn-band-seg:focus-visible { outline: 1px solid var(--ink); outline-offset: 1px; }
  .context-step-actions { display: grid; gap: var(--sp-4); padding-top: var(--sp-6); border-top: 1px solid var(--line); }
  .context-step-action-row {
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-8);
    width: 100%;
    padding: var(--sp-4) var(--sp-6);
    border: 1px solid var(--line);
    border-radius: var(--r-6);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-meta);
    line-height: var(--lh-meta);
    text-align: start;
  }
  .context-step-action-btn { cursor: pointer; }
  .context-step-action-btn:hover { background: var(--hover); }
  .context-step-action-btn:focus-visible { outline: 1px solid var(--ink); outline-offset: 1px; }
}
@container (min-width: 680px) {
  .context-insights .context-insights-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-flow: row dense;
    align-items: start;
  }
  .context-insights .context-insights-grid > .context-span-full,
  .context-insights .context-insights-grid > .context-vitals-section {
    grid-column: 1 / -1;
  }
  .context-insights .context-vitals-split {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-16);
  }
  .context-insights .context-subcard {
    padding-top: 0;
    padding-inline-start: var(--sp-12);
    border-top: 0;
    border-inline-start: 1px solid var(--line);
  }
  .context-insights .context-subcard:first-child {
    padding-inline-start: 0;
    border-inline-start: 0;
  }
}
@media (hover: none) {
  .context-insights .context-history .ui-chart-tip,
  .context-insights .context-step-timeline .ui-chart-tip { display: none; }
}
`;

// src/panel.ts
function reportTime({ h, fmt }, label, at) {
  return h("p", { className: "context-report-time" }, label, " · ", h("time", { dateTime: at }, fmt.time(at)));
}
function countRows({ h }, entries, className = "context-counts") {
  return h(
    "dl",
    { className },
    entries.map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, value)))
  );
}
function latestRequest(env, request) {
  const { h, t, fmt, counted } = env;
  return h(
    "section",
    null,
    h("h3", null, t.recent),
    h(
      env.fragment,
      null,
      request.inputTokens !== void 0 && h(
        "div",
        { className: "context-legacy-request-figure" },
        h("strong", null, fmt.tokens(request.inputTokens)),
        h("span", null, t.input)
      ),
      h(
        "p",
        null,
        [
          counted("messagesCount", request.userMessages + request.assistantMessages),
          counted("toolsCount", request.tools),
          ...request.skills ? [counted("skillsCount", request.skills)] : []
        ].join(" · ")
      ),
      reportTime(env, t.submitted, request.at),
      h(
        "details",
        { className: "context-request-details" },
        h("summary", null, t.detail),
        countRows(
          env,
          sources.slice(1).map(([label, , key]) => [key === "tools" ? t.tools : t[label], fmt.number(request[key])]).concat([[t.images, fmt.number(request.images)]])
        ),
        request.creator && h("p", null, t.creator)
      )
    )
  );
}
function windowUsage(env, report, breakdown, anatomy) {
  const { h, t, fmt } = env;
  const { used, size } = report;
  if (used === void 0 || !(size !== void 0 && size > 0)) {
    return countRows(env, [
      [t.used, used === void 0 ? t.missing : fmt.tokens(used)],
      [t.capacity, size === void 0 ? t.missing : fmt.tokens(size)]
    ]);
  }
  const share = used / size;
  const clampedShare = Math.min(share, 1);
  const percent = fmt.percent(share);
  const value = windowReading(fmt, used, size);
  const remaining = size - used;
  const unusedParts = breakdown?.categories.filter((part) => part.kind === "free" || part.kind === "buffer");
  const bufferTokens = breakdown?.categories.filter((part) => part.kind === "buffer" && part.tokens > 0).reduce((acc, part) => acc + part.tokens, 0);
  const reserveShare = bufferTokens && bufferTokens > 0 && used + bufferTokens <= size ? Math.min(1 - clampedShare, bufferTokens / size) : 0;
  const includesBuffer = unusedParts?.some((part) => part.kind === "buffer" && part.tokens > 0) && sumParts(unusedParts) === remaining;
  const breakdownUsedParts = breakdown ? categoryParts(
    breakdown.categories.filter((part) => part.kind === "used" && part.tokens > 0),
    t
  ) : [];
  const breakdownUsedSum = sumParts(breakdownUsedParts);
  const subSegments = breakdownUsedParts.length > 0 && used > 0 && breakdownUsedSum <= used ? [
    ...breakdownUsedParts.map((part) => ({
      key: part.label,
      widthPct: part.tokens / used * clampedShare * 100,
      color: partColor(part)
    })),
    ...breakdownUsedSum < used ? [{ key: "__unclassified__", widthPct: (used - breakdownUsedSum) / used * clampedShare * 100, color: "var(--faint)" }] : []
  ] : anatomy && anatomy.totalBytes > 0 && anatomy.categories.length > 1 ? anatomy.categories.map((cat) => ({
    key: cat.id,
    widthPct: cat.bytes / anatomy.totalBytes * clampedShare * 100,
    color: anatomyColor(cat.id)
  })) : void 0;
  return h(
    "div",
    { className: "context-window-figure" },
    h("div", { className: "context-window-figures" }, h("strong", null, percent), h("span", null, t.used)),
    h(
      "span",
      {
        className: "context-window-meter",
        role: "meter",
        "aria-label": t.window,
        "aria-valuemin": 0,
        "aria-valuemax": size,
        "aria-valuenow": Math.min(used, size),
        "aria-valuetext": `${value} · ${percent}`
      },
      subSegments ? subSegments.map(
        (seg) => h("i", {
          key: seg.key,
          className: "context-window-meter-seg",
          style: { width: `${seg.widthPct}%`, background: seg.color }
        })
      ) : h("span", { style: { width: `${clampedShare * 100}%` } }),
      reserveShare > 0 && h("i", {
        className: "context-window-meter-reserve",
        title: t.buffer,
        style: { width: `${reserveShare * 100}%` }
      })
    ),
    countRows(
      env,
      [
        [t.usedOfCapacity, value],
        [
          remaining < 0 ? t.overCapacity : t.remainingCapacity,
          h(env.fragment, null, fmt.tokens(Math.abs(remaining)), includesBuffer && h("small", null, t.includesBuffer))
        ]
      ],
      "context-window-amounts"
    )
  );
}
function windowParts(env, parts, denominator, className = "") {
  const { h, fmt } = env;
  return h(
    "div",
    { className: `context-window-parts ${className}` },
    denominator && denominator > 0 ? h(
      "div",
      { className: "ui-share" },
      h(
        "div",
        { className: "context-window-parts-bar", "aria-hidden": true },
        parts.filter((part) => part.tokens > 0).map(
          (part) => h("span", { key: part.label, style: { width: `${part.tokens / denominator * 100}%`, background: partColor(part) } })
        )
      ),
      h(
        "ul",
        { className: "ui-share-parts" },
        parts.map(
          (part) => h(
            "li",
            { key: part.label },
            h("i", { className: "ui-chart-swatch", "aria-hidden": true, style: { background: partColor(part) } }),
            h("span", { className: "ui-share-name" }, part.label),
            h("span", { className: "ui-share-value" }, fmt.tokens(part.tokens)),
            h("span", { className: "ui-share-percent" }, fmt.partPercent(part.tokens / denominator))
          )
        )
      )
    ) : countRows(
      env,
      parts.map((part) => [part.label, fmt.tokens(part.tokens)])
    )
  );
}
function windowBreakdown(env, { used, size }, breakdown) {
  const { h, t, fmt } = env;
  const categories = breakdown.categories;
  const usedParts = categoryParts(
    categories.filter((category) => category.kind === "used"),
    t
  );
  const classified = sumParts(usedParts);
  const usedDenominator = used !== void 0 && classified <= used ? used : void 0;
  const usedCaption = [
    ...used === void 0 ? [] : [t.usedTotal(fmt.tokens(used))],
    ...classified === used ? [] : [t.classified(fmt.tokens(classified))]
  ].join(" · ");
  const messageCategory = categories.filter((category) => category.kind === "used" && category.id === "messages");
  const messageTotal = messageCategory.length > 0 ? sum(messageCategory.map((category) => category.tokens)) : void 0;
  const messageParts = Object.entries(t.messageParts).flatMap(([field, label], series) => {
    const tokens = breakdown.messageBreakdown?.[field];
    return tokens === void 0 ? [] : [{ label, tokens, series }];
  });
  const hasMessageParts = messageParts.length > 0;
  const itemized = sumParts(messageParts);
  const messageDenominator = messageTotal !== void 0 && itemized <= messageTotal ? messageTotal : void 0;
  if (messageDenominator !== void 0 && itemized < messageDenominator) {
    messageParts.push({ label: t.unitemized, tokens: messageDenominator - itemized });
  }
  const freeParts = categoryParts(
    categories.filter((category) => category.kind === "free"),
    t
  );
  const bufferParts = categoryParts(
    categories.filter((category) => category.kind === "buffer"),
    t
  );
  const free = sumParts(freeParts);
  const buffer = sumParts(bufferParts);
  const capacityComplete = used !== void 0 && size !== void 0 && size > 0 && freeParts.length > 0 && bufferParts.length > 0 && used + free + buffer === size;
  const capacityParts = capacityComplete ? [
    { label: t.used, tokens: used, series: 0 },
    { label: t.free, tokens: free },
    { label: t.buffer, tokens: buffer, series: 1 }
  ] : [...freeParts, ...bufferParts];
  const deferredParts = categoryParts(
    categories.filter((category) => category.kind === "deferred"),
    t
  );
  const provider = breakdown.providerUsage;
  return h(
    "section",
    { className: "context-window-breakdown" },
    h("h3", null, t.breakdown),
    usedParts.length > 0 && h(
      "div",
      null,
      h("h4", null, t.usedCategories),
      h("p", null, usedCaption),
      windowParts(env, usedParts, usedDenominator, "context-window-used-parts")
    ),
    hasMessageParts && h(
      "details",
      { className: "context-window-messages" },
      h("summary", null, t.messageBreakdown),
      messageTotal !== void 0 && h("p", null, t.messageTotal(fmt.tokens(messageTotal))),
      windowParts(env, messageParts, messageDenominator, "context-window-message-parts")
    ),
    capacityParts.length > 0 && h(
      "div",
      null,
      h("h4", null, t.capacityParts),
      size !== void 0 && h("p", null, t.capacityTotal(fmt.tokens(size))),
      windowParts(env, capacityParts, capacityComplete ? size : void 0, "context-window-capacity-parts")
    ),
    deferredParts.length > 0 && h("div", null, h("h4", null, t.deferred), h("p", null, t.deferredNote), windowParts(env, deferredParts, void 0)),
    provider && h(
      "div",
      null,
      h("h4", null, t.providerUsage),
      h("p", null, t.providerSource),
      countRows(
        env,
        [
          [t.providerInput, fmt.number(provider.inputTokens)],
          [t.providerOutput, fmt.number(provider.outputTokens)]
        ],
        "context-window-provider-counts"
      )
    )
  );
}
function windowChoices({ h, t, fmt, counted }, rows, chosen, select, resets, completedCompactions) {
  return h(
    "ol",
    { className: "context-window-choices" },
    rows.map((row) => {
      const { turn, window, delta } = row;
      const title = h(
        "span",
        { className: "context-window-turn" },
        counted("turn", turn.number),
        completedCompactions.has(turn.ref) && h("span", { className: "window-compaction-badge" }, t.compacted)
      );
      return h(
        "li",
        { key: turn.ref },
        resets.has(turn.number) && h("div", { className: "context-window-reset" }, t.reset),
        window ? h(
          "button",
          { type: "button", className: "context-window-choice", "aria-pressed": row === chosen, onClick: () => select(row) },
          title,
          h("span", null, windowReading(fmt, window.used, window.size)),
          window.size > 0 && h(
            "span",
            { className: "context-window-choice-meter", "aria-hidden": true },
            h("span", { style: { width: `${Math.min(window.used / window.size, 1) * 100}%` } })
          ),
          delta !== void 0 && h("small", null, t.windowDelta(fmt.signedTokens(delta)))
        ) : h("div", { className: "context-window-missing" }, title, h("span", null, t.missing))
      );
    })
  );
}
function compactionHistory(env, events, revealTurn) {
  const { h, ui, t, fmt, counted } = env;
  return h(
    "section",
    { className: "context-compactions" },
    h("h3", null, t.compaction),
    h(
      "ul",
      null,
      events.toReversed().map(({ at, turn, source, status, trigger, beforeTokens, afterTokens, durationMs }, index) => {
        const readings = [];
        if (beforeTokens !== void 0) readings.push([t.before, fmt.tokens(beforeTokens)]);
        if (afterTokens !== void 0) readings.push([t.after, fmt.tokens(afterTokens)]);
        if (durationMs !== void 0) readings.push([t.compactionDuration, fmt.duration(durationMs)]);
        return h(
          "li",
          { key: `${at}-${index}` },
          h(
            "div",
            { className: "context-section-heading" },
            h("strong", null, t.compactionStatus[status]),
            h("time", { dateTime: at }, fmt.time(at))
          ),
          h(
            "p",
            null,
            [sourceLabel(t, source), ...trigger ? [t[trigger]] : [], ...turn ? [counted("turn", turn.number)] : []].join(" · ")
          ),
          readings.length > 0 && countRows(env, readings),
          turn && revealTurn && h(ui.Button, { variant: "ghost", onClick: () => revealTurn(turn.ref) }, counted("viewTurn", turn.number))
        );
      })
    )
  );
}
function windowHistory(env, context, revealTurn, revealTool, revealFile, pinned, setPinned, stepState, anatomyState) {
  const { window: latest, windows, windowSteps, events = [] } = context;
  const { h, ui, t, fmt, fragment, counted } = env;
  const reports = windows.filter((row) => row.window);
  const latestSample = reports.at(-1);
  const pinnedSample = reports.find((row) => row.turn.ref === pinned);
  const latestReading = latestSample?.window;
  const sameLatest = latestReading && latest && latestReading.at === latest.at && latestReading.used === latest.used && latestReading.size === latest.size && latestReading.source === latest.source && latestReading.epoch === latest.epoch;
  const chosen = pinnedSample ?? (!latest || sameLatest ? latestSample : void 0);
  const report = pinnedSample?.window ?? latest ?? latestReading;
  const focusedTurn = chosen?.turn;
  const breakdown = report?.source === "claude-sdk" ? chosen?.window?.breakdown ?? report.breakdown : void 0;
  const resets = new Set(events.flatMap((event) => event.kind === "reset" && event.turn ? [event.turn.number] : []));
  const compactions = events.filter((event) => event.kind === "compaction");
  const completedCompactions = new Set(compactions.flatMap((event) => event.status === "completed" && event.turn ? [event.turn.ref] : []));
  const largestGrowth = reports.reduce((largest, row) => row.delta > (largest?.delta ?? 0) ? row : largest, void 0);
  const points = windows.flatMap(({ turn, window, delta }, index) => {
    const point = { key: turn.ref, label: fmt.number(turn.number), title: counted("turn", turn.number), value: window?.used };
    return window && windows[index - 1]?.window && delta === void 0 ? [{ key: `gap-${turn.ref}`, label: "" }, point] : [point];
  });
  const firstRecent = reports.length > 3 ? Math.max(0, windows.indexOf(reports.at(-3))) : 0;
  const choose = (row) => setPinned(row === latestSample && (!latest || sameLatest) ? void 0 : row.turn.ref);
  const selected = (rows) => windowChoices(env, rows, chosen, choose, resets, completedCompactions);
  const windowSource = report && [sourceLabel(t, report.source), ...report.configuredSize ? [t.configuredWindow] : []].join(" · ");
  const showHistory = reports.length > 0 && (windows.length > 1 || latest && !sameLatest);
  return h(
    fragment,
    null,
    h(
      "section",
      { className: "context-window-overview context-span-full" },
      h(
        "header",
        { className: "context-section-heading" },
        h("h3", null, t.window),
        focusedTurn && h(
          "span",
          { className: "context-window-turn" },
          counted("turn", focusedTurn.number),
          !showHistory && resets.has(focusedTurn.number) && h("span", null, t.reset),
          !showHistory && completedCompactions.has(focusedTurn.ref) && h("span", { className: "window-compaction-badge" }, t.compacted)
        )
      ),
      report ? h(
        fragment,
        null,
        windowUsage(env, report, breakdown, !pinnedSample ? context.anatomy : void 0),
        reportTime(env, windowSource, report.at)
      ) : h("p", null, t.noWindow),
      (focusedTurn && revealTurn || pinnedSample) && h(
        "div",
        { className: "context-window-actions" },
        focusedTurn && revealTurn && h(ui.Button, { variant: "ghost", onClick: () => revealTurn(focusedTurn.ref) }, counted("viewTurn", focusedTurn.number)),
        pinnedSample && h(ui.Button, { variant: "ghost", onClick: () => setPinned(void 0) }, t.latestWindow)
      )
    ),
    diagnosticsSection(env, context.diagnostics, revealTurn, revealTool, revealFile),
    vitalsSection(env, context.vitals, context.timelineRibbon, revealTool),
    anatomySection(env, context.anatomy, revealTurn, revealTool, revealFile, anatomyState),
    stepTimelineSection(env, windowSteps, revealTurn, stepState, revealTool),
    showHistory && h(
      "section",
      { className: "context-window-history" },
      h(
        "header",
        { className: "context-section-heading" },
        h("h3", null, t.windowHistory),
        h("span", null, counted("reportCount", reports.length))
      ),
      reports.length >= 3 && h(
        fragment,
        null,
        h("p", { className: "window-plot-unit", "aria-hidden": true }, t.usedTokens),
        h(ui.LineChart, { points, label: t.usedTokens, format: fmt.chartTokens, height: 100 })
      ),
      largestGrowth && h(
        "div",
        { className: "context-window-growth" },
        h("span", null, t.largestWindowGrowth),
        h(
          ui.Button,
          { variant: "ghost", onClick: () => revealTurn ? revealTurn(largestGrowth.turn.ref) : choose(largestGrowth) },
          counted(revealTurn ? "viewTurn" : "turn", largestGrowth.turn.number),
          " · ",
          fmt.signedTokens(largestGrowth.delta)
        )
      ),
      firstRecent > 0 && h("details", null, h("summary", null, t.older), selected(windows.slice(0, firstRecent))),
      selected(windows.slice(firstRecent))
    ),
    report && breakdown && windowBreakdown(env, report, breakdown),
    compactions.length > 0 && compactionHistory(env, compactions, revealTurn)
  );
}
function requestSummary({ h, t, fmt, fragment }, step, previous, values) {
  const largest = Math.max(...values);
  const complete = !step.freshContext && previous && previous.sequence + 1 === step.sequence && !step.unmeasuredTools && !previous.unmeasuredTools;
  const changes = complete ? requestColumn(previous).values.map((value, index) => values[index] - value) : void 0;
  const gain = changes && Math.max(...changes);
  const driver = gain > 0 ? gain : changes && Math.min(...changes);
  const group = changes && driver ? t[seriesKeys[changes.indexOf(driver)]] : void 0;
  return h(
    "dl",
    { className: "context-request-summary" },
    largest > 0 && h("div", null, h("dt", null, t.biggest), h("dd", null, t[seriesKeys[values.indexOf(largest)]], " · ", fmt.exactBytes(largest))),
    changes && h(
      "div",
      null,
      group && driver ? h(
        fragment,
        null,
        h("dt", null, driver > 0 ? t.growth : t.reduction),
        h("dd", null, driver > 0 ? t.grew(group, fmt.exactBytes(driver)) : t.shrank(group, fmt.exactBytes(-driver)))
      ) : h(fragment, null, h("dt", null, t.change), h("dd", null, t.unchanged)),
      h("dd", { className: "context-net-change" }, t.net(fmt.signedBytes(sum(changes))))
    )
  );
}
function requestToolResults({ h, t, fmt }, contributions, revealTool) {
  if (!contributions) return null;
  const { largest } = contributions;
  const refs = new Set(largest.flatMap((row) => row.toolRef ? [row.toolRef] : []));
  const added = contributions.added.filter((row) => !row.toolRef || !refs.has(row.toolRef));
  if (!largest.length && !added.length) return null;
  const rows = (entries) => h(
    "ul",
    { className: "context-tool-result-rows" },
    entries.map(({ bytes, inclusion, name = t.unnamed, toolRef }, index) => {
      const children = [h("bdi", null, name), h("span", null, fmt.exactBytes(bytes), " · ", t.inclusion[inclusion])];
      return h(
        "li",
        { key: toolRef ?? index },
        toolRef && revealTool ? h(
          "button",
          {
            type: "button",
            className: "context-tool-result-link",
            "aria-label": t.viewTool(name),
            onClick: () => revealTool(toolRef)
          },
          ...children
        ) : h("div", { className: "context-tool-result" }, ...children)
      );
    })
  );
  return h(
    "section",
    { className: "context-request-tools" },
    h("h3", null, t.requestTools),
    largest.length > 0 && h("div", null, h("h4", null, t.largest), rows(largest)),
    added.length > 0 && h("div", null, h("h4", null, added.length === contributions.added.length ? t.added : t.additional), rows(added))
  );
}
function requestDetails({ h, t, fmt }, step) {
  const row = (label, count, bytes) => h("tr", { key: label }, h("th", { scope: "row" }, label), h("td", null, count), h("td", null, bytes));
  return h(
    "details",
    { className: "context-request-details" },
    h("summary", null, t.detail),
    h(
      "table",
      null,
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          [t.source, t.items, t.bytes].map((label) => h("th", { key: label, scope: "col" }, label))
        )
      ),
      h(
        "tbody",
        null,
        sources.map(([label, field, count]) => row(t[label], count ? fmt.number(step[count]) : "—", fmt.number(step.bytes[field]))),
        row(t.images, fmt.number(step.images), "—")
      )
    ),
    h("p", null, t.note, step.creator && ` · ${t.creator}`)
  );
}
function requestHistory(env, steps, revealTurn, revealTool, pinned, setPinned) {
  const { h, ui, t, fmt, fragment, counted } = env;
  const last = steps.length - 1;
  const selectedIndex = pinned === void 0 ? last : steps.findIndex((step2) => step2.sequence === pinned);
  const index = selectedIndex === -1 ? last : selectedIndex;
  const step = steps[index];
  const columns = steps.map((item) => requestColumn(item, counted("sequence", item.sequence)));
  const column = columns[index];
  const series = seriesKeys.map((key) => t[key]);
  const select = (target) => setPinned(target === last ? void 0 : steps[target].sequence);
  const navButton = (label, glyph, disabled, onClick) => h(
    ui.Button,
    {
      variant: "ghost",
      size: "sm",
      disabled,
      onClick,
      "aria-label": label
    },
    h("span", { "aria-hidden": true }, glyph)
  );
  const move = (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('g[role="button"]'));
    const focused = buttons.indexOf(event.target);
    if (focused === -1) return;
    event.preventDefault();
    const targets = { Home: 0, End: last, ArrowLeft: Math.max(0, focused - 1), ArrowRight: Math.min(last, focused + 1) };
    const target = targets[event.key];
    select(target);
    buttons[target]?.focus();
  };
  const statusWord = t[step.status];
  const status = [statusWord, step.toolCalls ? counted("callsRequested", step.toolCalls) : void 0].filter(Boolean).join(" · ");
  const metrics = [
    [t.input, step.inputTokens === void 0 ? t.missing : fmt.number(step.inputTokens)],
    [t.output, step.outputTokens === void 0 ? t.missing : fmt.number(step.outputTokens)],
    ...step.cacheReadTokens !== void 0 ? [[t.cacheRead, fmt.number(step.cacheReadTokens)]] : [],
    ...step.reasoningTokens !== void 0 && step.reasoningTokens > 0 ? [[t.reasoning, fmt.number(step.reasoningTokens)]] : [],
    [t.duration, step.durationMs === void 0 ? step.status === "running" ? t.running : t.missing : fmt.duration(step.durationMs)]
  ];
  return h(
    fragment,
    null,
    h(
      "section",
      { className: "context-history context-span-full" },
      h(
        "header",
        { className: "context-heading" },
        h("h3", null, t.trend),
        h("span", null, counted(steps[0].sequence > 1 ? "retained" : "requests", steps.length))
      ),
      h(
        "div",
        { className: "context-history-figure" },
        h("strong", null, fmt.exactBytes(sum(column.values))),
        h("span", null, t.textInput)
      ),
      (step.freshContext || step.sequence === 1) && h("p", { className: "context-history-marker" }, step.freshContext ? t.reset : t.first),
      h(
        "div",
        { onKeyDown: move },
        h(ui.BarChart, {
          label: t.trend,
          columns,
          series,
          selected: column.key,
          format: fmt.bytes,
          height: 128,
          onSelect: (key) => select(key === void 0 ? last : columns.findIndex((item) => item.key === key))
        })
      ),
      h(
        "div",
        { className: "context-step-nav" },
        h(
          "div",
          { className: "context-step-selector" },
          navButton(t.prev, "‹", index === 0, () => select(index - 1)),
          h("span", { "aria-live": "polite" }, column.title),
          navButton(t.next, "›", index === last, () => select(index + 1))
        ),
        index < last ? h(ui.Button, { variant: "ghost", onClick: () => select(last) }, t.latest) : h("span", null, t.latestMark)
      )
    ),
    h(
      "section",
      { "aria-label": t.composition, className: "context-composition" },
      h("header", { className: "context-heading" }, h("h3", null, t.composition), h("time", { dateTime: step.at }, fmt.time(step.at))),
      requestSummary(env, step, steps[index - 1], column.values),
      h(ui.ShareBar, {
        label: t.composition,
        parts: seriesKeys.map((key, part) => ({ key, label: t[key], name: t[key], value: column.values[part] })),
        format: fmt.bytes
      }),
      step.unmeasuredTools > 0 && h("p", { className: "context-request-note" }, counted("partial", step.unmeasuredTools)),
      countRows(env, metrics, "context-metrics"),
      status && h("p", { className: "context-request-note" }, status),
      h(
        "div",
        { className: "context-request-actions" },
        requestDetails(env, step),
        step.turn && revealTurn && h(ui.Button, { variant: "ghost", onClick: () => revealTurn(step.turn.ref) }, counted("viewTurn", step.turn.number))
      )
    ),
    requestToolResults(env, step.toolContributions, revealTool)
  );
}
function ContextInsights({
  react,
  ui,
  locale = "zh-CN",
  context,
  revealTurn,
  revealTool,
  revealFile
}) {
  const { createElement: h, Fragment: fragment } = react;
  const [pinned, setPinned] = react.useState();
  const [pinnedWindow, setPinnedWindow] = react.useState();
  const [stepMode, setStepMode] = react.useState("total");
  const [pinnedStepSeq, setPinnedStepSeq] = react.useState();
  const [cmdStatusFilter, setCmdStatusFilter] = react.useState("all");
  const [cmdProgramFilter, setCmdProgramFilter] = react.useState();
  const [fileOpFilter, setFileOpFilter] = react.useState("all");
  const [fileQuery, setFileQuery] = react.useState("");
  const [anatomyView, setAnatomyView] = react.useState("treemap");
  const [anatomySelectedId, setAnatomySelectedId] = react.useState();
  const [anatomyOpenCat, setAnatomyOpenCat] = react.useState();
  const stepState = { mode: stepMode, setMode: setStepMode, pinnedSeq: pinnedStepSeq, setPinnedSeq: setPinnedStepSeq };
  const cmdState = {
    statusFilter: cmdStatusFilter,
    setStatusFilter: setCmdStatusFilter,
    programFilter: cmdProgramFilter,
    setProgramFilter: setCmdProgramFilter
  };
  const fileState = { opFilter: fileOpFilter, setOpFilter: setFileOpFilter, query: fileQuery, setQuery: setFileQuery };
  const anatomyState = {
    viewMode: anatomyView,
    setViewMode: setAnatomyView,
    selectedId: anatomySelectedId,
    setSelectedId: setAnatomySelectedId,
    openCatId: anatomyOpenCat,
    setOpenCatId: setAnatomyOpenCat
  };
  const t = copy[locale] ?? copy["zh-CN"];
  const fmt = formatters(locale);
  const env = { h, react, ui, t, fmt, fragment, counted: (key, n) => t[key](fmt.number(n), n) };
  const hasRequests = (context?.steps.length ?? 0) > 0 || context?.request !== void 0;
  const showWindows = context && (context.kind === "harness" || !hasRequests || context.window || context.windows.length || (context.windowSteps?.length ?? 0) > 0 || context.events?.some((event) => event.kind === "compaction"));
  const fresh = context && context.steps.length === 0 && context.windows.length === 0 && context.freshAt;
  return h(
    "div",
    { className: "context-insights" },
    h("style", null, styles),
    h(
      "div",
      { className: "context-insights-grid" },
      context ? h(
        fragment,
        null,
        context.loadingOlder && h("p", { className: "context-loading-note context-span-full" }, t.loadingOlder),
        showWindows && windowHistory(
          env,
          context,
          revealTurn,
          revealTool,
          revealFile,
          pinnedWindow,
          setPinnedWindow,
          stepState,
          anatomyState
        ),
        context.steps.length > 0 ? requestHistory(env, context.steps, revealTurn, revealTool, pinned, setPinned) : context.request && latestRequest(env, context.request),
        !showWindows && h(
          fragment,
          null,
          diagnosticsSection(env, context.diagnostics, revealTurn, revealTool, revealFile),
          vitalsSection(env, context.vitals, context.timelineRibbon, revealTool),
          anatomySection(env, context.anatomy, revealTurn, revealTool, revealFile, anatomyState)
        ),
        fresh && h("section", null, h("h3", null, t.record), reportTime(env, t.fresh, fresh)),
        toolActivitySection(env, context.tools, context.toolDetails, revealTool),
        commandsSection(env, context.commands, revealTool, cmdState),
        filesSection(env, context.files, revealFile, revealTool, fileState),
        subagentsSection(env, context.subagents, revealTool)
      ) : h("p", null, t.unavailable)
    )
  );
}
export {
  ContextInsights as default
};

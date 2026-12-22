// ../../node_modules/@latch-code/plugin-sdk/index.js
function defineHostModule(module) {
  return module;
}

// src/checks.ts
var MAX_CHECKS = 30;
var MAX_LABEL = 240;
var CONTROL = /[\p{Cc}\p{Bidi_Control}]/u;
function label(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_LABEL && !CONTROL.test(value);
}
var record = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function configuredChecks(config) {
  const configured = record(config) ? config.checks : void 0;
  if (!Array.isArray(configured) || !configured.length || configured.length > MAX_CHECKS || !configured.every(label)) {
    throw new Error(`Expected 1–${MAX_CHECKS} release criteria, each a single line of up to ${MAX_LABEL} characters`);
  }
  return configured.map((check) => check.trim());
}
function suppliedChecks(args) {
  const items = record(args) ? args.checks : void 0;
  if (!record(args) || Object.keys(args).some((key) => key !== "checks") || !Array.isArray(items) || !items.length || items.length > MAX_CHECKS || !items.every(
    (check) => record(check) && label(check.label) && typeof check.done === "boolean" && Object.keys(check).every((key) => key === "label" || key === "done")
  )) {
    throw new Error(
      `Expected 1–${MAX_CHECKS} checks, each with only a single-line label of up to ${MAX_LABEL} characters and a boolean done`
    );
  }
  return items;
}
function summary(items) {
  const done = items.filter((check) => check.done).length;
  return `The user marked ${done} of ${items.length} criteria as done. This summary does not verify them; check the evidence for each.
` + items.map((check) => `${check.done ? "[x]" : "[ ]"} ${check.label.trim()}`).join("\n");
}

// src/host.ts
var host_default = defineHostModule({
  activate(ctx, config) {
    const checks = configuredChecks(config);
    ctx.registerUiPanel({
      id: "criteria",
      title: "发布条件",
      listed: false,
      harnessIds: ["standard"],
      render: () => ({ blocks: [{ type: "list", items: checks }] })
    });
    ctx.registerTool({
      name: "summarize_release_checklist",
      title: "汇总发布清单",
      kind: "think",
      description: "Summarize user-supplied release criteria. Does not independently verify them or deploy anything.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: {
          checks: {
            type: "array",
            minItems: 1,
            maxItems: MAX_CHECKS,
            items: {
              type: "object",
              properties: { label: { type: "string", minLength: 1, maxLength: MAX_LABEL }, done: { type: "boolean" } },
              required: ["label", "done"],
              additionalProperties: false
            }
          }
        },
        required: ["checks"],
        additionalProperties: false
      },
      async execute(args, { signal }) {
        signal.throwIfAborted();
        return { text: summary(suppliedChecks(args)) };
      }
    });
  }
});
export {
  host_default as default
};

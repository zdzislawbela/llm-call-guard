// The demo page: the real guard (lib/, compiled from src/) in front of a scripted fake model that lives in this
// file. Nothing leaves the browser: no API key, no network, no cost. The fake answers like the Messages API would,
// and each fault button scripts what goes wrong on the next call.
import { createGuard, MemoryStore, s } from "./lib/index.js";

const TENANT = "acme";
const MODEL = "claude-sonnet-5-5";
const FALLBACK = "claude-haiku-4-5";
const SYSTEM_TOKENS = 1200; // a realistic system prompt with the category rules and a few examples

const Ticket = s.object({
  category: s.enum(["billing", "bug", "other"]),
  urgent: s.boolean(),
  summary: s.string({ maxLength: 80 }),
});

const $ = (id) => document.getElementById(id);
const els = {
  question: $("question"), limit: $("limit"), limitOut: $("limit-out"), meter: $("meter-fill"), budgetText: $("budget-text"),
  result: $("result"), trace: $("trace"), switchBox: $("switch"), probe: $("probe"), clear: $("clear"),
};
const buttons = [...document.querySelectorAll("button[data-fault]")];

// ---- the fake model -------------------------------------------------------------------------------------------

let accountEmpty = false; // after "No credit" every call answers "no money" until the probe after a top up
let script = []; // faults for the next calls of this ask, taken one per call
let requestNo = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiError = (status, message, body = null) => Object.assign(new Error(message), { status, error: body });
const noCredit = () => apiError(400, "400 credit balance is too low", { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });

function triage(question) {
  const q = question.trim().replace(/\s+/g, " ");
  const category = /charg|invoice|refund|pay|bill|price|subscription/i.test(q) ? "billing"
    : /crash|error|bug|broken|fail|freez|doesn.?t work|not working|blank|empty/i.test(q) ? "bug" : "other";
  const urgent = /urgent|asap|crash|down|right now|!/i.test(q);
  const summary = q.length <= 80 ? q : `${q.slice(0, 77).replace(/\s+\S*$/, "")}...`;
  return { category, urgent, summary: summary || "Empty ticket." };
}

function reply(model, text, question) {
  return {
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    model,
    usage: { input_tokens: SYSTEM_TOKENS + Math.ceil(question.length / 4), output_tokens: 20 + Math.ceil(text.length / 4) },
    _request_id: `req_demo_${(++requestNo).toString(36).padStart(4, "0")}`,
  };
}

const client = {
  messages: {
    async create(body) {
      const question = String(body.messages.at(-1)?.content ?? "");
      const pending = line(`asking ${body.model}...`, "pending");
      await sleep(body.model === FALLBACK ? 350 + Math.random() * 250 : 600 + Math.random() * 500);
      pending.remove();
      if (body.max_tokens === 1) {
        // The guard's own probe while the kill switch is off for credit: one token, just to hear "pays" or "no money".
        line(accountEmpty ? "probe: still no credit, the switch stays off" : "probe: the account pays again, kill switch back on", accountEmpty ? "error" : "ok");
        if (accountEmpty) throw noCredit();
        return reply(body.model, "pong", question);
      }
      if (accountEmpty) throw noCredit();
      const fault = script.shift();
      if (fault === "no-credit") {
        accountEmpty = true;
        throw noCredit();
      }
      if (fault === "overloaded" && body.model === MODEL) throw apiError(529, "529 overloaded_error");
      const answer = JSON.stringify(triage(question));
      if (fault === "bad-json") return reply(body.model, `Sure! Here is the JSON you asked for: ${answer}`, question);
      return reply(body.model, answer, question);
    },
  },
};

// ---- the guard, set up the way a product would ----------------------------------------------------------------

let monthShift = 0; // "Start a new month" moves the guard's clock, so the budget resets the way it does for real
const now = () => Date.now() + monthShift * 32 * 24 * 3600 * 1000;
let entries = []; // trace entries of the ask in progress

const guard = createGuard({
  client,
  store: new MemoryStore(),
  now,
  fallbackModel: FALLBACK,
  budget: {
    monthlyUsd: () => Number(els.limit.value),
    onAlert: (a) => void line(`budget alert: ${a.tenant} spent ${usd(a.spentUsd)} of ${usd(a.limitUsd)} (${Math.round((100 * a.spentUsd) / a.limitUsd)}%)`, "alert"),
  },
  // Real defaults are a probe at most every 10 min and a 30 s cache; here every ask may probe, so the demo is quick.
  killSwitch: { probeEveryMs: 0, cacheMs: 0 },
  trace: (e) => {
    entries.push(e);
    const cell = (cls, text) => `<span class="${cls}">${esc(text)}</span>`;
    const rest = [e.requestId, e.detail].filter(Boolean).join("  ");
    callLine([
      cell("dim", time(e.at)), cell("model", e.model), cell("dim", `try ${e.attempt}`), tag(e.outcome),
      cell("num", e.costUsd === null ? "-" : usd(e.costUsd, 6)), cell("num dim", `${e.durationMs} ms`), cell("rest dim", rest),
    ].join(""));
  },
  onError: (where) => {
    if (/answered 5\d\d/.test(where)) line(where, "error");
  },
});

// ---- the page --------------------------------------------------------------------------------------------------

const usd = (n, digits = 4) => `$${n.toFixed(digits)}`;
const time = (iso) => new Date(Date.parse(iso) - monthShift * 32 * 24 * 3600 * 1000).toLocaleTimeString([], { hour12: false });
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const tag = (outcome) => `<b class="${outcome}">${outcome}</b>`;

function callLine(html) {
  const li = document.createElement("li");
  li.className = "call";
  li.innerHTML = html;
  els.trace.prepend(li);
  while (els.trace.children.length > 40) els.trace.lastElementChild.remove();
}

function line(html, cls = "") {
  const li = document.createElement("li");
  li.className = cls;
  li.innerHTML = cls === "" ? html : esc(html).replace(/^([^:]+:|\S+)/, `<b class="${cls}">$1</b>`);
  els.trace.prepend(li);
  while (els.trace.children.length > 40) els.trace.lastElementChild.remove();
  return li;
}

async function showBudget() {
  const b = await guard.budget.status(TENANT);
  const share = Math.min(1, b.spentUsd / b.limitUsd);
  els.limitOut.textContent = usd(b.limitUsd, 3);
  els.meter.style.width = `${share * 100}%`;
  els.meter.className = share >= 1 ? "full" : share >= 0.8 ? "near" : "";
  els.budgetText.textContent = `${b.month}: spent ${usd(b.spentUsd)}, left ${usd(Math.max(0, b.limitUsd - b.spentUsd))}. Alert at 80%, calls stop at 100%.`;
}

async function showSwitch() {
  els.switchBox.hidden = (await guard.killSwitch.reason("global")) === null;
}

const EXPLAIN = {
  ai_off: ["warn", "The kill switch is off, so the guard answered at once, without asking the model. Your page shows its own message."],
  over_budget: ["warn", "This tenant's month is spent. The guard stopped the call before it reached the model. Raise the budget or start a new month."],
  no_credit: ["bad", "Anthropic said the account has no credit. The kill switch went off, so the next calls end at once with ai_off instead of each waiting for the same error."],
  refused: ["bad", "The model declined. The same prompt would decline again, so the guard did not retry."],
  ai_failed: ["bad", "Two answers in a row did not fit the schema. The caller gets ai_failed and shows its own message instead of saving junk."],
};

function showAnswer(a, tries) {
  const total = `${a.attempts} ${a.attempts === 1 ? "try" : "tries"}, ${usd(a.costUsd, 6)} in all`;
  const rows = tries.map((e) => `<li><span>try ${e.attempt} on <code>${esc(e.model)}</code>: ${esc(e.outcome)}${e.detail ? ` (${esc(e.detail)})` : ""}</span><span>${e.costUsd === null ? "no charge" : usd(e.costUsd, 6)}</span></li>`).join("");
  if (a.ok) {
    els.result.innerHTML = `<div class="verdict"><span class="tag ok">ok</span><strong>${esc(a.value.category)}${a.value.urgent ? ", urgent" : ""}</strong></div>
      <p class="hint">${total}. The value is typed and checked against the schema.</p><ul class="tries">${rows}</ul>
      <pre>${esc(JSON.stringify(a.value, null, 2))}</pre>`;
  } else {
    const [kind, text] = EXPLAIN[a.error];
    els.result.innerHTML = `<div class="verdict"><span class="tag ${kind}">${esc(a.error)}</span><strong>No answer</strong></div>
      <p>${text}</p><p class="hint">${total}.</p>${rows ? `<ul class="tries">${rows}</ul>` : ""}`;
  }
}

function busy(on) {
  for (const b of [...buttons, els.probe, els.clear]) b.disabled = on;
}

async function ask(fault) {
  const question = els.question.value.trim();
  if (!question) return els.question.focus();
  busy(true);
  entries = [];
  script = fault === "none" ? [] : [fault];
  try {
    const a = await guard.ask({
      tenant: TENANT,
      label: "ticket",
      request: { model: MODEL, max_tokens: 200, system: "Sort the support ticket.", messages: [{ role: "user", content: question }] },
      answer: Ticket,
      timeoutMs: 30_000,
    });
    if (a.attempts === 0) line(`no call: ${a.error}`, "blocked");
    showAnswer(a, entries);
  } catch (error) {
    els.result.innerHTML = `<p>Unexpected error: ${esc(error instanceof Error ? error.message : String(error))}</p>`;
  } finally {
    script = [];
    busy(false);
    await showBudget();
    await showSwitch();
  }
}

for (const b of buttons) b.addEventListener("click", () => ask(b.dataset.fault));
els.limit.addEventListener("input", showBudget);
els.probe.addEventListener("click", () => {
  accountEmpty = false; // the owner topped up the account; the guard's own probe on the next ask is what notices
  line("top up: the account has credit again", "ok");
  return ask("none");
});
els.clear.addEventListener("click", async () => {
  monthShift += 1;
  line("new month: budgets start from zero", "ok");
  await showBudget();
});

await showBudget();

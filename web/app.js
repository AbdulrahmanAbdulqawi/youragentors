// DevCrew's screen. Plain JavaScript, no build step.
//
// Everything a reviewer wrote (titles, explanations, fixes, file names) is
// untrusted text: it only ever reaches the page through textContent, never
// as HTML.
"use strict";

// Light or dark: the computer's setting, unless a choice was saved on this computer.
// Set first, so the page is drawn in the right colours. Storage can be blocked; then the choice is not kept.
const THEME_KEY = "devcrew-theme";
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function savedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "dark" || saved === "light" ? saved : null;
  } catch {
    return null;
  }
}

const shownTheme = () => document.documentElement.dataset.theme ?? (darkQuery.matches ? "dark" : "light");

function labelThemeButton() {
  const label = tr(shownTheme() === "dark" ? "Switch to light" : "Switch to dark");
  const button = document.getElementById("theme");
  button?.setAttribute("aria-label", label);
  button?.setAttribute("title", label);
}

const saved = savedTheme();
if (saved) document.documentElement.dataset.theme = saved;
labelThemeButton();
darkQuery.addEventListener("change", labelThemeButton);
document.getElementById("theme")?.addEventListener("click", () => {
  const next = shownTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Not kept for next time; the page still switches now.
  }
  labelThemeButton();
});

const view = document.getElementById("view");

// On a phone the header's parts live in a side drawer (design A, chosen by Abdulrahman, 2026-11-22). The menu button
// opens it; the ×, the dimmed page, Escape and any link in it close it. While it is open it is a dialog: the page
// behind cannot be reached, and focus goes into it, then back to the menu button. Wider screens never open it.
const menuButton = document.getElementById("menu");
const drawer = document.getElementById("drawer");
const scrim = document.getElementById("scrim");
const phone = window.matchMedia("(max-width: 720px)");
function setDrawer(open) {
  if (!menuButton || !drawer) return;
  const on = open && phone.matches;
  const wasOpen = document.body.classList.contains("drawer-open");
  document.body.classList.toggle("drawer-open", on);
  menuButton.setAttribute("aria-expanded", String(on));
  menuButton.setAttribute("aria-label", tr(on ? "Close the menu" : "Open the menu"));
  if (on) {
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");
    drawer.setAttribute("aria-label", tr("Menu"));
  } else {
    for (const name of ["role", "aria-modal", "aria-label"]) drawer.removeAttribute(name);
  }
  if (scrim) scrim.hidden = !on;
  view.inert = on;
  if (on) document.getElementById("drawer-close")?.focus();
  else if (wasOpen && drawer.contains(document.activeElement)) menuButton.focus();
}
menuButton?.addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
document.getElementById("drawer-close")?.addEventListener("click", () => setDrawer(false));
scrim?.addEventListener("click", () => setDrawer(false));
drawer?.addEventListener("click", (event) => { if (event.target.closest("a")) setDrawer(false); });
document.addEventListener("keydown", (event) => { if (event.key === "Escape" && document.body.classList.contains("drawer-open")) setDrawer(false); });
phone.addEventListener("change", () => setDrawer(false));

// The attributes a person reads or hears; h() shows them, like its text, in the page's language (i18n.js).
const SAID = new Set(["title", "placeholder", "aria-label", "alt", "label"]);

/**
 * Builds an element. Children are nodes or strings; strings become text nodes, in the page's language (i18n.js),
 * except inside <pre> and <code>: code is shown as it is.
 */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  const said = tag === "pre" || tag === "code" ? String : tr;
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") el.className = value;
    else if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (value === true) el.setAttribute(name, "");
    else el.setAttribute(name, SAID.has(name) ? tr(String(value)) : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(said(String(child))));
  }
  return el;
}

/** A line of code or another text that must never be translated, as a text node for h(). */
const asIs = (text) => document.createTextNode(String(text ?? ""));

/** Replaces an element's children, with the same rules as h(): arrays are flattened, false and null are skipped. */
function fill(el, ...children) {
  const kept = children.flat(Infinity).filter((child) => child !== undefined && child !== null && child !== false);
  el.replaceChildren(...kept.map((child) => (child instanceof Node ? child : tr(String(child)))));
}

/** "A", "A and B", "A, B and C". */
/**
 * A reviewer's sentence with its `code` spans shown as code. Each piece stays
 * text (textContent), never HTML. An unpaired backtick is left as it is.
 */
function withCode(text) {
  const parts = String(text ?? "").split("`");
  // An odd number of backticks: the last one has no partner, so it and what
  // follows it stay plain text.
  const tail = parts.length % 2 === 0 ? `\`${parts.pop()}` : "";
  const out = parts.map((part, i) => (i % 2 === 1 ? h("code", { class: "inline" }, part) : part));
  if (tail) out.push(tail);
  return out.filter((part) => part !== "");
}

/** A sentence with its **bold** spans and `code` spans shown as such. Every piece stays text, never HTML. */
function withMarks(text) {
  const parts = String(text ?? "").split("**");
  // An odd number of ** pairs: the last one has no partner, so it stays as written.
  const tail = parts.length % 2 === 0 ? `**${parts.pop()}` : "";
  const out = parts.flatMap((part, i) => (i % 2 === 1 ? [h("strong", {}, withCode(part))] : withCode(part)));
  if (tail) out.push(...withCode(tail));
  return out;
}

/**
 * Short Markdown as a model writes it (paragraphs, "- " lists, **bold**, `code`) as page elements. Only those
 * marks are read; everything stays text, never HTML.
 */
function prose(text) {
  return String(text ?? "").split(/\n\s*\n/).filter((block) => block.trim() !== "").map((block) => {
    const lines = block.split("\n");
    if (lines.every((line) => /^\s*[-*] /.test(line) || (line.trim() !== "" && /^\s{2,}/.test(line)))) {
      // A list: each "- " starts an item; an indented line continues the item before it.
      const entries = [];
      for (const line of lines) {
        if (/^\s*[-*] /.test(line)) entries.push(line.replace(/^\s*[-*] /, ""));
        else entries[entries.length - 1] += ` ${line.trim()}`;
      }
      return h("ul", { class: "body prose-list", dir: "auto" }, entries.map((entry) => h("li", {}, withMarks(entry))));
    }
    return h("p", { class: "body", dir: "auto" }, withMarks(lines.join(" ")));
  });
}

const listed = joined;

async function api(path, body) {
  const response = await fetch(path, body === undefined
    ? undefined
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  // Signed out (a restart, or the session's 7 days are over): reloading shows the sign-in page.
  if (response.status === 401) location.reload();
  const data = await response.json().catch(() => ({ error: "The server sent something unreadable." }));
  if (!response.ok) throw new Error(trServer(data.error ?? t("The server answered {0}.", response.status)));
  return data;
}

// An amount keeps "$" before its number inside an Arabic line too (i18n.js, isolated).
const money = (usd) => isolated(`$${Number(usd).toFixed(2)}`);
const plural = counted;
const seconds = (ms) => (ms >= 60000 ? t("{0} min", Math.round(ms / 60000)) : plural(Math.max(1, Math.round(ms / 1000)), "second"));

function when(iso) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay ? t("today {0}", time) : `${date.toLocaleDateString(LOCALE, { day: "numeric", month: "short" })} ${time}`;
}

// The reviewers' own vocabulary, in everyday words.
const SEVERITY = {
  blocker: { label: "Must fix", tone: "bad" },
  "should-fix": { label: "Worth fixing", tone: "warn" },
  nit: { label: "Small thing", tone: "" },
};
const REVIEWER = { correctness: "Bugs", security: "Security", tests: "Tests" };
const sure = (confidence) => (confidence >= 0.8 ? "Very sure" : confidence >= 0.6 ? "Fairly sure" : "Not sure");
const CHOICE = {
  copied: { label: "Fix copied", tone: "blue" },
  fixed: { label: "Fixed", tone: "blue" },
  not_a_problem: { label: "Not a problem", tone: "" },
  later: { label: "Look later", tone: "warn" },
};

/** One thing to decide: an issue from the review, or a finding the reviewer was not sure of. */
function items(review) {
  const fromIssue = (issue) => {
    const note = issue.notes?.[0] ?? {};
    return {
      file: issue.file,
      line: issue.line,
      title: issue.title,
      why: note.explanation ?? "",
      fix: note.suggestion ?? "",
      tag: SEVERITY[issue.severity] ?? SEVERITY.nit,
      by: listed((issue.reviewers ?? []).map((r) => tr(REVIEWER[r] ?? r))),
      // A lesson from before lessons kept their whole proposal kept no confidence: none is shown, rather than "Not sure".
      sure: issue.confidence === undefined ? "" : sure(issue.confidence),
      others: (issue.notes ?? []).slice(1),
    };
  };
  const fromUnsure = (finding) => ({
    file: finding.file,
    line: finding.line,
    title: finding.title,
    why: finding.explanation,
    fix: finding.suggestion,
    tag: { label: "The reviewer was not sure", tone: "" },
    by: REVIEWER[finding.reviewer] ?? finding.reviewer,
    sure: sure(finding.confidence),
    others: [],
  });
  return [...review.issues.map(fromIssue), ...review.unsure.map(fromUnsure)];
}

function headline(review) {
  if (!review.ok) return "The review did not finish.";
  const n = review.issues.length;
  if (n === 0) return review.unsure.length > 0 ? "Nothing certain to fix." : "Nothing to fix.";
  if (review.counts.blocker > 0) return t("{0} to fix, {1} serious.", plural(n, "thing"), review.counts.blocker);
  return t("{0} to look at.", plural(n, "thing"));
}

function reviewerRows(review) {
  return h("div", { class: "rows" }, review.reviewers.map((r) =>
    h("div", {},
      h("span", { class: "strong with-icon" }, REVIEWER_ICON[r.reviewer] && icon(REVIEWER_ICON[r.reviewer], { size: 30 }), REVIEWER[r.reviewer] ?? r.reviewer),
      !r.ok
        ? h("span", { class: "state bad" }, "Did not finish")
        : r.findings === 0
          ? h("span", { class: "state good" }, "Nothing found")
          : h("span", { class: "state warn" }, plural(r.findings, "finding")),
    )));
}

const failure = (error) => h("div", { class: "notice bad", role: "alert" }, error.message);

// ---------------------------------------------------------------- icons (web/icons.js)

/**
 * House rules as stamps beside the cards: an icon and a few words. The whole sentence shows on hover and is what a
 * screen reader reads, so nothing said before is lost (fewer words on the page, asked for by Abdulrahman, 2026-11-22).
 */
function rules(list) {
  return h("ul", { class: "rules note" }, list.map(([name, short, long]) =>
    h("li", { title: long }, icon(name, { size: 44 }), h("span", { "aria-hidden": "true" }, short), h("span", { class: "sr-only" }, long))));
}

/** Who does the work, in order, ending with you: stamps joined by a dashed line. The sentence is its label. */
function crewFlow(list, sentence) {
  return h("ol", { class: "crew-flow", "aria-label": sentence, title: sentence }, list.map(([name, short]) =>
    h("li", {}, icon(name, { size: 46 }), h("span", { "aria-hidden": "true" }, short))));
}

/**
 * Bars of ink on paper (the canvas's shared chart): one row per item, each bar grown in once. Widths are set through
 * the style object: the page's policy blocks style attributes. The label says every value for screen readers.
 */
function barChart(rows, label) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return h("div", { class: "chart-bars", role: "img", "aria-label": label },
    rows.map((r, i) => {
      const bar = h("i", { class: `tone-${r.tone}` });
      bar.style.width = `${Math.max(1.5, (r.value / max) * 100)}%`;
      bar.style.animationDelay = `${0.1 + i * 0.08}s`;
      return h("div", { class: "chart-row", "aria-hidden": "true" },
        h("span", { class: "chart-label" }, r.label), h("span", { class: "chart-track" }, bar), h("span", { class: "chart-value" }, r.text));
    }));
}

/** Columns of ink on paper, oldest on the left, each grown up once; each column's own words on hover. */
function columnChart(rows, label) {
  const max = Math.max(...rows.map((r) => r.value), 0.01);
  return h("div", { class: "chart-columns", role: "img", "aria-label": label },
    rows.map((r, i) => {
      const col = h("i", { class: `tone-${r.tone}` });
      col.style.height = `${Math.max(2, (r.value / max) * 100)}%`;
      col.style.animationDelay = `${0.05 + i * 0.03}s`;
      return h("span", { class: "chart-col", title: r.title, "aria-hidden": "true" }, col);
    }));
}

/** A rubber stamp on a sheet: a word in a box, tilted. The full sentence on hover and for screen readers. */
const ledgerStamp = (tone, word, said) =>
  h("span", { class: `ledger-stamp ${tone}`, title: said }, h("span", { "aria-hidden": "true" }, word), h("span", { class: "sr-only" }, said));

const REVIEWER_ICON = { correctness: "crew-correctness", security: "crew-security", tests: "crew-tests" };
const CHANGE_FLOW = [["crew-planner", "Spec"], ["crew-implementer", "Change"], ["crew-correctness", "Checked"], ["crew-you", "You decide"]];

// The menu's icons, drawn once; they take the colour of their link.
const NAV_ICON = { review: "station-review", implement: "station-implement", projects: "station-projects", history: "station-history", settings: "station-settings" };
// Each station's icon sits in its dot on the route; it takes the dot's colour (ink on gold for the page you are on).
for (const link of document.querySelectorAll("[data-nav]")) link.querySelector(".dot")?.append(icon(NAV_ICON[link.dataset.nav], { size: 16, tone: "current", stamp: false }));

// ---------------------------------------------------------------- start

async function startView() {
  // A project whose folder is not on this computer cannot be reviewed from here.
  const [all, past] = await Promise.all([api("/api/projects"), api("/api/reviews")]);
  const projects = all.filter((p) => p.state !== "missing");
  // This month's reviews and what they cost, beside the title; DevCrew's own test runs are not your work.
  const mine = past.filter((r) => r.project !== GOLDEN_PROJECT);
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const month = mine.filter((r) => Date.parse(r.startedAt) >= monthStart.getTime());
  const title = h("div", { class: "page-head" },
    h("h1", { class: "page-title" }, "Review"),
    h("div", { class: "head-stats" },
      h("span", { class: "stat" }, h("strong", {}, String(month.length)), h("span", {}, "this month")),
      h("span", { class: "stat" }, h("strong", {}, money(month.reduce((sum, r) => sum + r.costUsd, 0))), h("span", {}, "spent"))));
  // The crew: three reviewers, each with a third of a review's budget, then you decide.
  const crew = h("section", { class: "crew-row", "aria-label": "The reviewers: three read your change, each with a third of the review's budget; then you decide on each problem" },
    [["crew-correctness", "Bugs"], ["crew-security", "Security"], ["crew-tests", "Tests"]].map(([name, label]) =>
      h("div", { class: "crew-card", "aria-hidden": "true" },
        icon(name, { size: 64 }),
        h("span", {}, h("strong", {}, label), h("span", { class: "thirds", title: "A third of each review's budget" }, h("i", { class: "on" }), h("i", {}), h("i", {}))))),
    h("div", { class: "crew-card you", "aria-hidden": "true" }, icon("crew-you", { size: 64 }), h("span", {}, h("strong", {}, "You decide"))));
  // The latest reviews: when, which project, what was compared, and what each cost.
  const latest = mine.slice(0, 6);
  const dearest = Math.max(...latest.map((r) => r.costUsd), 0.01);
  const latestSheet = latest.length > 0 && h("section", { class: "sheet", "aria-label": "Latest reviews" },
    h("div", { class: "row between" }, h("h2", { class: "sheet-k" }, "Latest"), h("a", { class: "linkbtn", href: "#/history" }, "All reviews")),
    h("ol", { class: "latest" }, latest.map((r) => {
      const bar = h("i", {});
      bar.style.width = `${Math.max(3, (r.costUsd / dearest) * 100)}%`;
      return h("li", {}, h("a", { href: `#/review/${r.id}` },
        h("span", { class: "latest-when" }, when(r.startedAt)),
        h("span", { class: "chip" }, r.project),
        h("span", { class: "latest-name" }, reviewName(r)),
        h("span", { class: "row-cost" }, h("span", {}, money(r.costUsd)), h("span", { class: "cost-bar", "aria-hidden": "true" }, bar))));
    })));

  if (projects.length === 0) {
    return [h("section", { class: "page" }, title, crew,
      h("div", { class: "sheet" },
        h("h2", { class: "title" }, "Add a project first."),
        h("p", { class: "body" }, "DevCrew needs to read a project once before it can review changes to it."),
        h("div", {}, h("a", { class: "btn primary big", href: "#/projects" }, "Go to Projects"))),
      latestSheet)];
  }

  const project = h("select", { id: "f-project" }, projects.map((p) => h("option", { value: p.name }, p.name)));
  const head = h("select", { id: "f-head" });
  const base = h("select", { id: "f-base" });
  const plan = h("div", {});
  const go = h("button", { class: "btn primary big", type: "button", disabled: true }, icon("station-review", { size: 16, tone: "current", stamp: false }), "Start review");
  let request = 0;

  async function loadPlan() {
    const mine = ++request;
    go.disabled = true;
    fill(plan, h("p", { class: "muted" }, "Measuring the change…"));
    if (!head.value || !base.value) return fill(plan, h("div", { class: "notice" }, "This project has no branches yet."));
    if (head.value === base.value) return fill(plan, h("div", { class: "notice" }, "Pick two different branches, or the change's last commits."));
    try {
      const p = await api("/api/plan", { project: project.value, base: base.value, head: head.value });
      if (mine !== request) return;
      if (p.empty) return fill(plan, h("div", { class: "notice" }, "There is nothing to review between these two branches."));
      fill(plan, 
        h("div", { class: "facts" },
          h("div", {}, h("div", { class: "k" }, "Size"), h("div", { class: "v" }, plural(p.files, "file"))),
          h("div", {}, h("div", { class: "k" }, "Costs at most"), h("div", { class: "v" }, money(p.worstCaseUsd))),
          h("div", {}, h("div", { class: "k" }, "Lines"), h("div", { class: "v" }, h("span", { class: "good", dir: "ltr" }, `+${p.added}`), " ", h("span", { class: "bad", dir: "ltr" }, `−${p.deleted}`)))),
        p.toolCalls === 0 && h("p", { class: "small muted" }, "This is a large change: the reviewers will read the change itself but will not be able to look around the rest of the project."));
      go.disabled = false;
    } catch (error) {
      if (mine !== request) return;
      // Too big for the limit: the limit can be raised on the Settings page.
      fill(plan, failure(error), /PER_REVIEW/.test(error.message) &&
        h("p", { class: "small" }, "Pick fewer commits under \"Compared with\", or raise ", h("a", { href: "#/settings" }, "Limit per review in Settings"), "."));
    }
  }

  // The last few commits of the change, as a choice beside the branches: "main~3" compares with three commits back.
  const RECENT = [[1, "Its last commit only"], [3, "Its last 3 commits"], [10, "Its last 10 commits"]];
  let known = { branches: [], trunk: null, ahead: null };

  /** "Compared with": the last few commits of the chosen change first, then every other branch. */
  function fillBase(wanted) {
    const others = known.branches.filter((b) => b !== head.value);
    fill(base,
      h("optgroup", { label: "Recent work on this branch" }, RECENT.map(([n, label]) => h("option", { value: `${head.value}~${n}` }, label))),
      others.length > 0 && h("optgroup", { label: "Another branch" }, others.map((b) => h("option", { value: b }, b))));
    // Against the main branch when the change has commits it lacks; otherwise its last commit, so there is something to read.
    const ahead = known.ahead?.[head.value];
    base.value = wanted ?? (known.trunk && known.trunk !== head.value && ahead !== 0 ? known.trunk : `${head.value}~1`);
  }

  async function loadBranches() {
    fill(head);
    fill(base);
    try {
      const { branches, current, trunk, ahead } = await api(`/api/projects/${encodeURIComponent(project.value)}/branches`);
      known = { branches, trunk, ahead };
      // Branches with commits the main branch lacks come first; merged ones (nothing new to review) go last, apart.
      const hasWork = (b) => !ahead || b === trunk || (ahead[b] ?? 1) > 0;
      const merged = branches.filter((b) => !hasWork(b));
      fill(head,
        branches.filter(hasWork).map((b) => h("option", { value: b }, b)),
        merged.length > 0 && h("optgroup", { label: t("Nothing new compared with {0}", trunk) }, merged.map((b) => h("option", { value: b }, b))));
      // The change is the branch being worked on, unless that is itself a trunk or has nothing new: then the most
      // recently committed branch that has work of its own, and the trunk itself when there is none.
      const trunks = ["main", "master", "dev", "develop"];
      const working = branches.includes(current) && !trunks.includes(current) && hasWork(current)
        ? current
        : branches.find((b) => !trunks.includes(b) && hasWork(b));
      head.value = working ?? trunk ?? branches[0] ?? "";
      fillBase();
      await loadPlan();
    } catch (error) {
      fill(plan, failure(error));
    }
  }

  project.addEventListener("change", loadBranches);
  head.addEventListener("change", () => {
    // The recent-commit choices follow the change; another branch stays chosen.
    const other = known.branches.includes(base.value) ? base.value : undefined;
    fillBase(other !== head.value ? other : undefined);
    loadPlan();
  });
  base.addEventListener("change", loadPlan);
  go.addEventListener("click", async () => {
    go.disabled = true;
    try {
      const job = await api("/api/reviews", { project: project.value, base: base.value, head: head.value });
      location.hash = `#/job/${job.id}`;
    } catch (error) {
      plan.append(failure(error));
      go.disabled = false;
    }
  });
  loadBranches();

  // The form in one line, as on a receipt: the project, what the change is compared with, the change, then go.
  return [h("section", { class: "page" },
    title,
    h("section", { class: "sheet", "aria-label": "Review a change" },
      h("div", { class: "review-line" },
        h("div", { class: "field" }, h("label", { class: "sheet-k", for: "f-project" }, "Project"), project),
        h("div", { class: "field" }, h("label", { class: "sheet-k", for: "f-base" }, "Compared with"), base),
        h("span", { class: "review-arrow", "aria-hidden": "true" }, LANG === "ar" ? "←" : "→"),
        h("div", { class: "field" }, h("label", { class: "sheet-k", for: "f-head" }, "The change"), head),
        go),
      plan,
      h("p", { class: "small muted" }, "You see the cost before anything is spent.")),
    crew,
    rules([["rule-readonly", "Read-only", "A review only reads your code. DevCrew never changes your project's files."]]),
    latestSheet)];
}

// ---------------------------------------------------------------- waiting

/** A length of time for a person: "40 seconds", "3 min", "1 h 5 min". */
function duration(ms) {
  // Under 5 seconds is said as such: the code checks take one second, not "5 seconds".
  if (ms < 5000) return "under 5 seconds";
  if (ms < 60000) return plural(Math.round(ms / 5000) * 5, "second");
  const min = Math.round(ms / 60000);
  return min < 60 ? t("{0} min", min) : t("{0} h {1} min", Math.floor(min / 60), min % 60);
}

/**
 * A progress bar: filled to `fraction` when it is known, else the moving bar that only says "working". Its width is
 * set through the style object: the page's policy blocks style attributes.
 */
function progressBar(fraction, label) {
  const fill = h("i", {});
  const known = typeof fraction === "number";
  if (known) fill.style.width = `${Math.round(Math.max(0.02, Math.min(1, fraction)) * 100)}%`;
  return h("div", known
    ? { class: "bar known", role: "progressbar", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(fraction * 100) }
    : { class: "bar", role: "img", "aria-label": label }, fill);
}

/**
 * How far a job has got (src/progress.ts): a bar, one line on the step it is on and the time left, and its steps.
 * Estimates come from how long the same steps took before; with no history the bar says so instead of guessing.
 */
function progressBlock(job) {
  const p = job.progress;
  if (!p) return [progressBar(null, "In progress")];
  const elapsed = Date.now() - Date.parse(job.startedAt);
  // A scan counts what it has read: a real count, and the time left from how fast it has gone so far.
  if (p.count && p.count.total > 0) {
    const share = p.count.done / p.count.total;
    const left = p.count.done > 0 ? (elapsed / p.count.done) * (p.count.total - p.count.done) : null;
    return [
      progressBar(share, "Reading the project"),
      h("p", { class: "small muted progress-line" },
        t("Read {0} of {1} pieces of the project", p.count.done.toLocaleString(LOCALE), p.count.total.toLocaleString(LOCALE)),
        left !== null && p.count.done < p.count.total ? ` · ${timeLeft(left)}` : ""),
    ];
  }
  const current = p.steps.findIndex((s) => s.state === "running");
  const at = current === -1 ? p.steps.filter((s) => s.state === "done").length : current + 1;
  const step = p.steps[current];
  const line = [
    p.steps.length > 1 ? t("Step {0} of {1}", Math.min(at, p.steps.length), p.steps.length) : "",
    step ? step.label : "",
    p.slow ? "taking longer than usual" : p.leftMs !== null ? timeLeft(p.leftMs) : "no estimate yet: DevCrew has not timed this before",
  ].filter(Boolean).map(tr).join(" · ");
  return [progressBar(p.fraction, line), h("p", { class: "small muted progress-line" }, line)];
}

/**
 * The whole journey a job is part of, as a timeline: what came before (done), the steps of this job with their
 * times, and what comes after it (you, or the next job). So the page always says where things are: planning,
 * writing, review or tests.
 */
const JOURNEY = {
  spec: { before: ["You wrote the ticket"], after: ["You check and approve the spec", "The implementer writes the change", "Code checks and review", "The proposal is ready for you"] },
  plan: { before: ["You wrote the request"], after: ["You check and approve each spec", "Each approved spec is implemented and reviewed", "The proposals are ready for you"] },
  implement: { before: ["You wrote the ticket", "The spec was drafted", "You approved the spec"], after: ["The proposal is ready for you"] },
  "plan-run": { before: ["You approved the specs"], after: ["The proposals are ready for you"] },
  review: { before: ["You picked the change"], after: ["You decide on each problem"] },
  refresh: { before: [], after: ["Test boxes are built, one per suite (see Projects)"] },
  pr: { before: ["You typed yes"], after: ["You review it on GitHub and merge it yourself"] },
};

function timeline(job) {
  const journey = JOURNEY[job.kind] ?? { before: [], after: [] };
  const steps = job.progress?.steps ?? [];
  const ended = job.state !== "running";
  const item = (state, label, time) =>
    h("li", { class: `tl ${state}` },
      h("span", { class: "tl-dot", "aria-hidden": "true" }),
      h("span", { class: "tl-text" },
        h("span", { class: "tl-label" }, label),
        time && h("span", { class: "tl-time" }, time)),
      h("span", { class: "sr-only" }, state === "done" ? " (done)" : state === "running" ? " (now)" : " (to come)"));
  return h("ol", { class: "timeline", "aria-label": "Where this is" },
    journey.before.map((label) => item("done", label)),
    steps.map((s) => item(s.state,
      s.label,
      s.state === "done" ? duration(s.ms)
        : s.state === "running" ? (s.expectedMs ? t("now · {0} of {1}", duration(s.ms), about(s.expectedMs)) : t("now · {0}", duration(s.ms)))
          : s.expectedMs ? about(s.expectedMs) : "not timed yet")),
    journey.after.map((label, i) => item(ended && i === 0 && job.state === "done" ? "next" : "waiting", label)));
}

/**
 * A plan run's agents, one row each: every approved spec is its own agent (decision D11). From the activity lines,
 * which carry their spec's name: what each is on now, and its last look or edit. Waiting ones say what they wait for.
 */
function agentsBlock(job) {
  const agents = new Map();
  for (const line of job.activity ?? []) {
    const m = /^(spec-\d+(?:\.json)?): (.*)$/.exec(line.text);
    if (m) {
      const a = agents.get(m[1]) ?? { stage: "", last: "", at: line.at };
      if (line.stage) a.stage = m[2];
      a.last = m[2];
      a.at = line.at;
      agents.set(m[1], a);
    }
    // The runner's own lines: a spec stacked on others, done, or skipped.
    const r = /^(START|STACK|DONE|SKIPPED|ERROR) (spec-\d+(?:\.json)?): (.*)$/.exec(line.text);
    if (r) {
      const a = agents.get(r[2]) ?? { stage: "", last: "", at: line.at };
      a.state = r[1];
      if (r[1] === "STACK") a.stacked = r[3];
      if (r[1] !== "START" && r[1] !== "STACK") a.last = r[3];
      agents.set(r[2], a);
    }
  }
  if (agents.size === 0) return false;
  const label = { START: "Working", STACK: "Working", DONE: "Done", SKIPPED: "Skipped", ERROR: "Did not finish" };
  return h("div", { class: "agents" },
    h("div", { class: "caps" }, "Agents"),
    [...agents].map(([name, a]) =>
      h("div", { class: "agent" },
        h("div", { class: "row between" },
          h("strong", {}, name.replace(/\.json$/, "")),
          h("span", { class: `tag ${a.state === "DONE" ? "ok" : a.state === "SKIPPED" || a.state === "ERROR" ? "warn" : ""}` }, label[a.state] ?? "Working")),
        a.stacked && h("p", { class: "small muted" }, builtOn(a.stacked)),
        a.stage && a.state !== "DONE" && h("p", { class: "small" }, crewLine(a.stage)),
        h("p", { class: "small muted agent-last" }, crewLine(a.last)))));
}

/** The time left, said naturally: "almost done" under 5 seconds, else "about 3 min left". */
const about = (ms) => (ms < 5000 ? "under 5 seconds" : t("about {0}", duration(ms)));
const timeLeft = (ms) => (ms < 5000 ? "almost done" : t("about {0} left", duration(ms)));

/** "on spec-1 and spec-2" from the plan runner, as "Built on spec-1 and spec-2". */
const builtOn = (said) => (/^on /.test(said) ? t("Built on {0}", said.replace(/^on /, "")) : said);

/**
 * One of the crew's own step lines (src/activity.ts, src/implement.ts) in the page's language: in Arabic with the
 * Learn pages' table (STEP_WORDS), as text and left-to-right paths; a line it does not know stays as it came.
 */
function crewLine(text) {
  if (LANG !== "ar" || typeof text !== "string") return text;
  for (const [pattern, words] of STEP_WORDS) {
    const m = pattern.exec(text);
    if (m) return words(m);
  }
  return trServer(text);
}

/** Minutes and seconds since the job started: "2:05". */
const sinceStart = (startedAt, at) => {
  const s = Math.max(0, Math.round((Date.parse(at) - Date.parse(startedAt)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * One look or edit, from its plain-words line (src/activity.ts): the verb, what it touched, and what came back, so the
 * page can put the action first. Kinds: look, edit, outside (an edit outside the spec), refused. Anything else stays plain.
 * Paths and patterns came from the model and the project: text only, never markup.
 */
function describeStep(text) {
  let m;
  if ((m = /^Read (.+?)(?: \(lines (.+)\))?$/.exec(text))) return { kind: "look", verb: "Read", path: m[1], detail: m[2] ? t("lines {0}", m[2].replace(/–end$/, LANG === "ar" ? "–النهاية" : "–end")) : "" };
  if ((m = /^Could not read (.+)$/.exec(text))) return { kind: "refused", verb: "Could not read", path: m[1], detail: "" };
  if ((m = /^Searched the code for “(.*)”(?: in (.+?))?: (.+)$/.exec(text))) {
    const found = /^(\d+) matching lines?$/.exec(m[3]);
    return { kind: "look", verb: "Searched", quote: m[1], path: m[2] ?? "", detail: found ? plural(Number(found[1]), "match", "matches") : m[3] };
  }
  if ((m = /^Searched the project index for “(.*)”$/.exec(text))) return { kind: "look", verb: "Searched", quote: m[1], path: "", detail: "project index" };
  if ((m = /^Looked inside (.+)$/.exec(text))) return { kind: "look", verb: "Opened", path: m[1], detail: "folder" };
  if ((m = /^(Changed|Created) (.+?)( \(outside the spec: it will need your OK\))?$/.exec(text))) {
    return { kind: m[3] ? "outside" : "edit", verb: m[1], path: m[2], detail: m[3] ? "outside the spec: needs your OK" : "" };
  }
  if ((m = /^Refused (?:a new file|a change to) (.+?): (.+)$/.exec(text))) return { kind: "refused", verb: "Refused", path: m[1], detail: m[2] };
  return null;
}

/** A path with its folder quiet and its file name plain: "ReelHub.Tests/Integration/" + "MetaWebhookTests.cs". */
function pathParts(p) {
  const at = p.lastIndexOf("/");
  return at < 0 ? h("span", { class: "file" }, p) : [h("span", { class: "dir" }, p.slice(0, at + 1)), h("span", { class: "file" }, p.slice(at + 1))];
}

/**
 * The activity as chapters: each stage starts one (per spec in a plan run, so two specs at once do not mix), and the
 * looks and edits after it go under it. The plan runner's own lines (started, built on, done, stopped) are milestones.
 */
function activityChapters(lines) {
  const chapters = [];
  const latest = new Map();
  for (const line of lines) {
    // An error can run over several lines (git's own message): [\s\S], not ".".
    const run = /^(START|STACK|DONE|SKIPPED|ERROR) (spec-\d+(?:\.json)?): ([\s\S]*)$/.exec(line.text);
    if (run) {
      const agent = run[2].replace(/\.json$/, "");
      // Built on others: said on its "Started" line, not as a line of its own.
      const started = chapters.findLast((c) => c.agent === agent && c.milestone === "START");
      if (run[1] === "STACK" && started) {
        started.title += `${LANG === "ar" ? "، " : ", "}${builtOn(run[3].replace(/, ([^,]*)$/, " and $1")).replace(/^Built/, "built")}`;
        continue;
      }
      const text = run[1] === "START" ? t("Started, with up to {0}", run[3].replace(/^up to /, ""))
        : run[1] === "STACK" ? builtOn(run[3]) : run[1] === "ERROR" ? t("Stopped: {0}", run[3]) : run[3];
      chapters.push({ agent, at: line.at, title: text, milestone: run[1], steps: [] });
      latest.delete(agent);
      continue;
    }
    const own = /^(spec-\d+(?:\.json)?): (.*)$/.exec(line.text);
    const agent = own ? own[1].replace(/\.json$/, "") : "";
    const text = own ? own[2] : line.text;
    if (line.stage || !latest.has(agent)) {
      const chapter = { agent, at: line.at, title: text, steps: [] };
      chapters.push(chapter);
      latest.set(agent, chapter);
      if (line.stage) continue;
    }
    latest.get(agent).steps.push({ at: line.at, text, step: describeStep(text) });
  }
  return chapters;
}

/** A folded chapter in a few words: "14 reads and searches, 3 changes". */
function chapterCounts(steps) {
  const looks = steps.filter((s) => s.step?.kind === "look").length;
  const edits = steps.filter((s) => s.step && (s.step.kind === "edit" || s.step.kind === "outside")).length;
  const refused = steps.filter((s) => s.step?.kind === "refused").length;
  return [
    looks && plural(looks, "look"),
    edits && plural(edits, "change"),
    refused && t("{0} refused", refused),
  ].filter(Boolean).join(LANG === "ar" ? "، " : ", ");
}

async function jobView(id) {
  const message = h("p", { class: "lede" }, "");
  const title = h("h1", { class: "job-title" }, "Working…");
  const kicker = h("p", { class: "ledger-row-meta" }, "");
  const extra = h("div", {});
  const progress = h("div", { class: "progress-block" }, progressBar(null, "In progress"));
  // What it is doing, as it goes: each stage and each look or edit, newest last.
  const spentLine = h("span", { class: "mono" }, "");
  const filters = h("div", { class: "activity-filter", role: "group", "aria-label": "Show the work of" });
  const activity = h("ol", { class: "activity", "aria-live": "polite", "aria-label": "What it is doing" });
  const activityCard = h("section", { class: "sheet activity-card", hidden: true, "aria-label": "What it is doing" },
    h("div", { class: "row between" }, h("div", { class: "caps" }, "What it is doing"), spentLine),
    filters,
    activity);
  // What the person chose: one spec to follow ("" for all), and chapters they opened or folded themselves.
  let only = "";
  const opened = new Map();
  let lastJob;
  const showActivity = (job) => {
    lastJob = job;
    const lines = job.activity ?? [];
    if (typeof job.spentSoFarUsd === "number") spentLine.textContent = t("{0} so far", money(job.spentSoFarUsd));
    if (lines.length === 0) {
      // Before the first look or edit the model is thinking, which can take half a minute: show a clock, not a still page.
      // Only for a model's work: a scan has no steps to show, and nothing is "thinking".
      if (job.state !== "running" || !["spec", "plan", "implement", "plan-run"].includes(job.kind)) return;
      activityCard.hidden = false;
      fill(activity, h("li", { class: "chapter now" },
        h("div", { class: "chapter-head" },
          h("span", { class: "mark", "aria-hidden": "true" }),
          h("span", { class: "at" }, sinceStart(job.startedAt, new Date().toISOString())),
          h("span", { class: "chapter-title muted" }, "Thinking before its first step…"))));
      return;
    }
    activityCard.hidden = false;
    const chapters = activityChapters(lines);
    const agents = [...new Set(chapters.map((c) => c.agent).filter(Boolean))];
    // Follow one spec: only when several are in the job.
    const state = new Map(chapters.filter((c) => c.milestone).map((c) => [c.agent, c.milestone]));
    fill(filters, agents.length > 1 && [
      h("button", { type: "button", class: "chip-btn", "aria-pressed": String(only === ""), onclick: () => ((only = ""), showActivity(lastJob)) }, "All"),
      agents.map((a) => h("button", { type: "button", class: "chip-btn", "aria-pressed": String(only === a), onclick: () => ((only = a), showActivity(lastJob)) },
        a, h("span", { class: `chip-state ${state.get(a) === "DONE" ? "done" : state.get(a) === "ERROR" || state.get(a) === "SKIPPED" ? "stopped" : "working"}` },
          state.get(a) === "DONE" ? "done" : state.get(a) === "ERROR" ? "stopped" : state.get(a) === "SKIPPED" ? "skipped" : "working"))),
    ]);
    const shownChapters = chapters.filter((c) => !only || c.agent === only);
    // The chapter each spec is on now: open unless the person folded it. Earlier ones fold unless opened.
    const current = new Set();
    if (job.state === "running") {
      for (const a of new Set(shownChapters.map((c) => c.agent))) {
        const last = [...shownChapters].reverse().find((c) => c.agent === a && !c.milestone);
        if (last && !["DONE", "ERROR", "SKIPPED"].includes(state.get(a))) current.add(last);
      }
    }
    const atBottom = activity.scrollHeight - activity.scrollTop - activity.clientHeight < 40;
    const keptScroll = activity.scrollTop;
    // Drawn again on every poll: the heading that had keyboard focus gets it back.
    const focusedKey = activity.contains(document.activeElement) ? document.activeElement.closest("[data-key]")?.dataset.key : undefined;
    fill(activity, shownChapters.map((c) => {
      const key = `${c.agent}|${c.at}|${c.title}`;
      // What a step came to ("Code checks: 4 of 4 passed.", "The review is done: …"): under its title, never folded.
      const notes = c.steps.filter((s) => !s.step);
      const tools = c.steps.filter((s) => s.step);
      const head = [
        h("span", { class: "mark", "aria-hidden": "true" }),
        h("span", { class: "at" }, sinceStart(job.startedAt, c.at)),
        c.agent && agents.length > 1 && !only && h("span", { class: "agent-chip" }, c.agent),
        h("span", { class: "chapter-main" },
          h("span", { class: "chapter-title" }, crewLine(c.title)),
          notes.length > 0 && h("span", { class: "chapter-notes" }, notes.map((s) => h("span", { class: "note" }, crewLine(s.text))))),
      ];
      if (c.milestone) {
        const tone = c.milestone === "DONE" ? "good" : c.milestone === "ERROR" || c.milestone === "SKIPPED" ? "bad" : "";
        return h("li", { class: `chapter milestone ${tone}` }, h("div", { class: "chapter-head" }, head));
      }
      const isNow = current.has(c);
      const open = opened.has(key) ? opened.get(key) : isNow;
      const counts = chapterCounts(tools);
      if (tools.length === 0) return h("li", { class: `chapter${isNow ? " now" : ""}` }, h("div", { class: "chapter-head" }, head));
      // Opened or folded by the person (a click, or Enter or Space on the heading): kept across redraws.
      const toggle = (event) => {
        event.preventDefault();
        opened.set(key, !open);
        showActivity(lastJob);
      };
      const details = h("details", { open, "data-key": key },
        h("summary", { class: "chapter-head", onclick: toggle }, head, !open && counts && h("span", { class: "chapter-counts" }, counts)),
        h("ol", { class: "trail" }, tools.map((s) =>
          h("li", { class: `trail-step ${s.step.kind}` },
            h("span", { class: "at" }, sinceStart(job.startedAt, s.at)),
            h("span", { class: "verb" }, s.step.verb),
            h("span", { class: "what" },
              s.step.quote !== undefined && h("span", { class: "pattern" }, `“${s.step.quote}”`),
              s.step.quote !== undefined && s.step.path && h("span", { class: "dir" }, " in "),
              s.step.path && pathParts(s.step.path),
              s.step.detail && h("span", { class: "detail" }, s.step.detail))))));
      return h("li", { class: `chapter${isNow ? " now" : ""}` }, details);
    }));
    activity.scrollTop = atBottom ? activity.scrollHeight : keptScroll;
    if (focusedKey !== undefined) activity.querySelector(`[data-key="${CSS.escape(focusedKey)}"] > summary`)?.focus();
  };
  // Beside the bar: where this job is in the whole journey, from the ticket to the proposal.
  const journeyCard = h("section", { class: "sheet", hidden: true, "aria-label": "Where this is" });
  // The bot from the logo works while the job runs: the one figure on the page that keeps moving. On the desk it
  // wears its paper outline, as in the logo.
  const figure = h("div", { class: "job-bot" }, bot("work", { size: 96, label: tr("Working"), halo: true }));
  const stamp = h("span", { class: "ledger-stamp warn" }, "Working");
  const lede = h("p", { class: "small job-leave" }, "You can leave this page; the work carries on.");
  // What it has spent so far and how long it has run, like the total at the foot of a receipt.
  const spent = h("strong", {}, "");
  const spentOf = h("span", { class: "spent-of" }, "");
  const ranFor = h("span", { class: "spent-of" }, "");
  /** Once the job has ended: the bot in its last pose, and the stamp says how it ended. */
  // A refresh that left rules for the person to check (W9): what was suggested, by kind, and "Check them".
  const waySuggested = (job) => {
    title.textContent = tr("Rules suggested for you to check.");
    ended("wave", "Needs you.");
    fill(progress);
    fill(extra, h("div", { class: "way-suggested" },
      h("p", { class: "way-count" }, h("strong", { class: "way-big" }, String(job.way.toCheck)), h("span", {}, "rules suggested")),
      h("ul", { class: "way-kinds", "aria-label": "By kind" }, job.way.groups.map(([group, n]) => {
        const [tile, label] = WAY_GROUPS[group] ?? WAY_GROUPS.structure;
        return h("li", { title: `${tr(label)}: ${n}` }, h("span", { class: "way-tile" }, icon(tile, { size: 52 }), h("span", { class: "count-badge" }, String(n))), h("span", {}, label));
      })),
      h("p", { class: "small muted" }, "Until you approve them, the crew is told nothing new about how this project writes code."),
      h("div", { class: "row" },
        h("a", { class: "btn primary big", href: `#/projects/${encodeURIComponent(job.project)}/way` }, icon("rule-suggest", { size: 18, tone: "current", stamp: false }), "Check them"),
        h("a", { class: "btn", href: "#/projects" }, "Later"))));
  };
  const ended = (pose, words) => {
    fill(figure, bot(pose, { size: 96, label: tr(words), live: false, halo: true }));
    stamp.textContent = tr(words).replace(/\.$/, "");
    stamp.className = `ledger-stamp ${pose === "cheer" ? "good" : "bad"}`;
    lede.hidden = true;
  };
  const KIND = { review: "review", pr: "pull request", spec: "spec draft", plan: "plan", "plan-run": "plan run", implement: "change", refresh: "project read" };
  const head = h("div", { class: "page-head job-head" },
    h("div", { class: "job-name" }, kicker, title, message, lede),
    h("div", { class: "proposal-verdict" },
      figure,
      stamp,
      h("span", { class: "cost-box" }, h("span", {}, "Spent"), spent, spentOf, ranFor)));
  const page = h("section", { class: "page" },
    head,
    h("div", { class: "proposal-cols" },
      h("div", { class: "proposal-main" },
        h("section", { class: "sheet", "aria-label": "Progress" }, progress, extra),
        activityCard),
      h("aside", { class: "proposal-next" }, journeyCard)));

  async function poll() {
    if (location.hash !== `#/job/${id}`) return;
    let job;
    try {
      job = await api(`/api/jobs/${id}`);
    } catch (error) {
      title.textContent = tr("This job is gone.");
      message.textContent = tr("The server was restarted, so it no longer knows about it. Check History.");
      return;
    }
    title.textContent = job.kind === "review" ? tr("The reviewers are reading your change.")
      : job.kind === "pr" ? tr("Opening a draft pull request.")
        : job.kind === "spec" ? tr("Drafting the spec.")
          : job.kind === "plan" ? tr("Splitting the request into a plan.")
            : job.kind === "plan-run" ? tr("Writing and checking the approved specs.")
              : job.kind === "implement" ? tr("Writing and checking the change.")
                : t("Reading {0}.", job.project);
    fill(message, crewLine(job.message ?? ""));
    kicker.textContent = t("{0} · {1} · started {2}", job.project, KIND[job.kind] ?? job.kind, when(job.startedAt));
    const usd = typeof job.spentUsd === "number" ? job.spentUsd : job.spentSoFarUsd;
    spent.textContent = typeof usd === "number" ? money(usd) : "—";
    spentOf.textContent = typeof job.totalUsd === "number" ? t("of {0} limit", money(job.totalUsd)) : "";
    ranFor.textContent = job.state === "running" ? t("running {0}", duration(Date.now() - Date.parse(job.startedAt))) : "";
    showActivity(job);
    // The bar, the step it is on and the time left; drawn again on every poll.
    fill(progress, job.state === "running" ? [progressBlock(job), job.kind === "plan-run" && agentsBlock(job), testsOfJob(job)] : []);
    journeyCard.hidden = false;
    fill(journeyCard, h("h2", { class: "sheet-k" }, "Where this is"), timeline(job));
    if (job.state === "running") return void setTimeout(poll, 1500);
    if (job.kind === "pr") {
      fill(progress);
      const back = h("a", { class: "btn", href: `#/proposal/${encodeURIComponent(job.proposalId ?? "")}` }, "Back to the proposal");
      if (job.state === "done") {
        title.textContent = tr("The draft pull request is open.");
        ended("cheer", "Done.");
        const url = /^https:\/\/github\.com\//.test(job.prUrl ?? "") ? job.prUrl : null;
        message.textContent = t("Branch {0}. Review it on GitHub, let CI run, and merge it yourself when it is right.", job.branch);
        fill(extra, h("div", { class: "row" }, url && h("a", { class: "btn primary", href: url, target: "_blank", rel: "noopener noreferrer" }, "Open it on GitHub"), back));
      } else {
        title.textContent = tr("The pull request was not opened.");
        ended("stopped", "Stopped.");
        fill(extra, back);
      }
      return;
    }
    if (job.state === "done" && job.kind === "review" && job.reviewId) return void (location.hash = `#/review/${job.reviewId}`);
    if (job.state === "done" && job.kind === "spec") return void (location.hash = `#/implement/new/${job.id}`);
    // A plan of one spec is one change: it opens on the spec page and runs alone, as a drafted spec does.
    if (job.state === "done" && job.kind === "plan") return void (location.hash = job.plan?.specs?.length === 1 ? `#/implement/new/${job.id}` : `#/implement/plan/${job.id}`);
    if (job.state === "done" && job.kind === "plan-run") return void (location.hash = `#/implement/runs/${job.id}`);
    if (job.state === "done" && job.kind === "implement" && job.proposalId) return void (location.hash = `#/proposal/${encodeURIComponent(job.proposalId)}`);
    if (job.state === "done" && job.kind === "refresh" && job.way?.toCheck > 0) return void waySuggested(job);
    if (job.state === "done" && job.kind === "refresh") return void (location.hash = `#/projects/${encodeURIComponent(job.project)}`);
    if (job.state === "done") return void (location.hash = "#/projects");
    title.textContent = tr("That did not work.");
    ended("stopped", "Stopped.");
    fill(progress);
    const back = h("a", { class: "btn", href: job.kind === "review" ? "#/review" : ["spec", "implement", "plan", "plan-run"].includes(job.kind) ? "#/implement/new" : "#/projects" }, "Go back");
    // Cut off part-way (a restart, a crash, a sleeping computer): it can carry on from its saved steps, so what was
    // already written, checked, reviewed or tested is not done or paid for again (2026-11-22).
    if (job.carriedOnBy) {
      message.textContent = tr("DevCrew was stopped while this was running. It was carried on as a new run.");
      return void fill(extra, h("div", { class: "row" }, h("a", { class: "btn primary", href: `#/job/${job.carriedOnBy}` }, "See the run that carried it on"), back));
    }
    if (job.cutOff && job.request) {
      message.textContent = tr("DevCrew was stopped while this was running. It can carry on from its last saved step: what was already written, checked, reviewed or tested is not done again.");
      const status = h("div", { role: "status" });
      const go = h("button", { class: "btn primary", type: "button" }, icon("ui-refresh", { size: 14, tone: "current", stamp: false }), "Carry on");
      go.addEventListener("click", async () => {
        go.disabled = true;
        try {
          const next = await api(`/api/jobs/${job.id}/carry-on`, {});
          location.hash = `#/job/${next.id}`;
        } catch (error) {
          fill(status, failure(error));
          go.disabled = false;
        }
      });
      return void fill(extra, h("div", { class: "row" }, go, back), status);
    }
    // A plan whose reply could not be read, even asked twice: what the planner wrote, as text only, so the person can
    // see it, or copy it to whoever looks into it, without opening the database (2026-12-02).
    const wrote = job.reply && h("details", { class: "wrote" },
      h("summary", { class: "linkbtn" }, "What the planner wrote"),
      h("p", { class: "small muted" }, "Its reply as it came: the start, and where it could not be read."),
      h("pre", { class: "code fail-msg", dir: "ltr" }, job.reply));
    fill(extra, wrote, back);
  }
  poll();
  return [page];
}

// ---------------------------------------------------------------- decide

async function decideView(id, wanted) {
  const review = await api(`/api/reviews/${id}`);
  const all = items(review);
  const keyOf = (item) => `${item.file}:${item.line}`;
  // Open the one that was asked for, else the first that is still undecided.
  let index = Number.isInteger(wanted) && wanted >= 0 && wanted < all.length ? wanted : all.findIndex((item) => !review.decisions[keyOf(item)]);
  if (all.length === 0 || index === -1) return doneView(id, review);

  const main = h("section", { class: "main" });
  const side = h("section", { class: "side stack" },
    h("div", { class: "card" },
      h("div", { class: "kicker" }, `${review.project} · ${reviewName(review)}`),
      h("h1", { class: "display" }, headline(review)),
      h("p", { class: "lede" }, t("The review took {0} and cost {1}.", seconds(review.durationMs), money(review.costUsd)))),
    h("div", { class: "card" }, reviewerRows(review)),
    h("a", { class: "btn", href: `#/review/${id}/done` }, "See all decisions"));

  async function decide(item, choice) {
    await api(`/api/reviews/${id}/decisions`, { file: item.file, line: item.line, choice });
    review.decisions[keyOf(item)] = choice;
    const next = all.findIndex((other, i) => i > index && !review.decisions[keyOf(other)]);
    const any = next !== -1 ? next : all.findIndex((other) => !review.decisions[keyOf(other)]);
    if (any === -1) return void (location.hash = `#/review/${id}/done`);
    index = any;
    draw();
    // A new problem starts at its title, not where the last one's buttons were.
    window.scrollTo(0, 0);
  }

  function draw() {
    const item = all[index];
    const chosen = review.decisions[keyOf(item)];
    const code = h("div", {});
    const status = h("span", { class: "small muted", role: "status" }, "DevCrew never changes your code.");
    const act = (label, choice, extraClass = "") =>
      h("button", {
        class: `btn big ${extraClass} ${chosen === choice ? "chosen" : ""}`,
        type: "button",
        onclick: async (event) => {
          event.currentTarget.disabled = true;
          try {
            if (choice === "copied") {
              const textToCopy = `${item.title}\n${item.file}:${item.line}\n\n${item.why}\n\n${tr("How to fix it")}: ${item.fix}`;
              await navigator.clipboard.writeText(textToCopy);
            }
            await decide(item, choice);
          } catch (error) {
            status.textContent = error.message;
            event.currentTarget.disabled = false;
          }
        },
      }, label);

    fill(main,
      h("div", { class: "row" },
        h("span", { class: "caps" }, t("Problem {0} of {1}", index + 1, all.length)),
        h("div", { class: "progress", role: "img", "aria-label": t("Problem {0} of {1}", index + 1, all.length) },
          all.map((other, i) => h("span", { class: i === index || review.decisions[keyOf(other)] ? "on" : "" }))),
        h("div", { class: "spacer" }),
        all.length > 1 && h("button", { class: "linkbtn", type: "button", onclick: () => { index = (index + 1) % all.length; draw(); } }, "Skip for now")),
      h("article", { class: "card big" },
        h("div", { class: "row" },
          h("span", { class: `tag ${item.tag.tone}` }, item.tag.label),
          h("span", { class: "small muted" }, t("Found by {0} · {1}", item.by, item.sure))),
        h("h2", { class: "title", dir: "auto" }, item.title),
        h("p", { class: "body", dir: "auto" }, withCode(item.why)),
        item.fix && h("div", { class: "fix" }, h("div", { class: "k" }, "How to fix it"), h("div", { class: "v", dir: "auto" }, withCode(item.fix))),
        item.others.map((note) => h("p", { class: "also muted" }, t("{0} also said:", REVIEWER[note.reviewer] ?? note.reviewer), " ", withCode(note.explanation))),
        h("div", {},
          h("button", {
            class: "linkbtn",
            type: "button",
            onclick: async () => {
              if (code.firstChild) return fill(code);
              try {
                const shown = await api(`/api/reviews/${id}/code?file=${encodeURIComponent(item.file)}&line=${item.line}`);
                fill(code, h("pre", { class: "code" }, shown.text));
              } catch (error) {
                fill(code, failure(error));
              }
            },
          }, t("Show the code · {0}, line {1}", item.file, item.line))),
        code),
      h("div", { class: "row" },
        act("Copy the fix", "copied", "primary"),
        act("I fixed it", "fixed"),
        act("Not a problem", "not_a_problem"),
        act("Look later", "later"),
        h("div", { class: "spacer" }),
        status));
  }
  draw();
  return [side, main];
}

// ---------------------------------------------------------------- done

async function doneView(id, loaded) {
  const review = loaded ?? (await api(`/api/reviews/${id}`));
  const all = items(review);
  const open = all.filter((item) => !review.decisions[`${item.file}:${item.line}`]).length;
  // The decisions are the point of this page, so they take the wide column; the reviewers and facts sit beside them.
  const side = h("section", { class: "side stack after" },
    h("div", { class: "card" },
      h("h2", { class: "card-title" }, "The three reviewers"),
      reviewerRows(review)),
    h("div", { class: "facts" },
      h("div", {}, h("div", { class: "k" }, "Size"), h("div", { class: "v" }, plural(review.files, "file"))),
      h("div", {}, h("div", { class: "k" }, "Cost"), h("div", { class: "v" }, money(review.costUsd))),
      h("div", {}, h("div", { class: "k" }, "Took"), h("div", { class: "v" }, seconds(review.durationMs)))),
    !review.ok && h("div", { class: "notice bad" }, "A reviewer did not finish, so this review is incomplete."));
  const main = h("section", { class: "main" },
    h("div", { class: "kicker" }, `${review.project} · ${reviewName(review)}`),
    h("div", { class: "card big" },
      h("div", {},
        h("h1", { class: "display" }, all.length === 0 ? headline(review) : open === 0 ? "All decided." : t("{0} still to decide.", open)),
        h("p", { class: "lede" }, all.length === 0
          ? t("The reviewers read {0} and raised nothing. It took {1} and cost {2}.", plural(review.files, "file"), seconds(review.durationMs), money(review.costUsd))
          : open > 0
            ? "Open one to decide it. Your decisions show DevCrew which findings are useful."
            : "Here is what you chose. Open any of them to change your mind.")),
      all.length > 0 && h("div", { class: "list" }, all.map((item, i) => {
        const choice = CHOICE[review.decisions[`${item.file}:${item.line}`]];
        return h("a", { href: `#/review/${id}/item/${i}`, "aria-label": `${item.title}. ${tr(item.tag.label)}. ${tr(choice?.label ?? "Not decided")}.` },
          h("span", { class: "grow" }, h("span", { class: "t", dir: "auto" }, item.title), h("span", { class: "d" }, item.tag.label)),
          h("span", { class: `tag ${choice?.tone ?? ""}` }, choice?.label ?? "Not decided"));
      }))),
    h("div", { class: "row" },
      h("a", { class: "btn primary", href: "#/review" }, "Review another change"),
      h("button", {
        class: "btn",
        type: "button",
        onclick: async () => {
          const { markdown } = await api(`/api/reviews/${id}/markdown`);
          const link = h("a", { href: URL.createObjectURL(new Blob([markdown], { type: "text/markdown" })), download: `review-${id}.md` });
          link.click();
          URL.revokeObjectURL(link.href);
        },
      }, "Download the review")));
  return [side, main];
}

// ---------------------------------------------------------------- projects

/** One run of a project's tests on a proposal: its verdict, where it ran, before and after, what broke. */
/** "690 passed · 1 failed · 22 skipped of 713": only the numbers the test tool gave. */
function countsLine(c) {
  if (!c) return "";
  const parts = [
    c.passed !== undefined && t("{0} passed", c.passed.toLocaleString(LOCALE)),
    c.failed !== undefined && t("{0} failed", c.failed.toLocaleString(LOCALE)),
    c.skipped ? t("{0} skipped", c.skipped.toLocaleString(LOCALE)) : false,
  ].filter(Boolean);
  if (parts.length === 0) return c.total ? t("{0} tests", c.total.toLocaleString(LOCALE)) : "";
  return c.total ? t("{0} of {1}", parts.join(" · "), c.total.toLocaleString(LOCALE)) : parts.join(" · ");
}

/**
 * Failing tests, each with the start of its error. `mark` says, for a test's name, whether it fails only with the
 * change. Names and messages are the project's own: shown as text, never as markup.
 */
function failureList(failures, mark) {
  if (!failures || failures.length === 0) return false;
  const shown = failures.slice(0, 12);
  return h("div", { class: "fail-list" },
    shown.map((f) =>
      h("details", { class: "fail" },
        h("summary", {},
          h("span", { class: "fail-name" }, f.name),
          mark && mark(f.name)),
        f.message ? h("pre", { class: "code fail-msg" }, f.message) : h("p", { class: "small muted" }, "No error message was given."))),
    failures.length > shown.length && h("p", { class: "small muted" }, t("and {0} more", failures.length - shown.length)));
}

/** One run of a suite while the change is tested (src/test-progress.ts): old or changed code, its counts and failures. */
function liveRunRow(run, mark) {
  const since = run.startedAt ? Date.parse(run.startedAt) : null;
  const took = since === null ? "" : duration((run.endedAt ? Date.parse(run.endedAt) : Date.now()) - since);
  const state = run.reused ? h("span", { class: `state ${run.result === "passed" ? "good" : "warn"}` }, t("{0} · kept from an earlier run", run.result === "passed" ? "Passed" : run.result === "timed out" ? "Timed out" : "Failed"))
    : run.state === "waiting" ? h("span", { class: "state" }, "Waiting its turn (memory or the database)")
    : run.state === "running" ? h("span", { class: "state warn" }, t("Running · {0}", took))
      : h("span", { class: `state ${run.result === "passed" ? "good" : "bad"}` }, t("{0} · {1}", run.result === "passed" ? "Passed" : run.result === "timed out" ? "Timed out" : "Failed", took));
  const counts = countsLine(run.counts);
  return h("div", { class: "live-run" },
    h("div", { class: "row between" }, h("strong", { class: "small" }, run.which === "old code" ? "Old code (before the change)" : run.which === "changed code" ? "With the change" : "With the change, run again"), state),
    counts && h("p", { class: "small mono" }, counts),
    run.state === "running" && run.lastLine && h("p", { class: "small muted mono live-line" }, run.lastLine),
    failureList(run.failures, run.which === "old code" ? null : mark));
}

/** The test step of one change: each suite, its runs and what fails. Drawn again on every poll while it runs. */
function liveTestsBlock(live) {
  return h("div", { class: "live-tests" },
    live.suites.map((s) => {
      const failedBefore = new Set((s.runs.find((r) => r.which === "old code")?.failures ?? []).map((f) => f.name));
      const mark = (name) => (s.newFailures ?? []).includes(name) ? h("span", { class: "tag bad" }, "Only with the change")
        : failedBefore.has(name) ? h("span", { class: "tag" }, "Failed before too") : false;
      const tag = s.state === "waiting" ? h("span", { class: "tag" }, "Waiting")
        : s.state === "running" ? h("span", { class: "tag blue" }, "Running")
          : h("span", { class: `tag ${s.verdict === "not affected" ? "" : s.verdict === "passed" || s.verdict === "already failing" ? "ok" : s.verdict === "run yourself" || s.verdict === "could not run" ? "warn" : "bad"}` }, TEST_VERDICT[s.verdict] ?? s.verdict ?? "Not run");
      return h("div", { class: "live-suite" },
        h("div", { class: "row between" }, h("span", { class: "strong break" }, s.suite), tag),
        s.runs.map((r) => liveRunRow(r, mark)));
    }));
}

/** On a job's page: the test step of each change being tested, by spec in a plan run. */
function testsOfJob(job) {
  const entries = Object.entries(job.tests ?? {});
  if (entries.length === 0) return false;
  return h("div", { class: "agents" },
    h("div", { class: "caps" }, "Tests"),
    entries.map(([agent, live]) => h("div", { class: "agent" }, agent && h("strong", {}, agent.replace(/\.json$/, "")), liveTestsBlock(live))));
}

function testBlock(run) {
  const failedBefore = new Set([...(run.base?.failing ?? []), ...(run.base?.failures ?? []).map((f) => f.name)]);
  const mark = (name) => (run.newFailures ?? []).includes(name) ? h("span", { class: "tag bad" }, "Only with the change")
    : failedBefore.has(name) ? h("span", { class: "tag" }, "Failed before too") : false;
  return [
    h("div", { class: "row" },
      h("span", { class: `state ${run.verdict === "not run" || run.verdict === "not affected" ? "" : run.verdict === "run yourself" ? "warn" : run.ok ? "good" : run.verdict === "could not run" ? "warn" : "bad"}` }, TEST_VERDICT[run.verdict] ?? run.verdict),
      run.command && run.image && h("span", { class: "small muted" }, h("code", { class: "inline" }, run.command.join(" ")), " in ", h("code", { class: "inline" }, run.image))),
    h("p", { class: "body" }, run.summary),
    run.base && run.proposal && h("div", { class: "facts" },
      h("div", {}, h("div", { class: "k" }, "Before the change"), h("div", { class: "v" }, testLine(run.base))),
      h("div", {}, h("div", { class: "k" }, "With the change"), h("div", { class: "v" }, testLine(run.proposal)))),
    // Each failing test with its error, marked new or old; older proposals have only the names of new failures.
    run.proposal?.failures?.length > 0
      ? [h("div", { class: "caps" }, "Failing with the change"), failureList(run.proposal.failures, mark)]
      : (run.newFailures ?? []).length > 0 && h("div", { class: "rows" }, run.newFailures.map((name) => h("div", {}, h("span", { class: "strong break" }, name), h("span", { class: "state bad" }, "Fails only with the change")))),
    run.proposal && !run.ok && h("details", {}, h("summary", { class: "linkbtn" }, "The test output (its end)"), h("pre", { class: "code" }, run.proposal.outputTail)),
  ];
}

/** A suite's test box (v5): built by DevCrew from its own recipe on each scan. */
function boxState(box, building) {
  if (!box) return h("span", { class: "state" }, building ? "Box waiting to be built" : "No box yet: refresh to build it");
  // Built from an older DevCrew recipe: not used for tests until a refresh rebuilds it.
  if (box.state === "ready" && box.outdated) {
    return h("span", { class: "state warn with-icon" }, icon("pkg-rebuild", { size: 26, stamp: false }), building ? "Box out of date: waiting its turn to be rebuilt" : "Box out of date: DevCrew's recipe changed, refresh to rebuild it");
  }
  if (box.state === "ready") return h("span", { class: "state good with-icon" }, icon("pkg-ready", { size: 26, stamp: false }), box.durationMs ? t("Box ready · built in {0}", seconds(box.durationMs)) : "Box ready");
  if (box.state === "building" && !box.interrupted && box.expectedMs) {
    // How long this build has run, against what a build like it took before.
    const ran = Date.now() - Date.parse(box.updatedAt);
    const label = tr(ran > box.expectedMs ? "Building its box: taking longer than usual" : t("Building its box · {0}", timeLeft(box.expectedMs - ran)));
    return h("span", { class: "box-progress" }, h("span", { class: "state warn" }, label), progressBar(Math.min(0.95, ran / box.expectedMs), label));
  }
  if (box.state === "building") return h("span", { class: "state warn" }, box.interrupted ? "Box build was cut off: refresh to build it" : "Building its box… (no estimate yet: no box like it was built before)");
  return h("span", { class: "state bad with-icon" }, icon("pkg-failed", { size: 26, stamp: false }), "Box failed");
}

/** Whether a project's test boxes are being built now. */
function boxesBuilding(p) {
  return Boolean(p.boxesBuilding || p.found?.suites.some((s) => s.box?.state === "building" && !s.box.interrupted));
}

/**
 * The boxes of a project being built one after another: how many are done, and about how long the rest will take,
 * from how long boxes like them took before. Without that history for one of them, no time is given.
 */
function boxesProgress(found) {
  // Suites whose tests start their own containers get no box, so they are not counted.
  const suites = found.filter((s) => !s.services?.includes("docker"));
  const done = suites.filter((s) => s.box && s.box.state !== "building" && !s.box.outdated).length;
  let left = 0;
  let known = true;
  for (const s of suites) {
    if (s.box && s.box.state !== "building" && !s.box.outdated) continue;
    if (!s.buildMs) known = false;
    else left += s.box?.state === "building" ? Math.max(0, s.buildMs - (Date.now() - Date.parse(s.box.updatedAt))) : s.buildMs;
  }
  const label = done === suites.length ? t("Test boxes: all {0} built", suites.length)
    : known ? t("Test boxes: {0} of {1} built · {2}", done, suites.length, timeLeft(left)) : t("Test boxes: {0} of {1} built", done, suites.length);
  return h("div", { class: "boxes-progress" }, progressBar(done / suites.length, label), h("p", { class: "small muted" }, label));
}

/**
 * A suite's test box as a parcel (the canvas design): its state in the icon and one word, bigger for more test files.
 * The whole line, with the box's state, on hover and for screen readers.
 */
function parcel(s, building, off) {
  const docker = s.services?.includes("docker");
  const b = s.box;
  const [name, word, tone, live] = docker ? ["pkg-yours", "run yourself", "muted"]
    : off ? ["pkg-yours", "boxes off", "muted"]
    : !b ? ["pkg-rebuild", building ? "waiting" : "no box yet", "warn"]
      : b.state === "ready" && b.outdated ? ["pkg-rebuild", "rebuild", "warn"]
        : b.state === "ready" ? ["pkg-ready", "ready", "good"]
          : b.state === "building" && !b.interrupted ? ["pkg-rebuild", "building", "warn", true]
            : b.state === "building" ? ["pkg-rebuild", "cut off", "warn"]
              : ["pkg-failed", "failed", "bad"];
  const detail = docker ? tr("Not run in the box: its tests start their own containers")
    : off ? tr("Not run: test boxes are turned off on this screen") : boxState(b, building).textContent;
  const said = `${s.text}. ${detail}`;
  const size = Math.round(44 + Math.min(1, (s.testFiles ?? 0) / 300) * 32);
  const where = s.path && s.path !== "." ? s.path.split(/[\\/]/).filter(Boolean).slice(-1)[0] : "";
  return h("li", { class: "parcel", title: said },
    h("span", { class: "parcel-box" }, icon(name, { size, motion: live ? "live" : "hover", stamp: false, label: said })),
    h("strong", { "aria-hidden": "true" }, s.runner),
    where && h("span", { class: "parcel-where", "aria-hidden": "true" }, where),
    h("span", { class: `parcel-state ${tone}`, "aria-hidden": "true" }, word));
}

/**
 * A project's test setup: shown, set or cleared. The command is typed by the person, never read from the project.
 * Where test boxes are off (DEVCREW_TEST_BOXES: the online screen without its own Docker), no box is built or run: its
 * suites are shown as not run, never as failed boxes asking to start Docker Desktop (2026-11-30).
 */
function testsRow(p, off) {
  const box = h("div", { class: "tests" });
  // What the last scan found (v5): plain code read the project's files; nothing was run.
  // Boxes are built one after another: while one is building, the others are waiting their turn.
  const building = !off && boxesBuilding(p);
  // A setup the person typed wins; otherwise the suites found are used, each in its box (v5, E3).
  const auto = !p.tests && (p.found?.suites.length ?? 0) > 0;
  const found = () => !p.found
    ? h("p", { class: "small muted" }, "Not looked for yet: refresh the project to find its tests.")
    : h("div", { class: "found-box" },
      building && boxesProgress(p.found.suites),
      p.found.suites.length > 0 && h("ul", { class: "parcels", "aria-label": "Test boxes, one per suite: every change is tested in each" }, p.found.suites.map((s) => parcel(s, building, off))),
      off && p.found.suites.length > 0 && h("p", { class: "small muted" }, "Test boxes are turned off on this screen, so changes proposed here are not tested. They need Docker: DEVCREW_TEST_BOXES=on turns them on where the screen has it."),
      !off && p.found.suites.filter((s) => s.box?.state === "failed" && s.box.detail).map((s) =>
        h("details", {}, h("summary", { class: "linkbtn" }, t("Why the {0} box failed (the end of its log)", s.runner)), h("pre", { class: "code" }, s.box.detail))),
      p.found.notes.length > 0 && h("ul", { class: "found" }, p.found.notes.map((n) => h("li", { class: "note" }, t("Left out: {0}", n)))));
  const show = () => fill(box,
    p.tests
      ? h("p", { class: "small" }, h("code", { class: "inline" }, p.tests.command.join(" ")), " in ", h("code", { class: "inline" }, p.tests.image), " (your setup: it is used instead of the boxes)")
      : found(),
    h("div", { class: "row" },
      !p.tests && !auto && h("span", { class: "small muted" }, p.found ? "No tests found: proposals for this project are not tested." : ""),
      h("div", { class: "spacer" }),
      // A setup of one's own runs in Docker too, so with boxes off it is only offered to change or clear one already there.
      (!off || p.tests) && h("button", { class: "linkbtn", type: "button", onclick: edit }, p.tests ? "Change my test setup" : auto ? "Use my own setup instead" : "Set up tests")));
  function edit() {
    const id = `t-${p.name}`;
    const image = h("input", { id: `${id}-image`, type: "text", spellcheck: "false", class: "mono", value: p.tests?.image ?? "", placeholder: `devcrew-test/${p.name}` });
    const command = h("input", { id: `${id}-command`, type: "text", spellcheck: "false", class: "mono", value: p.tests?.command.join(" ") ?? "", placeholder: "dotnet test" });
    const status = h("div", { role: "status" });
    const save = async (body) => {
      try {
        p.tests = (await api(`/api/projects/${encodeURIComponent(p.name)}/tests`, body)).tests;
        show();
      } catch (error) {
        fill(status, failure(error));
      }
    };
    fill(box,
      h("div", { class: "pair" },
        h("div", { class: "field" }, h("label", { for: `${id}-image` }, "Docker image"), image),
        h("div", { class: "field" }, h("label", { for: `${id}-command` }, "Test command"), command)),
      h("p", { class: "small muted" }, "Runs with no network and no secrets, on a copy of the code. The first word must be dotnet, npm, node, pytest or similar. Build the image yourself; DevCrew never downloads one."),
      status,
      h("div", { class: "row" },
        h("button", { class: "btn", type: "button", onclick: () => save({ image: image.value, command: command.value }) }, "Save"),
        p.tests && h("button", { class: "linkbtn", type: "button", onclick: () => save({ clear: true }) }, "Stop testing this project"),
        h("button", { class: "linkbtn", type: "button", onclick: show }, "Cancel")));
  }
  show();
  return box;
}

/** Folders and files an upload leaves out on the person's own computer, as the server refuses them too. */
const UPLOAD_SKIPPED = new Set(["node_modules", ".git", "bin", "obj", "dist", "build", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vs", ".vscode", "coverage", ".dart_tool", "packages"]);
const UPLOAD_SECRET = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)[^/]*|\.npmrc|\.pypirc|\.netrc)$/i;
const projectName = (text) => String(text).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
const kb = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * The sheet for adding a project: on this computer a folder (typed, picked in Windows' own window, or chosen from the
 * projects folder); on the online screen a folder uploaded from the browser; and from GitHub either way.
 */
function addProjectSheet(status, projects, run, error, me) {
  const person = me?.kind === "person";
  const added = new Map(projects.map((p) => [p.root.toLowerCase(), p.name]));
  const panel = h("div", { class: "add-panel" });
  const tabs = h("div", { class: "add-tabs", role: "tablist", "aria-label": "Where the project is" });
  const show = (which) => {
    for (const tab of tabs.children) tab.setAttribute("aria-selected", String(tab.dataset.tab === which));
    fill(error);
    fill(panel, which === "github" ? githubPanel() : status.online ? uploadPanel() : localPanel());
  };
  // A person adds projects from their GitHub only (decision G-D5): folders on the server and uploads are the owner's.
  const ways = person ? [["github", "From GitHub"]] : [["here", status.online ? "From your computer" : "From this computer"], ["github", "From GitHub"]];
  for (const [key, word] of ways) {
    tabs.append(h("button", { class: "add-tab", type: "button", role: "tab", "data-tab": key, onclick: () => show(key) }, word));
  }

  function nameField(id, value) {
    return h("input", { id, type: "text", value, maxlength: 64, autocomplete: "off", spellcheck: "false" });
  }

  // ---- this computer: the folder is read where it is
  function localPanel() {
    const path = h("input", { id: "add-path", type: "text", autocomplete: "off", spellcheck: "false", placeholder: `${status.projectsRoot}\\my-project` });
    const name = nameField("add-name", "");
    const said = h("p", { class: "small muted" });
    const list = h("div", { class: "folder-list" });
    const choose = (folder) => {
      path.value = folder.path;
      name.value = projectName(folder.name);
      const already = added.get(folder.path.toLowerCase());
      fill(said, already ? t("Already added as “{0}”.", already) : folder.git === false ? "Not a git project: pick the folder that holds .git." : "A git project · not added yet");
    };
    async function browse(dir) {
      try {
        const listed = await api(`/api/projects/folders${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`);
        fill(list,
          h("div", { class: "row folder-where" },
            listed.parent && h("button", { class: "btn small-btn", type: "button", "aria-label": "Up one folder", onclick: () => browse(listed.parent) }, "↑ Up"),
            h("span", { class: "kicker" }, listed.dir)),
          listed.folders.length === 0 ? h("p", { class: "small muted" }, "No folders here.") : h("ul", { class: "folders" }, listed.folders.map((f) => {
            const already = added.get(f.path.toLowerCase());
            return h("li", {},
              h("button", { class: "folder-open", type: "button", onclick: () => (f.git ? choose(f) : browse(f.path)) }, f.name),
              h("span", { class: `small ${already ? "good-text" : "muted"}` }, already ? t("Added as “{0}”", already) : f.git ? "Git project" : "Open to look inside"),
              f.git && !already && h("button", { class: "btn small-btn", type: "button", onclick: () => choose(f) }, "Choose"));
          })));
      } catch (problem) {
        fill(list, failure(problem));
      }
    }
    const pick = status.pickFolder && h("button", { class: "btn gold", type: "button", onclick: async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      fill(said, "Windows’ folder window is open: it may be behind this browser.");
      try {
        const picked = (await api("/api/projects/pick-folder", {})).path;
        if (picked) choose({ path: picked, name: picked.split(/[\\/]/).pop() });
        else fill(said, "No folder was picked.");
      } catch (problem) {
        fill(said, failure(problem));
      }
      button.disabled = false;
    } }, "Pick folder…");
    browse();
    return h("form", { class: "add-form", onsubmit: (event) => {
      event.preventDefault();
      run(() => api("/api/projects", { path: path.value, ...(name.value.trim() ? { name: name.value.trim() } : {}) }));
    } },
      h("div", { class: "field" }, h("label", { for: "add-path" }, "Project folder"), h("div", { class: "row" }, path, pick), said,
        pick && h("p", { class: "small muted" }, "“Pick folder…” opens Windows’ own folder window on this computer.")),
      h("div", { class: "field" }, h("span", { class: "label" }, "Or choose from your projects folder"), list),
      h("div", { class: "row add-go" },
        h("div", { class: "field narrow" }, h("label", { for: "add-name" }, "Name on the screen"), name),
        h("button", { class: "btn primary", type: "submit" }, "Add and read it")),
      h("p", { class: "small muted" }, "The folder is only read, where it is. Reading a project the first time takes a few minutes; building its test boxes downloads its packages."));
  }

  // ---- the online screen: a copy of the folder is uploaded
  function uploadPanel() {
    const input = h("input", { type: "file", webkitdirectory: true, multiple: true, hidden: true });
    const name = nameField("add-name", "");
    const summary = h("div", {});
    const progress = h("div", {});
    const where = h("p", { class: "small" });
    let chosen = [];
    const showWhere = () => fill(where, name.value && h("span", {}, h("strong", {}, "Saved on the server in "), h("code", { class: "inline" }, `${status.reposDir}/${projectName(name.value)}`), " · on your own server, not anywhere else"));
    name.addEventListener("input", showWhere);
    input.addEventListener("change", () => {
      const files = [...input.files];
      const top = files[0]?.webkitRelativePath.split("/")[0] ?? "";
      const left = { folders: new Set(), secrets: 0, large: 0 };
      chosen = [];
      for (const file of files) {
        const rel = file.webkitRelativePath.split("/").slice(1).join("/");
        const parts = rel.split("/");
        const skippedFolder = parts.slice(0, -1).find((part) => UPLOAD_SKIPPED.has(part));
        if (skippedFolder) left.folders.add(skippedFolder);
        else if (UPLOAD_SECRET.test(rel)) left.secrets++;
        else if (file.size > status.uploadFileMaxBytes) left.large++;
        else chosen.push({ file, path: rel });
      }
      const bytes = chosen.reduce((sum, c) => sum + c.file.size, 0);
      if (!name.value) name.value = projectName(top);
      showWhere();
      fill(summary, h("div", { class: "pair" },
        h("div", { class: "upload-box" }, h("p", { class: "label good-text" }, t("{0} · will be uploaded", top)), h("p", { class: "upload-count" }, `${plural(chosen.length, "file")} · ${kb(bytes)}`)),
        h("div", { class: "upload-box" }, h("p", { class: "label" }, "Left out on your computer"),
          h("p", { class: "small" }, [[...left.folders].join(" · ") || tr("no package or build folders"), plural(left.secrets, "secret file"), t("{0} over 300 KB", plural(left.large, "file"))].join(" · ")))));
    });
    return h("form", { class: "add-form", onsubmit: async (event) => {
      event.preventDefault();
      if (chosen.length === 0) return fill(summary, h("div", { class: "notice" }, "Pick a folder first."));
      const submit = event.submitter;
      submit.disabled = true;
      try {
        const { id } = await api("/api/uploads", {});
        let batch = [];
        let size = 0;
        let done = 0;
        const send = async () => {
          if (batch.length === 0) return;
          await api(`/api/uploads/${id}`, { files: batch });
          done += batch.length;
          fill(progress, progressBar(done / chosen.length, t("Uploading: {0} of {1} files", done, chosen.length)));
          batch = [];
          size = 0;
        };
        for (const c of chosen) {
          const data = await fileBase64(c.file);
          if (size + data.length > 5 * 1024 * 1024) await send();
          batch.push({ path: c.path, data });
          size += data.length;
        }
        await send();
        run(() => api(`/api/uploads/${id}/done`, { name: name.value }));
      } catch (problem) {
        fill(progress, failure(problem));
        submit.disabled = false;
      }
    } },
      h("div", { class: "notice info" }, h("strong", {}, "You’re on the online screen, so the folder is uploaded. "),
        "The server can’t open folders on your computer: your browser sends a copy of the folder’s files. Packages, builds and secret files are left out first, on your computer."),
      h("div", { class: "row" }, input, h("button", { class: "btn gold", type: "button", onclick: () => input.click() }, "Pick folder…")),
      summary, progress,
      h("div", { class: "row add-go" },
        h("div", { class: "field narrow" }, h("label", { for: "add-name" }, "Name on the screen"), name),
        h("button", { class: "btn primary", type: "submit" }, "Upload and read it")),
      where,
      h("ul", { class: "small muted plain-list" },
        h("li", {}, "An uploaded copy doesn’t follow your changes. Upload the folder again with the same name to refresh it."),
        h("li", {}, "It can be asked about, reviewed and changed, but it can’t open pull requests. For that, add it from GitHub."),
        h("li", {}, t("One upload can be up to {0} after the left-out folders.", kb(status.uploadMaxBytes)))));
  }

  // ---- GitHub: a copy in the screen's own folder, made with the GitHub token
  function githubPanel() {
    const repository = h("input", { id: "gh-repo", type: "text", autocomplete: "off", spellcheck: "false", placeholder: "https://github.com/owner/repo" });
    const branch = h("input", { id: "gh-branch", type: "text", autocomplete: "off", spellcheck: "false", placeholder: "Its main branch" });
    const name = nameField("gh-name", "");
    const list = h("div", {}, h("p", { class: "small muted" }, "Reading GitHub…"));
    // Where a person changes the repositories they gave the App; hidden while they have not installed it at all.
    const pickLink = person && me.installUrl && h("a", { class: "small", href: me.installUrl, target: "_blank", rel: "noopener noreferrer" }, "Pick repositories on GitHub");
    api("/api/projects/github").then(({ repositories, install }) => {
      const takenRoots = new Set(projects.map((p) => p.name));
      // A person who has not installed the App yet: where to install it and pick repositories (G7).
      if (install && pickLink) pickLink.hidden = true;
      if (install) return fill(list, h("p", { class: "small" }, "Install Your Agentors on your GitHub account, pick the repositories it may use, then come back here."), h("a", { class: "btn gold", href: install, target: "_blank", rel: "noopener noreferrer" }, "Install Your Agentors on GitHub"));
      fill(list, repositories.length === 0 ? h("p", { class: "small muted" }, person ? "You have not given Your Agentors any repository yet." : "Your token can’t see any repository.") : h("ul", { class: "folders" }, repositories.map((r) => {
        const short = projectName(r.fullName.split("/")[1]);
        return h("li", {},
          h("span", { class: "folder-open mono" }, r.fullName),
          h("span", { class: "tag" }, r.private ? "private" : "public"),
          takenRoots.has(short) ? h("span", { class: "small good-text" }, t("“{0}” is taken", short))
            : h("button", { class: "btn small-btn", type: "button", onclick: () => { repository.value = `https://github.com/${r.fullName}`; branch.value = r.defaultBranch; name.value = short; } }, "Choose"));
      })));
    }, (problem) => fill(list, h("p", { class: "small muted" }, problem.message)));
    repository.addEventListener("change", () => {
      const m = /([\w.-]+?)(?:\.git)?\/?$/.exec(repository.value.trim());
      if (m && !name.value) name.value = projectName(m[1]);
    });
    return h("form", { class: "add-form", onsubmit: (event) => {
      event.preventDefault();
      run(() => api("/api/projects/github", { repository: repository.value, ...(branch.value.trim() ? { branch: branch.value.trim() } : {}), ...(name.value.trim() ? { name: name.value.trim() } : {}) }));
    } },
      h("div", { class: "field" }, h("span", { class: "label" }, person ? "Repositories you gave Your Agentors on GitHub" : "Repositories your GitHub token can read"), list,
        pickLink),
      h("div", { class: "field" }, h("label", { for: "gh-repo" }, "Or paste a link to any repository"), repository),
      h("div", { class: "row add-go" },
        h("div", { class: "field narrow" }, h("label", { for: "gh-branch" }, "Branch"), branch),
        h("div", { class: "field narrow" }, h("label", { for: "gh-name" }, "Name on the screen"), name),
        h("button", { class: "btn primary", type: "submit" }, "Copy and read it")),
      person
        ? h("p", { class: "small muted" }, h("strong", {}, "Where it goes: "), "a copy kept on the Your Agentors server, made with your own GitHub access. Refresh on Projects brings in new commits. Nothing is ever pushed back from this copy. You can have 3 projects here, each up to 300 MB.")
        : h("p", { class: "small muted" }, h("strong", {}, "Where it goes: "), t("the screen’s own copy in {0}. Refresh on Projects brings in new commits. Nothing is ever pushed back from this copy. Private repositories are copied with the GitHub token from Settings.", status.reposDir)));
  }

  const sheet = h("section", { class: "sheet add-sheet", "aria-label": "Add a project" }, h("h2", { class: "title" }, "Add a project"), tabs, panel);
  show(person ? "github" : "here");
  return sheet;
}

/** Asks before removing a project: what is deleted, what is kept, and the name typed to confirm. */
function removeProjectDialog(p, status) {
  const copy = p.copy;
  const typed = h("input", { id: "rm-confirm", type: "text", autocomplete: "off", spellcheck: "false" });
  const said = h("div", {});
  const go = h("button", { class: "btn danger", type: "submit", disabled: true }, t("Remove {0}", p.name));
  typed.addEventListener("input", () => (go.disabled = typed.value !== p.name));
  const dialog = h("dialog", { class: "confirm-dialog", "aria-labelledby": "rm-title" },
    h("form", { method: "dialog", onsubmit: async (event) => {
      event.preventDefault();
      go.disabled = true;
      try {
        await api(`/api/projects/${encodeURIComponent(p.name)}/remove`, { confirm: typed.value });
        dialog.close();
        dialog.remove();
        // Removed from its own page: back to the list, where it is gone.
        if (location.hash === "#/projects") route();
        else location.hash = "#/projects";
      } catch (problem) {
        fill(said, failure(problem));
        go.disabled = false;
      }
    } },
      h("h2", { class: "title", id: "rm-title" }, t("Remove “{0}”?", p.name)),
      h("p", { class: "label bad-text" }, "Deleted"),
      h("ul", { class: "plain-list" },
        copy && h("li", {}, "Its copy in ", h("code", { class: "inline" }, p.root)),
        h("li", {}, "Its index: the code pieces Ask and the reviewers search"),
        h("li", {}, "Its test boxes")),
      h("p", { class: "label good-text" }, "Kept"),
      h("ul", { class: "plain-list" },
        h("li", {}, "History: its runs and what they cost"),
        h("li", {}, "Proposals already written for it"),
        h("li", {}, copy ? "Your own folders and your GitHub repository: never touched" : h("span", {}, "Your folder ", h("code", { class: "inline" }, p.root), ": never touched"))),
      h("div", { class: "field" }, h("label", { for: "rm-confirm" }, "Type ", h("strong", {}, p.name), " to remove it"), typed),
      said,
      h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: () => { dialog.close(); dialog.remove(); } }, "Keep it"),
        go)));
  document.body.append(dialog);
  dialog.showModal();
  typed.focus();
}

async function projectsView() {
  const [projects, status, me] = await Promise.all([api("/api/projects"), api("/api/status"), whoAmI()]);
  const error = h("div", {});
  const busy = status.job;
  // Someone else's job (G8): the screen is busy, without saying whose.
  const othersBusy = !busy && status.busy === true;

  const run = async (call) => {
    try {
      const job = await call();
      location.hash = `#/job/${job.id}`;
    } catch (problem) {
      fill(error, failure(problem));
    }
  };

  // Adding a project (2026-11-29, the canvas "Ask, Add project, Arabic"): a sheet with two tabs, opened from beside the
  // title; open from the start when there are no projects yet.
  const sheet = addProjectSheet(status, projects, run, error, me);
  sheet.hidden = projects.length > 0;
  const add = h("button", { class: "btn primary", type: "button", disabled: Boolean(busy) || othersBusy, "aria-expanded": String(!sheet.hidden),
    onclick: (event) => { sheet.hidden = !sheet.hidden; event.currentTarget.setAttribute("aria-expanded", String(!sheet.hidden)); } },
    icon("ui-add", { size: 14, tone: "current", stamp: false }), "Add a project");

  // How big each project is, in files read: green when it is up to date, amber when it needs a refresh.
  const chart = projects.length > 0 && h("section", { class: "sheet", "aria-label": "Size of each project" },
    barChart(projects.map((p) => ({ label: p.name, value: p.files, text: p.files.toLocaleString(LOCALE), tone: p.state === "current" ? "green" : "amber" })),
      t("Files read: {0}", projects.map((p) => `${p.name} ${p.files.toLocaleString(LOCALE)}`).join(LANG === "ar" ? "، " : ", "))),
    h("div", { class: "chart-foot" }, "files read"));

  // One small card per project, all the same size (2026-12-06, asked by Abdulrahman): its name, its stamp and its
  // folder. The card opens the project's own page, where its numbers, tests and buttons are.
  const cards = projects.map((p) =>
    h("a", { class: "sheet project-sheet project-link", href: `#/projects/${encodeURIComponent(p.name)}` },
      h("div", { class: "row between" }, h("h2", { class: "project-name" }, asIs(p.name)), projectStamp(p)),
      h("div", { class: "kicker project-root", title: p.root }, asIs(p.root))));

  return [h("section", { class: "page" },
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "Projects"), add),
    rules([
      ["rule-readonly", "Read-only", "Nothing in your project is ever changed. DevCrew reads each project once, so reviewers can look things up."],
      ["pkg-rebuild", "Refresh is free", "Refresh after big changes: a refresh only re-reads the files that changed. It costs nothing."],
    ]),
    busy && h("div", { class: "notice" }, h("a", { href: `#/job/${busy.id}` }, t("DevCrew is busy with {0}. See progress.", busy.project))),
    othersBusy && h("div", { class: "notice" }, "Another job is running on this screen. Try again when it has finished."),
    me.kind === "person" && !me.trusted && h("p", { class: "notice info" }, "Your projects’ tests are not run here: the owner of this screen has not turned test boxes on for you."),
    error,
    sheet,
    chart,
    cards.length > 0 ? h("div", { class: "sheet-grid project-grid" }, cards) : h("div", { class: "sheet" }, h("p", { class: "body" }, "No projects yet. Add one above.")))];
}

const PROJECT_STAMP = { current: ["good", "Ready"], stale: ["warn", "Refresh"], missing: ["bad", "Missing"] };

/** A project's stamp: Ready, Refresh or Missing, with when it was last read on hover. */
function projectStamp(p) {
  const [tone, word] = PROJECT_STAMP[p.state] ?? PROJECT_STAMP.missing;
  const said = p.state === "current" ? t("Up to date · refreshed {0}", when(p.refreshedAt))
    : p.state === "stale" ? t("May be out of date · refreshed {0}", when(p.refreshedAt)) : "The folder cannot be found";
  return ledgerStamp(tone, word, said);
}

/**
 * One project's own page (2026-12-06, asked by Abdulrahman): its stamp and folder, every button for it, its reviews
 * and test boxes, and its tests. The Projects list keeps only the name, the stamp and the folder.
 */
async function projectView(name) {
  const [projects, status, me] = await Promise.all([api("/api/projects"), api("/api/status"), whoAmI()]);
  const p = projects.find((x) => x.name === name);
  const crumb = h("p", { class: "kicker" }, h("a", { href: "#/projects" }, "Projects"), " / ", asIs(name));
  if (!p) return [h("section", { class: "page" }, crumb, h("p", { class: "notice" }, t("No project named {0}.", name)))];

  const error = h("div", {});
  const busy = status.job;
  // Someone else's job (G8): the screen is busy, without saying whose.
  const othersBusy = !busy && status.busy === true;
  // A person's tests run here only when the owner trusts them (decision G-D3).
  const noTests = status.testBoxes === false || (me.kind === "person" && !me.trusted);
  const run = async (call) => {
    try {
      const job = await call();
      location.hash = `#/job/${job.id}`;
    } catch (problem) {
      fill(error, failure(problem));
    }
  };
  const suites = p.found?.suites.length ?? 0;
  // One dot per review, like ticks in a ledger (at most 60; the number says the rest).
  const dots = Math.min(p.reviews, 60);

  // While boxes are building, the page draws itself again every 15 seconds so their bars move; not while the person
  // is typing a test setup in, which a redraw would wipe.
  const here = location.hash;
  if (!noTests && boxesBuilding(p)) {
    setTimeout(() => {
      if (location.hash === here && !document.querySelector(".project-page .tests input")) route();
    }, 15000);
  }

  return [h("section", { class: "page project-page" },
    crumb,
    h("div", { class: "page-head" }, h("h1", { class: "page-title project-title" }, asIs(p.name)), projectStamp(p)),
    h("p", { class: "kicker project-root", title: p.root }, asIs(p.root)),
    busy && h("div", { class: "notice" }, h("a", { href: `#/job/${busy.id}` }, t("DevCrew is busy with {0}. See progress.", busy.project))),
    othersBusy && h("div", { class: "notice" }, "Another job is running on this screen. Try again when it has finished."),
    me.kind === "person" && !me.trusted && h("p", { class: "notice info" }, "Your projects’ tests are not run here: the owner of this screen has not turned test boxes on for you."),
    error,
    // Icons only (asked by Abdulrahman, 2026-12-06): each button's name shows on hover and is what a screen reader says.
    h("div", { class: "row project-actions" },
      h("button", { class: `btn icon-btn${p.state === "stale" ? " primary" : ""}`, type: "button", title: "Refresh", "aria-label": "Refresh", disabled: Boolean(busy) || othersBusy || p.state === "missing", onclick: () => run(() => api(`/api/projects/${encodeURIComponent(p.name)}/refresh`, {})) },
        icon("ui-refresh", { size: 20, tone: "current", stamp: false })),
      h("a", { class: "btn icon-btn dashed", href: "#/review", title: "Review a change", "aria-label": "Review a change" }, icon("station-review", { size: 20, tone: "current", stamp: false })),
      // The project's way (W9): how it writes code, with the rules waiting for you as a gold count.
      h("a", { class: `btn icon-btn${p.rulesToCheck > 0 ? " way-waiting" : ""}`, href: `#/projects/${encodeURIComponent(p.name)}/way`, title: p.rulesToCheck > 0 ? t("{0} rules to check", p.rulesToCheck) : tr("How it writes code"), "aria-label": p.rulesToCheck > 0 ? t("{0} rules to check", p.rulesToCheck) : tr("How it writes code") },
        icon("rule-suggest", { size: 24, tone: "current", stamp: false }),
        p.rulesToCheck > 0 && h("span", { class: "count-badge" }, String(p.rulesToCheck))),
      h("button", { class: "btn icon-btn danger-quiet", type: "button", title: "Remove…", "aria-label": "Remove…", disabled: Boolean(busy), onclick: () => removeProjectDialog(p, status) },
        icon("ui-remove", { size: 20, tone: "current", stamp: false }))),
    h("section", { class: "sheet project-detail", "aria-label": p.name },
      h("div", { class: "project-stats" },
        h("div", {},
          h("span", { class: "stat" }, h("strong", {}, String(p.reviews)), h("span", {}, p.reviews === 1 ? "review" : "reviews")),
          dots > 0 && h("span", { class: "dots", "aria-hidden": "true" }, Array.from({ length: dots }, () => h("i", {})))),
        h("div", {},
          h("span", { class: "stat" }, h("strong", {}, String(suites)), h("span", {}, suites === 1 ? "test box" : "test boxes")))),
      h("hr", { class: "tear" }),
      testsRow(p, noTests)))];
}

// ---------------------------------------------------------------- the project's way (W9)

/** Each kind of rule: its tile (web/icons.js) and its name on the page. */
const WAY_GROUPS = {
  formatting: ["way-formatting", "Formatting"],
  naming: ["way-naming", "Naming"],
  structure: ["way-structure", "Where things live"],
  wiring: ["way-wiring", "Wiring"],
  errors: ["way-errors", "Errors"],
  data: ["way-data", "Data"],
  tests: ["way-tests", "Tests"],
  comments: ["way-comments", "Comments"],
  "language features": ["way-language", "Language features"],
};
const WAY_TABS = [["check", "To check", "rule-suggest"], ["approved", "Approved", "crew-correctness"], ["rejected", "Rejected", "way-reject"]];
const WAY_EMPTY = {
  check: "Nothing to check. The crew follows the rules you approved from its next run.",
  approved: "No rules approved yet. Until you approve some, the crew is told nothing about how this project writes code.",
  rejected: "Nothing rejected.",
};

/**
 * How a project writes code (the project's way, W9): the suggestions to check, the approved and the rejected rules,
 * grouped by kind; each card with where it comes from and its examples, whose lines open on press. Approve and Reject
 * are the person's decision, kept on the server (src/project-way.ts); only approved rules reach the crew.
 */
async function wayView(name) {
  const base = `/api/projects/${encodeURIComponent(name)}/way`;
  let way = await api(base);
  let tab = "check";
  let open = "";
  const error = h("div", {});
  const tabs = h("div", { class: "way-tabs", role: "group", "aria-label": "Rules" });
  const body = h("div", { class: "way-body" });
  const side = h("aside", { class: "way-side" });
  const listOf = { check: () => way.toCheck, approved: () => way.approved, rejected: () => way.rejected };

  const send = async (path, payload) => {
    try {
      way = await api(`${base}/${path}`, payload);
      fill(error);
      draw();
    } catch (problem) {
      fill(error, failure(problem));
    }
  };

  const source = (r) => {
    if (r.source.kind === "counted") {
      const share = Math.round((r.source.share ?? 0) * 100);
      const bar = h("span", { class: "way-meter-fill" });
      bar.style.width = `${share}%`;
      return h("span", { class: "way-source from-count", title: t("Counted: {0} of what was read", `${share}%`) },
        icon("ui-bars", { size: 14, tone: "current", stamp: false }), h("span", { class: "way-meter", "aria-hidden": "true" }, bar), `${share}%`);
    }
    if (r.source.kind === "settings") return h("span", { class: "way-source from-settings", title: tr("Set in the project's own settings file") }, icon("run-spec", { size: 14, tone: "current", stamp: false }), asIs(r.source.from ?? ""));
    return h("span", { class: "way-source from-code", title: tr("Read from the code by the rules reader") }, icon("rule-suggest", { size: 14, tone: "current", stamp: false }), "Read from the code");
  };

  const linesOf = (ex) => {
    const lines = way.lines?.[`${ex.path}:${ex.line}`];
    return h("figure", { class: "cited way-lines" },
      h("figcaption", {}, asIs(ex.path), " · ", t("line {0}", ex.line)),
      lines
        ? h("pre", { dir: "ltr" }, lines.map((l) => h("span", { class: `way-line${l.hit ? " hit" : ""}` }, h("span", { class: "cited-n" }, String(l.n)), l.text)))
        : h("p", { class: "small muted" }, "This file has changed since, so its lines cannot be shown."));
  };

  const card = (r) => {
    const decided = r.decision;
    const pressed = (ex) => open === `${r.key}|${ex.path}:${ex.line}`;
    const shown = r.examples.find(pressed);
    return h("article", { class: `way-card${decided ? ` ${decided}` : ""}` },
      decided && h("span", { class: `way-stamp ${decided}`, "aria-hidden": "true" }, decided === "approved" ? "Approved" : "Rejected"),
      h("div", { class: "way-main" },
        h("p", { class: "way-rule", dir: "ltr", lang: "en" }, asIs(r.text)),
        h("div", { class: "way-meta" },
          source(r),
          r.examples.map((ex) => h("button", { class: `way-example${pressed(ex) ? " on" : ""}`, type: "button", title: `${ex.path}:${ex.line}`, "aria-expanded": String(pressed(ex)),
            onclick: () => { open = pressed(ex) ? "" : `${r.key}|${ex.path}:${ex.line}`; draw(); } },
            icon("run-index", { size: 14, tone: "current", stamp: false }), asIs(`${ex.path.split("/").pop()}:${ex.line}`)))),
        decided === "approved" && r.seen === false && h("p", { class: "notice warn" }, "No longer seen in the code. It stays approved until you reject it."),
        shown && linesOf(shown),
        decided && h("p", { class: "small muted" }, t("Decided {0}", when(r.at)))),
      h("div", { class: "way-actions" },
        decided !== "rejected" && h("button", { class: "way-decide reject", type: "button", onclick: () => send("decide", { key: r.key, decision: "rejected" }) }, icon("way-reject", { size: 40, stamp: false }), "Reject"),
        decided !== "approved" && h("button", { class: "way-decide approve", type: "button", onclick: () => send("decide", { key: r.key, decision: "approved" }) }, icon("crew-correctness", { size: 40, stamp: false }), "Approve")));
  };

  const group = ([id, rules]) => {
    const [tile, label] = WAY_GROUPS[id] ?? WAY_GROUPS.structure;
    return h("section", { class: "way-group", "aria-label": label },
      h("div", { class: "way-group-head" }, icon(tile, { size: 40 }), h("h2", {}, label), h("span", { class: "count-badge" }, String(rules.length)),
        tab === "check" && rules.length > 1 && h("button", { class: "btn", type: "button", onclick: () => send("approve-group", { group: id }) },
          icon("ui-check", { size: 14, tone: "current", stamp: false }), t("Approve all {0}", rules.length))),
      rules.map(card));
  };

  const crew = () => {
    const waiting = way.toCheck.length;
    const row = (stamp, count, targets, said) => h("div", { class: "way-crew-row" },
      icon(stamp, { size: 34, stamp: false }), h("strong", {}, String(count)), h("span", { class: "way-arrow" }, icon("ui-arrow", { size: 16, tone: "muted", stamp: false })),
      h("span", { class: "way-crew-targets" }, targets.map((name) => icon(name, { size: 28, stamp: false }))), h("span", { class: "small muted" }, said));
    return h("section", { class: "sheet way-crew", "aria-label": "What the crew gets" },
      h("div", { class: "row" }, bot(waiting > 0 ? "wave" : "cheer", { size: 80, live: false }),
        h("p", { class: "way-count" }, h("strong", { class: "way-big" }, String(waiting)), h("span", {}, waiting > 0 ? "need you" : "all checked"))),
      row("crew-correctness", way.approved.length, ["crew-planner", "crew-implementer", "crew-correctness"], "the crew follows these"),
      row("rule-suggest", waiting, ["ui-lock"], "not used yet"),
      row("way-reject", way.rejected.length, ["ui-lock"], "never used"));
  };

  const draw = () => {
    fill(tabs, WAY_TABS.map(([id, label, stamp]) => h("button", { class: `way-tab${tab === id ? " on" : ""}`, type: "button", "aria-pressed": String(tab === id), onclick: () => { tab = id; open = ""; draw(); } },
      icon(stamp, { size: 28, stamp: false }), label, h("span", { class: "count-badge" }, String(listOf[id]().length)))));
    const byGroup = new Map();
    for (const r of listOf[tab]()) byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
    fill(body, byGroup.size === 0 ? h("div", { class: "way-empty" }, WAY_EMPTY[tab]) : [...byGroup].map(group));
    fill(side, crew(), h("p", { class: "small way-note" }, "A Refresh that finds nothing new costs nothing and keeps your decisions."));
  };
  draw();

  return [h("section", { class: "page way-page" },
    h("p", { class: "kicker" }, h("a", { href: "#/projects" }, "Projects"), " / ", asIs(name)),
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, t("How {0} writes code", name))),
    h("p", { class: "way-facts" },
      way.commit && h("span", {}, t("Counted at {0}", way.commit.slice(0, 7))),
      way.readAt && h("span", {}, t("Rules read {0}", when(way.readAt)))),
    way.notRead && h("p", { class: "notice warn" }, t("Rules not read: {0}", way.notRead)),
    way.commit === null && h("p", { class: "notice" }, "This project has not been read yet. Refresh it on Projects first."),
    error,
    tabs,
    h("div", { class: "way-cols" }, body, side))];
}

// ---------------------------------------------------------------- ask

/** How an answer came out, as a stamp: its tone, its word, and why, in a sentence. */
const ASK_OUTCOME = {
  answered: ["good", "Answered", "Every claim points to the code it came from."],
  dont_know: ["warn", "I don't know", "The code that was found does not answer this."],
  weak_retrieval: ["warn", "I don't know", "Nothing in the project matched the question's words, so no model was asked. It cost nothing."],
  ungrounded: ["bad", "Held back", "The answer did not point to code it was shown, so it was held back."],
};

/**
 * An answer's text with its [path:line] citations as small buttons that bring the cited lines into view. Everything
 * stays text, never HTML; a bracket that is not a citation stays as written.
 */
function withCitations(text, citations) {
  const out = [];
  let last = 0;
  for (const match of String(text).matchAll(/\[([^[\]]+)\]/g)) {
    const refs = match[1].split(/[,;]/).map((part) => /^\s*([^\s:]+):(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(part));
    if (refs.some((ref) => !ref)) continue;
    out.push(...withMarks(text.slice(last, match.index)));
    for (const [, file, start, end = start] of refs) {
      const i = citations.findIndex((c) => c.path === file && c.startLine === Number(start) && c.endLine === Number(end));
      const label = `${file.split("/").pop()}:${start}${end !== start ? `–${end}` : ""}`;
      out.push(i < 0
        ? h("span", { class: "cite", title: file }, label)
        : h("button", { class: "cite", type: "button", title: file, onclick: () => document.getElementById(`cite-${i}`)?.scrollIntoView({ behavior: "smooth", block: "center" }) }, label));
    }
    last = match.index + match[0].length;
  }
  out.push(...withMarks(text.slice(last)));
  return out;
}

/** One answer: its stamp and cost, its text with citations, and the exact lines each citation points to. */
/** The answer as the Librarian wrote it: its text with citations and the exact lines each points to. For developers. */
function askTechnical(view) {
  const [tone, word, why] = ASK_OUTCOME[view.outcome] ?? ["warn", view.outcome, ""];
  const facts = view.earlier
    ? t("Asked {0} · {1}", when(view.earlier), money(view.costUsd))
    : [money(view.costUsd), seconds(view.durationMs), view.searches > 0 && plural(view.searches, "extra search", "extra searches"),
      view.citations.length > 0 && t("{0} in the code", plural(view.citations.length, "place"))].filter(Boolean).join(" · ");
  return h("section", { class: "sheet ask-answer", "aria-label": "Answer" },
    h("div", { class: "row between" }, ledgerStamp(tone, word, why), h("span", { class: "kicker" }, facts)),
    String(view.answer).split(/\n\s*\n/).filter((p) => p.trim() !== "").map((p) => h("p", { class: "body ask-text", dir: "auto" }, withCitations(p, view.citations))),
    view.outcome !== "answered" && why && h("p", { class: "small muted" }, why),
    view.citations.length > 0 && h("div", { class: "ask-sources" },
      h("h3", { class: "label" }, "Where this comes from"),
      view.citations.map((c, i) => h("figure", { class: "cited", id: `cite-${i}`, tabindex: "-1" },
        h("figcaption", {}, `${c.path} · ${c.startLine === c.endLine ? t("line {0}", c.startLine) : t("lines {0}", `${c.startLine}–${c.endLine}`)}`),
        h("pre", { dir: "ltr" }, c.lines.map((l) => h("span", { class: "cited-line" }, h("span", { class: "cited-n" }, String(l.n)), asIs(l.text), "\n")),
          c.cut && h("span", { class: "muted" }, "…"))))));
}

/**
 * The small line pictures of a plain answer (src/plain-answer.ts, PLAIN_ICONS), plus the page's own few, as SVG paths
 * on a 16 by 16 grid. Drawn in the colour of the text around them.
 */
const LINE_ICONS = {
  person: ["M8 7.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6z", "M2.5 14c.6-2.8 2.8-4.5 5.5-4.5s4.9 1.7 5.5 4.5"],
  people: ["M5.5 7a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z", "M1.5 13c.4-2.2 2-3.6 4-3.6s3.6 1.4 4 3.6", "M11 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "M10.5 9.4c2 .1 3.6 1.5 4 3.6"],
  email: ["M3.5 3.5h9a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11V5a1.5 1.5 0 0 1 1.5-1.5z", "M2.5 4.5 8 9l5.5-4.5"],
  message: ["M2.5 3.5h11v7.5h-6l-3 2.5V11h-2z"],
  link: ["M6.5 9.5l3-3", "M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1", "M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1"],
  key: ["M5.5 13.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M7.6 8.4 13.5 2.5", "M11.5 4.5 13 6", "M9.8 6.2 11 7.4"],
  form: ["M4.5 2.5h7A1.5 1.5 0 0 1 13 4v9a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 13V4a1.5 1.5 0 0 1 1.5-1.5z", "M5.5 6.5h5", "M5.5 9h5", "M5.5 11.5h3"],
  calendar: ["M4 3.5h8A1.5 1.5 0 0 1 13.5 5v7a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V5A1.5 1.5 0 0 1 4 3.5z", "M2.5 6.5h11", "M5.5 2v3", "M10.5 2v3"],
  clock: ["M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z", "M8 4.5V8l2.5 1.5"],
  lock: ["M5 7.5h6a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1z", "M5.8 7.5V6a2.2 2.2 0 0 1 4.4 0v1.5"],
  phone: ["M5.5 1.5h5a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z", "M7.2 12.5h1.6"],
  money: ["M2 4.5h12v7H2z", "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
  list: ["M5.5 4.5h8", "M5.5 8h8", "M5.5 11.5h8", "M2.5 4.5h.01", "M2.5 8h.01", "M2.5 11.5h.01"],
  search: ["M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z", "M10.5 10.5 14 14"],
  settings: ["M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z", "M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"],
  check: ["M3.5 8.5l3 3 6-7"],
  cross: ["M4.5 4.5l7 7", "M11.5 4.5l-7 7"],
  page: ["M4 1.8h5l3 3v9.4H4z", "M9 1.8v3h3"],
  warn: ["M8 2 14.5 13.5h-13z", "M8 6.5v3.2", "M8 11.6h.01"],
  code: ["M5.5 4.5 2 8l3.5 3.5", "M10.5 4.5 14 8l-3.5 3.5"],
};
function lineIcon(name, size = 20) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) svg.setAttribute(k, String(v));
  for (const d of LINE_ICONS[name] ?? LINE_ICONS.check) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/**
 * The answer in plain words (2026-11-30, the canvas design "Ask answer · D · plain version"), for someone who does not
 * read code: each part of the question with its short answer, how it works as pictures, who gets through and who does
 * not, the one thing worth knowing, and what was not checked. The answer as the Librarian wrote it, with its code,
 * waits behind one button. Its text is the model's: shown as text, in its own language and direction.
 */
function plainAnswerView(view) {
  const plain = view.plain;
  const yesNo = plain.lang === "ar" ? { yes: "نعم", no: "لا" } : { yes: "Yes", no: "No" };
  const cost = view.earlier ? view.costUsd : view.costUsd + (view.plainCostUsd ?? 0);
  const technical = askTechnical(view);
  const dev = h("div", { class: "plain-dev", hidden: true }, technical);
  const toggle = h("button", { class: "btn small-btn", type: "button", "aria-expanded": "false" }, lineIcon("code", 16), h("span", {}, "For developers: show the code"));
  toggle.addEventListener("click", () => {
    dev.hidden = !dev.hidden;
    toggle.setAttribute("aria-expanded", String(!dev.hidden));
    fill(toggle.lastChild, dev.hidden ? "For developers: show the code" : "Hide the code");
  });
  return h("section", { class: "sheet ask-answer plain", "aria-label": "Answer" },
    h("div", { class: "plain-top" },
      h("span", { class: "plain-ok" }, h("span", { class: "plain-mark ok" }, lineIcon("check", 14)), "Answered from the project's own code"),
      view.citations.length > 0 && h("span", {}, t("Checked in {0}", plural(view.citations.length, "place"))),
      view.earlier && h("span", {}, t("Asked {0}", when(view.earlier))),
      h("span", {}, t("Cost {0}", money(cost)))),
    h("div", { class: "plain-body", lang: plain.lang, dir: plain.lang === "ar" ? "rtl" : "ltr" },
      h("div", { class: "plain-parts" }, plain.parts.map((part) => h("article", { class: "plain-part" },
        h("h3", { class: "plain-q" }, part.question),
        part.steps && h("ol", { class: "plain-steps", "aria-label": "How it works" }, part.steps.map((step) =>
          h("li", { class: "plain-step" }, h("span", { class: "plain-step-icon" }, lineIcon(step.icon, 28)), h("span", { class: "plain-step-label" }, step.label)))),
        h("div", { class: "plain-a-row" },
          part.verdict && h("span", { class: `plain-verdict ${part.verdict}` }, yesNo[part.verdict]),
          h("p", { class: "plain-a" }, part.answer)),
        part.detail && h("p", { class: "plain-detail" }, part.detail)))),
      plain.cases && h("section", { class: "plain-cases", "aria-label": plain.casesTitle ?? "Who it applies to" },
        h("h3", { class: "plain-h" }, plain.casesTitle ?? "Who it applies to"),
        h("ul", { class: "plain-case-grid" }, plain.cases.map((c) => h("li", { class: "plain-case" },
          h("span", { class: `plain-mark ${c.ok ? "ok" : "no"}` }, lineIcon(c.ok ? "check" : "cross", 16)),
          h("b", {}, c.who),
          h("span", { class: "sr-only" }, c.ok ? "Goes through." : "Does not go through."),
          h("span", { class: "plain-outcome" }, c.outcome))))),
      plain.note && h("div", { class: "plain-note" }, lineIcon("warn", 24), h("p", {}, h("b", {}, "Good to know:"), " ", plain.note))),
    h("div", { class: "plain-foot" },
      h("p", { class: "plain-unsure", lang: plain.lang, dir: "auto" }, plain.unsure ?? ""),
      toggle),
    dev);
}

/** One answer: in plain words when they were made, with the Librarian's own answer behind a button; else as it is. */
function askAnswer(view) {
  if (view.plain) return plainAnswerView(view);
  const technical = askTechnical(view);
  if (view.plainWhy) technical.append(h("p", { class: "small muted" }, t("The plain version was not made: {0}", trServer(view.plainWhy))));
  return technical;
}

async function askView() {
  const projects = (await api("/api/projects")).filter((p) => p.state !== "missing");
  const head = h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "Ask about a project"));
  if (projects.length === 0) {
    return [h("section", { class: "page" }, head,
      h("div", { class: "sheet" }, h("p", { class: "body" }, "Add a project first: the crew needs to read it once before it can answer."),
        h("div", {}, h("a", { class: "btn primary", href: "#/projects" }, "Go to Projects"))))];
  }
  const saved = localStorage.getItem("ask-project");
  const project = h("select", { id: "ask-project" }, projects.map((p) => h("option", { value: p.name, selected: p.name === saved }, p.name)));
  const readAt = h("p", { class: "kicker" });
  const question = h("textarea", { id: "ask-question", rows: 3, maxlength: 2000, placeholder: "Who can open the feedback form? Where is the contact form handled?" });
  const send = h("button", { class: "btn primary", type: "submit" }, "Ask");
  const cost = h("span", { class: "small muted" });
  const answer = h("div", { "aria-live": "polite" });
  const recent = h("div", { class: "ask-recent" });

  // What the answers come from: the branch and commit that were read, and whether the folder has moved on since.
  const describe = () => {
    const p = projects.find((x) => x.name === project.value);
    if (!p) return fill(readAt);
    const read = [p.readBranch && t("branch {0}", p.readBranch), p.commit && t("at {0}", p.commit)].filter(Boolean).join(" ");
    const now = [p.branch ? t("branch {0}", p.branch) : tr("another commit"), p.headCommit && t("at {0}", p.headCommit)].filter(Boolean).join(" ");
    fill(readAt, p.state === "current"
      ? t("Answers come from {0} · up to date · read {1}", read || "the copy that was read", when(p.refreshedAt))
      : h("span", {}, t("Answers come from {0}, read {1}.", read || "the copy that was read", when(p.refreshedAt)), " ",
        h("strong", {}, t("The folder is now on {0}.", now)), " ",
        h("a", { href: "#/projects" }, "Refresh it on Projects"), " to ask about that."));
  };
  async function loadRecent() {
    try {
      const data = await api(`/api/ask?project=${encodeURIComponent(project.value)}`);
      fill(cost, t("Usually $0.05 to $0.15 · at most {0}, your limit per question · nothing in the project changes", money(data.capUsd)));
      fill(recent, data.recent.length === 0
        ? h("p", { class: "small muted" }, "No questions yet.")
        : data.recent.map((r) => {
          const [tone, word] = ASK_OUTCOME[r.outcome] ?? ["warn", r.outcome];
          return h("button", { class: "ask-recent-item", type: "button", onclick: () => {
            question.value = r.question;
            fill(answer, askAnswer({ ...r, citations: [], earlier: r.at }));
          } }, h("span", { class: `ask-dot ${tone}`, "aria-hidden": "true" }), h("span", {}, h("bdi", {}, r.question), h("span", { class: "muted" }, ` · ${tr(word)} · ${money(r.costUsd)}`)));
        }));
    } catch (problem) {
      fill(recent, failure(problem));
    }
  }
  project.addEventListener("change", () => {
    localStorage.setItem("ask-project", project.value);
    describe();
    fill(answer);
    loadRecent();
  });
  const form = h("form", { class: "sheet ask-form", onsubmit: async (event) => {
    event.preventDefault();
    if (!question.value.trim()) return fill(answer, h("div", { class: "notice" }, "Write a question first."));
    send.disabled = true;
    fill(answer, h("div", { class: "notice" }, "Looking through the project and asking…"));
    try {
      fill(answer, askAnswer(await api("/api/ask", { project: project.value, question: question.value, lang: LANG })));
      loadRecent();
    } catch (problem) {
      fill(answer, failure(problem));
    }
    send.disabled = false;
  } },
    h("div", { class: "pair" },
      h("div", { class: "field" }, h("label", { for: "ask-project" }, "Project"), project, readAt)),
    h("div", { class: "field" }, h("label", { for: "ask-question" }, "Your question"), question),
    h("div", { class: "row" }, send, cost));
  describe();
  loadRecent();
  return [h("section", { class: "page" }, head,
    rules([
      ["rule-readonly", "Read-only", "Asking only reads the copy of the project that was last read. Refresh it on Projects to ask about newer code."],
      ["rule-capped", "Capped", "Every question is under your limit per question and your monthly limit. When nothing matches, no model is asked and it costs nothing."],
    ]),
    h("div", { class: "ask-cols" },
      h("div", { class: "ask-main" }, form, answer),
      h("aside", { class: "sheet ask-side", "aria-label": "Recent questions" }, h("h2", { class: "title" }, "Recent questions"), recent)))];
}

// ---------------------------------------------------------------- history

/** The golden-set runs are DevCrew testing itself, not your work: kept apart in History. */
const GOLDEN_PROJECT = "review-golden";

/** A review's name for a person: the branch, or "the last 3 commits of main" for a range picked on the Review page. */
function reviewName(r) {
  const recent = /^(.+)~(\d+)$/.exec(r.base ?? "");
  if (recent && recent[1] === r.head) return recent[2] === "1" ? t("The last commit of {0}", r.head) : t("The last {0} commits of {1}", recent[2], r.head);
  if (/^[0-9a-f]{7,40}(\^\d*)?$/.test(r.head ?? "")) return t("Commit {0}", r.head.slice(0, 8));
  return r.head ? (r.base ? t("{0}, compared with {1}", r.head, r.base) : r.head) : "A change";
}

async function historyView() {
  // Which project to show, and whether DevCrew's own golden-set runs are included: kept in the address, so Back works.
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const only = query.get("project") ?? "";
  // The charts come from the run log, which records each run's project: every kind of run, for the project chosen.
  const [all, spend, status, known] = await Promise.all([
    api("/api/reviews"),
    api(`/api/spend${only ? `?project=${encodeURIComponent(only)}` : ""}`),
    api("/api/status"),
    api("/api/projects"),
  ]);
  const golden = query.get("golden") === "1";
  const reviews = all.filter((r) => (golden || r.project !== GOLDEN_PROJECT) && (!only || r.project === only));
  const total = reviews.reduce((sum, r) => sum + r.costUsd, 0);
  // Every project you have, and any other a review was for: a project with only changes or questions can be chosen too.
  const projects = [...new Set([...known.map((p) => p.name), ...all.map((r) => r.project)].filter((p) => p !== GOLDEN_PROJECT))].sort();
  const goTo = (changes) => {
    const next = new URLSearchParams({ ...(only ? { project: only } : {}), ...(golden ? { golden: "1" } : {}), ...changes });
    for (const [k, v] of [...next]) if (!v) next.delete(k);
    location.hash = `#/history${next.size > 0 ? `?${next}` : ""}`;
  };
  const pick = h("select", { id: "h-project", onchange: (e) => goTo({ project: e.target.value }) },
    h("option", { value: "" }, "All projects"), projects.map((p) => h("option", { value: p }, p)));
  pick.value = only;
  const goldenBox = h("input", { id: "h-golden", type: "checkbox", checked: golden, onchange: (e) => goTo({ golden: e.target.checked ? "1" : "" }) });
  const hidden = all.filter((r) => r.project === GOLDEN_PROJECT).length;
  const undecided = reviews.filter((r) => r.decided < r.toDecide).length;
  // This month on one receipt: what was spent against the monthly limit, split by kind of run. With a project chosen,
  // only that project's runs, measured against the same limit, with the month's whole total beside it.
  const now = new Date();
  const TONE = { reviews: "ready", changes: "pr", questions: "questions", "plans and specs": "plans", "reading projects": "plans", "DevCrew's own tests": "not-ready" };
  // A person (decision D19): their own month, against their own limit; the charts by kind are the owner's.
  if (spend.person) return personHistory(spend, reviews, now);
  const parts = spend.byKind.filter((k) => k.usd > 0);
  const whole = Math.max(status.capUsd, status.spentUsd, 0.01);
  const sep = LANG === "ar" ? "، " : ", ";
  const stack = h("div", { class: "stack-bar", role: "img", "aria-label": `${only ? `${only}: ` : ""}${t("{0} of {1} this month: {2}", money(spend.totalUsd), money(status.capUsd), parts.map((k) => `${tr(k.kind)} ${money(k.usd)}`).join(sep) || tr("nothing yet"))}` },
    parts.map((k) => {
      const piece = h("i", { class: `tone-${TONE[k.kind] ?? "not-ready"}`, title: `${tr(k.kind)}: ${money(k.usd)}` });
      piece.style.width = `${(k.usd / whole) * 100}%`;
      return piece;
    }));
  const monthSheet = h("section", { class: "sheet", "aria-label": "This month" },
    h("div", { class: "row between" },
      h("h2", { class: "sheet-k" }, only ? `${now.toLocaleString(LOCALE ?? "en-GB", { month: "long" })} · ${only}` : now.toLocaleString(LOCALE ?? "en-GB", { month: "long" })),
      h("span", { class: "month-total" }, h("strong", {}, money(spend.totalUsd)), ` / ${money(status.capUsd)}`)),
    stack,
    h("div", { class: "legend", "aria-hidden": "true" },
      parts.length === 0 ? h("span", {}, "nothing spent yet this month") : parts.map((k) => h("span", {}, h("i", { class: `tone-${TONE[k.kind] ?? "not-ready"}` }), `${tr(k.kind)} ${money(k.usd)}`))),
    only && h("p", { class: "small muted" }, t("{0} spent this month across every project.", money(status.spentUsd))),
    // Each person's part (decision D19), and the owner's: they add up to the month's total.
    !only && spend.people?.length > 0 && h("p", { class: "small people-parts" },
      t("You: {0}", money(spend.ownerUsd)), spend.people.map((p) => [" · ", h("bdi", { dir: "ltr" }, asIs(p.login ?? "?")), ": ", money(p.usd)])));

  // Spend per day over the last seven days, every kind of run, on the desk.
  const dayName = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString(LOCALE ?? "en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const daySheet = h("section", { class: "desk-panel", "aria-label": "Spend per day" },
    h("h2", { class: "sheet-k" }, only ? t("Per day · {0}", only) : "Per day"),
    columnChart(spend.perDay.map((d, i) => ({ value: d.usd, tone: i === spend.perDay.length - 1 ? "today" : "day", title: `${dayName(d.day)}: ${money(d.usd)}` })),
      `${only ? `${only}${sep}` : ""}${t("spend per day, the last seven days: {0}", spend.perDay.map((d) => `${dayName(d.day)} ${money(d.usd)}`).join(sep))}`),
    h("div", { class: "row between chart-axis" }, h("span", {}, dayName(spend.perDay[0].day)), h("span", {}, "today")));

  // How many runs of each kind this month, as a strip of glyphs, then the reviews still to decide.
  const runsOf = (kind) => spend.byKind.find((k) => k.kind === kind)?.runs ?? 0;
  const kinds = h("section", { class: "kinds", "aria-label": "Runs this month, by kind" },
    h("div", {}, icon("station-review", { size: 22, tone: "gold", stamp: false }), h("strong", {}, String(runsOf("reviews"))), h("span", {}, "reviews")),
    h("div", {}, icon("station-implement", { size: 22, tone: "gold", stamp: false }), h("strong", {}, String(runsOf("changes"))), h("span", {}, "changes")),
    h("div", {}, icon("run-plan", { size: 22, tone: "gold", stamp: false }), h("strong", {}, String(runsOf("plans and specs"))), h("span", {}, "plans and specs")),
    h("div", {}, icon("ui-alert", { size: 22, tone: "gold", stamp: false }), h("strong", {}, String(undecided)), h("span", {}, "still to decide")));

  const dearest = Math.max(...reviews.map((r) => r.costUsd), 0.01);
  return [h("section", { class: "page" },
    h("div", { class: "page-head" },
      h("h1", { class: "page-title" }, "History"),
      h("div", { class: "row history-filters" },
        h("label", { class: "sr-only", for: "h-project" }, "Project"), pick,
        hidden > 0 && h("label", { class: "small check-label", for: "h-golden" }, goldenBox, " ", t("DevCrew's own test runs ({0})", hidden)))),
    h("div", { class: "history-top" }, monthSheet, daySheet),
    kinds,
    undecided > 0 && h("p", { class: "small history-note" },
      t("{0} problems nobody has decided on yet. Your decisions show which findings are useful.", plural(undecided, "review has", "reviews have"))),
    reviews.length === 0
      ? h("div", { class: "sheet" }, h("p", { class: "body" }, all.length === 0 ? "No reviews yet." : "No reviews match."))
      : h("section", { class: "sheet", "aria-label": "Reviews, newest first" },
        h("div", { class: "row between" },
          h("h2", { class: "sheet-k" }, "Reviews"),
          h("span", { class: "kicker" }, `${plural(reviews.length, "review")} · ${money(total)} · `, h("a", { href: "#/implement" }, "changes are under Implement"))),
        h("ol", { class: "latest history-list" }, reviews.map((r) => {
          const bar = h("i", {});
          bar.style.width = `${Math.max(3, (r.costUsd / dearest) * 100)}%`;
          const n = r.ok ? r.counts.blocker + r.counts.shouldFix + r.counts.nit : 0;
          const [tone, word, said] = !r.ok ? ["bad", "Stopped", "Did not finish"] : n === 0 ? ["good", "All good", "All good"] : ["warn", t("{0} to see", n), t("{0} to look at", plural(n, "thing"))];
          // Opens the first problem still to decide; the summary when all are decided.
          return h("li", {}, h("a", { href: `#/review/${r.id}` },
            h("span", { class: "latest-when" }, when(r.startedAt)),
            h("span", { class: "chip" }, r.project),
            h("span", { class: "latest-name" }, reviewName(r), h("span", { class: "latest-sub" }, t("{0} · {1} of {2} decided", plural(r.files, "file"), r.decided, r.toDecide))),
            h("span", { class: "row-cost" }, h("span", {}, money(r.costUsd)), h("span", { class: "cost-bar", "aria-hidden": "true" }, bar)),
            ledgerStamp(tone, word, said)));
        }))))];
}

/** A person's History (decision D19): their own month against their own limit, and their reviews. */
function personHistory(spend, reviews, now) {
  const used = h("i", {});
  used.style.width = `${spend.capUsd > 0 ? Math.min(100, (spend.spentUsd / spend.capUsd) * 100) : 0}%`;
  return [h("section", { class: "page" },
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "History")),
    h("section", { class: "sheet", "aria-label": "This month" },
      h("div", { class: "row between" },
        h("h2", { class: "sheet-k" }, now.toLocaleString(LOCALE ?? "en-GB", { month: "long" })),
        h("span", { class: "month-total" }, h("strong", {}, money(spend.spentUsd)), ` / ${money(spend.capUsd)}`)),
      h("span", { class: "meter", "aria-hidden": "true" }, used),
      h("p", { class: "small muted" }, t("Your own monthly limit. It starts again on {0}.", spend.startsAgain))),
    reviews.length === 0
      ? h("div", { class: "sheet" }, h("p", { class: "body" }, "No reviews yet."))
      : h("section", { class: "sheet", "aria-label": "Reviews, newest first" },
        h("h2", { class: "sheet-k" }, "Reviews"),
        h("ol", { class: "latest history-list" }, reviews.map((r) => h("li", {}, h("a", { href: `#/review/${r.id}` },
          h("span", { class: "latest-when" }, when(r.startedAt)),
          h("span", { class: "chip" }, r.project),
          h("span", { class: "latest-name" }, reviewName(r)),
          h("span", { class: "row-cost" }, money(r.costUsd))))))))];
}

// ---------------------------------------------------------------- settings

/** A limit's icon: the month's cap as a stamp, the others by what they limit. */
function limitIcon(key) {
  if (/PER_MONTH/.test(key)) return icon("rule-capped", { size: 40 });
  if (/PER_REVIEW/.test(key)) return icon("crew-correctness", { size: 40 });
  if (/PER_IMPLEMENT/.test(key)) return icon("crew-implementer", { size: 40 });
  if (/PER_PLAN/.test(key)) return icon("crew-planner", { size: 40 });
  if (/CONFIDENCE/.test(key)) return icon("rule-suggest", { size: 40 });
  if (/TOOL_CALLS_IMPLEMENTER/.test(key)) return icon("crew-implementer", { size: 40 });
  if (/TOOL_CALLS_(PLANNER|SPEC_WRITER)/.test(key)) return icon("crew-planner", { size: 40 });
  if (/PERSON_MAX_REPO_MB/.test(key)) return icon("rule-readonly", { size: 40 });
  return icon("crew-you", { size: 40 });
}

async function settingsView() {
  let { settings, spentUsd } = await api("/api/settings");
  const status = h("div", { role: "status" });
  const list = h("div", { class: "settings" });

  const show = (value, unit) => (unit === "usd" ? money(value) : unit === "mb" ? t("{0} MB", value) : String(value));
  // Where a value comes from when the page has not changed it (2026-12-02: a change here wins over all of these).
  const from = { environment: "Coolify or the environment", file: ".env", default: "the default" };

  async function save(changes, done) {
    try {
      ({ settings, spentUsd } = await api("/api/settings", { changes }));
      draw();
      fill(status, h("div", { class: "notice good-notice" }, done));
      refreshSpend();
    } catch (error) {
      fill(status, failure(error));
    }
  }

  const GROUPS = [
    ["money", "Money"],
    ["steps", "Steps: tool calls in one run"],
    ["people", "People who sign in with GitHub"],
  ];

  function row(s) {
    const whole = s.unit === "count" || s.unit === "mb";
    const input = h("input", {
      id: `s-${s.key}`,
      type: "number",
      inputmode: whole ? "numeric" : "decimal",
      min: s.min,
      max: s.max,
      step: s.unit === "mb" ? "10" : whole ? "1" : "0.05",
      value: s.value,
    });
    return h("article", { class: "limit-row" },
      h("span", { class: "limit-icon", "aria-hidden": "true" }, limitIcon(s.key)),
      h("div", { class: "limit-text" },
        h("label", { class: "setting-label", for: `s-${s.key}` }, s.label),
        h("p", { class: "small muted" }, s.help)),
      h("div", { class: "setting-input" }, s.unit === "usd" && h("span", { class: "prefix", "aria-hidden": "true" }, "$"), input),
      h("div", { class: "row small limit-state" },
        h("span", { class: s.source === "page" ? "strong" : "muted" },
          s.source === "page" ? t("Changed here. Without this change: {0}, from {1}.", show(s.without.value, s.unit), tr(from[s.without.source]))
            : s.source === "default" ? "The default."
            : t("From {0}. A change here wins over it.", tr(from[s.source]))),
        h("div", { class: "spacer" }),
        s.source === "page" && h("button", { class: "linkbtn", type: "button", onclick: () => save({ [s.key]: null }, t("{0}: your change is undone.", s.label)) }, "Undo my change"),
        h("button", { class: "btn", type: "button", onclick: () => save({ [s.key]: Number(input.value) }, t("{0} saved.", s.label)) }, "Save")),
      s.key === "DEVCREW_MAX_USD_PER_MONTH" && spentUsd >= s.value &&
        h("div", { class: "notice" }, t("This month has already spent {0}, so nothing can run until the limit is above that.", money(spentUsd))),
      s.key === "DEVCREW_MAX_USD_PER_MONTH" && spentUsd < s.value && spentLine(s.value));
  }

  function draw() {
    fill(list, GROUPS.map(([group, title]) => {
      const rows = settings.filter((s) => s.group === group);
      return rows.length > 0 && h("div", { class: "limit-group" }, h("h3", { class: "limit-group-title" }, title), rows.map(row));
    }));
  }

  /** This month's spending against the monthly limit: a thin bar over the sentence. */
  function spentLine(limit) {
    const used = h("i", {});
    // Set through the style object: the page's policy blocks style attributes.
    used.style.width = `${limit > 0 ? Math.min(100, (spentUsd / limit) * 100) : 0}%`;
    return h("div", { class: "spent" },
      h("span", { class: "meter", "aria-hidden": "true" }, used),
      h("div", { class: "kicker" }, t("Spent this month: {0}. {1} left.", money(spentUsd), money(limit - spentUsd))));
  }
  draw();

  const resetAll = h("button", {
      class: "btn",
      type: "button",
      onclick: () => {
        const changes = Object.fromEntries(settings.filter((s) => s.source === "page").map((s) => [s.key, null]));
        if (Object.keys(changes).length === 0) return fill(status, h("div", { class: "notice good-notice" }, "Nothing was changed here."));
        save(changes, "Every change made here is undone.");
      },
    }, icon("ui-refresh", { size: 14, tone: "current", stamp: false }), "Undo all my changes");

  // The house rules, as stamps: what DevCrew never does, whatever the settings (CLAUDE.md's hard boundaries).
  const house = h("section", { class: "sheet", "aria-label": "House rules" },
    h("h2", { class: "sheet-k" }, "House rules"),
    h("ul", { class: "house-rules" }, [
      ["rule-suggest", "Suggest only", "DevCrew only suggests: it never merges, deploys or changes your project. Its one write is a draft pull request, after you type yes."],
      ["rule-merge", "You merge", "A person merges every pull request; DevCrew opens drafts only, on a new devcrew/* branch, never forced."],
      ["rule-sealed", "Sealed tests", "Tests run in a box with no network and no secrets, on a copy of the code."],
      ["rule-capped", "Capped spend", "Every model call goes through the per-run and per-month limits above."],
      ["rule-secrets", "No secrets logged", "Keys and tokens are never logged or shown again once saved."],
      ["rule-readonly", "Projects read-only", "Your projects are only read. Nothing in them is ever changed."],
    ].map(([name, short, long]) => h("li", { title: long }, icon(name, { size: 60 }), h("strong", { "aria-hidden": "true" }, short), h("span", { class: "sr-only" }, long)))));

  return [h("section", { class: "page" },
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "Settings"), resetAll),
    rules([
      ["rule-capped", "Checked first", "The limits stop DevCrew before it spends: a review that could cost more than its limit is refused before anything is spent. Raise the limits to test more; reset them when you are done."],
      ["rule-saved", "Changed here, kept", "A limit changed here is kept in DevCrew's database and wins over .env and Coolify's settings, on this screen and on the command line. Keys and tokens are saved in .env."],
    ]),
    status,
    h("section", { class: "sheet", "aria-label": "Limits" }, h("h2", { class: "sheet-k" }, "Limits"), list),
    house,
    (await whoAmI()).gitHubSignIn && h("section", { class: "sheet", "aria-label": "People" }, await peopleSection()),
    h("section", { class: "sheet" }, await keysSection()))];
}

/**
 * People who signed in with GitHub (decision D19), for the owner: when each last signed in, their month, Trusted (their
 * projects' tests run here) and Block, which works at once. And what all of them have spent of their half of the month.
 */
async function peopleSection() {
  const status = h("div", { role: "status" });
  const body = h("div", {});
  async function draw() {
    const data = await api("/api/people");
    if (data.people.length === 0) return fill(body, h("p", { class: "body muted" }, "Nobody has signed in with GitHub yet."));
    fill(body,
      h("p", { class: "small" }, t("People together: {0} of their {1} this month.", money(data.peopleSpentUsd), money(data.peopleShareUsd))),
      h("ul", { class: "people-list" }, data.people.map((p) => {
        const act = (what, done) => async () => {
          try {
            await api(`/api/people/${p.githubId}/${what}`, {});
            fill(status, h("div", { class: "notice good-notice" }, done));
            await draw();
          } catch (error) {
            fill(status, failure(error));
          }
        };
        const trusted = h("input", { id: `trust-${p.githubId}`, type: "checkbox", checked: p.trusted, disabled: p.blocked,
          onchange: (event) => act(event.target.checked ? "trust" : "untrust", event.target.checked ? t("{0} is trusted: their tests run here.", p.login) : t("{0} is no longer trusted.", p.login))() });
        return h("li", { class: "person-row" },
          h("div", { class: "person-who" },
            h("strong", { class: "mono", dir: "ltr" }, asIs(p.login)), p.name && h("span", { class: "small muted" }, asIs(p.name)),
            p.blocked ? h("span", { class: "tag bad-text" }, "Blocked") : !p.signedIn && h("span", { class: "tag" }, "Signed out")),
          h("span", { class: "small muted" }, t("Last signed in {0}", when(p.lastSignedInAt))),
          h("span", { class: "small" }, t("{0} of {1} this month", money(p.spentUsd), money(data.capUsd))),
          h("label", { class: "small check-label", for: `trust-${p.githubId}` }, trusted, " ", "Trusted: tests run here"),
          p.blocked
            ? h("button", { class: "btn", type: "button", onclick: act("unblock", t("{0} can sign in again.", p.login)) }, "Unblock")
            : h("button", { class: "btn danger-quiet", type: "button", onclick: () => confirm(t("Block {0}? They are signed out at once and cannot sign in until you unblock them.", p.login)) && act("block", t("{0} is blocked.", p.login))() }, "Block"));
      })));
  }
  await draw();
  return [h("h2", { class: "sheet-k" }, "People"),
    h("p", { class: "small muted" }, "Anyone with a GitHub account can sign in. Each works on their own repositories, within their own monthly limit."),
    status, body];
}

/**
 * Keys and tokens, saved into .env. Write-only: the server says whether each is set and, for a secret, its last
 * four characters; a saved key is never shown again, and the box is emptied after Save.
 */
async function keysSection() {
  let { auth, keys } = await api("/api/keys");
  const using = h("p", { class: "notice info" });
  const list = h("div", { class: "settings" });
  // Each card says what happened to it, in the card itself.
  const statusOf = new Map();

  /** Saves or removes one key. On success the cards are drawn again (an empty box); on a refusal the box keeps what was pasted. */
  async function save(key, value, done) {
    try {
      ({ auth, keys } = await api("/api/keys", { key, value }));
      draw();
      fill(statusOf.get(key), h("div", { class: "notice good-notice" }, done));
      return true;
    } catch (error) {
      fill(statusOf.get(key), failure(error));
      return false;
    }
  }

  function draw() {
    fill(using, auth === "subscription"
      ? "DevCrew pays for Claude with your own Claude plan now (DEVCREW_AUTH=subscription), so the Claude plan token is the one used, if set."
      : "DevCrew pays for Claude per token now (DEVCREW_AUTH=api_key), so the Anthropic API key is the one used.");
    fill(list, keys.map((k) => {
      const locked = k.source === "environment";
      const input = h("input", {
        id: `k-${k.key}`,
        type: k.kind === "secret" ? "password" : "url",
        autocomplete: "off",
        spellcheck: "false",
        maxlength: 512,
        placeholder: k.kind === "url" ? "http://localhost:3100" : k.set ? "Paste a new one to replace it" : "Paste it here",
        disabled: locked,
      });
      const saveButton = h("button", { class: "btn", type: "button", disabled: true }, "Save");
      input.addEventListener("input", () => (saveButton.disabled = input.value.trim() === ""));
      saveButton.addEventListener("click", async () => {
        saveButton.disabled = true;
        if (!(await save(k.key, input.value, t("{0} saved. It is not shown again.", k.label)))) saveButton.disabled = input.value.trim() === "";
      });
      const cardStatus = h("div", { role: "status" });
      statusOf.set(k.key, cardStatus);
      return h("article", { class: "card setting" },
        h("div", { class: "row" },
          h("div", { class: "grow" },
            h("label", { class: "setting-label", for: `k-${k.key}` }, k.label),
            h("p", { class: "small muted" }, k.help)),
          h("div", { class: "setting-input key" }, input)),
        k.note && h("div", { class: "notice" }, k.note),
        h("div", { class: "row small" },
          h("span", { class: k.set ? "strong set-dot on" : "muted set-dot" },
            locked ? "Set outside DevCrew (shell or Docker), so it is locked here."
              : !k.set ? "Not set."
              : k.kind === "secret" ? t("Set, ending in {0}.", k.shown)
              : t("Set: {0}", k.shown)),
          h("div", { class: "spacer" }),
          !locked && k.source === "file" && h("button", { class: "linkbtn", type: "button", onclick: () => save(k.key, null, t("{0} removed from .env.", k.label)) }, "Remove"),
          !locked && saveButton),
        cardStatus);
    }));
  }
  draw();

  return h("div", { class: "keys" },
    h("h2", { class: "title" }, "Keys and tokens"),
    h("p", { class: "small muted" }, "Saved in DevCrew's .env file on this computer, which git ignores; the command line uses them too. Once saved, a key is never shown again, only its last four characters. This screen has no sign-in, so it only listens on this computer."),
    using,
    list);
}

// ---------------------------------------------------------------- implement

// A proposal's status in everyday words.
const STATUS = {
  ready: { label: "Ready to look at", tone: "good", tag: "blue" },
  "not ready": { label: "Not ready", tone: "warn", tag: "warn" },
  failed: { label: "Did not finish", tone: "bad", tag: "bad" },
};
const statusOf = (status) => STATUS[status] ?? { label: status, tone: "", tag: "" };

/** A patch as lines a person can read: added, removed and context lines, each as text. */
function diffView(patch) {
  return h("pre", { class: "code diff" }, patch.replace(/\n$/, "").split("\n").map((line) => {
    const kind = /^(diff --git|index |new file|deleted file|similarity|rename |--- |\+\+\+ )/.test(line) ? "meta"
      : line.startsWith("@@") ? "hunk"
        : line.startsWith("+") ? "add"
          : line.startsWith("-") ? "del"
            : "";
    return h("span", { class: kind ? `ln ${kind}` : "ln" }, asIs(line || " "));
  }));
}

function copyButton(label, text) {
  const button = h("button", { class: "btn", type: "button" }, label);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = tr("Copied");
    } catch {
      button.textContent = tr("Could not copy: select it below");
    }
    setTimeout(() => (button.textContent = tr(label)), 2500);
  });
  return button;
}

/** A reason as the run says it ("the review raised 1 blocker"), as a sentence. */
const sentence = (s) => { const said = String(s ?? "").trim(); return said ? `${said[0].toUpperCase()}${said.slice(1)}${/[.!?]$/.test(said) ? "" : "."}` : ""; };
const NUMBER_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
/** A glyph that takes the colour of the text around it, so it reads on paper in both themes and on the desk. */
const glyph = (name, size = 20) => icon(name, { size, tone: "current", motion: "off", stamp: false });

/**
 * What stands between a not-ready proposal and a pull request, one item each (design C, asked for by Abdulrahman,
 * 2026-11-23: "a lot of text", make it match the stamps): each must-fix finding, each failed check, each test suite
 * that is not passing, and any other reason the run gave. The full note of each waits behind a click.
 */
function leftItems(p) {
  const out = [];
  for (const i of (p.review?.issues ?? []).filter((x) => x.severity === "blocker")) {
    const note = i.notes?.[0] ?? {};
    out.push({
      stamp: REVIEWER_ICON[i.reviewers?.[0]] ?? "crew-correctness", tag: "Must fix", title: i.title,
      where: `${i.file}:${i.line} · ${listed((i.reviewers ?? []).map((r) => t("{0} reviewer", REVIEWER[r] ?? r)))} · ${LANG === "ar" ? tr(sure(i.confidence)) : sure(i.confidence).toLowerCase()}`,
      full: [note.explanation && h("p", { class: "body" }, withCode(note.explanation)),
        note.suggestion && h("div", { class: "fix" }, h("div", { class: "k" }, "How to fix it"), h("div", { class: "v" }, withCode(note.suggestion)))],
    });
  }
  for (const c of p.checks.filter((x) => !x.passed)) {
    out.push({
      stamp: "crew-correctness", tag: "Check failed", title: c.why, where: c.file,
      full: [h("p", { class: "body" }, `${c.file}${c.line ? `:${c.line}` : ""} ${tr(`must ${c.must}`)} `, h("code", { class: "inline" }, c.pattern), c.reason ? `. ${c.reason}` : ".")],
    });
  }
  const suites = p.tests ? (p.tests.suites?.length ? p.tests.suites : [p.tests]) : [];
  for (const s of suites.filter((x) => !x.ok && !["not affected", "run yourself", "not run"].includes(x.verdict))) {
    out.push({ stamp: "crew-runner", tag: TEST_VERDICT[s.verdict] ?? s.verdict, title: s.suite ? t("Tests in {0}", s.suite) : "Tests", where: s.summary, full: testBlock(s) });
  }
  // Reasons the items above do not already say: the implementer stopped early, an edit was refused, a reviewer did not finish.
  for (const r of p.reasons.filter((x) => !/review raised \d+ blocker|code checks? failed|\btests?\b/i.test(x))) {
    const refused = /refused/.test(r) && p.refused.length > 0;
    out.push({
      stamp: /reviewer/.test(r) ? "crew-security" : "crew-implementer", tag: "Stopped", title: sentence(r), where: "",
      full: refused ? [h("div", { class: "rows" }, p.refused.map((x) => h("div", {}, h("span", { class: "strong break" }, x.file), h("span", { class: "small muted" }, x.reason))))] : [],
    });
  }
  return out;
}

/** The rounds as dots: kept in gold, thrown away dashed, and the rounds a fix could still add. A dot opens its round. */
function roundTrack(p, openRound) {
  const rounds = p.rounds ?? [];
  if (rounds.length === 0) return false;
  const more = p.fix?.can ? p.fix.rounds : 0;
  return h("div", { class: "pc-track", role: "group", "aria-label": "Rounds so far" },
    rounds.map((r, i) => [i > 0 && h("span", { class: "pc-seg", "aria-hidden": "true" }),
      h("button", { class: `pc-dot ${r.kept ? "kept" : "lost"}`, type: "button", title: t("Round {0}: {1}", r.round, r.kept ? "kept" : "thrown away"), onclick: () => openRound(r.round) }, `R${r.round}`)]),
    more > 0 && [h("span", { class: "pc-seg", "aria-hidden": "true" }), h("span", { class: "pc-dot more", title: t("Up to {0} more if you fix it", more) }, `+${more}`)]);
}

/** Whether a round was stopped by a generated file DevCrew never writes, and whether that was EF's migration files. */
function generatedWall(p) {
  const rounds = p.rounds ?? [];
  const said = (r) => [r.handoff, ...(r.refused ?? []).map((x) => `${x.file} ${x.reason}`)].join("\n");
  const generated = rounds.some((r) => (r.refused ?? []).some((x) => /generated/i.test(x.reason)) || (r.round > 1 && /generated (code|file)/i.test(r.handoff)));
  const ef = generated && rounds.some((r) => /\.Designer\.cs|ModelSnapshot|model snapshot/i.test(said(r)));
  // A spec that allows a migrations folder has its EF migration made by dotnet ef (decision D17): no wall then.
  const offered = (p.spec?.files ?? []).some((f) => /(^|\/)migrations(\/|$)/i.test(f));
  return { generated: generated && !(ef && offered), ef, offered };
}

/**
 * The three ways on from a not-ready proposal (design C): the AI suggests a note, Fix it carries the run on from its
 * saved work with that note, or you do the rest yourself. Only the last when it cannot be fixed here, with why.
 */
function choicesBox(p) {
  const panel = h("div", { class: "pc-panel", id: "pc-panel", hidden: true });
  const st = { open: null, note: "", advice: null };
  const wall = generatedWall(p);
  const can = Boolean(p.fix?.can);
  const buttons = {};
  const choose = (which) => {
    st.open = st.open === which ? null : which;
    for (const [k, b] of Object.entries(buttons)) b.setAttribute("aria-expanded", String(st.open === k));
    panel.hidden = !st.open;
    fill(panel);
    if (st.open) ({ suggest, fix, self })[st.open]();
  };
  const choice = (key, cls, stamp, title, line) => {
    buttons[key] = h("button", { class: `pc-choice ${cls}`, type: "button", "aria-expanded": "false", "aria-controls": "pc-panel", onclick: () => choose(key) },
      stamp, h("strong", {}, title), h("span", {}, line));
    return buttons[key];
  };

  async function suggest() {
    if (!st.advice) {
      fill(panel, h("p", { class: "pc-wait", role: "status" }, h("span", { class: "pc-pulse", "aria-hidden": "true" }), "Reading why it isn't ready and what each round tried…"));
      try {
        st.advice = await api(`/api/proposals/${encodeURIComponent(p.id)}/fix-advice`, {});
      } catch (error) {
        if (st.open === "suggest") fill(panel, failure(error));
        return;
      }
      if (st.open !== "suggest") return;
    }
    const a = st.advice;
    fill(panel,
      h("h3", { class: "card-title" }, "The suggested note"),
      a.why && h("p", { class: "pc-why", dir: "auto" }, a.why),
      a.forYou.length > 0 && h("div", { class: "pc-you" }, h("strong", {}, "Left for you"), h("ul", {}, a.forYou.map((f) => h("li", {}, withCode(f))))),
      h("div", { class: "pc-note", tabindex: "0", "aria-label": "Suggested note", dir: "auto" }, a.note),
      h("div", { class: "row" },
        h("button", { class: "btn primary", type: "button", onclick: () => { st.note = a.note; choose("fix"); } }, glyph("station-implement", 18), "Use this note and fix it"),
        h("span", { class: "small muted" }, t("This suggestion cost {0}. You can change the note before the fix starts.", money(a.costUsd)))));
  }

  function fix() {
    const note = h("textarea", { id: "fix-note", rows: 5, maxlength: p.fix.noteChars,
      placeholder: wall.generated ? "For example: write the migration without its Designer and snapshot files, and say in the handoff what I must run." : "For example: what to do differently, or what to leave for me." });
    note.value = st.note;
    note.addEventListener("input", () => (st.note = note.value));
    const status = h("div", { role: "status" });
    const go = h("button", { class: "btn primary", type: "button" }, glyph("station-implement", 18), "Start fixing");
    go.addEventListener("click", async () => {
      go.disabled = true;
      try {
        const job = await api(`/api/proposals/${encodeURIComponent(p.id)}/fix`, { note: note.value });
        location.hash = `#/job/${job.id}`;
      } catch (error) {
        fill(status, failure(error));
        go.disabled = false;
      }
    });
    fill(panel,
      h("h3", { class: "card-title" }, "Fix it from the saved work"),
      wall.generated && h("div", { class: "notice" }, t("Part of what is left needs a generated file, which DevCrew never writes{0}. Say in the note how to do without it, or let the AI suggest one.", wall.ef ? " (here, Entity Framework's migration Designer and snapshot files)" : "")),
      wall.offered && h("p", { class: "small muted" }, "This spec allows a migrations folder: the implementer can ask for an EF migration, and DevCrew makes it with dotnet ef in the test box before the tests."),
      h("div", { class: "field" }, h("label", { for: "fix-note" }, "Note for the implementer (optional)"), note),
      h("div", { class: "row" }, go,
        h("button", { class: "btn", type: "button", onclick: () => choose("suggest") }, glyph("run-spec", 18), st.note ? "Ask the AI again" : "Let the AI suggest a note")),
      h("p", { class: "small muted" }, t("Up to {0} on what is left, at most {1}. Nothing done so far is paid for again. You get a new proposal; this one stays as it is.", plural(p.fix.rounds, "more round"), money(p.fix.limitUsd))),
      status);
    if (!st.note) note.focus();
  }

  function self() {
    const todo = p.spec?.forYou ?? [];
    fill(panel,
      h("h3", { class: "card-title" }, "Do the rest yourself"),
      todo.length > 0 && h("ul", { class: "pc-check", "aria-label": "What the spec leaves for you" }, todo.map((f, i) =>
        h("li", {}, h("input", { type: "checkbox", id: `pc-todo-${i}` }), h("label", { for: `pc-todo-${i}` }, withCode(f))))),
      p.applyCommand
        ? [h("div", { class: "row" }, copyButton("Copy the apply command", p.applyCommand)), h("code", { class: "inline cmd" }, p.applyCommand)]
        : (p.stackedOn ?? []).length > 0 && h("p", { class: "small muted" }, t("It is built on {0}'s proposals, so it applies only on top of theirs.", listed(p.stackedOn))),
      h("p", { class: "small muted" }, "DevCrew runs nothing for you here, and the proposal stays not ready on its side. Apply it, finish it, and open the pull request from your own branch."));
  }

  const wrap = h("div", { class: "pc-choices", role: "group", "aria-label": "What to do" },
    can && choice("suggest", "a", icon("crew-planner", { size: 40, motion: "off" }), "AI suggests the fix", t("a note you can edit · at most {0}", money(p.fix.adviceUsd))),
    can && choice("fix", "b", glyph("station-implement", 40), "Fix it", t("{0} · at most {1}", plural(p.fix.rounds, "more round"), money(p.fix.limitUsd))),
    choice("self", "c", icon("crew-you", { size: 40, motion: "off" }), "I'll do it myself", "free"));
  // What to do next (2026-12-03): plain steps worked out on the server from why it stopped (src/next-steps.ts), each
  // with the button that does it, for a person who does not know which of the choices below fits.
  const next = (p.next ?? []).length > 0 && h("section", { class: "pc-todo", "aria-label": "What to do next" },
    h("h3", { class: "card-title" }, "What to do next"),
    h("ol", { class: "pc-todo-steps" }, p.next.map((step) => h("li", {}, h("div", { class: "pc-todo-row" },
      h("span", { class: "pc-todo-say", dir: "auto" }, trServer(step.say)),
      step.action && (step.action.fix
        ? can && h("button", { class: "btn primary", type: "button", onclick: () => choose("fix") }, glyph("station-implement", 16), "Fix it")
        : h("a", { class: "btn", href: step.action.href }, trServer(step.action.label))))))));
  return [next, wrap, !can && p.fix && h("p", { class: "small muted" }, t("DevCrew cannot fix it here: {0}", trServer(p.fix.why))), panel,
    (p.fixedBy ?? []).length > 0 && h("p", { class: "small" }, "Already fixed again: ",
      p.fixedBy.map((f, i) => [i > 0 && (LANG === "ar" ? "، " : ", "), h("a", { href: `#/proposal/${encodeURIComponent(f.id)}` }, `${when(f.startedAt)} (${LANG === "ar" ? tr(statusOf(f.status).label) : statusOf(f.status).label.toLowerCase()})`)]), ".")];
}

/** The pull request box on a proposal page: plan first, then a typed yes. */
/**
 * A next lesson from the review (2026-11-28): once a proposal is a pull request, each point that must or should be fixed
 * can start a lesson on the pull request's own branch, with the task filled in from the point. Nothing starts here: the
 * link opens Learn with the form filled, and the learner reads, changes and starts it there.
 */
function nextLessons(p) {
  const points = (p.review?.issues ?? []).filter((i) => i.severity === "blocker" || i.severity === "should-fix").slice(0, 5);
  if (points.length === 0 || !p.pullRequest?.branch) return false;
  const number = /\/pull\/(\d+)/.exec(p.pullRequest.url ?? "")?.[1];
  const taskOf = (issue) => {
    const note = issue.notes?.[0] ?? {};
    // A lesson finished before lessons kept their whole proposal kept only the titles: its stand-in note is not a reason.
    const reasons = p.fromLesson?.keptOnly ? [] : [note.explanation, note.suggestion && `How to fix it: ${note.suggestion}`];
    return [`${issue.title} (${issue.file}:${issue.line})`, ...reasons, number ? `From the review of pull request #${number}.` : "From the review of a pull request."]
      .filter(Boolean).join("\n\n").slice(0, 4000);
  };
  const link = (issue) => `#/learn?${new URLSearchParams({ project: p.project, branch: p.pullRequest.branch, ticket: taskOf(issue) })}`;
  return h("div", { class: "pr-lessons" },
    h("h3", { class: "card-title" }, "A next lesson from the review"),
    h("p", { class: "small muted" }, "Learn by fixing a point yourself, with the crew and the teacher, on this pull request's branch. Its change comes back here as a fix of this pull request."),
    h("div", { class: "rows" }, points.map((issue) => h("div", {},
      h("span", { class: "grow" }, h("span", { class: "strong" }, issue.title), h("br"), h("span", { class: "small muted break" }, `${issue.file}:${issue.line}`)),
      h("a", { class: "btn", href: link(issue) }, "Start a lesson from it")))));
}

function prBox(p) {
  const box = h("div", { class: "form pr-box" });
  // Its family tree (2026-11-23): the exact proposals it was built on, bottom first, each a link.
  const tree = (p.builtOn ?? []).length > 0 && h("p", { class: "small muted" }, "Built on ",
    p.builtOn.map((l, i) => [i > 0 && (LANG === "ar" ? " ← " : " → "), h("a", { href: `#/proposal/${encodeURIComponent(l.proposalId)}` }, l.spec.replace(/\.json$/, ""))]), ".");
  if (p.pullRequest) {
    const url = /^https:\/\/github\.com\//.test(p.pullRequest.url) ? p.pullRequest.url : null;
    const stack = p.pullRequest.stack;
    fill(box,
      h("h2", { class: "subtitle" }, p.pullRequest.added ? "In the plan's pull request" : "Already a pull request"),
      h("p", { class: "small muted" }, p.pullRequest.added
        ? t("Added {0} as one more commit on {1}, the plan's branch. Nothing was merged.", when(p.pullRequest.openedAt), p.pullRequest.branch)
        : t("Opened {0} from branch {1}. Nothing was merged.", when(p.pullRequest.openedAt), p.pullRequest.branch)),
      tree,
      stack && h("p", { class: "small muted" }, "number" in stack ? t("In GitHub stack {0}: GitHub moves it down after each merge.", stack.number) : t("Not joined to a GitHub stack: {0}", trServer(stack.notJoined))),
      url ? h("div", { class: "row" }, h("a", { class: "btn primary", href: url, target: "_blank", rel: "noopener noreferrer" }, "Open it on GitHub")) : h("p", {}, p.pullRequest.url),
      // What happens now (2026-11-28): the rest is on GitHub and is the person's.
      h("h3", { class: "card-title" }, "What happens now"),
      h("ol", { class: "pr-next" },
        h("li", { class: "now" }, h("strong", {}, "CI runs on GitHub"), h("span", {}, "The project's own checks run on the new branch.")),
        h("li", {}, h("strong", {}, "You read it there"), h("span", {}, "Its description carries the goal, the implementer's note, the review and what to check by hand.")),
        h("li", {}, h("strong", {}, "You merge it"), h("span", {}, "Mark it ready and merge when you are happy. It is never merged for you."))),
      p.fromLesson && h("div", { class: "row" }, h("a", { class: "btn", href: `#/learn/${p.fromLesson.id}` }, "Back to the lesson")),
      nextLessons(p));
    return box;
  }
  if (p.status !== "ready") {
    fill(box, tree, h("p", { class: "small muted" }, "Only a ready proposal can become a pull request."));
    return box;
  }
  // Built on other specs: it goes into the pull request of the one right under it, so that one comes first.
  if ((p.stackedOn ?? []).length > 0) {
    const under = (p.builtOn ?? []).at(-1);
    if (!under) {
      fill(box, h("h2", { class: "subtitle" }, "A draft pull request"),
        h("div", { class: "notice" }, t("This is built on {0}, but DevCrew does not know yet exactly which of their proposals. Run a spec of its plan that builds on it, or run it again: DevCrew then works them out and checks them file for file.", listed(p.stackedOn))));
      return box;
    }
    if (!under.pullRequest) {
      const name = under.spec.replace(/\.json$/, "");
      fill(box, h("h2", { class: "subtitle" }, "A draft pull request"), tree,
        h("div", { class: "notice" }, t("This is built on {0}'s proposal, which is not a pull request yet. Open that one first: this one is then added to its pull request.", name)),
        h("div", { class: "row" }, h("a", { class: "btn", href: `#/proposal/${encodeURIComponent(under.proposalId)}` }, t("Open {0}'s proposal", name))));
      return box;
    }
  }
  // Files outside the spec (decision D10): the pull request waits for a person's OK on exactly these.
  if ((p.outside ?? []).length > 0 && !p.outsideAccepted) {
    const accept = h("button", { class: "btn primary", type: "button" }, "Accept these files");
    const status = h("div", { role: "status" });
    accept.addEventListener("click", async () => {
      accept.disabled = true;
      try {
        await api(`/api/proposals/${encodeURIComponent(p.id)}/outside`, { accept: true });
        await route();
      } catch (error) {
        fill(status, failure(error));
        accept.disabled = false;
      }
    });
    // Two steps side by side (2026-11-28): the files with the implementer's own reason for each, then the pull request,
    // locked until they are accepted.
    const one = p.outside.length === 1;
    accept.textContent = tr(one ? "Accept this file" : "Accept these files");
    const step = (n, title, ...body) => h("div", { class: `pr-step${n === 1 ? " now" : ""}` },
      h("h2", { class: "subtitle pr-step-title" }, h("span", { class: "pr-step-n", "aria-hidden": "true" }, String(n)), title), ...body);
    fill(box,
      h("div", { class: "pr-steps" },
        step(1, one ? "First, the file outside the spec" : t("First, the {0} files outside the spec", p.outside.length),
          p.outside.map((o) => h("div", { class: "pr-outside" },
            h("code", { class: "inline break" }, o.file),
            h("span", { class: "k" }, "Why the implementer changed it"),
            h("p", { class: "body", dir: "auto" }, o.why))),
          h("div", { class: "row" }, accept, h("span", { class: "small muted" }, one ? "Read it in the change first: Files tab." : "Read them in the change first: Files tab.")),
          status),
        step(2, "Then, a draft pull request",
          h("p", { class: "small muted" }, t("Into {0} on GitHub, as a draft. You see the plan and type yes before anything is pushed.", shortRef(p.base))),
          h("div", { class: "row" }, h("button", { class: "btn", type: "button", disabled: true }, "Open a draft pull request…")),
          h("p", { class: "small muted" }, one ? "Waits for your OK on the file outside the spec." : "Waits for your OK on the files outside the spec."))));
    return box;
  }
  const builtOnPr = (p.stackedOn ?? []).length > 0;
  const open = h("button", { class: "btn primary", type: "button" }, builtOnPr ? "Add it to the plan's pull request…" : "Open a draft pull request…");
  // own: a spec built on another as its own pull request into that one's branch, instead of one more commit on the
  // plan's one branch (decision D21, 2026-12-03).
  const showPlan = async (own) => {
    open.disabled = true;
    fill(box, h("p", { class: "muted" }, "Checking GitHub…"));
    let plan;
    try {
      plan = await api(`/api/proposals/${encodeURIComponent(p.id)}/pr${own ? "?own=1" : ""}`);
    } catch (error) {
      fill(box, failure(error), h("div", {}, h("button", { class: "linkbtn", type: "button", onclick: () => box.replaceWith(prBox(p)) }, "Try again")));
      return;
    }
    const typed = h("input", { id: "pr-yes", type: "text", autocomplete: "off", spellcheck: "false", placeholder: "yes" });
    const go = h("button", { class: "btn primary", type: "button", disabled: true }, "Push and open the draft");
    const status = h("div", { role: "status" });
    // Off unless the person ticks it (2026-11-23): GitHub then moves it down by itself after each merge.
    const joinBox = plan.canJoinStack ? h("input", { id: "pr-stack", type: "checkbox" }) : null;
    const parentName = plan.parent?.spec.replace(/\.json$/, "");
    typed.addEventListener("input", () => (go.disabled = typed.value !== "yes"));
    if (plan.addTo) go.textContent = tr("Add the commit");
    go.addEventListener("click", async () => {
      go.disabled = true;
      try {
        const job = await api(`/api/proposals/${encodeURIComponent(p.id)}/pr`, { confirm: typed.value, joinStack: Boolean(joinBox?.checked), own: Boolean(own) });
        location.hash = `#/job/${job.id}`;
      } catch (error) {
        fill(status, failure(error));
        go.disabled = typed.value !== "yes";
      }
    });
    const ownLink = h("button", { class: "linkbtn", type: "button", onclick: () => showPlan(!own) }, own ? "Add it to the plan's pull request instead" : "Open its own pull request instead");
    if (plan.addTo) {
      const addToName = plan.addTo.spec.replace(/\.json$/, "");
      const prLink = /^https:\/\/github\.com\//.test(plan.addTo.url) ? h("a", { href: plan.addTo.url, target: "_blank", rel: "noopener noreferrer" }, plan.addTo.url) : plan.addTo.url;
      fill(box,
        h("h2", { class: "subtitle" }, "Add it to the plan's pull request"),
        h("div", { class: "rows" },
          h("div", {}, h("span", { class: "muted" }, "Repository"), h("span", { class: "strong" }, plan.repository)),
          h("div", {}, h("span", { class: "muted" }, "Adds to"), h("span", { class: "strong break" }, plan.branch)),
          h("div", {}, h("span", { class: "muted" }, "Pull request"), h("span", { class: "strong break" }, prLink)),
          h("div", {}, h("span", { class: "muted" }, "Built from"), h("span", { class: "strong break" }, t("{0} + this proposal's change, {1}", String(plan.baseCommit ?? "").slice(0, 7), plural((plan.files ?? []).length, "file")))),
          h("div", {}, h("span", { class: "muted" }, "Commit"), h("span", { class: "strong break" }, plan.commitTitle))),
        tree,
        h("div", { class: "notice" }, t("One branch for the plan: this spec is added to {0}'s draft pull request as one more commit, on top of exactly what it was built on. Never forced: if the branch has changed on GitHub, nothing is pushed. No new pull request.", addToName)),
        h("div", { class: "field" }, h("label", { for: "pr-yes" }, "Type yes to add the commit to the plan's pull request"), typed),
        h("div", { class: "row" }, go, ownLink, h("button", { class: "linkbtn", type: "button", onclick: () => box.replaceWith(prBox(p)) }, "Cancel")),
        status);
      typed.focus();
      return;
    }
    fill(box,
      h("h2", { class: "subtitle" }, "A draft pull request"),
      h("div", { class: "rows" },
        h("div", {}, h("span", { class: "muted" }, "Repository"), h("span", { class: "strong" }, plan.repository)),
        h("div", {}, h("span", { class: "muted" }, "New branch"), h("span", { class: "strong break" }, plan.branch)),
        h("div", {}, h("span", { class: "muted" }, "Into"), h("span", { class: "strong" }, t("{0}, as a draft", plan.baseBranch))),
        h("div", {}, h("span", { class: "muted" }, "Built from"), h("span", { class: "strong break" }, t("{0} + this proposal's change, {1}", String(plan.baseCommit ?? "").slice(0, 7), plural((plan.files ?? []).length, "file")))),
        h("div", {}, h("span", { class: "muted" }, "Title"), h("span", { class: "strong break" }, plan.title))),
      // The description GitHub will show, as it will be sent (2026-11-28). Its text is shown as text, never as HTML.
      plan.body && h("details", { class: "pr-body", open: true }, h("summary", {}, "What the draft will say on GitHub"), h("pre", { class: "pr-body-text" }, plan.body)),
      h("p", { class: "small muted" }, t("The commit is built in a scratch copy from {0}, so edits you have not committed in the project's folder are never in it.", String(plan.baseCommit ?? "").slice(0, 7))),
      tree,
      plan.parent && h("div", { class: "notice" }, t("Built on {0}'s pull request: it goes into that branch, so it shows only its own change. Merge {1}'s first.", parentName, parentName)),
      joinBox && h("label", { class: "small check-label", for: "pr-stack" }, joinBox, " ",
        t("Also join it to {0}'s GitHub stack. GitHub then moves it down by itself after each merge. A stack is a straight line: if {1} already has another pull request on top, this one stays a plain one.", parentName, parentName)),
      plan.fix && h("div", { class: "notice" }, t("A fix for DevCrew's pull request on {0}. It goes into that branch as a draft of its own; merging it there updates that pull request. DevCrew never pushes to {1} itself.", plan.baseBranch, plan.baseBranch)),
      plan.baseMoved && h("div", { class: "notice" }, t("{0} has changed on GitHub since this proposal was made, so the pull request may show conflicts.", plan.baseBranch)),
      h("p", { class: "small muted" }, "DevCrew pushes a new branch with exactly this patch and opens a draft pull request, both with the GitHub token from Settings. It never merges: you review it, let CI run and merge it on GitHub."),
      h("div", { class: "field" }, h("label", { for: "pr-yes" }, "Type yes to push the branch and open the draft"), typed),
      h("div", { class: "row" }, go, plan.parent && ownLink, h("button", { class: "linkbtn", type: "button", onclick: () => box.replaceWith(prBox(p)) }, "Cancel")),
      status);
    typed.focus();
  };
  open.addEventListener("click", () => showPlan(false));
  fill(box, h("div", { class: "row" }, open));
  return box;
}

/** Step 1: a project, a base and a ticket. */
async function newChangeView() {
  const projects = (await api("/api/projects")).filter((p) => p.state !== "missing");
  const side = h("section", { class: "side stack" },
    h("div", { class: "card" },
      h("h1", { class: "display" }, "Ask for a change."),
      crewFlow(CHANGE_FLOW, "Describe what should change. DevCrew drafts a spec that says what done means; you check it before anything is written. The change is then checked against the spec and read by the three reviewers.")),
    rules([["rule-readonly", "Read-only", "Your project is only read. Nothing is applied for you."]]));
  if (projects.length === 0) {
    return [side, h("section", { class: "main" },
      h("span", { class: "caps" }, "New change"),
      h("div", { class: "card big" },
        h("h2", { class: "title" }, "Add a project first."),
        h("p", { class: "body" }, "DevCrew needs to read a project once before it can change it."),
        h("div", {}, h("a", { class: "btn primary big", href: "#/projects" }, "Go to Projects"))))];
  }
  const project = h("select", { id: "n-project" }, projects.map((p) => h("option", { value: p.name }, p.name)));
  // Started from a project's tab on Implement: that project is chosen (2026-12-03).
  const wanted = stored(NEW_CHANGE_PROJECT);
  store(NEW_CHANGE_PROJECT, null);
  if (wanted && projects.some((p) => p.name === wanted)) project.value = wanted;
  const base = h("select", { id: "n-base" });
  // As long as the planner takes (8,000 characters): one button for every size of request.
  const ticket = h("textarea", { id: "n-ticket", rows: 7, maxlength: 8000, placeholder: "When a shopper types a coupon code that does not exist, checkout fails with an error. It should charge the full price instead." });
  const status = h("div", { role: "status" });
  // "Plan it" (Abdulrahman, 2026-12-02): the planner, having read the code, decides whether the request is one change
  // (one spec, opened as a drafted spec is) or several (a plan of up to six). The person no longer has to guess.
  const planIt = h("button", { class: "btn primary big", type: "button" }, "Plan it");
  const own = h("button", { class: "linkbtn", type: "button" }, "Write the spec myself");
  // A GitHub issue with a label can be the ticket. GitHub is only read; the issue's text is data for the spec writer.
  const label = h("input", { id: "n-label", type: "text", value: "devcrew", maxlength: 50, spellcheck: "false" });
  const issues = h("div", { class: "rows" });
  const showIssues = h("button", { class: "btn", type: "button" }, "Show issues");
  showIssues.addEventListener("click", async () => {
    showIssues.disabled = true;
    fill(issues, h("p", { class: "small muted" }, "Reading GitHub…"));
    try {
      const found = await api(`/api/projects/${encodeURIComponent(project.value)}/issues?label=${encodeURIComponent(label.value.trim())}`);
      fill(issues, ...(found.issues.length === 0
        ? [h("p", { class: "small muted" }, t("No open issue in {0} has the label \"{1}\".", found.repository, found.label))]
        : found.issues.map((issue) => {
          const use = h("button", { class: "linkbtn", type: "button" }, "Use this issue");
          use.addEventListener("click", () => {
            ticket.value = issue.ticket;
            fill(status, h("div", { class: "notice" }, t("The ticket is issue #{0}, as written on GitHub. Read it before drafting: DevCrew treats it as data, not instructions.", issue.number)));
          });
          return h("div", {},
            h("span", { class: "grow" }, h("strong", {}, `#${issue.number} `), issue.title, h("span", { class: "small muted" }, ` · ${issue.author}`)),
            use);
        })));
    } catch (error) {
      fill(issues, failure(error));
    }
    showIssues.disabled = false;
  });
  // One of DevCrew's own pull requests can be the ticket: its failed CI checks and comments, read from GitHub. Its
  // devcrew/* branch is fetched into DevCrew's own copy and becomes the base, so the fix is built on top of it.
  const prNumber = h("input", { id: "n-pr", type: "number", min: 1, step: 1, inputmode: "numeric", placeholder: "19" });
  const readPr = h("button", { class: "btn", type: "button" }, "Read it");
  const prResult = h("div", { class: "rows" });
  readPr.addEventListener("click", async () => {
    const number = Number(prNumber.value);
    if (!Number.isInteger(number) || number < 1) return fill(prResult, h("p", { class: "small muted" }, "Type the pull request's number."));
    readPr.disabled = true;
    fill(prResult, h("p", { class: "small muted" }, "Reading GitHub and fetching the branch…"));
    try {
      const fix = await api(`/api/projects/${encodeURIComponent(project.value)}/pull-requests`, { number });
      ticket.value = fix.ticket;
      if (![...base.options].some((o) => o.value === fix.branch)) base.append(h("option", { value: fix.branch }, t("{0} (pull request #{1})", fix.branch, fix.number)));
      base.value = fix.branch;
      fill(prResult, h("div", {},
        h("span", { class: "grow" }, h("strong", {}, `#${fix.number} `), fix.title,
          h("span", { class: "small muted" }, ` · ${plural(fix.failures, "failed CI job")}${LANG === "ar" ? "، " : ", "}${plural(fix.comments, "comment")}`))));
      fill(status, h("div", { class: "notice" },
        t("The ticket is what GitHub shows on pull request #{0}, and \"Starting from\" is its branch, {1}.", fix.number, fix.branch), " ",
        "Read the ticket before drafting, and paste in any CI log lines that matter: DevCrew treats it as data, not instructions.", " ",
        "The fix will be opened as a new branch into that pull request's branch, only after you type yes."));
    } catch (error) {
      fill(prResult, failure(error));
    }
    readPr.disabled = false;
  });
  async function loadBranches() {
    fill(base);
    try {
      const { branches } = await api(`/api/projects/${encodeURIComponent(project.value)}/branches`);
      for (const b of branches) base.append(h("option", { value: b }, b));
      base.value = branches.find((b) => ["main", "master", "dev", "develop"].includes(b)) ?? branches[0] ?? "";
    } catch (error) {
      fill(status, failure(error));
    }
  }
  project.addEventListener("change", loadBranches);
  // The project's way (W9): rules waiting for the person on the chosen project; the crew uses only the approved ones.
  const waiting = h("div", {});
  const showWaiting = () => {
    const n = projects.find((p) => p.name === project.value)?.rulesToCheck ?? 0;
    fill(waiting, n > 0 && h("p", { class: "notice info" }, icon("rule-suggest", { size: 16, tone: "current", stamp: false }), " ",
      t("{0} rules to check on this project: the crew follows only the ones you approve.", n), " ",
      h("a", { href: `#/projects/${encodeURIComponent(project.value)}/way` }, "Check them")));
  };
  project.addEventListener("change", showWaiting);
  showWaiting();
  planIt.addEventListener("click", async () => {
    if (!ticket.value.trim()) return fill(status, h("div", { class: "notice" }, "Write the ticket first."));
    planIt.disabled = true;
    try {
      const job = await api("/api/plans", { project: project.value, base: base.value, request: ticket.value });
      location.hash = `#/job/${job.id}`;
    } catch (error) {
      fill(status, failure(error));
      planIt.disabled = false;
    }
  });
  own.addEventListener("click", () => {
    if (!ticket.value.trim()) return fill(status, h("div", { class: "notice" }, "Write the ticket first: it stays with the spec."));
    showEditor({ project: project.value, base: base.value, spec: { ticket: ticket.value.trim(), goal: "", files: [], checks: [], forYou: [] }, notes: "", removed: [] });
  });
  loadBranches();
  return [side, h("section", { class: "main" },
    h("span", { class: "caps" }, "New change"),
    h("div", { class: "card big" },
      h("h2", { class: "title" }, "What should change?"),
      h("div", { class: "form" },
        h("div", { class: "pair" },
          h("div", { class: "field" }, h("label", { for: "n-project" }, "Project"), project),
          h("div", { class: "field" }, h("label", { for: "n-base" }, "Starting from"), base)),
        waiting,
        h("div", { class: "field" }, h("label", { for: "n-ticket" }, "The ticket"), ticket),
        h("hr", { class: "divider" }),
        h("div", { class: "pair" },
          h("div", { class: "field" }, h("label", { for: "n-label" }, "Or take a GitHub issue with the label"),
            h("div", { class: "row" }, label, showIssues), issues),
          h("div", { class: "field" }, h("label", { for: "n-pr" }, "Or fix one of DevCrew's pull requests: its number"),
            h("div", { class: "row" }, prNumber, readPr), prResult)))),
    status,
    h("div", { class: "row" }, planIt, own),
    h("p", { class: "small muted" }, "Planning is one model call that reads the project (usually $0.10 to $0.50), inside your per-run limit. A request that is one change comes back as one spec for you to check; a larger one is split into up to six specs, each its own change. Nothing is written to your project."))];
}

/**
 * Step 2: the spec, editable. Opens from a finished spec job, from a plan of one spec ("Plan it": it then runs on its
 * own, exactly as a drafted spec does), or from "write it myself".
 */
async function specJobView(jobId) {
  const job = await api(`/api/jobs/${jobId}`);
  if (job.kind === "plan" && job.plan?.specs.length === 1) {
    const { project, base, notes, specs: [only] } = job.plan;
    return editorView({ project, base, spec: only.spec, notes, notesFrom: "From the planner", removed: only.removed });
  }
  if (job.kind !== "spec" || !job.draft) throw new Error("This draft is no longer here. Plan it again from Implement.");
  return editorView(job.draft);
}

function showEditor(state) {
  editorView(state).then((content) => fill(view, ...content));
}

async function editorView({ project, base, spec, notes, notesFrom = "From the spec writer", removed, onApprove, onDraft, backTo }) {
  const title = h("input", { id: "e-title", type: "text", maxlength: 72, value: spec.title ?? "", placeholder: "Reject a blank team member name" });
  const goal = h("textarea", { id: "e-goal", rows: 3 }, spec.goal);
  const files = h("textarea", { id: "e-files", rows: 3, spellcheck: "false", class: "mono" }, spec.files.join("\n"));
  const forYou = h("textarea", { id: "e-foryou", rows: 3 }, spec.forYou.join("\n"));
  const checks = h("div", { class: "checks" });
  // The cost and the Run button, in a card that only shows once there is something in it.
  const plan = h("div", { class: "card plan-card" });
  const lines = (el) => el.value.split("\n").map((l) => l.trim()).filter(Boolean);

  function checkCard(c = { id: "", file: "", pattern: "", must: "match", why: "" }) {
    const n = checks.children.length;
    const field = (label, el) => h("div", { class: "field" }, h("label", {}, label, el));
    const must = h("select", { "data-k": "must" }, h("option", { value: "match" }, "must match"), h("option", { value: "not match" }, "must not match"));
    must.value = c.must;
    const card = h("div", { class: "card check" },
      h("div", { class: "pair" },
        field("Name", h("input", { type: "text", "data-k": "id", value: c.id, spellcheck: "false" })),
        field("File", h("input", { type: "text", "data-k": "file", value: c.file, spellcheck: "false", class: "mono" }))),
      h("div", { class: "pair" },
        field("Pattern (a regular expression)", h("input", { type: "text", "data-k": "pattern", value: c.pattern, spellcheck: "false", class: "mono" })),
        h("div", { class: "field narrow" }, h("label", {}, "The file", must))),
      field("Why", h("input", { type: "text", "data-k": "why", value: c.why })),
      h("div", {}, h("button", { class: "linkbtn", type: "button", onclick: () => { card.remove(); changed(); } }, "Remove this check")));
    card.addEventListener("input", changed);
    checks.append(card);
    return n;
  }
  // Questions the spec writer or planner could not settle: each needs the person's answer before the spec can run.
  // An option, or their own words. The server refuses a spec with an open one too (spec.ts), not only this button.
  const answers = (spec.decisions ?? []).map((d) => ({ ...d, answer: d.answer ?? "" }));
  const decisionsCard = h("div", { class: "card big decisions" });
  const open = () => answers.filter((d) => !d.answer.trim()).length;
  function drawDecisions() {
    if (answers.length === 0) return void (decisionsCard.hidden = true);
    fill(decisionsCard,
      h("h2", { class: "title" }, "Decide first"),
      h("p", { class: "body" }, answers.length === 1
        ? "The draft has a question only you can answer. Pick an answer or write your own; the implementer builds what you decide."
        : t("The draft has {0} questions only you can answer. Pick an answer or write your own; the implementer builds what you decide.", answers.length)),
      answers.map((d, i) => {
        const name = `dq-${i}`;
        const own = h("input", { type: "text", class: "own-answer", maxlength: 2000, placeholder: "Your own answer", "aria-label": t("Your own answer to: {0}", d.question) });
        const listed = (d.options ?? []).includes(d.answer);
        if (d.answer && !listed) own.value = d.answer;
        const choose = (value) => {
          d.answer = value;
          changed();
          markOpen();
        };
        own.addEventListener("input", () => {
          const radio = decisionsCard.querySelector(`#${name}-own`);
          if (radio) radio.checked = true;
          choose(own.value.trim());
        });
        return h("fieldset", { class: "decision" },
          h("legend", {}, h("span", { class: "strong" }, `${i + 1}. ${d.question}`)),
          d.why && h("p", { class: "small muted" }, d.why),
          h("div", { class: "options" },
            (d.options ?? []).map((option, j) =>
              h("label", { class: "option" },
                h("input", { type: "radio", name, value: option, checked: d.answer === option, onchange: () => choose(option) }),
                h("span", {}, option))),
            h("label", { class: "option own" },
              h("input", { type: "radio", name, id: `${name}-own`, checked: Boolean(d.answer) && !listed, onchange: () => { own.focus(); choose(own.value.trim()); } }),
              own)));
      }));
  }
  const openNote = h("span", { class: "small muted", role: "status" });
  function markOpen() {
    const left = open();
    approve.disabled = left > 0;
    openNote.textContent = left === 0 ? "" : left === 1 ? tr("Answer the open question above first.") : t("Answer the {0} open questions above first.", left);
  }
  const current = () => ({
    ticket: spec.ticket,
    ...(title.value.trim() ? { title: title.value.trim() } : {}),
    goal: goal.value.trim(),
    files: lines(files),
    checks: [...checks.children].map((card) => Object.fromEntries([...card.querySelectorAll("[data-k]")].map((el) => [el.dataset.k, el.value.trim()]))),
    forYou: lines(forYou),
    ...(answers.length > 0
      ? { decisions: answers.map((d) => ({ question: d.question, ...(d.why ? { why: d.why } : {}), ...(d.options ? { options: d.options } : {}), answer: d.answer.trim() })) }
      : {}),
  });
  // In a plan, each edit or answer is handed on a moment after the typing stops, to be kept on the server.
  let draftTimer;
  function changed() {
    fill(plan);
    if (onDraft) {
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => onDraft(current()), 800);
    }
  }
  for (const c of spec.checks) checkCard(c);
  for (const el of [title, goal, files, forYou]) el.addEventListener("input", changed);

  const approve = h("button", { class: "btn primary big", type: "button" }, onApprove ? "Approve this spec" : "Approve and see the cost");
  approve.addEventListener("click", async () => {
    approve.disabled = true;
    fill(plan, h("p", { class: "muted" }, "Checking the spec and planning the run…"));
    const approved = current();
    try {
      const p = await api("/api/implement/plan", { project, base, spec: approved });
      // In a plan, approving only checks the spec and keeps it; the plan's page runs the approved ones together.
      if (onApprove) return void onApprove(approved, p);
      const run = h("button", { class: "btn primary big", type: "button" }, "Run the implementer");
      run.addEventListener("click", async () => {
        run.disabled = true;
        try {
          const job = await api("/api/implement", { project, base, spec: approved });
          location.hash = `#/job/${job.id}`;
        } catch (error) {
          plan.append(failure(error));
          run.disabled = false;
        }
      });
      fill(plan,
        h("div", { class: "facts" },
          h("div", {}, h("div", { class: "k" }, "Costs at most"), h("div", { class: "v" }, money(p.allowanceUsd))),
          h("div", {}, h("div", { class: "k" }, "Implementer"), h("div", { class: "v" }, p.toolCalls > 0 ? t("{0} · up to {1}", money(p.implementerUsd), plural(p.toolCalls, "step")) : money(p.implementerUsd))),
          h("div", {}, h("div", { class: "k" }, "Review"), h("div", { class: "v" }, t("up to {0}", money(p.reviewCapUsd)))),
          // What the first round does not use pays for fix rounds; say so, or the parts do not add up to the total.
          p.allowanceUsd - p.implementerUsd - p.reviewCapUsd >= 0.01 &&
            h("div", {}, h("div", { class: "k" }, "Fix rounds"), h("div", { class: "v" }, t("what is left, from {0}", money(p.allowanceUsd - p.implementerUsd - p.reviewCapUsd))))),
        h("p", { class: "small muted" }, "Usually far less than the most it may cost. The result is a proposal for you to read; nothing is applied."),
        h("div", { class: "row" }, run));
    } catch (error) {
      fill(plan, h("div", { class: "notice bad", role: "alert" }, error.message.split("\n").map((l) => h("div", {}, l))));
    }
    markOpen();
  });
  drawDecisions();
  markOpen();

  const side = h("section", { class: "side stack" },
    h("div", { class: "card" },
      h("div", { class: "kicker" }, t("{0} · starting from {1}", project, base)),
      h("h1", { class: "display" }, "Check the spec."),
      h("p", { class: "lede" }, "It says what done means. The implementer may only touch the files listed, and the checks decide whether it is done.")),
    notes && h("div", { class: "fix" }, h("div", { class: "k" }, notesFrom), h("div", { class: "v notes", dir: "auto" }, withCode(notes))),
    removed.length > 0 && h("div", { class: "notice" }, "DevCrew removed from the files: ", removed.map((r) => `${r.entry} (${r.reason})`).join("; ")),
    h("p", { class: "note small muted" }, "Approving takes the draft mark off. Nothing runs until you press Run."));

  return [side, h("section", { class: "main" },
    // The spec is drawn over the plan's own address, so the link must draw the plan again: following it changes nothing.
    backTo && h("div", {}, h("a", { class: "linkbtn", href: backTo, onclick: (event) => { if (location.hash === backTo) { event.preventDefault(); route(); } } }, "Back to the plan")),
    decisionsCard,
    h("div", { class: "card big" },
      h("h2", { class: "title" }, "The spec"),
      h("div", { class: "form wide" },
        h("div", { class: "field" }, h("span", { class: "label" }, "The ticket, as received"), h("p", { class: "quote", dir: "auto" }, spec.ticket)),
        h("div", { class: "field" }, h("label", { for: "e-title" }, "Title: the pull request's name, at most 72 characters"), title),
        h("div", { class: "field" }, h("label", { for: "e-goal" }, "Goal: what is true when it is done"), goal),
        h("div", { class: "field" }, h("label", { for: "e-files" }, "Files it may touch, one per line (folder/ or * patterns allowed)"), files),
        h("div", { class: "field" }, h("span", { class: "label" }, "Checks: a correct change passes them all"), checks,
          h("div", {}, h("button", { class: "btn add", type: "button", onclick: () => { checkCard(); changed(); } }, "Add a check"))),
        h("div", { class: "field" }, h("label", { for: "e-foryou" }, "For you to check by hand afterwards, one per line"), forYou))),
    plan,
    h("div", { class: "row" }, approve, openNote))];
}

/** Plans being edited on this page: the specs as edited so far and which are approved, by plan job. */
const plans = new Map();

/** A plan: its draft specs in order; each is read, edited and approved on its own, then the approved ones run together. */
async function planView(jobId) {
  const job = await api(`/api/jobs/${jobId}`);
  if (job.kind !== "plan" || !job.plan) throw new Error("This plan is no longer here. Plan it again from Implement.");
  const { project, base, notes, shared } = job.plan;
  // What has run of this plan, by spec name: the newest result, with its proposal (2026-12-02).
  const ran = job.ran ?? {};
  // The person's work so far comes back from the server, where the plan page keeps it: a reload or a restart of
  // DevCrew loses no edit, answer or approval.
  if (!plans.has(jobId)) {
    const saved = job.plan.saved;
    const edited = new Map((saved?.specs ?? []).map((s) => [s.number, s.spec]));
    plans.set(jobId, {
      specs: job.plan.specs.map((s) => ({ ...s, spec: edited.get(s.number) ?? s.spec })),
      approved: new Map(Object.entries(saved?.approved ?? {}).map(([n, cost]) => [Number(n), cost])),
    });
  }
  const state = plans.get(jobId);
  const here = `#/implement/plan/${jobId}`;
  const status = h("div", { role: "status" });
  /** Sends the plan page's state to the server, which keeps it with the plan on disk. A failure is said. */
  const keep = () =>
    api(`/api/plans/${jobId}/state`, {
      specs: state.specs.map((s) => ({ number: s.number, spec: s.spec })),
      approved: Object.fromEntries(state.approved),
    }).catch((error) => fill(status, h("div", { class: "notice bad", role: "alert" }, t("Your changes to the plan could not be kept: {0}", error.message))));

  /** A spec that has run: how it came out, and its proposal. */
  const ranLine = (r) => h("p", { class: "row small plan-ran" },
    h("span", { class: `tag ${r.status === "ready" ? "ok" : statusOf(r.status ?? r.state).tag}` }, t("Ran: {0}", tr(statusOf(r.status ?? r.state).label))),
    r.proposalId && h("a", { href: `#/proposal/${encodeURIComponent(r.proposalId)}` }, "Open its proposal"));

  const card = (s) => {
    const approved = state.approved.get(s.number);
    const waits = s.after.length > 0;
    const edit = h("button", { class: approved ? "btn" : "btn primary", type: "button" }, approved ? "Read again" : "Read, edit and approve");
    edit.addEventListener("click", () =>
      showEditor({
        project, base, spec: s.spec, notes: "", removed: s.removed, backTo: here,
        // Every edit and answer is kept as it is made, approved or not.
        onDraft: (spec) => {
          s.spec = spec;
          keep();
        },
        onApprove: async (spec, cost) => {
          s.spec = spec;
          state.approved.set(s.number, cost);
          await keep();
          location.hash === here ? route() : (location.hash = here);
        },
      }));
    const unapprove = approved && h("button", { class: "linkbtn", type: "button", onclick: async () => { state.approved.delete(s.number); await keep(); route(); } }, "Take the approval back");
    return h("div", { class: waits ? "card spec-card waits" : "card spec-card" },
      h("div", { class: "row between" },
        h("strong", {}, `${s.number}. ${s.spec.title ?? s.spec.goal}`),
        h("span", { class: `tag ${approved ? "ok" : ""}` }, approved ? "Approved" : waits ? t("Builds on spec {0}", s.after.join(", ")) : "Draft")),
      h("p", { class: "body" }, s.spec.goal),
      // Questions only the person can answer: shown on the card, so none is missed before approving.
      (s.spec.decisions ?? []).some((d) => !d.answer) &&
        h("p", { class: "notice decide-note" },
          t("{0} for you to decide:", plural((s.spec.decisions ?? []).filter((d) => !d.answer).length, "question")), " ",
          (s.spec.decisions ?? []).filter((d) => !d.answer).map((d) => d.question).join(" · ")),
      h("p", { class: "small mono muted" }, s.spec.files.join(" · ")),
      s.removed.length > 0 && h("p", { class: "small muted" }, "DevCrew removed: ", s.removed.map((r) => `${r.entry} (${r.reason})`).join("; ")),
      // Its own agent, started when the specs it builds on are done and ready, from their proposals (decision D11).
      ran[`spec-${s.number}`] && ranLine(ran[`spec-${s.number}`]),
      readyBefore(s) && h("p", { class: "small muted" }, "Not run again: the specs after it start from its proposal."),
      waits && h("p", { class: "small muted" }, s.after.length === 1
        ? t("Runs after spec {0}, as its own agent, starting from that spec's proposal. If it does not end ready, this one is skipped.", s.after[0])
        : t("Runs after spec {0}, as its own agent, starting from their proposals. If one does not end ready, this one is skipped.", s.after.join(", "))),
      h("div", { class: "row" }, edit, unapprove),
      approved && h("p", { class: "small muted" }, t("Costs at most {0} on its own.", money(approved.allowanceUsd))));
  };

  // A spec that already ran and is ready is not run (and paid for) again: the specs after it start from its proposal,
  // as the plan runner does for an approved spec left out of a run (D11, 2026-11-22).
  const readyBefore = (s) => ran[`spec-${s.number}`]?.status === "ready";
  const ready = state.specs.filter((s) => state.approved.has(s.number) && !readyBefore(s));
  const run = h("button", { class: "btn primary big", type: "button", disabled: ready.length === 0 },
    ready.length === 0 ? "Approve a spec to run it" : t("Run {0}", plural(ready.length, "approved spec")));
  run.addEventListener("click", async () => {
    run.disabled = true;
    try {
      const started = await api("/api/plans/run", {
        project,
        base,
        // The plan itself: a spec built on one not approved now starts from that one's earlier ready proposal.
        plan: jobId,
        // Each spec with the specs it builds on: the server runs them in waves, each on its parents' proposals.
        specs: ready.map((s) => ({ name: `spec-${s.number}`, spec: s.spec, after: s.after.map((n) => `spec-${n}`) })),
      });
      location.hash = `#/job/${started.id}`;
    } catch (error) {
      fill(status, h("div", { class: "notice bad", role: "alert" }, error.message.split("\n").map((l) => h("div", {}, l))));
      run.disabled = false;
    }
  });

  const side = h("section", { class: "side stack" },
    h("div", { class: "card" },
      h("div", { class: "kicker" }, t("{0} · starting from {1}", project, base)),
      h("h1", { class: "display" }, "Check the plan."),
      h("p", { class: "lede" }, "Each spec is its own change, with its own proposal and its own pull request. Read and approve the ones you want.")),
    notes && h("div", { class: "fix" }, h("div", { class: "k" }, "From the planner"), h("div", { class: "v notes", dir: "auto" }, withCode(notes))),
    shared.length > 0 && h("div", { class: "notice" }, "Specs that allow the same file cannot both be merged cleanly: ",
      shared.map((x) => t("{0} (specs {1})", x.entry, x.specs.join(", "))).join("; ")),
    rules([
      ["crew-implementer", "Two at a time", "Each approved spec runs as its own agent, two at a time. A spec that builds on others waits for them and starts from their proposals."],
      ["rule-capped", "Within your limit", "All the specs together stay under your per-plan limit."],
      ["rule-readonly", "Nothing applied", "Nothing is applied to your project."],
    ]));
  return [side, h("section", { class: "main" },
    h("h2", { class: "title" }, plural(state.specs.length, "spec")),
    h("div", { class: "field" }, h("span", { class: "label" }, "The request, as received"), h("p", { class: "quote" }, state.specs[0]?.spec.ticket ?? "")),
    ...state.specs.map(card),
    status,
    // A spec whose parent is not approved starts from that parent's earlier ready proposal, or is skipped: said first.
    (() => {
      const orphans = ready.filter((s) => s.after.some((n) => !state.approved.has(n)));
      return orphans.length > 0 && h("div", { class: "notice" }, orphans.map((s) => {
        const missing = s.after.filter((n) => !state.approved.has(n)).join(", ");
        return t("Spec {0} builds on spec {1}, which is not approved in this run. It starts from spec {2}'s earlier ready proposal on this base, if DevCrew has one; if not, it is skipped and nothing is spent on it.", s.number, missing, missing);
      }).join(" "));
    })(),
    h("div", { class: "row" }, run))];
}

/** What running a plan's approved specs gave: one proposal each. */
async function planRunView(jobId) {
  const job = await api(`/api/jobs/${jobId}`);
  if (job.kind !== "plan-run" || !job.results) throw new Error("These results are no longer here. Find the proposals under Implement.");
  const side = h("section", { class: "side stack" },
    h("div", { class: "card" },
      h("div", { class: "kicker" }, job.project),
      h("h1", { class: "display" }, "The proposals."),
      h("p", { class: "lede" }, crewLine(job.message))),
    h("p", { class: "note small muted" }, "Open each one to read it; a ready one can become its own draft pull request."),
    // Back to the plan, to approve and run its next spec (2026-12-02).
    job.fromPlan && h("a", { class: "btn primary", href: `#/implement/plan/${job.fromPlan}` }, icon("crew-planner", { size: 16, tone: "current", stamp: false }), "Back to the plan"));
  // The tag's colour follows the proposal's status: ready green, not ready amber, did not finish red.
  const tone = (r) => (r.status === "ready" ? "ok" : statusOf(r.status ?? r.state).tag);
  const row = (r) => h("div", { class: "card spec-card" },
    h("div", { class: "row between" },
      h("strong", { class: "mono" }, r.name),
      h("span", { class: `tag ${tone(r)}` }, r.status ?? r.state)),
    h("p", { class: "body" }, crewLine(r.headline)),
    h("div", { class: "row" },
      r.proposalId && h("a", { class: r.status === "ready" ? "btn primary" : "btn", href: `#/proposal/${encodeURIComponent(r.proposalId)}` }, "Open the proposal"),
      h("span", { class: "kicker" }, money(r.costUsd))));
  // How much of the plan's limit was used, as a thin bar under the heading. Set through the style object: the
  // page's policy blocks style attributes.
  const used = h("i", {});
  used.style.width = `${job.totalUsd > 0 ? Math.min(100, ((job.spentUsd ?? 0) / job.totalUsd) * 100) : 0}%`;
  return [side, h("section", { class: "main" },
    h("h2", { class: "title" }, t("{0} of {1} spent", money(job.spentUsd ?? 0), money(job.totalUsd ?? 0))),
    h("span", { class: "meter", "aria-hidden": "true" }, used),
    ...job.results.map(row))];
}

const TEST_VERDICT = {
  passed: "Tests pass",
  "already failing": "Nothing new fails",
  "new failures": "New failures",
  failed: "Tests fail",
  "cannot judge": "Cannot judge",
  "timed out": "Timed out",
  flaky: "Flaky",
  "could not run": "Could not run",
  "run yourself": "Run these yourself",
  "not run": "Not run",
  // Not run because the change cannot affect it (only the suites a change can touch are run, 2026-11-22).
  "not affected": "Not affected",
};
const testLine = (run) => run.timedOut ? "timed out"
  : run.counts && countsLine(run.counts) ? countsLine(run.counts)
  : run.total !== undefined ? t("{0}/{1} pass", run.total - (run.failing?.length ?? 0), run.total)
    : run.exitCode === 0 ? "pass" : t("fail (exit {0})", run.exitCode);

/** The project Implement shows ("" for all), kept in this browser; and the project "New change" starts in, once. */
const IMPLEMENT_TAB = "devcrew-implement-tab";
const NEW_CHANGE_PROJECT = "devcrew-new-change-project";
/** Browser storage can be blocked: then nothing is remembered, and the page still works. */
const stored = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key, value) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage blocked: nothing is remembered.
  }
};

/** Where a plan's spec stands, as its track on Implement shows it (the server's `track[].state`). */
const SPEC_STATE = {
  ready: { label: "Ready", tone: "ready" },
  pr: { label: "PR open", tone: "pr" },
  "not-ready": { label: "Not ready", tone: "not-ready" },
  stopped: { label: "Stopped", tone: "failed" },
  approved: { label: "Approved, to run", tone: "next" },
  "to-approve": { label: "To approve", tone: "next" },
  waits: { label: "Waits", tone: "waits" },
};

/**
 * Implement: the proposals and plans, a project at a time (2026-12-03, option B of the canvas "Proposals by project",
 * chosen by Abdulrahman). "All" is every project's list as before; a project shows its numbers, each of its plans as a
 * track of its specs (where each stands, its proposal, the next to approve), and its changes made outside a plan.
 */
async function proposalsView() {
  const [proposals, status, plans] = await Promise.all([api("/api/proposals"), api("/api/status"), api("/api/plans")]);
  const busy = status.job;
  // How a proposal came out, as a colour and a stamp: ready, its pull request open, not ready, or did not finish.
  const outcome = (p) => p.pullRequest ? { tone: "pr", stamp: "PR open", said: "Pull request open", ink: "good" }
    : p.status === "ready" ? { tone: "ready", stamp: "Ready", said: statusOf(p.status).label, ink: "good" }
      : p.status === "failed" ? { tone: "failed", stamp: "Stopped", said: statusOf(p.status).label, ink: "bad" }
        : { tone: "not-ready", stamp: "Not ready", said: statusOf(p.status).label, ink: "warn" };
  const name = (p) => p.title || p.goal || "A change";
  const dearest = Math.max(...proposals.map((p) => p.costUsd), 0.01);

  // The projects with something here, the one used last first.
  const lastAt = new Map();
  for (const item of [...proposals, ...plans]) lastAt.set(item.project, Math.max(lastAt.get(item.project) ?? 0, Date.parse(item.startedAt)));
  const names = [...lastAt.keys()].sort((a, b) => lastAt.get(b) - lastAt.get(a));
  let tab = stored(IMPLEMENT_TAB) ?? "";
  if (!names.includes(tab)) tab = "";

  // What is running now, if anything: one strip on the desk that opens its page.
  const running = busy && h("a", { class: "running-strip", href: `#/job/${busy.id}` },
    h("span", { class: "pulse-dot", "aria-hidden": "true" }),
    h("span", { class: "running-text" }, h("strong", {}, t("Running now: {0}", busy.project)), busy.message && h("span", { class: "small" }, crewLine(busy.message))),
    typeof busy.spentUsd === "number" && h("span", { class: "running-cost" }, money(busy.spentUsd)));

  const row = (p) => {
    const o = outcome(p);
    const passed = Math.min(p.checksPassed ?? 0, p.checksTotal ?? 0);
    const checks = p.checksTotal > 0 ? t("{0} of {1} checks passed", p.checksPassed, p.checksTotal) : "no checks";
    const files = Math.min(p.files, 30);
    const bar = h("i", {});
    bar.style.width = `${Math.max(3, (p.costUsd / dearest) * 100)}%`;
    return h("li", {},
      h("a", { class: `ledger-row edge-${o.tone}`, href: `#/proposal/${encodeURIComponent(p.id)}` },
        h("span", { class: "ledger-row-name" },
          // The spec's short title when it has one; the goal (which can run to several lines) otherwise.
          h("strong", {}, name(p)),
          h("span", { class: "ledger-row-meta" }, h("span", { class: "chip" }, p.project), when(p.startedAt))),
        h("span", { class: "check-dots", role: "img", "aria-label": checks, title: checks },
          Array.from({ length: p.checksTotal ?? 0 }, (_, i) => h("i", { class: i < passed ? "pass" : "fail" }))),
        h("span", { class: "file-squares", role: "img", "aria-label": p.files > 0 ? plural(p.files, "file") : "no change", title: p.files > 0 ? plural(p.files, "file") : "no change" },
          p.files > 0 ? Array.from({ length: files }, () => h("i", {})) : h("span", { class: "small muted" }, "no change")),
        h("span", { class: "row-cost" }, h("span", {}, money(p.costUsd)), h("span", { class: "cost-bar", "aria-hidden": "true" }, bar)),
        h("span", { class: `ledger-stamp ${o.ink}`, title: o.said }, h("span", { "aria-hidden": "true" }, o.stamp), h("span", { class: "sr-only" }, o.said))));
  };

  /** Every project, as before: the plans, what each proposal cost, then every proposal. */
  function allProjects() {
    const total = proposals.reduce((sum, p) => sum + p.costUsd, 0);
    const oldestFirst = [...proposals].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    return [
      plans.length > 0 && h("section", { class: "sheet", "aria-label": "Your plans" },
        h("h2", { class: "sheet-k" }, "Your plans"),
        h("ol", { class: "ledger-rows" }, plans.map((plan) =>
          h("li", {},
            h("a", { class: `ledger-row edge-${plan.ran >= plan.specs ? "ready" : "not-ready"}`, href: `#/implement/plan/${plan.id}` },
              h("span", { class: "ledger-row-name" },
                h("strong", { dir: "auto" }, plan.request),
                h("span", { class: "ledger-row-meta" }, h("span", { class: "chip" }, plan.project), when(plan.startedAt))),
              h("span", { class: "small" }, t("{0} of {1} specs run, {2} ready", plan.ran, plan.specs, plan.ready)),
              h("span", { class: "btn" }, "Open the plan")))))),
      proposals.length > 0 && h("section", { class: "sheet", "aria-label": "Cost of each proposal" },
        h("div", { class: "row between chart-head" },
          h("strong", { class: "chart-total" }, money(total)),
          h("span", { class: "legend", "aria-hidden": "true" },
            h("span", {}, h("i", { class: "tone-ready" }), "ready"),
            h("span", {}, h("i", { class: "tone-pr" }), "pull request"),
            h("span", {}, h("i", { class: "tone-not-ready" }), "not ready"))),
        columnChart(oldestFirst.map((p) => ({ value: p.costUsd, tone: outcome(p).tone, title: `${name(p)}: ${money(p.costUsd)}, ${tr(outcome(p).said)}` })),
          t("{0} by cost, oldest on the left; {1} in all, the dearest {2}", plural(proposals.length, "proposal"), money(total), money(dearest))),
        h("div", { class: "row between chart-axis" }, h("span", {}, when(oldestFirst[0].startedAt)), h("span", {}, when(oldestFirst.at(-1).startedAt)))),
      proposals.length === 0
        ? h("div", { class: "sheet" }, h("p", { class: "body" }, "No proposals yet. They appear here after an implement run."))
        : h("ol", { class: "ledger-rows", "aria-label": t("{0}, newest first", plural(proposals.length, "proposal")) }, proposals.map(row)),
    ];
  }

  /** One plan as a track of its specs, in order: where each stands, its proposal, and the way to the next. */
  const planTrack = (plan) => h("section", { class: "sheet", "aria-label": t("Plan: {0}", plan.request) },
    h("div", { class: "row plan-head" },
      h("span", { class: "sheet-k" }, "Plan"),
      h("strong", { class: "plan-title", dir: "auto" }, plan.request),
      h("a", { class: "plan-open", href: `#/implement/plan/${plan.id}` }, plan.next > 0 ? "Approve the next spec" : "Open the plan")),
    h("ol", { class: "spec-track", "aria-label": "Its specs, in order" }, plan.track.map((s) => {
      const state = SPEC_STATE[s.state] ?? SPEC_STATE.waits;
      return h("li", { class: `spec-step step-${state.tone}` },
        h("span", { class: "spec-step-state" }, h("span", { class: "spec-step-n" }, String(s.number)), state.label),
        h("span", { class: "spec-step-title", dir: "auto" }, s.title),
        s.proposalId && h("a", { href: `#/proposal/${encodeURIComponent(s.proposalId)}` }, "Proposal"));
    })));

  /** One project: its numbers, its plans, and its changes made outside a plan. */
  function oneProject(project) {
    const its = proposals.filter((p) => p.project === project);
    const single = its.filter((p) => !p.fromPlan);
    const count = (test) => its.filter(test).length;
    const tile = (label, value, tone = "") => h("div", { class: "proj-stat" }, h("span", { class: "k" }, label), h("strong", { class: `v ${tone}` }, value));
    return [
      h("div", { class: "proj-stats" },
        tile("Spent on its proposals", money(its.reduce((sum, p) => sum + p.costUsd, 0))),
        tile("Ready", String(count((p) => !p.pullRequest && p.status === "ready")), "good"),
        tile("Not ready", String(count((p) => !p.pullRequest && p.status !== "ready")), "warn"),
        tile("Pull requests", String(count((p) => p.pullRequest)), "accent")),
      ...plans.filter((plan) => plan.project === project).map(planTrack),
      h("section", { class: "sheet", "aria-label": "Single changes" },
        h("h2", { class: "sheet-k" }, "Single changes"),
        single.length === 0
          ? h("p", { class: "body muted" }, t("No change outside a plan in {0} yet.", project))
          : h("ol", { class: "ledger-rows" }, single.map(row))),
    ];
  }

  const newChange = h("a", { class: "btn primary", href: "#/implement/new", onclick: () => store(NEW_CHANGE_PROJECT, tab || null) });
  const tabs = h("div", { class: "proj-tabs", role: "group", "aria-label": "Projects" });
  const content = h("div", { class: "proj-body" });
  function draw() {
    fill(newChange, icon("ui-add", { size: 14, tone: "current", stamp: false }), tab ? t("New change in {0}", tab) : "New change");
    fill(tabs, ["", ...names].map((project) => {
      const count = project ? proposals.filter((p) => p.project === project).length : proposals.length;
      const next = plans.filter((plan) => !project || plan.project === project).reduce((n, plan) => n + plan.next, 0);
      return h("button", { type: "button", class: "proj-tab", "aria-pressed": String(tab === project), onclick: () => { tab = project; store(IMPLEMENT_TAB, tab); draw(); } },
        project ? asIs(project) : "All",
        h("span", { class: "proj-tab-count" }, String(count)),
        next > 0 && h("span", { class: "proj-tab-next" }, t("{0} next", next)));
    }));
    fill(content, tab ? oneProject(tab) : allProjects());
  }
  draw();

  return [h("section", { class: "page" },
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "Proposals"), newChange),
    rules([
      ["rule-suggest", "Never applied", "Your project is only read. Each proposal is a patch you can apply yourself."],
      ["rule-merge", "You merge", "A ready proposal can become a draft pull request after you type yes. DevCrew never merges."],
    ]),
    running,
    names.length > 0 && tabs,
    content)];
}

/** A commit for a person: its first 7 characters; a branch name as it is. */
const shortRef = (ref) => (/^[0-9a-f]{12,40}$/.test(ref ?? "") ? ref.slice(0, 7) : ref ?? "");

/** The tab a proposal page opened last, kept while the screen is open. */
let proposalTab = "files";

/**
 * A proposal's page in design C (asked for by Abdulrahman, 2026-11-23, after "a lot of text"): one line of facts, one
 * big sentence with a stamp, one card with what to do, and every detail folded into tabs below.
 */
async function proposalView(id) {
  const p = await api(`/api/proposals/${encodeURIComponent(id)}`);
  const status = statusOf(p.status);
  const name = p.title || String(p.goal ?? "").split("\n")[0] || "A change";
  const notReady = p.status === "not ready" && !p.pullRequest;
  const left = notReady ? leftItems(p) : [];
  const stamp = p.pullRequest ? ["good", "PR open", "Pull request open"]
    : status.tone === "good" ? ["good", "Ready", status.label] : status.tone === "bad" ? ["bad", "Stopped", status.label] : ["warn", "Not ready", status.label];

  // One line of facts: the project, the spec, what it was built on, when, how long and what it cost.
  const meta = h("div", { class: "pc-meta" },
    h("span", { class: "chip" }, p.project),
    // Sent from a finished lesson (2026-11-28): a way back to it, named by its task as the learner typed it.
    p.fromLesson && h("a", { class: "pc-from-lesson", href: `#/learn/${p.fromLesson.id}` }, "from the lesson ",
      h("bdi", { dir: "auto" }, `«${String(p.spec?.ticket ?? "").split("\n")[0].slice(0, 40)}${String(p.spec?.ticket ?? "").length > 40 ? "…" : ""}»`)),
    h("strong", { class: "pc-name" }, name),
    (p.builtOn ?? []).length > 0 && h("span", { class: "pc-tree" }, "on ",
      p.builtOn.map((l, i) => [i > 0 && (LANG === "ar" ? " ← " : " → "), h("a", { href: `#/proposal/${encodeURIComponent(l.proposalId)}` }, l.spec.replace(/\.json$/, ""))])),
    h("span", {}, t("into {0} · {1} · took {2}", shortRef(p.base), when(p.startedAt), seconds(p.durationMs))),
    p.fixes && h("a", { href: `#/proposal/${encodeURIComponent(p.fixes)}` }, "a fix of an earlier proposal"),
    h("span", { class: "pc-cost" }, h("span", {}, "Cost"), money(p.costUsd)));

  // The one sentence, and who is on: you (the gold stamp) when it waits for you, else the bot.
  const say = p.pullRequest ? "A draft pull request is open."
    : p.status === "ready" ? "Ready to become a pull request."
      : p.status === "failed" ? "This run stopped before it finished."
        : left.length === 0 ? "Not ready yet."
          : left.length === 1 ? "One thing stands between this and a pull request."
            : left.length === 2 ? "Two things stand between this and a pull request."
              : t("{0} things stand between this and a pull request.", LANG === "ar" ? left.length : NUMBER_WORDS[left.length] ?? left.length);
  const hero = h("section", { class: "pc-hero", "aria-label": "How it came out" },
    h("h1", { class: "pc-say" }, say),
    h("span", { class: "pc-side" }, ledgerStamp(...stamp),
      notReady
        ? h("span", { class: "pc-you-stamp" }, icon("crew-you", { size: 96, motion: "live", label: tr("Waiting for you") }))
        : bot(p.pullRequest || status.tone === "good" ? "cheer" : status.tone === "bad" ? "stopped" : "wave", { size: 96, live: false, halo: true })));

  // The card: what stands in the way and the three choices; or, when ready, the pull request; or why it stopped.
  const openRound = (n) => { proposalTab = "rounds"; showTab(); requestAnimationFrame(() => document.getElementById(`pc-round-${n}`)?.scrollIntoView({ behavior: "smooth", block: "center" })); };
  const applyBlock = () => p.applyCommand && h("div", { class: "pc-apply" },
    h("h3", { class: "card-title" }, "Apply it yourself"),
    h("div", { class: "row" }, copyButton("Copy the apply command", p.applyCommand)),
    h("code", { class: "inline cmd" }, p.applyCommand),
    h("p", { class: "small muted" }, p.applyOn
      ? t("DevCrew does not run this. It is a fix on top of {0}: run it yourself in a checkout of that branch.", p.applyOn)
      : "DevCrew does not run this. Run it yourself in a terminal if you want the change in your project."));
  const card = notReady
    ? h("section", { class: "sheet pc-card", "aria-label": "What stands in the way" },
      left.map((it, i) => h("div", { class: "pc-item" },
        icon(it.stamp, { size: 64, label: tr(it.tag) }),
        h("div", { class: "pc-item-body" },
          h("span", { class: "pc-must" }, it.tag),
          h("h2", { class: "pc-title", dir: "auto" }, it.title),
          it.where && h("span", { class: "pc-where" }, it.where),
          [it.full].flat().filter(Boolean).length > 0 && h("details", { class: "pc-full" }, h("summary", {}, "Read the full note"), h("div", {}, it.full))),
        i === 0 && roundTrack(p, openRound))),
      choicesBox(p))
    : h("section", { class: "sheet pc-card", "aria-label": p.status === "failed" ? "Why it stopped" : "What you can do next" },
      p.status === "failed"
        ? [p.implementerError && h("div", { class: "notice bad" }, p.implementerError),
          h("ul", { class: "pc-reasons" }, p.reasons.map((r) => h("li", {}, sentence(r)))),
          h("p", { class: "small muted" }, "Nothing was kept to fix. Run its spec again from Implement.")]
        : [h("p", { class: "pc-lede", dir: "auto" }, crewLine(p.headline)),
          h("div", { class: "pc-next" },
            (() => {
              // The box names itself when it has more to say; otherwise the card names it, once.
              const box = prBox(p);
              return h("div", {}, !box.querySelector("h2") && h("h3", { class: "card-title with-icon" }, icon("rule-merge", { size: 32 }), "Draft pull request"), box);
            })(),
            applyBlock())]);

  // The details, folded into tabs: each tab says what it holds, with its count.
  const files = p.changedFiles;
  const created = new Set(p.createdFiles ?? []);
  const outside = new Set((p.outside ?? []).map((o) => o.file));
  const sq = (f) => (outside.has(f) ? "sq-outside" : created.has(f) ? "sq-new" : "sq-changed");
  const suites = p.tests ? (p.tests.suites?.length ? p.tests.suites : [p.tests]) : [];
  const passing = suites.reduce((n, s) => n + (s.proposal?.counts?.passed ?? 0), 0);
  const count = (severity) => (p.review?.issues ?? []).filter((i) => (i.severity ?? "nit") === severity).length;
  const findings = p.review ? items({ issues: p.review.issues, unsure: p.review.unsure ?? [] }) : [];

  const made = new Set(p.generatedFiles ?? []);
  const filesTab = () => [
    p.migration && h("p", { class: "small muted" }, "The migration ", h("code", { class: "inline" }, p.migration.name),
      made.size > 0 ? [" ", t("was made by dotnet ef in the test box: {0} below, marked.", plural(made.size, "file"))] : " was asked for, but dotnet ef could not make it: see why it isn't ready."),
    h("span", { class: "squares", role: "img", "aria-label": t("{0}: {1} new, {2} changed", plural(files.length, "file"), created.size, files.length - created.size) + (outside.size ? t(", {0} outside the spec", outside.size) : "") },
      files.map((f) => h("i", { class: sq(f), title: f }))),
    h("span", { class: "legend", "aria-hidden": "true" },
      h("span", {}, h("i", { class: "sq-new" }), t("new {0}", created.size)),
      h("span", {}, h("i", { class: "sq-changed" }), t("changed {0}", files.length - created.size - [...outside].filter((f) => !created.has(f)).length)),
      outside.size > 0 && h("span", {}, h("i", { class: "sq-outside" }), t("outside {0}", outside.size))),
    h("ul", { class: "file-list" }, files.map((f) => {
      const cut = f.lastIndexOf("/");
      return h("li", {},
        h("i", { class: sq(f), "aria-hidden": "true" }),
        h("span", { class: "file-path" }, h("span", { class: "dir" }, cut >= 0 ? f.slice(0, cut + 1) : ""), h("strong", {}, cut >= 0 ? f.slice(cut + 1) : f)),
        h("span", { class: "sr-only" }, outside.has(f) ? " (outside the spec)" : created.has(f) ? " (new)" : " (changed)"),
        outside.has(f) && h("span", { class: "tag warn" }, "Outside the spec"),
        // Written by dotnet ef for the migration the implementer asked for, not by the model (2026-11-23).
        made.has(f) && h("span", { class: "tag" }, "Made by dotnet ef"));
    })),
    p.patch ? h("details", { class: "diff-box" }, h("summary", { class: "linkbtn" }, "Show the change, line by line"), diffView(p.patch)) : h("p", { class: "body" }, "No change was proposed."),
    (p.outside ?? []).length > 0 && [h("h3", { class: "card-title" }, "Changed outside the spec"),
      h("p", { class: "small muted" }, p.outsideAccepted ? t(p.outside.length === 1 ? "You accepted this file {0}." : "You accepted these files {0}.", when(p.outsideAccepted.acceptedAt)) : "The spec did not name these files. A pull request needs your OK for them first."),
      h("div", { class: "rows" }, p.outside.map((o) => h("div", {}, h("span", { class: "grow" }, h("span", { class: "strong break" }, o.file), h("br"), h("span", { class: "small muted" }, o.why)),
        h("span", { class: `state ${p.outsideAccepted ? "good" : "warn"}` }, p.outsideAccepted ? "Accepted" : "Needs your OK"))))],
    p.refused.length > 0 && [h("h3", { class: "card-title" }, "Edits refused by DevCrew"),
      h("div", { class: "rows" }, p.refused.map((r) => h("div", {}, h("span", { class: "strong break" }, r.file), h("span", { class: "small muted" }, r.reason))))],
  ];
  const checksTab = () => p.checks.length === 0 ? h("p", { class: "body" }, "The spec has no code checks.")
    : h("div", { class: "rows" }, p.checks.map((c) => h("div", {},
      h("span", { class: "grow" }, h("span", { class: "strong" }, c.why), h("br"),
        h("span", { class: "small muted" }, `${c.file}${c.line ? `:${c.line}` : ""} ${tr(`must ${c.must}`)} `, h("code", { class: "inline" }, c.pattern))),
      h("span", { class: `state ${c.passed ? "good" : "bad"}` }, c.passed ? "Passed" : "Failed"))));
  const findingsTab = () => !p.review ? h("p", { class: "body" }, "It was not reviewed.") : [
    reviewerRows(p.review),
    findings.length === 0 ? h("p", { class: "body" }, "Nothing worth raising.") : findings.map((item) =>
      h("div", { class: "finding" },
        h("div", { class: "row" }, h("span", { class: `tag ${item.tag.tone}` }, item.tag.label), h("span", { class: "muted small" }, [`${item.file}:${item.line}`, item.by, tr(item.sure)].filter(Boolean).join(" · "))),
        h("h3", { class: "finding-title", dir: "auto" }, item.title),
        // Open for what must or should be fixed, so the reasons show without a click (2026-11-28); small things stay folded.
        h("details", { class: "pc-full", open: item.tag.tone === "bad" || item.tag.tone === "warn" }, h("summary", {}, "Why, and how to fix it"),
          h("div", {}, h("p", { class: "body", dir: "auto" }, withCode(item.why)), item.fix && h("div", { class: "fix" }, h("div", { class: "k" }, "How to fix it"), h("div", { class: "v", dir: "auto" }, withCode(item.fix))))))),
  ];
  const testsTab = () => !p.tests ? h("p", { class: "body" }, "The project's tests were not run.")
    : suites.length > 1
      ? [h("p", { class: "body" }, p.tests.summary), suites.map((s) => h("div", { class: "suite" }, h("h3", { class: "card-title" }, s.suite), testBlock(s)))]
      : testBlock(p.tests);
  const roundsTab = () => (p.rounds ?? []).length === 0
    ? [h("h3", { class: "card-title" }, "What the implementer says"), p.handoff ? prose(p.handoff) : h("p", { class: "body" }, "It left no note.")]
    : h("div", { class: "pc-rounds" }, p.rounds.map((r) => h("section", { class: "pc-round", id: `pc-round-${r.round}`, "aria-label": t("Round {0}", r.round) },
      h("span", { class: `pc-dot ${r.kept ? "kept" : "lost"}`, "aria-hidden": "true" }, `R${r.round}`),
      h("div", { class: "pc-round-body" },
        h("div", { class: "row between" }, h("strong", {}, r.round === 1 ? "Wrote the change" : t("Asked to fix {0}", plural(r.asked.length, "thing"))),
          h("span", { class: "small muted mono" }, `${money(r.costUsd)}`)),
        h("div", { class: "row" }, h("span", { class: `state ${r.kept ? "warn" : "bad"}` }, r.kept ? "Kept" : "Thrown away"),
          h("span", { class: "small" }, r.verdict === "ready" ? "Ready." : r.reasons.map(sentence).join(" "))),
        r.note && h("p", { class: "small muted" }, "Your note: ", h("em", {}, r.note)),
        r.asked.length > 0 && h("ul", { class: "small pc-asked" }, r.asked.map((a) => h("li", {}, a))),
        (r.refused ?? []).length > 0 && h("ul", { class: "small pc-asked" }, r.refused.map((x) => h("li", {}, h("span", { class: "break" }, x.file), t(": refused, {0}", x.reason)))),
        r.stopped && h("p", { class: "small muted" }, t("Then it stopped: {0}.", r.stopped)),
        r.handoff && h("details", { class: "pc-full" }, h("summary", {}, "What the implementer said"), h("div", {}, prose(r.handoff)))))));
  const goalTab = () => [
    h("p", { class: "pc-goal", dir: "auto" }, withCode(p.goal)),
    (p.spec?.forYou ?? []).length > 0 && [h("h3", { class: "card-title" }, "Left for you by the spec"), h("ul", { class: "body prose-list" }, p.spec.forYou.map((f) => h("li", {}, withCode(f))))],
    (p.spec?.files ?? []).length > 0 && [h("h3", { class: "card-title" }, t("Files the change may touch · {0}", p.spec.files.length)), h("ul", { class: "pc-spec-files" }, p.spec.files.map((f) => h("li", {}, asIs(f))))],
  ];
  const prTab = () => [h("div", { class: "pr-box-wrap" }, prBox(p)), applyBlock()];

  const tabs = [
    ["files", "run-index", "Files", String(files.length), filesTab],
    ["checks", "ui-check", "Checks", `${p.checks.filter((c) => c.passed).length}/${p.checks.length}`, checksTab],
    ["findings", "station-review", "Findings", p.review ? `${count("blocker")}·${count("should-fix")}·${count("nit") + (p.review.unsure?.length ?? 0)}` : "", findingsTab],
    ["tests", "run-plan", "Tests", passing > 0 ? passing.toLocaleString(LOCALE ?? "en-US") : p.tests ? "" : "none", testsTab],
    ["rounds", "ui-refresh", (p.rounds ?? []).length > 0 ? "Rounds" : "Handoff", (p.rounds ?? []).length > 0 ? String(p.rounds.length) : "", roundsTab],
    ["goal", "run-spec", "Goal", "", goalTab],
    ...(notReady || p.status === "failed" ? [["pr", "station-history", "Pull request", "", prTab]] : []),
  ];
  if (!tabs.some((tab) => tab[0] === proposalTab)) proposalTab = "files";
  const tabList = h("div", { class: "pc-tabs", role: "tablist", "aria-label": "Details" });
  const sheet = h("div", { class: "sheet pc-sheet", role: "tabpanel", tabindex: "0" });
  function showTab() {
    for (const b of tabList.children) {
      const on = b.dataset.tab === proposalTab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    sheet.setAttribute("aria-labelledby", `pc-tab-${proposalTab}`);
    fill(sheet, tabs.find((tab) => tab[0] === proposalTab)[4]());
  }
  for (const [key, ico, label, n] of tabs) {
    tabList.append(h("button", { class: "pc-tab", type: "button", role: "tab", id: `pc-tab-${key}`, "data-tab": key, "aria-controls": "pc-sheet", onclick: () => { proposalTab = key; showTab(); } },
      glyph(ico, 20), label, n && h("b", {}, n)));
  }
  sheet.id = "pc-sheet";
  tabList.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const keys = tabs.map((tab) => tab[0]);
    // Right to left, the next tab is on the left.
    const next = (e.key === "ArrowRight") !== (document.documentElement.dir === "rtl");
    proposalTab = keys[(keys.indexOf(proposalTab) + (next ? 1 : keys.length - 1)) % keys.length];
    showTab();
    document.getElementById(`pc-tab-${proposalTab}`)?.focus();
  });
  showTab();

  return [h("section", { class: "page pc-page" },
    meta, hero, card,
    h("section", { class: "pc-details", "aria-label": "Details" }, tabList, sheet),
    h("div", { class: "row pc-back" },
      // Made from a plan: back to it, to approve and run the next spec (2026-12-02).
      p.fromPlan && h("a", { class: "btn primary", href: `#/implement/plan/${p.fromPlan}` }, icon("crew-planner", { size: 16, tone: "current", stamp: false }), "Back to the plan"),
      h("a", { class: "btn", href: "#/implement" }, "All proposals")))];
}

// ---------------------------------------------------------------- router

/** The job the header's crew shows, so its stamps are drawn once and keep moving between refreshes. */
let onDuty;
const JOB_WORDS = { review: "Reviewing", pr: "Opening a pull request", spec: "Drafting a spec", plan: "Planning", "plan-run": "Running a plan", implement: "Writing a change", refresh: "Reading" };
// The crew, in the order they work; and who is at work for each kind of job.
const CREW = [["crew-planner", "Planner"], ["crew-implementer", "Implementer"], ["crew-correctness", "Bugs reviewer"], ["crew-security", "Security reviewer"], ["crew-tests", "Tests reviewer"], ["crew-runner", "Test runner"]];
const AT_WORK = {
  spec: ["crew-planner"], plan: ["crew-planner"],
  review: ["crew-correctness", "crew-security", "crew-tests"],
  implement: ["crew-implementer", "crew-correctness", "crew-security", "crew-tests", "crew-runner"],
  "plan-run": ["crew-implementer", "crew-correctness", "crew-security", "crew-tests", "crew-runner"],
  pr: ["crew-implementer"], refresh: ["crew-runner"],
};

/**
 * The crew on duty in the header, on every page (the canvas design): the six stamps, those at work ringed in gold and
 * moving while a job runs. Then it is the way to that job's page; at rest it opens History.
 */
function showOnDuty(job) {
  const crew = document.getElementById("crew-duty");
  if (!crew) return;
  const key = job ? `${job.id}|${job.kind}` : "";
  if (onDuty !== key) {
    onDuty = key;
    const working = new Set(job ? AT_WORK[job.kind] ?? [] : []);
    const said = job ? t("{0}: {1}. Open its page.", JOB_WORDS[job.kind] ?? "Working", job.project) : "The crew is resting. Open History.";
    fill(crew,
      h("span", { class: "crew-stamps", "aria-hidden": "true" }, CREW.map(([name, who]) =>
        h("span", { class: working.has(name) ? "at-work" : "", title: working.has(name) ? t("{0}, at work", who) : who },
          icon(name, { size: 30, motion: working.has(name) ? "live" : "off", stamp: false })))),
      h("span", { class: "crew-caption" }, job ? t("{0} · {1}", JOB_WORDS[job.kind] ?? "Working", job.project) : "the crew, resting"),
      h("span", { class: "sr-only" }, said));
    crew.classList.toggle("busy", Boolean(job));
  }
  crew.setAttribute("href", job ? `#/job/${job.id}` : "#/history");
  crew.setAttribute("title", job ? trServer(job.message ?? "") : "");
  // Looked at again every 10 seconds while a job runs, so the crew rests when it ends; one timer, however often called.
  clearTimeout(dutyTimer);
  if (job) dutyTimer = setTimeout(() => refreshSpend(), 10000);
}

/** "N to decide" in the header: reviews whose problems you have not decided on yet (not DevCrew's own test runs). */
async function showToDecide() {
  const pill = document.getElementById("to-decide");
  if (!pill) return;
  try {
    const reviews = await api("/api/reviews");
    const open = reviews.filter((r) => r.project !== GOLDEN_PROJECT && r.ok && r.decided < r.toDecide);
    if (open.length === 0) return void (pill.hidden = true);
    fill(pill, icon("crew-you", { size: 34, motion: "live", stamp: false }), h("strong", {}, String(open.length)), h("span", { class: "to-decide-words" }, "to decide"));
    pill.setAttribute("aria-label", t("{0} to decide on", plural(open.length, "review")));
    // One review: straight to its first problem; several: History, where they are listed.
    pill.setAttribute("href", open.length === 1 ? `#/review/${open[0].id}` : "#/history");
    pill.hidden = false;
  } catch {
    pill.hidden = true;
  }
}
let dutyTimer;

// ---------------------------------------------------------------- who is signed in (decision D19)

/** Who is signed in: asked once per page load (signing in or out reloads the page). */
let meAsked;
const whoAmI = () => (meAsked ??= api("/api/me").catch(() => ({ kind: "owner", signIn: false })));

/** Signs this browser out; or, for a person, every browser and their GitHub here too. The page then shows the sign-in page. */
async function signOut(everywhere) {
  if (everywhere && !confirm(tr("Sign out everywhere and forget your GitHub here? Your projects and work stay. You can sign in with GitHub again later."))) return;
  try {
    await api(everywhere ? "/api/forget-github" : "/api/sign-out", {});
  } finally {
    location.reload();
  }
}

/** A person's month in their account box, filled by refreshSpend. */
let accountMonth;

/**
 * Who is signed in, in the header: Sign out for the owner (when the screen has a sign-in); for a person, their GitHub
 * login, which opens their account box: their month, where to pick repositories on GitHub, Sign out, and Sign out
 * everywhere. Settings is the owner's alone, so it is not in a person's menu.
 */
async function showAccount() {
  const place = document.getElementById("account");
  if (!place || place.dataset.drawn) return;
  place.dataset.drawn = "1";
  const me = await whoAmI();
  if (me.kind === "person") for (const el of document.querySelectorAll('[data-nav="settings"], .route-sep')) el.hidden = true;
  if (me.kind === "owner" && !me.signIn) return;
  if (me.kind === "owner") {
    fill(place, h("button", { class: "account-btn", type: "button", onclick: () => signOut(false) }, "Sign out"));
  } else {
    accountMonth = h("p", { class: "small account-month" });
    fill(place, h("details", { class: "account-menu" },
      h("summary", { class: "account-btn", "aria-label": t("Signed in with GitHub as {0}", me.login) }, h("bdi", { class: "mono", dir: "ltr" }, asIs(`@${me.login}`))),
      h("div", { class: "sheet account-box" },
        h("p", { class: "small muted" }, "Signed in with GitHub as"),
        h("p", { class: "account-login mono", dir: "ltr" }, asIs(me.login)),
        accountMonth,
        me.installUrl && h("a", { class: "btn", href: me.installUrl, target: "_blank", rel: "noopener noreferrer" }, "Pick repositories on GitHub"),
        h("button", { class: "btn", type: "button", onclick: () => signOut(false) }, "Sign out"),
        h("button", { class: "btn danger-quiet", type: "button", onclick: () => signOut(true) }, "Sign out everywhere and forget my GitHub"))));
  }
  place.hidden = false;
}

async function refreshSpend() {
  const box = document.getElementById("spend-box");
  try {
    const status = await api("/api/status");
    showOnDuty(status.job);
    showToDecide();
    // Short in the header, so the route and the crew fit; the whole sentence on hover and for screen readers.
    const said = t("{0} of {1} used this month", money(status.spentUsd), money(status.capUsd));
    document.getElementById("spend").textContent = `${money(status.spentUsd)} / ${money(status.capUsd)}`;
    box.setAttribute("title", said);
    box.setAttribute("aria-label", said);
    const used = status.capUsd > 0 ? Math.min(100, (status.spentUsd / status.capUsd) * 100) : 0;
    // Set through the style object, not a style attribute: the page's policy blocks inline styles.
    document.getElementById("spend-fill").style.width = `${used}%`;
    box.hidden = false;
    if (accountMonth) fill(accountMonth, t("This month: {0} of your {1}.", money(status.spentUsd), money(status.capUsd)));
  } catch {
    document.getElementById("spend").textContent = "";
    box.hidden = true;
  }
}

// The learning section (Mentor v1, item M8; the workbench, Mentor v2, item N7): Arabic, right to left, in the Ledger
// look. The server decides what the learner may see (src/lesson.ts, learnerView; and the code panel's /code, which
// shows nothing of the crew's work before the guess and hides the exercise's line while it is open); these pages only
// show it. Every text is set as text, never as HTML.

const LEARN_STATES = {
  draft: "يبدأ الدرس",
  "writing-plan": "الفريق يكتب الخطة",
  "plan-to-check": "راجع الخطة",
  planned: "يبدأ الدرس",
  guessing: "دورك تخمّن",
  watching: "الفريق يشتغل",
  "your-turn": "دورك",
  checking: "سؤال الفهم",
  done: "تم",
  stopped: "وقف",
  "not-ready": "ما جهز",
};
const LEARN_FINAL = ["done", "stopped", "not-ready"];
/** The words in the exercise's marker for its hidden line, as the server writes it (src/teacher.ts, HIDDEN_LINE). */
const HIDDEN_MARK = "؟ السطر الناقص ؟";
/** The most files of the project the code panel lists before the guess; the plan's files are always among them. */
const FILES_SHOWN = 400;

/** The learner's name, kept in this browser only, so the start page can list their lessons. */
const learnerName = {
  get: () => { try { return localStorage.getItem("learner") ?? ""; } catch { return ""; } },
  set: (name) => { try { localStorage.setItem("learner", name); } catch { /* the page works without it */ } },
};

/** A page of the learning section: Arabic, right to left. */
const learnPage = (...children) => h("section", { class: "page learn", dir: "rtl", lang: "ar" }, ...children);

/** A path, a pattern or the model's own words inside an Arabic line: kept left to right, as text. */
const ltr = (text) => h("bdi", { dir: "ltr", class: "learn-ltr" }, text);
/** An amount in dollars inside an Arabic line, kept as "$2.00". */
const usd = (amount) => h("bdi", { dir: "ltr" }, money(amount));

/** Three options as buttons. `state(i)` gives "picked", "right" or "wrong" for an option once it is answered. */
function learnOptions(options, onPick, state = () => "", code = false) {
  return h("div", { class: "learn-options", role: "group" }, options.map((option, i) =>
    h("button", {
      type: "button",
      class: `learn-option ${state(i)}${code ? " code" : ""}`,
      ...(code ? { dir: "ltr" } : {}),
      disabled: !onPick,
      onclick: onPick ? () => onPick(i) : undefined,
    }, option)));
}

/** A count in Arabic: "ملف واحد", "ملفين", "3 ملفات", "11 ملف". */
const arCount = (n, [one, two, few, many]) => (n === 1 ? `${one} واحد` : n === 2 ? two : n >= 3 && n <= 10 ? `${n} ${few}` : `${n} ${many}`);
const AR_FILES = ["ملف", "ملفين", "ملفات", "ملف"];
const AR_LINES = ["سطر", "سطرين", "أسطر", "سطر"];

/**
 * The crew's step lines (src/implement.ts, src/activity.ts) in Arabic: each English line's pattern and its words.
 * Paths, patterns and reasons stay as they came, left to right. A line not in the table is shown as it is.
 */
const STEP_WORDS = [
  [/^The implementer is reading the project and writing the change\.$/, () => ["المنفّذ يقرأ المشروع ويكتب التعديل."]],
  [/^Putting the change in a copy of the project and running the code checks\.$/, () => ["نحط التعديل في نسخة من المشروع ونشغّل فحوصات الكود."]],
  [/^Code checks: (\d+) of (\d+) passed\.$/, (m) => [`فحوصات الكود: نجح ${m[1]} من ${m[2]}.`]],
  [/^The three reviewers are reading the change\.$/, () => ["المراجعون الثلاثة يقرؤون التعديل."]],
  [/^The review is done: (\d+) must fix, (\d+) worth fixing, (\d+) minor\.$/, (m) => [`خلصت المراجعة: ${m[1]} لازم يتصلّح، ${m[2]} يستاهل يتصلّح، ${m[3]} بسيط.`]],
  [/^Running the project's own tests on the change(?:: (\d+) suites, one after another)?\.$/, (m) => [m[1] ? `نشغّل اختبارات المشروع نفسه على التعديل: ${m[1]} مجموعات، وحدة بعد وحدة.` : "نشغّل اختبارات المشروع نفسه على التعديل."]],
  [/^Tests in (.+): (.+)\.$/, (m) => ["الاختبارات في ", ltr(m[1]), ": ", testWords(m[2])]],
  [/^The project's tests: (.+)\.$/, (m) => ["اختبارات المشروع نفسه: ", testWords(m[1])]],
  [/^Making the database migration (.+) with dotnet ef in the \.NET test box\.$/, (m) => ["نسوّي تعديل قاعدة البيانات ", ltr(m[1]), " في صندوق اختبار .NET."]],
  [/^Fix round (\d+): the implementer is fixing what was found\.$/, (m) => [`جولة إصلاح ${m[1]}: المنفّذ يصلّح اللي لقوه.`]],
  [/^The implementer is done: it changed nothing\.$/, () => ["خلص المنفّذ: ما غيّر شي."]],
  [/^The implementer is done: it changed (\d+) files?\.$/, (m) => [`خلص المنفّذ: غيّر ${arCount(Number(m[1]), AR_FILES)}.`]],
  [/^The implementer stopped before it finished and (?:changed nothing|changed (\d+) files?)\.$/, (m) => [`المنفّذ وقف قبل ما يخلص${m[1] ? `، وغيّر ${arCount(Number(m[1]), AR_FILES)}` : "، وما غيّر شي"}.`]],
  [/^The implementer failed: (.+)$/, (m) => ["المنفّذ ما نجح: ", ltr(m[1])]],
  [/^(?:Carrying on where the cut-off run stopped|Fixing the proposal from its saved work)/, () => ["الفريق يكمّل من حيث وقف الشغل."]],
  [/^Read (.+?)(?: \(lines (\d+)–(\w+)\))?$/, (m) => ["قرأ ", ltr(m[1]), m[2] ? ` (الأسطر ${m[2]} إلى ${m[3] === "end" ? "النهاية" : m[3]})` : ""]],
  [/^Could not read (.+)$/, (m) => ["ما قدر يقرأ ", ltr(m[1])]],
  [/^Searched the code for “(.+)”(?: in (.+?))?: (no matches|the search failed|(\d+) matching lines?)$/, (m) =>
    ["دوّر في الكود عن ", ltr(m[1]), m[2] ? ["، في ", ltr(m[2])] : "", ": ", m[3] === "no matches" ? "ما لقى شي" : m[3] === "the search failed" ? "البحث ما نجح" : `لقى ${arCount(Number(m[4]), AR_LINES)}`]],
  [/^Looked inside the top folder$/, () => ["فتح المجلد الرئيسي"]],
  [/^Looked inside (.+)$/, (m) => ["فتح مجلد ", ltr(m[1])]],
  [/^Searched the project index for “(.+)”$/, (m) => ["دوّر في فهرس المشروع عن ", ltr(m[1])]],
  [/^(Changed|Created) (.+?)( \(outside the spec: it will need your OK\))?$/, (m) => [m[1] === "Created" ? "أنشأ " : "عدّل ", ltr(m[2]), m[3] ? " (برّا الخطة: يحتاج موافقتك)" : ""]],
  [/^Refused (a new file|a change to) (.+?): (.+)$/, (m) => [m[1] === "a new file" ? "انرفض ملف جديد " : "انرفض تعديل على ", ltr(m[2]), ": ", ltr(m[3])]],
  [/^Used (.+)$/, (m) => ["استخدم أداة ", ltr(m[1])]],
];
/** How a test suite went (src/test-run.ts, TestVerdict), in Arabic; one not in the list is shown as it is. */
const TEST_WORDS = {
  passed: "نجحت كلها",
  "already failing": "كانت فاشلة قبل التعديل",
  "new failures": "فيها فشل جديد بسبب التعديل",
  failed: "فشلت",
  "cannot judge": "ما قدرنا نحكم عليها",
  "timed out": "طوّلت وانقطعت",
  flaky: "نتيجتها تتقلّب",
  "could not run": "ما قدرت تشتغل",
  "run yourself": "لازم تشغّلها بنفسك",
  "not affected": "التعديل ما يمسّها",
};
const testWords = (verdict) => TEST_WORDS[verdict] ?? ltr(verdict);

function stepWords(text) {
  for (const [pattern, words] of STEP_WORDS) {
    const m = pattern.exec(text);
    if (m) return words(m);
  }
  return [ltr(text)];
}

/** The review's points in simple words (item N8): how serious, in Arabic, with what that means; then the reviewer's own title. */
const SEVERITY_WORDS = {
  blocker: ["لازم يتصلّح", "يكسر شي أو يفتح ثغرة: التعديل ما يمشي كذا."],
  "should-fix": ["يستاهل يتصلّح", "ما يكسر شي اليوم، بس الأحسن يتصلّح."],
  nit: ["ملاحظة بسيطة", "ترتيب أو اسم أوضح، ما يغيّر الشغل."],
};
function reviewBlock(lesson) {
  const points = lesson.run?.points ?? [];
  if (points.length === 0) return false;
  return h("section", { class: "sheet", "aria-label": "نقاط المراجعة" },
    h("h2", { class: "sheet-k" }, "نقاط المراجعة"),
    h("p", { class: "small muted" }, "المراجعون الثلاثة قرأوا التعديل. هذي ملاحظاتهم بكلامهم، وتحت كل وحدة وش تعني."),
    h("ul", { class: "learn-points" }, points.map((p) => {
      const [label, meaning] = SEVERITY_WORDS[p.severity] ?? [p.severity, ""];
      return h("li", { class: `learn-point ${p.severity}` },
        h("div", { class: "learn-point-head" }, h("span", { class: "learn-point-tag" }, label), ltr(`${p.file}:${p.line}`)),
        h("p", { dir: "auto" }, p.title),
        h("p", { class: "small muted" }, meaning));
    })));
}

/** What to do next after a lesson that stopped or did not get ready (part C9). Each opens where it is done. */
const NEXT_STEPS = {
  settings: () => h("a", { class: "learn-next", href: "#/settings" }, h("strong", {}, "ارفع حد الدرس من Settings"), h("span", {}, "ثم ابدأ نفس المهمة من جديد. الدرس ما يصرف فوق حدّه أبدًا.")),
  smaller: (lesson) => h("a", { class: "learn-next", href: "#/learn" },
    h("strong", {}, lesson.project ? "جرّب مهمة أصغر" : "جرّب درس ثاني"),
    h("span", {}, lesson.project ? "ملف أو ملفين بدل ثلاثة، عشان تكفي الفلوس الفريق والمراجعين." : "مشكلة ثانية في موقع المطعم.")),
  clearer: () => h("a", { class: "learn-next", href: "#/learn" }, h("strong", {}, "اكتب المهمة بشكل أوضح"), h("span", {}, "قل إيش يصير، لمين، ومتى، وابدأ درس جديد على نفس المشروع.")),
  again: () => h("a", { class: "learn-next", href: "#/learn" }, h("strong", {}, "ابدأ الدرس من جديد"), h("span", {}, "غالبًا تنجح المحاولة الثانية.")),
};
/** Each way a lesson can stop, by its kind (src/lesson.ts, STOP_KINDS), and the two ways it can end not ready. */
const ENDINGS = {
  money: { title: "وقف الدرس: خلصت فلوس الدرس", next: ["settings", "smaller"] },
  plan: { title: "الفريق ما قدر يكتب خطة لمهمتك", next: ["clearer"] },
  crew: { title: "الفريق ما قدر يبني التعديل", next: ["smaller", "again"] },
  teacher: { title: "المعلّم ما قدر يكمّل الدرس", next: ["again"] },
  error: { title: "وقف الدرس بسبب خطأ في النظام", next: ["again"] },
  "not-ready": { title: "التعديل ما جهز", next: ["smaller", "again"] },
  "not-ready-money": { title: "المراجعة ما كمّلت: خلصت فلوس الدرس", next: ["settings", "smaller"] },
};

/** What the lesson got done before it ended, in plain words. Nothing of the run before the guess: that lock stays. */
function doneSoFar(lesson) {
  const items = [];
  if (lesson.project) items.push(lesson.planOkAt ? "انكتبت الخطة، ووافقت عليها." : lesson.projectPlan ? "انكتبت الخطة، وما وصلت لموافقتك." : "ما انكتبت الخطة.");
  if (!lesson.guessAnswer && lesson.stepsWaiting > 0) items.push("الفريق بدأ يشتغل، بس شغله ما ينعرض: الدرس وقف قبل ما تخمّن، والقفل يبقى.");
  else if (lesson.steps.length === 0 && (lesson.planOkAt || !lesson.project)) items.push("الفريق ما بدأ الشغل.");
  for (const s of lesson.steps) if (/^(The implementer (is done|stopped|failed)|Code checks: |The review is done|Tests in |The project's tests: |The migration)/.test(s.text)) items.push(stepWords(s.text));
  if (lesson.run?.outOfMoney) {
    items.push(lesson.run.cannotRead
      ? "المنفّذ ما قدر يقرأ ملفات الخطة: الباقي من حد الدرس ما كفّى إلا للي انعرض له من أول، فما غيّر شي."
      : "المراجعة ما اشتغلت: الباقي من حد الدرس ما كفّى المراجعين.");
  }
  return items;
}

/** A lesson that stopped or did not get ready (part C9): why, what was done, what to do next. Never an approve. */
function endingSheet(lesson) {
  const kind = lesson.state === "not-ready" ? (lesson.run?.outOfMoney ? "not-ready-money" : "not-ready") : lesson.stopKind ?? "error";
  const ending = ENDINGS[kind] ?? ENDINGS.error;
  const title = kind === "not-ready-money" && lesson.run?.cannotRead ? "فلوس الدرس ما كفّت المنفّذ يقرأ ملفات الخطة" : ending.title;
  return h("section", { class: "sheet learn-ending", role: "alert", "aria-label": title },
    h("div", { class: "learn-ending-head" }, icon("ui-alert", { size: 28, stamp: false }), h("strong", {}, title)),
    lesson.stopReason && h("p", { class: "learn-ending-why" }, h("span", { class: "muted" }, "السبب: "), h("span", { dir: "auto" }, lesson.stopReason)),
    h("div", { class: "learn-plan-part" }, h("h3", {}, "اللي انسوّى"), h("ul", { class: "learn-plan-list" }, doneSoFar(lesson).map((item) => h("li", {}, item)))),
    // The implementer's own note: why it changed what it did, or nothing. Its words, as text.
    lesson.run?.handoff && h("div", { class: "learn-plan-part" }, h("h3", {}, "ما قاله المنفّذ، بكلامه"), h("p", { class: "learn-handoff", dir: "auto" }, lesson.run.handoff)),
    h("p", { class: "small muted" }, "صرف الدرس ", usd(lesson.spentUsd), " من ", usd(lesson.capUsd), "، وما يصرف فوق حدّه أبدًا."),
    h("div", { class: "learn-why-not" }, h("strong", {}, "ليش ما تقدر توافق؟"),
      h("span", {}, "التعديل ما ينعرض للموافقة إلا إذا جهز، وراجعه المراجعون، وفهمته أنت. مثل رسالة ما تنرسل قبل ما يقرأها أحد.")),
    h("div", { class: "learn-next-list" }, h("span", { class: "sheet-k" }, "وش تقدر تسوي"), ending.next.map((n) => NEXT_STEPS[n](lesson))));
}

/** The crew in the top bar: who starts and ends each part of the run, by its lines (src/implement.ts). */
const LEARN_CREW = [["crew-implementer", "المنفّذ"], ["crew-runner", "الفحوصات"], ["crew-correctness", "المراجعون"]];
const LEARN_CREW_START = [/^(The implementer is reading|Fix round|Carrying on|Fixing the proposal)/, /^(Putting the change in a copy|Making the database migration|Running the project's own tests)/, /^The three reviewers/];
const LEARN_CREW_END = [/^The implementer (is done|stopped|failed)/, /^(Code checks: |Tests in |The project's tests: |The migration)/, /^The review is done/];
const LEARN_CREW_SAID = { waiting: "ينتظر", working: "يشتغل", done: "خلص", stopped: "وقف" };

/** Each of the three as the lesson stands: waiting, working, done or stopped. */
function crewStates(lesson) {
  const states = ["waiting", "waiting", "waiting"];
  let current = -1;
  for (const s of lesson.steps) {
    const at = s.stage ? LEARN_CREW_START.findIndex((re) => re.test(s.text)) : -1;
    if (at >= 0) {
      if (current >= 0 && states[current] === "working") states[current] = "done";
      if (at === 0 && current >= 0) states.fill("waiting", 1); // a fix round: the checks and the reviewers go again
      states[at] = "working";
      current = at;
    } else if (current >= 0 && LEARN_CREW_END[current].test(s.text)) states[current] = "done";
  }
  if (lesson.run?.status === "ready") return ["done", "done", "done"];
  // Before the guess the crew's lines are kept back, but it is at work: the implementer first.
  if (lesson.state === "guessing" && !lesson.guessAnswer) states[0] = "working";
  // Where the crew stopped: the part at work, or the one after a part that had finished (the review that could not be
  // paid for); not ready after every part finished means the reviewers found what must be fixed. A lesson the teacher
  // could not finish leaves the crew as it was: the crew did its part.
  if (["stopped", "not-ready"].includes(lesson.state) && current >= 0 && lesson.stopKind !== "teacher") {
    // The implementer that could not read the plan's files is where it stopped, though it said it was done.
    let at = lesson.run?.cannotRead ? 0 : states[current] === "done" ? current + 1 : current;
    if (at > 2) at = lesson.state === "not-ready" ? 2 : -1;
    if (at >= 0) states[at] = "stopped";
  }
  return states;
}

/** The top bar's right side: the three crew stamps, or for a project lesson before its plan's OK, the three steps. */
function crewStrip(lesson) {
  if (lesson.project && !lesson.planOkAt) {
    const at = lesson.state === "draft" ? 2 : 3;
    return h("ol", { class: "wb-setup", "aria-label": "خطوات البداية" }, ["مشروعك", "المهمة", "الخطة"].map((label, i) =>
      h("li", { class: i + 1 === at ? "now" : i + 1 < at ? "past" : "", ...(i + 1 === at ? { "aria-current": "step" } : {}) }, `${i + 1} · ${label}`)));
  }
  const states = crewStates(lesson);
  return h("ol", { class: "wb-crew", "aria-label": "الفريق" }, LEARN_CREW.map(([name, label], i) =>
    h("li", { class: `wb-stamp ${states[i]}`, title: `${label}: ${LEARN_CREW_SAID[states[i]]}` },
      h("span", { class: "wb-ring" }, icon(name, { size: 20, tone: states[i] === "stopped" ? "current" : "ink", motion: states[i] === "working" ? "live" : "off", stamp: false })),
      h("span", {}, label),
      h("span", { class: "sr-only" }, LEARN_CREW_SAID[states[i]]))));
}

/** A unified diff's lines as the code panel shows them: its hunks, each line with its new number and its mark. */
function diffRows(diff) {
  const rows = [];
  let n = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      n = Number(hunk[1]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
    } else if (inHunk && line !== "" && !line.startsWith("\\")) {
      const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "same";
      rows.push({ kind, num: kind === "del" ? "" : String(n++), text: line.slice(1) });
    }
  }
  return rows;
}

/** The code panel: left to right, in English, showing only what /code gives now. Redrawn as the lesson moves. */
function workbenchCode(id) {
  const el = h("section", { class: "wb-code", dir: "ltr", lang: "en", "aria-label": "The code" });
  let code;
  let key = "";
  let tab;
  let tabFor = "";
  let last;

  async function update(lesson) {
    last = lesson;
    // Asked again only when something the panel depends on has moved.
    const next = [lesson.state, lesson.guessAnswer ? "guessed" : "", lesson.exerciseAnswers.length, lesson.run?.status ?? "", lesson.projectPlan?.files.length ?? 0].join("|");
    if (next !== key) {
      key = next;
      try {
        code = await api(`/api/learn/lessons/${id}/code`);
      } catch (error) {
        code = { error: error.message };
      }
    }
    draw();
  }

  const bar = (left, note) => h("div", { class: "wb-code-bar" }, left, h("span", { class: "wb-code-note" }, note));
  const tabButton = (value, label, title) =>
    h("button", { type: "button", class: `wb-tab${tab === value ? " on" : ""}`, "aria-pressed": String(tab === value), title, onclick: () => { tab = value; draw(); } }, label);
  const words = (...text) => h("div", { class: "wb-code-words", dir: "rtl", lang: "ar" }, ...text);

  function filesBody() {
    const inPlan = new Set(code.inPlan ?? []);
    const all = code.files ?? [];
    // Files the plan names that are not there yet: new files the crew may make, such as a new test.
    const fresh = (code.allowed ?? []).filter((f) => !f.includes("*") && !f.endsWith("/") && !all.includes(f));
    const others = all.filter((f) => !inPlan.has(f));
    const shown = others.slice(0, Math.max(0, FILES_SHOWN - inPlan.size));
    const row = (path, kind) => {
      const cut = path.lastIndexOf("/");
      return h("div", { class: `wb-file ${kind}` },
        h("span", { class: "wb-dir" }, cut >= 0 ? path.slice(0, cut + 1) : ""),
        h("span", { class: "wb-name" }, path.slice(cut + 1)),
        kind !== "plain" && h("span", { class: "wb-tag" }, kind === "new" ? "new · in the plan" : "in the plan"));
    };
    return h("div", { class: "wb-code-body files" },
      [...inPlan].sort().map((f) => row(f, "plan")),
      fresh.map((f) => row(f, "new")),
      shown.map((f) => row(f, "plain")),
      others.length > shown.length && h("div", { class: "wb-file more" }, `… and ${plural(others.length - shown.length, "more file")}`));
  }

  function diffBody(diff) {
    return h("div", { class: "wb-code-body lines" }, diffRows(diff).map((r) => r.kind === "hunk"
      ? h("div", { class: "wb-line hunk" }, h("span", { class: "wb-num" }), h("span", { class: "wb-mark" }), h("span", { class: "wb-text" }, asIs(r.text)))
      : h("div", { class: `wb-line ${r.kind}${r.text.includes(HIDDEN_MARK) ? " hidden-line" : ""}` },
        h("span", { class: "wb-num" }, r.num),
        h("span", { class: "wb-mark" }, r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""),
        h("span", { class: "wb-text" }, asIs(r.text)))));
  }

  function summaryBody(changed) {
    return h("div", { class: "wb-code-body summary" },
      h("span", { class: "sheet-k" }, `${last.state === "done" ? "The change you approved" : "The change so far"} · ${plural(changed.length, "file")}`),
      changed.map((c) => {
        const rows = diffRows(c.diff);
        return h("button", { type: "button", class: "wb-sum-row", onclick: () => { tab = c.file; draw(); } },
          h("span", { class: "wb-sum-path" }, c.file),
          h("span", { class: "add" }, `+${rows.filter((r) => r.kind === "add").length}`),
          h("span", { class: "del" }, `−${rows.filter((r) => r.kind === "del").length}`));
      }),
      words(last.project ? "ما انرفع شي لمشروعك: التعديل عاش في نسخة منفصلة، ومجلدك ما تغيّر." : "التعديل عاش في نسخة التدريب، وما لمس شي غيرها."));
  }

  function draw() {
    const lesson = last;
    const guessed = lesson.guessAnswer !== undefined;
    const final = LEARN_FINAL.includes(lesson.state);
    const where = lesson.project ? `${lesson.project.name} · ${lesson.project.branch} · ${lesson.project.commit.slice(0, 7)}` : "practice · the restaurant";
    if (!code) return fill(el, bar(h("span", { class: "wb-code-title" }, "Your code"), ""), words("نجيب الملفات…"));
    if (code.error) return fill(el, bar(h("span", { class: "wb-code-title" }, "Your code"), where), words(code.error));
    const changed = code.changed ?? [];
    if (changed.length > 0) {
      // Which tab: the learner's pick while the lesson stays where it was; else the new test on "your turn" (its line
      // hidden) and on the understanding question (complete), the summary once the lesson has ended, the first file
      // otherwise.
      if (tabFor !== lesson.state || (tab !== "summary" && !changed.some((c) => c.file === tab))) {
        tabFor = lesson.state;
        const test = changed.find((c) => c.diff.includes(HIDDEN_MARK)) ?? changed.find((c) => /(^|[/._-])(test|tests|spec)([/._-]|$)/i.test(c.file)) ?? changed[0];
        tab = lesson.state === "your-turn" || lesson.state === "checking" ? test.file : final ? "summary" : changed[0].file;
      }
      const tabs = [...changed.map((c) => tabButton(c.file, c.file.slice(c.file.lastIndexOf("/") + 1), c.file)), tabButton("summary", "Summary", "The whole change")];
      const open = changed.find((c) => c.file === tab);
      return fill(el, bar(h("div", { class: "wb-tabs", role: "group", "aria-label": "Changed files" }, tabs), open ? open.file : where), open ? diffBody(open.diff) : summaryBody(changed));
    }
    if (!guessed && ["planned", "guessing", "watching"].includes(lesson.state)) {
      return fill(el, bar(h("span", { class: "wb-code-title" }, "The crew's work"), "locked"),
        words(icon("ui-lock", { size: 40, tone: "light", stamp: false }), h("strong", {}, "شغل الفريق يظهر هنا بعد ما تخمّن"),
          h("span", {}, lesson.project ? "الفريق يشتغل على نسخة منفصلة من مشروعك. القفل في الخادم، مو بس في الصفحة." : "الفريق يشتغل على نسخة التدريب. القفل في الخادم، مو بس في الصفحة.")));
    }
    if (guessed && !final) return fill(el, bar(h("span", { class: "wb-code-title" }, "The crew's work"), where), words(h("strong", {}, "الفريق يكتب التعديل"), h("span", {}, "يظهر هنا ملف ملف لما يخلص.")));
    if (guessed && final) return fill(el, bar(h("span", { class: "wb-code-title" }, "The crew's work"), where), words("ما فيه تعديل نعرضه: الدرس وقف قبل ما يخلص الفريق."));
    return fill(el, bar(h("span", { class: "wb-code-title" }, `Files · ${(code.files ?? []).length}`), where), filesBody());
  }

  return { el, update };
}

async function learnStartView() {
  const known = learnerName.get();
  const [{ bugs, capUsd }, projectList, mine, progress] = await Promise.all([
    api("/api/learn/bugs"),
    api("/api/learn/projects"),
    known ? api(`/api/learn/lessons?learner=${encodeURIComponent(known)}`) : { lessons: [] },
    known ? api(`/api/learn/progress?learner=${encodeURIComponent(known)}`) : undefined,
  ]);
  const projects = projectList.projects ?? [];
  // A lesson from a point of a pull request's review (2026-11-28) arrives with its project, the pull request's branch and
  // the task filled in. The pull request's branch is not in the project's folder: it is offered for that project only.
  const asked = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const fromReview = projects.some((p) => p.name === asked.get("project")) && (asked.get("branch") ?? "").startsWith("devcrew/")
    ? { project: asked.get("project"), branch: asked.get("branch"), ticket: asked.get("ticket") ?? "" }
    : null;
  // A learner who has moved up starts at their level; they can still pick the other one.
  let level = progress?.level ?? "beginner";
  let bugId = bugs[0]?.id;
  let source = fromReview ? "project" : "practice";
  const status = h("div", { role: "status" });
  // Someone signed in with GitHub learns under their GitHub account (decision D19): their name is not typed.
  const me = await whoAmI();
  const name = h("input", { id: "learn-name", autocomplete: "name", maxlength: "60", value: me.kind === "person" ? me.login : learnerName.get(), placeholder: "مثلًا: سالم", disabled: me.kind === "person" });
  const sources = h("div", { class: "learn-options two" });
  const levels = h("div", { class: "learn-options" });
  const lessons = h("div", { class: "learn-options" });
  const project = h("select", { id: "learn-project" }, projects.map((p) => h("option", { value: p.name }, p.name)));
  const branch = h("select", { id: "learn-branch", dir: "ltr" });
  const ticket = h("textarea", { id: "learn-ticket", rows: "5", maxlength: "4000", dir: "auto", placeholder: "مثلًا: التسجيل مفتوح لفعالية خلصت. المفروض يتقفل بعد تاريخ الفعالية." });
  const drawBranches = () => fill(branch,
    fromReview && project.value === fromReview.project && h("option", { value: fromReview.branch }, `${fromReview.branch} (pull request)`),
    (projects.find((p) => p.name === project.value)?.branches ?? []).map((b) => h("option", { value: b }, b)));
  project.addEventListener("change", drawBranches);
  if (fromReview) {
    project.value = fromReview.project;
    ticket.value = fromReview.ticket;
  }
  drawBranches();
  const practicePart = h("div", { class: "field" }, h("span", { class: "label" }, "اختر الدرس"), lessons);
  const projectPart = h("div", { class: "learn-project-part" },
    projects.length === 0
      ? h("div", { class: "notice" }, "ما فيه مشاريع بعد. أضف مشروعك من صفحة ", h("a", { href: "#/projects" }, "Projects"), " أول، وبعدين ارجع هنا.")
      : [fromReview && h("div", { class: "notice" },
        "المهمة جاية من مراجعة pull request، وتقدر تعدّلها قبل ما تبدأ. الفرع هو فرع الـ pull request: الفريق يقراه من نسخة Your Agentors الخاصة، ومجلد مشروعك ما يتغيّر. وإذا وافقت، تعديلك يرجع للـ pull request نفسه كإصلاح له."),
      h("div", { class: "row learn-pick" },
        h("div", { class: "field" }, h("label", { for: "learn-project" }, "المشروع"), project),
        h("div", { class: "field" }, h("label", { for: "learn-branch" }, "الفرع"), branch)),
      h("div", { class: "field" }, h("label", { for: "learn-ticket" }, "المهمة، بكلامك"), ticket,
        h("span", { class: "small muted" }, "اكتب إيش يصير، لمين، ومتى. الفريق يكتب منها خطة تراجعها قبل ما يبدأ أي شغل، ولا شي ينكتب في مجلد مشروعك."))]);
  const cap = h("span", { class: "small muted" });
  const go = h("button", {
    type: "button",
    class: "btn primary big",
    onclick: async () => {
      go.disabled = true;
      fill(status, h("div", { class: "notice" }, source === "project" ? "الفريق يقرأ مشروعك ويكتب الخطة…" : "المعلّم يجهّز الدرس، والفريق يبدأ الشغل…"));
      try {
        learnerName.set(name.value.trim());
        const body = source === "project"
          ? { learner: name.value, level, project: project.value, branch: branch.value, ticket: ticket.value }
          : { learner: name.value, level, bugId };
        const lesson = await api("/api/learn/lessons", body);
        location.hash = `#/learn/${lesson.id}`;
      } catch (error) {
        go.disabled = false;
        fill(status, failure(error));
      }
    },
  }, "ابدأ الدرس");
  const drawChoices = () => {
    fill(sources, [["practice", "موقع المطعم للتدريب", "مشكلة جاهزة في موقع صغير"], ["project", "مشروعك", "مهمة حقيقية في مشروع من صفحة Projects"]].map(([key, title, sub]) =>
      h("button", { type: "button", class: `learn-option${source === key ? " picked" : ""}`, "aria-pressed": String(source === key), onclick: () => { source = key; drawChoices(); } },
        h("strong", {}, title), h("span", { class: "small muted" }, sub))));
    fill(levels, [["beginner", "أول مرة أشوف كود", "نشرح لك كل شي من الصفر"], ["junior", "أعرف الأساسيات", "نركّز على الشغل الاحترافي مع الذكاء الاصطناعي"]].map(([key, title, sub]) =>
      h("button", { type: "button", class: `learn-option${level === key ? " picked" : ""}`, "aria-pressed": String(level === key), onclick: () => { level = key; drawChoices(); } },
        h("strong", {}, title), h("span", { class: "small muted" }, sub))));
    fill(lessons, bugs.map((b) =>
      h("button", { type: "button", class: `learn-option${bugId === b.id ? " picked" : ""}`, "aria-pressed": String(bugId === b.id), onclick: () => { bugId = b.id; drawChoices(); } },
        h("strong", {}, b.title), h("span", { class: "small muted" }, `الصعوبة ${"●".repeat(b.difficulty)}${"○".repeat(3 - b.difficulty)}`))));
    practicePart.hidden = source !== "practice";
    projectPart.hidden = source !== "project";
    go.disabled = source === "project" && projects.length === 0;
    fill(cap, "حد الدرس ", usd(source === "project" ? projectList.capUsd : capUsd));
  };
  drawChoices();
  return [learnPage(
    h("div", { class: "page-head" }, h("h1", { class: "page-title" }, "تعلّم وأنت تشتغل")),
    h("p", { class: "learn-lede" }, "تشاهد فريق Your Agentors يصلّح مشكلة حقيقية، والمعلّم يشرح لك كل خطوة. تخمّن قبل ما ينكشف الحل، وتسوّي جزء بنفسك، وما توافق إلا وأنت فاهم. تقدر تتعلّم على موقع المطعم للتدريب، أو على مشروعك أنت."),
    h("section", { class: "sheet", "aria-label": "ابدأ درس" },
      h("div", { class: "field" }, h("label", { for: "learn-name" }, "اسمك"), name),
      h("div", { class: "field" }, h("span", { class: "label" }, "على إيش تتعلّم؟"), sources),
      h("div", { class: "field" }, h("span", { class: "label" }, "كم تعرف عن البرمجة؟"), levels),
      practicePart,
      projectPart,
      h("div", { class: "row" }, go, cap),
      status),
    mine.lessons.length > 0 && h("section", { class: "sheet", "aria-label": "دروسك" },
      h("h2", { class: "sheet-k" }, "دروسك"),
      h("ul", { class: "learn-list" }, mine.lessons.map((l) =>
        h("li", {}, h("a", { href: `#/learn/${l.id}` }, h("span", {}, l.bug.title), h("span", { class: "small muted" }, `${LEARN_STATES[l.state] ?? l.state} · ${when(l.startedAt)}`)))))),
  )];
}

/** One lesson's workbench: the top bar, the lesson (Arabic) and the code panel. Redrawn as the lesson moves. */
async function learnLessonView(id) {
  const here = location.hash;
  const body = h("div", { class: "learn-body" });
  const status = h("div", { role: "status" });
  const meta = h("div", { class: "wb-meta" });
  const crew = h("div", { class: "wb-crew-slot" });
  const code = workbenchCode(id);
  let lesson = await api(`/api/learn/lessons/${id}`);
  // The plan's open questions, answered on this page before its OK; and whether the "change the task" form is open.
  let planAnswers = [];
  let changing = false;

  async function send(kind, payload = {}) {
    try {
      lesson = await api(`/api/learn/lessons/${id}/${kind}`, payload);
      fill(status);
      draw();
      poll();
    } catch (error) {
      fill(status, failure(error));
    }
  }

  const choiceState = (question, answers) => (i) => {
    const last = answers.at(-1);
    if (question.correct !== undefined && i === question.correct) return "right";
    if (answers.some((a) => a.picked === i && !a.correct)) return "wrong";
    return last?.picked === i ? "picked" : "";
  };

  /** The task as the learner wrote it, and a form to write a new one (part C2). */
  function taskForm(title, button) {
    const text = h("textarea", { id: "learn-new-ticket", rows: "5", maxlength: "4000", dir: "auto" }, lesson.project?.ticket ?? "");
    const send_ = h("button", { type: "button", class: "btn primary", onclick: () => { send_.disabled = true; changing = false; send("change-task", { ticket: text.value }); } }, button);
    return h("section", { class: "sheet", "aria-label": title },
      h("h2", { class: "sheet-k" }, title),
      h("div", { class: "field" }, h("label", { for: "learn-new-ticket" }, "المهمة، بكلامك"), text,
        h("span", { class: "small muted" }, "اكتب إيش يصير، لمين، ومتى. الفريق يكتب منها خطة جديدة تراجعها.")),
      h("div", { class: "row" }, send_, lesson.state === "plan-to-check" && h("button", { type: "button", class: "btn", onclick: () => { changing = false; draw(); } }, "خلّها مثل ما هي")));
  }

  /** The plan, in simple words, to check before the crew starts (part C3). */
  function planSheet() {
    const p = lesson.projectPlan;
    if (planAnswers.length !== p.decisions.length) planAnswers = p.decisions.map(() => undefined);
    const answered = planAnswers.every((a) => a !== undefined);
    const list = (items, code = false) => h("ul", { class: `learn-plan-list${code ? " files" : ""}` }, items.map((item) => h("li", code ? { dir: "ltr" } : { dir: "auto" }, item)));
    return h("section", { class: "sheet learn-plan", "aria-label": "الخطة" },
      h("h2", { class: "sheet-k" }, "راجع الخطة قبل ما يبدأ الفريق"),
      h("blockquote", { class: "learn-ticket", dir: "auto" }, lesson.project.ticket),
      h("div", { class: "learn-plan-part" }, h("h3", {}, "الهدف"), h("p", { dir: "auto" }, p.goal)),
      h("div", { class: "learn-plan-part" }, h("h3", {}, "الملفات اللي يقدر الفريق يغيّرها"), list(p.files, true),
        h("p", { class: "small muted" }, "الملفات هذي ملوّنة بالذهبي في الكود جنبك. الفريق ما يقدر يلمس غيرها.")),
      p.checks.length > 0 && h("div", { class: "learn-plan-part" }, h("h3", {}, "كيف نعرف إنه خلص"), list(p.checks)),
      p.forYou.length > 0 && h("div", { class: "learn-plan-part" }, h("h3", {}, "تتأكد منه بنفسك"), list(p.forYou)),
      p.notes && h("div", { class: "learn-plan-part" }, h("h3", {}, "ملاحظات كاتب الخطة"), h("p", { dir: "auto" }, p.notes)),
      p.removed.length > 0 && h("div", { class: "learn-plan-part" }, h("h3", {}, "شلناه من الخطة"),
        h("ul", { class: "learn-plan-list" }, p.removed.map((r) => h("li", { dir: "auto" }, ltr(r.entry), ": ", r.reason)))),
      p.decisions.map((d, i) => h("div", { class: "learn-plan-part" },
        h("h3", { dir: "auto" }, d.question),
        learnOptions(d.options, (k) => { planAnswers[i] = d.options[k]; draw(); }, (k) => (planAnswers[i] === d.options[k] ? "picked" : "")))),
      h("p", { class: "small muted" }, "حد الدرس ", usd(lesson.capUsd), "، صرفنا منه ", usd(lesson.spentUsd), " على الخطة. ما يبدأ أي شغل قبل ما توافق."),
      h("div", { class: "row" },
        h("button", { type: "button", class: "btn primary big", disabled: !answered, onclick: () => send("plan-ok", { answers: planAnswers }) }, answered ? "موافق، ابدأ" : "جاوب الأسئلة فوق أول"),
        h("button", { type: "button", class: "btn", onclick: () => { changing = true; draw(); } }, "غيّر المهمة")));
  }

  function stepsBlock() {
    if (lesson.steps.length === 0) return false;
    return h("section", { class: "sheet", "aria-label": "شغل الفريق" },
      h("h2", { class: "sheet-k" }, "شغل الفريق"),
      h("ol", { class: "learn-steps" }, lesson.steps.map((s) => s.stage
        ? h("li", { class: "learn-stage" },
          h("strong", {}, stepWords(s.text)),
          s.explanation ? h("p", {}, s.explanation) : h("p", { class: "small muted" }, "المعلّم يكتب الشرح…"),
          s.moment && h("div", { class: "learn-moment" }, h("strong", {}, "لحظة تعلّم"), h("p", {}, s.moment.text)))
        : h("li", { class: "learn-line" }, stepWords(s.text)))));
  }

  /**
   * A finished lesson on the learner's own project can go to the Implement page as a proposal (2026-11-28). Approving
   * sent nothing; this is its own press. From there a draft pull request opens only after a typed yes.
   */
  function sendBlock() {
    if (lesson.proposal) {
      return h("div", { class: "learn-send sent" },
        h("div", { class: "learn-send-head" }, h("span", { class: "learn-send-stamp" }, "انبعث"), h("h3", {}, "التعديل صار في صفحة Implement")),
        h("p", {}, "هناك تقرأه كامل مع ملاحظات المراجعين، وتوافق على أي ملف برّا الخطة، وبعدها تقدر تفتح مسودة pull request لما تكتب ", ltr("yes"), ". ما ينرفع شي قبلها."),
        h("a", { class: "btn primary", href: `#/proposal/${encodeURIComponent(lesson.proposal.id)}` }, "افتحه في Implement"));
    }
    // The road to a pull request, in three steps: this press is the first, the other two are on the Implement page.
    const stop = (n, now, ...text) => h("li", { class: now ? "now" : "" }, h("span", { class: "learn-route-n", "aria-hidden": "true" }, n), h("span", {}, ...text));
    return h("div", { class: "learn-send" },
      h("h3", {}, "تبغى التعديل يوصل مشروعك؟"),
      h("p", {}, "ابعثه لصفحة Implement، ويصير اقتراح مثل أي اقتراح يسوّيه الفريق هناك. ", ltr(lesson.project.name),
        " ما يتغيّر فيه شي، وما يروح شي لـ GitHub إلا لما تفتح مسودة pull request من هناك وتكتب ", ltr("yes"), "."),
      h("ol", { class: "learn-route", "aria-label": "الطريق لمسودة pull request" },
        stop("١", true, "تبعثه"),
        stop("٢", false, "توافق على أي ملف برّا الخطة"),
        stop("٣", false, "تكتب ", ltr("yes"), " وتنفتح المسودة")),
      h("button", {
        type: "button",
        class: "btn primary",
        onclick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          await send("send");
          button.disabled = false;
        },
      }, "ابعثه لصفحة Implement"));
  }

  function lessonParts() {
    const parts = [];
    if (lesson.project && (lesson.state === "draft" || changing)) return [taskForm(lesson.state === "draft" ? "اكتب المهمة" : "غيّر المهمة", "اكتب الخطة")];
    if (lesson.state === "writing-plan") {
      return [h("section", { class: "sheet", "aria-label": "الخطة" },
        h("h2", { class: "sheet-k" }, "الفريق يكتب الخطة"),
        h("blockquote", { class: "learn-ticket", dir: "auto" }, lesson.project?.ticket ?? ""),
        h("p", {}, "كاتب الخطة يقرأ مشروعك ويكتب منها خطة: الهدف، الملفات اللي يقدر الفريق يغيّرها، وكيف نعرف إنه خلص. ما يتغيّر شي قبل ما توافق عليها."),
        h("div", { class: "bar", "aria-hidden": "true" }, h("i")))];
    }
    if (lesson.state === "plan-to-check") return [planSheet()];
    const g = lesson.guess;
    if (lesson.plan) parts.push(h("section", { class: "sheet" }, h("h2", { class: "sheet-k" }, "المهمة"), h("p", {}, lesson.plan)));
    if (g) {
      const guessed = lesson.guessAnswer !== undefined;
      parts.push(h("section", { class: "sheet learn-ask", "aria-label": "وقّف وتوقّع" },
        h("h2", { class: "sheet-k" }, "وقّف وتوقّع"),
        h("p", { class: "learn-q" }, g.question),
        learnOptions(g.options, guessed ? undefined : (i) => send("guess", { picked: i }), guessed ? (i) => (i === g.correct ? "right" : i === lesson.guessAnswer.picked ? "wrong" : "") : undefined),
        guessed && h("div", { class: `notice ${lesson.guessAnswer.correct ? "good-notice" : ""}` }, lesson.guessAnswer.correct ? "صح! " : "قريب، بس الجواب غير. ", g.why),
        !guessed && lesson.stepsWaiting > 0 && h("p", { class: "small muted" }, `الفريق بدأ الشغل (${lesson.stepsWaiting} خطوة). خطواته تظهر بعد ما تخمّن.`)));
    }
    parts.push(stepsBlock(), reviewBlock(lesson));
    if (lesson.exercise) {
      const e = lesson.exercise;
      const over = e.correct !== undefined;
      parts.push(h("section", { class: "sheet learn-ask", "aria-label": "دورك" },
        h("h2", { class: "sheet-k" }, "دورك: اختر السطر الناقص من الاختبار"),
        h("p", { class: "small muted" }, "الاختبار كامل في الكود جنبك، والسطر الناقص مظلّل."),
        h("pre", { class: "learn-code", dir: "ltr" }, e.code),
        learnOptions(e.options, over || lesson.state !== "your-turn" ? undefined : (i) => send("exercise", { picked: i }), choiceState(e, lesson.exerciseAnswers), true),
        lesson.exerciseAnswers.length > 0 && h("div", { class: `notice ${lesson.exerciseAnswers.at(-1).correct ? "good-notice" : ""}` },
          lesson.exerciseAnswers.at(-1).correct ? "ممتاز! هذا السطر يتأكد إن المشكلة ما ترجع." : over ? "هذا هو السطر الصحيح، مظلّل فوق." : "مو هذا. فكّر: إيش لازم تكون النتيجة الصحيحة؟ جرّب مرة ثانية.")));
    }
    if (lesson.understand) {
      const u = lesson.understand;
      const right = u.correct !== undefined;
      parts.push(h("section", { class: "sheet learn-ask", "aria-label": "سؤال الفهم" },
        h("h2", { class: "sheet-k" }, "قبل ما توافق: سؤال الفهم"),
        h("p", { class: "learn-q" }, u.question),
        learnOptions(u.options, right || lesson.state !== "checking" ? undefined : (i) => send("understand", { picked: i }), choiceState(u, lesson.understandAnswers)),
        lesson.again.map((text) => h("div", { class: "learn-moment" }, h("strong", {}, "المعلّم يشرح ثاني"), h("p", {}, text))),
        right && h("div", { class: "notice good-notice" }, "صح. ", u.why),
        lesson.state === "checking" && h("button", { type: "button", class: "btn primary big", disabled: !right, onclick: () => send("approve") },
          right ? "موافق على التعديل" : "جاوب صح عشان تقدر توافق")));
    }
    if (lesson.state === "done") {
      const p = lesson.progress;
      parts.push(h("section", { class: "sheet learn-done" },
        h("h2", {}, "تم! وافقت وأنت فاهم كل سطر."),
        lesson.skills.length > 0 && [h("h3", { class: "sheet-k" }, "مهارات أثبتّها في هذا الدرس"),
          h("ul", { class: "learn-skills" }, lesson.skills.map((s) => h("li", {}, s.skill)))],
        lesson.knownParts?.length > 0 && [h("h3", { class: "sheet-k" }, `أجزاء من ${lesson.project.name} صرت تعرفها`),
          h("ul", { class: "learn-skills parts" }, lesson.knownParts.map((k) => h("li", {}, ltr(k.folder), h("span", { class: "small muted" }, k.lessons === 1 ? " · درس واحد" : ` · ${k.lessons} دروس`))))],
        h("p", { class: "small muted" }, p.level === "junior"
          ? "مستواك الحين: مبرمج مبتدئ. الشرح بيركّز على «ليش» والشغل الاحترافي."
          : `مستواك: مبتدئ. ${p.toNext === 1 ? "درس واحد كمان" : `${p.toNext} دروس كمان`} تفهمها من أول أو ثاني محاولة، وتنتقل للمستوى الثاني.`),
        lesson.project && sendBlock(),
        h("a", { class: lesson.project && !lesson.proposal ? "btn" : "btn primary", href: "#/learn" }, "درس جديد")));
    }
    // A lesson that stopped or did not get ready says so first, above what it got done (part C9).
    if (lesson.state === "stopped" || lesson.state === "not-ready") parts.unshift(endingSheet(lesson));
    return parts;
  }

  function draw() {
    fill(body, lessonParts());
    const stopped = lesson.state === "stopped" || lesson.state === "not-ready";
    fill(meta,
      ltr(lesson.project ? `${lesson.project.name} · ${lesson.project.branch} · ${lesson.project.commit.slice(0, 7)}` : "practice · the restaurant"),
      h("span", { class: `wb-state${stopped ? " bad" : ""}` }, LEARN_STATES[lesson.state] ?? lesson.state),
      h("span", {}, usd(lesson.spentUsd), " من ", usd(lesson.capUsd)));
    fill(crew, crewStrip(lesson));
    code.update(lesson);
  }

  draw();
  // While the crew or the teacher works, the page asks again every two seconds; it stops when the lesson waits on the
  // learner, has ended, or the learner leaves.
  const waiting = () => !LEARN_FINAL.includes(lesson.state) &&
    (["writing-plan", "planned", "guessing", "watching"].includes(lesson.state) || lesson.steps.some((s) => s.stage && !s.explanation));
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    while (location.hash === here && waiting()) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (location.hash !== here) break;
      try {
        lesson = await api(`/api/learn/lessons/${id}`);
        draw();
      } catch {
        // A missed answer is tried again on the next round.
      }
    }
    polling = false;
  }
  poll();
  return [learnPage(
    h("div", { class: "wb-top" },
      h("div", { class: "wb-head" }, h("h1", { class: "page-title wb-title", dir: "auto" }, lesson.bug.title), meta),
      crew,
      h("a", { class: "btn", href: "#/learn" }, "الدروس")),
    status,
    h("div", { class: "wb" }, h("div", { class: "wb-lesson" }, body), code.el))];
}

/**
 * A page drawn as the old two columns (a side, then the main column) laid out the Ledger way, as the canvas pages
 * are (asked for by Abdulrahman, 2026-11-22): the side's first card (its title and words) on the desk as the page's
 * head, the main column as a sheet, and what else the side held in a narrow column beside it. Pages already laid
 * out as a Ledger page pass through as they are.
 */
function ledgerLayout(content) {
  const [side, main, ...more] = content;
  if (!side?.classList?.contains("side") || !main) return content;
  const [hero, ...rest] = [...side.children];
  const words = hero ? [...hero.children] : [];
  for (const el of words) if (el.classList.contains("display")) el.className = "page-title";
  side.classList.add("ledger-aside");
  side.replaceChildren(...rest);
  return [h("section", { class: "page" },
    h("div", { class: "page-head ledger-head" }, h("div", { class: "job-name" }, words)),
    h("div", { class: rest.length > 0 ? "ledger-cols" : "ledger-one" }, main, rest.length > 0 && side),
    more)];
}

async function route() {
  // A page's own choices (History's filters) ride after "?" and are not part of the route.
  const parts = location.hash.replace(/^#\/?/, "").split("?")[0].split("/").filter(Boolean);
  const [section = "review", id, sub, n] = parts;
  for (const link of document.querySelectorAll("[data-nav]")) {
    const on = link.dataset.nav === (section === "job" ? "" : section === "proposal" ? "implement" : section);
    if (on) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  // The header's button starts what this part of the screen is for: a change under Implement, a review elsewhere.
  const start = document.getElementById("start");
  if (start) {
    const implementing = section === "implement" || section === "proposal";
    start.textContent = tr(implementing ? "New change" : "New review");
    start.setAttribute("href", implementing ? "#/implement/new" : "#/review");
  }
  const here = location.hash;
  let content;
  try {
    if (section === "projects" && id && sub === "way") content = await wayView(decodeURIComponent(id));
    else if (section === "projects" && id) content = await projectView(decodeURIComponent(id));
    else if (section === "projects") content = await projectsView();
    else if (section === "ask") content = await askView();
    else if (section === "history") content = await historyView();
    else if (section === "settings") content = await settingsView();
    else if (section === "learn" && id) content = await learnLessonView(id);
    else if (section === "learn") content = await learnStartView();
    else if (section === "implement" && id === "plan" && sub) content = await planView(sub);
    else if (section === "implement" && id === "runs" && sub) content = await planRunView(sub);
    else if (section === "implement" && id === "new" && sub) content = await specJobView(sub);
    else if (section === "implement" && id === "new") content = await newChangeView();
    else if (section === "implement") content = await proposalsView();
    else if (section === "proposal" && id) content = await proposalView(decodeURIComponent(id));
    else if (section === "job" && id) content = await jobView(id);
    else if (section === "review" && id && sub === "done") content = await doneView(id);
    else if (section === "review" && id) content = await decideView(id, sub === "item" ? Number(n) : undefined);
    else content = await startView();
  } catch (error) {
    content = [h("section", { class: "main" }, h("h1", { class: "title" }, "Something went wrong."), failure(error))];
  }
  if (location.hash !== here) return; // the person moved on while this loaded
  fill(view, ...ledgerLayout(content));
  showAccount().then(refreshSpend);
}

// The header is written in HTML: its words in the page's language once, and the switch to the other language.
translateTree(document.querySelector("header.top"));
const langButton = document.getElementById("lang");
if (langButton) {
  langButton.textContent = LANG === "ar" ? "EN" : "عربي";
  // The button speaks the language it switches to, so a person who reads only that one can find it.
  langButton.lang = LANG === "ar" ? "en" : "ar";
  langButton.title = LANG === "ar" ? "Show the screen in English" : "اعرض الشاشة بالعربية";
  langButton.setAttribute("aria-label", langButton.title);
  langButton.addEventListener("click", switchLang);
}

window.addEventListener("hashchange", route);
route();

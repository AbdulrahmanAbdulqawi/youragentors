// The screen's icons and its bot (the Ledger look, designed with Abdulrahman on the canvas, 2026-11-22).
// Plain JavaScript, no build step. Each icon is drawn as SVG elements, never as HTML text, so it stays inside the
// page's policy (no image files, no inline styles). Loaded before app.js, which uses icon() and bot().
"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const svgEl = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) if (value !== undefined && value !== null) el.setAttribute(name, String(value));
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
};

// Still for anyone who asked their computer for less motion.
const lessMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let iconCount = 0;

// Ledger palette: bottle green ink, receipt paper, gold, amber, grey, red ink.
const G = "#1f3b36", P = "#fbfaf4", Y = "#f6d77a", A = "#8a5a14", N = "#5c636b", R = "#a3261a";
const circle = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
// A shape, and optionally how it moves: a turn, grow or shift around a pivot, or its line drawn in.
const sh = (d, fill, stroke, w, dash, move) => ({ d, fill: fill || "none", stroke: stroke || "none", w: w || 0, dash: dash || "none", move });
// Motions, each a soft ease in and out. Loops wait a little between beats so the page never feels busy.
const turn = (pivot, dur) => ({ type: "rotate", values: "0;360", pivot, dur, linear: true });
const sway = (pivot, deg, dur) => ({ type: "rotate", values: `0;${deg};${-deg};0`, pivot, dur });
const pulse = (pivot, k, dur) => ({ type: "scale", values: `1;${k};1;1`, keyTimes: "0;0.2;0.4;1", pivot, dur });
const bob = (dy, dur) => ({ type: "translate", values: `0 0;0 ${dy};0 0`, pivot: [0, 0], dur });
const flipX = (pivot, dur) => ({ type: "scale", values: "1 1;0.08 1;1 1;1 1", keyTimes: "0;0.15;0.3;1", pivot, dur });
const blink = (pivot, dur) => ({ type: "scale", values: "1 1;1 1;1 0.08;1 1", keyTimes: "0;0.85;0.9;1", pivot, dur });
const shut = (dur) => ({ type: "translate", values: "0 -3;0 -3;0 0;0 0", keyTimes: "0;0.4;0.5;1", pivot: [0, 0], dur });
const draw = (dur, loop, begin) => ({ draw: true, dur, loop, begin: begin || "0.3s" });
const seal = { type: "scale", values: "1.7;0.9;1", keyTimes: "0;0.6;1", pivot: [32, 40], dur: "0.5s", once: true, begin: "0.25s" };

// A shipping box with its lid, string and tag; the accent tells its state.
const box = (bodyFill, dashed, accent) => [
  sh("M10 25h44v29H10z", bodyFill, G, 3, dashed ? "5 3" : ""),
  sh("M7 16h50v10H7z", P, G, 3),
  sh("M32 16v38", "", G, 2, "3 3"),
  sh("M53 21l4 9", "", G, 2),
  sh("M52 30h10v7H52z", P, G, 2),
  ...accent,
];
// A round rubber stamp: border, dashed inner ring, one symbol. A square stamp for a house rule.
const stampOf = (symbol, fill) => [sh(circle(32, 32, 28), fill || P, G, 3), sh(circle(32, 32, 22), "", G, 1.5, "2.5 2.5"), ...symbol];
const tile = (symbol) => [sh("M6 6h52v52H6z", P, G, 3), sh("M12 12h40v40H12z", "", G, 1.5, "2.5 2.5"), ...symbol];

const STAMPS = {
  "pkg-ready": box("#dcefe6", false, [sh(circle(32, 40, 8), Y, G, 2.5, "", seal), sh("M28 40l3 3 6-6", "", G, 2.5, "", draw("0.5s", false, "0.6s"))]),
  "pkg-rebuild": box("#f6e6c4", false, [sh("M25.5 40a6.5 6.5 0 1 1 2.5 5.1", "", A, 3, "", turn([32, 40], "2.4s")), sh("M22.5 42.5l3.2 3.2 3.4-2.8", "", A, 3, "", turn([32, 40], "2.4s"))]),
  "pkg-yours": box("#ebe8dc", true, [sh(circle(32, 36, 4), N, N, 1, "", bob(-2, "1.8s")), sh("M24.5 50a7.5 7 0 0 1 15 0z", N, N, 1, "", bob(-2, "1.8s"))]),
  "pkg-failed": box("#fde8e4", false, [sh("M27 35l10 10M37 35l-10 10", "", R, 3)]),
  "crew-planner": stampOf([sh("M19 24l8.5-3 9 3 8.5-3v19l-8.5 3-9-3-8.5 3z", "", G, 2.5, "", pulse([32, 32], 1.08, "3.2s")), sh("M27.5 21v19M36.5 24v19", "", G, 2, "", pulse([32, 32], 1.08, "3.2s"))]),
  "crew-implementer": stampOf([sh("M32 17l8.5 13L32 47l-8.5-17z", Y, G, 2.5, "", sway([32, 46], 10, "1.6s")), sh("M32 30v11", "", G, 2, "", sway([32, 46], 10, "1.6s")), sh(circle(32, 29, 1.8), G, G, 1, "", sway([32, 46], 10, "1.6s"))]),
  "crew-correctness": stampOf([sh("M21 33l7.5 7.5L43 25", "", G, 4.5, "", draw("2.8s", true))]),
  "crew-security": stampOf([sh("M32 17l11.5 4.5v8.5c0 8.5-5 13.5-11.5 16.5-6.5-3-11.5-8-11.5-16.5v-8.5z", Y, G, 2.5, "", pulse([32, 32], 1.12, "2.4s"))]),
  "crew-tests": stampOf([sh("M23.5 39h17l3 5.5a1.6 1.6 0 0 1-1.4 2.5H21.9a1.6 1.6 0 0 1-1.4-2.5z", Y, "none", 0, "", sway([32, 43], 6, "1.8s")), sh("M28 17h8M29 17v10l-9 15.5a2.6 2.6 0 0 0 2.3 3.9h19.4a2.6 2.6 0 0 0 2.3-3.9L35 27V17", "", G, 2.5)]),
  "crew-runner": stampOf([sh(circle(32, 35, 11), "", G, 2.5), sh("M32 35v-7.5", "", G, 2.5, "", turn([32, 35], "3s")), sh("M32 35l4.5 3", "", G, 2.5), sh("M28.5 19.5h7M32 19.5v4.5", "", G, 2.5)]),
  "crew-you": stampOf([sh("M32 17l4.3 8.7 9.6 1.4-7 6.8 1.7 9.6-8.6-4.5-8.6 4.5 1.7-9.6-7-6.8 9.6-1.4z", G, G, 1.5, "", pulse([32, 32], 1.15, "2s"))], Y),
  "rule-suggest": tile([sh("M15 32s6.5-10 17-10 17 10 17 10-6.5 10-17 10-17-10-17-10z", "", G, 2.5, "", blink([32, 32], "4s")), sh(circle(32, 32, 5), Y, G, 2, "", blink([32, 32], "4s"))]),
  "rule-merge": tile([sh("M24 19v27M24 27c0 8 16 4 16 13v6", "", G, 2.5, "", draw("3s", true)), sh(circle(24, 19, 3), Y, G, 2), sh(circle(40, 46, 3), Y, G, 2, "", pulse([40, 46], 1.5, "3s"))]),
  "rule-sealed": tile([sh("M19 28h22v17H19z", P, G, 2.5), sh("M17 22h26v6H17z", P, G, 2.5), sh(circle(44, 44, 7), Y, G, 2, "", pulse([44, 44], 1.18, "2.6s")), sh("M40 40l8 8", "", R, 2.5, "", pulse([44, 44], 1.18, "2.6s"))]),
  "rule-capped": tile([sh(circle(32, 37, 10), Y, G, 2.5, "", flipX([32, 37], "3.4s")), sh(circle(32, 37, 5), "", G, 1.5, "", flipX([32, 37], "3.4s")), sh("M20 21h24", "", G, 3.5)]),
  "rule-secrets": tile([sh(circle(25, 31, 5.5), "", G, 2.5), sh("M30.5 31H45v5M41 31v4", "", G, 2.5), sh("M18 46L46 18", "", R, 3, "", draw("2.6s", true))]),
  "rule-readonly": tile([sh("M20 15h16l8 8v26H20z", P, G, 2.5), sh("M36 15v8h8", "", G, 2), sh("M27 35h11v9H27z", Y, G, 2), sh("M29.5 35v-3a3 3 0 0 1 6 0v3", "", G, 2, "", shut("2.4s"))]),
  "rule-saved": tile([sh("M18 16h24l6 6v26H18z", P, G, 2.5), sh("M24 16v10h14V16", "", G, 2), sh("M24 48V36h16v12", Y, G, 2, "", bob(-1.5, "2s"))]),
  // The project's way (W9): a square tile for each kind of rule, as drawn on the canvas, and a red stamp for Reject.
  "way-formatting": tile([sh("M18 20h28", "", G, 3), sh("M18 29h6v16h-6z", Y, G, 1.5), sh("M28 32h18", "", G, 3), sh("M28 42h13", "", G, 3)]),
  "way-naming": tile([sh("M15 24h21l11 8-11 8H15z", Y, G, 2.5), sh(circle(22, 32, 2.5), P, G, 2)]),
  "way-structure": tile([sh("M14 21h12l4 4h20v21H14z", P, G, 2.5), sh("M30 31h11v10H30z", Y, G, 2)]),
  "way-wiring": tile([sh("M24 30l15-7M24 34l15 7", "", G, 2.5), sh(circle(20, 32, 5), Y, G, 2), sh(circle(43, 22, 4), P, G, 2), sh(circle(43, 42, 4), P, G, 2)]),
  "way-errors": tile([sh("M16 32h12", "", G, 3), sh("M28 32l11-9M28 32l11 9", "", G, 3), sh(circle(43, 20, 4), Y, G, 2), sh("M40 41l6 6M46 41l-6 6", "", R, 2.5)]),
  "way-data": tile([sh("M20 22c0-4 24-4 24 0v20c0 4-24 4-24 0z", P, G, 2.5), sh("M20 22c0 4 24 4 24 0", "", G, 2), sh("M20 32c0 4 24 4 24 0", "", Y, 2.5)]),
  "way-tests": tile([sh("M23.5 39h17l3 5.5a1.6 1.6 0 0 1-1.4 2.5H21.9a1.6 1.6 0 0 1-1.4-2.5z", Y), sh("M28 17h8M29 17v10l-9 15.5a2.6 2.6 0 0 0 2.3 3.9h19.4a2.6 2.6 0 0 0 2.3-3.9L35 27V17", "", G, 2.5)]),
  "way-comments": tile([sh("M16 18h32v20H30l-8 7v-7h-6z", P, G, 2.5), sh("M22 25h20M22 31h13", "", G, 2)]),
  "way-language": tile([sh("M25 22l-8 10 8 10M39 22l8 10-8 10", "", G, 3), sh("M35 18l-6 28", "", Y, 3)]),
  "way-reject": stampOf([sh("M24 24l16 16M40 24L24 40", "", R, 4.5)]),
};

// Plain ink glyphs (no stamp border) for menus, lists and buttons: one ink colour, chosen for the ground they sit on.
const GLYPHS = {
  "station-projects": ["M8 16c8-4 15-4 24 0v34c-9-4-16-4-24 0z", "M32 16c9-4 16-4 24 0v34c-8-4-15-4-24 0z"],
  "station-implement": ["M12 52l4-13 25-25 9 9-25 25z", "M35 20l9 9"],
  "station-review": [circle(27, 27, 15), "M38 38l14 14"],
  "station-history": ["M16 8h32v48l-8-5-8 5-8-5-8 5z", "M24 22h16M24 32h16M24 42h9"],
  "station-settings": ["M8 20h48M8 44h48", { d: circle(22, 20, 6), paper: true }, { d: circle(42, 44, 6), paper: true }],
  "run-plan": ["M12 16h40M12 32h40M12 48h24", { d: circle(52, 48, 4), solid: true }],
  "run-spec": ["M16 8h22l10 10v38H16z", "M38 8v10h10", "M23 33l5 5 10-10"],
  "run-index": ["M14 12h28l8 8v32H14z", "M42 12v8h8", "M22 30h20M22 38h20M22 46h12"],
  "run-pick": ["M6 32h20", "M18 18c8 0 10 14 18 14h22", "M18 46c8 0 10-14 18-14", { d: circle(52, 32, 5), solid: true }],
  "ui-add": ["M32 12v40M12 32h40"],
  "ui-refresh": ["M50 32a18 18 0 1 1-5.3-12.7", "M50 10v12H38"],
  "ui-check": ["M12 34l13 13 27-28"],
  "ui-alert": ["M32 8l26 46H6z", "M32 26v12", "M32 46v0.5"],
  "ui-lock": ["M16 30h32v24H16z", "M22 30v-8a10 10 0 0 1 20 0v8"],
  // A bin, for Remove on a project's page (2026-12-06).
  "ui-remove": ["M10 17h44", "M25 17v-7h14v7", "M16 17l3 37h26l3-37", "M28 27v18M36 27v18"],
  // The project's way (W9): an arrow to whom a rule goes, and bars for a habit that was counted.
  "ui-arrow": ["M10 32h40", "M38 20l12 12-12 12"],
  "ui-bars": ["M14 52V38", "M26 52V24", "M38 52V32", "M50 52V14"],
};
// "current" takes the colour of the text around it (a menu link: muted, then light when it is the page you are on).
const INK = { ink: G, light: "#eef5f2", gold: Y, muted: "#a9c2bb", current: "currentColor" };

const ease = (n) => Array.from({ length: n }, () => "0.45 0 0.25 1").join(";");
const evenKeys = (n) => Array.from({ length: n }, (_, i) => (i / (n - 1)).toFixed(3)).join(";");

/** The rough-ink edge of a printed stamp: a little noise that moves the lines. Only at sizes where it shows. */
function inkFilter(id) {
  return svgEl("filter", { id, x: "-10%", y: "-10%", width: "120%", height: "120%" },
    svgEl("feTurbulence", { type: "fractalNoise", baseFrequency: "0.9", numOctaves: "2", seed: "5", result: "noise" }),
    svgEl("feDisplacementMap", { in: "SourceGraphic", in2: "noise", scale: "1.3" }));
}

/**
 * An icon by name. Options: size (px), tone for glyphs (ink, light, gold, muted), label (said by screen readers;
 * without one the icon is decoration beside its own words), motion: "hover" (one beat when pointed at or tapped, the
 * default), "live" (loops: only for what is happening right now) or "off"; stamp: false skips the one stamp-in, for
 * parts of a page drawn again while it polls.
 */
function icon(name, { size = 24, tone = "ink", label, motion = "hover", stamp = true } = {}) {
  const uid = `ya-icon-${++iconCount}`;
  const still = lessMotion.matches || motion === "off";
  const mode = still ? "off" : motion === "live" ? "live" : "hover";
  const hover = `${uid}.mouseenter;${uid}.click`;
  const shapes = GLYPHS[name]
    ? GLYPHS[name].map((part) => {
      const k = INK[tone] ?? G;
      const p = typeof part === "string" ? { d: part } : part;
      // A knob (Settings) is filled with the ground it sits on, so the line behind it is hidden: the header, or paper.
      return sh(p.d, p.paper ? (tone === "ink" || tone === "gold" ? P : "#1a332f") : p.solid ? k : "", k, 4.5);
    })
    : STAMPS[name] ?? STAMPS["crew-you"];
  const glyph = Boolean(GLYPHS[name]);
  const parts = shapes.map((s) => {
    const move = mode === "off" ? undefined : s.move;
    const m = move && !move.draw ? move : undefined;
    const d = move && move.draw ? move : undefined;
    // A once-only move (the ready seal) and a once-only line (its tick) belong to the stamp-in, in every mode.
    const intro = Boolean((m && m.once) || (d && !d.loop));
    const pivot = m ? m.pivot : [0, 0];
    const count = m ? m.values.split(";").length : 0;
    const path = svgEl("path", {
      d: s.d, fill: s.fill, stroke: s.stroke, "stroke-width": s.w,
      // A line being drawn is measured as 1 long, so its dash can sweep from hidden to whole.
      "stroke-dasharray": d ? "1 1" : s.dash === "none" ? undefined : s.dash,
      pathLength: d ? "1" : undefined,
      "stroke-dashoffset": d ? (intro || mode === "live" ? "1" : "0") : undefined,
    }, d && svgEl("animate", {
      attributeName: "stroke-dashoffset",
      values: intro || mode === "hover" ? "1;0" : "1;0;0;1",
      keyTimes: intro || mode === "hover" ? "0;1" : "0;0.35;0.85;1",
      dur: mode === "hover" && !intro ? "0.7s" : d.dur,
      begin: intro || mode === "live" ? d.begin : hover,
      repeatCount: intro || mode === "hover" ? "1" : "indefinite",
      fill: "freeze",
    }));
    if (!m) return path;
    return svgEl("g", { transform: `translate(${pivot[0]} ${pivot[1]})` },
      svgEl("g", {},
        svgEl("animateTransform", {
          attributeName: "transform", type: m.type, values: m.values, keyTimes: m.keyTimes || evenKeys(count),
          calcMode: m.linear ? "linear" : "spline", keySplines: m.linear ? undefined : ease(count - 1),
          dur: m.dur, begin: intro || mode === "live" ? (m.begin || "0.5s") : hover,
          repeatCount: intro || mode === "hover" ? "1" : "indefinite", fill: "freeze",
        }),
        svgEl("g", { transform: `translate(${-pivot[0]} ${-pivot[1]})` }, path)));
  });
  const rough = !glyph && size >= 32;
  const svg = svgEl("svg", {
    id: uid,
    class: `icon${glyph ? " glyph" : " stamp"}${stamp && !still ? " stamp-in" : ""}${mode === "live" ? " live" : ""}`,
    viewBox: "0 0 64 64", width: size, height: size,
    role: label ? "img" : undefined, "aria-label": label, "aria-hidden": label ? undefined : "true", focusable: "false",
  },
  rough && svgEl("defs", {}, inkFilter(`${uid}-ink`)),
  svgEl("g", { filter: rough ? `url(#${uid}-ink)` : undefined, "stroke-linecap": "round", "stroke-linejoin": "round" }, parts));
  if (label) svg.prepend(svgEl("title", {}, label));
  return svg;
}

// The bottle bot from the logo, in the poses of a job (drawn on the canvas, 2026-11-22; generated from it, not edited
// by hand): stand is calm, work is busy, cheer is done and ready, wave needs you, stopped did not finish.
// Each shape: d, fill, stroke, width, dash, its loop (m: type, values, keyTimes, dur, begin) and fade; still: its
// opacity when nothing moves.
const BOT_POSES = {"stand":{"shapes":[{"d":"M32 8V3.5","f":"none","s":"#1f3b36","w":2.2,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M29.6 3a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0 -4.8 0","f":"#f6d77a","s":"#1f3b36","w":1.4,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M26 8h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z","f":"#fbfaf4","s":"#1f3b36","w":2.4,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M26.1 15a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0","f":"#1f3b36","s":"#1f3b36","w":1,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"],"fade":["1;1;0;1","0;0.9;0.95;1","4.2s","0s"]},{"d":"M34.1 15a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0","f":"#1f3b36","s":"#1f3b36","w":1,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"],"fade":["1;1;0;1","0;0.9;0.95;1","4.2s","0s"]},{"d":"M29.5 19.5h5","f":"none","s":"#1f3b36","w":1.8,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M26.4 15h3.2M34.4 15h3.2","f":"none","s":"#1f3b36","w":1.8,"still":0,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"],"fade":["0;0;1;0","0;0.9;0.95;1","4.2s","0s"]},{"d":"M32 23v3","f":"none","s":"#1f3b36","w":2.4,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M27 46v9.5M37 46v9.5","f":"none","s":"#1f3b36","w":3.4},{"d":"M23.5 56.5h6.5M34 56.5h6.5","f":"none","s":"#1f3b36","w":3.6},{"d":"M24.5 26h15a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3V29a3 3 0 0 1 3-3z","f":"#1f3b36","s":"#1f3b36","w":2,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M28.8 33.5a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0 -6.4 0","f":"#f6d77a","s":"#f6d77a","w":1,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"],"fade":["1;0.55;1","0;0.5;1","3.2s","0s"]},{"d":"M27 40.5h10","f":"none","s":"#fbfaf4","w":1.8,"dash":"2 2.5","m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M21.5 29l-4 12M42.5 29l4 12","f":"none","s":"#1f3b36","w":3.2,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M14.5 42.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]},{"d":"M44.5 42.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["translate","0 0;0 -0.7;0 0","0;0.5;1","3.2s","0s"]}],"fig":null},"work":{"shapes":[{"d":"M32 8V3.5","f":"none","s":"#1f3b36","w":2.2},{"d":"M29.6 3a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0 -4.8 0","f":"#f6d77a","s":"#1f3b36","w":1.4,"fade":["1;0.25;1","0;0.5;1","0.8s","0s"]},{"d":"M26 8h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z","f":"#fbfaf4","s":"#1f3b36","w":2.4},{"d":"M26.1 16.5a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0","f":"#1f3b36","s":"#1f3b36","w":1,"m":["translate","0 0;1.2 0;1.2 0;-1.2 0;-1.2 0;0 0","0;0.15;0.45;0.6;0.9;1","4s","0s"]},{"d":"M34.1 16.5a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0","f":"#1f3b36","s":"#1f3b36","w":1,"m":["translate","0 0;1.2 0;1.2 0;-1.2 0;-1.2 0;0 0","0;0.15;0.45;0.6;0.9;1","4s","0s"]},{"d":"M30 20h4","f":"none","s":"#1f3b36","w":1.8},{"d":"M32 23v3","f":"none","s":"#1f3b36","w":2.4},{"d":"M27 46v9.5M37 46v9.5","f":"none","s":"#1f3b36","w":3.4},{"d":"M23.5 56.5h6.5M34 56.5h6.5","f":"none","s":"#1f3b36","w":3.6},{"d":"M24.5 26h15a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3V29a3 3 0 0 1 3-3z","f":"#1f3b36","s":"#1f3b36","w":2},{"d":"M28.8 33.5a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0 -6.4 0","f":"#f6d77a","s":"#f6d77a","w":1},{"d":"M27 40.5h10","f":"none","s":"#fbfaf4","w":1.8,"dash":"2 2.5"},{"d":"M21.5 29.5l-3 8.5 7 3M42.5 29.5l3 8.5-7 3","f":"none","s":"#1f3b36","w":3.2,"m":["translate","0 0;0 0.9;0 0","0;0.5;1","0.9s","0s"]},{"d":"M23 36h18v10l-2.25-1.5-2.25 1.5-2.25-1.5-2.25 1.5-2.25-1.5-2.25 1.5-2.25-1.5L23 46z","f":"#fbfaf4","s":"#1f3b36","w":2,"m":["translate","0 0;0 0.9;0 0","0;0.5;1","0.9s","0s"]},{"d":"M26.5 39.5h11M26.5 42.5h7","f":"none","s":"#1f3b36","w":1.4,"m":["translate","0 0;0 0.9;0 0","0;0.5;1","0.9s","0s"]},{"d":"M23 41a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["translate","0 0;0 0.9;0 0","0;0.5;1","0.9s","0s"]},{"d":"M36 41a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["translate","0 0;0 0.9;0 0","0;0.5;1","0.9s","0s"]}],"fig":null},"cheer":{"shapes":[{"d":"M32 8V3.5","f":"none","s":"#1f3b36","w":2.2},{"d":"M29.6 3a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0 -4.8 0","f":"#f6d77a","s":"#1f3b36","w":1.4},{"d":"M26 8h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z","f":"#fbfaf4","s":"#1f3b36","w":2.4},{"d":"M26.5 15.5q1.5-2.2 3 0M34.5 15.5q1.5-2.2 3 0","f":"none","s":"#1f3b36","w":1.8},{"d":"M28.5 18.5q3.5 3 7 0","f":"none","s":"#1f3b36","w":1.8},{"d":"M32 23v3","f":"none","s":"#1f3b36","w":2.4},{"d":"M27 46v9.5M37 46v9.5","f":"none","s":"#1f3b36","w":3.4},{"d":"M23.5 56.5h6.5M34 56.5h6.5","f":"none","s":"#1f3b36","w":3.6},{"d":"M24.5 26h15a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3V29a3 3 0 0 1 3-3z","f":"#1f3b36","s":"#1f3b36","w":2},{"d":"M28.8 33.5a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0 -6.4 0","f":"#f6d77a","s":"#f6d77a","w":1},{"d":"M27 40.5h10","f":"none","s":"#fbfaf4","w":1.8,"dash":"2 2.5"},{"d":"M21.5 29l-6-10","f":"none","s":"#1f3b36","w":3.2,"m":["rotate","0 21.5 29;9 21.5 29;0 21.5 29;0 21.5 29","0;0.3;0.6;1","1.1s","0s"]},{"d":"M12.5 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["rotate","0 21.5 29;9 21.5 29;0 21.5 29;0 21.5 29","0;0.3;0.6;1","1.1s","0s"]},{"d":"M42.5 29l6-10","f":"none","s":"#1f3b36","w":3.2,"m":["rotate","0 42.5 29;-9 42.5 29;0 42.5 29;0 42.5 29","0;0.3;0.6;1","1.1s","0s"]},{"d":"M46.5 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["rotate","0 42.5 29;-9 42.5 29;0 42.5 29;0 42.5 29","0;0.3;0.6;1","1.1s","0s"]},{"d":"M9 8l1.6 2.4L9 12.8 7.4 10.4z","f":"#f6d77a","s":"#1f3b36","w":0.8,"fade":["0.15;1;0.15","0;0.5;1","1.1s","0s"]},{"d":"M55 6l1.6 2.4L55 10.8 53.4 8.4z","f":"#f6d77a","s":"#1f3b36","w":0.8,"fade":["0.15;1;0.15","0;0.5;1","1.1s","0.35s"]},{"d":"M57 24l1.2 1.8L57 27.6 55.8 25.8z","f":"#f6d77a","s":"#1f3b36","w":0.8,"fade":["0.15;1;0.15","0;0.5;1","1.1s","0.7s"]}],"fig":["0 0;0 -3.2;0 0;0 0","0;0.3;0.6;1","1.1s"]},"wave":{"shapes":[{"d":"M32 8V3.5","f":"none","s":"#1f3b36","w":2.2},{"d":"M29.6 3a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0 -4.8 0","f":"#f6d77a","s":"#1f3b36","w":1.4,"fade":["1;0.35;1","0;0.5;1","1.2s","0s"]},{"d":"M26 8h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z","f":"#fbfaf4","s":"#1f3b36","w":2.4},{"d":"M26.5 15.5q1.5-2.2 3 0M34.5 15.5q1.5-2.2 3 0","f":"none","s":"#1f3b36","w":1.8},{"d":"M28.5 18.5q3.5 3 7 0","f":"none","s":"#1f3b36","w":1.8},{"d":"M32 23v3","f":"none","s":"#1f3b36","w":2.4},{"d":"M27 46v9.5M37 46v9.5","f":"none","s":"#1f3b36","w":3.4},{"d":"M23.5 56.5h6.5M34 56.5h6.5","f":"none","s":"#1f3b36","w":3.6},{"d":"M24.5 26h15a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3V29a3 3 0 0 1 3-3z","f":"#1f3b36","s":"#1f3b36","w":2},{"d":"M28.8 33.5a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0 -6.4 0","f":"#f6d77a","s":"#f6d77a","w":1},{"d":"M27 40.5h10","f":"none","s":"#fbfaf4","w":1.8,"dash":"2 2.5"},{"d":"M21.5 29l-4 12","f":"none","s":"#1f3b36","w":3.2},{"d":"M14.5 42.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8},{"d":"M42.5 29l7-9.5","f":"none","s":"#1f3b36","w":3.2,"m":["rotate","0 42.5 29;-14 42.5 29;5 42.5 29;-14 42.5 29;0 42.5 29;0 42.5 29","0;0.15;0.3;0.45;0.6;1","2.4s","0s"]},{"d":"M48 18.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8,"m":["rotate","0 42.5 29;-14 42.5 29;5 42.5 29;-14 42.5 29;0 42.5 29;0 42.5 29","0;0.15;0.3;0.45;0.6;1","2.4s","0s"]},{"d":"M54.5 12q2 2.5 0 5M57.5 10.5q3.5 4 0 8","f":"none","s":"#1f3b36","w":1.6,"m":["rotate","0 42.5 29;-14 42.5 29;5 42.5 29;-14 42.5 29;0 42.5 29;0 42.5 29","0;0.15;0.3;0.45;0.6;1","2.4s","0s"],"fade":["0;1;1;1;0;0","0;0.15;0.3;0.45;0.6;1","2.4s","0s"]}],"fig":null},"stopped":{"shapes":[{"d":"M32 8V3.5","f":"none","s":"#1f3b36","w":2.2},{"d":"M29.6 3a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0 -4.8 0","f":"#f6d77a","s":"#1f3b36","w":1.4},{"d":"M26 8h12a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z","f":"#fbfaf4","s":"#1f3b36","w":2.4},{"d":"M26.6 13.6l2.8 2.8M29.4 13.6l-2.8 2.8M34.6 13.6l2.8 2.8M37.4 13.6l-2.8 2.8","f":"none","s":"#1f3b36","w":1.7},{"d":"M28.5 20q1.2-1.4 2.4 0t2.4 0t2.4 0","f":"none","s":"#1f3b36","w":1.6},{"d":"M32 23v3","f":"none","s":"#1f3b36","w":2.4},{"d":"M27 46v9.5M37 46v9.5","f":"none","s":"#1f3b36","w":3.4},{"d":"M23.5 56.5h6.5M34 56.5h6.5","f":"none","s":"#1f3b36","w":3.6},{"d":"M24.5 26h15a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3V29a3 3 0 0 1 3-3z","f":"#1f3b36","s":"#1f3b36","w":2},{"d":"M28.8 33.5a3.2 3.2 0 1 0 6.4 0a3.2 3.2 0 1 0 -6.4 0","f":"#f6d77a","s":"#f6d77a","w":1},{"d":"M27 40.5h10","f":"none","s":"#fbfaf4","w":1.8,"dash":"2 2.5"},{"d":"M21.5 29l-1.5 13M42.5 29l1.5 13","f":"none","s":"#1f3b36","w":3.2},{"d":"M17.5 43.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8},{"d":"M41.5 43.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0","f":"#fbfaf4","s":"#1f3b36","w":1.8}],"fig":null}};

/**
 * The bot in a pose. Only a pose that is happening now should be live; else it stands still (motion off).
 * halo: a paper outline behind every line, like a sticker, for the bot on the dark green desk (as in the logo).
 */
function bot(pose, { size = 96, label, live = true, halo = false } = {}) {
  const uid = `ya-bot-${++iconCount}`;
  const still = lessMotion.matches || !live;
  const { shapes: own, fig } = BOT_POSES[pose] ?? BOT_POSES.stand;
  const shapes = halo
    ? [...own.map((s) => ({ ...s, f: P, s: P, w: s.w + 3.2, dash: undefined })), ...own]
    : own;
  const splines = (values) => ease(values.split(";").length - 1);
  const parts = shapes.map((s) => {
    const path = svgEl("path", {
      d: s.d, fill: s.f, stroke: s.s, "stroke-width": s.w, "stroke-dasharray": s.dash,
      opacity: still && s.still !== undefined ? s.still : undefined,
    }, !still && s.fade && svgEl("animate", {
      attributeName: "opacity", values: s.fade[0], keyTimes: s.fade[1], calcMode: "spline", keySplines: splines(s.fade[0]),
      dur: s.fade[2], begin: s.fade[3], repeatCount: "indefinite",
    }));
    if (still || !s.m) return path;
    return svgEl("g", {}, svgEl("animateTransform", {
      attributeName: "transform", type: s.m[0], values: s.m[1], keyTimes: s.m[2], calcMode: "spline", keySplines: splines(s.m[1]),
      dur: s.m[3], begin: s.m[4], repeatCount: "indefinite",
    }), path);
  });
  const body = svgEl("g", {}, !still && fig && svgEl("animateTransform", {
    attributeName: "transform", type: "translate", values: fig[0], keyTimes: fig[1], calcMode: "spline", keySplines: splines(fig[0]),
    dur: fig[2], repeatCount: "indefinite",
  }), parts);
  const svg = svgEl("svg", {
    id: uid, class: "bot-figure", viewBox: "0 0 64 64", width: size, height: size, overflow: "visible",
    role: label ? "img" : undefined, "aria-label": label, "aria-hidden": label ? undefined : "true", focusable: "false",
  },
  svgEl("defs", {}, inkFilter(`${uid}-ink`)),
  svgEl("g", { filter: `url(#${uid}-ink)`, "stroke-linecap": "round", "stroke-linejoin": "round" }, body));
  if (label) svg.prepend(svgEl("title", {}, label));
  return svg;
}

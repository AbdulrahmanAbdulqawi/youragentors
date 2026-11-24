// youragentors.com: draws the homepage's bot and stamps with the screen's own drawings (web/icons.js, copied in by
// site/Dockerfile). Each placeholder says what to draw: data-icon or data-bot, and its size.
// Talks to no server.
"use strict";

// The screen used to live on this address. An old link to one of its pages (youragentors.com/#/...) goes on to
// the screen's own address, app.youragentors.com.
if (location.hash.startsWith("#/")) location.replace(`https://app.youragentors.com/${location.hash}`);

for (const el of document.querySelectorAll("[data-icon]")) {
  el.append(icon(el.dataset.icon, { size: Number(el.dataset.size) || 64 }));
}
for (const el of document.querySelectorAll("[data-bot]")) {
  el.append(bot(el.dataset.bot, {
    size: Number(el.dataset.size) || 96,
    live: el.dataset.live !== "false",
    halo: el.dataset.halo === "true",
  }));
}

// The sign-in page: sends the password as JSON to /api/sign-in (src/web.ts). The server answers with a
// session cookie, and the same address then opens the screen itself.
"use strict";

// The bot beside the name, standing still (icons.js, loaded first), with its paper outline so it shows on the dark
// card too.
document.getElementById("word-bot").append(bot("stand", { size: 32, live: false, halo: true }));

// The page is written in English; in Arabic its words are shown in Arabic (i18n.js, loaded first).
translateTree(document.body);
document.title = tr("Sign in · Your Agentors");

const form = document.getElementById("sign-in");
const input = document.getElementById("password");
const problem = document.getElementById("problem");
const button = form.querySelector("button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (input.value === "") {
    input.focus();
    return;
  }
  problem.hidden = true;
  button.disabled = true;
  try {
    const response = await fetch("/api/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: input.value }),
    });
    if (response.ok) {
      // The same address, now signed in: the screen. Keeps a #/page the person came for.
      location.reload();
      return;
    }
    const data = await response.json().catch(() => ({}));
    problem.textContent = trServer(data.error ?? t("The server answered {0}.", response.status));
  } catch {
    problem.textContent = tr("The server did not answer. Check the connection and try again.");
  }
  problem.hidden = false;
  button.disabled = false;
  input.select();
});

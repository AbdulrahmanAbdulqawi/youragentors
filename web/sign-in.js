// The sign-in page: sends the password as JSON to /api/sign-in (src/web.ts). The server answers with a
// session cookie, and the same address then opens the screen itself. When the screen has sign in with GitHub
// (decision D19), its button is shown first; a sign-in with GitHub that stopped comes back here with a short word for
// why (#signin=…), said in plain words.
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

// Why a sign-in with GitHub stopped, from the short word the server sent back, in the page's language.
const WHY = {
  cancelled: tr("You did not finish signing in with GitHub. Try again when you are ready."),
  expired: tr("That sign-in took too long or was already used. Try again."),
  busy: tr("Many people are signing in right now. Try again in a few minutes."),
  failed: tr("Signing in with GitHub did not work. Try again in a minute."),
  blocked: tr("This GitHub account cannot sign in here."),
};
const reason = /^#signin=([a-z]+)$/.exec(location.hash)?.[1];
if (reason && WHY[reason]) {
  const why = document.getElementById("why");
  why.textContent = WHY[reason];
  why.hidden = false;
  // Said once: a reload shows the page as it is.
  history.replaceState(null, "", location.pathname);
}

// The GitHub button, only when the screen has sign in with GitHub set up.
fetch("/auth/github/available")
  .then((response) => (response.ok ? response.json() : { on: false }))
  .then((answer) => {
    if (answer.on === true) document.getElementById("github-way").hidden = false;
  })
  .catch(() => {});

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

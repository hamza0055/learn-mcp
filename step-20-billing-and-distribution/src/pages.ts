// The two web pages a person sees while connecting Claude or ChatGPT.
// Better Auth has no built-in screens, so we serve tiny HTML pages ourselves.
//
// How the flow reaches them:
//   Claude -> /api/auth/oauth2/authorize -> (not signed in) -> /sign-in?<signed query>
//   /sign-in posts email + password to Better Auth, WITH the signed query
//   -> Better Auth continues the OAuth flow -> /consent?<signed query>
//   /consent posts "allow" -> Better Auth redirects back to Claude with a code.
//
// The "signed query" is the original authorize request, signed by Better Auth
// with our secret (the `sig` parameter), so nobody can tamper with it on the
// way. The pages only pass it back; they never trust or edit it.

// Shared script: rebuild the signed query from this page's URL, the same way
// Better Auth's own browser client does, and POST JSON to an auth endpoint.
const SHARED_SCRIPT = `
function signedQuery() {
  const params = new URLSearchParams(location.search);
  const names = new Set(params.getAll("ba_param"));
  if (!params.has("sig") || names.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || ("HTTP " + res.status));
  return data;
}
function go(data) {
  const url = data.url || data.redirect_uri || data.redirectURI;
  if (url) { location.href = url; return true; }
  return false;
}
function showError(e) {
  const box = document.getElementById("error");
  box.textContent = e.message || String(e);
  box.hidden = false;
}
`;

const STYLE = `
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --text:#1d2330; --muted:#5b6475; --accent:#2457d6; --border:#d9dde5; --danger:#b42318; }
  @media (prefers-color-scheme: dark) { :root { --bg:#12151b; --card:#1b1f27; --text:#e7eaf0; --muted:#9aa3b5; --accent:#7aa2ff; --border:#2c3240; --danger:#ff8a80; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text); font:16px/1.5 system-ui, sans-serif; padding:16px; }
  main { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:24px; }
  h1 { font-size:1.3rem; margin:0 0 4px; }
  p { color:var(--muted); margin:0 0 16px; }
  label { display:block; font-size:.9rem; margin:12px 0 4px; }
  input { width:100%; padding:10px; border:1px solid var(--border); border-radius:8px; background:transparent; color:inherit; font:inherit; }
  button { width:100%; margin-top:16px; padding:10px; border:0; border-radius:8px; background:var(--accent); color:#fff; font:inherit; cursor:pointer; }
  button.secondary { background:transparent; color:var(--accent); border:1px solid var(--border); }
  #error { color:var(--danger); margin-top:12px; }
  .switch { margin-top:16px; text-align:center; font-size:.9rem; }
  .switch a { color:var(--accent); cursor:pointer; }
  ul { padding-left:20px; color:var(--muted); }
`;

function page(title: string, body: string, script: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>${body}</main>
<script>${SHARED_SCRIPT}${script}</script>
</body>
</html>`;
}

const SIGN_IN_HTML = page(
  "Sign in · Stockroom",
  `
  <h1 id="title">Sign in to Stockroom</h1>
  <p id="subtitle">Sign in to connect your company's sales data to your AI assistant.</p>
  <form id="form">
    <div id="name-row" hidden>
      <label for="name">Your name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100">
    </div>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password (at least 8 characters)</label>
    <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <div id="error" role="alert" hidden></div>
  <div class="switch"><a id="toggle">New here? Create an account</a></div>
  `,
  `
  let signUp = false;
  document.getElementById("toggle").onclick = () => {
    signUp = !signUp;
    document.getElementById("name-row").hidden = !signUp;
    document.getElementById("name").required = signUp;
    document.getElementById("title").textContent = signUp ? "Create your account" : "Sign in to Stockroom";
    document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
    document.getElementById("toggle").textContent = signUp ? "Already have an account? Sign in" : "New here? Create an account";
  };
  document.getElementById("form").onsubmit = async (event) => {
    event.preventDefault();
    document.getElementById("error").hidden = true;
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    try {
      const data = signUp
        ? await post("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
        : await post("/sign-in/email", { email, password });
      if (!go(data)) showError(new Error("Signed in, but there is no app waiting. Start the connection again from Claude or ChatGPT."));
    } catch (e) { showError(e); }
  };
  `,
);

const CONSENT_HTML = page(
  "Allow access · Stockroom",
  `
  <h1>Allow access?</h1>
  <p><strong id="client">An app</strong> wants to use your company's Stockroom sales data on your behalf.</p>
  <p>After you answer, you go back to <strong id="return-to">the app</strong>. Only allow it if that is the app you are connecting.</p>
  <ul>
    <li>Read your company's orders and sales, and create orders</li>
    <li>See your name and email</li>
    <li>Stay connected until you remove it</li>
  </ul>
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
  <div class="switch">Signed in as <strong id="who">you</strong>. <a id="switch-account">Use a different account</a></div>
  <div id="error" role="alert" hidden></div>
  `,
  `
  // Show the app's name. It comes from the app itself, so treat it as plain
  // text (textContent, never innerHTML). Any app can register with any name
  // (even "Claude"), so we ALSO show the site it returns to, taken from the
  // signed redirect_uri: that part cannot be faked.
  const params = new URLSearchParams(location.search);
  try {
    document.getElementById("return-to").textContent = new URL(params.get("redirect_uri")).host;
  } catch (e) {}
  const clientId = params.get("client_id");
  if (clientId) {
    fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => { if (c && c.client_name) document.getElementById("client").textContent = c.client_name; })
      .catch(() => {});
  }
  async function answer(accept) {
    try { if (!go(await post("/oauth2/consent", { accept }))) showError(new Error("No app is waiting.")); }
    catch (e) { showError(e); }
  }
  document.getElementById("allow").onclick = () => answer(true);
  document.getElementById("deny").onclick = () => answer(false);
  // Show WHICH account is about to be connected (the browser may still be
  // signed in from an earlier connection), and let the person switch:
  // sign out, then go back to the sign-in page with the same signed query,
  // so the same connection carries on with the other account.
  fetch("/api/auth/get-session", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => { if (s && s.user && s.user.email) document.getElementById("who").textContent = s.user.email; })
    .catch(() => {});
  document.getElementById("switch-account").onclick = async () => {
    try {
      await fetch("/api/auth/sign-out", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
      location.href = "/sign-in" + location.search;
    } catch (e) { showError(e); }
  };
  `,
);

function html(body: string) {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Don't let other sites put this page in a frame (clickjacking).
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
      "cache-control": "no-store",
    },
  });
}

export const signInPage = () => html(SIGN_IN_HTML);
export const consentPage = () => html(CONSENT_HTML);

// ---------------------------------------------------------------------------
// /choose-company: shown while connecting, ONLY to people in two or more
// companies (postLogin.shouldRedirect in src/auth.ts decides). The person
// picks the company this connection will work in; that choice goes into the
// token and can't be changed by any tool. To work in another company, they
// reconnect and pick again.
//
// Why it can't loop: after the pick we call /oauth2/continue with
// postLogin: true. Better Auth then asks shouldRedirect again with
// isContinuation: true, and we answer "no", so the flow moves on to consent.
// (Answering "yes" there sends the browser straight back here, forever: the
// bug the README warns about.)
// ---------------------------------------------------------------------------
const CHOOSE_HTML = page(
  "Choose a company · Stockroom",
  `
  <h1>Which company?</h1>
  <p>You belong to more than one company. This connection will work in the one you choose. To use another company later, reconnect the app and choose again.</p>
  <form id="form">
    <div id="list"><p>Loading your companies…</p></div>
    <button id="submit" type="submit" disabled>Continue</button>
  </form>
  <div id="error" role="alert" hidden></div>
  `,
  `
  const list = document.getElementById("list");
  // Our own list (src/index.ts): each company with YOUR role in it and how
  // many people it has, so two companies with the same name can be told apart.
  fetch("/choose-company/options", { credentials: "same-origin" })
    .then((r) => { if (!r.ok) throw new Error("Please sign in again (HTTP " + r.status + ")."); return r.json(); })
    .then((orgs) => {
      list.textContent = "";
      orgs.forEach((o) => {
        const label = document.createElement("label");
        label.style.display = "flex"; label.style.gap = "8px"; label.style.alignItems = "center";
        const input = document.createElement("input");
        input.type = "radio"; input.name = "org"; input.value = o.id; input.style.width = "auto";
        input.onchange = () => { document.getElementById("submit").disabled = false; };
        const span = document.createElement("span");
        // Company names are user text: textContent, never innerHTML.
        span.textContent = o.name + "  (you are " + o.role + ", " + o.members + (o.members === 1 ? " person" : " people") + ", id ..." + o.id.slice(-4) + ")";
        label.append(input, span);
        list.append(label);
      });
    })
    .catch(showError);
  document.getElementById("form").onsubmit = async (event) => {
    event.preventDefault();
    const picked = document.querySelector('input[name="org"]:checked');
    if (!picked) return;
    try {
      // 1. Make it the session's active company (Better Auth checks that
      //    you really are a member of it).
      await post("/organization/set-active", { organizationId: picked.value });
      // 2. Resume the connection flow (signed query is added by post()).
      const data = await post("/oauth2/continue", { postLogin: true });
      if (!go(data)) showError(new Error("No app is waiting. Start the connection again from Claude or ChatGPT."));
    } catch (e) { showError(e); }
  };
  `,
);

// ---------------------------------------------------------------------------
// /invite?id=...: accept an invitation to a company. The person signs in
// (or creates an account) with the invited email, then presses Accept.
// Better Auth's own accept endpoint checks that the signed-in email equals
// the invitation's email. See TENANCY.md section 6 for the limit: we send no
// email, so the long random invitation id is what proves the link was given
// to this person.
// ---------------------------------------------------------------------------
const INVITE_HTML = page(
  "Join a company · Stockroom",
  `
  <h1>Join a company on Stockroom</h1>
  <p id="intro">Sign in, or create an account, with the email address the invitation was sent to.</p>
  <form id="form">
    <div id="name-row" hidden>
      <label for="name">Your name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100">
    </div>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password (at least 8 characters)</label>
    <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
    <button id="submit" type="submit">Sign in and accept</button>
  </form>
  <div class="switch"><a id="toggle">New here? Create an account</a></div>
  <div id="error" role="alert" hidden></div>
  <p id="done" hidden></p>
  `,
  `
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  let signUp = false;
  document.getElementById("toggle").onclick = () => {
    signUp = !signUp;
    document.getElementById("name-row").hidden = !signUp;
    document.getElementById("name").required = signUp;
    document.getElementById("toggle").textContent = signUp ? "Already have an account? Sign in" : "New here? Create an account";
    document.getElementById("submit").textContent = signUp ? "Create account and accept" : "Sign in and accept";
  };
  document.getElementById("form").onsubmit = async (event) => {
    event.preventDefault();
    document.getElementById("error").hidden = true;
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    try {
      if (!invitationId) throw new Error("This link has no invitation id. Ask your admin for the full link.");
      if (signUp) await post("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password });
      else await post("/sign-in/email", { email, password });
      await post("/organization/accept-invitation", { invitationId });
      document.getElementById("form").hidden = true;
      document.querySelector(".switch").hidden = true;
      const done = document.getElementById("done");
      done.textContent = "You joined the company. Now connect (or reconnect) Stockroom in Claude or ChatGPT and choose this company when asked.";
      done.hidden = false;
    } catch (e) { showError(e); }
  };
  `,
);

export const chooseCompanyPage = () => html(CHOOSE_HTML);
export const invitePage = () => html(INVITE_HTML);

// Step 20: where Stripe Checkout sends the user back. Plain pages with NO
// company data and no payment state: the plan changes only when Stripe's
// webhook arrives, so this page never says "you are upgraded".
export function billingDonePage(kind: "done" | "cancelled"): Response {
  const title = kind === "done" ? "Payment received by Stripe" : "Checkout cancelled";
  const text =
    kind === "done"
      ? "Thank you. Stripe will confirm the payment to Stockroom in a few seconds. Go back to the chat and ask for your plan (get_my_plan) to see it."
      : "Nothing was charged and your plan has not changed. You can close this page and go back to the chat.";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stockroom: ${title}</title><style>${STYLE}</style></head><body><main><h1>${title}</h1><p>${text}</p><p>This is a test-mode payment: no real money moved.</p></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

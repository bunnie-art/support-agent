// One-time OAuth helper for PERSONAL Gmail accounts.
//
// Opens Google's consent screen, catches the redirect on a local loopback
// server, exchanges the code for a refresh token, and appends it to .env.
// Workspace accounts do not need this - they use a service account instead.
//
// Requests gmail.readonly ONLY. The staged rollout (DEPLOYMENT.md) means this
// credential must be incapable of sending, not merely unused for sending. To
// move to draft or send mode later you re-run this with a wider scope, which is
// a deliberate, visible act rather than a config flag flip.
//
// Run: node scripts/get-refresh-token.mjs

import "dotenv/config";
import { createServer } from "node:http";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";

const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const PORT = 5411; // arbitrary, must match the redirect URI we register below
const REDIRECT = `http://localhost:${PORT}/callback`;

const clientId = process.env.GMAIL_CLIENT_ID;
const clientSecret = process.env.GMAIL_CLIENT_SECRET;

if (!clientId || !clientSecret) {
  console.error("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET missing from .env.");
  console.error("Run scripts/setup-gmail.sh first, or add them by hand.");
  process.exit(1);
}

let google;
try {
  ({ google } = await import("googleapis"));
} catch {
  console.error("googleapis is not installed. Run: npm install googleapis");
  process.exit(1);
}

const oauth2 = new google.auth.OAuth2(clientId, clientSecret, REDIRECT);

// `prompt: "consent"` forces Google to return a refresh_token. Without it, a
// second authorisation of the same app returns only an access token, and the
// script appears to work while storing nothing usable - a confusing failure
// worth forcing away rather than documenting.
const authUrl = oauth2.generateAuthUrl({
  access_type: "offline",
  prompt: "consent",
  scope: SCOPES,
});

function openBrowser(url) {
  const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" }).unref(); } catch { /* manual fallback below */ }
}

console.log("\nAuthorising READ-ONLY access to Gmail.\n");
console.log("If the browser does not open, visit this URL yourself:\n");
console.log(authUrl + "\n");
console.log('Google will warn the app is unverified. That is expected for your own');
console.log('app in Testing: choose "Advanced" then "Go to ... (unsafe)".\n');
openBrowser(authUrl);

const code = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }

    const err = url.searchParams.get("error");
    const got = url.searchParams.get("code");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body style="font-family:system-ui;padding:40px">
      <h2>${err ? "Authorisation failed" : "Authorised"}</h2>
      <p>${err ? err : "Read-only access granted. You can close this tab and return to the terminal."}</p>
      </body></html>`);

    server.close();
    err ? reject(new Error(err)) : resolve(got);
  });

  server.listen(PORT, () => console.log(`waiting for the redirect on ${REDIRECT} ...\n`));
  setTimeout(() => { server.close(); reject(new Error("timed out after 5 minutes")); }, 300_000);
});

const { tokens } = await oauth2.getToken(code);
if (!tokens.refresh_token) {
  console.error("\nNo refresh token returned. Revoke the app's access at");
  console.error("https://myaccount.google.com/permissions and run this again.");
  process.exit(1);
}

// Upsert into .env rather than blind-appending, so re-running does not leave
// two GMAIL_REFRESH_TOKEN lines (the last one silently wins and the first
// becomes a confusing lie).
const envPath = new URL("../.env", import.meta.url);
let env = "";
try { env = await readFile(envPath, "utf8"); } catch { /* first run */ }
const line = `GMAIL_REFRESH_TOKEN='${tokens.refresh_token}'`;
env = /^GMAIL_REFRESH_TOKEN=/m.test(env)
  ? env.replace(/^GMAIL_REFRESH_TOKEN=.*$/m, line)
  : (env.endsWith("\n") || env === "" ? env : env + "\n") + line + "\n";
await writeFile(envPath, env, "utf8");

console.log("Refresh token stored in .env (value not printed).");
console.log(`Scope granted: ${SCOPES.join(", ")}`);
console.log("\nNext: npm run triage 3\n");

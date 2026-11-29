import { randomUUID } from "node:crypto";
import type { Captcha } from "./backend";
import { openUrl } from "./runtime";

export async function solveCaptcha(
  captcha: Exclude<Captcha, { type: "none" }>,
  signal: AbortSignal,
  onUrl: (url: string) => void,
) {
  if (!/^[\w-]{8,256}$/.test(captcha.siteKey)) throw new Error("Majestic did not provide a valid CAPTCHA site key.");
  const path = "/" + randomUUID();
  const nonce = randomUUID();
  const smart = captcha.type === "smartcaptcha";
  const provider = smart ? "https://smartcaptcha.yandexcloud.net" : "https://challenges.cloudflare.com";
  const extraProvider = smart ? "https://smartcaptcha.cloud.yandex.ru https://yastatic.net" : "";
  const jsUrl = provider + (smart ? "/captcha.js?render=onload&onload=start" : "/turnstile/v0/api.js?render=explicit&onload=start");
  const result = Promise.withResolvers<string>();
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Majestic sign-in verification</title>
<h1>Majestic sign-in verification</h1>
<p id="status">Complete the CAPTCHA to continue in the terminal.</p>
<div id="challenge"></div>
<script nonce="${nonce}">
const status = document.getElementById("status");
const challenge = document.getElementById("challenge");
const unavailable = () => { status.textContent = "Verification failed to load. Reload to retry."; };
async function submit(token) {
  try {
    const response = await fetch(location.pathname, {method: "POST", body: token});
    if (!response.ok) throw new Error();
    status.textContent = "Verified. Close this tab and return to the terminal.";
    challenge.hidden = true;
  } catch {
    status.textContent = "Could not return the result. Restart sign-in in the terminal.";
  }
}
function start() {
  const options = {sitekey: ${JSON.stringify(captcha.siteKey)}, callback: submit};
  ${smart
    ? 'const id = smartCaptcha.render(challenge, {...options, hl: "en", invisible: true}); smartCaptcha.subscribe(id, "network-error", unavailable); smartCaptcha.subscribe(id, "javascript-error", unavailable); smartCaptcha.execute(id);'
    : 'turnstile.render(challenge, {...options, "error-callback": unavailable});'}
}
const script = document.createElement("script");
script.src = ${JSON.stringify(jsUrl)};
script.addEventListener("error", unavailable);
document.head.appendChild(script);
</script>
</html>`;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 16_384,
    async fetch(request, local) {
      const url = new URL(request.url);
      if (url.origin !== local.url.origin || url.pathname !== path) return new Response(null, { status: 404 });
      if (request.method === "GET") return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}' ${provider} ${extraProvider}; frame-src ${provider} ${extraProvider}; connect-src 'self' ${provider} ${extraProvider}; style-src 'unsafe-inline'; img-src ${provider} ${extraProvider} data:; frame-ancestors 'none'; base-uri 'none'`,
        },
      });
      if (request.method !== "POST" || request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403 });
      const token = (await request.text()).trim();
      if (!token || token.length > 12_000) return new Response(null, { status: 400 });
      // Leave time for the browser to receive the confirmation before closing the listener.
      setTimeout(() => result.resolve(token), 100);
      return new Response("OK");
    },
  });
  const abort = () => result.reject(new Error("CAPTCHA cancelled. Choose Sign in to try again."));
  const timeout = setTimeout(() => result.reject(new Error("CAPTCHA expired. Choose Sign in to try again.")), 5 * 60_000);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const url = new URL(path, server.url).href;
    onUrl(url);
    void openUrl(url).catch(() => {});
    if (signal.aborted) abort();
    return { type: captcha.type, token: await result.promise };
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timeout);
    server.stop(true);
  }
}

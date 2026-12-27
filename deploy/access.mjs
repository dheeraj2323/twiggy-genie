import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const cookie = "__Host-twiggy-stage";
const lifetime = 8 * 60 * 60;
const flags = { httpOnly: true, secure: true, sameSite: "strict", path: "/" };

export function stagingAccess(origin, key) {
  if (!key || key.length < 32 || key.length > 256 || key.trim() !== key) {
    throw new Error("A high-entropy STAGING_ACCESS_KEY is required");
  }
  const site = new URL(origin);
  if (site.protocol !== "https:" || site.origin !== origin || !/^[a-z0-9-]+\.onrender\.com$/.test(site.hostname)) {
    throw new Error("An exact HTTPS Render service origin is required");
  }
  const sign = (s) => createHmac("sha256", key).update(s).digest("base64url");
  const equal = (a, b) => timingSafeEqual(Buffer.from(sign("compare/" + a)), Buffer.from(sign("compare/" + b)));
  const issue = () => {
    const body = (Date.now() + lifetime * 1000) + "." + randomBytes(18).toString("base64url");
    return body + "." + sign(origin + "/" + body);
  };
  function valid(value) {
    if (!/^\d{13}\.[\w-]{24}\.[\w-]{43}$/.test(value ?? "")) return false;
    const [end, nonce, mac] = value.split(".");
    return Number(end) > Date.now() && equal(mac, sign(origin + "/" + end + "." + nonce));
  }

  return function install(app) {
    app.addHook("onRequest", async (req, reply) => {
      reply.header("cache-control", "private, no-store").header("x-robots-tag", "noindex, nofollow");
      if (req.method === "GET" && req.raw.url === "/healthz") return;
      if (req.headers.host !== site.host) return reply.code(403).send();
      if (req.raw.url === "/__staging/session" && req.method === "POST") {
        if (req.headers.origin !== origin) return reply.code(403).send();
        return;
      }
      if (valid(req.cookies[cookie])) return;
      if (req.method === "GET" && (req.raw.url === "/" || req.raw.url === "/__staging" ||
          req.raw.url.startsWith("/group/") || req.headers["sec-fetch-mode"] === "navigate")) {
        return form(reply, false);
      }
      return reply.code(401).send({ error: { code: "STAGING_SIGN_IN_REQUIRED" } });
    });

    // Limit form parsing to the staging sign-in and logout routes. Existing JSON, MCP and stream handlers stay intact.
    app.register(async (login) => {
      login.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 },
        (_req, body, done) => done(null, new URLSearchParams(body)));
      login.post("/__staging/session", {
        bodyLimit: 1024, config: { rateLimit: { max: 12, timeWindow: "1 minute" } },
      }, async (req, reply) => {
        const body = req.body;
        if (!(body instanceof URLSearchParams) || body.getAll("password").length !== 1 ||
            !equal(body.get("password"), key)) return form(reply, true);
        return reply.setCookie(cookie, issue(), { ...flags, maxAge: lifetime })
          .code(303).header("location", "/").send();
      });
      login.post("/__staging/logout", { bodyLimit: 1024 }, async (req, reply) => {
        if (req.headers.origin !== origin) return reply.code(403).send();
        return reply.clearCookie(cookie, flags).code(303).header("location", "/").send();
      });
    });
    app.get("/__staging", async (_req, reply) => form(reply, false, true));
  };
}

function form(reply, failed, signedIn = false) {
  return reply.code(failed ? 401 : 200).type("text/html; charset=utf-8")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Private staging · Twiggy Genie</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;background:#f7f5ef;color:#1b342c;font:16px/1.5 system-ui}
main{width:min(92vw,410px);padding:36px;border:1px solid #deded4;background:white;border-radius:22px}
small{color:#506b5c;letter-spacing:.12em;font-weight:650}h1{font-size:30px;margin:10px 0 26px}
input,button{width:100%;padding:13px;font:inherit;border:1px solid #9aafa5;border-radius:10px;margin:7px 0}
button{background:#165a44;color:white;border:0;cursor:pointer;font-weight:650}p{color:#964019;font-size:14px}
</style></head><body><main><small>TWIGGY GENIE</small><h1>Private staging</h1>
<form method="post" action="/__staging/session"><label>Staging access key
<input type="password" name="password" required maxlength="256" autocomplete="current-password"></label>
${failed ? '<p role="alert">Access key incorrect. Try again.</p>' : ''}
<button type="submit">Sign in</button></form>
${signedIn ? '<form method="post" action="/__staging/logout"><button type="submit">Clear staging session</button></form>' : ''}
</main></body></html>`);
}

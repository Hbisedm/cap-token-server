#!/usr/bin/env node
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "127.0.0.1";

// Cap server + site key to solve for.
const CAP_BASE = (process.env.CAP_BASE || "https://cap.rainyun.cn").replace(/\/+$/, "");
const SITEKEY = process.env.SITEKEY || "d70bd4ba88";

// The widget page is served (via request interception) from this origin. It
// must be an origin whitelisted by the Cap server, otherwise the browser
// blocks the challenge/redeem responses with CORS errors.
const HARNESS_ORIGIN = (process.env.HARNESS_ORIGIN || "https://www.rainyun.com").replace(/\/+$/, "");

const WORKER_COUNT = Number(process.env.WORKER_COUNT) || 8;
const SOLVE_TIMEOUT_MS = Number(process.env.SOLVE_TIMEOUT_MS) || 90_000;
const RETRIES = Number.isInteger(Number(process.env.RETRIES)) ? Number(process.env.RETRIES) : 2;
// Recycle the solver page after this many solves to keep memory/fingerprint
// state fresh. 0 disables recycling.
const RECYCLE_EVERY = Number.isInteger(Number(process.env.RECYCLE_EVERY)) ? Number(process.env.RECYCLE_EVERY) : 300;

const UA =
  process.env.USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const WIDGET_JS = fs.readFileSync(path.join(__dirname, "widget.js"), "utf8");

const HARNESS_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>cap solver</title></head>
  <body>
    <cap-widget
      data-cap-api-endpoint="${CAP_BASE}/${SITEKEY}/"
      data-cap-worker-count="${WORKER_COUNT}">
    </cap-widget>
    <script src="/cap-widget.js"></script>
  </body>
</html>`;

// ---------------------------------------------------------------------------
// Browser / solver page lifecycle
// ---------------------------------------------------------------------------
let browser = null;
let context = null;
let page = null;
let pagePromise = null;

async function createPage(ctx) {
  const page = await ctx.newPage();
  page.on("pageerror", () => {});

  await page.route(`${HARNESS_ORIGIN}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith(".js")) {
      return route.fulfill({ body: WIDGET_JS, contentType: "application/javascript; charset=utf-8" });
    }
    return route.fulfill({ body: HARNESS_HTML, contentType: "text/html; charset=utf-8" });
  });

  await page.goto(`${HARNESS_ORIGIN}/cap-solver`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => {
      const w = document.querySelector("cap-widget");
      return !!(w && typeof w.solve === "function");
    },
    null,
    { timeout: 30_000 },
  );
  return page;
}

async function launchBrowser() {
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  const channel = process.env.BROWSER_CHANNEL || "chrome";
  const opts = { headless: true, args };
  if (channel !== "none") opts.channel = channel;
  try {
    return await chromium.launch(opts);
  } catch (err) {
    if (!opts.channel) throw err;
    console.error(`[cap-server] channel "${channel}" unavailable (${err.message.split("\n")[0]}), falling back to bundled Chromium`);
    delete opts.channel;
    return chromium.launch(opts);
  }
}

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  if (pagePromise) return pagePromise;

  pagePromise = (async () => {
    if (!browser || !browser.isConnected()) {
      browser = await launchBrowser();
      context = await browser.newContext({
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        viewport: { width: 1920, height: 1080 },
        deviceScaleFactor: 1,
        userAgent: UA,
      });
    }
    if (!context || (context.browser() && !context.browser().isConnected())) {
      context = await browser.newContext({
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        viewport: { width: 1920, height: 1080 },
        deviceScaleFactor: 1,
        userAgent: UA,
      });
    }
    page = await createPage(context);
    return page;
  })();

  try {
    return await pagePromise;
  } finally {
    pagePromise = null;
  }
}

async function resetPage() {
  const old = page;
  page = null;
  if (old && !old.isClosed()) await old.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// Solving
// ---------------------------------------------------------------------------
async function solveOnce() {
  const p = await ensurePage();
  const redeemPattern = `${CAP_BASE}/${SITEKEY}/redeem`;

  const redeemResponse = p
    .waitForResponse(
      (r) => r.url().startsWith(redeemPattern) && r.request().method() === "POST",
      { timeout: SOLVE_TIMEOUT_MS },
    )
    .catch(() => null);

  const solvePromise = p.evaluate(async () => {
    const w = document.querySelector("cap-widget");
    if (!w) throw new Error("cap widget missing");
    w.reset();
    await new Promise((r) => setTimeout(r, 30));
    const res = await w.solve();
    return { ...res, widgetToken: w.token || null };
  });

  let result;
  try {
    result = await Promise.race([
      solvePromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`solve timed out after ${SOLVE_TIMEOUT_MS}ms`)), SOLVE_TIMEOUT_MS),
      ),
    ]);
  } catch (err) {
    // A hung evaluate cannot be cancelled; throw the page away.
    await resetPage();
    throw err;
  }

  const resp = await redeemResponse;
  let token = result?.token || result?.widgetToken || null;
  let expires = null;
  if (resp && resp.ok()) {
    try {
      const body = await resp.json();
      if (body?.success && body?.token) token = body.token;
      if (Number.isFinite(body?.expires)) expires = body.expires;
    } catch {
      /* ignore malformed body */
    }
  }

  if (!token) throw new Error("solve returned no token");

  solveCount++;
  if (RECYCLE_EVERY > 0 && solveCount % RECYCLE_EVERY === 0) {
    await resetPage();
  }

  return { token, expires: expires ?? Date.now() + 2 * 60 * 60 * 1000 };
}

// Serialize solves: one browser page, one solve at a time.
let chain = Promise.resolve();
let solveCount = 0;

function solveQueued() {
  const run = chain.then(() => solveWithRetries());
  chain = run.catch(() => {});
  return run;
}

async function solveWithRetries() {
  let lastErr = null;
  const attempts = Math.max(1, RETRIES + 1);
  const t0 = Date.now();
  for (let i = 0; i < attempts; i++) {
    try {
      const out = await solveOnce();
      console.log(`[cap-server] solved in ${Date.now() - t0}ms (attempt ${i + 1})`);
      return out;
    } catch (err) {
      lastErr = err;
      console.error(`[cap-server] solve attempt ${i + 1} failed: ${err?.message || err}`);
      await resetPage();
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr || new Error("solve failed");
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    return res.end();
  }

  if (url.pathname === "/healthz" || url.pathname === "/health") {
    return json(res, 200, {
      ok: true,
      sitekey: SITEKEY,
      browser: !!browser && browser.isConnected(),
    });
  }

  if ((req.method === "GET" || req.method === "POST") && (url.pathname === "/token" || url.pathname === "/get_token" || url.pathname === "/")) {
    try {
      const { token, expires } = await solveQueued();
      return json(res, 200, { cap_token: token, expires });
    } catch (err) {
      return json(res, 502, { error: "solve_failed", message: err?.message || String(err) });
    }
  }

  json(res, 404, { error: "not_found" });
});

server.listen(PORT, HOST, () => {
  console.log(`[cap-server] listening on http://${HOST}:${PORT}`);
  console.log(`[cap-server] sitekey=${SITEKEY} cap=${CAP_BASE} origin=${HARNESS_ORIGIN}`);
  // Warm up the browser in the background.
  ensurePage().catch((err) => console.error("[cap-server] warmup failed:", err.message));
});

async function shutdown() {
  server.close();
  if (browser) await browser.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
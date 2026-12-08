// Checks that the image's Playwright browsers start for the user who runs
// this script, installed as /usr/local/lib/ai-orchestrator/check-browsers.cjs
// (root:root 0644). The image build runs it as the container user, and as
// the review user through the review launcher, and fails when it fails.
//
// Usage: node check-browsers.cjs [BROWSER...]
//
//   BROWSER   chromium (the default), firefox, or webkit.
//
// For each browser, it launches the browser headless through Playwright,
// opens a data: URL, reads the page title, and prints "BROWSER ok". It finds
// the playwright package through NODE_PATH and the browsers through
// PLAYWRIGHT_BROWSERS_PATH, which the image sets for every user, so a
// missing variable fails the check. Any failure exits 1.
"use strict";

const playwright = require("playwright");

const TITLE = "aio-browser-check";
const TIMEOUT_MS = 60_000;

async function check(name) {
  const type = playwright[name];
  if (!["chromium", "firefox", "webkit"].includes(name) || !type) {
    throw new Error(`unknown browser: ${name}`);
  }
  const browser = await type.launch({ headless: true, timeout: TIMEOUT_MS });
  try {
    const page = await browser.newPage();
    await page.goto(`data:text/html,<title>${TITLE}</title>`, { timeout: TIMEOUT_MS });
    const title = await page.title();
    if (title !== TITLE) throw new Error(`${name} read the title ${JSON.stringify(title)}`);
  } finally {
    await browser.close();
  }
}

async function main() {
  const names = process.argv.slice(2);
  for (const name of names.length > 0 ? names : ["chromium"]) {
    await check(name);
    console.log(`${name} ok`);
  }
}

main().catch((err) => {
  console.error(`check-browsers: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});

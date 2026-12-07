import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Browser, Page } from "playwright-core";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const WEB_SEARCH_COLLAPSED_DOMAINS = 2;
const COMMON_SECOND_LEVEL_TLDS = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);

type SearchResult = { url?: string };

function getTextOutput(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content
    .filter((content) => content.type === "text")
    .map((content) => content.text ?? "")
    .join("\n")
    .replace(/\r/g, "")
    .trim();
}

function parseSearchResults(output: string): SearchResult[] {
  try {
    const parsed = JSON.parse(output);
    return Array.isArray(parsed) ? parsed.filter((item): item is SearchResult => item && typeof item === "object") : [];
  } catch {
    return [];
  }
}

function getRootDomain(url: string): string | undefined {
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
    const parts = hostname.split(".").filter(Boolean);
    if (parts.length <= 2) return hostname;

    const secondLevel = parts.at(-2);
    const topLevel = parts.at(-1);
    if (topLevel?.length === 2 && secondLevel && COMMON_SECOND_LEVEL_TLDS.has(secondLevel) && parts.length >= 3) {
      return parts.slice(-3).join(".");
    }

    return parts.slice(-2).join(".");
  } catch {
    return undefined;
  }
}

function getResultDomains(output: string): string[] {
  const seen = new Set<string>();
  const domains: string[] = [];

  for (const item of parseSearchResults(output)) {
    if (!item.url) continue;
    const domain = getRootDomain(item.url);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    domains.push(domain);
  }

  return domains;
}

function getResultUrls(output: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];

  for (const item of parseSearchResults(output)) {
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    urls.push(item.url);
  }

  return urls;
}

function formatCollapsedSearchResult(
  output: string,
  query: string,
  theme: Theme,
) {
  const domains = getResultDomains(output);
  const shownDomains = domains.slice(0, WEB_SEARCH_COLLAPSED_DOMAINS);
  const domainText =
    shownDomains.length > 0
      ? shownDomains.map((domain) => theme.fg("toolOutput", domain)).join(theme.fg("muted", " + "))
      : theme.fg("muted", "no results");
  const suffix = domains.length > shownDomains.length ? theme.fg("muted", " + ...") : "";

  return (
    theme.fg("toolTitle", theme.bold("web_search ")) +
    theme.fg("accent", query) +
    theme.fg("muted", " -> ") +
    domainText +
    suffix
  );
}

function formatSearchResult(
  result: { content: Array<{ type: string; text?: string }> },
  options: { expanded: boolean },
  theme: Theme,
  query: string,
) {
  const output = getTextOutput(result);
  if (!output) return "";

  if (!options.expanded) return formatCollapsedSearchResult(output, query, theme);

  const urls = getResultUrls(output);
  if (urls.length === 0) return theme.fg("muted", "no results");
  return urls.map((url) => theme.fg("toolOutput", url)).join("\n");
}

const { chromium } = require(process.env.PI_PLAYWRIGHT_CORE ?? "playwright-core") as typeof import("playwright-core");

// A CDP connection is reused within a Pi process; each search owns a separate background tab.

let browserPromise: Promise<Browser> | undefined;

function abortIfNeeded(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new Error("web search aborted");
}

async function browserEndpoint() {
  if (process.env.PI_BROWSER_WS_ENDPOINT) return process.env.PI_BROWSER_WS_ENDPOINT;
  if (!process.env.PI_BROWSER_USER_DATA_DIR) return "http://127.0.0.1:9222";
  const portFile = join(process.env.PI_BROWSER_USER_DATA_DIR, "DevToolsActivePort");
  let contents: string;
  try {
    contents = await readFile(portFile, "utf8");
  } catch {
    throw new Error(`Browser remote debugging is not active (${portFile}).`);
  }
  const [port, path] = contents.trim().split(/\r?\n/);
  if (!/^\d+$/.test(port) || !path?.startsWith("/devtools/browser/")) {
    throw new Error(`Invalid browser DevToolsActivePort: ${portFile}`);
  }
  return `ws://127.0.0.1:${port}${path}`;
}

async function connectBrowser(): Promise<Browser> {
  const endpoint = await browserEndpoint();
  try {
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 25000 });
    if (!browser.contexts().length) {
      await browser.close();
      throw new Error("Browser has no default browser context");
    }
    return browser;
  } catch (error) {
    throw new Error(`Could not connect to the browser: ${String(error)}`);
  }
}

function getBrowser(signal: AbortSignal | undefined): Promise<Browser> {
  if (!browserPromise) {
    // A cancelled caller must not abort a handshake used by other searches.
    const connection = connectBrowser();
    browserPromise = connection;
    void connection.then((browser) => {
      browser.on("disconnected", () => {
        if (browserPromise === connection) browserPromise = undefined;
      });
    }).catch(() => {});
    void connection.catch(() => { if (browserPromise === connection) browserPromise = undefined; });
  }
  const connection = browserPromise;
  if (!signal) return connection;
  abortIfNeeded(signal);
  return new Promise<Browser>((resolve, reject) => {
    const onAbort = () => reject(new Error("web search aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    void connection.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function backgroundPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = browser.contexts()[0];
  const session = await browser.newBrowserCDPSession();
  const marker = `pi-web-search-${randomUUID()}`;
  let targetId: string | undefined;
  try {
    // Register the listener before creating the target. The marker identifies *our* tab
    // even when other Pi sessions create targets in the same browser concurrently.
    const waiting = context.waitForEvent("page", {
      predicate: (candidate) => candidate.url().includes(marker), timeout: 5000,
    });
    void waiting.catch(() => {}); // Target.createTarget can fail before the listener resolves.
    const created = await session.send("Target.createTarget", {
      url: `about:blank#${marker}`, background: true,
    });
    targetId = created.targetId;
    const page = await waiting;
    let closing: Promise<void> | undefined;
    return {
      page,
      close() {
        return closing ??= (async () => {
          try {
            await page.close({ runBeforeUnload: false });
          } finally {
            if (targetId) await session.send("Target.closeTarget", { targetId }).catch(() => {});
            await session.detach().catch(() => {});
          }
        })();
      },
    };
  } catch (error) {
    if (targetId) await session.send("Target.closeTarget", { targetId }).catch(() => {});
    await session.detach().catch(() => {});
    throw error;
  }
}

async function googleSearch(query: string, signal: AbortSignal | undefined) {
  abortIfNeeded(signal);
  const browser = await getBrowser(signal);
  abortIfNeeded(signal);
  const search = await backgroundPage(browser);
  const page = search.page;
  const onAbort = () => { void search.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    abortIfNeeded(signal);
    await page.goto(`https://www.google.com/search?hl=en&udm=14&q=${encodeURIComponent(query)}`, {
      waitUntil: "domcontentloaded", timeout: 12000,
    });
    if (page.url().includes("/sorry/")) throw new Error("Google requested a traffic verification in the browser");
    await page.locator("a h3").first().waitFor({ timeout: 8000 });
    abortIfNeeded(signal);
    const results = await page.locator("a:has(h3)").evaluateAll((anchors, limit) => {
      const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
      const seen = new Set<string>();
      const results: Array<{ title: string; url: string; snippet: string | null }> = [];
      for (const a of anchors) {
        const title = clean((a.querySelector("h3") as HTMLElement | null)?.innerText);
        const parsed = new URL((a as HTMLAnchorElement).href);
        const redirectUrl = parsed.searchParams.get("q") || parsed.searchParams.get("url");
        const url = parsed.pathname === "/url" && /^https?:\/\//.test(redirectUrl || "") ? redirectUrl! : parsed.href;
        if (!title || !/^https?:\/\//.test(url) || seen.has(url)) continue;
        const lines = ((a.closest("div[data-hveid]") as HTMLElement | null)?.innerText || "")
          .split(/\n+/).map(clean)
          .filter((line) => line && line !== title && !/^https?:\/\//.test(line) && !/^www\./.test(line));
        results.push({ title, url, snippet: lines.find((line) => line.length > 30) || null });
        seen.add(url);
        if (results.length >= limit) break;
      }
      return results;
    }, 10);
    const resolved = await Promise.all(results.map(async (result) => {
      if (!result.url.startsWith("https://www.google.com/goto?")) return result;
      try {
        const response = await page.context().request.get(result.url, {
          failOnStatusCode: false, maxRedirects: 0, timeout: 2000,
        });
        const location = response.headers()["location"];
        if (/^https?:\/\//.test(location || "")) result.url = location;
      } catch { /* Retain the original URL when resolution fails. */ }
      return result;
    }));
    const seen = new Set<string>();
    return resolved.filter((result) => {
      if (seen.has(result.url)) return false;
      seen.add(result.url);
      return true;
    });
  } catch (error) {
    abortIfNeeded(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await search.close().catch(() => {});
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search Google. Returns JSON results with title, url, and snippet.",
    parameters: Type.Object({
      q: Type.String({ description: "search query" }),
    }),
    outputSchema: Type.Array(Type.Object({
      title: Type.String(),
      url: Type.String(),
      snippet: Type.Union([Type.String(), Type.Null()]),
    })),

    renderCall(args, theme, context) {
      if (!context.expanded && !context.isPartial) return new Text("", 0, 0);
      return new Text(theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("accent", args.q?.trim() ?? ""), 0, 0);
    },

    renderResult(result, options, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(formatSearchResult(result, options, theme, context.args.q?.trim() ?? ""));
      return text;
    },

    async execute(_toolCallId, params, signal) {
      const query = params.q.trim();
      if (!query) throw new Error("Pass q");

      const results = await googleSearch(query, signal);
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
        structuredContent: results,
        details: { provider: "google", session: "browser", query, resultCount: results.length },
      };
    },
  });
}

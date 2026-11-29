import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_ACCEPT_LANGUAGE,
  PUPPETEER_LINUX_EXECUTABLE_PATHS,
  PUPPETEER_MACOS_EXECUTABLE_PATHS,
} from "./constants.js";
import { isChallengeHtml } from "./navigation.js";

export function resolveBrowserExecutablePath() {
  const overridePath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
  if (overridePath) {
    return overridePath;
  }

  const windowsPaths = [
    process.env["PROGRAMFILES"]
      ? path.join(
          process.env["PROGRAMFILES"],
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        )
      : null,
    process.env["PROGRAMFILES(X86)"]
      ? path.join(
          process.env["PROGRAMFILES(X86)"],
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        )
      : null,
    process.env.LOCALAPPDATA
      ? path.join(
          process.env.LOCALAPPDATA,
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        )
      : null,
  ].filter(Boolean);

  const candidatePaths =
    process.platform === "darwin"
      ? PUPPETEER_MACOS_EXECUTABLE_PATHS
      : process.platform === "win32"
        ? windowsPaths
        : PUPPETEER_LINUX_EXECUTABLE_PATHS;

  return candidatePaths.find((p) => fs.existsSync(p));
}

function resolveHeadlessMode(headlessOption) {
  if (typeof headlessOption === "boolean") {
    return headlessOption;
  }
  const override = process.env.PUPPETEER_HEADLESS?.trim().toLowerCase();
  if (override === "false" || override === "0" || override === "no") {
    return false;
  }
  return true;
}

/**
 * Build Puppeteer launch options with automation markers suppressed.
 * Passing `proxy: ""` disables environment-inherited proxies via `--no-proxy-server`.
 */
export function getBrowserLaunchOptions(options = {}) {
  const args = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1280,900",
  ];

  if (options.proxy === "") {
    args.push("--no-proxy-server");
  } else if (typeof options.proxy === "string" && options.proxy.trim()) {
    args.push(`--proxy-server=${options.proxy.trim()}`);
  }

  return {
    headless: resolveHeadlessMode(options.headless),
    executablePath: options.executablePath ?? resolveBrowserExecutablePath(),
    defaultViewport: {
      width: 1280,
      height: 900,
    },
    args,
  };
}

/**
 * Replace `HeadlessChrome` with `Chrome` while keeping platform/version consistent.
 */
export function deriveNonHeadlessUserAgent(browserUserAgent) {
  if (!browserUserAgent || !browserUserAgent.includes("HeadlessChrome")) {
    return null;
  }
  return browserUserAgent.replace("HeadlessChrome", "Chrome");
}

export async function configureStealthPage(page) {
  try {
    const browserUserAgent = await page.browser?.()?.userAgent?.();
    const userAgent = deriveNonHeadlessUserAgent(browserUserAgent);
    if (userAgent) {
      await page.setUserAgent?.(userAgent);
    }
  } catch {
    // Best-effort UA adjustment.
  }

  await page.setExtraHTTPHeaders?.({
    "accept-language": BROWSER_ACCEPT_LANGUAGE,
  });

  await page.evaluateOnNewDocument?.(() => {
    Object.defineProperty(navigator, "webdriver", {
      get: () => false,
      configurable: true,
    });
  });
}

/**
 * Navigate to target URL and wait out interstitial security challenges if present.
 */
export async function navigateAndClearChallenge(page, safeUrl, options = {}) {
  const navigationTimeoutMs = options.navigationTimeoutMs ?? 60_000;
  const challengeTimeoutMs = options.challengeTimeoutMs ?? 30_000;

  const response = await page.goto(safeUrl, {
    waitUntil: "domcontentloaded",
    timeout: navigationTimeoutMs,
  });
  const status =
    typeof response?.status === "function" ? response.status() : null;

  let clearedChallenge = false;
  const title = typeof page.title === "function" ? await page.title() : "";
  if (title === "Just a moment..." && typeof page.waitForFunction === "function") {
    try {
      await page.waitForFunction(
        () =>
          document.title !== "Just a moment..." &&
          !document.body.innerText.includes("Performing security verification"),
        { timeout: challengeTimeoutMs },
      );
    } catch (error) {
      const html = typeof page.content === "function" ? await page.content() : "";
      if (isChallengeHtml(html)) {
        throw new Error(
          "Access blocked by anti-bot security verification challenge.",
        );
      }
      throw error;
    }
    clearedChallenge = true;
  }

  return {
    status: clearedChallenge ? null : status,
    clearedChallenge,
  };
}

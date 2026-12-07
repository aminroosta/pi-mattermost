---
name: surf
description: Automate browser interactions and verify UI behavior with Playwright.
---

# Surf

`surf` is a lightweight Playwright wrapper for browser control.
One `run-code` call can combine related actions, waits, and checks.

## Core Workflow

If `surf` isn’t on `PATH`, use `<skill-directory>/scripts/surf`.

`surf -s=browser tab-list` lists tabs in shared Chromium. `-s=<session>` selects a session by name.

```bash
surf -s=browser tab-list
# Use the tab index from tab-list (0 here).
surf -s=browser tab-select 0
surf -s=browser snapshot
```

A snapshot shows page elements and their refs. CLI commands accept refs such as `e5`. Playwright locators find elements by role, label, or text. A new snapshot gives current refs after navigation or a large DOM change.

`run-code -` reads one function expression from stdin. Example with a quoted heredoc:

```bash
surf -s=browser run-code - <<'JS'
async page => {
  await page.getByRole('button', { name: 'Details' }).click();
  await page.getByRole('heading', { name: 'Details' }).waitFor();
  return { title: await page.title(), url: page.url() };
}
JS
```

The function receives the selected Playwright `page`. `page.context()` gives its browser context. JSON-serializable return values appear in the output.

```bash
surf -s=browser run-code 'async page => await page.title()'
surf -s=browser run-code --filename=./workflow.js
```

Calls in a session share browser state and the selected tab. Each call has its own JavaScript variables. There is no Node `require`, `import`/`export`, or global `expect`. Locator waits and `page.waitForFunction()` can verify changes.

CLI commands handle simple actions:

```bash
surf -s=browser click e5
surf -s=browser fill e8 'user@example.com'
surf -s=browser screenshot
```

## Sessions and Connection

`surf` and `web_search` connect to shared Chromium at `http://127.0.0.1:9222`.

For a non-default browser, set `PI_BROWSER_WS_ENDPOINT` or `PI_BROWSER_USER_DATA_DIR` before attaching. Detach an existing session before changing connection settings.

```bash
# The shared browser stays open.
surf -s=browser detach

# A managed browser has separate tabs and storage.
PLAYWRIGHT_MCP_EXECUTABLE_PATH=/usr/bin/chromium surf -s=task open https://example.com
surf -s=task tab-list
surf -s=task close
```

Sessions attached to the same browser share tabs and storage.

## Usage Notes

- Locator waits and `page.waitForFunction()` wait for page conditions instead of fixed delays.
- Screenshots support visual verification when semantic inspection is insufficient.
- `detach` disconnects from a shared browser without closing it. `close`, `close-all`, `kill-all`, `browser.close()`, and `page.context().close()` are not safe substitutes.

## References

`surf --help <command>` shows options for the installed version. Fetch the upstream Markdown guides with `curl -fsSL`:

- [Command reference and session management](https://raw.githubusercontent.com/microsoft/playwright-cli/main/README.md)
- [Running Playwright code](https://raw.githubusercontent.com/microsoft/playwright-cli/main/skills/playwright-cli/references/running-code.md) — batching, waits, tabs, screenshots, downloads, and limits.
- [Task guides](https://raw.githubusercontent.com/microsoft/playwright-cli/main/skills/playwright-cli/SKILL.md) — element attributes, storage state, request mocking, tracing, video recording, and test generation and debugging.

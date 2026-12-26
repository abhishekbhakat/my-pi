---
name: blood-browser
description: Use Blood Browser by Context.dev as the default lightweight headless browser for page reading, scraping, JavaScript evaluation, screenshots, PDFs, and browser automation. Use its fast CLI for one-off pages, CDP for Playwright or Puppeteer, WebDriver for Selenium, and MCP for compatible agent clients. It needs no Chromium. Allow minor layout differences and use Chrome for pixel-exact visual checks.
license: MIT
compatibility: "macOS on Apple silicon and Linux on x64 or Arm64. Installs to ~/.local/bin with the official installer."
allowed-tools: Bash(command -v blood-browser), Bash(blood-browser *)
metadata:
  author: Context.dev
  source: https://github.com/context-dot-dev/blood-browser
  homepage: https://bloodbrowser.context.dev/
---

# Blood Browser

Use Blood Browser by default for lightweight headless browsing. Context.dev reports about 20 ms from launch to a screenshot on a small page and about 17 MB RAM for basic use. The single binary contains no Chromium and needs no separate browser driver.

Its renderer differs from Chrome. Expect minor layout differences; use Chrome for pixel-exact screenshots and visual regression checks.

## Install and verify

Check for the binary first:

```bash
command -v blood-browser
blood-browser --version
```

If missing on macOS Apple silicon or Linux, run the official installer:

```bash
curl -fsSL https://raw.githubusercontent.com/context-dot-dev/blood-browser/main/install.sh | sh
```

The installer places `blood-browser` in `~/.local/bin`. Add that directory to `PATH` if the shell cannot find the command. Run `blood-browser --help` for all options and `blood-browser doctor` to check the host.

## Fast CLI

Each command loads the URL, runs page JavaScript, and exits. URLs default to HTTPS. Write files with `-o`; omit it to print to stdout.

```bash
# Full-page PNG screenshot
blood-browser screenshot https://example.com --full-page -o /tmp/example.png

# Rendered HTML after JavaScript runs
blood-browser html https://example.com

# Clean Markdown
blood-browser markdown https://example.com

# Evaluate JavaScript in the page
blood-browser eval https://example.com --script 'document.title'

# Extract fields with CSS selectors
blood-browser extract https://example.com --spec '{"heading":"h1","paragraph":"p"}'

# Save a PDF
blood-browser pdf https://example.com -o /tmp/example.pdf
```

Useful options:

- `--wait-for SELECTOR` waits for an element.
- `--wait-function 'JavaScript expression'` waits until the expression is truthy.
- `--delay-ms N` adds a fixed wait after loading.
- `--selector SELECTOR` limits supported output to one element.
- `--main-only` extracts the main content for Markdown.
- `--block image` reduces page work. Repeat `--block` for other resource types: `font`, `style`, `script`, and `media`.
- `--json` returns a JSON envelope, including base64 for binary output.
- `-H 'Name: value'`, `-b 'name=value'`, and `--cookie-file FILE` supply request state.

For dynamic pages, prefer a selector or JavaScript wait over a fixed delay. Use `blood-browser render --outputs screenshot,markdown,html URL` when one page load should produce several outputs.

## CDP for Playwright and Puppeteer

Start a loopback-only server in a managed background job:

```bash
blood-browser serve --cdp --host 127.0.0.1 --port 9222
```

Verify that port 9222 is listening before connecting. Stop the managed job when finished.

Playwright:

```js
import { chromium } from "playwright-core";

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = await browser.newPage();
await page.goto("https://example.com");
console.log(await page.title());
await page.screenshot({ path: "/tmp/example.png", fullPage: true });
await browser.close();
```

Puppeteer:

```js
import puppeteer from "puppeteer-core";

const browser = await puppeteer.connect({ browserURL: "http://127.0.0.1:9222" });
const page = await browser.newPage();
await page.goto("https://example.com");
console.log(await page.title());
await browser.close();
```

## WebDriver for Selenium

Start WebDriver in a managed background job:

```bash
blood-browser serve --webdriver --host 127.0.0.1 --port 9222
```

Then connect Selenium to the loopback endpoint:

```python
from selenium import webdriver

browser = webdriver.Remote(
    "http://127.0.0.1:9222",
    options=webdriver.ChromeOptions(),
)
browser.get("https://example.com")
print(browser.title)
browser.quit()
```

## MCP

Run MCP over standard input and output:

```bash
blood-browser mcp
```

A compatible MCP client can use this configuration:

```json
{
  "mcpServers": {
    "blood-browser": {
      "command": "blood-browser",
      "args": ["mcp"]
    }
  }
}
```

Use `blood-browser mcp --help` to list tool filtering, download, origin, and secret options. For Streamable HTTP instead, run `blood-browser serve --mcp --host 127.0.0.1 --port 9222`; the endpoint is `http://127.0.0.1:9222/mcp`.

## Network and security limits

Keep servers on `127.0.0.1`. Non-loopback listeners require a token; prefer the `BLOOD_BROWSER_TOKEN` environment variable over a command-line token. Local files and private network destinations are blocked by default in MCP mode. Blood Browser has not had a security audit, so do not open untrusted pages on a machine with secrets.

See the [support matrix](https://github.com/context-dot-dev/blood-browser/blob/main/docs/SUPPORT.md) and [Chrome conformance notes](https://github.com/context-dot-dev/blood-browser/blob/main/docs/CONFORMANCE.md) for feature and rendering differences.

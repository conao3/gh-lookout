import { avatarPath, scriptPath, stylePath } from "./assets.ts"

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value
  }
}

export class HtmlPage extends Html {
  constructor(
    value: string,
    readonly noindex: boolean,
  ) {
    super(value)
  }
}

type Part = Html | string | number | null | undefined | false | readonly Part[]

function render(part: Part): string {
  if (part === null || part === undefined || part === false) return ""
  if (part instanceof Html) return part.value
  if (Array.isArray(part)) return part.map(render).join("")
  return escapeHtml(String(part))
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  let out = strings[0] ?? ""
  values.forEach((value, i) => {
    out += render(value) + (strings[i + 1] ?? "")
  })
  return new Html(out)
}

export const ADSENSE_CLIENT = "ca-pub-6967466971667895"
export const ADSENSE_SLOT = "2590420452"

export const SITE_NAME = "gh-lookout"
export const SITE_DESCRIPTION =
  "Wait for GitHub Actions in your terminal with gh-lookout. Get CI results via webhooks or shared polling, even when several agents watch the same commit."
export const REPO_URL = "https://github.com/conao3/gh-lookout"
export const APP_URL = "https://github.com/apps/gh-lookout"
export const INSTALL_URL = `${APP_URL}/installations/new`

const PATHS = {
  logo: '<rect x="1" y="1" width="22" height="22" rx="6" fill="#25292e"/><circle cx="12" cy="12" r="5.5" fill="none" stroke="#fff" stroke-width="2"/><circle cx="12" cy="12" r="2" fill="#3fb950"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
  github:
    '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>',
  check:
    '<path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 1 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/>',
  alert:
    '<path d="M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z"/>',
  heart:
    '<path d="m8 14.25.345.666a.75.75 0 0 1-.69 0l-.008-.004-.018-.01a7.152 7.152 0 0 1-.31-.17 22.055 22.055 0 0 1-3.434-2.414C2.045 10.731 0 8.35 0 5.5 0 2.836 2.086 1 4.25 1 5.797 1 7.153 1.802 8 3.02 8.847 1.802 10.203 1 11.75 1 13.914 1 16 2.836 16 5.5c0 2.85-2.045 5.231-3.885 6.818a22.066 22.066 0 0 1-3.744 2.584l-.018.01-.006.003h-.002Z"/>',
  copy: '<path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z"/><path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/>',
  cloud:
    '<path d="M2 7.25A5.225 5.225 0 0 1 7.25 2a5.222 5.222 0 0 1 4.767 3.029A4.472 4.472 0 0 1 16 9.5c0 2.505-1.995 4.5-4.5 4.5h-8A3.475 3.475 0 0 1 0 10.5c0-1.41.809-2.614 2-3.168Zm1.5.25v.462l-.461.181A1.98 1.98 0 0 0 1.5 10.5c0 1.124.876 2 2 2h8c1.676 0 3-1.324 3-3s-1.324-3-3-3h-.507l-.183-.448A3.726 3.726 0 0 0 7.25 3.5 3.726 3.726 0 0 0 3.5 7.25Z"/>',
  server:
    '<path d="M1.75 1h12.5c.966 0 1.75.784 1.75 1.75v4c0 .372-.116.717-.314 1 .198.283.314.628.314 1v4a1.75 1.75 0 0 1-1.75 1.75H1.75A1.75 1.75 0 0 1 0 12.75v-4c0-.358.109-.707.314-1a1.739 1.739 0 0 1-.314-1v-4C0 1.784.784 1 1.75 1ZM1.5 2.75v4c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-4a.25.25 0 0 0-.25-.25H1.75a.25.25 0 0 0-.25.25Zm.25 5.75a.25.25 0 0 0-.25.25v4c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-4a.25.25 0 0 0-.25-.25ZM7 4.75A.75.75 0 0 1 7.75 4h4.5a.75.75 0 0 1 0 1.5h-4.5A.75.75 0 0 1 7 4.75ZM7.75 10h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5ZM3 4.75a.75.75 0 0 1 1.5 0 .75.75 0 0 1-1.5 0Zm0 6a.75.75 0 0 1 1.5 0 .75.75 0 0 1-1.5 0Z"/>',
  cpu: '<path d="M5.75 7.5a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75Zm5.25.75a.75.75 0 0 0-1.5 0v1.5a.75.75 0 0 0 1.5 0v-1.5Z"/><path d="M6.25 0h2A.75.75 0 0 1 9 .75V3.5h3.25a2.25 2.25 0 0 1 2.25 2.25V8h.75a.75.75 0 0 1 0 1.5h-.75v2.75a2.25 2.25 0 0 1-2.25 2.25h-8.5a2.25 2.25 0 0 1-2.25-2.25V9.5H.75a.75.75 0 0 1 0-1.5h.75V5.75A2.25 2.25 0 0 1 3.75 3.5H7.5v-2H6.25a.75.75 0 0 1 0-1.5ZM3 5.75v6.5c0 .414.336.75.75.75h8.5a.75.75 0 0 0 .75-.75v-6.5a.75.75 0 0 0-.75-.75h-8.5a.75.75 0 0 0-.75.75Z"/>',
  menu: '<path d="M1 2.75A.75.75 0 0 1 1.75 2h12.5a.75.75 0 0 1 0 1.5H1.75A.75.75 0 0 1 1 2.75Zm0 5A.75.75 0 0 1 1.75 7h12.5a.75.75 0 0 1 0 1.5H1.75A.75.75 0 0 1 1 7.75ZM1.75 12h12.5a.75.75 0 0 1 0 1.5H1.75a.75.75 0 0 1 0-1.5Z"/>',
} satisfies Record<string, string>

export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${PATHS.logo}</svg>`

export type IconName = keyof typeof PATHS

export function icon(name: IconName, label?: string): Html {
  const viewBox = name === "logo" ? "0 0 24 24" : "0 0 16 16"
  const a11y = label ? `role="img" aria-label="${escapeHtml(label)}"` : 'aria-hidden="true"'
  return new Html(
    `<svg class="${name === "logo" ? "" : "icon"}" viewBox="${viewBox}" ${a11y}>${PATHS[name]}</svg>`,
  )
}

export const arrowSvg = new Html(
  '<svg viewBox="0 0 48 12" aria-hidden="true"><path d="M0 6h44M40 1l6 5-6 5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
)

export interface Layout {
  title: string
  login?: string | null
  body: Html
  canonicalUrl?: string
  noindex?: boolean
  description?: string
  jsonLd?: Record<string, unknown>
  publicUrl?: string
}

function navLinks(): Html {
  return html`<a href="${REPO_URL}#readme">Docs</a><a href="/#pricing">Pricing</a
    ><a href="/#how-it-works">How it works</a>`
}

export function layout({
  title,
  login,
  body,
  canonicalUrl,
  noindex = false,
  description = SITE_DESCRIPTION,
  jsonLd,
  publicUrl,
}: Layout): HtmlPage {
  const indexing = noindex
    ? html`<meta name="robots" content="noindex" />`
    : html`
        ${canonicalUrl && html`<link rel="canonical" href="${canonicalUrl}" />`}
        ${
          canonicalUrl &&
          publicUrl &&
          html`
            <meta property="og:title" content="${title}" />
            <meta property="og:type" content="website" />
            <meta property="og:url" content="${canonicalUrl}" />
            <meta property="og:image" content="${publicUrl}/og/index.png" />
            <meta property="og:image:width" content="1200" />
            <meta property="og:image:height" content="630" />
            <meta property="og:image:alt" content="${title}" />
            <meta property="og:site_name" content="${SITE_NAME}" />
            <meta property="og:locale" content="en_US" />
            <meta property="og:description" content="${description}" />
            <meta name="twitter:card" content="summary_large_image" />
            <meta name="twitter:site" content="@conao_3" />
            <meta name="twitter:creator" content="@conao_3" />
          `
        }
        ${
          jsonLd &&
          html`<script type="application/ld+json">
            ${new Html(JSON.stringify(jsonLd).replaceAll("</", "<\\/"))}
          </script>`
        }
      `
  const adsense = noindex
    ? null
    : html`<meta name="google-adsense-account" content="${ADSENSE_CLIENT}" />
        <script
          async
          src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}"
          crossorigin="anonymous"
        ></script>`
  const user = login
    ? html`<span class="signed muted">${icon("github")} ${login}</span>
        <a class="signed btn" href="/account">Account</a>
        <form class="signed inline" method="post" action="/signout">
          <button class="btn" type="submit">Sign out</button>
        </form>`
    : html`<a class="btn" href="/signin">${icon("github")}Sign in</a>`
  const page = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <meta name="description" content="${description}" />
        <meta name="author" content="conao3" />
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#0d1117" media="(prefers-color-scheme: dark)" />
        <link rel="icon" href="/favicon.ico" sizes="16x16 32x32" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        ${indexing}${adsense}
        <link rel="stylesheet" href="${stylePath}" />
        <script src="${scriptPath}" defer></script>
      </head>
      <body>
        <header class="nav">
          <div class="wrap">
            <a class="brand" href="/" ${canonicalUrl && html`aria-current="page"`}
              >${icon("logo")}gh-lookout</a
            >
            <a class="byline" href="https://s.conao3.com/en/portfolio/">by conao3</a>
            <nav class="nav-links" aria-label="Main">${navLinks()}</nav>
            <span class="spacer"></span>
            <div class="nav-user">${user}</div>
            <details class="menu">
              <summary class="btn" aria-label="Menu">${icon("menu")}</summary>
              <div class="menu-panel">
                ${navLinks()}<a href="${REPO_URL}">GitHub</a>${
                  login
                    ? html`<hr />
                        <a href="/account">Account (${login})</a>
                        <form method="post" action="/signout">
                          <button type="submit">Sign out</button>
                        </form>`
                    : ""
                }
              </div>
            </details>
          </div>
        </header>
        <main>${body}</main>
        <footer class="footer">
          <div class="wrap">
            <div class="footer-profile">
              <img src="${avatarPath}" alt="" width="52" height="52" loading="lazy" />
              <div>
                <strong>conao3</strong>I build open source tools and write about how they work.
              </div>
            </div>
            <div>
              <nav class="footer-links" aria-label="About conao3">
                <a href="https://s.conao3.com/">Blog</a>
                <a href="https://s.conao3.com/en/portfolio/">Portfolio</a>
                <a href="https://s.conao3.com/sites/">Tools</a>
                <a href="https://s.conao3.com/en/contributions/">OSS contributions</a>
                <a href="https://github.com/conao3">GitHub</a>
                <a href="https://x.com/conao_3">X</a>
                <a href="https://s.conao3.com/en/privacy/">Privacy Policy</a>
              </nav>
              <nav class="footer-links" aria-label="About gh-lookout">
                <a href="https://s.conao3.com/blog/2026/abbc02">How gh-lookout works</a>
                <a href="https://s.conao3.com/blog/2026/bc0993" lang="ja">日本語解説</a>
                <a href="${REPO_URL}">Source (Apache-2.0)</a>
                <a href="${REPO_URL}/issues">Issues</a>
                <a href="https://github.com/sponsors/conao3">Sponsor</a>
              </nav>
            </div>
          </div>
        </footer>
      </body>
    </html>`
  return new HtmlPage(page.value, noindex)
}

export const CONTENT_POLICY =
  "default-src 'self'; img-src 'self' data:; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'"

// Only the public landing page emits AdSense and allows Cloudflare's injected analytics beacon.
const PUBLIC_POLICY =
  "default-src 'self'; object-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com/beacon.min.js/ https:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; font-src 'self' data: https:; connect-src 'self' https:; frame-src https:; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'"

export function htmlResponse(
  page: HtmlPage,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(page.value, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...headers,
      "Content-Security-Policy": page.noindex ? CONTENT_POLICY : PUBLIC_POLICY,
      ...(page.noindex ? { ...NOINDEX_HEADERS, "Cache-Control": "no-store, no-transform" } : {}),
    },
  })
}

export const NOINDEX_HEADERS = { "X-Robots-Tag": "noindex" }

export function asset(
  body: string | ArrayBuffer,
  contentType: string,
  cacheControl = "public, max-age=300",
): Response {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    },
  })
}

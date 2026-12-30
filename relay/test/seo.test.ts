import { expect, it, vi } from "vite-plus/test"
import { CONTENT_POLICY, htmlResponse } from "../src/html.ts"
import worker, { type Env } from "../src/index.ts"
import { errorPage, verifyPage } from "../src/views/account.ts"

vi.mock("cloudflare:workers", () => ({ DurableObject: Object }))

const origin = "https://lookout.test"
// No secrets or Durable Objects are needed to browse the public site.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const env = { PUBLIC_URL: origin, FREE_COMPLETED_PER_WEEK: "500", DELAY_SECONDS: "600" } as Env
const get = (path: string) => worker.fetch(new Request(origin + path), env)

async function read(path: string, status = 200) {
  const response = await get(path)
  expect(response.status).toBe(status)
  expect(response.headers.get("X-Frame-Options")).toBe("DENY")
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff")
  expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin")
  expect(response.headers.get("Link")).toContain(`<${origin}/sitemap.xml>`)
  expect(response.headers.get("Link")).toContain(`<${origin}/llms.txt>`)
  if (response.headers.get("Content-Type")?.startsWith("text/html")) {
    const policy = response.headers.get("Content-Security-Policy")
    expect(policy).toContain("default-src 'self'")
    if (path === "/")
      expect(policy).toContain("https://static.cloudflareinsights.com/beacon.min.js/")
    else {
      expect(policy).not.toContain("cloudflareinsights")
      expect(response.headers.get("Cache-Control")).toContain("no-transform")
    }
  }
  const body = await response.text()
  expect(body).not.toMatch(/[\u00b7\u30fb\u2014]/u)
  return body
}

it("renders a single indexable home page with author and project links", async () => {
  const page = await read("/")
  expect(page).toContain('<html lang="en">')
  expect(page).not.toContain("noindex")
  expect(page).toContain('<meta name="author" content="conao3"')
  expect(page).toContain(`rel="canonical" href="${origin}/"`)
  expect(page).toContain('aria-current="page"')
  expect(page).toContain("<footer")
  for (const token of [
    "<title>",
    "<h1>",
    'name="description"',
    'rel="canonical"',
    'property="og:image"',
    'name="twitter:card"',
    'type="application/ld+json"',
  ])
    expect(page.split(token)).toHaveLength(2)
  expect(page).toMatch(/<h1>[^<]+<\/h1>/)
  expect(page).toContain("Wait for GitHub Actions from your terminal | gh-lookout")
  for (const link of [
    "sites/",
    "en/portfolio/",
    "en/contributions/",
    "blog/2026/abbc02",
    "blog/2026/bc0993",
  ])
    expect(page).toContain(`href="https://s.conao3.com/${link}"`)
  const json = page.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/)?.[1] ?? ""
  expect(JSON.parse(json)).toMatchObject({
    "@graph": expect.arrayContaining([
      expect.objectContaining({ "@type": "WebSite", url: origin + "/" }),
      expect.objectContaining({ "@type": "WebApplication" }),
      expect.objectContaining({ "@type": "Person", name: "conao3", sameAs: expect.any(Array) }),
    ]),
  })
})

it("serves /ads.txt for GET and HEAD", async () => {
  const expected = "google.com, pub-6967466971667895, DIRECT, f08c47fec0942fa0\n"
  const page = await read("/ads.txt")
  expect(page).toBe(expected)
  const response = await get("/ads.txt")
  expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
  const head = await worker.fetch(new Request(origin + "/ads.txt", { method: "HEAD" }), env)
  expect(head.status).toBe(200)
  expect(head.headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
  expect(await head.text()).toBe(expected)
})

it("emits AdSense and the Privacy Policy link on the public landing page", async () => {
  const page = await read("/")
  expect(page).toContain('<meta name="google-adsense-account" content="ca-pub-6967466971667895" />')
  expect(page).toMatch(
    /<script[^>]*async[^>]*src="https:\/\/pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js\?client=ca-pub-6967466971667895"[^>]*crossorigin="anonymous"[^>]*><\/script>/,
  )
  expect(page).toContain('<aside class="ad-slot" aria-label="Advertisements">')
  expect(page).toContain(">Advertisements</span>")
  expect(page).toContain('class="adsbygoogle"')
  expect(page).toContain('data-ad-client="ca-pub-6967466971667895"')
  expect(page).toContain('data-ad-slot="2590420452"')
  expect(page).toContain('data-ad-format="auto"')
  expect(page).toContain('data-full-width-responsive="true"')
  expect(page).toContain('href="https://s.conao3.com/en/privacy/">Privacy Policy</a>')
  const policy = (await get("/")).headers.get("Content-Security-Policy") ?? ""
  expect(policy).toContain(
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com/beacon.min.js/ https:",
  )
  expect(policy).not.toContain("strict-dynamic")
})

it("keeps AdSense and its relaxed policy off noindex pages", async () => {
  for (const page of [
    verifyPage("octocat", "ABCD-1234", "laptop", null, false),
    errorPage(null, "Page not found", "There is nothing at this address."),
  ]) {
    expect(page.noindex).toBe(true)
    const response = htmlResponse(page)
    expect(response.headers.get("Content-Security-Policy")).toBe(CONTENT_POLICY)
    const body = await response.text()
    expect(body).toContain('name="robots" content="noindex"')
    for (const marker of ["adsbygoogle", "ca-pub-", "google-adsense-account"])
      expect(body).not.toContain(marker)
  }
  for (const path of ["/signin", "/cli/verify"]) {
    const response = await get(path)
    expect(response.status).toBe(303)
    const body = await response.text()
    expect(body).not.toContain("adsbygoogle")
    expect(body).not.toContain("ca-pub-")
  }
  const missing = await get("/missing")
  expect(missing.status).toBe(404)
  expect(missing.headers.get("Content-Security-Policy")).toBe(CONTENT_POLICY)
  const missingBody = await missing.text()
  for (const marker of ["adsbygoogle", "ca-pub-", "google-adsense-account"])
    expect(missingBody).not.toContain(marker)
})

it("keeps private URLs out of public discovery documents", async () => {
  expect((await read("/sitemap.xml")).match(/<loc>.*?<\/loc>/g)).toEqual([`<loc>${origin}/</loc>`])
  const robots = await read("/robots.txt")
  for (const value of [
    "Content-Signal: search=yes, ai-input=yes, ai-train=no",
    "Disallow: /account",
    "Disallow: /api/",
    `Sitemap: ${origin}/sitemap.xml`,
  ])
    expect(robots).toContain(value)
  const llms = await read("/llms.txt")
  expect(llms).toContain("`gh lookout wait`")
  expect(llms).toContain("`gh lookout status --head`")
})

it("serves versioned assets and real icons with distinct cache lifetimes", async () => {
  const page = await read("/")
  const paths = [...page.matchAll(/"(\/assets\/\w+-[a-f0-9]{8}\.\w+)"/g)]
  expect(paths).toHaveLength(3)
  for (const [, path] of paths) {
    const response = await get(path ?? "")
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toContain("max-age=31536000, immutable")
  }
  for (const path of ["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png", "/og/index.png"]) {
    expect(page).toContain(path)
    const response = await get(path)
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toContain(
      path.startsWith("/og/") ? "max-age=3600," : "max-age=86400,",
    )
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (path.endsWith(".ico")) expect(Array.from(bytes.slice(0, 6))).toEqual([0, 0, 1, 0, 2, 0])
    if (path.endsWith(".png")) {
      const view = new DataView(bytes.buffer)
      expect([view.getUint32(16), view.getUint32(20)]).toEqual(
        path.startsWith("/og/") ? [1200, 630] : [180, 180],
      )
    }
  }
})

it.each(["/missing", "/apple-touch-icon-precomposed.png", "/assets/nope-12345678.js"])(
  "returns a noindex 404 for %s",
  async (path) => {
    const page = await read(path, 404)
    expect(page).toContain('name="robots" content="noindex"')
    expect(page).not.toContain('rel="canonical"')
    expect(page).toContain('href="/"')
    expect(page).toContain('href="/favicon.ico"')
  },
)

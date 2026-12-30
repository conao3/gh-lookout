import { REPO_URL, SITE_DESCRIPTION, SITE_NAME, escapeHtml } from "./html.ts"

const CRAWL_POLICY = `Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /
Disallow: /account
Disallow: /signin
Disallow: /setup
Disallow: /cli/verify
Disallow: /api/
Disallow: /ws/
Disallow: /callback
Disallow: /github
Disallow: /sponsors`

export const ADS_TXT = "google.com, pub-6967466971667895, DIRECT, f08c47fec0942fa0\n"

export function robotsTxt(publicUrl: string): string {
  return `User-agent: *
${CRAWL_POLICY}

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-User
User-agent: Claude-SearchBot
User-agent: PerplexityBot
User-agent: Perplexity-User
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
${CRAWL_POLICY}

Sitemap: ${publicUrl}/sitemap.xml
`
}

export function sitemapXml(publicUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${escapeHtml(publicUrl)}/</loc></url>
</urlset>
`
}

export function llmsTxt(publicUrl: string, free: number, delayMinutes: number): string {
  const runs = free === 1 ? "run" : "runs"
  return `# gh-lookout

> ${SITE_DESCRIPTION}

## When to use

Use gh-lookout when your agents or scripts need to wait for GitHub Actions after a push. Run \`gh lookout wait\` inside a Git checkout (or \`gh lookout wait OWNER/REPO SHA\` from anywhere) to get the commit's CI result.

## How it works

1. Install the CLI and run \`gh lookout login\`.
2. Install the GitHub App for private repositories and webhook updates. Lookout polls public repositories via shared ETag checks.
3. Run \`gh lookout wait\` (or \`gh lookout wait OWNER/REPO SHA\`) to wait for CI, or \`gh lookout status --head\` and \`gh lookout status\` to see cached commits.

Each account gets immediate results for the first ${free} completed ${runs} per week. Extra results have a ${delayMinutes}-minute delay. The allowance resets on Monday at 00:00 UTC. GitHub Sponsors get immediate results for every run.

## CLI and API

Use the CLI for authenticated requests. It connects to \`${publicUrl.replace("https:", "wss:")}/ws/wait\` over WebSocket and reads commit status from \`GET /api/status\`. Keep the CLI token private.

## Pages

- [Home](${publicUrl}/): Setup, how it works, and pricing.
- [Sitemap](${publicUrl}/sitemap.xml): Public pages for crawlers.
- [How gh-lookout works](https://s.conao3.com/blog/2026/abbc02) ([Japanese](https://s.conao3.com/blog/2026/bc0993))
- [More tools by conao3](https://s.conao3.com/sites/)
- [Source repository](${REPO_URL}): Source and CLI documentation.
`
}

export function homeJsonLd(publicUrl: string): Record<string, unknown> {
  const url = `${publicUrl}/`
  const author = { "@id": `${url}#author` }
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        name: SITE_NAME,
        url,
        inLanguage: "en",
        description: SITE_DESCRIPTION,
        author,
      },
      {
        "@type": "WebApplication",
        name: SITE_NAME,
        url,
        description: SITE_DESCRIPTION,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Any",
        browserRequirements: "HTTPS",
        author,
      },
      {
        "@type": "SoftwareApplication",
        name: "gh-lookout",
        url,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Linux, macOS",
        isAccessibleForFree: true,
        codeRepository: REPO_URL,
        author,
      },
      {
        "@type": "Person",
        "@id": author["@id"],
        name: "conao3",
        url: "https://s.conao3.com/en/portfolio/",
        image: `${publicUrl}/icon.jpg`,
        jobTitle: "Software Engineer",
        sameAs: [
          "https://github.com/conao3",
          "https://x.com/conao_3",
          "https://www.linkedin.com/in/conao3/",
          "https://techbookfest.org/organization/b48gui73eygdZDs02kqB1C",
        ],
      },
    ],
  }
}

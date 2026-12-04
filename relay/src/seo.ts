import { REPO_URL, SITE_DESCRIPTION, SITE_NAME, escapeHtml } from "./html.ts"

const CRAWL_POLICY = `Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /
Disallow: /account
Disallow: /signin
Disallow: /setup
Disallow: /callback
Disallow: /github
Disallow: /sponsors`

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
  return `# gh-lookout relay

> ${SITE_DESCRIPTION}

## When to use

Use gh-lookout when your agents or scripts need to wait for GitHub Actions after a push. Run \`gh lookout wait OWNER/REPO SHA\` to get the commit's CI result.

## How it works

1. Install the gh-lookout GitHub App on the repositories you want to watch.
2. Run \`gh lookout serve\` and expose the daemon over HTTPS.
3. Sign in with GitHub, connect your daemon, and subscribe to an installation. The relay forwards signed webhooks for repositories you can read.

The hosted relay is free for ${free} completed ${runs} per account each week. Additional completed runs are delivered ${delayMinutes} minutes late until the weekly reset. GitHub Sponsors get immediate delivery. You can also self-host gh-lookout to receive GitHub webhooks directly.

## Pages

- [Home](${publicUrl}/): Setup, how it works, and pricing.
- [Sitemap](${publicUrl}/sitemap.xml): Public pages for crawlers.
- [Source repository](${REPO_URL}): Source and self-hosting instructions.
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
        name: "Naoya Yamashita",
        alternateName: "conao3",
        url: "https://s.conao3.com/en/portfolio/",
        image: "https://s.conao3.com/assets/icon.jpg",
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

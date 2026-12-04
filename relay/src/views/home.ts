import { INSTALL_URL, REPO_URL, SITE_NAME, arrowSvg, html, icon, layout } from "../html.ts"
import { homeJsonLd } from "../seo.ts"

export interface HomeSettings {
  free: number
  delayMinutes: number
  login: string | null
  publicUrl: string
}

const n = (value: number) => value.toLocaleString("en-US")

export const WATCH_REQUESTS_PER_HOUR = 2 * (3600 / 3)

export const REST_LIMIT = 5000

export function homePage({ free, delayMinutes, login, publicUrl }: HomeSettings) {
  const body = html` <div class="wrap">
    <section class="hero">
      <div>
        <span class="label accent">Why gh-lookout</span>
        <h1>Agents waiting for CI use up your GitHub API limit.</h1>
        <p class="lead">
          <code class="nowrap">gh run watch</code> asks GitHub for the run and its jobs every 3
          seconds: ${n(WATCH_REQUESTS_PER_HOUR)} requests an hour for each agent that waits. Three
          agents waiting at once pass the ${n(REST_LIMIT)}-an-hour limit, and then every
          <code>gh</code> command fails until the hour resets.
        </p>
        <p class="answer">
          gh-lookout lets GitHub tell you instead. One daemon receives GitHub's webhooks, and every
          <code class="nowrap">gh lookout wait</code> wakes the moment CI finishes, with no API
          requests while it waits.
        </p>
        <div class="actions">
          <a class="btn lg primary" href="${INSTALL_URL}"
            >${icon("github")}Install the GitHub App</a
          >
          <a class="btn lg" href="#how-it-works">See how it works</a>
        </div>
        <p class="fine">
          Free for ${n(free)} completed runs per account each week, with no delay for sponsors. Open
          source under Apache-2.0.
        </p>
      </div>
      <figure class="chart" aria-label="API requests in one hour with three agents waiting for CI">
        <figcaption>REST API requests in one hour, 3 agents waiting for CI</figcaption>
        <div class="chart-row">
          <span class="chart-name"><code>gh run watch</code></span>
          <div class="chart-track">
            <span class="chart-bar over"></span><span class="chart-limit"></span>
            <span class="chart-limit-label">limit ${n(REST_LIMIT)}</span>
          </div>
          <span class="chart-value num">${n(3 * WATCH_REQUESTS_PER_HOUR)}</span>
        </div>
        <div class="chart-row">
          <span class="chart-name"><code>gh lookout wait</code></span>
          <div class="chart-track">
            <span class="chart-bar zero"></span><span class="chart-limit"></span>
          </div>
          <span class="chart-value num">0</span>
        </div>
        <p class="chart-note">
          Lower is better. <code>gh run watch</code> makes 2 requests per refresh (<a
            href="https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/run/watch/watch.go#L231-L241"
            >source</a
          >); the limit is ${n(REST_LIMIT)} requests an hour for a signed-in user (<a
            href="https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api"
            >GitHub Docs</a
          >).
        </p>
      </figure>
    </section>
    <section class="section" id="how-it-works">
      <div class="eyebrow">The fix</div>
      <h2>How it works</h2>
      <p>
        GitHub sends each workflow run to the relay once. The relay forwards it to every subscribed
        member with read access to the repository. Each member uses their own daemon.
      </p>
      <div class="flow">
        <div class="node">
          <div class="node-icon gh">${icon("github")}</div>
          <h3>GitHub</h3>
          <p>Sends <code>workflow_run</code>: requested, in_progress, completed</p>
        </div>
        <div class="arrow">${arrowSvg}webhook</div>
        <div class="node hl">
          <div class="node-icon relay">${icon("cloud")}</div>
          <h3>lookout.conao3.com</h3>
          <p>Checks the signature, counts completed runs, retries for 3 days</p>
        </div>
        <div class="arrow">${arrowSvg}signed POST</div>
        <div class="node">
          <div class="node-icon daemon">${icon("server")}</div>
          <h3>Your daemon</h3>
          <p><code>gh lookout serve</code> keeps each commit's runs in SQLite</p>
        </div>
        <div class="arrow">${arrowSvg}socket / HTTP</div>
        <div class="node">
          <div class="node-icon agents">${icon("cpu")}</div>
          <h3>Your agents</h3>
          <p>
            <code>gh lookout wait</code> exits 0 on success, 1 on failure, 2 on timeout, 3 with no
            CI
          </p>
        </div>
      </div>
      <div class="demo">
        <div>
          <h3>What your agent runs</h3>
          <p class="muted">
            After a push, the agent runs one command. It returns when every workflow of the commit
            has finished, with exit code 0 on success, 1 on failure, 2 on timeout and 3 when the
            commit has no CI.
          </p>
        </div>
        <div class="term" aria-label="Example terminal session">
          <div class="term-bar"><i></i><i></i><i></i><span>agent@helios</span></div>
          <pre><span class="p">$</span> git push
<span class="p">$</span> gh lookout wait conao3/gh-lookout f5c4255
conao3/gh-lookout f5c4255 <span class="g">success</span>
  CI <span class="g">success</span> <span class="b">…/actions/runs/46111336090</span>
  Release <span class="g">success</span> <span class="b">…/actions/runs/46111652418</span>
<span class="p">$</span> echo $?
0</pre>
        </div>
      </div>
    </section>
    <section class="section" id="set-up">
      <div class="eyebrow">Set up</div>
      <h2>Three steps</h2>
      <p>With the App installed, anyone with repository read access can subscribe.</p>
      <div class="steps">
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">1</span>Install the GitHub App</div>
            <p class="muted">Install it once for the repositories your team wants to watch.</p>
            <a class="btn" href="${INSTALL_URL}">${icon("github")}github.com/apps/gh-lookout</a>
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">2</span>Run the daemon</div>
            <p class="muted">Expose it over HTTPS, for example with Tailscale Funnel.</p>
            <code class="step-code"
              >gh extension install conao3/gh-lookout<br />gh lookout serve</code
            >
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">3</span>Connect and subscribe</div>
            <p class="muted">
              Sign in with GitHub, save your daemon URL and relay secret, and subscribe to an
              installation.
            </p>
            ${
              login
                ? html`<a class="btn dark" href="/account">Go to your account</a>`
                : html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`
            }
          </div>
        </div>
      </div>
    </section>

    <section class="section" id="pricing">
      <div class="eyebrow">Plans</div>
      <h2>Pricing</h2>
      <p>
        Only completed workflow runs count. <code>queued</code> and <code>in_progress</code> are
        forwarded and never counted.
      </p>
      <div class="plans">
        <div class="plan">
          <h3>Free</h3>
          <div class="price">$0</div>
          <ul>
            <li>${icon("check")}<span>${n(free)} completed runs per account each week</span></li>
            <li>
              ${icon("check")}<span
                >After that, deliveries arrive ${delayMinutes} minutes late until the week ends
                (Monday 00:00 UTC)</span
              >
            </li>
            <li>${icon("check")}<span>Retries for 3 days if your daemon is down</span></li>
          </ul>
          <a class="btn lg primary block" href="${INSTALL_URL}"
            >${icon("github")}Install the GitHub App</a
          >
        </div>
        <div class="plan hl">
          <h3>Sponsor <span class="label sponsors">No delay</span></h3>
          <div class="price">$4 <small>a month and up</small></div>
          <ul>
            <li>${icon("check")}<span>No delay, however many runs</span></li>
            <li>${icon("check")}<span>Any tier of github.com/sponsors/conao3</span></li>
            <li>
              ${icon("check")}<span>Takes effect when GitHub sends the sponsorship webhook</span>
            </li>
          </ul>
          <a class="btn lg sponsor block" href="https://github.com/sponsors/conao3"
            >${icon("heart")}Sponsor conao3</a
          >
        </div>
        <div class="plan">
          <h3>Self-host</h3>
          <div class="price">$0 <small>your own GitHub App</small></div>
          <ul>
            <li>${icon("check")}<span>GitHub sends webhooks straight to your daemon</span></li>
            <li>${icon("check")}<span>No relay, no limit</span></li>
            <li>
              ${icon("check")}<span>You keep a public HTTPS endpoint and the App's secrets</span>
            </li>
          </ul>
          <a class="btn lg block" href="${REPO_URL}#set-up">Read the self-host guide</a>
        </div>
      </div>
    </section>

    <section class="section" id="questions">
      <div class="eyebrow">FAQ</div>
      <h2>Questions</h2>
      <div class="faq">
        <div>
          <h3>What counts as a run?</h3>
          <p>
            One completed workflow run. A rerun counts again. Your GitHub account shares one weekly
            quota of ${n(free)} completed runs across all your subscriptions.
          </p>
        </div>
        <div>
          <h3>What does the relay keep?</h3>
          <p>
            The relay keeps your endpoint, relay secret, weekly usage, the last 50 delivery records,
            and waiting deliveries for up to 3 days. It keeps delivery IDs for 7 days to recognize
            duplicates. It stores GitHub OAuth tokens and caches repository access for up to 24
            hours to check private deliveries. Disconnecting clears your endpoint, tokens,
            permissions cache and waiting deliveries.
          </p>
        </div>
        <div>
          <h3>What if my daemon is down?</h3>
          <p>
            The relay retries after 1, 5 and 30 minutes for 3 days. When
            <code>gh lookout serve</code> starts, it fetches the runs it missed.
          </p>
        </div>
        <div>
          <h3>Is the delay ever longer than ${delayMinutes} minutes?</h3>
          <p>
            A delayed delivery waits ${delayMinutes} minutes. It can wait longer if your daemon is
            down or the relay needs to verify your access to a private repository.
          </p>
        </div>
      </div>
    </section>
  </div>`
  return layout({
    title: SITE_NAME,
    login,
    body,
    publicUrl,
    canonicalUrl: `${publicUrl}/`,
    jsonLd: homeJsonLd(publicUrl),
  })
}

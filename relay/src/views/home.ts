import {
  ADSENSE_CLIENT,
  ADSENSE_SLOT,
  INSTALL_URL,
  SITE_NAME,
  arrowSvg,
  html,
  icon,
  layout,
} from "../html.ts"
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
  const body = html`<div class="wrap">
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
          gh-lookout lets GitHub tell <code class="nowrap">gh-lookout.conao3.com</code> once via
          webhooks, and wakes every <code class="nowrap">gh lookout wait</code> over WebSocket the
          moment CI finishes, with zero API requests on your machine and no local daemon to run.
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
        GitHub sends each <code>workflow_run</code> webhook to
        <code>gh-lookout.conao3.com</code> once. For public repositories without the App installed,
        Lookout shares one conditional <code>ETag</code> poll per commit. Your CLI connects directly
        over WebSocket and exits with the commit's verdict.
      </p>
      <div class="flow">
        <div class="node">
          <div class="node-icon gh">${icon("github")}</div>
          <h3>GitHub</h3>
          <p>
            Sends <code>workflow_run</code> webhooks for installed repos, or answers shared
            <code>ETag</code> checks for external public OSS repos
          </p>
        </div>
        <div class="arrow">${arrowSvg}webhook / ETag</div>
        <div class="node hl">
          <div class="node-icon relay">${icon("cloud")}</div>
          <h3>gh-lookout.conao3.com</h3>
          <p>
            Stores run state per owner, evaluates the commit verdict with a Lean 4 verified model,
            and checks private repo access
          </p>
        </div>
        <div class="arrow">${arrowSvg}WebSocket</div>
        <div class="node">
          <div class="node-icon agents">${icon("cpu")}</div>
          <h3>Your agents</h3>
          <p>
            <code>gh lookout wait</code> exits 0 on success, 1 on failure, 2 on timeout, 3 with no
            CI, and 5 when approval is needed
          </p>
        </div>
      </div>
      <div class="demo">
        <div>
          <h3>What your agent runs</h3>
          <p class="muted">
            After a push, run one command. It wakes the moment every workflow on that commit
            finishes, without running a background daemon or exposing a port.
          </p>
        </div>
        <div class="term" aria-label="Example terminal session">
          <div class="term-bar"><i></i><i></i><i></i><span>agent@workstation</span></div>
          <pre><span class="p">$</span> git push
<span class="p">$</span> gh lookout wait
conao3/gh-lookout f5c4255 <span class="g">success</span>
  CI <span class="g">success</span> <span class="b">.../actions/runs/46111336090</span>
  Release <span class="g">success</span> <span class="b">.../actions/runs/46111652418</span>
<span class="p">$</span> echo $?
0</pre>
        </div>
      </div>
    </section>

    <section class="section" id="set-up">
      <div class="eyebrow">Set up</div>
      <h2>Three steps</h2>
      <p>Hosted webhook relay and WebSocket delivery, ready from any terminal.</p>
      <div class="steps">
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">1</span>Install the CLI and sign in</div>
            <p class="muted">Install the gh extension and approve the terminal in your browser.</p>
            <code class="step-code"
              >gh extension install conao3/gh-lookout<br />gh lookout login</code
            >
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">2</span>Install the GitHub App</div>
            <p class="muted">
              Install the App for private repositories and zero-API webhook updates. Public
              repositories work out of the box via shared polling.
            </p>
            <a class="btn" href="${INSTALL_URL}">${icon("github")}github.com/apps/gh-lookout</a>
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <div class="step-title"><span class="step-n">3</span>Wait for CI</div>
            <p class="muted">
              Run <code>wait</code> inside your Git checkout, or pass
              <code>OWNER/REPO SHA</code> from anywhere.
            </p>
            <code class="step-code">gh lookout wait<br />gh lookout status --head</code>
          </div>
        </div>
      </div>
    </section>

    <section class="section" id="pricing">
      <div class="eyebrow">Plans</div>
      <h2>Pricing</h2>
      <p>
        Only completed workflow runs that you wait on count. <code>queued</code> and
        <code>in_progress</code> runs are never counted.
      </p>
      <div class="plans">
        <div class="plan">
          <h3>Free</h3>
          <div class="price">$0</div>
          <ul>
            <li>${icon("check")}<span>${n(free)} completed runs per account each week</span></li>
            <li>
              ${icon("check")}<span
                >After that, results arrive ${delayMinutes} minutes late until the week ends (Monday
                00:00 UTC)</span
              >
            </li>
            <li>
              ${icon("check")}<span>Works for webhook repos and external public OSS repos</span>
            </li>
          </ul>
          ${
            login
              ? html`<a class="btn lg primary block" href="/account">Manage your account</a>`
              : html`<a class="btn lg primary block" href="/signin"
                  >${icon("github")}Sign in with GitHub</a
                >`
          }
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
      </div>
    </section>

    <section class="section" id="questions">
      <div class="eyebrow">FAQ</div>
      <h2>Questions</h2>
      <div class="faq">
        <div>
          <h3>What counts as a run?</h3>
          <p>
            One completed workflow run returned to your account while waiting. Re-waiting on the
            same run attempt does not count twice. Your GitHub account shares one weekly allowance
            of ${n(free)} completed runs across all your machines.
          </p>
        </div>
        <div>
          <h3>What about external public OSS repositories?</h3>
          <p>
            When the GitHub App is not installed on a public repository, Lookout polls GitHub on
            your behalf using your GitHub OAuth token, sharing one conditional
            <code>ETag</code> (<code>304 Not Modified</code>) loop per commit and stopping as soon
            as all waiting terminals disconnect.
          </p>
        </div>
        <div>
          <h3>How are private repositories protected?</h3>
          <p>
            Private repositories require the GitHub App to be installed. Before streaming or
            returning any private commit state, Lookout verifies that your GitHub account has read
            access to that repository.
          </p>
        </div>
        <div>
          <h3>What does Lookout keep?</h3>
          <p>
            Lookout stores recent workflow run metadata for 14 days, hashed CLI tokens (up to 20 per
            account), weekly usage counts, and your GitHub OAuth token to check private repository
            read access. Disconnecting on the account page clears your authorization and revokes all
            CLI tokens immediately.
          </p>
        </div>
      </div>
    </section>

    <aside class="ad-slot" aria-label="Advertisements">
      <span class="ad-slot-label">Advertisements</span>
      <ins
        class="adsbygoogle"
        style="display:block"
        data-ad-client="${ADSENSE_CLIENT}"
        data-ad-slot="${ADSENSE_SLOT}"
        data-ad-format="auto"
        data-full-width-responsive="true"
      ></ins>
    </aside>
  </div>`
  return layout({
    title: `Wait for GitHub Actions from your terminal | ${SITE_NAME}`,
    login,
    body,
    publicUrl,
    canonicalUrl: `${publicUrl}/`,
    jsonLd: homeJsonLd(publicUrl),
  })
}

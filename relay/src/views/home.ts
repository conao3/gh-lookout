import { type Html, INSTALL_URL, REPO_URL, arrowSvg, html, icon, layout } from "../html.ts"

export interface HomeSettings {
  free: number
  delayMinutes: number
  login: string | null
}

const n = (value: number) => value.toLocaleString("en-US")

export function homePage({ free, delayMinutes, login }: HomeSettings): Html {
  const body = html` <div class="wrap">
    <section class="hero">
      <div>
        <span class="label accent">GitHub Actions → your agents</span>
        <h1>Know when CI finishes.<br />Stop polling GitHub.</h1>
        <p class="lead">
          gh-lookout receives GitHub's <code>workflow_run</code> webhooks and wakes every
          <code class="nowrap">gh lookout wait</code> on your machines. Agents waiting for CI make
          no API calls, so they never use up your rate limit.
        </p>
        <div class="actions">
          <a class="btn lg primary" href="${INSTALL_URL}"
            >${icon("github")}Install the GitHub App</a
          >
          <a class="btn lg" href="${REPO_URL}#readme">Read the docs</a>
        </div>
        <p class="fine">
          Free for ${n(free)} completed runs a month · No limit for sponsors · Apache-2.0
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
    </section>

    <section class="steps" aria-label="Set up in three steps">
      <div class="box">
        <div class="box-body">
          <div class="step-title"><span class="step-n">1</span>Install the GitHub App</div>
          <p class="muted">Pick the repositories to watch. It reads Actions and metadata only.</p>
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
          <div class="step-title"><span class="step-n">3</span>Register its URL</div>
          <p class="muted">
            Sign in with GitHub, enter <code>https://…/relay</code> and save the secret you get.
          </p>
          ${
            login
              ? html`<a class="btn dark" href="/account">Go to your account</a>`
              : html`<a class="btn dark" href="/signin">${icon("github")}Sign in with GitHub</a>`
          }
        </div>
      </div>
    </section>

    <section class="section" id="how-it-works">
      <div class="eyebrow">Architecture</div>
      <h2>How it works</h2>
      <p>
        GitHub sends each workflow run to the relay once. The relay forwards it to your daemon, and
        every agent waiting on that commit wakes up.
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
            <li>
              ${icon("check")}<span>${n(free)} completed runs per installation each month</span>
            </li>
            <li>
              ${icon("check")}<span
                >After that, deliveries arrive ${delayMinutes} minutes late until the month ends
                (UTC)</span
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
            One completed workflow run. A rerun counts again. Runs are counted per installation, so
            each account or organization has its own ${n(free)}.
          </p>
        </div>
        <div>
          <h3>What does the relay keep?</h3>
          <p>
            Your endpoint, a secret, this month's count, the last 50 deliveries and the ones waiting
            to be sent. The App can read Actions and metadata only, never your code.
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
            Only when your daemon is down. A delayed delivery is sent ${delayMinutes} minutes after
            GitHub sent it, and retried like any other.
          </p>
        </div>
      </div>
    </section>
  </div>`
  return layout({ title: "gh-lookout relay", login, body })
}

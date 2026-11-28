import type { DeliveryRecord, Overview } from "../core.ts"
import { type Html, INSTALL_URL, html, icon, layout } from "../html.ts"
import type { SessionInstallation } from "../session.ts"

export interface Flash {
  tone: "ok" | "attention" | "bad"
  text: string
}

export interface AccountEntry {
  installation: SessionInstallation
  overview: Overview
  flash: Flash | null
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const pad = (value: number) => String(value).padStart(2, "0")
const n = (value: number) => value.toLocaleString("en-US")

/** `Nov 28 05:25:52` in UTC. */
export function utcTime(ms: number): string {
  const d = new Date(ms)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

/** `Dec 1, 00:00 UTC`, the start of the month after `month` (`YYYY-MM`). */
export function resetsAt(month: string): string {
  const [year, mon] = month.split("-").map(Number)
  const next = new Date(Date.UTC(year ?? 1970, mon ?? 1, 1))
  return `${MONTHS[next.getUTCMonth()]} ${next.getUTCDate()}, 00:00 UTC`
}

export function flashBox(flash: Flash): Html {
  return html`<div class="flash ${flash.tone}" role="status">
    ${icon(flash.tone === "ok" ? "check" : "alert")}
    <div>${flash.text}</div>
  </div>`
}

function statusLabel(status: string): Html {
  const tone = status === "completed" ? "ok" : status === "in_progress" ? "attention" : "gray"
  return html`<span class="label ${tone}">${status}</span>`
}

function resultCell(record: DeliveryRecord): Html {
  switch (record.result) {
    case "delivered":
      return html`delivered`
    case "queued":
      return record.dueAt > record.receivedAt
        ? html`<span class="label attention">due ${utcTime(record.dueAt).slice(-8, -3)}</span>`
        : html`<span class="label gray">sending</span>`
    case "retrying":
      return html`<span class="label bad">retrying · ${record.attempts} tries</span>`
    default:
      return html`<span class="label bad">dropped</span>`
  }
}

function recordsTable(records: DeliveryRecord[], delayMinutes: number): Html {
  if (records.length === 0) {
    return html`<div class="empty">
      No deliveries yet. They appear here when a workflow runs in a repository the App can see.
    </div>`
  }
  return html`<div class="table-wrap">
    <table class="dt">
      <thead>
        <tr>
          <th>Time (UTC)</th>
          <th>Repository</th>
          <th>Commit</th>
          <th>Workflow</th>
          <th>Status</th>
          <th>Delay</th>
          <th class="r">Result</th>
        </tr>
      </thead>
      <tbody>
        ${records.map(
          (r) =>
            html`<tr>
              <td class="mono num">${utcTime(r.receivedAt)}</td>
              <td>${r.repo}</td>
              <td class="mono">${r.sha.slice(0, 7)}</td>
              <td>${r.workflow}</td>
              <td>${statusLabel(r.status)}</td>
              <td>${r.delayed ? `${delayMinutes} min` : "none"}</td>
              <td class="r">${resultCell(r)}</td>
            </tr>`,
        )}
      </tbody>
    </table>
  </div>`
}

function hidden(installation: SessionInstallation): Html {
  return html`<input type="hidden" name="installation" value="${installation.id}" />`
}

function registerForm(installation: SessionInstallation): Html {
  return html`<div class="box">
    <div class="box-body">
      <h3>Register your daemon</h3>
      <p class="muted">
        The relay forwards this installation's workflow runs to your daemon's
        <code>POST /relay</code>.
      </p>
      <form method="post" action="/account/register">
        ${hidden(installation)}
        <div class="field">
          <label for="endpoint-${installation.id}">Daemon endpoint</label>
          <input
            id="endpoint-${installation.id}"
            name="endpoint"
            type="url"
            required
            pattern="https://.*"
            placeholder="https://machine.tailnet.ts.net:10000/relay"
            autocomplete="off"
          />
          <span class="hint"
            >HTTPS only. With Tailscale:
            <code>tailscale funnel --https=10000 --bg http://127.0.0.1:8765</code></span
          >
        </div>
        <button class="btn primary" type="submit">Register</button>
      </form>
    </div>
  </div>`
}

function installationSection(entry: AccountEntry): Html {
  const { installation, overview: o, flash } = entry
  const scope = installation.allRepositories ? "All repositories" : "Selected repositories"
  const head = html`<div class="page-head">
    <h2>${installation.account.login}</h2>
    ${o.registration ? html`<span class="label ok">Active</span>` : html`<span class="label gray">Not registered</span>`}
    ${o.sponsor ? html`<span class="label sponsors">Sponsor</span>` : html`<span class="label gray">Free</span>`}
    <span class="spacer"></span><span class="small muted">${scope}</span>
  </div>`
  if (!o.registration) {
    return html`<section class="installation">
      ${head}${flash ? flashBox(flash) : ""}${registerForm(installation)}
    </section>`
  }
  const failing = o.records.find((r) => r.result === "retrying")
  const banners = [
    flash ? flashBox(flash) : "",
    o.delayed
      ? html`<div class="flash attention">
          ${icon("alert")}
          <div>
            <b
              >Deliveries are ${Math.round(o.delaySeconds / 60)} minutes late until
              ${resetsAt(o.month).replace(", 00:00 UTC", "")}.</b
            >
            This installation passed ${n(o.free)} completed runs this month.
            <a href="https://github.com/sponsors/conao3">Sponsor conao3</a> to remove the delay.
          </div>
        </div>`
      : "",
    failing
      ? html`<div class="flash bad">
          ${icon("alert")}
          <div>
            <b>Your daemon did not answer.</b> ${o.queue.size}
            ${o.queue.size === 1 ? "delivery is" : "deliveries are"}
            waiting${o.queue.nextAt ? html`; next try at ${utcTime(o.queue.nextAt).slice(-8, -3)} UTC` : ""}.
            Deliveries older than 3 days are dropped; <code>gh lookout serve</code> fetches missed
            runs when it starts.
          </div>
          <form method="post" action="/account/retry">
            ${hidden(installation)}<button class="btn" type="submit">Retry now</button>
          </form>
        </div>`
      : "",
  ]
  const over = o.count > o.free
  return html`<section class="installation">
    ${head} ${banners}
    <div class="acct">
      <div class="side">
        <div class="box">
          <div class="box-body kv">
            <span class="muted">Endpoint</span>
            <form
              id="endpoint-form-${installation.id}"
              class="endpoint-form"
              method="post"
              action="/account/endpoint"
            >
              ${hidden(installation)}
              <input
                class="mono"
                type="url"
                name="endpoint"
                required
                pattern="https://.*"
                value="${o.registration.endpoint}"
                aria-label="Daemon endpoint"
              />
            </form>
            <button class="btn" type="submit" form="endpoint-form-${installation.id}">Save</button>
            <span class="muted">Secret</span>
            <span class="value muted"
              >64
              characters${o.registration.registeredAt ? `, registered ${utcTime(o.registration.registeredAt)} UTC` : ""}</span
            >
            <form class="inline" method="post" action="/account/rotate">
              ${hidden(installation)}<button class="btn" type="submit">Rotate</button>
            </form>
            <span class="muted">Test</span>
            <span class="value muted">Send a signed ping and see what your daemon answers</span>
            <form class="inline" method="post" action="/account/test">
              ${hidden(installation)}<button class="btn" type="submit">Send a test delivery</button>
            </form>
          </div>
        </div>
        <div class="box">
          <div class="box-head">
            Recent deliveries<span class="spacer"></span
            ><span class="small muted">last ${o.records.length} of up to 50</span>
          </div>
          ${recordsTable(o.records, Math.round(o.delaySeconds / 60))}
        </div>
      </div>
      <div class="side">
        <div class="box">
          <div class="box-body">
            <div class="step-title">
              This month<span class="spacer"></span
              ><span class="small muted">Resets ${resetsAt(o.month)}</span>
            </div>
            <div class="big num">${n(o.count)} <small>of ${n(o.free)} completed runs</small></div>
            <progress
              class="meter${over ? " over" : ""}"
              max="${o.free}"
              value="${Math.min(o.count, o.free)}"
            >
              ${n(o.count)} of ${n(o.free)}
            </progress>
            <p class="small muted">
              ${o.sponsor ? "Sponsors are never delayed." : `Over ${n(o.free)}, deliveries arrive ${Math.round(o.delaySeconds / 60)} minutes late until the month ends.`}
            </p>
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <h3>Sponsorship</h3>
            ${
              o.sponsor
                ? html`<p class="muted">
                    ${installation.account.login} sponsors conao3. Thank you — there is no delay.
                  </p>`
                : html`<p class="muted">
                      ${installation.account.login} is not a sponsor. Sponsors have no delay.
                    </p>
                    <a class="btn sponsor" href="https://github.com/sponsors/conao3"
                      >${icon("heart")}Sponsor from $4 a month</a
                    >`
            }
          </div>
        </div>
        <div class="box">
          <div class="box-body">
            <h3>Remove</h3>
            <p class="muted">
              Stop forwarding and delete the queue and the records. Uninstalling the App does the
              same.
            </p>
            <form class="inline" method="post" action="/account/unregister">
              ${hidden(installation)}<button class="btn danger" type="submit">Unregister</button>
            </form>
          </div>
        </div>
      </div>
    </div>
  </section>`
}

export function accountPage(login: string, entries: AccountEntry[], flash: Flash | null): Html {
  const body = entries.length
    ? html`<div class="wrap">
        ${flash ? html`<div class="top-flash">${flashBox(flash)}</div>` : ""}${entries.map(installationSection)}
      </div>`
    : noInstallation()
  return layout({ title: "Account · gh-lookout relay", login, body })
}

function noInstallation(): Html {
  return html`<div class="wrap">
    <div class="errors">
      <div class="box">
        <div class="box-body">
          <h1>Install the App first</h1>
          <p class="muted">
            Your account has no installation of the gh-lookout GitHub App. Install it, choose
            repositories, and sign in again.
          </p>
          <a class="btn primary" href="${INSTALL_URL}">${icon("github")}Install the GitHub App</a>
        </div>
      </div>
    </div>
  </div>`
}

export function secretPage(
  login: string,
  account: string,
  endpoint: string,
  secret: string,
  installation: number,
  rotated: boolean,
): Html {
  const body = html`<div class="wrap">
    <div class="narrow">
      ${flashBox({
        tone: "ok",
        text: rotated
          ? `The secret for ${account} was replaced. The old one no longer works.`
          : `Deliveries for ${account} now go to ${endpoint}.`,
      })}
      <h1>Save the relay secret</h1>
      <p>
        It is shown only once. Your daemon uses it to check that deliveries come from the relay.
      </p>
      <div class="field">
        <label for="secret">Secret</label>
        <div class="copy-row">
          <input id="secret" class="mono" type="text" readonly value="${secret}" />
          <button class="btn" type="button" data-copy="secret">
            ${icon("copy")}<span data-copy-label>Copy</span>
          </button>
        </div>
      </div>
      <div class="field">
        <span class="field-label">Then run on the daemon's host</span>
        <div class="term">
          <pre
            id="setup-commands"
          ><span class="p">$</span> install -m 600 /dev/stdin ~/.config/gh-lookout/relay-secret
<span class="c">  (paste the secret, then press Ctrl-D)</span>
<span class="p">$</span> cat &gt;&gt; ~/.config/gh-lookout/config.toml &lt;&lt;EOF
[relay]
secret_file = "$HOME/.config/gh-lookout/relay-secret"
EOF
<span class="p">$</span> systemctl --user restart gh-lookout</pre>
        </div>
        <span class="hint"
          >Skip the second command if your config already has a <code>[relay]</code> section.</span
        >
      </div>
      <div class="form-actions">
        <form class="inline" method="post" action="/account/test">
          <input type="hidden" name="installation" value="${installation}" /><button
            class="btn primary"
            type="submit"
          >
            Send a test delivery
          </button>
        </form>
        <a class="btn" href="/account">Go to my account</a>
      </div>
    </div>
  </div>`
  return layout({ title: "Save the relay secret · gh-lookout relay", login, body })
}

export function errorPage(
  login: string | null,
  title: string,
  message: string,
  action: Html,
): Html {
  const body = html`<div class="wrap">
    <div class="errors">
      <div class="box">
        <div class="box-body">
          <h1>${title}</h1>
          <p class="muted">${message}</p>
          ${action}
        </div>
      </div>
    </div>
  </div>`
  return layout({ title: `${title} · gh-lookout relay`, login, body })
}

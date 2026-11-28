import type { DeliveryRecord, Overview, Usage } from "../core.ts"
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

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/** `Mon Nov 30`, the Monday after the week that starts on `week` (`YYYY-MM-DD`). */
export function weekEnds(week: string): string {
  const next = new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000)
  return `${DAYS[next.getUTCDay()]} ${MONTHS[next.getUTCMonth()]} ${next.getUTCDate()}`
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
      return html`<span class="label bad">retrying, ${record.attempts} tries</span>`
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
    <table class="dt dl">
      <thead>
        <tr>
          <th>Workflow</th>
          <th>Status</th>
          <th>Delay</th>
          <th>Result</th>
          <th class="r">Received</th>
        </tr>
      </thead>
      <tbody>
        ${records.map(
          (r) =>
            html`<tr>
              <td>
                <div class="t">${r.workflow || "workflow"}</div>
                <div class="s"><span>${r.repo}</span><span>${r.sha.slice(0, 7)}</span></div>
              </td>
              <td>${statusLabel(r.status)}</td>
              <td>${r.delayed ? `${delayMinutes} min` : "none"}</td>
              <td>${resultCell(r)}</td>
              <td class="r time num">${utcTime(r.receivedAt)} UTC</td>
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
  return html`<section class="sec">
    <div class="subhead"><h3>Register your daemon</h3></div>
    <form class="rows" method="post" action="/account/register">
      ${hidden(installation)}
      <div class="rowi">
        <div>
          <label class="b" for="endpoint-${installation.id}">Daemon endpoint</label>
          <p>
            The relay forwards this installation's workflow runs to your daemon's
            <code>POST /relay</code>. HTTPS only; with Tailscale:
            <code>tailscale funnel --https=10000 --bg http://127.0.0.1:8765</code>
          </p>
        </div>
        <div class="ctrl">
          <input
            id="endpoint-${installation.id}"
            class="mono"
            name="endpoint"
            type="url"
            required
            pattern="https://.*"
            placeholder="https://machine.tailnet.ts.net:10000/relay"
            autocomplete="off"
          /><button class="btn primary" type="submit">Register</button>
        </div>
      </div>
    </form>
  </section>`
}

function daemonRow(installation: SessionInstallation, o: Overview): Html {
  const failing = o.records.find((r) => r.result === "retrying")
  const last = o.records.find((r) => r.result === "delivered")
  if (failing) {
    return html`<div class="rowi">
      <div>
        <b><span class="dot bad"></span>Not answering</b>
        <p>
          ${o.queue.size} ${o.queue.size === 1 ? "delivery is" : "deliveries are"}
          waiting${o.queue.nextAt ? `; next try at ${utcTime(o.queue.nextAt).slice(-8, -3)} UTC` : ""}.
          Deliveries older than 3 days are dropped.
        </p>
      </div>
      <div class="ctrl">
        <form class="inline" method="post" action="/account/retry">
          ${hidden(installation)}<button class="btn" type="submit">Retry now</button>
        </form>
      </div>
    </div>`
  }
  return html`<div class="rowi">
    <div>
      ${
        last
          ? html`<b><span class="dot"></span>Delivering</b>
              <p>
                Last delivery at ${utcTime(last.receivedAt).slice(0, -3)} UTC, with no retries
                waiting.
              </p>`
          : html`<b><span class="dot idle"></span>Waiting for a run</b>
              <p>Nothing was delivered yet. Send a test delivery to check the setup.</p>`
      }
    </div>
    <div class="ctrl">
      <form class="inline" method="post" action="/account/test">
        ${hidden(installation)}<button class="btn" type="submit">Send a test delivery</button>
      </form>
    </div>
  </div>`
}

function installationSection(entry: AccountEntry, delayMinutes: number): Html {
  const { installation, overview: o, flash } = entry
  const scope = installation.allRepositories ? "All repositories" : "Selected repositories"
  const head = html`<div class="subhead">
    <h3>${installation.account.login}</h3>
    ${o.registration ? html`<span class="label ok">Active</span>` : html`<span class="label gray">Not registered</span>`}
    <span class="spacer"></span><span class="small muted">${scope}</span>
  </div>`
  if (!o.registration) {
    return html`<section class="sec">
      ${head}${flash ? flashBox(flash) : ""}${registerForm(installation)}
    </section>`
  }
  return html`<section class="sec">
    ${head} ${flash ? flashBox(flash) : ""}
    <div class="rows">
      ${daemonRow(installation, o)}
      <form class="rowi" method="post" action="/account/endpoint">
        ${hidden(installation)}
        <div>
          <label class="b" for="endpoint-${installation.id}">Endpoint</label>
          <p>
            Where the relay sends signed <code>POST /relay</code> requests for
            ${installation.account.login}.
          </p>
        </div>
        <div class="ctrl">
          <input
            id="endpoint-${installation.id}"
            class="mono"
            type="url"
            name="endpoint"
            required
            pattern="https://.*"
            value="${o.registration.endpoint}"
          /><button class="btn" type="submit">Save</button>
        </div>
      </form>
    </div>
    <div class="box records">
      <div class="box-head">
        Recent deliveries<span class="spacer"></span
        ><span class="small muted">last ${o.records.length} of up to 50</span>
      </div>
      ${recordsTable(o.records, delayMinutes)}
    </div>
    <div class="unregister">
      <form class="inline" method="post" action="/account/unregister">
        ${hidden(installation)}<button class="btn danger" type="submit">
          Unregister ${installation.account.login}
        </button>
      </form>
      <span class="small muted"
        >Stop forwarding and delete the queue and the records. Uninstalling the App does the
        same.</span
      >
    </div>
  </section>`
}

export function accountPage(
  login: string,
  usage: Usage,
  entries: AccountEntry[],
  flash: Flash | null,
): Html {
  if (entries.length === 0) {
    return layout({ title: "Account | gh-lookout relay", login, body: noInstallation() })
  }
  const delayMinutes = Math.round(usage.delaySeconds / 60)
  const over = usage.count > usage.free
  const registered = entries.filter((e) => e.overview.registration).length
  const planLabel = usage.maintainer
    ? html`<span class="label sponsors">Maintainer</span>`
    : usage.sponsor
      ? html`<span class="label sponsors">Sponsor</span>`
      : html`<span class="label gray">Free</span>`
  const body = html`<div class="wrap">
    <div class="ph">
      <div class="inst">
        <h1>${login}</h1>
        ${planLabel} <span class="spacer"></span
        ><span class="small muted"
          >${registered} of ${entries.length} installations registered</span
        >
      </div>
    </div>
    ${flash ? flashBox(flash) : ""}
    ${
      usage.delayed
        ? html`<div class="flash attention">
            ${icon("alert")}
            <div>
              <b>Deliveries are ${delayMinutes} minutes late until ${weekEnds(usage.week)}.</b>
              Your installations passed ${n(usage.free)} completed runs this week.
              <a href="https://github.com/sponsors/conao3">Sponsor conao3</a> to remove the delay.
            </div>
          </div>`
        : ""
    }
    <div class="stats">
      <div class="stat">
        <div class="k">This week, all your installations</div>
        <div class="hero-num num">
          ${n(usage.count)}<small>of ${n(usage.free)} completed runs</small>
        </div>
        <progress
          class="meter${over ? " over" : ""}"
          max="${usage.free}"
          value="${Math.min(usage.count, usage.free)}"
        >
          ${n(usage.count)} of ${n(usage.free)}
        </progress>
        <p class="sub">
          Resets ${weekEnds(usage.week)}, 00:00 UTC.
          ${usage.sponsor ? "Never delayed." : `Over ${n(usage.free)}, deliveries arrive ${delayMinutes} minutes late.`}
        </p>
      </div>
      <div class="stat">
        <div class="k">Plan</div>
        ${
          usage.maintainer
            ? html`<div class="v">Maintainer</div>
                <p class="sub">The relay's maintainer is never delayed.</p>`
            : usage.sponsor
              ? html`<div class="v">Sponsor</div>
                  <p class="sub">${login} sponsors conao3. There is no delay.</p>`
              : html`<div class="v">Free</div>
                  <p class="sub">${login} is not a sponsor.</p>
                  <a class="btn sponsor" href="https://github.com/sponsors/conao3"
                    >${icon("heart")}Sponsor from $4 a month</a
                  >`
        }
      </div>
      <div class="stat">
        <div class="k">Relay secret</div>
        <div class="v">${usage.hasSecret ? "Set" : "Not set yet"}</div>
        <p class="sub">
          ${
            usage.hasSecret
              ? "Every installation you register signs its deliveries with this one secret."
              : "Made when you register your first installation."
          }
        </p>
      </div>
    </div>
    ${entries.map((e) => installationSection(e, delayMinutes))}
    ${
      usage.hasSecret
        ? html`<section class="sec">
            <div class="subhead danger"><h3>Danger zone</h3></div>
            <div class="rows dz">
              <div class="rowi">
                <div>
                  <b>Rotate the secret</b>
                  <p>
                    The old secret stops working at once for all your installations. Save the new
                    one on your daemon.
                  </p>
                </div>
                <div class="ctrl">
                  <form class="inline" method="post" action="/account/rotate">
                    <button class="btn danger" type="submit">Rotate secret</button>
                  </form>
                </div>
              </div>
            </div>
          </section>`
        : ""
    }
  </div>`
  return layout({ title: "Account | gh-lookout relay", login, body })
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
  secret: string,
  registered: { installation: number; account: string; endpoint: string } | null,
): Html {
  const body = html`<div class="wrap">
    <div class="narrow">
      ${flashBox({
        tone: "ok",
        text: registered
          ? `Deliveries for ${registered.account} now go to ${registered.endpoint}.`
          : "Your relay secret was replaced. The old one no longer works for any of your installations.",
      })}
      <h1>Save the relay secret</h1>
      <p>
        It is shown only once. Every installation you register signs its deliveries with it, so your
        daemon needs only this one secret.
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
        ${
          registered
            ? html`<form class="inline" method="post" action="/account/test">
                <input
                  type="hidden"
                  name="installation"
                  value="${registered.installation}"
                /><button class="btn primary" type="submit">Send a test delivery</button>
              </form>`
            : ""
        }
        <a class="btn" href="/account">Go to my account</a>
      </div>
    </div>
  </div>`
  return layout({ title: "Save the relay secret | gh-lookout relay", login, body })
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
  return layout({ title: `${title} | gh-lookout relay`, login, body })
}

import type { DeliveryRecord, Overview, Usage } from "../core.ts"
import { type Html, INSTALL_URL, html, icon, layout } from "../html.ts"
import type { StoredInstallation } from "../github.ts"

export interface Flash {
  tone: "ok" | "attention" | "bad"
  text: string
}

export interface AccountEntry {
  installation: StoredInstallation
  state: "active" | "suspended" | "deleted"
  version: number | null
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const pad = (value: number) => String(value).padStart(2, "0")
const n = (value: number) => value.toLocaleString("en-US")

export function utcTime(ms: number): string {
  const d = new Date(ms)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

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
    case "cancelled":
      return html`<span class="label gray">cancelled</span>`
    default:
      return html`<span class="label bad">dropped</span>`
  }
}

function recordsTable(records: DeliveryRecord[], delayMinutes: number): Html {
  if (records.length === 0) {
    return html`<div class="empty">Deliveries from your subscriptions will appear here.</div>`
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

function daemonSection({ endpoint, queue }: Overview): Html {
  return html`<section class="sec">
    <div class="subhead"><h3>Your daemon</h3></div>
    <div class="rows">
      <form class="rowi" method="post" action="/account/endpoint">
        <div>
          <label class="b" for="endpoint">Endpoint</label>
          <p>The HTTPS URL that receives signed <code>POST /relay</code> requests.</p>
        </div>
        <div class="ctrl">
          <input
            id="endpoint"
            class="mono"
            type="url"
            name="endpoint"
            required
            pattern="https://.*"
            maxlength="500"
            placeholder="https://machine.tailnet.ts.net:10000/relay"
            autocomplete="off"
            value="${endpoint}"
          />
          <button class="btn primary" type="submit">Save endpoint</button>
        </div>
      </form>
      ${
        endpoint
          ? html`<div class="rowi">
              <div>
                <b
                  ><span class="dot ${queue.failing ? "bad" : "idle"}"></span
                  >${queue.failing ? "Not answering" : "Delivery queue"}</b
                >
                <p>
                  ${queue.size === 0 ? "No deliveries waiting." : `${n(queue.size)} waiting${queue.nextAt === null ? "" : `, next at ${utcTime(queue.nextAt)} UTC`}.`}
                </p>
              </div>
              <div class="ctrl">
                <form class="inline" method="post" action="/account/test">
                  <button class="btn" type="submit">Send a test delivery</button>
                </form>
                <form class="inline" method="post" action="/account/retry">
                  <button class="btn" type="submit" ${queue.failing ? "" : "disabled"}>
                    Retry now
                  </button>
                </form>
              </div>
            </div>`
          : ""
      }
    </div>
  </section>`
}

function installationSection(entries: AccountEntry[], endpoint: string | null): Html {
  return html`<section class="sec">
    <div class="subhead"><h3>Installations</h3></div>
    ${
      entries.length === 0
        ? html`<div class="box">
            <div class="box-body">
              <p>
                Your GitHub account has no accessible installations. If the App is already
                installed, sign in again to update the list.
              </p>
              <div class="form-actions">
                <a class="btn" href="${INSTALL_URL}">${icon("github")}Install the GitHub App</a>
                <a class="btn" href="/signin">Sign in again</a>
              </div>
            </div>
          </div>`
        : html`<div class="rows">
            ${entries.map(({ installation, state, version }) => {
              const subscribed = version !== null
              return html`<div class="rowi">
                <div>
                  <b>${installation.account.login}</b>
                  <p>
                    ${installation.allRepositories ? "All repositories" : "Selected repositories"}${state === "suspended" ? " (suspended)" : ""}
                  </p>
                </div>
                <div class="ctrl">
                  ${
                    state === "deleted"
                      ? html`<span class="label gray">Uninstalled</span>`
                      : html`
                          ${!endpoint && !subscribed ? html`<a href="#endpoint">Save an endpoint to subscribe</a>` : ""}
                          <form
                            class="inline"
                            method="post"
                            action="/account/${subscribed ? "unsubscribe" : "subscribe"}"
                          >
                            <input type="hidden" name="installation" value="${installation.id}" />
                            <button
                              class="btn"
                              type="submit"
                              ${subscribed || (endpoint && state === "active") ? "" : "disabled"}
                            >
                              ${subscribed ? "Unsubscribe" : "Subscribe"}
                            </button>
                          </form>
                        `
                  }
                </div>
              </div>`
            })}
          </div>`
    }
  </section>`
}

export function accountPage(
  login: string,
  usage: Usage,
  overview: Overview,
  entries: AccountEntry[],
  flash: Flash | null,
): Html {
  const delayMinutes = Math.round(usage.delaySeconds / 60)
  const over = usage.count > usage.free
  const subscribed = entries.filter((entry) => entry.version !== null).length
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
          >${subscribed} of ${entries.length} installations subscribed</span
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
              Your account passed ${n(usage.free)} completed runs this week.
              <a href="https://github.com/sponsors/conao3">Sponsor conao3</a> to remove the delay.
            </div>
          </div>`
        : ""
    }
    ${
      overview.authFailed
        ? html`<div class="flash attention" role="status">
            ${icon("alert")}
            <div>
              <b>GitHub permissions need attention.</b> <a href="/signin">Sign in again</a> to
              resume private deliveries.
            </div>
          </div>`
        : ""
    }
    ${
      overview.endpointConflict
        ? html`<div class="flash attention" role="status">
            ${icon("alert")}
            <div>
              <b>Delivery paused because your installations used different endpoints.</b> Choose an
              endpoint below for all subscriptions. The saved endpoint is
              <code>${overview.endpointConflict.existing}</code>.
              ${overview.endpointConflict.account} used
              <code>${overview.endpointConflict.incoming}</code>.
            </div>
          </div>`
        : ""
    }
    <div class="stats">
      <div class="stat">
        <div class="k">This week, all your subscriptions</div>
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
              ? "The relay signs all your deliveries with this secret."
              : "Created when you save your endpoint."
          }
        </p>
      </div>
    </div>
    ${daemonSection(overview)} ${installationSection(entries, overview.endpoint)}
    <section class="sec">
      <div class="subhead">
        <h3>Recent deliveries</h3>
        <span class="small muted">Last ${overview.records.length} of up to 50</span>
      </div>
      <div class="box">${recordsTable(overview.records, delayMinutes)}</div>
    </section>
    <section class="sec">
      <div class="subhead danger"><h3>Danger zone</h3></div>
      <div class="rows dz">
        <div class="rowi">
          <div>
            <b>Rotate the secret</b>
            <p>Save the new secret on your daemon to resume deliveries.</p>
          </div>
          <div class="ctrl">
            <form class="inline" method="post" action="/account/rotate">
              <button class="btn danger" type="submit" ${usage.hasSecret ? "" : "disabled"}>
                Rotate secret
              </button>
            </form>
          </div>
        </div>
        <div class="rowi">
          <div>
            <b>Disconnect your daemon</b>
            <p>
              Remove your endpoint, subscriptions and GitHub authorization from the relay and cancel
              waiting deliveries.
            </p>
          </div>
          <div class="ctrl">
            <form class="inline" method="post" action="/account/disconnect">
              <button class="btn danger" type="submit">Disconnect daemon</button>
            </form>
          </div>
        </div>
      </div>
    </section>
  </div>`
  return layout({ title: "Account | gh-lookout relay", login, body })
}

export function secretPage(
  login: string,
  secret: string,
  endpoint: string | null,
  rotated: boolean,
): Html {
  const body = html`<div class="wrap">
    <div class="narrow">
      ${flashBox({
        tone: "ok",
        text: rotated
          ? "Your relay secret was replaced."
          : `Your daemon endpoint was saved as ${endpoint}.`,
      })}
      <h1>Save the relay secret</h1>
      <p>The relay shows this secret once and uses it to sign all deliveries to your daemon.</p>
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
          endpoint
            ? html`<form class="inline" method="post" action="/account/test">
                <button class="btn primary" type="submit">Send a test delivery</button>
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

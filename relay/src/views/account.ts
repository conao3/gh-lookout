import { type Html, INSTALL_URL, html, icon, layout } from "../html.ts"
import type { CliToken, Usage } from "../user.ts"

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const n = (value: number) => value.toLocaleString("en-US")

export function weekEnds(week: string): string {
  const next = new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000)
  return `${DAYS[next.getUTCDay()]} ${MONTHS[next.getUTCMonth()]} ${next.getUTCDate()}`
}

function dateLabel(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function flashBox(tone: "ok" | "attention" | "bad", text: string): Html {
  return html`<div class="flash ${tone}" role="status">
    ${icon(tone === "ok" ? "check" : "alert")}
    <div>${text}</div>
  </div>`
}

export function accountPage(login: string, usage: Usage, tokens: (CliToken & { id: string })[]) {
  const delayMinutes = Math.round(usage.delaySeconds / 60)
  const over = usage.count > usage.free
  const planLabel = usage.maintainer
    ? html`<span class="label sponsors">Maintainer</span>`
    : usage.sponsor
      ? html`<span class="label sponsors">Sponsor</span>`
      : html`<span class="label gray">Free</span>`
  const body = html`<div class="wrap">
    <div class="ph">
      <div class="inst">
        <h1>${login}</h1>
        ${planLabel}
        <span class="spacer"></span>
        <a class="btn" href="${INSTALL_URL}">${icon("github")}Configure GitHub App</a>
      </div>
    </div>
    ${
      usage.delayed
        ? html`<div class="flash attention">
            ${icon("alert")}
            <div>
              <b>Results are ${delayMinutes} minutes late until ${weekEnds(usage.week)}.</b>
              Your account passed ${n(usage.free)} completed runs this week.
              <a href="https://github.com/sponsors/conao3">Sponsor conao3</a> to remove the delay.
            </div>
          </div>`
        : ""
    }
    <div class="stats">
      <div class="stat">
        <div class="k">This week</div>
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
          ${usage.sponsor ? "Never delayed." : `Over ${n(usage.free)}, results arrive ${delayMinutes} minutes late.`}
        </p>
      </div>
      <div class="stat">
        <div class="k">Plan</div>
        ${
          usage.maintainer
            ? html`<div class="v">Maintainer</div>
                <p class="sub">The service maintainer is never delayed.</p>`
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
        <div class="k">CLI tokens</div>
        <div class="v num">${tokens.length} <small class="muted">/ 20 active</small></div>
        <p class="sub">
          Run <code>gh lookout login</code> on each machine, or create a named token below.
        </p>
      </div>
    </div>

    <section class="sec">
      <div class="subhead">
        <h3>CLI tokens</h3>
        <span class="small muted"
          >Used by <code>gh lookout wait</code> and <code>status</code></span
        >
      </div>
      <div class="rows">
        <form class="rowi" method="post" action="/account/tokens/create">
          <div>
            <label class="b" for="token-label">Create a token manually</label>
            <p>
              For headless scripts or CI where you prefer passing a token via
              <code>gh lookout login --with-token</code>.
            </p>
          </div>
          <div class="ctrl">
            <input
              id="token-label"
              type="text"
              name="label"
              required
              maxlength="80"
              placeholder="workstation"
              autocomplete="off"
            />
            <button class="btn primary" type="submit">Create token</button>
          </div>
        </form>
        ${
          tokens.length === 0
            ? html`<div class="empty">
                No active CLI tokens yet. Run <code>gh lookout login</code> in your terminal.
              </div>`
            : tokens.map(
                (token) =>
                  html`<div class="rowi">
                    <div>
                      <b>${token.label}</b>
                      <p>
                        Created ${dateLabel(token.createdAt)}.
                        ${token.lastUsedAt === null ? "Unused." : `Last used ${dateLabel(token.lastUsedAt)}.`}
                      </p>
                    </div>
                    <div class="ctrl">
                      <form class="inline" method="post" action="/account/tokens/revoke">
                        <input type="hidden" name="id" value="${token.id}" />
                        <button class="btn danger" type="submit" aria-label="Revoke ${token.label}">
                          Revoke
                        </button>
                      </form>
                    </div>
                  </div>`,
              )
        }
      </div>
    </section>

    <section class="sec">
      <div class="subhead danger"><h3>Danger zone</h3></div>
      <div class="rows dz">
        <div class="rowi">
          <div>
            <b>Revoke all CLI tokens</b>
            <p>Sign out every terminal using gh-lookout immediately.</p>
          </div>
          <div class="ctrl">
            <details class="confirm">
              <summary class="btn danger">Revoke all tokens</summary>
              <div class="confirm-panel">
                <p>
                  ${
                    tokens.length === 0
                      ? "There are no active CLI tokens to revoke."
                      : `Revoke all ${tokens.length} active CLI ${tokens.length === 1 ? "token" : "tokens"}?`
                  }
                </p>
                <form class="inline" method="post" action="/account/tokens/revoke-all">
                  <button
                    class="btn danger solid"
                    type="submit"
                    ${tokens.length === 0 ? "disabled" : ""}
                  >
                    Confirm revoke all
                  </button>
                </form>
              </div>
            </details>
          </div>
        </div>
        <div class="rowi">
          <div>
            <b>Disconnect GitHub</b>
            <p>Clear your GitHub authorization, permission cache, and all CLI tokens.</p>
          </div>
          <div class="ctrl">
            <details class="confirm">
              <summary class="btn danger">Disconnect GitHub</summary>
              <div class="confirm-panel">
                <p>Disconnect ${login} and revoke every CLI token?</p>
                <form class="inline" method="post" action="/account/disconnect">
                  <button class="btn danger solid" type="submit">Confirm disconnect</button>
                </form>
              </div>
            </details>
          </div>
        </div>
      </div>
    </section>
  </div>`
  return layout({ title: "Account | gh-lookout", login, body, noindex: true })
}

export function secretPage(login: string, token: string) {
  const body = html`<div class="wrap">
    <div class="narrow">
      ${flashBox("ok", "Your CLI token was created.")}
      <h1>Save your CLI token</h1>
      <p>Copy this token now. Lookout stores only its hash and will not show it again.</p>
      <div class="field">
        <label for="cli-token">CLI token</label>
        <div class="copy-row">
          <input id="cli-token" class="mono" type="text" readonly value="${token}" />
          <button class="btn" type="button" data-copy="cli-token">
            ${icon("copy")}<span data-copy-label>Copy</span>
          </button>
        </div>
      </div>
      <div class="field">
        <span class="field-label">Save it on your machine</span>
        <div class="term">
          <pre><span class="p">$</span> gh lookout login --with-token
<span class="c">  (paste the token, then press Ctrl-D)</span></pre>
        </div>
      </div>
      <div class="form-actions">
        <a class="btn primary" href="/account">Back to account</a>
      </div>
    </div>
  </div>`
  return layout({ title: "New CLI token | gh-lookout", login, body, noindex: true })
}

export function verifyPage(
  login: string,
  code: string,
  label: string | null,
  message: string | null,
  approved: boolean,
) {
  const body = html`<div class="wrap">
    <div class="narrow">
      ${message ? flashBox(approved ? "ok" : "attention", message) : ""}
      <h1>Approve CLI</h1>
      ${
        approved
          ? html`<p>You can close this tab and return to your terminal.</p>
              <div class="form-actions">
                <a class="btn" href="/account">Manage CLI tokens</a>
              </div>`
          : label
            ? html`<div class="box">
                <div class="box-body">
                  <p>
                    Confirm that your terminal shows <code>${code}</code> for
                    <strong>${label}</strong>. Approving creates a CLI token for
                    <strong>${login}</strong>.
                  </p>
                  <form method="post" action="/cli/verify">
                    <input type="hidden" name="code" value="${code}" />
                    <div class="form-actions">
                      <button class="btn primary" type="submit">Approve CLI</button>
                      <a class="btn" href="/account">Cancel</a>
                    </div>
                  </form>
                </div>
              </div>`
            : html`<div class="box">
                <div class="box-body">
                  <form method="get" action="/cli/verify">
                    <div class="field">
                      <label for="cli-code">Code from your terminal</label>
                      <input
                        id="cli-code"
                        class="mono"
                        type="text"
                        name="code"
                        placeholder="XXXX-XXXX"
                        required
                        maxlength="9"
                        autocomplete="off"
                        value="${code}"
                      />
                    </div>
                    <button class="btn primary" type="submit">Continue</button>
                  </form>
                </div>
              </div>`
      }
    </div>
  </div>`
  return layout({ title: "Approve CLI | gh-lookout", login, body, noindex: true })
}

export function errorPage(login: string | null, title: string, message: string) {
  const body = html`<div class="wrap">
    <div class="errors">
      <div class="box">
        <div class="box-body">
          <h1>${title}</h1>
          <p class="muted">${message}</p>
          <a class="btn" href="/">Home</a>
        </div>
      </div>
    </div>
  </div>`
  return layout({ title: `${title} | gh-lookout`, login, body, noindex: true })
}

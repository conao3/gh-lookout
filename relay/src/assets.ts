import avatar from "./assets/icon.jpg"
export { avatar }
export const STYLE = `:root {
  color-scheme: light dark;
  --fg: #1f2328; --fg-muted: #59636e; --bg: #ffffff; --bg-muted: #f6f8fa; --bg-inset: #0d1117;
  --border: #d1d9e0; --border-muted: #d1d9e0b3;
  --accent: #0969da; --accent-bg: #ddf4ff; --accent-border: #54aeff66;
  --success: #1a7f37; --success-btn: #1f883d; --success-bg: #dafbe1; --success-border: #4ac26b66;
  --attention: #9a6700; --attention-bg: #fff8c5; --attention-border: #d4a72c66;
  --danger: #d1242f; --danger-bg: #ffebe9; --danger-border: #ff818266;
  --sponsors: #bf3989; --sponsors-bg: #ffeff7; --sponsors-border: #ff80c866;
  --done: #8250df; --done-bg: #fbefff;
  --emphasis: #25292e; --on-emphasis: #ffffff;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --fg: #f0f6fc; --fg-muted: #9198a1; --bg: #0d1117; --bg-muted: #151b23; --bg-inset: #010409;
    --border: #3d444d; --border-muted: #3d444db3;
    --accent: #4493f8; --accent-bg: #388bfd1a; --accent-border: #388bfd66;
    --success: #3fb950; --success-btn: #238636; --success-bg: #2ea04326; --success-border: #2ea04366;
    --attention: #d29922; --attention-bg: #bb800926; --attention-border: #bb800966;
    --danger: #f85149; --danger-bg: #f851491a; --danger-border: #f8514966;
    --sponsors: #db61a2; --sponsors-bg: #db61a21a; --sponsors-border: #db61a266;
    --done: #ab7df8; --done-bg: #ab7df81a;
    --emphasis: #f0f6fc; --on-emphasis: #0d1117;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; min-height: 100svh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
  font-family: var(--sans); font-size: 1rem; line-height: 1.6; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3 { line-height: 1.25; }
code, .code { font-family: var(--mono); font-size: 0.875rem; background: var(--bg-muted); border: 1px solid var(--border-muted);
  border-radius: 6px; padding: 1px 5px; overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
.mono { font-family: var(--mono); }
.muted { color: var(--fg-muted); }
.small { font-size: 0.875rem; }
.num { font-variant-numeric: tabular-nums; }
.icon { width: 16px; height: 16px; flex: 0 0 16px; fill: currentColor; vertical-align: -3px; }

.wrap { width: 100%; max-width: 1280px; margin: 0 auto; padding: 0 40px; }
.nav { border-bottom: 1px solid var(--border); }
.nav .wrap { height: 64px; display: flex; align-items: center; gap: 24px; }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 1.125rem; color: var(--fg); white-space: nowrap; }
.brand:hover { text-decoration: none; }
.brand svg { width: 24px; height: 24px; }
.brand small { font-weight: 500; font-size: 0.8125rem; color: var(--fg-muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 6px; }
.nav-links { display: flex; gap: 24px; }
.nav-links a { color: var(--fg); }
.spacer { flex: 1; }
.nav-user { display: flex; align-items: center; gap: 12px; }
.menu { display: none; position: relative; }
.menu summary { list-style: none; cursor: pointer; }
.menu summary::-webkit-details-marker { display: none; }
.menu-panel { position: absolute; right: 0; top: 44px; z-index: 10; min-width: 200px; background: var(--bg); border: 1px solid var(--border);
  border-radius: 12px; padding: 8px; box-shadow: 0 8px 24px rgba(66,74,83,.12); display: grid; }
.menu-panel a, .menu-panel button { color: var(--fg); padding: 10px 12px; border-radius: 6px; border: 0; background: none; font: inherit; font-size: 0.9375rem; text-align: left; cursor: pointer; width: 100%; }
.menu-panel a:hover, .menu-panel button:hover { background: var(--bg-muted); text-decoration: none; }
.menu-panel form { margin: 0; }
.menu-panel hr { border: 0; border-top: 1px solid var(--border); margin: 4px 0; width: 100%; }

.btn { height: 36px; padding: 0 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-muted); color: var(--fg);
  font: inherit; font-size: 0.9375rem; font-weight: 500; display: inline-flex; align-items: center; justify-content: center; gap: 8px; white-space: nowrap; cursor: pointer; }
.btn:hover { text-decoration: none; filter: brightness(0.97); }
.btn:disabled { cursor: default; opacity: 0.6; }
.btn.lg { height: 44px; padding: 0 20px; font-size: 1rem; }
.btn.primary { background: var(--success-btn); border-color: rgba(31,35,40,.15); color: #ffffff; }
.btn.dark { background: var(--emphasis); border-color: var(--emphasis); color: var(--on-emphasis); }
.btn.danger { color: var(--danger); }
.btn.danger.solid { background: var(--danger); border-color: rgba(31,35,40,.15); color: #ffffff; }
.btn.sponsor { color: var(--sponsors); }
.btn.block { width: 100%; }
form.inline { display: inline; margin: 0; }
.confirm { position: relative; }
.confirm summary { list-style: none; }
.confirm summary::-webkit-details-marker { display: none; }
.confirm[open] > summary { background: var(--danger-bg); border-color: var(--danger-border); }
.confirm-panel { margin-top: 8px; padding: 12px; border: 1px solid var(--danger-border); border-radius: 6px; background: var(--bg-muted); display: flex; align-items: center; justify-content: flex-end; gap: 12px; flex-wrap: wrap; }
.confirm-panel p { margin: 0; font-size: 0.875rem; color: var(--fg); }

.label { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border-radius: 999px; border: 1px solid; font-size: 0.8125rem; font-weight: 500; white-space: nowrap; }
.label.ok { color: var(--success); border-color: var(--success-border); background: var(--success-bg); }
.label.attention { color: var(--attention); border-color: var(--attention-border); background: var(--attention-bg); }
.label.bad { color: var(--danger); border-color: var(--danger-border); background: var(--danger-bg); }
.label.accent { color: var(--accent); border-color: var(--accent-border); background: var(--accent-bg); }
.label.gray { color: var(--fg-muted); border-color: var(--border); background: var(--bg-muted); }
.label.sponsors { color: var(--sponsors); border-color: var(--sponsors-border); background: var(--sponsors-bg); }

.flash { border: 1px solid; border-radius: 6px; padding: 12px 16px; display: flex; gap: 12px; align-items: flex-start; margin: 0 0 16px; }
.flash .icon { margin-top: 2px; vertical-align: 0; }
.flash > div { flex: 1; }
.flash.ok { background: var(--success-bg); border-color: var(--success-border); }
.flash.ok .icon { color: var(--success); }
.flash.attention { background: var(--attention-bg); border-color: var(--attention-border); }
.flash.attention .icon { color: var(--attention); }
.flash.bad { background: var(--danger-bg); border-color: var(--danger-border); }
.flash.bad .icon { color: var(--danger); }

.box { border: 1px solid var(--border); border-radius: 6px; background: var(--bg); }
.box-head { padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--bg-muted); border-radius: 6px 6px 0 0;
  display: flex; align-items: center; gap: 8px; font-weight: 600; }
.box-body { padding: 16px; }
.box-body h3 { margin: 0 0 6px; font-size: 1.0625rem; }
.box-body p { margin: 0 0 12px; }

.term { background: var(--bg-inset); color: #e6edf3; border-radius: 12px; font-family: var(--mono); font-size: 0.875rem; line-height: 1.6; overflow: hidden; border: 1px solid #30363d; }
.term-bar { height: 36px; display: flex; align-items: center; gap: 6px; padding: 0 12px; border-bottom: 1px solid #30363d; color: #9198a1; font-size: 0.8125rem; }
.term-bar i { width: 10px; height: 10px; border-radius: 50%; background: #30363d; display: inline-block; }
.term-bar span { margin-left: 8px; }
.term pre { margin: 0; padding: 14px 16px; overflow-x: auto; }
.term .p, .term .c { color: #9198a1; } .term .g { color: #3fb950; } .term .b { color: #4493f8; }

.hero { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 520px); gap: 48px; padding: 80px 0 0; align-items: start; }
.hero h1 { font-size: 2.5rem; margin: 16px 0; letter-spacing: -0.01em; }
.lead { font-size: 1.125rem; color: var(--fg-muted); margin: 0 0 24px; max-width: 560px; }
.answer { font-size: 1.125rem; margin: 0 0 24px; max-width: 560px; padding: 0 0 0 16px; border-left: 3px solid var(--success-btn); }
.actions { display: flex; gap: 12px; flex-wrap: wrap; margin: 0 0 16px; }
.fine { font-size: 0.8125rem; color: var(--fg-muted); margin: 0; }
.chart { margin: 0; border: 1px solid var(--border); border-radius: 12px; padding: 24px; display: grid; gap: 20px; }
.chart figcaption { font-weight: 600; margin: 0 0 12px; }
.chart-row { display: grid; grid-template-columns: 128px minmax(0, 1fr) 56px; gap: 12px; align-items: center; }
.chart-name code { font-size: 0.875rem; }
.chart-track { position: relative; height: 24px; background: var(--bg-muted); border-radius: 4px; }
.chart-bar { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 4px; }
.chart-bar.over { width: 90%; background: var(--danger); }
.chart-bar.zero { width: 2px; background: var(--success-btn); }
.chart-limit { position: absolute; left: 62.5%; top: -6px; bottom: -6px; border-left: 2px dashed var(--fg); }
.chart-limit-label { position: absolute; left: 62.5%; top: -24px; transform: translateX(-50%); font-size: 0.8125rem; color: var(--fg-muted); white-space: nowrap; }
.chart-value { font-weight: 600; text-align: right; }
.chart-note { margin: 0; font-size: 0.875rem; color: var(--fg-muted); }
.demo { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 560px); gap: 48px; align-items: center; margin-top: 48px; }
.demo h3 { margin: 0 0 8px; font-size: 1.125rem; }
.demo p { margin: 0; }
.section .steps { padding-top: 0; }
.steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; padding: 64px 0 0; }
.steps .box { background: var(--bg-muted); border-color: transparent; border-radius: 12px; }
.steps .box-body { padding: 24px; }
.step-title { display: flex; gap: 10px; align-items: center; margin: 0 0 8px; font-weight: 600; }
.step-n { width: 26px; height: 26px; border-radius: 50%; background: var(--emphasis); color: var(--on-emphasis); font-size: 0.8125rem; font-weight: 600;
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 24px; }
.step-code { display: block; padding: 8px 10px; font-size: 0.875rem; line-height: 1.6; }
.section { padding: 96px 0 0; }
.eyebrow { font-size: 0.8125rem; font-weight: 600; color: var(--accent); margin: 0 0 8px; }
.section > h2 { font-size: 1.625rem; margin: 0 0 8px; }
.section > p { margin: 0 0 32px; color: var(--fg-muted); font-size: 1.125rem; max-width: 720px; }
.flow { display: flex; align-items: stretch; }
.node { flex: 1 1 0; min-width: 0; border: 1px solid var(--border); border-radius: 12px; padding: 24px; }
.node.hl { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.node h3 { margin: 8px 0 4px; font-size: 1.125rem; }
.node p { margin: 0; color: var(--fg-muted); }
.node-icon { width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; }
.node-icon .icon { width: 20px; height: 20px; vertical-align: 0; }
.node-icon.gh { background: var(--emphasis); color: var(--on-emphasis); }
.node-icon.relay { background: var(--accent-bg); color: var(--accent); }
.node-icon.daemon { background: var(--success-bg); color: var(--success); }
.node-icon.agents { background: var(--done-bg); color: var(--done); }
.arrow { flex: 0 0 72px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; color: var(--fg-muted); font-size: 0.8125rem; text-align: center; }
.arrow svg { width: 48px; height: 12px; }
.plans { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; max-width: 840px; }
.plan { border: 1px solid var(--border); border-radius: 12px; padding: 32px; display: flex; flex-direction: column; gap: 16px; }
.plan.hl { border-color: var(--sponsors); box-shadow: 0 0 0 1px var(--sponsors); }
.plan h3 { margin: 0; font-size: 1.375rem; display: flex; align-items: center; gap: 8px; }
.price { font-size: 2rem; font-weight: 600; line-height: 1.25; }
.price small { font-size: 1rem; font-weight: 400; color: var(--fg-muted); }
.plan ul { margin: 0 0 8px; padding: 0; list-style: none; display: grid; gap: 8px; flex: 1; }
.plan li { display: flex; gap: 8px; }
.plan li .icon { color: var(--success); margin-top: 2px; vertical-align: 0; }
.faq { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 48px; margin-top: 24px; }
.faq h3 { margin: 0 0 4px; font-size: 1.0625rem; }
.faq p { margin: 0; color: var(--fg-muted); }
.byline { color: var(--fg-muted); font-size: 0.875rem; margin-left: -14px; white-space: nowrap; }
.footer { background: var(--bg-muted); margin-top: auto; border-top: 1px solid var(--border); }
.footer .wrap { align-items: center; justify-content: space-between; padding-top: 24px; padding-bottom: 24px; display: flex; gap: 24px; flex-wrap: wrap; font-size: 0.875rem; color: var(--fg-muted); }
.footer-profile { display: flex; align-items: center; gap: 14px; }
.footer-profile img { border-radius: 50%; }
.footer-profile strong { display: block; color: var(--fg); font-size: 1rem; }
.footer-links { display: flex; flex-wrap: wrap; column-gap: 18px; row-gap: 6px; }
.footer-links + .footer-links { margin-top: 8px; }
.footer-links a { color: var(--fg); }
.ad-slot { margin: 0; padding: 12px 16px 16px; min-height: 250px; overflow: hidden; border: 1px solid var(--border); border-radius: 12px; background: var(--bg-muted); }
.ad-slot-label { display: block; margin: 0 0 8px; font-size: 0.75rem; font-weight: 600; color: var(--fg-muted); }
@media (max-width: 1100px) { .byline { display: none; } }
main { padding-bottom: 64px; }

.ph { padding: 40px 0 24px; border-bottom: 1px solid var(--border); margin: 0 0 32px; }
.inst { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.inst h1, .inst .h1 { font-size: 2rem; margin: 0; }
.stats { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr); gap: 16px; margin: 0 0 48px; }
.stat { border: 1px solid var(--border); border-radius: 12px; padding: 24px; display: flex; flex-direction: column; gap: 4px; }
.stat .btn, .stat form { align-self: flex-start; margin-top: 12px; }
.k { font-size: 0.8125rem; font-weight: 600; color: var(--fg-muted); margin: 0 0 8px; }
.v { font-size: 1.375rem; font-weight: 600; line-height: 1.25; }
.hero-num { font-size: 2.5rem; font-weight: 600; line-height: 1.1; }
.hero-num small { font-size: 1rem; font-weight: 400; color: var(--fg-muted); margin-left: 4px; }
.sub { font-size: 0.875rem; color: var(--fg-muted); margin: 4px 0 0; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--success); display: inline-block; margin-right: 8px; vertical-align: 3px; }
.dot.bad { background: var(--danger); }
.dot.idle { background: var(--fg-muted); }
.sec { margin: 0 0 48px; }
.subhead { display: flex; align-items: baseline; gap: 12px; padding: 0 0 8px; border-bottom: 1px solid var(--border); margin: 0 0 16px; }
.subhead h3 { margin: 0; font-size: 1.375rem; }
.subhead.danger h3 { color: var(--danger); }
.rows { border: 1px solid var(--border); border-radius: 6px; margin: 0; }
.rows.dz { border-color: var(--danger-border); }
.rowi { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 440px); gap: 24px; padding: 16px 24px; align-items: center; }
.rowi + .rowi { border-top: 1px solid var(--border); }
.rowi b, .rowi .b { display: block; margin: 0 0 2px; font-weight: 600; }
.rowi p { margin: 0; color: var(--fg-muted); }
.ctrl { display: flex; gap: 8px; justify-content: flex-end; }
.ctrl input { flex: 1; min-width: 0; }
progress.meter { -webkit-appearance: none; appearance: none; display: block; width: 100%; height: 8px; border-radius: 4px; border: 1px solid var(--border-muted);
  background: var(--bg-muted); overflow: hidden; margin: 12px 0 4px; color: var(--success-btn); }
progress.meter::-webkit-progress-bar { background: var(--bg-muted); }
progress.meter::-webkit-progress-value { background: var(--success-btn); }
progress.meter::-moz-progress-bar { background: var(--success-btn); }
progress.meter.over { color: var(--attention); }
progress.meter.over::-webkit-progress-value { background: var(--attention); }
progress.meter.over::-moz-progress-bar { background: var(--attention); }
.table-wrap { overflow-x: auto; }
table.dt { width: 100%; border-collapse: collapse; }
table.dt th { text-align: left; font-size: 0.8125rem; font-weight: 600; color: var(--fg-muted); height: 40px; padding: 0 16px; border-bottom: 1px solid var(--border); background: var(--bg-muted); white-space: nowrap; }
table.dt td { height: 44px; padding: 12px 16px; font-size: 0.9375rem; border-bottom: 1px solid var(--border-muted); white-space: nowrap; }
table.dt tr:last-child td { border-bottom: 0; }
table.dt .r { text-align: right; }
.dl .t { font-weight: 600; color: var(--fg); }
.dl .s { font-family: var(--mono); font-size: 0.8125rem; color: var(--fg-muted); margin-top: 2px; display: flex; gap: 12px; }
.dl .time { color: var(--fg-muted); font-size: 0.875rem; }
.empty { padding: 24px 16px; color: var(--fg-muted); text-align: center; }

.narrow { max-width: 640px; margin: 48px auto 0; }
.narrow h1 { font-size: 1.75rem; margin: 0 0 8px; }
.narrow > p { margin: 0 0 24px; color: var(--fg-muted); }
.field { display: grid; gap: 6px; margin: 0 0 16px; }
.field > label, .field > .field-label { font-weight: 600; }
input[type=text], input[type=url], select { height: 36px; border: 1px solid var(--border); border-radius: 6px; padding: 0 12px; background: var(--bg); color: var(--fg);
  font: inherit; font-size: 0.9375rem; width: 100%; min-width: 0; }
input[type=url], input.mono { font-family: var(--mono); font-size: 0.875rem; }
input:focus-visible, select:focus-visible, .btn:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.hint { font-size: 0.875rem; color: var(--fg-muted); }
.copy-row { display: flex; gap: 8px; }
.copy-row input { flex: 1; }
.form-actions { display: flex; gap: 12px; flex-wrap: wrap; }
.errors { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; max-width: 560px; margin: 64px auto 0; }
.errors h1 { font-size: 1.125rem; margin: 0 0 8px; }

@media (max-width: 1011.98px) {
  .stats { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .stats .stat:first-child { grid-column: 1 / -1; }
  .hero { grid-template-columns: minmax(0, 1fr); gap: 32px; }
  .demo { grid-template-columns: minmax(0, 1fr); gap: 24px; }
}
@media (max-width: 767.98px) {
  .wrap { padding: 0 16px; }
  .nav .wrap { height: 56px; gap: 12px; }
  .nav-links, .nav-user .signed { display: none; }
  .menu { display: block; }
  .hero { padding-top: 24px; }
  .hero h1 { font-size: 2rem; }
  .section > h2 { font-size: 1.375rem; }
  .narrow h1 { font-size: 1.5rem; }
  .chart { padding: 20px; }
  .chart-row { grid-template-columns: minmax(0, 1fr) 48px; }
  .chart-name { grid-column: 1 / -1; }
  .actions .btn { width: 100%; }
  .steps, .plans, .faq { grid-template-columns: minmax(0, 1fr); }
  .steps { padding-top: 32px; }
  .section { padding-top: 64px; }
  .steps .box-body, .node, .plan { padding: 20px; }
  .flow { flex-direction: column; }
  .arrow { flex: 0 0 auto; flex-direction: row; padding: 8px 0; }
  .arrow svg { transform: rotate(90deg); width: 24px; }
  .stats { grid-template-columns: minmax(0, 1fr); }
  .rowi { grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 16px; }
  .ctrl { justify-content: flex-start; flex-wrap: wrap; }
  .ph { padding-top: 24px; }
  .inst h1, .inst .h1 { font-size: 1.5rem; }
  .hero-num { font-size: 2rem; }
  .copy-row { flex-direction: column; }
  .copy-row input { flex: none; }
  .narrow { margin-top: 24px; }
}
`

export const SCRIPT = `document.addEventListener("click", async (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy]") : null
  if (!button) return
  const source = document.getElementById(button.getAttribute("data-copy") || "")
  if (!source) return
  const text = "value" in source ? source.value : source.textContent
  const label = button.querySelector("[data-copy-label]")
  try {
    await navigator.clipboard.writeText(text)
    if (label) label.textContent = "Copied"
  } catch {
    if ("select" in source) source.select()
    if (label) label.textContent = "Press Ctrl-C"
  }
})
if (document.querySelector(".adsbygoogle")) {
  try {
    (window.adsbygoogle = window.adsbygoogle || []).push({})
  } catch {}
}
`

// FNV-1a fingerprints are cache keys, not integrity checks.
function fingerprint(data: Uint8Array) {
  let hash = 0x811c9dc5
  for (const byte of data) hash = Math.imul(hash ^ byte, 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, "0")
}

export const avatarPath = `/assets/icon-${fingerprint(new Uint8Array(avatar))}.jpg`
export const stylePath = `/assets/style-${fingerprint(new TextEncoder().encode(STYLE))}.css`
export const scriptPath = `/assets/app-${fingerprint(new TextEncoder().encode(SCRIPT))}.js`

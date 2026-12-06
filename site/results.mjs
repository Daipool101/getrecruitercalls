// "Real results" section on the home page.
// RULE: every card must come from a REAL customer's Naukri "Profile performance" screenshot, shared with their OK.
// Never invent numbers. Copy them exactly from the screenshot (chart points may be read off the graph).
// To add a customer: add one object to RESULTS. 1 card = feature layout; 2+ cards = a row (swipe on phones).

export const RESULTS = [
  {
    // Screenshot shared by the owner on 6 Dec 2026 (name hidden). Week of 19-25 Nov 2026.
    label: "Customer A",
    score: "High",
    total90: 10180,
    trend: "13% more recruiter actions since last week",
    // +530%: owner confirmed on 6 Dec 2026 this customer's Naukri app shows +530% search results vs last month. Keep their screenshot on file.
    growth: "+530%",
    days: ["19 Nov", "20 Nov", "21 Nov", "22 Nov", "23 Nov", "24 Nov", "25 Nov"],
    points: [68, 100, 55, 1, 130, 68, 116], // read off the 7-day chart; the last value (116) is shown exactly
    note: "After our Naukri profile makeover",
  },
];

const fmt = (n) => Number(n).toLocaleString("en-IN");

function chart(r, idx) {
  const W = 320, H = 150, L = 34, R = 14, T = 26, B = 26;
  const max = Math.max(...r.points), min = 0;
  const x = (i) => L + (i * (W - L - R)) / (r.points.length - 1);
  const y = (v) => T + (1 - (v - min) / (max - min || 1)) * (H - T - B);
  const pts = r.points.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const last = r.points.length - 1;
  const ticks = [0, Math.round(max / 3), Math.round((2 * max) / 3), max];
  const id = `rc-grad-${idx}`;
  return `<svg class="rc-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Search appearances per day, ${r.days[0]} to ${r.days[last]}: ${r.points.join(", ")}">
  <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F4B13B" stop-opacity=".35"/><stop offset="1" stop-color="#F4B13B" stop-opacity="0"/></linearGradient></defs>
  ${ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="rc-grid"/><text x="${L - 8}" y="${(y(t) + 4).toFixed(1)}" class="rc-ytick">${t}</text>`).join("")}
  <polygon points="${x(0).toFixed(1)},${y(0).toFixed(1)} ${pts.join(" ")} ${x(last).toFixed(1)},${y(0).toFixed(1)}" fill="url(#${id})"/>
  <polyline points="${pts.join(" ")}" class="rc-line"/>
  ${r.points.map((v, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${i === last ? 5 : 3.5}" class="${i === last ? "rc-dot rc-dot-last" : "rc-dot"}"/>`).join("")}
  <g class="rc-tip"><rect x="${(x(last) - 22).toFixed(1)}" y="${(y(r.points[last]) - 26).toFixed(1)}" width="34" height="19" rx="5"/><text x="${(x(last) - 5).toFixed(1)}" y="${(y(r.points[last]) - 12).toFixed(1)}">${r.points[last]}</text></g>
  ${r.days.map((d, i) => `<text x="${x(i).toFixed(1)}" y="${H - 6}" class="rc-xtick">${d.split(" ")[0]}</text>`).join("")}
</svg>`;
}

function card(r, idx) {
  return `<figure class="rc-card">
  <div class="rc-top"><span class="rc-gauge" aria-hidden="true"><i></i></span><div><small>Naukri discovery score</small><b>${r.score}</b></div></div>
  <div class="rc-big"><b>${fmt(r.total90)}</b><span>search appearances in 90 days</span></div>
  <p class="rc-trend">▲ ${r.trend}</p>
  <p class="rc-sub">Last 7 days · ${r.days[0]} to ${r.days[r.days.length - 1]}</p>
  ${chart(r, idx)}
  <figcaption>${r.label} · ${r.note}</figcaption>
</figure>`;
}

export function resultsSection() {
  if (!RESULTS.length) return "";
  const single = RESULTS.length === 1;
  return `<section class="section results" id="results">
  <div class="wrap">
    <div class="section-head center">
      <span class="kicker">Real results</span>
      <h2>What happens after we fix a Naukri profile</h2>
      <p>Numbers from our customers’ own Naukri “Profile performance” page, shared with their permission. Names hidden.</p>
    </div>
    ${single
      ? `<div class="rc-feature">${card(RESULTS[0], 0)}
      <div class="rc-explain">
        <h3>${fmt(RESULTS[0].total90)} recruiter searches found this profile</h3>
        <p>Every “search appearance” is a recruiter typing a search on Naukri and seeing this profile in the results. More appearances means more profile views, and more calls.</p>
        <ul class="ticks">
          <li>Discovery score: <b>${RESULTS[0].score}</b></li>
          <li><b>${RESULTS[0].points[RESULTS[0].points.length - 1]}</b> appearances on ${RESULTS[0].days[RESULTS[0].days.length - 1]} alone</li>
          <li>${RESULTS[0].trend}</li>
        </ul>
      </div></div>`
      : `<div class="rc-row" tabindex="0" aria-label="Customer results, swipe for more">${RESULTS.map(card).join("")}</div>`}
    <p class="rc-note">Recreated from real customer screenshots for clarity. Results depend on experience, skills and the job market; no one can guarantee a job.</p>
  </div>
</section>`;
}

/** Hero (home, right side): the first real result as one polished card. Replaces the old decorative cards (6 Dec 2026). */
export function heroResult() {
  const r = RESULTS[0];
  if (!r) return "";
  const last = r.points.length - 1;
  return `<figure class="hr-wrap" aria-label="Real customer result: ${fmt(r.total90)} Naukri search appearances in 90 days">
  <div class="hr-card">
    <div class="hr-head"><span class="hr-live"><i></i>Real customer result</span></div>
    <div class="hr-score">
      <svg class="hr-gauge" viewBox="0 0 64 36" aria-hidden="true"><path d="M6 32a26 26 0 0 1 52 0" class="hr-g-bg"/><path d="M6 32a26 26 0 0 1 52 0" class="hr-g-fg"/></svg>
      <div><small>Naukri discovery score</small><b>${r.score}</b></div>
    </div>
    <div class="hr-big"><b>${fmt(r.total90)}</b><span>recruiter search appearances in 90 days</span></div>
    <div class="hr-chart-head"><span>Last 7 days</span><span>${r.days[0]} – ${r.days[last]}</span></div>
    ${chart(r, "hero")}
    <figcaption>${r.note} · name hidden</figcaption>
  </div>
  <div class="hr-float hr-f1" aria-hidden="true"><b>${r.growth}</b><span>search results<br>from last month</span></div>
  <p class="hr-note">Actual customer results, visually reconstructed.</p>
</figure>`;
}

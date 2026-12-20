// The app's screens. Plain JavaScript, no build step.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('en-IN');

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || `Error ${r.status}`); e.status = r.status; e.problems = data.problems; throw e; }
  return data;
}

let me = null;
let signup = false;

// ---------- auth ----------
$('#authToggle').onclick = (e) => {
  e.preventDefault(); signup = !signup;
  $('#wsRow').hidden = !signup; $('#authBtn').textContent = signup ? 'Create account' : 'Sign in';
  e.target.textContent = signup ? 'Have an account? Sign in' : 'New here? Create an account';
};
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try { await api('POST', signup ? '/api/signup' : '/api/login', f); boot(); } catch (err) { $('#authErr').textContent = err.message; }
};
$('#logout').onclick = async () => { await api('POST', '/api/logout'); location.href = '/'; };
if (location.search.includes('signup')) $('#authToggle').click();

async function boot() {
  try { me = await api('GET', '/api/me'); } catch { me = null; }
  $('#auth').hidden = Boolean(me); $('#app').hidden = !me;
  if (!me) return;
  $('#who').textContent = me.email;
  $('#adminLink').hidden = !me.isAdmin;
  const b = $('#banner');
  b.hidden = me.sendingEnabled && me.workspace.status === 'active';
  b.textContent = me.workspace.status !== 'active' ? `Sending is blocked: ${me.workspace.blocked_reason}`
    : `Test mode: real sending is off, so every email is saved to the outbox folder on the server instead of being delivered.`;
  route();
}
window.onhashchange = () => route();

function route() {
  const tab = (location.hash || '#home').slice(1).split('/')[0];
  for (const s of document.querySelectorAll('main section')) s.hidden = s.id !== tab;
  for (const a of document.querySelectorAll('header nav a')) a.classList.toggle('on', a.getAttribute('href') === `#${tab}`);
  ({ home, contacts, campaigns, settings, billing, admin }[tab] || home)();
}

// ---------- overview ----------
async function home() {
  me = await api('GET', '/api/me');
  const list = await api('GET', '/api/campaigns');
  const c = await api('GET', '/api/contacts');
  const sent = list.reduce((a, x) => a + x.stats.sent, 0), opened = list.reduce((a, x) => a + x.stats.opened, 0);
  const todo = [];
  if (!me.workspace.from_email) todo.push('Set your From address in Settings.');
  if (!me.workspace.postal_address) todo.push('Add your postal address in Settings (the law requires it in every email).');
  if (!me.workspace.domain_verified) todo.push('Verify your sending domain in Settings before real sending.');
  if (!c.counts.subscribed) todo.push('Import contacts who agreed to hear from you, or share your sign-up form.');
  $('#home').innerHTML = `
    <div class="kpis">
      <div class="kpi"><span class="muted">Emails used, ${esc(me.usage.planName)} plan</span><b>${num(me.usage.used)}</b><span class="muted">of ${num(me.usage.quota)}${me.usage.periodEnd ? `, renews ${esc(me.usage.periodEnd.slice(0, 10))}` : ''}</span></div>
      <div class="kpi"><span class="muted">Subscribed contacts</span><b>${num(c.counts.subscribed)}</b><span class="muted">${num(c.counts.pending)} waiting to confirm</span></div>
      <div class="kpi"><span class="muted">Campaigns</span><b>${list.length}</b></div>
      <div class="kpi"><span class="muted">Open rate, all time</span><b>${sent ? Math.round((100 * opened) / sent) : 0}%</b><span class="muted">Apple Mail inflates opens</span></div>
    </div>
    ${applicationCard(me.workspace)}
    ${todo.length ? `<div class="card"><h3>Before you send</h3><ul class="issues">${todo.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
    <div class="card"><h3>Your sign-up form</h3><p class="muted">Share this link. New people confirm by email before they get anything (double opt-in).</p><code>${esc(me.signupFormUrl)}</code></div>`;
  const f = $('#applyForm');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    try { await api('PUT', '/api/workspace/application', Object.fromEntries(new FormData(f))); home(); } catch (err) { $('#applyErr').textContent = err.message; }
  };
}

function applicationCard(w) {
  if (w.review_status === 'approved') return '';
  if (w.review_status === 'pending') return `<div class="card"><h3>Your account is being reviewed</h3><p>We check every new sender before their first campaign, usually within one working day. You can import contacts, write campaigns and send yourself tests meanwhile.</p></div>`;
  const rejected = w.review_status === 'rejected' ? `<p class="err">Not approved: ${esc(w.review_note)}. You can update your answers and apply again.</p>` : '';
  return `<div class="card"><h3>Apply to send</h3>${rejected}
    <p class="muted">We review every sender, so that spammers can't harm delivery for everyone. Set your From and postal address in Settings first.</p>
    <form id="applyForm">
      <label>Website<input name="website" placeholder="https://ashasbakery.in" value="${esc(w.website)}"></label>
      <label>What does your business do, and what will you email people about?<textarea name="business_desc" style="min-height:70px;font-family:inherit">${esc(w.business_desc)}</textarea></label>
      <label>How did people join your list?<textarea name="list_source" style="min-height:60px;font-family:inherit" placeholder="Opt-in box at checkout on our website, and a sign-up sheet in our shop">${esc(w.list_source)}</textarea></label>
      <label>Emails you expect to send a month<input name="expected_volume" type="number" min="1" value="${esc(w.expected_volume)}"></label>
      <p class="muted">By applying you agree to the <a href="/acceptable-use" target="_blank">acceptable use policy</a>: no bought, rented or scraped lists.</p>
      <button>Send application</button> <span class="err" id="applyErr"></span>
    </form></div>`;
}

// ---------- contacts ----------
async function contacts() {
  const el = $('#contacts');
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  const data = await api('GET', `/api/contacts?${q}`);
  el.innerHTML = `
    <div class="grid2">
      <div class="card">
        <h3>Import a CSV</h3>
        <p class="muted">Needs an <code>email</code> column; <code>name</code> and <code>consent_at</code> are optional. People who unsubscribed, bounced or complained are never added back.</p>
        <input type="file" id="csvFile" accept=".csv,text/csv">
        <label>Where and how did these people sign up?<input id="consentSrc" placeholder="Checkout opt-in box on ashasbakery.in, 2024 to 2026"></label>
        <label>Tag (optional)<input id="tag" placeholder="customers"></label>
        <label class="row"><input type="checkbox" id="attest" style="width:auto"> Everyone on this list agreed to get emails from me. I didn't buy, rent or scrape it.</label>
        <button id="importBtn">Import</button>
        <div id="importOut"></div>
      </div>
      <div class="card">
        <h3>Contacts</h3>
        <p>${['subscribed', 'pending', 'unsubscribed', 'bounced', 'complained'].map((s) => `<a href="#contacts?status=${s}">${s}</a> ${num(data.counts[s])}`).join(' · ')} · <a href="#contacts">all</a></p>
        <input id="search" placeholder="Search email or name" value="${esc(q.get('q') || '')}">
      </div>
    </div>
    <div class="card"><table><tr><th>Email</th><th>Name</th><th>Status</th><th>Tags</th><th>Consent</th><th></th></tr>
    ${data.rows.map((r) => `<tr><td>${esc(r.email)}</td><td>${esc(r.name)}</td><td><span class="pill ${r.status}">${r.status}</span></td><td>${esc(r.tags)}</td>
      <td class="muted" title="${esc(r.consent_source)}">${esc((r.consent_at || '').slice(0, 10))}</td>
      <td>${r.status === 'subscribed' ? `<button class="ghost" data-unsub="${r.id}">Unsubscribe</button>` : ''} <button class="ghost" data-del="${r.id}" title="Delete their data; keep them on the do-not-mail list">Erase</button></td></tr>`).join('')}
    </table>${data.rows.length === 100 ? '<p class="muted">Showing the newest 100.</p>' : ''}</div>`;
  $('#search').onchange = (e) => { location.hash = `#contacts?q=${encodeURIComponent(e.target.value)}`; };
  $('#importBtn').onclick = async () => {
    const f = $('#csvFile').files[0];
    if (!f) return ($('#importOut').innerHTML = '<p class="err">Pick a CSV file.</p>');
    try {
      const r = await api('POST', '/api/contacts/import', { csv: await f.text(), consent_source: $('#consentSrc').value, tag: $('#tag').value, attested: $('#attest').checked });
      $('#importOut').innerHTML = `<p class="ok">Added ${r.added}, updated ${r.updated}, skipped ${r.skipped.length} of ${r.total}.</p>` +
        (r.skipped.length ? `<details><summary>Skipped rows</summary><ul class="issues">${r.skipped.slice(0, 200).map((s) => `<li>Line ${s.line}: ${esc(s.email)} (${s.reason}${s.suggestion ? `, did they mean ${esc(s.suggestion)}?` : ''})</li>`).join('')}</ul></details>` : '');
    } catch (e) { $('#importOut').innerHTML = `<p class="err">${esc(e.message)}</p>`; }
  };
  el.onclick = async (e) => {
    const u = e.target.dataset.unsub, d = e.target.dataset.del;
    if (u) { await api('POST', `/api/contacts/${u}/unsubscribe`); contacts(); }
    if (d && confirm('Erase this contact? Their data is deleted and they stay on the do-not-mail list.')) { await api('DELETE', `/api/contacts/${d}`); contacts(); }
  };
}

// ---------- campaigns ----------
async function campaigns() {
  const id = (location.hash.split('/')[1] || '').split('?')[0];
  if (id) return editor(Number(id));
  const list = await api('GET', '/api/campaigns');
  $('#campaigns').innerHTML = `<div class="row"><h2 class="grow">Campaigns</h2><button id="newC">New campaign</button></div>
    <div class="card"><table><tr><th>Name</th><th>Status</th><th>Sent</th><th>Opens</th><th>Clicks</th><th>Bounces</th><th>Spam</th><th>Unsubs</th></tr>
    ${list.map((c) => `<tr><td><a href="#campaigns/${c.id}">${esc(c.name)}</a><div class="muted">${esc(c.subject)}</div></td><td><span class="pill ${c.status}">${c.status}</span></td>
      <td>${num(c.stats.sent)}${c.stats.queued ? ` <span class="muted">(+${num(c.stats.queued)} queued)</span>` : ''}</td><td>${c.stats.openRate}%</td><td>${c.stats.clickRate}%</td>
      <td>${c.stats.bounceRate}%</td><td>${c.stats.complaintRate}%</td><td>${c.stats.unsubscribeRate}%</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No campaigns yet.</td></tr>'}</table></div>`;
  $('#newC').onclick = async () => { const c = await api('POST', '/api/campaigns', { name: 'New campaign' }); location.hash = `#campaigns/${c.id}`; };
}

async function editor(id) {
  const c = await api('GET', `/api/campaigns/${id}`);
  const draft = c.status === 'draft';
  const issues = [...c.lint.map((i) => `<li class="${i.level === 'error' ? 'err' : 'warn'}">${esc(i.text)}</li>`), ...c.preflight.filter((p) => !c.lint.some((l) => l.text === p)).map((p) => `<li class="err">${esc(p)}</li>`)];
  $('#campaigns').innerHTML = `<p><a href="#campaigns">All campaigns</a></p>
  <div class="row"><h2 class="grow">${esc(c.name)} <span class="pill ${c.status}">${c.status}</span></h2>
    ${draft ? `<button class="ghost" id="testBtn">Send me a test</button><button class="accent" id="sendBtn">Send to ${num(c.audience)} people</button>` : ''}
    ${c.status === 'sending' ? '<button class="ghost" id="pauseBtn">Pause</button>' : ''}${c.status === 'paused' ? '<button class="accent" id="resumeBtn">Resume</button>' : ''}</div>
  ${c.status_reason ? `<p class="warn">${esc(c.status_reason)}</p>` : ''}
  <p id="msg"></p>
  ${draft ? '' : `<div class="kpis">${['sent', 'queued', 'opened', 'clicked', 'bounced', 'complained', 'unsubscribed'].map((k) => `<div class="kpi"><span class="muted">${k}</span><b>${num(c.stats[k])}</b></div>`).join('')}</div><br>`}
  <div class="grid2">
    <div>
      ${draft ? `<div class="card"><h3>Write with AI</h3>
        <p class="muted">${me.aiEnabled ? `Uses ${esc(me.aiModel)}. Check every fact before you send.` : 'No AI key is set on the server, so this fills a plain template.'}</p>
        <label>What is this email about?<textarea id="brief" placeholder="Diwali boxes are back: 12 sweets, ₹899, order by Oct 30 at ashasbakery.in/diwali"></textarea></label>
        <div class="row"><label class="grow">Tone<select id="tone"><option>friendly</option><option>professional</option><option>playful</option><option>urgent but honest</option></select></label>
        <label class="grow">Language<select id="lang"><option>English</option><option>Hindi</option><option>Hinglish</option><option>Tamil</option><option>Telugu</option><option>Bengali</option><option>Marathi</option><option>Kannada</option><option>Gujarati</option><option>Malayalam</option></select></label></div>
        <label>Links to use (one per line)<textarea id="links" style="min-height:50px"></textarea></label>
        <button id="aiBtn">Draft it</button> <span id="aiOut" class="muted"></span></div>` : ''}
      <div class="card">
        <label>Campaign name<input id="name" value="${esc(c.name)}" ${draft ? '' : 'disabled'}></label>
        <label>Subject<input id="subject" value="${esc(c.subject)}" ${draft ? '' : 'disabled'}></label>
        <div id="alts"></div>
        <label>Preview text<input id="preheader" value="${esc(c.preheader)}" ${draft ? '' : 'disabled'}></label>
        <label>Send to tag (blank = all subscribed)<input id="ctag" value="${esc(c.tag)}" ${draft ? '' : 'disabled'}></label>
        <label>Body (Markdown; {{first_name}} is replaced; a line like [button: Order now](https://…) makes a button)<textarea id="body" style="min-height:260px" ${draft ? '' : 'disabled'}>${esc(c.body_md)}</textarea></label>
        ${draft ? '<button id="saveBtn">Save</button>' : ''}
        ${issues.length ? `<ul class="issues">${issues.join('')}</ul>` : '<p class="ok">Ready to send.</p>'}
      </div>
    </div>
    <div class="card"><h3>Preview</h3><iframe class="preview" sandbox="" id="pv"></iframe></div>
  </div>`;
  $('#pv').srcdoc = c.preview;
  const msg = (t, cls = '') => { $('#msg').className = cls; $('#msg').textContent = t; };
  const save = () => api('PUT', `/api/campaigns/${id}`, { name: $('#name').value, subject: $('#subject').value, preheader: $('#preheader').value, body_md: $('#body').value, tag: $('#ctag').value.trim().toLowerCase() });
  if (draft) {
    $('#saveBtn').onclick = async () => { await save(); editor(id); };
    $('#aiBtn').onclick = async (e) => {
      e.target.disabled = true; $('#aiOut').textContent = 'Writing…';
      try {
        const d = await api('POST', '/api/ai/draft', { brief: $('#brief').value, tone: $('#tone').value, language: $('#lang').value, links: $('#links').value.split('\n').map((s) => s.trim()).filter(Boolean) });
        $('#subject').value = d.subject; $('#preheader').value = d.preheader; $('#body').value = d.body_md;
        $('#alts').innerHTML = (d.subject_alternatives || []).map((s) => `<button class="ghost" data-alt="${esc(s)}">${esc(s)}</button>`).join(' ');
        $('#alts').onclick = (ev) => { if (ev.target.dataset.alt) $('#subject').value = ev.target.dataset.alt; };
        await api('PUT', `/api/campaigns/${id}`, { subject: d.subject, preheader: d.preheader, body_md: d.body_md, ai_model: d.source });
        $('#aiOut').textContent = d.source === 'template' ? 'Template filled. Edit it, then save.' : 'Draft saved. Read it through and fix anything that is not right.';
        const fresh = await api('GET', `/api/campaigns/${id}`); $('#pv').srcdoc = fresh.preview;
      } catch (err) { $('#aiOut').textContent = err.message; }
      e.target.disabled = false;
    };
    $('#testBtn').onclick = async () => { try { await save(); const r = await api('POST', `/api/campaigns/${id}/test`); msg(`Test sent to ${r.to} via ${r.provider}.`, 'ok'); } catch (e) { msg(e.message, 'err'); } };
    $('#sendBtn').onclick = async () => {
      await save();
      if (!confirm(`Send "${$('#subject').value}" to ${c.audience} people? This can't be undone.`)) return;
      try { const r = await api('POST', `/api/campaigns/${id}/send`); msg(`Queued ${r.queued} emails${r.stages[1] ? `, sent in waves (${r.stages.join(' / ')}) because many contacts are new` : ''}.`, 'ok'); setTimeout(() => editor(id), 1500); } catch (e) { msg(e.message, 'err'); }
    };
  }
  if ($('#pauseBtn')) $('#pauseBtn').onclick = async () => { await api('POST', `/api/campaigns/${id}/pause`); editor(id); };
  if ($('#resumeBtn')) $('#resumeBtn').onclick = async () => { try { await api('POST', `/api/campaigns/${id}/send`); editor(id); } catch (e) { msg(e.message, 'err'); } };
  if (c.status === 'sending') setTimeout(() => { if (location.hash === `#campaigns/${id}`) editor(id); }, 4000);
}

// ---------- settings ----------
async function settings() {
  me = await api('GET', '/api/me');
  const w = me.workspace;
  const chk = w.domain_check ? JSON.parse(w.domain_check) : null;
  const mark = (ok) => (ok ? '<span class="ok">found</span>' : '<span class="err">missing</span>');
  $('#settings').innerHTML = `<div class="grid2">
    <div class="card"><h3>Sender</h3>
      <label>Business name<input id="s_name" value="${esc(w.name)}"></label>
      <label>From name<input id="s_from_name" value="${esc(w.from_name)}"></label>
      <label>From address (on your own domain)<input id="s_from" value="${esc(w.from_email)}" placeholder="news@ashasbakery.in"></label>
      <label>Reply-to<input id="s_reply" value="${esc(w.reply_to)}"></label>
      <label>Postal address (shown in every email)<textarea id="s_addr" style="min-height:60px">${esc(w.postal_address)}</textarea></label>
      <button id="saveS">Save</button> <span id="sOut"></span></div>
    <div class="card"><h3>Domain</h3>
      <p class="muted">Gmail and Yahoo require SPF, DKIM and DMARC for bulk senders. Add the records your sending provider gives you, then check.</p>
      <label>DKIM selectors from your provider<input id="sel" placeholder="abc123 def456 ghi789"></label>
      <button id="chkBtn">Check DNS</button>
      <p>${w.domain_verified ? '<span class="ok">Domain verified.</span>' : '<span class="warn">Not verified yet.</span>'}</p>
      ${chk && chk.domain ? `<table><tr><td>SPF</td><td>${mark(chk.spf.found)}</td></tr><tr><td>DKIM</td><td>${mark(chk.dkim.found)}</td></tr><tr><td>DMARC</td><td>${mark(chk.dmarc.found)}</td></tr></table>` : ''}
      <h3>Sending</h3><p>Provider: <b>${esc(me.provider)}</b>${me.sendingEnabled ? '' : ' (test mode, nothing is delivered)'}</p>
      <p class="muted">${esc(me.usage.planName)} plan: ${num(me.usage.used)} of ${num(me.usage.quota)} emails used. <a href="#billing">Billing</a></p></div></div>`;
  $('#saveS').onclick = async () => {
    try { await api('PUT', '/api/workspace', { name: $('#s_name').value, from_name: $('#s_from_name').value, from_email: $('#s_from').value, reply_to: $('#s_reply').value, postal_address: $('#s_addr').value }); $('#sOut').textContent = 'Saved'; } catch (e) { $('#sOut').textContent = e.message; }
  };
  $('#chkBtn').onclick = async () => { try { await api('POST', '/api/workspace/check-domain', { dkim_selectors: $('#sel').value }); settings(); } catch (e) { alert(e.message); } };
}

// ---------- billing ----------
const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-US')}`;

function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = ok; s.onerror = () => bad(new Error('Could not load Razorpay.')); document.head.append(s); });
}

async function billing() {
  const b = await api('GET', '/api/billing');
  const paid = new URLSearchParams(location.hash.split('?')[1] || '').get('paid');
  const just = paid && b.payments.find((p) => String(p.id) === paid);
  const a = b.allowance, approved = b.review_status === 'approved';
  const intl = b.profile.billing_country && b.profile.billing_country !== 'IN';
  $('#billing').innerHTML = `
    ${just ? `<p class="${just.status === 'paid' ? 'ok' : 'err'}">${just.status === 'paid' ? `Payment received. Your ${esc(just.plan)} plan is active.` : 'That payment did not go through. Nothing was charged.'}</p>` : paid ? '<p class="muted">Waiting for the payment to be confirmed. Refresh in a minute.</p>' : ''}
    <div class="kpis">
      <div class="kpi"><span class="muted">Plan</span><b>${esc(a.planName)}</b><span class="muted">${a.expired ? '<span class="err">ended</span>' : a.periodEnd ? `until ${esc(a.periodEnd.slice(0, 10))}` : 'free allowance'}</span></div>
      <div class="kpi"><span class="muted">Emails left</span><b>${num(a.remaining)}</b><span class="muted">of ${num(a.quota)}</span></div>
    </div><br>
    ${approved ? '' : '<p class="warn">You can buy a plan once your account is approved to send.</p>'}
    <div class="row" style="align-items:stretch">${b.plans.map((p) => `<div class="card grow" style="min-width:180px">
      <h3>${esc(p.name)}</h3><p><b>${num(p.emails)}</b> emails, 30 days</p>
      <p>${intl ? `<b>${dollars(p.priceUSD.total)}</b>` : `<b>${rupees(p.priceINR.amount)}</b> <span class="muted">+ GST = ${rupees(p.priceINR.total)}</span>`}</p>
      <p class="muted">${intl ? `${((p.usd / p.emails) * 1000).toFixed(2)} dollars per 1,000 emails` : `₹${((p.inr / p.emails) * 1000).toFixed(0)} per 1,000 emails`}</p>
      <button data-buy="${p.id}" ${approved ? '' : 'disabled'}>${a.plan === p.id && !a.expired ? 'Renew' : 'Buy'}</button></div>`).join('')}</div>
    <p class="muted">${intl ? 'Card payments from outside India go through our payment partner, who adds any local tax and emails the invoice.' : 'Pay by UPI, card or netbanking. Plans are prepaid; there is no auto-renewal. A new purchase starts a fresh 30 days, and unused emails do not carry over.'}
      ${b.methods[intl ? 'card' : 'inr'] === 'mock' ? '<br><b>Test mode:</b> payments are not set up yet, so checkout opens a practice page and no money moves.' : ''}</p>
    <p id="buyErr" class="err"></p>
    <div class="grid2">
      <div class="card"><h3>Billing details</h3>
        <label>Name on invoice<input id="b_name" value="${esc(b.profile.billing_name)}"></label>
        <label>Country<select id="b_country"><option value="IN">India</option><option value="XX" ${intl ? 'selected' : ''}>Outside India</option></select></label>
        <label id="stateRow" ${intl ? 'hidden' : ''}>State<select id="b_state"><option value="">Pick your state</option>${Object.entries(b.states).map(([k, v]) => `<option value="${k}" ${b.profile.billing_state === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <label id="gstRow" ${intl ? 'hidden' : ''}>GSTIN (optional, to claim input credit)<input id="b_gstin" value="${esc(b.profile.billing_gstin)}" placeholder="29ABCDE1234F1Z5"></label>
        <button id="saveBill">Save</button> <span id="billOut"></span></div>
      <div class="card"><h3>Payments</h3><table><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th><th></th></tr>
        ${b.payments.map((p) => `<tr><td>${esc((p.paid_at || p.created_at).slice(0, 10))}</td><td>${esc(p.plan)}</td><td>${p.currency === 'INR' ? rupees(p.total) : dollars(p.total)}</td><td><span class="pill ${p.status === 'paid' ? 'sent' : 'stopped'}">${p.status}</span></td>
          <td>${p.invoice_no ? `<a href="/api/billing/invoices/${p.id}" target="_blank">${esc(p.invoice_no)}</a>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No payments yet.</td></tr>'}</table></div>
    </div>`;
  $('#b_country').onchange = (e) => { $('#stateRow').hidden = $('#gstRow').hidden = e.target.value !== 'IN'; };
  $('#saveBill').onclick = async () => {
    try { await api('PUT', '/api/billing/profile', { billing_name: $('#b_name').value, billing_country: $('#b_country').value, billing_state: $('#b_state').value, billing_gstin: $('#b_gstin').value }); location.hash = '#billing'; billing(); } catch (e) { $('#billOut').textContent = e.message; }
  };
  $('#billing').onclick = async (e) => {
    const plan = e.target.dataset.buy;
    if (!plan) return;
    e.target.disabled = true;
    try {
      const c = await api('POST', '/api/billing/checkout', { plan, method: intl ? 'card' : 'inr' });
      if (c.checkoutUrl) { location.href = c.checkoutUrl; return; }
      await loadRazorpay();
      const rzp = new window.Razorpay({
        key: c.keyId, order_id: c.orderId, amount: c.amount, currency: c.currency, name: c.name, description: c.description, prefill: { email: c.email },
        handler: async (r) => { try { await api('POST', '/api/billing/razorpay/verify', r); location.hash = `#billing?paid=${c.paymentRef}`; billing(); } catch (err) { $('#buyErr').textContent = err.message; } },
        modal: { ondismiss: () => { e.target.disabled = false; } },
      });
      rzp.open();
    } catch (err) { $('#buyErr').textContent = err.message; e.target.disabled = false; }
  };
}

// ---------- sender review (admins) ----------
async function admin() {
  if (!me.isAdmin) { location.hash = '#home'; return; }
  const id = (location.hash.split('/')[1] || '').split('?')[0];
  if (id) return adminDetail(Number(id));
  const status = new URLSearchParams(location.hash.split('?')[1] || '').get('status') ?? 'pending';
  const rows = await api('GET', `/api/admin/workspaces${status ? `?status=${status}` : ''}`);
  $('#admin').innerHTML = `<h2>Review senders</h2>
    <p>${['pending', 'approved', 'rejected', 'new'].map((s) => `<a href="#admin?status=${s}">${s}</a>`).join(' · ')} · <a href="#admin?status=">all</a></p>
    <div class="card"><table><tr><th>Business</th><th>Owner</th><th>Review</th><th>Account</th><th>Contacts</th><th>Sent</th><th>Warnings</th><th>Applied</th></tr>
    ${rows.map((w) => `<tr><td><a href="#admin/${w.id}">${esc(w.name)}</a></td><td>${esc(w.owner)}</td><td><span class="pill ${w.review_status === 'approved' ? 'sent' : w.review_status === 'rejected' ? 'stopped' : 'pending'}">${w.review_status}</span></td>
      <td>${w.status === 'blocked' ? '<span class="err">blocked</span>' : 'active'}</td><td>${num(w.contacts)}</td><td>${num(w.sent)}</td>
      <td>${w.highFlags ? `<span class="err">${w.highFlags} serious</span>` : ''} ${w.flags - w.highFlags ? `<span class="muted">${w.flags - w.highFlags} minor</span>` : ''}</td><td class="muted">${esc((w.applied_at || '').slice(0, 10))}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">Nobody here.</td></tr>'}</table></div>`;
}

async function adminDetail(id) {
  const d = await api('GET', `/api/admin/workspaces/${id}`);
  const w = d.workspace, r = d.risk;
  const pct = (n) => (r.sent ? `${((100 * n) / r.sent).toFixed(2)}%` : '–');
  $('#admin').innerHTML = `<p><a href="#admin">All senders</a></p>
    <div class="row"><h2 class="grow">${esc(w.name)} <span class="pill">${w.review_status}</span> ${w.status === 'blocked' ? '<span class="pill stopped">blocked</span>' : ''}</h2></div>
    <div class="grid2">
      <div class="card"><h3>Application</h3>
        <p><b>Owner:</b> ${esc(d.owner?.email)}<br><b>From:</b> ${esc(w.from_email)}<br><b>Website:</b> ${esc(w.website)}<br><b>Expected:</b> ${num(w.expected_volume)} emails a month</p>
        <p><b>Business:</b> ${esc(w.business_desc)}</p><p><b>How people joined:</b> ${esc(w.list_source)}</p>
        <p class="muted">Domain ${w.domain_verified ? 'verified' : 'not verified'}. Plan ${esc(d.allowance.planName)}, ${num(d.allowance.used)} of ${num(d.allowance.quota)} used.</p></div>
      <div class="card"><h3>Warnings</h3>${r.flags.length ? `<ul class="issues">${r.flags.map((f) => `<li class="${f.level === 'high' ? 'err' : f.level === 'medium' ? 'warn' : 'muted'}">${esc(f.text)}</li>`).join('')}</ul>` : '<p class="ok">None.</p>'}
        <p>${num(r.contacts)} contacts (${Object.entries(r.counts).map(([k, v]) => `${k} ${num(v)}`).join(', ')}). Sent ${num(r.sent)}, bounced ${pct(r.bounced)}, spam ${pct(r.complained)}.</p>
        <p><b>Consent sources given at import:</b></p><ul class="issues">${r.sources.map((s) => `<li>${esc(s.source)} (${num(s.n)})</li>`).join('') || '<li class="muted">No imports yet.</li>'}</ul></div>
    </div>
    <div class="card"><h3>Decision</h3>
      <label>Note (the sender sees it when you reject or block)<textarea id="a_note" style="min-height:60px;font-family:inherit"></textarea></label>
      <div class="row">
        ${w.review_status !== 'approved' ? '<button class="accent" data-act="approve">Approve</button>' : ''}
        ${w.review_status !== 'rejected' ? '<button class="ghost" data-act="reject">Reject</button>' : ''}
        ${w.status === 'blocked' ? '<button class="ghost" data-act="unblock">Unblock</button>' : '<button class="ghost" data-act="block">Block sending</button>'}
        <span class="grow"></span><input id="a_quota" type="number" style="width:140px" value="${w.monthly_quota}"><button class="ghost" data-act="quota">Set quota</button>
      </div><p id="a_err" class="err"></p></div>
    <div class="grid2">
      <div class="card"><h3>Random contacts</h3><table>${d.sample.map((c) => `<tr><td>${esc(c.email)}</td><td class="muted">${esc(c.consent_source)}</td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>'}</table></div>
      <div class="card"><h3>History</h3><table>${d.actions.map((x) => `<tr><td class="muted">${esc(x.created_at.slice(0, 16))}</td><td>${esc(x.action)}</td><td>${esc(x.note)}</td><td class="muted">${esc(x.admin_email)}</td></tr>`).join('') || '<tr><td class="muted">No actions yet.</td></tr>'}</table>
        <h3>Campaigns</h3><table>${d.campaigns.map((c) => `<tr><td>${esc(c.subject)}</td><td><span class="pill ${c.status}">${c.status}</span></td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>'}</table></div>
    </div>`;
  $('#admin').onclick = async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'block' && !confirm('Block sending for this account? Its running campaigns stop.')) return;
    try { await api('POST', `/api/admin/workspaces/${id}/action`, { action: act, note: $('#a_note').value, monthly_quota: $('#a_quota').value }); adminDetail(id); } catch (err) { $('#a_err').textContent = err.message; }
  };
}

boot();

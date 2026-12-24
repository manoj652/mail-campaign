// The app's screens. Plain JavaScript, no build step.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const abroad = () => Boolean(me?.workspace.billing_country) && me.workspace.billing_country !== 'IN';
const num = (n) => Number(n || 0).toLocaleString(abroad() ? 'en-US' : 'en-IN'); // 200,000 or 2,00,000
const date = (s) => (s ? new Date(`${s.replace(' ', 'T').replace(/Z$/, '')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const money = (minor, currency) => {
  const f = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, trailingZeroDisplay: 'stripIfInteger' });
  return f.format(minor / 10 ** f.resolvedOptions().maximumFractionDigits);
};

async function api(method, path, body) {
  let r;
  try { r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); } catch { throw new Error('The server could not be reached. Check your connection and try again.'); }
  const data = await r.json().catch(() => ({}));
  if (r.ok) return data;
  if (r.status === 401 && me) { me = null; showAuth('login', 'Your session has ended. Sign in again.'); }
  throw Object.assign(new Error(data.error || `Error ${r.status}`), { status: r.status, problems: data.problems });
}

let me = null;

// ---------- signing in ----------

const NEW_PASSWORD = 'New password (at least 10 characters)';
const FORMS = {
  login: { title: 'Sign in', button: 'Sign in', path: '/api/login', fields: ['email', 'password'], links: [['signup', 'New here? Create an account'], ['forgot', 'Forgot your password?']] },
  signup: { title: 'Create an account', button: 'Create account', path: '/api/signup', fields: ['workspace', 'email', 'password'], pass: 'Password (at least 10 characters)', links: [['login', 'Have an account? Sign in']] },
  forgot: { title: 'Reset your password', button: 'Email me a link', path: '/api/password/forgot', fields: ['email'], links: [['login', 'Back to sign in']] },
  reset: { title: 'Choose a new password', button: 'Save and sign in', path: '/api/password/reset', fields: ['password'], pass: NEW_PASSWORD, links: [['forgot', 'Send me a new link'], ['login', 'Back to sign in']] },
};
let form = 'login';
const linkIn = (kind) => (location.hash.startsWith(`#${kind}/`) ? location.hash.slice(kind.length + 2) : null); // a link from one of our emails
const clearHash = (to = '#home') => history.replaceState(null, '', `${location.pathname}${to}`);

function showAuth(kind, note = '', error = '') {
  form = kind;
  const f = FORMS[kind];
  $('#auth').hidden = false; $('#app').hidden = true;
  $('#authTitle').textContent = f.title; $('#authBtn').textContent = f.button; $('#authBtn').disabled = false;
  $('#authNote').textContent = note; $('#authErr').textContent = error;
  for (const row of document.querySelectorAll('[data-field]')) { row.hidden = $('input', row).disabled = !f.fields.includes(row.dataset.field); }
  $('#passLabel').textContent = f.pass || 'Password';
  const pass = $('#authForm').elements.password;
  pass.autocomplete = f.pass ? 'new-password' : 'current-password';
  if (f.pass) pass.minLength = 10; else pass.removeAttribute('minlength');
  $('#authTerms').hidden = kind !== 'signup';
  $('#authLinks').innerHTML = f.links.map(([k, t]) => `<a href="#" data-form="${k}">${t}</a>`).join('');
}
$('#authLinks').onclick = (e) => {
  if (!e.target.dataset.form) return;
  e.preventDefault();
  if (linkIn('reset')) clearHash('');
  showAuth(e.target.dataset.form);
};
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target)), kind = form;
  $('#authErr').textContent = $('#authNote').textContent = ''; $('#authBtn').disabled = true;
  try {
    await api('POST', FORMS[kind].path, kind === 'reset' ? { ...f, token: linkIn('reset') } : f);
    if (kind === 'forgot') return showAuth('login', 'If that address has an account, a link is on its way. It works for one hour.');
    e.target.reset();
    if (kind === 'reset') clearHash();
    await boot();
  } catch (err) { $('#authErr').textContent = err.message; } finally { $('#authBtn').disabled = false; }
};
$('#logout').onclick = async () => { try { await api('POST', '/api/logout'); } finally { location.href = '/'; } };

async function boot() {
  if (linkIn('reset')) return showAuth('reset');
  try { me = await api('GET', '/api/me'); } catch (e) {
    me = null;
    return showAuth(location.search.includes('signup') ? 'signup' : 'login', linkIn('verify') ? 'Sign in to confirm your email address.' : '', e.status === 401 ? '' : e.message);
  }
  $('#auth').hidden = true; $('#app').hidden = false;
  $('#who').textContent = me.email;
  banner();
  route();
}

// ---------- the frame around every screen ----------

let flash = null; // a message shown once, at the top
function banner() {
  const w = me.workspace, b = $('#banner'), lines = [];
  $('#adminLink').hidden = !me.isAdmin; // only once the address is confirmed
  if (flash) lines.push(flash);
  if (w.status !== 'active') lines.push(`<b>Sending is blocked:</b> ${esc(w.blocked_reason)}`);
  if (!me.verified) lines.push(`<b>Confirm your email address.</b> We sent a link to ${esc(me.email)}. <button class="ghost" id="resend">Send a new link</button> <span id="resendOut"></span>`);
  if (w.plan_note) lines.push(`${esc(w.plan_note)} <a href="#billing">Open Billing</a>`);
  if (!me.sendingEnabled) lines.push('Test mode: real sending is off, so every email is saved to the outbox folder on the server instead of being delivered.');
  b.hidden = !lines.length;
  b.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
  if ($('#resend')) $('#resend').onclick = async (e) => {
    e.target.disabled = true;
    try { await api('POST', '/api/verify-email/resend'); $('#resendOut').textContent = 'Sent. Check your spam folder too.'; } catch (err) { $('#resendOut').textContent = err.message; e.target.disabled = false; }
  };
}
async function reloadMe() { me = await api('GET', '/api/me'); banner(); }

async function confirmEmail(token) {
  clearHash();
  try { await api('POST', '/api/verify-email', { token }); flash = '<b class="ok">Your email address is confirmed.</b>'; } catch (e) { flash = `<b>${esc(e.message)}</b>`; }
  if (me) { await reloadMe(); route(); }
}

const params = () => new URLSearchParams(location.hash.split('?')[1] || '');
const idIn = () => Number(location.hash.split('?')[0].split('/')[1]) || 0; // "#campaigns/12"
window.onhashchange = () => {
  if (linkIn('reset') || !me) return boot();
  if (flash) { flash = null; banner(); }
  scrollTo(0, 0);
  route();
};

async function route() {
  if (linkIn('verify')) return confirmEmail(linkIn('verify'));
  const screens = { home, contacts, campaigns, settings, billing, admin }, asked = location.hash.slice(1).split(/[/?]/)[0], tab = Object.hasOwn(screens, asked) ? asked : 'home';
  for (const s of document.querySelectorAll('main section')) s.hidden = s.id !== tab;
  for (const a of document.querySelectorAll('header nav a')) { const on = a.getAttribute('href') === `#${tab}`; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  try { await screens[tab](); } catch (e) {
    if (!me) return;
    $(`#${tab}`).innerHTML = `<div class="card"><p class="err" role="alert">${esc(e.message)}</p><button class="ghost" id="retry">Try again</button></div>`;
    $('#retry').onclick = route;
  }
}

// Runs a button's action once at a time and shows what went wrong in `out`.
async function press(button, out, action) {
  if (button.disabled) return;
  button.disabled = true; out.textContent = '';
  try { await action(); } catch (e) { out.className = 'err'; out.textContent = e.message; } finally { button.disabled = false; }
}

// ---------- overview ----------
async function home() {
  const [, list, c] = await Promise.all([reloadMe(), api('GET', '/api/campaigns'), api('GET', '/api/contacts')]);
  const sent = list.reduce((a, x) => a + x.stats.sent, 0), opened = list.reduce((a, x) => a + x.stats.opened, 0);
  const w = me.workspace, u = me.usage, todo = [];
  if (!w.from_email) todo.push('Set your From address in Settings.');
  if (!w.postal_address) todo.push('Add your postal address in Settings (the law requires it in every email).');
  if (!w.domain_verified) todo.push('Verify your sending domain in Settings before real sending.');
  if (!c.counts.subscribed) todo.push('Import contacts who agreed to hear from you, or share your sign-up form.');
  $('#home').innerHTML = `
    <div class="kpis">
      <div class="kpi"><span class="muted">Emails used, ${esc(u.planName)} plan</span><b>${num(u.used)}</b><span class="muted">of ${num(u.quota)}${u.periodEnd ? `, ${u.expired ? 'ended' : 'until'} ${date(u.periodEnd)}` : ''}</span></div>
      <div class="kpi"><span class="muted">Subscribed contacts</span><b>${num(c.counts.subscribed)}</b><span class="muted">${num(c.counts.pending)} waiting to confirm</span></div>
      <div class="kpi"><span class="muted">Campaigns</span><b>${num(list.length)}</b></div>
      <div class="kpi"><span class="muted">Open rate, all time</span><b>${sent ? Math.round((100 * opened) / sent) : 0}%</b><span class="muted">Apple Mail inflates opens</span></div>
    </div>
    ${applicationCard(w)}
    ${todo.length ? `<div class="card"><h3>Before you send</h3><ul class="issues">${todo.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
    <div class="card"><h3>Your sign-up form</h3><p class="muted">Share this link${w.review_status === 'approved' ? '' : ' once your account is approved'}. New people confirm by email before they get anything (double opt-in).</p><code>${esc(me.signupFormUrl)}</code></div>`;
  const f = $('#applyForm');
  if (f) f.onsubmit = (e) => { e.preventDefault(); press($('button', f), $('#applyErr'), async () => { await api('PUT', '/api/workspace/application', Object.fromEntries(new FormData(f))); await home(); }); };
}

function applicationCard(w) {
  if (w.review_status === 'approved') return '';
  if (w.review_status === 'pending') return `<div class="card"><h3>Your account is being reviewed</h3><p>We check every new sender before their first campaign, usually within one working day. You can import contacts, write campaigns and send yourself tests meanwhile.</p></div>`;
  const rejected = w.review_status === 'rejected' ? `<p class="err">Not approved: ${esc(w.review_note)}. You can update your answers and apply again.</p>` : '';
  return `<div class="card"><h3>Apply to send</h3>${rejected}
    <p class="muted">We review every sender, so that spammers can't harm delivery for everyone. Confirm your email address and set your From and postal address in Settings first.</p>
    <form id="applyForm">
      <label>Website<input name="website" type="url" required placeholder="https://ashasbakery.in" value="${esc(w.website)}"></label>
      <label>What does your business do, and what will you email people about?<textarea name="business_desc" required style="min-height:70px;font-family:inherit">${esc(w.business_desc)}</textarea></label>
      <label>How did people join your list?<textarea name="list_source" required style="min-height:60px;font-family:inherit" placeholder="Opt-in box at checkout on our website, and a sign-up sheet in our shop">${esc(w.list_source)}</textarea></label>
      <label>Emails you expect to send a month<input name="expected_volume" type="number" min="1" required value="${esc(w.expected_volume)}"></label>
      <p class="muted">By applying you agree to the <a href="/acceptable-use" target="_blank">acceptable use policy</a>: no bought, rented or scraped lists.</p>
      <button>Send application</button> <span class="err" id="applyErr" role="alert"></span>
    </form></div>`;
}

// ---------- contacts ----------
const SKIPPED = { invalid: 'not a valid address', typo: 'looks mistyped', disposable: 'a throwaway address', role: 'a shared mailbox such as noreply@', suppressed: 'unsubscribed, bounced or complained before', duplicate: 'twice in the file' };
async function contacts() {
  const el = $('#contacts'), q = params(), data = await api('GET', `/api/contacts?${q}`);
  const go = (change) => { const n = new URLSearchParams(q); for (const [k, v] of Object.entries(change)) if (v) n.set(k, v); else n.delete(k); return `#contacts${String(n) && `?${n}`}`; };
  el.innerHTML = `
    <div class="grid2">
      <div class="card">
        <h3>Import a CSV</h3>
        <p class="muted">Needs an <code>email</code> column; <code>name</code> and <code>consent_at</code> (the day they agreed, such as 30/10/2026) are optional. People who unsubscribed, bounced or complained are never added back.</p>
        <label>File<input type="file" id="csvFile" accept=".csv,text/csv"></label>
        <label>Where and how did these people sign up?<input id="consentSrc" placeholder="Checkout opt-in box on ashasbakery.in, 2024 to 2026"></label>
        <label>Tag (optional)<input id="tag" placeholder="customers"></label>
        <label class="row"><input type="checkbox" id="attest" style="width:auto"> Everyone on this list agreed to get emails from me. I didn't buy, rent or scrape it.</label>
        <button id="importBtn">Import</button>
        <div id="importOut" role="status"></div>
      </div>
      <div class="card">
        <h3>Contacts</h3>
        <p>${['subscribed', 'pending', 'unsubscribed', 'bounced', 'complained'].map((s) => `<a href="${esc(go({ status: s, page: 0 }))}">${s}</a> ${num(data.counts[s])}`).join(' · ')} · <a href="${esc(go({ status: '', page: 0 }))}">all</a></p>
        <label>Search<input id="search" type="search" placeholder="Email or name" value="${esc(q.get('q') || '')}"></label>
      </div>
    </div>
    <div class="card"><table><tr><th>Email</th><th>Name</th><th>Status</th><th>Tags</th><th>Agreed on</th><th></th></tr>
    ${data.rows.map((r) => `<tr><td>${esc(r.email)}</td><td>${esc(r.name)}</td><td><span class="pill ${r.status}">${r.status}</span></td><td>${esc(r.tags)}</td>
      <td class="muted" title="${esc(r.consent_source)}">${date(r.consent_at)}</td>
      <td>${r.status === 'subscribed' ? `<button class="ghost" data-unsub="${r.id}">Unsubscribe</button>` : ''} <button class="ghost" data-del="${r.id}" title="Delete their data; keep them on the do-not-mail list">Erase</button></td></tr>`).join('') || `<tr><td colspan="6" class="muted">${q.get('q') || q.get('status') ? 'Nobody matches.' : 'No contacts yet.'}</td></tr>`}
    </table>
    ${data.page || data.more ? `<p class="row">${data.page ? `<a href="${esc(go({ page: data.page - 1 }))}">Newer</a>` : ''}<span class="muted">Page ${data.page + 1}</span>${data.more ? `<a href="${esc(go({ page: data.page + 1 }))}">Older</a>` : ''}</p>` : ''}<p class="err" id="rowErr" role="alert"></p></div>`;
  $('#search').onchange = (e) => { location.hash = go({ q: e.target.value.trim(), page: 0 }); };
  $('#importBtn').onclick = (e) => {
    const f = $('#csvFile').files[0], out = $('#importOut');
    if (!f) { out.innerHTML = '<p class="err">Pick a CSV file.</p>'; return; }
    e.target.textContent = 'Importing…';
    press(e.target, out, async () => {
      const r = await api('POST', '/api/contacts/import', { csv: await f.text(), consent_source: $('#consentSrc').value, tag: $('#tag').value, attested: $('#attest').checked });
      await contacts(); // shows the new list and empties the form
      $('#importOut').innerHTML = `<p class="ok">Added ${num(r.added)}, updated ${num(r.updated)}, skipped ${num(r.skippedTotal)} of ${num(r.total)}.</p>${r.unused.length ? `<p class="muted">Columns not used: ${esc(r.unused.join(', '))}.</p>` : ''}` +
        (r.skipped.length ? `<details><summary>Skipped rows${r.skippedTotal > r.skipped.length ? ` (the first ${r.skipped.length})` : ''}</summary><ul class="issues">${r.skipped.map((s) => `<li>Line ${s.line}: ${esc(s.email)} (${esc(SKIPPED[s.reason] || s.reason)}${s.suggestion ? `, did they mean ${esc(s.suggestion)}?` : ''})</li>`).join('')}</ul></details>` : '');
    }).finally(() => { e.target.textContent = 'Import'; });
  };
  el.onclick = (e) => {
    const u = e.target.dataset.unsub, d = e.target.dataset.del;
    if (u) press(e.target, $('#rowErr'), async () => { await api('POST', `/api/contacts/${u}/unsubscribe`); await contacts(); });
    if (d && confirm('Erase this contact? Their data is deleted and they stay on the do-not-mail list.')) press(e.target, $('#rowErr'), async () => { await api('DELETE', `/api/contacts/${d}`); await contacts(); });
  };
}

// ---------- campaigns ----------
async function campaigns() {
  if (idIn()) return editor(idIn());
  const list = await api('GET', '/api/campaigns');
  $('#campaigns').innerHTML = `<div class="row"><h2 class="grow">Campaigns</h2><button id="newC">New campaign</button></div><p id="newErr" role="alert"></p>
    <div class="card"><table><tr><th>Name</th><th>Status</th><th>Sent</th><th>Opens</th><th>Clicks</th><th>Bounces</th><th>Spam</th><th>Unsubs</th></tr>
    ${list.map((c) => `<tr><td><a href="#campaigns/${c.id}">${esc(c.name)}</a><div class="muted">${esc(c.subject)}</div></td><td><span class="pill ${c.status}">${c.status}</span></td>
      <td>${num(c.stats.sent)}${c.stats.queued ? ` <span class="muted">(+${num(c.stats.queued)} queued)</span>` : ''}</td><td>${c.stats.openRate}%</td><td>${c.stats.clickRate}%</td>
      <td>${c.stats.bounceRate}%</td><td>${c.stats.complaintRate}%</td><td>${c.stats.unsubscribeRate}%</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No campaigns yet.</td></tr>'}</table></div>`;
  $('#newC').onclick = (e) => press(e.target, $('#newErr'), async () => { const c = await api('POST', '/api/campaigns', { name: 'New campaign' }); location.hash = `#campaigns/${c.id}`; });
}

const SENT = [['sent', 'sent'], ['queued', 'queued'], ['opened', 'opened'], ['clicked', 'clicked'], ['bounced', 'bounced'], ['complained', 'marked as spam'], ['unsubscribed', 'unsubscribed'], ['failed', 'not delivered'], ['skipped', 'left out']];
async function editor(id) {
  const hash = location.hash, c = await api('GET', `/api/campaigns/${id}`), draft = c.status === 'draft', off = draft ? '' : 'disabled';
  $('#campaigns').innerHTML = `<p><a href="#campaigns">All campaigns</a></p>
  <div class="row"><h2 class="grow"><span id="cname"></span> <span class="pill ${c.status}">${c.status}</span></h2>
    ${draft ? '<button class="ghost" id="testBtn">Send me a test</button><button class="accent" id="sendBtn"></button>' : ''}
    ${c.status === 'sending' ? '<button class="ghost" id="pauseBtn">Pause</button>' : ''}${c.status === 'paused' ? '<button class="accent" id="resumeBtn">Resume</button>' : ''}</div>
  <p class="warn" id="reason"></p>
  <p id="msg" role="status"></p>
  ${draft ? '' : '<div class="kpis" id="numbers"></div>'}
  <div class="grid2">
    <div>
      ${draft ? `<div class="card"><h3>Write with AI</h3>
        <p class="muted">${me.aiEnabled ? `Uses ${esc(me.aiModel)}. Check every fact before you send.` : 'No AI key is set on the server, so this fills a plain template.'}</p>
        <label>What is this email about?<textarea id="brief" placeholder="Diwali boxes are back: 12 sweets, ₹899, order by Oct 30 at ashasbakery.in/diwali"></textarea></label>
        <div class="row"><label class="grow">Tone<select id="tone"><option>friendly</option><option>professional</option><option>playful</option><option>urgent but honest</option></select></label>
        <label class="grow">Language<select id="lang"><option>English</option><option>Hindi</option><option>Hinglish</option><option>Tamil</option><option>Telugu</option><option>Bengali</option><option>Marathi</option><option>Kannada</option><option>Gujarati</option><option>Malayalam</option></select></label></div>
        <label>Links to use (one per line)<textarea id="links" style="min-height:50px"></textarea></label>
        <button id="aiBtn">Draft it</button> <span id="aiOut" class="muted" role="status"></span></div>` : ''}
      <div class="card" id="fields">
        <label>Campaign name<input id="name" maxlength="120" value="${esc(c.name)}" ${off}></label>
        <label>Subject<input id="subject" maxlength="300" value="${esc(c.subject)}" ${off}></label>
        <div id="alts"></div>
        <label>Preview text<input id="preheader" maxlength="300" value="${esc(c.preheader)}" ${off}></label>
        <label>Send to tag (blank = all subscribed)<input id="ctag" value="${esc(c.tag)}" ${off}></label>
        <label>Body (Markdown; {{first_name}} is replaced; a line like [button: Order now](https://…) makes a button)<textarea id="body" style="min-height:260px" ${off}>${esc(c.body_md)}</textarea></label>
        ${draft ? '<button id="saveBtn">Save</button>' : ''}
        <div id="issues"></div>
      </div>
    </div>
    <div class="card"><h3>Preview</h3><iframe class="preview" sandbox="" id="pv" title="Preview of the email"></iframe></div>
  </div>`;
  const say = (t, cls = '') => { if ($('#msg')) { $('#msg').className = cls; $('#msg').textContent = t; } };

  // Everything that depends on the saved campaign. Called again after each save, so the count on the button is never old.
  function show(x) {
    $('#cname').textContent = x.name; $('#reason').textContent = x.status_reason || '';
    if ($('#pv').srcdoc !== x.preview) $('#pv').srcdoc = x.preview;
    if (draft) {
      const issues = [...x.lint.map((i) => `<li class="${i.level === 'error' ? 'err' : 'warn'}">${esc(i.text)}</li>`), ...x.preflight.filter((p) => !x.lint.some((l) => l.text === p)).map((p) => `<li class="err">${esc(p)}</li>`)];
      $('#sendBtn').textContent = `Send to ${num(x.audience)} ${x.audience === 1 ? 'person' : 'people'}`;
      $('#issues').innerHTML = issues.length ? `<ul class="issues">${issues.join('')}</ul>` : '<p class="ok">Ready to send.</p>';
    } else $('#numbers').innerHTML = SENT.filter(([k], i) => i < 7 || x.stats[k]).map(([k, label]) => `<div class="kpi"><span class="muted">${label}</span><b>${num(x.stats[k])}</b></div>`).join('');
    return x;
  }
  show(c);

  if (draft) {
    const save = async (more = {}) => { const x = await api('PUT', `/api/campaigns/${id}`, { name: $('#name').value, subject: $('#subject').value, preheader: $('#preheader').value, body_md: $('#body').value, tag: $('#ctag').value.trim().toLowerCase(), ...more }); return location.hash === hash ? show(x) : x; };
    // Leaving a field saves it, so nothing is lost by clicking away.
    $('#fields').onchange = () => save().catch((e) => say(e.message, 'err'));
    $('#saveBtn').onclick = (e) => press(e.target, $('#msg'), async () => { await save(); say('Saved.', 'ok'); });
    $('#aiBtn').onclick = async (e) => {
      if ($('#body').value.trim() && !confirm('Replace the text you have with a new draft?')) return;
      e.target.disabled = true; $('#aiOut').textContent = 'Writing…';
      try {
        const d = await api('POST', '/api/ai/draft', { brief: $('#brief').value, tone: $('#tone').value, language: $('#lang').value, links: $('#links').value.split('\n').map((s) => s.trim()).filter(Boolean) });
        if (location.hash !== hash) return;
        $('#subject').value = d.subject; $('#preheader').value = d.preheader; $('#body').value = d.body_md;
        $('#alts').innerHTML = (d.subject_alternatives || []).map((s) => `<button class="ghost" data-alt="${esc(s)}">${esc(s)}</button>`).join(' ');
        $('#alts').onclick = (ev) => { if (ev.target.dataset.alt) { $('#subject').value = ev.target.dataset.alt; save().catch((err) => say(err.message, 'err')); } };
        await save({ ai_model: d.source });
        $('#aiOut').textContent = d.source === 'template' ? 'Template filled. Edit it before you send.' : 'Draft saved. Read it through and fix anything that is not right.';
      } catch (err) { if ($('#aiOut')) $('#aiOut').textContent = err.message; } finally { e.target.disabled = false; }
    };
    $('#testBtn').onclick = (e) => press(e.target, $('#msg'), async () => { await save(); const r = await api('POST', `/api/campaigns/${id}/test`); say(me.sendingEnabled ? `Test sent to ${r.to}.` : `Test for ${r.to} saved to the outbox.`, 'ok'); });
    $('#sendBtn').onclick = (e) => press(e.target, $('#msg'), async () => {
      const x = await save();
      if (x.audience && !confirm(`Send "${x.subject}" to ${num(x.audience)} ${x.audience === 1 ? 'person' : 'people'}? This can't be undone.`)) return;
      const r = await api('POST', `/api/campaigns/${id}/send`);
      await editor(id);
      say(`Queued ${num(r.queued)} emails${r.stages?.[1] ? `, sent in waves (${r.stages.map(num).join(' / ')}) because many contacts are new` : ''}.`, 'ok');
    });
  }
  for (const [sel, action] of [['#pauseBtn', 'pause'], ['#resumeBtn', 'send']]) if ($(sel)) $(sel).onclick = (e) => press(e.target, $('#msg'), async () => { await api('POST', `/api/campaigns/${id}/${action}`); await editor(id); });

  // While it is going out, keep the numbers fresh. When the status changes the buttons do too, so draw it all again.
  if (c.status === 'sending') setTimeout(async function look() {
    if (location.hash !== hash || !me) return;
    const x = await api('GET', `/api/campaigns/${id}`).catch(() => null);
    if (location.hash !== hash || !$('#pauseBtn')) return;
    if (x && x.status !== c.status) return editor(id);
    if (x) show(x);
    setTimeout(look, 4000);
  }, 4000);
}

// ---------- settings ----------
async function settings() {
  const [, rec] = await Promise.all([reloadMe(), api('GET', '/api/workspace/domain-record')]);
  const w = me.workspace, chk = w.domain_check ? JSON.parse(w.domain_check) : null, domain = w.from_email?.split('@')[1];
  const mark = (r) => (!chk?.domain ? '<span class="muted">not checked yet</span>' : r?.found ? '<span class="ok">found</span>' : '<span class="err">missing</span>') + (r?.note ? ` <span class="muted">${esc(r.note)}</span>` : '');
  $('#settings').innerHTML = `<div class="grid2">
    <div class="card"><h3>Sender</h3>
      <label>Business name<input id="s_name" maxlength="80" value="${esc(w.name)}"></label>
      <label>From name<input id="s_from_name" maxlength="80" value="${esc(w.from_name)}"></label>
      <label>From address (on your own domain)<input id="s_from" type="email" value="${esc(w.from_email)}" placeholder="news@ashasbakery.in"></label>
      <label>Reply-to<input id="s_reply" type="email" value="${esc(w.reply_to)}"></label>
      <label>Postal address (shown in every email)<textarea id="s_addr" maxlength="300" style="min-height:60px">${esc(w.postal_address)}</textarea></label>
      <button id="saveS">Save</button> <span id="sOut" role="status"></span></div>
    <div class="card"><h3>Domain ${w.domain_verified ? '<span class="pill sent">verified</span>' : '<span class="pill pending">not verified</span>'}</h3>
      ${domain ? `<p class="muted">Gmail and Yahoo require SPF, DKIM and DMARC for bulk senders, and we need to see that ${esc(domain)} is yours. Add these records where you manage the domain, then check.</p>
      <table><tr><th>Record</th><th>What it is</th><th></th></tr>
        <tr><td>Ownership</td><td>TXT <code>${esc(rec.name)}</code><br><code>${esc(rec.value)}</code></td><td>${mark(chk?.owner)}</td></tr>
        <tr><td>SPF</td><td>TXT on <code>${esc(domain)}</code>, starting with <code>v=spf1</code>. Keep exactly one.</td><td>${mark(chk?.spf)}</td></tr>
        <tr><td>DKIM</td><td>The records we give you for your domain</td><td>${mark(chk?.dkim)}</td></tr>
        <tr><td>DMARC</td><td>TXT <code>_dmarc.${esc(domain)}</code>, at least <code>v=DMARC1; p=none</code></td><td>${mark(chk?.dmarc)}</td></tr></table>
      <label>DKIM selectors (the part before <code>._domainkey</code> in each record)<input id="sel" placeholder="abc123 def456 ghi789" value="${esc((chk?.dkim?.selectors || []).map((s) => s.selector).join(' '))}"></label>
      <button id="chkBtn">Check DNS</button> <span id="chkOut" role="status"></span>` : '<p class="muted">Save a From address on your own domain first. Then we show you the DNS records to add.</p>'}
      <h3>Sending</h3><p>Provider: <b>${esc(me.provider)}</b>${me.sendingEnabled ? '' : ' (test mode, nothing is delivered)'}</p>
      <p class="muted">${esc(me.usage.planName)} plan: ${num(me.usage.used)} of ${num(me.usage.quota)} emails used. <a href="#billing">Billing</a></p></div>
    <form class="card" id="passForm"><h3>Password</h3>
      <input type="text" autocomplete="username" value="${esc(me.email)}" hidden>
      <label>Current password<input name="current" type="password" required autocomplete="current-password"></label>
      <label>${NEW_PASSWORD}<input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
      <button>Change password</button> <span id="passOut" role="status"></span></form></div>`;
  $('#saveS').onclick = (e) => press(e.target, $('#sOut'), async () => {
    await api('PUT', '/api/workspace', { name: $('#s_name').value, from_name: $('#s_from_name').value, from_email: $('#s_from').value, reply_to: $('#s_reply').value, postal_address: $('#s_addr').value });
    await settings(); // a new From address brings new records
    $('#sOut').className = 'ok'; $('#sOut').textContent = 'Saved';
  });
  if (domain) $('#chkBtn').onclick = (e) => press(e.target, $('#chkOut'), async () => { await api('POST', '/api/workspace/check-domain', { dkim_selectors: $('#sel').value }); await settings(); });
  $('#passForm').onsubmit = (e) => {
    e.preventDefault();
    press($('#passForm button'), $('#passOut'), async () => { await api('POST', '/api/password/change', Object.fromEntries(new FormData(e.target))); e.target.reset(); $('#passOut').className = 'ok'; $('#passOut').textContent = 'Changed. Other devices were signed out.'; });
  };
}

// ---------- billing ----------
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = ok; s.onerror = () => bad(new Error('Could not load Razorpay.')); document.head.append(s); });
}

// What to call a payment: [text, colour].
function payLabel(p) {
  if (p.refund_state === 'full') return ['refunded', 'stopped'];
  if (p.dispute_state === 'lost') return ['returned by the bank', 'stopped'];
  if (p.dispute_state === 'open') return ['disputed', 'pending'];
  if (p.status === 'paid') return [p.refund_state === 'partial' ? 'paid, partly refunded' : 'paid', 'sent'];
  return { processing: ['processing', 'pending'], review: ['being checked', 'pending'], created: ['not paid yet', 'pending'], expired: ['not paid', 'stopped'] }[p.status] || [p.status, 'stopped'];
}
const payPill = (p) => { const [text, colour] = payLabel(p); return `<span class="pill ${colour}">${esc(text)}</span>`; };
const paidAmount = (p) => (p.charged_total == null ? money(p.total, p.currency) : money(p.charged_total, p.charged_currency));
const isWaiting = (p) => ['created', 'processing'].includes(p.status);

let countries = null;
function countryOptions(codes, chosen) {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  countries ||= codes.map((c) => [c, names.of(c)]).sort((a, b) => a[1].localeCompare(b[1]));
  return countries.map(([c, n]) => `<option value="${c}" ${c === chosen ? 'selected' : ''}>${esc(n)}</option>`).join('');
}

async function billing() {
  const hash = location.hash, paid = Number(params().get('paid')) || 0;
  // Buyers land here right after paying. Asking for the payment first makes the server check it, so the plan below is up to date.
  const just = paid ? await api('GET', `/api/billing/payments/${paid}`).catch(() => null) : null;
  const [b] = await Promise.all([api('GET', '/api/billing'), reloadMe()]);
  if (location.hash !== hash) return;
  const a = b.allowance, country = b.profile.billing_country || 'IN', intl = country !== 'IN', seller = b.methods[intl ? 'card' : 'inr'], byDodo = seller === 'dodo', gst = !intl && !byDodo;
  const why = b.review_status !== 'approved' ? 'You can buy a plan once your account is approved to send.' : !me.verified ? 'Confirm your email address before you buy a plan.' : !seller ? `Payments ${intl ? 'from your country' : 'in rupees'} are not set up yet. Contact us and we will arrange it.` : '';
  const tone = (s) => (s === 'paid' ? 'ok' : s === 'failed' || s === 'expired' ? 'err' : 'warn');
  $('#billing').innerHTML = `
    ${just ? `<p id="paidMsg" class="${tone(just.status)}" role="status"><b>${esc(just.message)}</b></p>` : ''}
    <div class="kpis">
      <div class="kpi"><span class="muted">Plan</span><b>${esc(a.planName)}</b><span class="muted">${a.expired ? '<span class="err">ended</span>' : a.periodEnd ? `until ${date(a.periodEnd)}` : 'free allowance'}</span></div>
      <div class="kpi"><span class="muted">Emails left</span><b>${num(a.remaining)}</b><span class="muted">of ${num(a.quota)}${a.queued ? `, ${num(a.queued)} waiting to go out` : ''}</span></div>
    </div>
    ${why ? `<p class="warn">${esc(why)}</p>` : ''}
    <div class="row" style="align-items:stretch">${b.plans.map((p) => { const price = intl ? p.priceUSD : p.priceINR, cur = intl ? 'USD' : 'INR'; return `<div class="card grow" style="min-width:180px">
      <h3>${esc(p.name)}</h3><p><b>${num(p.emails)}</b> emails, 30 days</p>
      <p><b>${money(price.amount, cur)}</b> <span class="muted">${gst ? `+ GST = ${money(price.total, cur)}` : '+ any tax'}</span></p>
      <p class="muted">${intl ? money(Math.round((price.amount / p.emails) * 1000), cur) : `₹${Math.round((p.inr / p.emails) * 1000)}`} per 1,000 emails</p>
      <button data-buy="${p.id}" ${why ? 'disabled' : ''}>${a.plan === p.id && !a.expired ? 'Renew' : 'Buy'}</button></div>`; }).join('')}</div>
    <p id="buyErr" class="err" role="alert"></p>
    <p class="muted">${byDodo ? `Pay by ${intl ? 'card' : 'UPI or card'} on the page of our payment partner, Dodo Payments. It adds any tax for your country and emails you the invoice.` : 'Pay by UPI, card or netbanking.'}
      Plans are prepaid; there is no auto-renewal. A new purchase starts a fresh 30 days, and unused emails do not carry over.
      ${seller === 'mock' ? '<br><b>Test mode:</b> payments are not set up yet, so checkout opens a practice page and no money moves.' : byDodo && b.testMode ? `<br><b>Test mode:</b> no money moves. Pay with ${intl ? 'the test card 4242 4242 4242 4242' : 'the test UPI ID success@upi, or the test card 4576 2389 1277 1450'}, expiry 06/32, code 123.` : ''}</p>
    <div class="grid2">
      <div class="card"><h3>Billing details</h3>
        <label>Name on invoice<input id="b_name" maxlength="120" value="${esc(b.profile.billing_name)}"></label>
        <label>Country<select id="b_country">${countryOptions(b.countries, country)}</select></label>
        <div id="gstRows"><label>State<select id="b_state"><option value="">Pick your state</option>${Object.entries(b.states).map(([k, v]) => `<option value="${k}" ${b.profile.billing_state === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <label>GSTIN (optional, to claim input credit)<input id="b_gstin" value="${esc(b.profile.billing_gstin)}" placeholder="29ABCDE1234F1Z5"></label></div>
        <button id="saveBill">Save</button> <span id="billOut" role="status"></span></div>
      <div class="card"><h3>Payments</h3><table><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th><th></th></tr>
        ${b.payments.map((p) => `<tr><td>${date(p.paid_at || p.created_at)}</td><td>${esc(p.plan)}</td><td>${paidAmount(p)}</td><td>${payPill(p)}</td>
          <td>${p.invoice_no ? `<a href="/api/billing/invoices/${p.id}" target="_blank">${esc(p.invoice_no)}</a>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No payments yet.</td></tr>'}</table></div>
    </div>`;
  // State and GSTIN go on our own GST invoices. Dodo asks for what it needs on its own page.
  const askGst = () => { $('#gstRows').hidden = $('#b_country').value !== 'IN' || b.methods.inr === 'dodo'; };
  askGst(); $('#b_country').onchange = askGst;
  $('#saveBill').onclick = (e) => press(e.target, $('#billOut'), async () => {
    await api('PUT', '/api/billing/profile', { billing_name: $('#b_name').value, billing_country: $('#b_country').value, billing_state: $('#b_state').value, billing_gstin: $('#b_gstin').value });
    await billing();
    $('#billOut').className = 'ok'; $('#billOut').textContent = 'Saved';
  });
  $('#billing').onclick = (e) => {
    const plan = e.target.dataset.buy;
    if (!plan || (a.periodEnd && !a.expired && a.remaining > 0 && !confirm(`Your ${a.planName} plan still has ${num(a.remaining)} emails left until ${date(a.periodEnd)}. A new purchase starts now, and those emails don't carry over. Continue?`))) return;
    press(e.target, $('#buyErr'), async () => {
      const c = await api('POST', '/api/billing/checkout', { plan, method: intl ? 'card' : 'inr' });
      if (c.checkoutUrl) { location.href = c.checkoutUrl; return new Promise((r) => setTimeout(r, 8000)); } // the button stays off while the next page loads
      await loadRazorpay();
      await new Promise((closed) => new window.Razorpay({
        key: c.keyId, order_id: c.orderId, amount: c.amount, currency: c.currency, name: c.name, description: c.description, prefill: { email: c.email },
        handler: async (r) => { closed(); await api('POST', '/api/billing/razorpay/verify', r).catch(() => {}); location.hash = `#billing?paid=${c.paymentRef}`; }, // if this check fails, the webhook still confirms it
        modal: { ondismiss: closed },
      }).open());
    });
  };
  if (just && isWaiting(just)) watchPayment(paid, hash, 40);
}

// Looks every three seconds, for two minutes, whether a payment has been confirmed.
function watchPayment(id, hash, tries) {
  setTimeout(async () => {
    if (location.hash !== hash) return;
    const p = await api('GET', `/api/billing/payments/${id}`).catch(() => null);
    if (location.hash !== hash || !$('#paidMsg')) return;
    if (p && !isWaiting(p)) return billing();
    if (tries > 1) watchPayment(id, hash, tries - 1);
    else $('#paidMsg').textContent = 'The payment is not confirmed yet. We keep checking, and your plan starts as soon as it is. If you closed the payment page without paying, nothing was charged.';
  }, 3000);
}

// ---------- sender review (admins) ----------
async function admin() {
  if (!me.isAdmin) { location.hash = '#home'; return; }
  if (idIn()) return adminDetail(idIn());
  const status = params().get('status') ?? 'pending';
  const rows = await api('GET', `/api/admin/workspaces${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  $('#admin').innerHTML = `<h2>Review senders</h2>
    <p>${['pending', 'approved', 'rejected', 'new'].map((s) => `<a href="#admin?status=${s}">${s}</a>`).join(' · ')} · <a href="#admin?status=">all</a></p>
    <div class="card"><table><tr><th>Business</th><th>Owner</th><th>Review</th><th>Account</th><th>Plan</th><th>Contacts</th><th>Sent</th><th>Warnings</th><th>Applied</th></tr>
    ${rows.map((w) => `<tr><td><a href="#admin/${w.id}">${esc(w.name)}</a></td><td>${esc(w.owner)}</td><td><span class="pill ${w.review_status === 'approved' ? 'sent' : w.review_status === 'rejected' ? 'stopped' : 'pending'}">${w.review_status}</span></td>
      <td>${w.status === 'blocked' ? '<span class="err">blocked</span>' : 'active'}</td><td>${esc(w.plan)}</td><td>${num(w.contacts)}</td><td>${num(w.sent)}</td>
      <td>${w.highFlags ? `<span class="err">${w.highFlags} serious</span>` : ''} ${w.flags - w.highFlags ? `<span class="muted">${w.flags - w.highFlags} minor</span>` : ''}</td><td class="muted">${date(w.applied_at)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">Nobody here.</td></tr>'}</table></div>`;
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
        <p>${num(r.contacts)} contacts${r.contacts ? ` (${Object.entries(r.counts).map(([k, v]) => `${k} ${num(v)}`).join(', ')})` : ''}. Sent ${num(r.sent)}, bounced ${pct(r.bounced)}, spam ${pct(r.complained)}.</p>
        <p><b>Consent sources given at import:</b></p><ul class="issues">${r.sources.map((s) => `<li>${esc(s.source)} (${num(s.n)})</li>`).join('') || '<li class="muted">No imports yet.</li>'}</ul></div>
    </div>
    <div class="card"><h3>Decision</h3>
      <label>Note (the sender sees it when you reject or block)<textarea id="a_note" style="min-height:60px;font-family:inherit"></textarea></label>
      <div class="row">
        ${w.review_status !== 'approved' ? '<button class="accent" data-act="approve">Approve</button>' : ''}
        ${w.review_status !== 'rejected' ? '<button class="ghost" data-act="reject">Reject</button>' : ''}
        ${w.status === 'blocked' ? '<button class="ghost" data-act="unblock">Unblock</button>' : '<button class="ghost" data-act="block">Block sending</button>'}
        <span class="grow"></span><input id="a_quota" type="number" min="0" style="width:140px" aria-label="Emails allowed" value="${w.monthly_quota}"><button class="ghost" data-act="quota">Set quota</button>
      </div><p id="a_err" class="err" role="alert"></p></div>
    <div class="card"><h3>Payments</h3><table><tr><th>Date</th><th>Plan</th><th>Amount</th><th>Status</th><th>Provider's number</th><th></th></tr>
      ${d.payments.map((p) => `<tr><td>${date(p.paid_at || p.created_at)}</td><td>${esc(p.plan)}</td><td>${paidAmount(p)}</td><td>${payPill(p)}${p.fail_code ? `<div class="muted">${esc(p.fail_code)}</div>` : ''}</td>
        <td><span class="muted">${esc(p.provider)}</span> <code>${esc(p.provider_payment_id)}</code></td><td>${p.provider === 'dodo' ? `<button class="ghost" data-sync="${p.id}" title="Ask Dodo how this payment stands now">Check with Dodo</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">None.</td></tr>'}</table>
      ${d.disputes.length ? `<h3>Disputes</h3><table><tr><th>Payment</th><th>State</th><th>Reason</th><th>Answer by</th></tr>${d.disputes.map((x) => `<tr><td>${esc(d.payments.find((p) => p.id === x.payment_id)?.invoice_no || x.payment_id)}</td><td><span class="pill ${x.state === 'open' ? 'pending' : x.state === 'lost' ? 'stopped' : 'sent'}">${esc(x.state)}</span></td><td>${esc(x.reason)}</td><td>${x.state === 'open' && x.respond_by ? new Date(x.respond_by).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : ''}</td></tr>`).join('')}</table>` : ''}
      <p class="muted">Refund a payment or answer a dispute in the provider's dashboard. The plan here follows by itself.</p><p id="syncOut" role="status"></p></div>
    <div class="grid2">
      <div class="card"><h3>Random contacts</h3><table>${d.sample.map((c) => `<tr><td>${esc(c.email)}</td><td class="muted">${esc(c.consent_source)}</td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>'}</table></div>
      <div class="card"><h3>History</h3><table>${d.actions.map((x) => `<tr><td class="muted">${date(x.created_at)}</td><td>${esc(x.action)}</td><td>${esc(x.note)}</td><td class="muted">${esc(x.admin_email)}</td></tr>`).join('') || '<tr><td class="muted">No actions yet.</td></tr>'}</table>
        <h3>Campaigns</h3><table>${d.campaigns.map((c) => `<tr><td>${esc(c.subject)}</td><td><span class="pill ${c.status}">${c.status}</span></td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>'}</table></div>
    </div>`;
  $('#admin').onclick = (e) => {
    const { act, sync } = e.target.dataset;
    if (sync) press(e.target, $('#syncOut'), async () => { await api('POST', `/api/admin/payments/${sync}/sync`); await adminDetail(id); $('#syncOut').className = 'ok'; $('#syncOut').textContent = 'Up to date with Dodo.'; });
    if (!act || (act === 'block' && !confirm('Block sending for this account? Its running campaigns stop.'))) return;
    press(e.target, $('#a_err'), async () => { await api('POST', `/api/admin/workspaces/${id}/action`, { action: act, note: $('#a_note').value, monthly_quota: $('#a_quota').value }); await adminDetail(id); });
  };
}

boot();

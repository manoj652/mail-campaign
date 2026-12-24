// Plans and the plan calculator on the home and pricing pages. Prices come from the server's plan list, so they live in one place.
(async () => {
  const $ = (id) => document.getElementById(id);
  let data;
  try {
    const r = await fetch('/api/plans');
    if (!r.ok) throw new Error(r.status);
    data = await r.json();
  } catch {
    $('plans').innerHTML = '<p class="muted">Prices could not be loaded. Refresh the page to try again.</p>';
    return;
  }
  const plans = data.plans, trial = plans.find((p) => !p.days), paid = plans.filter((p) => p.days);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let cur = 'INR';
  try { if (localStorage.getItem('currency') === 'USD') cur = 'USD'; } catch { /* storage is off */ }
  // When Dodo Payments sells in rupees it works out the tax and sends the invoice, so neither can be promised here.
  const byDodo = data.rupeesBy === 'dodo';
  const n = (x) => x.toLocaleString(cur === 'INR' ? 'en-IN' : 'en-US');
  const price = (p) => (cur === 'INR' ? `₹${n(p.inr)}` : `$${n(p.usd)}`);
  const rate = (p) => (cur === 'INR' ? `₹${Math.round((p.inr / p.emails) * 1000)} per 1,000 emails, plus ${byDodo ? 'tax' : 'GST'}` : `$${((p.usd / p.emails) * 1000).toFixed(2)} per 1,000 emails`);

  function render() {
    document.querySelectorAll('#curToggle button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.cur === cur));
    $('plans').innerHTML = plans.map((p) => {
      const free = !p.days, pop = p.id === 'growth';
      return `<div class="plan${pop ? ' pop' : ''}"><div class="tag">${pop ? 'Most popular' : ''}</div><h3>${esc(p.name)}</h3><div class="p">${free ? 'Free' : price(p)}</div>
        <div class="e">${n(p.emails)} emails${free ? '' : `, ${p.days} days`}</div><small>${free ? 'to try it, once approved' : rate(p)}</small>
        <a class="btn${pop ? '' : ' ghost'}" href="/app?signup" aria-label="${free ? 'Start free' : `Choose ${esc(p.name)}`}">${free ? 'Start free' : 'Choose'}</a></div>`;
    }).join('');
    $('priceNote').textContent = cur === 'INR'
      ? (byDodo ? 'Any tax is added at checkout. Pay by UPI or card through our payment partner, Dodo Payments, which sends the invoice.'
        : `Prices exclude ${Math.round(data.gstRate * 100)}% GST. Pay by UPI, card or netbanking; GST invoice included.`)
      : 'Card payments from outside India go through our payment partner, Dodo Payments, which adds any local sales tax and sends the invoice.';
    calc();
  }

  function calc() {
    const contacts = Number($('ct').value), times = Number($('fq').value), need = contacts * times;
    $('cto').textContent = n(contacts);
    $('fqo').textContent = `${times} ${times === 1 ? 'email' : 'emails'}`;
    const pick = paid.find((p) => p.emails >= need), max = paid.at(-1).emails;
    let out;
    if (!pick) out = `<p>${n(need)} emails a month</p><b>Talk to us</b><p class="sub">That's more than our largest plan. <a href="/contact">Contact us</a> for a custom price.</p>`;
    // The trial is a one-time allowance, not a monthly one, so always say which plan comes after it.
    else if (need <= trial.emails) out = `<p>${n(need)} emails a month</p><b>Free to start</b><p class="sub">The trial covers your first ${n(trial.emails)} emails. After that, ${esc(pick.name)} fits at ${price(pick)} for ${pick.days} days.</p>`;
    else {
      const tax = cur === 'INR' && !byDodo ? `₹${n(Math.round(pick.inr * (1 + data.gstRate)))} with GST` : 'Any tax is added at checkout';
      out = `<p>${n(need)} emails a month fits <strong>${esc(pick.name)}</strong></p><b>${price(pick)}</b><p class="sub">${tax}. ${Math.round((need / pick.emails) * 100)}% of the plan used.</p>`;
    }
    $('res').innerHTML = out + paid.map((p) => `<div class="row${p === pick ? ' on' : ''}"><span>${esc(p.name)}</span><div><i style="width:${(p.emails / max) * 100}%"></i></div><span>${n(p.emails)}</span></div>`).join('');
  }

  $('curToggle').onclick = (e) => {
    const c = e.target.dataset.cur;
    if (!c) return;
    cur = c;
    try { localStorage.setItem('currency', c); } catch { /* storage is off */ }
    render();
  };
  $('ct').oninput = calc;
  $('fq').oninput = calc;
  $('calc').hidden = false;
  render();
  // The plans make the page taller, so a link to a section further down needs a second jump.
  if (location.hash.length > 1) document.getElementById(location.hash.slice(1))?.scrollIntoView();
})();

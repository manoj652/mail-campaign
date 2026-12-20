// Renders pricing on the home page from the server's plan list, so prices live in one place.
(async () => {
  let data;
  try { data = await (await fetch('/api/plans')).json(); } catch { return; }
  document.querySelectorAll('[data-app-name]').forEach((el) => { el.textContent = data.appName; });
  const plans = data.plans;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const n = (x) => x.toLocaleString('en-IN');
  function render(cur) {
    document.getElementById('plans').innerHTML = plans.map((p) => {
      const free = !p.days;
      const price = free ? 'Free' : cur === 'INR' ? `₹${n(p.inr)}` : `$${p.usd}`;
      const per = free ? 'to try it, once approved' : cur === 'INR' ? `₹${((p.inr / p.emails) * 1000).toFixed(0)} per 1,000 emails, plus GST` : `$${((p.usd / p.emails) * 1000).toFixed(2)} per 1,000 emails`;
      return `<div class="card plan${p.id === 'growth' ? ' pop' : ''}"><h3>${esc(p.name)}</h3><p class="price">${price}</p><p><b>${n(p.emails)}</b> emails${free ? '' : ', 30 days'}</p><p class="muted">${per}</p>
        <a class="btn${p.id === 'growth' ? '' : ' ghost'}" href="/app?signup">${free ? 'Start free' : 'Choose'}</a></div>`;
    }).join('');
    document.getElementById('priceNote').textContent = cur === 'INR'
      ? `Prices exclude ${Math.round(data.gstRate * 100)}% GST. Pay by UPI, card or netbanking; GST invoice included.`
      : 'Card payments from outside India go through our payment partner, which adds any local sales tax and sends the invoice.';
    document.querySelectorAll('#curToggle .chip').forEach((b) => b.classList.toggle('on', b.dataset.cur === cur));
  }
  document.getElementById('curToggle').onclick = (e) => { if (e.target.dataset.cur) render(e.target.dataset.cur); };
  render('INR');
})();

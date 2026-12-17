/* VibeCart — a small "vibe-coded" checkout used as a PlaytestSwarm target.
 *
 * Intentional, reproducible bugs (see README.md):
 *   1. Dead coupon button: the click handler is bound to `#coupon-apply`, but the
 *      button's id is `apply-coupon`, so "Apply" does nothing at all.
 *   2. Quantity race: every +/− click schedules a simulated repricing request (180 ms).
 *      Clicking twice inside that window overwrites the in-flight entry; the first
 *      response deletes it and the second response dereferences `undefined` → TypeError.
 *   3. Mobile CTA overflow (style.css `.summary`): at 390 px "Place order" is pushed off-screen.
 *
 * MIT License — playtest-swarm contributors.
 */
(function () {
  'use strict';
  const catalog = [
    { id: 'tee', name: 'Gradient Tee', price: 28 },
    { id: 'cap', name: 'Lo-fi Cap', price: 19 },
    { id: 'mug', name: 'Synthwave Mug', price: 14 },
  ];
  const cart = { lines: catalog.map((p) => ({ ...p, qty: 1, lineTotal: p.price })), discountPct: 0 };
  const inflight = {};
  const COUPONS = { VIBE10: 10, NEON20: 20 };

  const $ = (sel) => document.querySelector(sel);
  const money = (n) => '$' + n.toFixed(2);

  function render() {
    const ul = $('#lines');
    ul.innerHTML = '';
    for (const line of cart.lines) {
      const li = document.createElement('li');
      li.className = 'line';
      li.innerHTML =
        '<span class="name">' + line.name + '<br><small>' + money(line.price) + ' each</small></span>' +
        '<span class="qty">' +
        '<button type="button" data-action="dec" data-id="' + line.id + '" aria-label="Decrease ' + line.name + '"' + (line.qty <= 1 ? ' disabled' : '') + '>−</button>' +
        '<output>' + line.qty + '</output>' +
        '<button type="button" data-action="inc" data-id="' + line.id + '" aria-label="Increase ' + line.name + '">+</button>' +
        '</span>' +
        '<strong class="line-total">' + money(line.lineTotal) + '</strong>';
      ul.appendChild(li);
    }
    const subtotal = cart.lines.reduce((s, l) => s + l.lineTotal, 0);
    const discount = (subtotal * cart.discountPct) / 100;
    $('#subtotal').textContent = money(subtotal);
    $('#discount').textContent = '−' + money(discount);
    $('#total').textContent = money(subtotal - discount);
  }

  // Simulated pricing service round-trip.
  function reprice(line) {
    const seq = (inflight[line.id] ? inflight[line.id].seq : 0) + 1;
    inflight[line.id] = { line: line, seq: seq };
    setTimeout(function () {
      const req = inflight[line.id];
      delete inflight[line.id];
      req.line.lineTotal = req.line.price * req.line.qty; // BUG #2: req is undefined for the 2nd response
      render();
    }, 180);
  }

  $('#lines').addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn || btn.disabled) return;
    const line = cart.lines.find((l) => l.id === btn.dataset.id);
    line.qty += btn.dataset.action === 'inc' ? 1 : -1;
    line.qty = Math.max(1, line.qty);
    btn.closest('.line').querySelector('output').textContent = String(line.qty);
    reprice(line);
  });

  // BUG #1: wrong selector — nothing is ever bound to the visible Apply button.
  const couponBtn = document.querySelector('#coupon-apply');
  if (couponBtn) {
    couponBtn.addEventListener('click', function () {
      const code = $('#coupon-code').value.trim().toUpperCase();
      const pct = COUPONS[code];
      cart.discountPct = pct || 0;
      $('#coupon-msg').textContent = pct ? 'Applied ' + code + ' (−' + pct + '%)' : 'Code not recognised';
      render();
    });
  }

  $('#remix-btn').addEventListener('click', function () {
    const prompt = $('#vibe-prompt').value.trim() || 'midnight neon';
    let h = 0;
    for (const ch of prompt) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const hue = h % 360;
    document.documentElement.style.setProperty('--accent', 'hsl(' + hue + ' 85% 62%)');
    $('#vibe-caption').textContent = 'Vibe: ' + prompt.slice(0, 40);
  });

  $('#place-order').addEventListener('click', function () {
    const total = $('#total').textContent;
    $('#cart-view').hidden = true;
    $('#done-view').hidden = false;
    $('#done-msg').textContent = 'Charged ' + total + '. Thanks for vibing!';
  });

  $('#back-btn').addEventListener('click', function () {
    $('#done-view').hidden = true;
    $('#cart-view').hidden = false;
  });

  window.__PLAYTEST_PROBE__ = function () {
    return {
      scene: $('#done-view').hidden ? 'cart' : 'confirmation',
      progress: $('#done-view').hidden ? 0 : 1,
      qty: cart.lines.map((l) => l.qty).join(','),
    };
  };

  render();
})();

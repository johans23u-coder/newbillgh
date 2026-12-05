// Price list as an app: install shortcut on the phone / computer home screen.
// - First sign-in on a device: an "Install app" card pops up by itself (browsers need one tap to install).
// - Small ⬇ icon in the header any time; hidden once the app is installed / opened as the app.
// - iPhone/iPad (no install button in Safari): shows "Share → Add to Home Screen" steps.
(() => {
  const KEY = 'gh-app-asked';
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ua = navigator.userAgent;
  const ios = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const ipad = /ipad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // iPhone browsers: Messenger/Facebook/Instagram etc. open links in their own browser, which can't add to the home screen
  const iosInApp = ios && /FBAN|FBAV|FBIOS|FB_IAB|Messenger|Instagram|WhatsApp|Line\/|MicroMessenger|Snapchat|TikTok|musical_ly|GSA\//i.test(ua);
  const iosOther = ios && !iosInApp && /CriOS|FxiOS|EdgiOS|OPiOS|OPT\//i.test(ua); // Chrome, Firefox, Edge, Opera on iPhone
  let deferred = null;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/prices/sw.js', { scope: '/prices' }).catch(() => {});

  const btn = document.getElementById('app-dl');
  const hideAll = () => { if (btn) btn.hidden = true; close(); };
  if (standalone()) { if (btn) btn.hidden = true; try { localStorage.setItem(KEY, '1'); } catch (e) {} return; }

  const css = document.createElement('style');
  css.textContent = `.app-pop{position:fixed;inset:0;z-index:60;background:rgba(10,20,14,.45);display:flex;align-items:flex-end;justify-content:center;padding:14px;animation:appf .2s ease}
.app-card{background:#fff;color:#18241e;border-radius:20px;max-width:420px;width:100%;padding:20px;box-shadow:0 18px 50px rgba(0,0,0,.3);animation:appu .25s ease}
.app-card .ah{display:flex;gap:14px;align-items:center;margin-bottom:10px}.app-card img{width:56px;height:56px;border-radius:14px}
.app-card b{font-size:1.1rem}.app-card p{margin:6px 0 14px;color:#5d6862;font-size:.92rem}.app-card ol{margin:0 0 14px;padding-left:20px;color:#3d4842}
.app-row{display:flex;gap:8px}.app-row button{flex:1;padding:13px;border-radius:12px;font:700 1rem inherit;cursor:pointer;border:0}
.app-go{background:#2f7d4f;color:#fff}.app-no{background:#eef0ec;color:#3d4842}
@media(min-width:700px){.app-pop{align-items:center}}@keyframes appf{from{opacity:0}}@keyframes appu{from{transform:translateY(30px);opacity:0}}
@media (prefers-reduced-motion:reduce){.app-pop,.app-card{animation:none}}`;
  document.head.appendChild(css);

  let pop = null;
  function close() { if (pop) { pop.remove(); pop = null; } }
  window.appBusy = () => Boolean(pop); // don't let the 1-minute refresh close the install card
  function show(auto) {
    close();
    const share = '<b>Share</b> <span aria-hidden="true">⬆</span>';
    const steps = iosInApp
      ? '<p>This app\'s browser can\'t install it. Open the price list in <b>Safari</b> first:</p><ol><li>Tap <b>Copy link</b> below</li><li>Open <b>Safari</b>, paste the link in the address bar and go</li><li>Tap ' + share + ', then <b>Add to Home Screen</b> → <b>Add</b></li></ol>'
      : iosOther
        ? '<ol><li>Tap ' + share + ' in the address bar (or in the <b>⋯</b> menu)</li><li>Scroll down, tap <b>Add to Home Screen</b></li><li>Tap <b>Add</b></li></ol>'
        : ios
          ? '<ol><li>Tap ' + share + (ipad ? ' at the top of Safari' : ' at the bottom of Safari — on newer iPhones it\'s inside the <b>•••</b> menu') + '</li><li>Scroll down, tap <b>Add to Home Screen</b></li><li>Tap <b>Add</b></li></ol>'
          : deferred ? '<p>Open the price list straight from your home screen, like an app. No app store needed.</p>'
        : '<ol><li>Open the browser menu <b>⋮</b></li><li>Tap <b>Install app</b> or <b>Add to Home screen</b></li></ol>';
    pop = document.createElement('div');
    pop.className = 'app-pop';
    pop.innerHTML = `<div class="app-card" role="dialog" aria-modal="true" aria-label="Install app"><div class="ah"><img src="/public/app/icon-192.png" alt=""><div><b>Install the price list app</b><br><small style="color:#7c857f">${location.host}</small></div></div>${steps}
<div class="app-row">${deferred ? '<button type="button" class="app-go">⬇ Install</button>' : iosInApp ? '<button type="button" class="app-go app-copy">Copy link</button>' : ''}<button type="button" class="app-no">${deferred ? 'Not now' : 'OK'}</button></div></div>`;
    pop.addEventListener('click', (e) => { if (e.target === pop) close(); });
    pop.querySelector('.app-no').addEventListener('click', close);
    const go = pop.querySelector('.app-go');
    if (go && !iosInApp) go.addEventListener('click', install);
    if (go && iosInApp) go.addEventListener('click', () => copyLink(go));
    document.body.appendChild(pop);
    if (auto) try { localStorage.setItem(KEY, '1'); } catch (e) {}
  }
  async function copyLink(b) {
    const url = location.origin + '/prices';
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch (e) {
      const t = document.createElement('textarea'); t.value = url; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(t); t.select(); t.setSelectionRange(0, url.length);
      try { ok = document.execCommand('copy'); } catch (e2) {} t.remove();
    }
    b.textContent = ok ? '✓ Copied' : url;
  }
  async function install() {
    if (!deferred) return show(false);
    const d = deferred; deferred = null; close();
    d.prompt();
    try { await d.userChoice; } catch (e) {}
  }
  const asked = () => { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return true; } };

  if (btn) {
    btn.hidden = false;
    btn.addEventListener('click', () => (deferred ? install() : show(false)));
  }
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferred = e;
    if (btn) btn.hidden = false;
    if (!asked()) show(true); // first sign-in on this device: offer the app by itself
  });
  addEventListener('appinstalled', () => { deferred = null; hideAll(); try { localStorage.setItem(KEY, '1'); } catch (e) {} });
  // iPhone never fires beforeinstallprompt: show the steps once by itself after the first sign-in
  if (ios && !asked()) setTimeout(() => show(true), 800);
})();

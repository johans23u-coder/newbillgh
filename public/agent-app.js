// Price list as an app: install shortcut on the phone / computer home screen.
// - First sign-in on a device: an "Install app" card pops up by itself (browsers need one tap to install).
// - "📲 Install app" button (sign-in page + next to Signed in as) and a small ⬇ icon in the header any time; hidden once the app is installed / opened as the app.
// - iPhone/iPad (no install button in Safari): shows "Share → Add to Home Screen" steps.
(() => {
  const KEY = 'gh-app-asked';
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let deferred = null;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/prices/sw.js', { scope: '/prices' }).catch(() => {});

  const btns = [...document.querySelectorAll('#app-dl,[data-app-install]')]; // header icon + "Install app" buttons
  const signedIn = Boolean(document.getElementById('ag-list')); // the pop-up comes by itself only after sign-in
  const setBtns = (show) => btns.forEach((b) => { b.hidden = !show; });
  const hideAll = () => { setBtns(false); close(); };
  if (standalone()) { setBtns(false); try { localStorage.setItem(KEY, '1'); } catch (e) {} return; }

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
    const steps = ios
      ? '<ol><li>Tap the <b>Share</b> button <span aria-hidden="true">⬆</span> at the bottom of Safari</li><li>Tap <b>Add to Home Screen</b></li><li>Tap <b>Add</b></li></ol>'
      : deferred ? '<p>Open the price list straight from your home screen, like an app. No app store needed.</p>'
        : '<ol><li>Open the browser menu <b>⋮</b></li><li>Tap <b>Install app</b> or <b>Add to Home screen</b></li></ol>';
    pop = document.createElement('div');
    pop.className = 'app-pop';
    pop.innerHTML = `<div class="app-card" role="dialog" aria-modal="true" aria-label="Install app"><div class="ah"><img src="/public/app/icon-192.png" alt=""><div><b>Install the price list app</b><br><small style="color:#7c857f">${location.host}</small></div></div>${steps}
<div class="app-row">${deferred ? '<button type="button" class="app-go">⬇ Install</button>' : ''}<button type="button" class="app-no">${deferred ? 'Not now' : 'OK'}</button></div></div>`;
    pop.addEventListener('click', (e) => { if (e.target === pop) close(); });
    pop.querySelector('.app-no').addEventListener('click', close);
    const go = pop.querySelector('.app-go');
    if (go) go.addEventListener('click', install);
    document.body.appendChild(pop);
    if (auto) try { localStorage.setItem(KEY, '1'); } catch (e) {}
  }
  async function install() {
    if (!deferred) return show(false);
    const d = deferred; deferred = null; close();
    d.prompt();
    try { await d.userChoice; } catch (e) {}
  }
  const asked = () => { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return true; } };

  setBtns(true);
  btns.forEach((b) => b.addEventListener('click', () => (deferred ? install() : show(false))));
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferred = e;
    setBtns(true);
    if (signedIn && !asked()) show(true); // first sign-in on this device: offer the app by itself
  });
  addEventListener('appinstalled', () => { deferred = null; hideAll(); try { localStorage.setItem(KEY, '1'); } catch (e) {} });
  // iPhone never fires beforeinstallprompt: show the steps once by itself after the first sign-in
  if (ios && signedIn && !asked()) setTimeout(() => show(true), 800);
})();

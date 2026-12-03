// 🔔 Notifications: one bell in the top bar that collects alerts from every part of the billing system
// (inventory auditor, stock & cost checker, …). Modules add a provider: ctx.notifications.push((user) => group | null)
//   group = { key, title, icon, count, level: 'critical'|'high'|'warning'|'info', href, tab, items: [{ text, href, level }] }
// Same file in Garnish Hunt and Avenik.

const RANK = { critical: 0, high: 1, warning: 2, info: 3 };

export function install(ctx) {
  const { on, json, log } = ctx;
  if (!Array.isArray(ctx.notifications)) ctx.notifications = [];
  const cache = new Map(); // user id → { at, groups } — page loads stay fast

  function groupsFor(user, { fresh = false } = {}) {
    if (!user) return [];
    const c = cache.get(user.id);
    if (!fresh && c && Date.now() - c.at < 15e3) return c.groups;
    const groups = [];
    for (const fn of ctx.notifications) {
      try { const g = fn(user); if (g && g.count > 0) groups.push(g); } catch (e) { log.error(e); }
    }
    groups.sort((a, b) => (RANK[a.level] ?? 9) - (RANK[b.level] ?? 9) || b.count - a.count);
    cache.set(user.id, { at: Date.now(), groups });
    return groups;
  }
  const summary = (user, opts) => {
    const groups = groupsFor(user, opts);
    const count = groups.reduce((t, g) => t + g.count, 0);
    const level = groups[0]?.level || null;
    return { count, level, groups };
  };
  ctx.bell = (user) => { const s = summary(user); return { count: s.count, level: s.level }; };
  ctx.bellRefresh = (user) => cache.delete(user?.id);

  /** Puts the number of alerts on the tabs that lead to them (e.g. “🛡 Auditor 12”). */
  ctx.tabBadges = (user, body) => {
    if (!user || !body) return body;
    for (const g of groupsFor(user)) {
      if (!g.tab) continue;
      const re = new RegExp(`(<a href="${g.tab.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}"[^>]*>)([^<]*)(</a>)`, 'g');
      body = body.replace(re, (m, a, text, end) => (text.includes('tab-badge') ? m : `${a}${text}<span class="tab-badge lv-${g.level || 'info'}">${g.count > 999 ? '999+' : g.count}</span>${end}`));
    }
    return body;
  };

  on('GET', '/notifications', (req, res) => json(res, 200, summary(req.user, { fresh: true })));
}

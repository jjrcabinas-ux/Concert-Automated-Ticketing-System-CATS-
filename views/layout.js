// The frame around every page: header, navigation, messages and footer.
const { html, raw } = require('./html');
const { icon } = require('./icons');
const settings = require('../lib/settings');
const { fileInfo } = require('../lib/files');
const { can, ROLES } = require('../lib/auth');

const NAV = [
  { id: 'home', label: 'Dashboard', href: '/admin', icon: 'home', show: (u) => can(u, 'dashboard') },
  { id: 'sell', label: 'Sell', href: '/admin/sell', icon: 'ticket', show: (u) => can(u, 'sell') },
  { id: 'orders', label: 'Orders', href: '/admin/orders', icon: 'list', show: (u) => can(u, 'orders') },
  { id: 'gate', label: 'Gate', href: '/admin/checkin', icon: 'scan', show: (u) => can(u, 'gate') },
  { id: 'cash', label: 'Cash count', href: '/admin/cash', icon: 'cash', show: (u) => can(u, 'cash') && !can(u, 'money') },
  { id: 'money', label: 'Money', href: '/admin/income', icon: 'wallet', show: (u) => can(u, 'money') },
  { id: 'report', label: 'Report', href: '/admin/report', icon: 'chart', show: (u) => can(u, 'report') },
  { id: 'setup', label: 'Set up', href: '/admin/events', icon: 'sliders', show: (u) => can(u, 'setup') },
];
const TABS = {
  orders: [['All orders', '/admin/orders', 'orders'], ['Payments to check', '/admin/payments', 'verify']],
  money: [['Income', '/admin/income', 'money'], ['Expenses', '/admin/expenses', 'money'], ['Budget', '/admin/budget', 'money'], ['Cash counts', '/admin/cash', 'money']],
  report: [['Financial report', '/admin/report', 'report'], ['Activity log', '/admin/log', 'log']],
  setup: [['Concert', '/admin/events', 'setup'], ['Staff', '/admin/staff', 'setup'], ['Settings', '/admin/settings', 'setup']],
};

function brand(staff, user) {
  const logo = fileInfo(settings.get('logo_id'));
  return html`<a class="brand" href="${staff ? (user ? ROLES[user.role].home : '/admin') : '/'}">${logo ? html`<img src="/files/${logo.token}" alt="">` : html`<span class="mark">${icon('note', 18)}</span>`}<span>${settings.get('site_name')}</span></a>`;
}

function staffNav(user, active) {
  const items = NAV.filter((n) => n.show(user));
  if (items.length < 2) return '';
  const link = (n, cls) => html`<a href="${n.href}" class="${cls} ${n.id === active && 'on'}" ${n.id === active && raw('aria-current="page"')}>${icon(n.icon)}<span>${n.label}</span></a>`;
  const split = items.length > 5 ? 4 : items.length, rest = items.slice(split);
  return html`<nav class="main" aria-label="Main">${items.map((n, i) => link(n, i >= split ? 'wide' : ''))}
    ${rest.length ? html`<details class="more ${rest.some((n) => n.id === active) && 'on'}"><summary>${icon('more')}<span>More</span></summary><div class="sheet">${rest.map((n) => link(n, ''))}</div></details>` : ''}</nav>`;
}
const userMenu = (user) => html`<details class="me"><summary aria-label="Your account"><span class="mark">${icon('user', 18)}</span><span class="who">${user.name}<small>${ROLES[user.role].label}</small></span></summary>
  <div class="sheet"><a href="/admin/guide">${icon('help')}<span>How to use this</span></a><a href="/admin/account">${icon('lock')}<span>Change my password</span></a>
  <form method="post" action="/admin/logout"><button class="link">${icon('logout')}<span>Log out</span></button></form></div></details>`;

// p: { title, body, user, staff, active, tab, badges, events, event, flash, head, scripts, bodyAttrs, narrow, personal }
function layout(p) {
  const staff = !!p.staff, tabs = p.user && TABS[p.active]?.filter((t) => can(p.user, t[2]));
  const contact = settings.get('contact'), org = settings.get('org_name');
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${p.title}${p.title === settings.get('site_name') ? '' : ` | ${settings.get('site_name')}`}</title><meta name="theme-color" content="#e6e9ef">
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/icon-180.png"><link rel="stylesheet" href="/style.css">${p.head}${staff || p.personal ? raw('<meta name="robots" content="noindex">') : ''}
<script src="/app.js" defer></script>${(p.scripts || []).map((s) => html`<script src="${s}" defer></script>`)}</head>
<body class="${staff ? 'staff' : 'public'}" ${p.bodyAttrs}>
<a class="skip" href="#main">Skip to the page</a>
<header><div class="wrap">${brand(staff, p.user)}
  ${staff ? (p.user ? html`${p.events?.length > 1 ? html`<form class="pick" method="get" action="/admin/pick"><label class="vh" for="pick">Concert</label><select id="pick" name="event" data-autosubmit>${p.events.map((e) => html`<option value="${e.id}" ${e.id === p.event?.id && 'selected'}>${e.name}</option>`)}</select><noscript><button class="btn small">Open</button></noscript></form>` : ''}${staffNav(p.user, p.active)}${userMenu(p.user)}` : '')
    : html`<nav><a href="/">Concerts</a><a href="/find">Find my tickets</a></nav>`}</div></header>
<main class="wrap ${p.narrow && 'narrow'}" id="main">
${tabs?.length > 1 ? html`<nav class="tabs" aria-label="${NAV.find((n) => n.id === p.active)?.label}">${tabs.map(([label, href]) => html`<a href="${href}" class="${href === p.tab && 'on'}" ${href === p.tab && raw('aria-current="page"')}>${label}${p.badges?.[href] ? html` <b class="count">${p.badges[href]}</b>` : ''}</a>`)}</nav>` : ''}
${p.flash ? html`<div class="flash ${p.flash.type}" role="${p.flash.type === 'error' ? 'alert' : 'status'}">${icon(p.flash.type === 'error' ? 'alert' : 'check')}<span>${p.flash.text}</span></div>` : ''}
${p.body}</main>
<footer class="wrap">${staff ? settings.get('site_name') : html`${org || settings.get('site_name')}${contact ? html`<br>Questions? ${contact}` : ''}
  <nav><a href="/privacy">Privacy</a>${settings.get('refund_policy') ? html`<a href="/refunds">Refunds</a>` : ''}<a href="/admin">Staff</a></nav>`}</footer>
</body></html>`.toString();
}

module.exports = { layout };

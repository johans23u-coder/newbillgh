/* Garnish Hunt OMS — core: helpers, data layer, stock & money rules, roles, shell, router */
'use strict';
const $=id=>document.getElementById(id);
const h=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const n=v=>{const x=parseFloat(v);return isFinite(x)?x:0};
const tk=v=>{const r=Math.round(n(v));return(r<0?'−':'')+'৳'+Math.abs(r).toLocaleString('en-IN')};
const uid=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,7);
const fd=t=>t?new Date(t).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}):'—';
const ft=t=>new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
const ph=p=>String(p||'').replace(/\D/g,'').slice(-11);
const dkey=t=>{const d=new Date(t);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')};
const today=()=>dkey(Date.now());
const mkey=t=>dkey(t).slice(0,7);
const fromDate=s=>{const d=new Date(s+'T12:00');return isNaN(d)?Date.now():+d};
const clone=o=>JSON.parse(JSON.stringify(o));
const opts=(arr,sel,blank)=>(blank!=null?`<option value="">${h(blank)}</option>`:'')+arr.map(x=>{const [v,l]=Array.isArray(x)?x:[x,x];return `<option value="${h(v)}" ${String(v)===String(sel)?'selected':''}>${h(l)}</option>`}).join('');
const empty=(cols,msg)=>`<tr><td colspan="${cols}" class="empty">${msg}</td></tr>`;
const kpis=a=>a.map(([l,v,s,c])=>`<div class="kpi"><span>${l}</span><b ${c?`style="color:${c}"`:''}>${v}</b>${s?`<span>${s}</span>`:''}</div>`).join('');
const sum=(a,f)=>a.reduce((s,x)=>s+n(f(x)),0);

/* ---------- ui primitives ---------- */
const toast=t=>{const e=$('toast');e.textContent=t;e.classList.add('on');clearTimeout(toast.t);toast.t=setTimeout(()=>e.classList.remove('on'),2600)};
function modal(html,wide){$('mdlBox').innerHTML=html;$('mdlBox').style.width=wide?'min(860px,100%)':'';$('mdl').classList.add('on')}
function closeModal(){$('mdl').classList.remove('on')}
function ask(t,yes='Yes'){return new Promise(r=>{modal(`<p style="margin-top:0">${h(t)}</p><div class="mfoot"><button class="btn" id="mN">Cancel</button><button class="btn pri" id="mY">${h(yes)}</button></div>`);$('mY').onclick=()=>{closeModal();r(true)};$('mN').onclick=()=>{closeModal();r(false)}})}
const foot=(yes='Save')=>`<div class="mfoot"><button class="btn" id="mN">Cancel</button><button class="btn pri" id="mY">${h(yes)}</button></div>`;
function onModal(fn){$('mN').onclick=closeModal;$('mY').onclick=fn}

/* ---------- constants ---------- */
const ST=['Preorder','Pending','Confirmed','Hold','RTS','Shipped','Delivered','Partial','Pending Return','Returned','Cancelled'];
const LIST_ST=ST.filter(s=>s!=='Preorder');
const held=s=>s!=='Cancelled'&&s!=='Returned'&&s!=='Preorder';
const SHIPPEDISH=['Shipped','Delivered','Partial','Pending Return','Returned'];
const AREA={inside:'Inside Dhaka',outside:'Outside Dhaka',pickup:'Pickup'};
const sc=s=>'s-'+String(s).replace(/ /g,'-');
const pill=s=>`<span class="pill ${sc(s)}">${h(s)}</span>`;
const PLATFORMS=['Meta (Facebook/Instagram)','TikTok','Google','YouTube','Other'];
const EXP_CATS=['Ad spend','Packaging','Salary','Salary advance','Rent','Courier charges','Utilities','Internet & phone','Office','Transport','Other'];
const ROLES={admin:'Admin',manager:'Manager',moderator:'Moderator',warehouse:'Warehouse',accountant:'Accountant'};

/* ---------- data layer ---------- */
const COLS=['customers','departments','sms','orders','products','expenses','txns','suppliers','purchases','moves','branches','transfers','warranty','blocklist','tasks','staff','attendance','payroll','accounts','assets'];
const DEF={name:'Garnish Hunt',phone:'',address:'',prefix:'GH',dIn:70,dOut:130,cIn:60,cOut:110,couriers:'Steadfast, Pathao, RedX, Paperfly, Self delivery',sources:'Facebook, Instagram, TikTok, Website, WhatsApp, Phone, Shop',low:5,footer:'Thank you for shopping with us!',shifts:[{id:'day',name:'Day shift',start:'10:00',end:'19:00'}],grace:15,deductAbsent:true};
let SHOP={...DEF};
const D={};COLS.forEach(c=>D[c]=new Map());
let mode='server',readOnly=false,SF={enabled:false};
const ME={uid:null,name:'',owner:false,role:'admin',staff:null,username:''};
let USERS=[];
async function api(method,url,body){const r=await fetch(url,{method,credentials:'same-origin',headers:{'Content-Type':'application/json','X-Requested-With':'oms'},body:body===undefined?undefined:JSON.stringify(body)});let j={};try{j=await r.json()}catch(e){}if(r.status===401&&!/\/api\/(login|password)/.test(url)){showLogin();throw Object.assign(new Error('Please sign in'),{status:401})}if(!r.ok)throw Object.assign(new Error(j.error||('Error '+r.status)),{status:r.status,detail:j.detail});return j}
function saveErr(e){if(e.status===401)return;toast(e.status===403?(e.message||'Your role cannot change this'):e.status?e.message:'Could not save. Check your internet connection.');pull()}
const list=c=>[...D[c].values()];
const get=(c,id)=>D[c].get(id);
async function put(c,o){if(!o.id)o.id=uid();D[c].set(o.id,o);refresh();try{const b=clone(o);delete b.id;await api('PUT','/api/doc/'+c+'/'+encodeURIComponent(o.id),b)}catch(e){saveErr(e)}return o}
async function del(c,id){D[c].delete(id);refresh();try{await api('DELETE','/api/doc/'+c+'/'+encodeURIComponent(id))}catch(e){saveErr(e)}}
async function putShop(){try{await api('PUT','/api/doc/config/shop',clone(SHOP))}catch(e){saveErr(e)}paintShell();refresh()}
function sync(t,bad){$('sync').innerHTML=`<span class="dot" style="${bad?'background:var(--red)':''}"></span><span>${h(t)}</span>`}
/* live sync with the server */
let SEQ=0,pulling=false,pullAgain=false,ES=null;
async function pull(full){if(pulling){pullAgain=true;return}pulling=true;try{let more=true;while(more){const j=await api('GET','/api/sync?since='+(full?0:SEQ));if(j.full){COLS.forEach(c=>D[c]=new Map());SHOP={...DEF}}for(const d of j.docs){if(d.col==='config'){if(d.id==='shop'&&d.data)SHOP={...DEF,...d.data};continue}if(!D[d.col])continue;if(d.deleted||!d.data)D[d.col].delete(d.id);else D[d.col].set(d.id,{...d.data,id:d.id})}SEQ=j.seq;more=!!j.more;full=false}sync('Live');paintShell();refresh()}catch(e){if(e.status!==401)sync('Offline · retrying',true)}pulling=false;if(pullAgain){pullAgain=false;pull()}}
function listen(){if(ES)ES.close();ES=new EventSource('/api/events');ES.onmessage=e=>{if(+e.data>SEQ)pull()};ES.onerror=()=>sync('Reconnecting…',true);ES.onopen=()=>pull()}
async function loadUsers(){try{USERS=(await api('GET','/api/users')).users}catch(e){}}
const couriers=()=>String(SHOP.couriers).split(',').map(s=>s.trim()).filter(Boolean);
const sources=()=>String(SHOP.sources).split(',').map(s=>s.trim()).filter(Boolean);
function nextNo(col,field,prefix,start){let m=start;for(const o of D[col].values()){const k=parseInt(String(o[field]||'').replace(/\D/g,''));if(k>m)m=k}return prefix+(m+1)}

/* ---------- people ---------- */
const NAMES={};
const staffByUid=u=>u?list('staff').find(s=>s.uid===u):null;
function nameOf(u){if(!u)return'—';if(u==='steadfast')return'Steadfast';const s=staffByUid(u);if(s)return s.name;const x=USERS.find(y=>y.id===u);return x?(x.name||x.username):'Someone'}
function resolveNames(){}
function myRole(){ME.staff=staffByUid(ME.uid)||null;return ME.role}
/* ---------- branches & accounts ---------- */
const branches=()=>[{id:'main',name:'Main store'},...list('branches').sort((a,b)=>String(a.name).localeCompare(b.name))];
const brName=id=>(branches().find(b=>b.id===(id||'main'))||{name:'Main store'}).name;
const accounts=()=>[{id:'cash',name:'Cash in hand',type:'Cash',opening:0},...list('accounts').sort((a,b)=>String(a.name).localeCompare(b.name))];
const acName=id=>(accounts().find(a=>a.id===(id||'cash'))||{name:'Cash in hand'}).name;
function acctFlows(id,until=Infinity){let b=0;const a=accounts().find(x=>x.id===id);if(a)b+=n(a.opening);
  for(const t of D.txns.values()){if(t.t>until)continue;if(t.type==='in'&&(t.acct||'cash')===id)b+=n(t.amt);if(t.type==='out'&&(t.acct||'cash')===id)b-=n(t.amt);if(t.type==='transfer'){if((t.acct||'cash')===id)b-=n(t.amt);if(t.to===id)b+=n(t.amt)}}
  for(const e of D.expenses.values()){if(e.t>until)continue;if((e.acct||'cash')===id)b-=n(e.amt)}return b}
const acctSel=(id,v)=>`<select id="${id}">${opts(accounts().map(a=>[a.id,a.name]),v||'cash')}</select>`;
const brSel=(id,v)=>`<select id="${id}">${opts(branches().map(b=>[b.id,b.name]),v||'main')}</select>`;

/* ---------- order maths ---------- */
function courCost(o){if(!SHIPPEDISH.includes(o.status))return 0;if(o.courierCharge!=null&&o.courierCharge!=='')return n(o.courierCharge);return o.area==='outside'?n(SHOP.cOut):o.area==='pickup'?0:n(SHOP.cIn)}
function T(o){const it=o.items||[],sub=sum(it,i=>n(i.qty)*n(i.price)),disc=Math.min(n(o.disc),sub),total=Math.max(0,sub-disc+n(o.dlv)),cost=sum(it,i=>n(i.qty)*n(i.cost));
  let rev=0,collect=0,cogs=0;if(o.status==='Delivered'){rev=total;cogs=cost;collect=Math.max(0,total-n(o.adv))}else if(o.status==='Partial'){rev=n(o.partialAmt);cogs=total?cost*rev/total:0;collect=Math.max(0,rev-n(o.adv))}
  const cod=Math.max(0,total-n(o.adv)),due=(o.status==='Delivered'||o.status==='Partial')?(o.settled?0:collect):(o.status==='Cancelled'||o.status==='Returned')?0:cod;
  return{sub,disc,total,cost,rev,cogs,collect,cour:courCost(o),cod,due,qty:sum(it,i=>i.qty)}}

/* ---------- stock ---------- */
const prodStock=(p,br)=>br?n((p.stockBy||{})[br]):n(p.stock);
async function adjStock(pid,br,delta,reason,ref){const p=get('products',pid);if(!p||!delta)return;br=br||'main';const q=clone(p);q.stockBy=q.stockBy||{main:n(q.stock)};q.stockBy[br]=n(q.stockBy[br])+delta;q.stock=sum(Object.values(q.stockBy),x=>x);await put('products',q);
  await put('moves',{id:uid(),t:Date.now(),pid,name:p.name,br,delta,bal:q.stockBy[br],reason,ref:ref||'',by:ME.uid})}
async function orderStock(o,sign,why){for(const i of o.items||[])if(i.pid)await adjStock(i.pid,o.branch,sign*n(i.qty),why||(sign<0?'Order':'Order returned'),o.inv)}
async function setStatus(o,s,extra){if(o.status===s)return o;const prev=o.status,q=clone(o);q.status=s;q.hist=[...(q.hist||[]),{s,t:Date.now(),by:ME.uid}];Object.assign(q,extra||{});
  if(held(prev)&&!held(s))await orderStock(o,1,'Order '+s.toLowerCase());if(!held(prev)&&held(s))await orderStock(o,-1,prev==='Preorder'?'Preorder confirmed':'Order reopened');
  if(s==='Partial'&&!q.partialAmt)q.partialAmt=T(o).total;await put('orders',q);return q}

/* ---------- ranges ---------- */
const RANGES={today:'Today',yesterday:'Yesterday',d7:'Last 7 days',d30:'Last 30 days',month:'This month',lastmonth:'Last month',all:'All time'};
function rng(r){const d=new Date();d.setHours(0,0,0,0);const s=+d;switch(r){case'today':return[s,Infinity];case'yesterday':return[s-864e5,s];case'd7':return[s-6*864e5,Infinity];case'd30':return[s-29*864e5,Infinity];case'month':d.setDate(1);return[+d,Infinity];case'lastmonth':{d.setDate(1);const e=+d;d.setMonth(d.getMonth()-1);return[+d,e]}default:return[0,Infinity]}}
const inR=(t,r)=>{const [a,b]=rng(r);return t>=a&&t<b};
const rangeSel=(id,v)=>`<select id="${id}" class="auto">${opts(Object.entries(RANGES),v)}</select>`;

/* ---------- files ---------- */
function download(name,data){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([data]));a.download=name;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},1000)}
const csvOut=rows=>'﻿'+rows.map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(',')).join('\n');
function parseCSV(t){const rows=[];let r=[],f='',q=false;t=t.replace(/^﻿/,'');for(let i=0;i<t.length;i++){const c=t[i];if(q){if(c==='"'){if(t[i+1]==='"'){f+='"';i++}else q=false}else f+=c}else if(c==='"')q=true;else if(c===','){r.push(f);f=''}else if(c==='\n'||c==='\r'){if(c==='\r'&&t[i+1]==='\n')i++;r.push(f);rows.push(r);r=[];f=''}else f+=c}if(f!==''||r.length){r.push(f);rows.push(r)}return rows.filter(x=>x.some(v=>String(v).trim()))}
const PRINT_CSS='body{font:13px/1.45 Arial,sans-serif;color:#111;margin:0}.doc{max-width:760px;margin:24px auto;padding:24px;page-break-after:always}.doc:last-child{page-break-after:auto}.hd{display:flex;justify-content:space-between;gap:20px;border-bottom:3px solid #4b1f5c;padding-bottom:12px}h1{margin:0;font-size:24px;color:#4b1f5c}h2{margin:0;font-size:18px;letter-spacing:2px;color:#777}.to{display:flex;justify-content:space-between;gap:20px;margin:16px 0}small{color:#777}table{width:100%;border-collapse:collapse}th{background:#f1ecf4;text-align:left;padding:8px}td{padding:8px;border-bottom:1px solid #eee}.r{text-align:right;white-space:nowrap}.tot{width:300px;margin-left:auto;margin-top:10px}.tot td{border:0;padding:4px 8px}.g td{font-weight:700;font-size:15px;border-top:1px solid #ccc}.ft{text-align:center;color:#666;margin-top:24px}.sig{display:flex;justify-content:space-between;margin-top:60px}.sig div{border-top:1px solid #999;padding-top:4px;width:200px;text-align:center;color:#555}';
function printDoc(title,body){const f=document.createElement('iframe');f.style.cssText='position:fixed;right:0;bottom:0;width:0;height:0;border:0';document.body.appendChild(f);const d=f.contentDocument;d.open();d.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${h(title)}</title><style>${PRINT_CSS}</style></head><body>${body}</body></html>`);d.close();setTimeout(()=>{f.contentWindow.focus();f.contentWindow.print();setTimeout(()=>f.remove(),60000)},250)}
const docHead=(title,no,t)=>`<div class="hd"><div><h1>${h(SHOP.name)}</h1><div>${h(SHOP.address)}</div><div>${h(SHOP.phone)}</div></div><div style="text-align:right"><h2>${h(title)}</h2><div><b>${h(no)}</b></div><div>${fd(t)}</div></div></div>`;

/* ---------- menu, roles, router ---------- */
const I={dash:'<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>',ord:'<path d="M6 2l-3 4v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4zM3 6h18M16 10a4 4 0 01-8 0"/>',inv:'<path d="M21 8l-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8"/>',pur:'<path d="M3 3h2l2.4 12.2a2 2 0 002 1.8h8.2a2 2 0 002-1.6L21 8H6M9 21h.01M18 21h.01"/>',task:'<path d="M9 11l3 3 8-8M20 12v7a2 2 0 01-2 2H6a2 2 0 01-2-2V5a2 2 0 012-2h9"/>',ads:'<path d="M3 11l18-8v18L3 13zM7 12v6a2 2 0 004 0v-4"/>',cus:'<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-7 7-7s7 3 7 7M17 11a3 3 0 100-6M22 21c0-3-2-5-4-6"/>',cou:'<path d="M1 4h14v12H1zM15 9h4l3 3v4h-7M5.5 19a2 2 0 100-4 2 2 0 000 4zM18.5 19a2 2 0 100-4 2 2 0 000 4z"/>',hr:'<path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM22 21v-2a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8"/>',fin:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',rep:'<path d="M3 3v18h18M7 15l4-4 3 3 5-6"/>',set:'<circle cx="12" cy="12" r="3"/><path d="M12 1v3M12 20v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M1 12h3M20 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>'};
const ic=k=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${I[k]}</svg>`;
const MENU=[['dash','Dashboard','dashboard'],
 ['ord','Orders',[['New Order','new-order'],['Order List','orders'],['Web Orders','web-orders'],['POS (shop sale)','pos'],['Preorders','preorders'],['Super Edit','super-edit'],['Scan To Update','scan'],['Courier Invoice Upload','courier-invoice'],['Order Block List','blocklist']]],
 ['inv','Inventory',[['Inventory Dashboard','inv-dash'],['Products','products'],['Stock Ledger','stock-ledger'],['Stock Transfer','transfers'],['Branches','branches'],['Warranty','warranty'],['Low Stock Alert','low-stock']]],
 ['pur','Purchase',[['Purchase Dashboard','pur-dash'],['Purchase List','purchases'],['New Purchase','new-purchase'],['Suppliers','suppliers'],['Supplier Ledger','supplier-ledger']]],
 ['task','Task & Follow-up',[['Task Board','tasks'],['Follow-up Calls','followup'],['My Work','my-work']]],
 ['ads','Ads & Marketing',[['Ads Dashboard','ads'],['Record Ad Spend','ad-spend'],['Ad Profit Analysis','ad-profit'],['SMS Marketing','sms']]],
 ['cus','Customers',[['Customer List','customers'],['Bulk Upload (CSV)','import']]],
 ['cou','Courier',[['Steadfast','steadfast'],['Courier Report','courier'],['COD Settlement','settlement']]],
 ['hr','HRM',[['HR Dashboard','hr-dash'],['Staff & Roles','staff'],['Attendance','attendance'],['Attendance Report','attendance-report'],['Payroll','payroll'],['Shifts','shifts'],['Departments & SOP','departments']]],
 ['fin','Finance',[['Finance Dashboard','fin-dash'],['Accounts & Bank','accounts'],['Income & Expense','finance'],['Cash Flow','cashflow'],['Assets','assets']]],
 ['rep','Reports',[['Profit & Loss','reports'],['Business Report','business-report'],['Product Report','product-report'],['Employee Report','employee-report'],['Activity Log','audit']]],
 ['set','Settings',[['Business settings','settings'],['Logins & roles','users']]]];
const ACCESS={
 moderator:['web-orders','pos','sms','departments','steadfast','dashboard','new-order','orders','preorders','blocklist','customers','tasks','followup','my-work','attendance','products','low-stock','warranty'],
 warehouse:['inv-dash','pur-dash','import','pos','departments','steadfast','orders','scan','products','stock-ledger','transfers','branches','low-stock','warranty','purchases','new-purchase','tasks','my-work','attendance'],
 accountant:['fin-dash','pur-dash','hr-dash','business-report','departments','steadfast','dashboard','orders','settlement','courier','courier-invoice','accounts','finance','cashflow','assets','reports','product-report','employee-report','payroll','supplier-ledger','suppliers','purchases','ad-spend','ads','ad-profit','my-work','tasks','attendance'],
 manager:null,admin:null};
const allowed=r=>{const role=ME.role;if(role==='admin')return true;if(role==='manager')return!['settings','staff','payroll','shifts','users'].includes(r);if(r==='audit')return false;if(r==='account')return true;const a=ACCESS[role];return a?a.includes(r):false};
const VIEWS={};
const V=(name,obj)=>{VIEWS[name]=obj};
const openG=new Set(['Orders']);
function paintShell(){const r=route();
  $('menu').innerHTML=MENU.map(([k,l,sub])=>{if(typeof sub==='string')return allowed(sub)?`<a href="#${sub}" class="${r===sub?'on':''}">${ic(k)}${l}</a>`:'';const s=sub.filter(x=>allowed(x[1]));if(!s.length)return'';return `<div class="grp ${openG.has(l)||s.some(x=>x[1]===r)?'open':''}" data-g="${l}"><button type="button">${ic(k)}${l}<svg class="chev" viewBox="0 0 24 24" width="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg></button><div class="sub">${s.map(([sl,sr])=>`<a href="#${sr}" class="${r===sr?'on':''}">${sl}</a>`).join('')}</div></div>`}).join('');
  document.querySelectorAll('.top a[data-r]').forEach(a=>{a.classList.toggle('on',a.dataset.r===r);a.hidden=!allowed(a.dataset.r)});
  $('storeName').textContent=SHOP.name;$('logoL').textContent=(SHOP.name||'G')[0].toUpperCase();
  $('who').textContent=(ME.staff?ME.staff.name:(ME.name||'You'))+' · '+(ROLES[ME.role]||ME.role);
  $('modeL').innerHTML='<a href="#account">'+h(ME.username||'Account')+'</a> · <a href="#" id="logout">Sign out</a>'}
const route=()=>{const r=(location.hash||'').slice(1);return VIEWS[r]?r:(ME.role==='warehouse'?'orders':ME.role==='none'?'noaccess':'orders')};
let cur=null,rq=0;
const M=html=>{$('main').innerHTML=html};
function go(){let r=route();if(r!=='noaccess'&&!allowed(r))r=ME.role==='none'?'noaccess':'denied';cur=r;if(typeof closeDrawer==='function')closeDrawer();closeModal();paintShell();VIEWS[cur].mount();window.scrollTo(0,0)}
function refresh(){cancelAnimationFrame(rq);rq=requestAnimationFrame(()=>{if(cur&&VIEWS[cur]&&VIEWS[cur].refresh)VIEWS[cur].refresh();if(typeof drawerRefresh==='function')drawerRefresh();resolveNames()})}
const roNote=()=>readOnly?'<div class="warn">You have view-only access to this shop, so changes won\'t save.</div>':'';
const head=(title,right='')=>`${roNote()}<div class="ph"><h1>${h(title)}</h1><div class="acts">${right}</div></div>`;
V('denied',{mount(){M(head('Not available')+'<div class="card empty">Your role doesn\'t include this page. Ask an admin if you need it.</div>')}});
V('noaccess',{mount(){M(head('Welcome')+`<div class="card"><p style="margin-top:0">Your login isn't linked to a staff member yet.</p><p class="mut">Ask the shop admin to open <b>HRM → Staff & Roles</b>, add you, and link your login.</p></div>`)}});
/* generic search/selection state for list views */
function bindRange(id,obj,key,view){$(id).onchange=e=>{obj[key]=e.target.value;view.refresh()}}

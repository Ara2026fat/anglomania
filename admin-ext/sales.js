/* admin-ext/sales.js — «المبيعات»: sales, refunds, prices, expenses, monthly statement.
   Codes strictly to the Commerce API contract in api/README-EXT.md. No libraries. */
(function(){
'use strict';
if(!window.ADM)return;

/* ---------- constants & small helpers ---------- */
const CT='Africa/Cairo';
const METHODS=[['salla','سلة'],['bank','تحويل بنكي'],['stc_pay','STC Pay'],['cash','نقداً'],['other','أخرى'],['free','مجاني/هدية']];
const MN=Object.fromEntries(METHODS);
const MSHORT={salla:'سلة',stc_pay:'STC Pay',bank:'تحويل بنكي',cash:'نقداً',other:'أخرى',free:'هدية'};
const CATS=['إعلانات','أدوات واشتراكات','تصميم','رسوم','أخرى'];
const PERIODS=[['today','اليوم'],['week','هذا الأسبوع'],['month','هذا الشهر'],['last','الشهر الماضي'],['custom','مخصص بتاريخين']];
const PAGE=30;
const fm=n=>ar(Math.round(Number(n)||0))+' ر.س';
const mname=m=>MN[m]||(m?String(m):'أخرى');
const num=v=>{const s=latin(String(v==null?'':v)).replace(/[٬,\s]/g,'').trim();return /^\d+$/.test(s)?parseInt(s,10):NaN};
const arr=x=>Array.isArray(x)?x:[];
const enc=encodeURIComponent;

/* Africa/Cairo date maths (handles DST) */
function offAt(ms){try{const p=new Intl.DateTimeFormat('en-US',{timeZone:CT,timeZoneName:'longOffset'}).formatToParts(new Date(ms)).find(x=>x.type==='timeZoneName');const m=p&&/GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(p.value);if(m)return(m[1]==='-'?-1:1)*((+m[2])*3600+(+(m[3]||0))*60)*1000}catch(e){}return 7200000}
function cMid(Y,M,D){const g=Date.UTC(Y,M-1,D);let t=g-offAt(g-7200000);t=g-offAt(t);return Math.floor(t/1000)}
function cYMD(ts){try{return new Intl.DateTimeFormat('en-CA',{timeZone:CT,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ts*1000))}catch(e){return new Date(ts*1000).toISOString().slice(0,10)}}
const parseYMD=s=>String(s).split('-').map(Number);
function addD(Y,M,D,n){const d=new Date(Date.UTC(Y,M-1,D+n));return[d.getUTCFullYear(),d.getUTCMonth()+1,d.getUTCDate()]}
const pad=n=>String(n).padStart(2,'0');
const ymd=a=>a[0]+'-'+pad(a[1])+'-'+pad(a[2]);
function range(key,cu){
  const [Y,M,D]=parseYMD(cYMD(Math.floor(Date.now()/1000)));
  if(key==='today'){const n=addD(Y,M,D,1);return[cMid(Y,M,D),cMid(...n)]}
  if(key==='week'){const dow=new Date(Date.UTC(Y,M-1,D)).getUTCDay();const back=(dow+1)%7;const s=addD(Y,M,D,-back),e=addD(Y,M,D,1);return[cMid(...s),cMid(...e)]} // Egypt week starts Saturday
  if(key==='month'){const e=M===12?[Y+1,1]:[Y,M+1];return[cMid(Y,M,1),cMid(e[0],e[1],1)]}
  if(key==='last'){const s=M===1?[Y-1,12]:[Y,M-1];return[cMid(s[0],s[1],1),cMid(Y,M,1)]}
  if(key==='custom'&&cu&&cu.f&&cu.t){const f=parseYMD(cu.f),t=parseYMD(cu.t);return[cMid(...f),cMid(...addD(...t,1))]}
  return null;
}

/* ---------- styles (palette vars from the page; no new fonts/colors) ---------- */
const css=`
.sx .chips{display:flex;gap:8px;flex-wrap:wrap}
.chipb.on{background:var(--g);border-color:var(--g);color:#fff}
.sx .tile b{font-size:24px;overflow-wrap:anywhere}
.sx .tile b small{font-size:14px;font-weight:700;margin-inline-start:3px}
.sx .tile.neg b{color:var(--err)}
.sx-chart{margin-top:6px}
.sx-chart svg{width:100%;height:auto;display:block;overflow:visible}
.sx-bar rect.b{fill:var(--g2)}
.sx-bar:hover rect.b,.sx-bar:focus rect.b,.sx-bar.sel rect.b{fill:var(--gold)}
.sx-bar:focus{outline:none}
.sx-bar:focus-visible rect.h{stroke:var(--gold);stroke-width:2;fill:rgba(200,162,58,.12)}
.sx-chart text{font-family:var(--sans);fill:var(--mu);font-size:11px}
.sx-chart .vl{fill:var(--ink);font-weight:700}
.sx-chart line{stroke:var(--ln);stroke-width:1}
.sx-ro{min-height:28px;margin-top:6px;font-weight:700;color:var(--g)}
.sx-pay{display:block;width:100%;text-align:start;background:#fff;cursor:pointer}
.sx-pay:hover,.sx-pay:focus-visible{border-color:var(--gold)}
.sx-amt{color:var(--g);white-space:nowrap}
.sx-m{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.sx-m label{position:relative;display:grid;place-items:center;min-height:46px;border:2px solid var(--ln);border-radius:12px;font-weight:700;font-size:16px;text-align:center;cursor:pointer;padding:2px 4px;line-height:1.25;background:#fff}
.sx-m input{position:absolute;opacity:0;pointer-events:none}
.sx-m label:has(input:checked){background:var(--g);border-color:var(--g);color:#fff}
.sx-m label:focus-within{outline:3px solid var(--gold)}
.sx-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:10px 0;font-size:17px}
.sx-kv dt{color:var(--mu)}.sx-kv dd{margin:0;font-weight:700;overflow-wrap:anywhere}
.sx-pr{display:flex;gap:8px;align-items:center;padding:9px 0;border-top:1.5px solid var(--ln);flex-wrap:wrap}
.sx-pr:first-child{border-top:0}
.sx-pr .sn{flex:1 1 100%;font-weight:700;color:var(--g);overflow-wrap:anywhere}
.sx-pr input{flex:1 1 120px;min-width:0}
.sx details>summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px}
.sx details>summary::-webkit-details-marker{display:none}
.sx details>summary h2{margin:0}
.sx details>summary::after{content:'▾';color:var(--g);font-size:20px}
.sx details[open]>summary::after{content:'▴'}
.sx-pre{white-space:pre-wrap;font:inherit;font-size:17px;line-height:1.7;background:var(--iv);border:2px solid var(--ln);border-radius:12px;padding:12px;margin:10px 0}
.sx-bx{display:flex;gap:8px}.sx-bx>*{flex:1}
`;

/* ---------- state ---------- */
const S={p:'month',cu:null,rng:null,q:'',rows:[],total:0,files:null,prices:null,seq:{sum:0,pay:0,exp:0,pr:0},sum:null,exp:[],ch:null};
function ensureCss(){if(!document.getElementById('sx-css')){const s=document.createElement('style');s.id='sx-css';s.textContent=css;document.head.appendChild(s)}}
const sel=(id)=>document.getElementById(id);
const alive=()=>typeof tab!=='undefined'&&tab==='sales'&&sel('sx-sum');
const retry=(k,m)=>`<p class="empty" style="padding:14px 6px">${esc(m||'تعذّر التحميل.')}<br><button class="btn o s" type="button" data-sxr="${k}" style="margin-top:10px">إعادة المحاولة</button></p>`;
const loadingP='<p class="empty" style="padding:14px 6px">جارٍ التحميل…</p>';

/* ---------- shared data: files + prices ---------- */
async function getFiles(force){
  if(S.files&&!force)return{ok:true,files:S.files};
  const j=await api('/api/admin/rf/files');if(!j.ok)return j;S.files=arr(j.files);return{ok:true,files:S.files};
}
async function getPrices(force){
  if(S.prices&&!force)return{ok:true,prices:S.prices};
  const j=await api('/api/admin/rf/prices');if(!j.ok)return j;S.prices=(j.prices&&typeof j.prices==='object')?j.prices:{};return{ok:true,prices:S.prices};
}

/* ======================= VIEW ======================= */
async function view(){
  ensureCss();
  if(!S.rng)S.rng=range(S.p,S.cu)||range('month');
  const [tf,tt]=todayYMD();
  $('#pane').innerHTML=`<div class="sx">
   <div class="act" style="margin:0 0 12px"><button class="btn gold" type="button" id="sx-sale">+ تسجيل بيع</button><button class="btn o" type="button" id="sx-st">كشف شهري</button></div>
   <div class="card"><div class="chips" role="group" aria-label="الفترة">${PERIODS.map(([k,l])=>`<button class="chipb${S.p===k?' on':''}" type="button" data-sxp="${k}" aria-pressed="${S.p===k}">${l}</button>`).join('')}</div>
    <div id="sx-cu" ${S.p==='custom'?'':'hidden'} style="margin-top:10px"><div class="frm"><div><label class="l" for="sx-f" style="margin-top:0">من</label><input class="fld ltr" id="sx-f" type="date" value="${esc(S.cu?S.cu.f:tf)}"></div><div><label class="l" for="sx-t" style="margin-top:0">إلى</label><input class="fld ltr" id="sx-t" type="date" value="${esc(S.cu?S.cu.t:tt)}"></div></div><div class="er" id="sx-cue" role="alert"></div><button class="btn s" type="button" id="sx-ca">عرض</button></div>
    <p class="meta" id="sx-lbl" style="margin-top:8px"></p></div>
   <div id="sx-sum">${loadingP}</div>
   <div class="card"><div class="row" style="justify-content:space-between"><h2>العمليات</h2><button class="btn o s" type="button" id="sx-csv">تصدير CSV</button></div>
    <label class="l" for="sx-q" style="margin-top:6px">بحث (اسم المعلم، الجوال، الملف، المرجع)</label><input class="fld" id="sx-q" type="search" autocomplete="off" value="${esc(S.q)}">
    <div id="sx-pay" style="margin-top:10px">${loadingP}</div></div>
   <div class="card"><h2>المصروفات</h2><p class="meta" style="margin:0 0 6px">تُحسب من الربح. المعروض لنفس الفترة المختارة.</p>
    <form id="sx-ef"><span class="l" style="display:block;font-weight:700;font-size:16px;margin:8px 0 4px">النوع</span>
     <div class="chips" role="radiogroup" aria-label="نوع المصروف">${CATS.map((c,i)=>`<button class="chipb${i?'':' on'}" type="button" data-sxc="${esc(c)}" role="radio" aria-checked="${i?'false':'true'}">${esc(c)}</button>`).join('')}</div>
     <div class="frm"><div><label class="l" for="sx-ea">المبلغ (ر.س)</label><input class="fld ltr" id="sx-ea" type="text" inputmode="numeric" autocomplete="off" placeholder="0"></div><div><label class="l" for="sx-en">ملاحظة (اختياري)</label><input class="fld" id="sx-en" maxlength="200"></div></div>
     <div class="er" id="sx-ee" role="alert"></div><button class="btn s" type="submit" id="sx-eb">إضافة مصروف</button></form>
    <div id="sx-el" style="margin-top:12px">${loadingP}</div></div>
   <details class="card" id="sx-prd"><summary><h2>الأسعار</h2></summary><p class="meta" style="margin:6px 0 0">سعر كل ملف بالريال. اتركه فارغاً لو بلا سعر.</p><div id="sx-prl" style="margin-top:8px">${loadingP}</div></details>
  </div>`;
  bind();label();
  loadSum();loadPay(true);loadExp();loadPrices();
}

function todayYMD(){const t=cYMD(Math.floor(Date.now()/1000));return[t,t]}
function label(){const e=sel('sx-lbl');if(!e||!S.rng)return;e.textContent='من '+dfmt(S.rng[0])+' إلى '+dfmt(S.rng[1]-1)}

function bind(){
  sel('sx-sale').onclick=()=>openSale();
  sel('sx-st').onclick=openStatement;
  sel('sx-csv').onclick=e=>exportCsv(S.rng[0],S.rng[1],e.currentTarget,'anglomania-payments-'+cYMD(S.rng[0])+'_'+cYMD(S.rng[1]-1)+'.csv');
  $$('[data-sxp]').forEach(b=>b.onclick=()=>{
    S.p=b.dataset.sxp;
    $$('[data-sxp]').forEach(x=>{const on=x.dataset.sxp===S.p;x.classList.toggle('on',on);x.setAttribute('aria-pressed',on)});
    sel('sx-cu').hidden=S.p!=='custom';
    if(S.p!=='custom')applyRange()
  });
  sel('sx-ca').onclick=()=>{
    const f=sel('sx-f').value,t=sel('sx-t').value,er=sel('sx-cue');er.textContent='';
    if(!f||!t){er.textContent='اختر التاريخين.';return}
    if(f>t){er.textContent='تاريخ البداية بعد تاريخ النهاية.';return}
    S.cu={f,t};applyRange();
  };
  let tq;sel('sx-q').addEventListener('input',()=>{S.q=sel('sx-q').value;clearTimeout(tq);tq=setTimeout(()=>loadPay(true),300)});
  const pl=sel('sx-pay');
  pl.addEventListener('click',e=>{
    if(e.target.closest('[data-sxr]')){loadPay(true);return}
    if(e.target.closest('#sx-more')){loadPay(false);return}
    const b=e.target.closest('[data-i]');if(b){const p=S.rows[+b.dataset.i];if(p)openPay(p)}
  });
  sel('sx-sum').addEventListener('click',e=>{if(e.target.closest('[data-sxr]'))loadSum()});
  sel('sx-sum').addEventListener('click',barClick);
  sel('sx-sum').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){const g=e.target.closest('.sx-bar');if(g){e.preventDefault();showBar(g)}}});
  /* expenses */
  S.ecat=CATS[0];
  $$('[data-sxc]').forEach(b=>b.onclick=()=>{S.ecat=b.dataset.sxc;$$('[data-sxc]').forEach(x=>{const on=x===b;x.classList.toggle('on',on);x.setAttribute('aria-checked',on)})});
  sel('sx-ef').addEventListener('submit',addExpense);
  sel('sx-el').addEventListener('click',e=>{
    if(e.target.closest('[data-sxr]')){loadExp();return}
    const b=e.target.closest('[data-xdel]');if(b)arm(b,'تأكيد الحذف؟',async()=>{
      b.disabled=true;const r=await api('/api/admin/rf/expense/delete',{method:'POST',body:{id:b.dataset.xdel}});
      if(!r.ok){b.disabled=false;toast(r.error||'تعذّر الحذف.',true);return}
      toast('تم حذف المصروف');loadExp();loadSum()});
  });
  sel('sx-prl').addEventListener('click',e=>{
    if(e.target.closest('[data-sxr]')){loadPrices(true);return}
    const b=e.target.closest('[data-psave]');if(b)savePrice(b);
  });
  sel('sx-prl').addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.matches('[data-pin]')){e.preventDefault();const b=e.target.closest('.sx-pr').querySelector('[data-psave]');if(b)savePrice(b)}});
}
function applyRange(){S.rng=range(S.p,S.cu);label();loadSum();loadPay(true);loadExp()}

/* ---------- summary ---------- */
async function loadSum(){
  const box=sel('sx-sum');if(!box)return;const id=++S.seq.sum;box.innerHTML=loadingP;
  const [from,to]=S.rng;
  const j=await api(`/api/admin/rf/sales/summary?from=${from}&to=${to}`);
  if(id!==S.seq.sum||!sel('sx-sum'))return;
  if(!j.ok){sel('sx-sum').innerHTML=`<div class="card">${retry('sum',j.error)}</div>`;return}
  S.sum=j;renderSum(j);
}
const tile=(v,l,cls)=>`<div class="tile ${cls||''}"><b>${ar(Math.round(Number(v)||0))}<small>ر.س</small></b><span>${l}</span></div>`;
function renderSum(j){
  const T=j.totals||{};const cnt=Number(T.count)||0;
  const brow=(name,val,meta)=>`<div class="srow"><span class="sn">${esc(name)}</span><span class="sv">${val}</span>${meta?`<span class="sm">${meta}</span>`:''}</div>`;
  const sec=(h,rows,empty)=>`<div class="card ssec"><h2>${h}</h2>${rows.length?rows.join(''):`<p class="empty" style="padding:6px 0">${empty}</p>`}</div>`;
  const files=arr(j.by_file).slice(0,8).map(f=>brow(f.title||'ملف',fm(f.revenue),ar(f.count)+' عملية'));
  const meth=arr(j.by_method).map(m=>brow(mname(m.method),fm(m.revenue),ar(m.count)+' عملية'));
  const tch=arr(j.by_teacher).slice(0,8).map(t=>brow(t.name||'—',fm(t.revenue),ar(t.count)+' عملية'));
  sel('sx-sum').innerHTML=`<div class="tiles tiles6 fade">
    ${tile(T.revenue,'الإيراد')}${tile(T.refunds,'المسترد')}${tile(T.net,'الصافي')}${tile(T.expenses,'المصروفات')}
    ${tile(T.profit,'الربح',(Number(T.profit)||0)<0?'neg hot':'')}
    <div class="tile"><b>${ar(cnt)}</b><span>عدد العمليات${cnt?' · المتوسط '+fm(T.avg):''}</span></div></div>
   <div class="card"><h2>المبيعات حسب اليوم</h2>${chart(j)}</div>`+
   sec('أكثر الملفات مبيعاً',files,'لا مبيعات في هذه الفترة.')+
   sec('حسب طريقة الدفع',meth,'لا مبيعات في هذه الفترة.')+
   sec('أفضل المعلمين شراءً',tch,'لا مبيعات في هذه الفترة.');
}

/* ---------- bar chart (inline SVG, no libs) ---------- */
function chart(j){
  const [from,to]=S.rng;const map={};arr(j.by_day).forEach(x=>{map[x.d]={r:Number(x.revenue)||0,c:Number(x.count)||0}});
  let ds=[];
  const span=Math.round((to-from)/86400);
  if(span<=93){let c=parseYMD(cYMD(from));const last=cYMD(to-1);for(let g=0;g<100;g++){const k=ymd(c);ds.push(k);if(k>=last)break;c=addD(c[0],c[1],c[2],1)}}
  else ds=Object.keys(map).sort();
  const data=ds.map(d=>({d,r:(map[d]||{}).r||0,c:(map[d]||{}).c||0}));
  const total=data.reduce((a,x)=>a+x.r,0);
  if(!data.length||(!total&&!arr(j.by_day).length))return '<p class="empty" style="padding:10px 0">لا مبيعات في هذه الفترة.</p>';
  S.ch=data;
  const W=340,H=176,top=16,bot=26,pr=48,pl=4,pw=W-pr-pl,ph=H-top-bot,n=data.length,step=pw/n,bw=Math.max(2,Math.min(28,step*.68));
  const mx=Math.max(1,...data.map(x=>x.r));
  const nice=(()=>{const p=Math.pow(10,Math.floor(Math.log10(mx)));const f=mx/p;return(f<=1?1:f<=2?2:f<=5?5:10)*p})();
  const y=v=>top+ph-(v/nice)*ph;
  const every=Math.max(1,Math.ceil(17/step));
  let g='';
  [0,.5,1].forEach(f=>{const v=nice*f;g+=`<line x1="${pl}" x2="${W-pr}" y1="${y(v)}" y2="${y(v)}"/><text x="${W-pr+5}" y="${y(v)+4}">${ar(Math.round(v))}</text>`});
  const lbl=n<=10;
  data.forEach((x,i)=>{
    const cx=W-pr-(i+.5)*step,bh=x.r?Math.max(2,(x.r/nice)*ph):0,[,m,d]=parseYMD(x.d);
    const al=`${dfmt(Date.parse(x.d+'T12:00:00Z')/1000)}: ${fm(x.r)} · ${ar(x.c)} عملية`;
    g+=`<g class="sx-bar" tabindex="0" role="button" data-i="${i}" aria-label="${esc(al)}"><title>${esc(al)}</title><rect class="h" x="${cx-step/2}" y="${top}" width="${step}" height="${ph+bot-6}" fill="transparent" rx="4"/>`+
       (bh?`<rect class="b" x="${cx-bw/2}" y="${y(x.r)}" width="${bw}" height="${bh}" rx="3"/>`:`<line x1="${cx-bw/2}" x2="${cx+bw/2}" y1="${top+ph}" y2="${top+ph}" style="stroke:var(--mu);stroke-width:2"/>`)+
       (lbl&&x.r?`<text class="vl" x="${cx}" y="${y(x.r)-4}" text-anchor="middle">${ar(x.r)}</text>`:'')+
       ((i%every===0)?`<text x="${cx}" y="${H-8}" text-anchor="middle">${lbl?ar(d)+'/'+ar(m):ar(d)}</text>`:'')+`</g>`;
  });
  const best=data.reduce((a,x)=>x.r>a.r?x:a,data[0]);
  const sum=`مبيعات يومية بإجمالي ${fm(total)}${best.r?'، أعلى يوم '+dfmt(Date.parse(best.d+'T12:00:00Z')/1000)+' بقيمة '+fm(best.r):''}`;
  return `<div class="sx-chart"><svg viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(sum)}" preserveAspectRatio="xMidYMid meet">${g}</svg>
   <div class="sx-ro" id="sx-ro" aria-live="polite">${best.r?`أعلى يوم: ${dfmt(Date.parse(best.d+'T12:00:00Z')/1000)} · ${fm(best.r)}`:'اضغط على عمود لعرض التفاصيل.'}</div><p class="meta">اضغط على عمود لعرض يومه.</p></div>`;
}
function barClick(e){const g=e.target.closest('.sx-bar');if(g)showBar(g)}
function showBar(g){
  const x=(S.ch||[])[+g.dataset.i];if(!x)return;
  $$('.sx-bar.sel').forEach(b=>b.classList.remove('sel'));g.classList.add('sel');
  const ro=sel('sx-ro');if(ro)ro.textContent=`${dfmt(Date.parse(x.d+'T12:00:00Z')/1000)} · ${fm(x.r)} · ${ar(x.c)} عملية`;
}

/* ---------- payments list ---------- */
const STAT={paid:['g','مدفوع'],refunded:['r','مُسترد'],partial_refund:['w','استرداد جزئي']};
function payRow(p,i){
  const st=STAT[p.status]||['n',p.status||''];
  return `<button type="button" class="ent sx-pay" data-i="${i}"><div class="who"><b>${esc(p.teacher_name||'—')}</b><b class="sx-amt">${Number(p.amount)?fm(p.amount):'مجاني'}</b></div>
   <div class="meta">${esc(p.file_title||'—')} · ${esc(mname(p.method))}</div>
   <div class="row" style="margin-top:4px"><span class="meta">${esc(tfmt(p.ts))}</span><span class="tag ${st[0]}">${st[1]}</span>${Number(p.refunded_amount)?`<span class="meta">مُسترد ${fm(p.refunded_amount)}</span>`:''}</div></button>`;
}
async function loadPay(reset){
  const box=sel('sx-pay');if(!box)return;const id=++S.seq.pay;
  if(reset){S.rows=[];S.total=0;box.innerHTML=loadingP}
  else{const mb=sel('sx-more');if(mb){mb.disabled=true;mb.textContent='جارٍ التحميل…'}}
  const [from,to]=S.rng,q=latin(S.q.trim());
  const j=await api(`/api/admin/rf/payments?from=${from}&to=${to}&limit=${PAGE}&offset=${S.rows.length}`+(q?'&q='+enc(q):''));
  if(id!==S.seq.pay||!sel('sx-pay'))return;
  if(!j.ok){if(reset)sel('sx-pay').innerHTML=retry('pay',j.error);else{const mb=sel('sx-more');if(mb){mb.disabled=false;mb.textContent='تحميل المزيد'}toast(j.error||'تعذّر التحميل.',true)}return}
  S.rows=S.rows.concat(arr(j.payments));S.total=Number(j.total)||S.rows.length;
  if(!S.rows.length){sel('sx-pay').innerHTML=`<p class="empty" style="padding:14px 6px">${q?'لا نتائج مطابقة للبحث.':'لا عمليات في هذه الفترة.'}</p>`;return}
  sel('sx-pay').innerHTML=`<p class="meta" style="margin:0 0 8px">${ar(S.rows.length)} من ${ar(S.total)} عملية</p><div class="tl">${S.rows.map(payRow).join('')}</div>`+
    (S.rows.length<S.total?`<button class="btn o s" type="button" id="sx-more" style="margin-top:12px;width:100%">تحميل المزيد</button>`:'');
}

/* ---------- payment details + refund ---------- */
function openPay(p){
  const paid=Number(p.amount)||0,rf=Number(p.refunded_amount)||0,rem=Math.max(0,paid-rf),st=STAT[p.status]||['n',p.status||''];
  const kv=(k,v)=>v?`<dt>${k}</dt><dd>${v}</dd>`:'';
  openModal(`<h3>تفاصيل العملية</h3><div class="row" style="margin-top:4px"><span class="tag ${st[0]}">${st[1]}</span></div>
   <dl class="sx-kv">${kv('المعلم',esc(p.teacher_name||'—')+(p.teacher_phone?` <span class="ph">+${esc(p.teacher_phone)}</span>`:''))}${kv('الملف',esc(p.file_title||'—'))}${kv('المبلغ',paid?fm(paid):'مجاني')}${rf?kv('المسترد',fm(rf)):''}${kv('الطريقة',esc(mname(p.method)))}${kv('المرجع',p.ref?`<span class="ph">${esc(p.ref)}</span>`:'')}${kv('رقم الطلب',p.order_id?`<span class="ph">${esc(p.order_id)}</span>`:'')}${kv('ملاحظة',esc(p.note))}${kv('التاريخ',esc(tfmt(p.ts)))}${kv('سجّلها',esc(p.by))}</dl>
   ${rem>0&&paid>0?`<form id="sx-rf" style="border-top:2px dashed var(--ln);padding-top:6px"><h3 style="font-size:19px;margin-top:6px">استرجاع</h3>
     <label class="l" for="sx-ra">مبلغ الاسترجاع (ر.س) — المتبقي ${fm(rem)}</label><input class="fld ltr" id="sx-ra" type="text" inputmode="numeric" value="${rem}" autocomplete="off">
     <label class="row" style="margin-top:10px;gap:10px;cursor:pointer"><input type="checkbox" id="sx-rv" checked style="width:22px;height:22px"><span style="font-weight:700">إلغاء الملف من غرفته</span></label>
     <div class="er" id="sx-re" role="alert"></div>
     <div class="act"><button class="btn dng" type="submit" id="sx-rb">استرجاع</button><button class="btn o" type="button" data-close>إغلاق</button></div></form>`
    :`<div class="act"><button class="btn o" type="button" data-close>إغلاق</button></div>`}`);
  const f=sel('sx-rf');if(!f)return;
  f.addEventListener('submit',ev=>{
    ev.preventDefault();const er=sel('sx-re');er.textContent='';
    const a=num(sel('sx-ra').value);
    if(!(a>0)){er.textContent='اكتب مبلغاً صحيحاً أكبر من صفر.';return}
    if(a>rem){er.textContent='المبلغ أكبر من المتبقي ('+fm(rem)+').';return}
    const b=sel('sx-rb');
    arm(b,'تأكيد استرجاع '+fm(a)+'؟',async()=>{
      b.disabled=true;
      const r=await api('/api/admin/rf/refund',{method:'POST',body:{payment_id:p.id,amount:a,revoke:sel('sx-rv').checked}});
      if(!r.ok){b.disabled=false;er.textContent=r.error||'تعذّر الاسترجاع.';return}
      closeModal();toast('تم الاسترجاع ✔'+(sel('sx-rv')?'':''));loadSum();loadPay(true);
    });
  });
}

/* ======================= SALE FORM ======================= */
async function openSale(pre){
  ensureCss();pre=pre||{};
  openModal(`<h3>تسجيل بيع</h3><p class="empty" id="sxs-ld">جارٍ التحميل…</p>`);
  const [fj,pj]=await Promise.all([getFiles(),getPrices()]);
  if(!sel('sxs-ld'))return; // closed meanwhile
  if(!fj.ok){sel('sxs-ld').innerHTML=`${esc(fj.error||'تعذّر تحميل الملفات.')}<br><button class="btn o s" type="button" id="sxs-rt" style="margin-top:10px">إعادة المحاولة</button> <button class="btn o s" type="button" data-close style="margin-top:10px">إغلاق</button>`;sel('sxs-rt').onclick=()=>openSale(pre);return}
  const prices=pj.ok?pj.prices:{};
  const files=S.files.filter(f=>f.active);
  const st={t:null,touched:false,method:'bank',lastPaid:''};
  const fOpts=files.map(f=>`<option value="${esc(f.id)}">${esc(f.title)}${f.kind==='free'?' (مجاني)':''}</option>`).join('');
  openModal(`<h3>تسجيل بيع</h3>
   <form id="sxs" novalidate>
    <span class="l" style="display:block;font-weight:700;font-size:16px;margin:12px 0 4px">١ · المعلم</span><div id="sxs-t"></div>
    <label class="l" for="sxs-f">٢ · الملف</label><select class="fld" id="sxs-f"><option value="">اختر ملفاً…</option>${fOpts}</select><div class="meta" id="sxs-ph" style="margin-top:4px"></div>
    <label class="l" for="sxs-a">المبلغ (ر.س)</label><input class="fld ltr" id="sxs-a" type="text" inputmode="numeric" autocomplete="off" placeholder="0">
    <span class="l" style="display:block;font-weight:700;font-size:16px;margin:12px 0 4px">طريقة الدفع</span>
    <div class="sx-m" role="radiogroup" aria-label="طريقة الدفع">${METHODS.map(([k,l])=>`<label><input type="radio" name="sxm" value="${k}"${k===st.method?' checked':''}><span>${k==='free'?'هدية':l}</span></label>`).join('')}</div>
    <label class="l" for="sxs-r">المرجع / رقم العملية (اختياري)</label><input class="fld ltr" id="sxs-r" maxlength="60" autocomplete="off">
    <label class="l" for="sxs-n">ملاحظة (اختياري)</label><input class="fld" id="sxs-n" maxlength="200">
    <span class="l" style="display:block;font-weight:700;font-size:16px;margin:12px 0 4px">مدة الملف</span>
    <div class="seg" role="radiogroup" aria-label="المدة"><label><input type="radio" name="sxd" value="life" checked><span>دائم</span></label><label><input type="radio" name="sxd" value="days"><span>عدد أيام</span></label></div>
    <div id="sxs-dw" hidden style="margin-top:8px"><input class="fld ltr" id="sxs-d" type="text" inputmode="numeric" placeholder="عدد الأيام" aria-label="عدد الأيام"><div class="row" style="margin-top:8px">${[30,90,180,365].map(n=>`<button class="chipb" type="button" data-sxd="${n}">${ar(n)} يوماً</button>`).join('')}</div></div>
    <div class="er" id="sxs-e" role="alert"></div>
    <div class="act"><button class="btn" type="submit" id="sxs-b">تسجيل البيع ومنح الملف</button><button class="btn o" type="button" data-close>إلغاء</button></div></form>`);
  const A_=sel('sxs-a'),F=sel('sxs-f');setTimeout(()=>{const m=sel('mdl');if(m)m.scrollTop=0},0);
  const method=()=>document.querySelector('input[name=sxm]:checked').value;
  const priceOf=id=>{const v=prices[id];return v==null?null:Number(v)};
  /* teacher area */
  const tArea=sel('sxs-t');
  function showSel(){
    const t=st.t;
    tArea.innerHTML=`<div class="ent" style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap"><span><b style="color:var(--g)">${esc(t.name)}</b>${t.phone?`<br><span class="ph">+${esc(t.phone)}</span>`:''}</span><span class="row">${t.room_enabled===0||t.room_enabled===false?'<span class="tag w">بدون غرفة</span>':''}<button class="btn o s" type="button" id="sxs-ch">تغيير</button></span></div>${t.room_enabled===0||t.room_enabled===false?'<div class="warn" style="margin-top:8px">غرفة هذا المعلم غير مفعّلة؛ لن يرى الملف حتى تفعّلها من تبويب «معلمون».</div>':''}`;
    sel('sxs-ch').onclick=()=>{st.t=null;showSearch('')};
  }
  function showSearch(v,msg){
    tArea.innerHTML=`<input class="fld" id="sxs-q" type="search" autocomplete="off" placeholder="اسم المعلم أو رقم جواله" aria-label="بحث عن معلم" value="${esc(v||'')}"><div id="sxs-l" style="margin-top:8px">${msg||''}</div>`;
    let t;const q=sel('sxs-q');q.addEventListener('input',()=>{clearTimeout(t);t=setTimeout(()=>run(q.value),250)});
    sel('sxs-l').addEventListener('click',e=>{const b=e.target.closest('[data-tp]');if(b){st.t=st.res[+b.dataset.tp];showSel()}});
  }
  async function find(q){
    q=latin(String(q||'').trim());if(!q)return{ok:true,list:[]};
    let j=await api('/api/admin/rf/teachers?q='+enc(q));if(!j.ok)return j;
    let l=arr(j.teachers||j.users);
    const d=q.replace(/\D/g,'');
    if(!l.length&&/^0\d{9,}$/.test(d)){const j2=await api('/api/admin/rf/teachers?q='+enc('2'+d));if(j2.ok)l=arr(j2.teachers||j2.users)}
    l=l.slice().sort((a,b)=>(b.room_enabled?1:0)-(a.room_enabled?1:0));
    return{ok:true,list:l};
  }
  async function run(q){
    const L=sel('sxs-l');if(!L)return;q=String(q||'').trim();
    if(!q){L.innerHTML='';return}
    L.innerHTML='<p class="meta">جارٍ البحث…</p>';
    const r=await find(q);if(!sel('sxs-l')||sel('sxs-q').value.trim()!==q)return;
    if(!r.ok){sel('sxs-l').innerHTML=`<p class="er">${esc(r.error||'تعذّر البحث.')}</p>`;return}
    st.res=r.list;
    sel('sxs-l').innerHTML=r.list.length?'<div class="tl">'+r.list.map((x,i)=>`<button type="button" class="ent" data-tp="${i}" style="text-align:start;display:flex;justify-content:space-between;gap:8px;align-items:center"><span><b style="color:var(--g)">${esc(x.name)}</b><br><span class="ph">+${esc(x.phone)}</span></span>${x.room_enabled?'<span class="tag g">غرفة مفعّلة</span>':'<span class="tag n">بدون غرفة</span>'}</button>`).join('')+'</div>':'<div class="warn">هذا المعلم غير مسجّل بعد، اطلب منه التسجيل أولاً.</div>';
  }
  const NOTFOUND='<div class="warn">هذا المعلم غير مسجّل بعد، اطلب منه التسجيل أولاً.</div>';
  if(pre.user_id&&(pre.name||pre.phone)&&!pre.phone){st.t={id:pre.user_id,name:pre.name,phone:''};showSel()}
  else if(pre.phone||pre.name){
    showSearch(pre.phone||pre.name,'<p class="meta">جارٍ البحث…</p>');
    find(pre.phone||pre.name).then(r=>{
      if(!sel('sxs-l'))return;
      if(!r.ok){sel('sxs-l').innerHTML=`<p class="er">${esc(r.error||'تعذّر البحث.')}</p>`;return}
      st.res=r.list;
      if(pre.phone&&r.list.length===1){st.t=r.list[0];showSel();return}
      if(!r.list.length){sel('sxs-l').innerHTML=NOTFOUND;return}
      run(pre.phone||pre.name);
    });
  }else if(pre.user_id){st.t={id:pre.user_id,name:'معلم رقم '+pre.user_id,phone:''};showSel()}
  else showSearch('');
  /* file / amount / method */
  const hint=()=>{const id=F.value,p=id?priceOf(id):null;sel('sxs-ph').textContent=id?(p==null?'لا يوجد سعر لهذا الملف (حدّده من قسم «الأسعار»).':'سعر الملف: '+fm(p)):''};
  const fillPrice=()=>{if(method()==='free'||st.touched)return;const p=F.value?priceOf(F.value):null;if(p!=null)A_.value=String(p)};
  F.onchange=()=>{st.touched=false;hint();fillPrice()};
  A_.addEventListener('input',()=>{st.touched=true});
  $$('input[name=sxm]').forEach(r=>r.onchange=()=>{
    if(method()==='free'){st.lastPaid=A_.value;A_.value='0';A_.readOnly=true}
    else{if(A_.readOnly){A_.readOnly=false;A_.value=st.lastPaid||'';if(!A_.value){st.touched=false;fillPrice()}}}
  });
  $$('input[name=sxd]').forEach(r=>r.onchange=()=>{sel('sxs-dw').hidden=document.querySelector('input[name=sxd]:checked').value!=='days'});
  $$('[data-sxd]').forEach(b=>b.onclick=()=>{sel('sxs-d').value=b.dataset.sxd});
  /* prefill */
  if(pre.file_id&&files.some(f=>String(f.id)===String(pre.file_id))){F.value=String(pre.file_id);hint()}
  if(pre.amount!=null&&pre.amount!==''){A_.value=String(pre.amount);st.touched=true}else fillPrice();
  if(pre.method&&MN[pre.method]){const r=document.querySelector(`input[name=sxm][value="${pre.method}"]`);if(r){r.checked=true;r.onchange()}}
  /* submit */
  sel('sxs').addEventListener('submit',async ev=>{
    ev.preventDefault();const er=sel('sxs-e');er.textContent='';
    if(!st.t){er.textContent='اختر المعلم أولاً.';return}
    if(!F.value){er.textContent='اختر الملف.';return}
    const m=method();let amt=m==='free'?0:num(A_.value);
    if(isNaN(amt)){er.textContent='اكتب المبلغ بالأرقام فقط.';return}
    if(m!=='free'&&amt<=0){er.textContent='اكتب المبلغ، أو اختر «هدية» للمنح المجاني.';return}
    let days=null;
    if(document.querySelector('input[name=sxd]:checked').value==='days'){days=num(sel('sxs-d').value);if(!(days>0&&days<=3650)){er.textContent='اكتب عدد الأيام (من ١ إلى ٣٦٥٠).';return}}
    const body={user_id:st.t.id,file_id:String(F.value),amount:amt,method:m,days};
    const ref=sel('sxs-r').value.trim(),note=sel('sxs-n').value.trim();
    if(ref)body.ref=ref;if(note)body.note=note;if(pre.order_id)body.order_id=pre.order_id;
    const b=sel('sxs-b');b.disabled=true;
    const r=await api('/api/admin/rf/sale',{method:'POST',body});
    if(!r.ok){b.disabled=false;er.textContent=r.error||'تعذّر تسجيل البيع.';return}
    const teacher=st.t;closeModal();
    toast('تم تسجيل البيع ومنح الملف ✔'+(r.renewed?' (جُدّدت المدة)':''));
    try{ADM.emit('granted',{teacher,file_id:String(body.file_id),days,expires_at:days?Math.floor(Date.now()/1000)+days*86400:null})}catch(e){}
    if(typeof pre.onDone==='function'){try{pre.onDone(r)}catch(e){}}
    if(alive()){loadSum();loadPay(true)}
  });
}

/* ---------- expenses ---------- */
async function loadExp(){
  const box=sel('sx-el');if(!box)return;const id=++S.seq.exp;box.innerHTML=loadingP;
  const [from,to]=S.rng;const j=await api(`/api/admin/rf/expenses?from=${from}&to=${to}`);
  if(id!==S.seq.exp||!sel('sx-el'))return;
  if(!j.ok){sel('sx-el').innerHTML=retry('exp',j.error);return}
  const l=arr(j.expenses);const tot=j.total!=null?Number(j.total):l.reduce((a,x)=>a+(Number(x.amount)||0),0);
  if(!l.length){sel('sx-el').innerHTML='<p class="empty" style="padding:10px 0">لا مصروفات في هذه الفترة.</p>';return}
  sel('sx-el').innerHTML=`<p class="meta" style="margin:0 0 6px">الإجمالي: <b>${fm(tot)}</b></p>`+l.map(x=>`<div class="srow"><span class="sn">${esc(x.category||'أخرى')}</span><span class="sv">${fm(x.amount)}</span><span class="sm">${esc(tfmt(x.ts))}${x.note?' · '+esc(x.note):''}</span><button class="btn dng s" type="button" data-xdel="${esc(x.id)}" style="margin-inline-start:auto">حذف</button></div>`).join('');
}
async function addExpense(e){
  e.preventDefault();const er=sel('sx-ee');er.textContent='';
  const a=num(sel('sx-ea').value);
  if(!(a>0)){er.textContent='اكتب المبلغ بالأرقام (أكبر من صفر).';return}
  const body={category:S.ecat||CATS[0],amount:a};const n=sel('sx-en').value.trim();if(n)body.note=n;
  const b=sel('sx-eb');b.disabled=true;const r=await api('/api/admin/rf/expense',{method:'POST',body});b.disabled=false;
  if(!r.ok){er.textContent=r.error||'تعذّرت الإضافة.';return}
  sel('sx-ea').value='';sel('sx-en').value='';toast('تمت إضافة المصروف ✔');loadExp();loadSum();
}

/* ---------- prices ---------- */
async function loadPrices(force){
  const box=sel('sx-prl');if(!box)return;const id=++S.seq.pr;box.innerHTML=loadingP;
  const [fj,pj]=await Promise.all([getFiles(force),getPrices(force)]);
  if(id!==S.seq.pr||!sel('sx-prl'))return;
  if(!fj.ok||!pj.ok){sel('sx-prl').innerHTML=retry('pr',(fj.ok?pj:fj).error);return}
  const fl=S.files.filter(f=>f.active);
  if(!fl.length){sel('sx-prl').innerHTML='<p class="empty" style="padding:10px 0">لا توجد ملفات مفعّلة بعد.</p>';return}
  sel('sx-prl').innerHTML=fl.map(f=>{const p=S.prices[f.id];return `<div class="sx-pr" data-fid="${esc(f.id)}"><span class="sn">${esc(f.title)} ${f.kind==='free'?'<span class="tag g">مجاني</span>':''}</span><input class="fld ltr" data-pin type="text" inputmode="numeric" autocomplete="off" value="${p==null?'':esc(p)}" placeholder="بلا سعر" aria-label="سعر ${esc(f.title)}"><button class="btn s" type="button" data-psave>حفظ</button></div>`}).join('');
}
async function savePrice(b){
  const row=b.closest('.sx-pr'),inp=row.querySelector('[data-pin]'),raw=inp.value.trim();
  let price=null;
  if(raw!==''){price=num(raw);if(isNaN(price)){toast('اكتب السعر بالأرقام فقط.',true);inp.focus();return}}
  b.disabled=true;const r=await api('/api/admin/rf/file/price',{method:'POST',body:{file_id:row.dataset.fid,price}});b.disabled=false;
  if(!r.ok){toast(r.error||'تعذّر حفظ السعر.',true);return}
  if(S.prices)S.prices[row.dataset.fid]=price;
  inp.value=price==null?'':String(price);toast(price==null?'أُزيل السعر ✔':'تم حفظ السعر '+fm(price)+' ✔');
}

/* ======================= MONTHLY STATEMENT ======================= */
function monthOpts(){
  const [Y,M]=parseYMD(cYMD(Math.floor(Date.now()/1000)));let o='';
  for(let i=0;i<18;i++){let y=Y,m=M-i;while(m<1){m+=12;y--}
    const v=y+'-'+pad(m);o+=`<option value="${v}">${esc(new Date(Date.UTC(y,m-1,15)).toLocaleDateString('ar-EG',{month:'long',year:'numeric',timeZone:'UTC'}))}</option>`}
  return o;
}
function openStatement(){
  openModal(`<h3>كشف شهري</h3><label class="l" for="sxt-m">الشهر</label><select class="fld" id="sxt-m">${monthOpts()}</select>
   <div id="sxt-b" style="margin-top:10px">${loadingP}</div>`);
  const m=sel('sxt-m');m.onchange=load;load();
  async function load(){
    const month=m.value;const box=sel('sxt-b');box.innerHTML=loadingP;
    const j=await api('/api/admin/rf/statement?month='+enc(month));
    if(!sel('sxt-b')||m.value!==month)return;
    if(!j.ok){sel('sxt-b').innerHTML=`<p class="empty" style="padding:10px 0">${esc(j.error||'تعذّر التحميل.')}<br><button class="btn o s" type="button" id="sxt-rt" style="margin-top:10px">إعادة المحاولة</button></p>`;sel('sxt-rt').onclick=load;return}
    const [y,mo]=month.split('-').map(Number);
    const mlabel=new Date(Date.UTC(y,mo-1,15)).toLocaleDateString('ar-EG',{month:'long',year:'numeric',timeZone:'UTC'});
    const L=['كشف أنجلومانيا — '+mlabel,'',
      'الإيراد: '+fm(j.revenue),'المسترد: '+fm(j.refunds),'الصافي: '+fm(j.net),'المصروفات: '+fm(j.expenses),'الربح: '+fm(j.profit),'عدد العمليات: '+ar(Number(j.count)||0)];
    const tf=arr(j.top_files).slice(0,5);if(tf.length){L.push('','أكثر الملفات مبيعاً:');tf.forEach((f,i)=>L.push(ar(i+1)+'. '+(f.title||'ملف')+' — '+ar(f.count)+' عملية · '+fm(f.revenue)))}
    const bm=arr(j.by_method);if(bm.length){L.push('','حسب طريقة الدفع:');bm.forEach(x=>L.push('- '+mname(x.method)+': '+fm(x.revenue)+' ('+ar(x.count)+')'))}
    const txt=L.join('\n');
    const nx=mo===12?[y+1,1]:[y,mo+1];
    sel('sxt-b').innerHTML=`<pre class="sx-pre" id="sxt-tx">${esc(txt)}</pre>
     <div class="row" style="gap:10px"><button class="btn s" type="button" id="sxt-cp">${ic('copy')}نسخ للواتساب</button><a class="btn o s" target="_blank" rel="noopener" href="https://wa.me/?text=${enc(txt)}">${ic('wa')}فتح واتساب</a><button class="btn o s" type="button" id="sxt-csv">تصدير CSV</button><button class="btn o s" type="button" data-close>إغلاق</button></div>`;
    sel('sxt-cp').onclick=e=>copyText(txt,e.currentTarget);
    sel('sxt-csv').onclick=e=>exportCsv(cMid(y,mo,1),cMid(nx[0],nx[1],1),e.currentTarget,'anglomania-payments-'+month+'.csv');
  }
}
async function exportCsv(from,to,btn,name){
  const old=btn.innerHTML;btn.disabled=true;btn.textContent='جارٍ التجهيز…';
  try{
    const r=await fetch(API+`/api/admin/rf/export/payments?from=${from}&to=${to}`,{headers:{Authorization:'Bearer '+TOK}});
    if(!r.ok){let m='تعذّر التصدير.';try{const j=await r.json();if(j&&j.error)m=j.error}catch(e){}toast(m,true);return}
    const blob=await r.blob(),u=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),4000);
    toast('تم تنزيل الملف ✔');
  }catch(e){toast('تعذّر الاتصال بالخادم.',true)}
  finally{btn.disabled=false;if(btn.isConnected)btn.innerHTML=old}
}

/* ---------- register ---------- */
ADM.openSale=openSale;
ADM.addTab({id:'sales',label:'المبيعات',perm:'sales',view});
})();

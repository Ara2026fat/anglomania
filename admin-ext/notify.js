/* admin-ext/notify.js — agent H: «متابعة» tab + «أخبر المعلم؟» sheet after a grant. Uses page globals (see api/README-EXT.md). */
(function(){
'use strict';
const NT={fu:null,ex:null,days:14,tabBtn:null,loading:false};
const st=document.createElement('style');
st.textContent=`.ntsheet{place-items:end center!important;padding:0!important}
.ntsheet .modal{border-radius:22px 22px 0 0;max-width:560px;padding-bottom:max(22px,env(safe-area-inset-bottom))}
.nt-badge{display:inline-grid;place-items:center;min-width:24px;height:24px;padding:0 6px;border-radius:99px;background:var(--gold);color:var(--ink);font-size:15px;line-height:1}
.pill[aria-selected=true] .nt-badge{background:#fff;color:var(--g)}
.nt-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1.5px solid var(--ln)}
.nt-row:first-of-type{border-top:0}
.nt-row .nt-i{flex:1 1 auto;min-width:0}
.nt-row .nt-i b{display:block;color:var(--g);font-size:18px;line-height:1.4;overflow-wrap:anywhere}
.nt-row .btn{flex:none}
.nt-h{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:2px}
.nt-h h2{margin:0}
.nt-ok{text-align:center;background:var(--gs);border:2px solid #bcdccd;color:var(--g);border-radius:var(--r);padding:22px 12px;margin-bottom:14px;font-size:20px;font-weight:700}
.nt-wa{width:100%;margin-top:12px}
@media(max-width:420px){.nt-row{flex-wrap:wrap}.nt-row .btn{width:100%}}`;
document.head.appendChild(st);

/* ---- helpers ---- */
const digits=p=>String(p==null?'':p).replace(/\D/g,'');
function nameParts(t){
  const nm=String(t&&t.name||'').trim().replace(/\s+/g,' ');
  const hasPre=/^(مستر|ميس|أستاذ|استاذ|دكتور)(\s|$)/.test(nm);
  const pre=hasPre?'':(/معلمة/.test((t&&t.role)||'')?'ميس ':'مستر '); // same rule as the page's waMsg()
  const w=nm.split(' ');
  const first=hasPre?w.slice(0,2).join(' '):(w[0]||'');
  return{pre,first,full:nm,hasPre};
}
const greet=t=>{const n=nameParts(t);return 'أهلاً '+(n.hasPre?n.first:n.pre+n.first)+'،'};
const waHref=(phone,msg)=>{const d=digits(phone);return d?'https://wa.me/'+d+'?text='+encodeURIComponent(msg):''};
const roomUrl=()=>location.origin+'/room';
const fileTitle=id=>{const f=((typeof A!=='undefined'&&A.files)||[]).find(x=>String(x.id)===String(id));return f?f.title:''};
const waBtn=(href,label,cls)=>href?`<a class="btn ${cls||'s'}" target="_blank" rel="noopener" href="${esc(href)}">${ic('wa')}${label||'واتساب'}</a>`:`<span class="btn o s" aria-disabled="true" style="opacity:.5">لا يوجد رقم</span>`;

/* ---- (1) after a grant: «أخبر المعلم؟» ---- */
function grantMsg(t,titles,exp){
  const list=titles.length?(titles.length===1?'ملف «'+titles[0]+'»':'الملفات التالية:\n'+titles.map(x=>'• '+x).join('\n')):'ملف جديد';
  const dur=exp?'حتى '+dfmt(exp):'دائم';
  return greet(t)+'\nتم إضافة '+list+' إلى غرفتك في أنجلومانيا.\nالمدة: '+dur+'\nادخل من هنا: '+roomUrl()+'\nرقم الدخول: هاتفك.';
}
function showGranted(ev){
  if(!ev||!ev.teacher)return;
  const t=ev.teacher;
  let ids=[];if(Array.isArray(ev.file_ids))ids=ev.file_ids;else if(Array.isArray(ev.files))ids=ev.files.map(f=>f&&f.id!=null?f.id:f);else if(ev.file_id!=null)ids=[ev.file_id];
  const titles=ids.map(fileTitle).filter(Boolean);
  let exp=ev.expires_at||null;if(!exp&&ev.days>0)exp=Math.floor(Date.now()/1000)+ev.days*86400;
  const msg=grantMsg(t,titles,exp);
  closeModal(); // never stack on another modal
  openModal(`<h3>تم المنح ✔ — أخبر المعلم؟</h3>
   <p class="meta" style="margin-top:2px">${esc(t.name||'')}${t.phone?` · <span class="ph">+${esc(digits(t.phone))}</span>`:''}</p>
   <label class="l" for="ntm">رسالة واتساب جاهزة (يمكنك تعديلها)</label>
   <textarea class="fld" id="ntm" rows="7">${esc(msg)}</textarea>
   <div class="act">${t.phone?`<a class="btn" id="ntw" autofocus target="_blank" rel="noopener" href="${esc(waHref(t.phone,msg))}">${ic('wa')}فتح واتساب</a>`:''}<button class="btn o" id="ntc" type="button"${t.phone?'':' autofocus'}>${ic('copy')}نسخ الرسالة</button><button class="btn o" data-close type="button" style="margin-inline-start:auto">لاحقاً</button></div>
   ${t.phone?'':'<p class="er">لا يوجد رقم هاتف لهذا المعلم؛ انسخ الرسالة وأرسلها يدوياً.</p>'}`);
  const m=$('#mbg');if(m)m.classList.add('ntsheet');
  { const f=$('#ntw')||$('#ntc'); if(f)f.focus(); } // not the textarea (would pop the keyboard)
  const ta=$('#ntm');
  if(ta)ta.addEventListener('input',()=>{const w=$('#ntw');if(w)w.href=waHref(t.phone,ta.value)});
  const c=$('#ntc');if(c)c.onclick=e=>copyText($('#ntm').value,e.currentTarget);
}
ADM.on('granted',ev=>{setTimeout(()=>showGranted(ev),350);setTimeout(()=>{if(tab==='followup')loadAll(true);else loadAll(true,true)},800)});

/* ---- (2) tab «متابعة» ---- */
const total=()=>NT.fu?(NT.fu.never_logged.length+NT.fu.idle_rooms.length+NT.fu.pending_activation.length+(NT.ex?NT.ex.length:0)):0;
function badge(){
  const b=NT.tabBtn;if(!b)return;const n=total();
  b.innerHTML='متابعة'+(n?` <span class="nt-badge" aria-label="${esc(ar(n))} عنصر">${esc(ar(n))}</span>`:'');
}
async function fetchFu(){const j=await api('/api/admin/rf/followups');if(!j.ok)return j;NT.fu={never_logged:j.never_logged||[],idle_rooms:j.idle_rooms||[],pending_activation:j.pending_activation||[]};return j}
async function fetchEx(){const j=await api('/api/admin/rf/expiring?days='+NT.days);if(!j.ok)return j;NT.ex=j.items||[];return j}
async function loadAll(quiet,noRender){
  const [a,b]=await Promise.all([fetchFu(),fetchEx()]);
  badge();
  if(noRender||tab!=='followup')return;
  if(!a.ok||!b.ok){if(!quiet)errBox(a.ok?b:a);return}
  render();
}
const dleft=ts=>Math.max(1,Math.ceil((ts-Date.now()/1000)/86400));
const sec=(title,n,body,empty,extra)=>`<div class="card ssec"><div class="nt-h"><h2>${title}</h2>${n?`<span class="tag w">${esc(ar(n))}</span>`:'<span class="tag g">✔</span>'}</div>${extra||''}${n?body:`<p class="empty" style="padding:8px 0">${empty}</p>`}</div>`;
const row=(t,detail,href,label)=>`<div class="nt-row"><div class="nt-i"><b>${esc(t.name)}</b>${digits(t.phone)?`<span class="ph">+${esc(digits(t.phone))}</span>`:''}${detail?`<div class="meta">${detail}</div>`:''}</div>${waBtn(href,label)}</div>`;
function render(){
  const f=NT.fu,x=NT.ex||[];
  const nothing=!total();
  const msgRenew=i=>greet(i)+'\nتنبيه لطيف: ملف «'+i.title+'» في غرفتك ينتهي في '+dfmt(i.expires_at)+' (بعد '+days(dleft(i.expires_at))+').\nلو حابب نجدده لك قولي وأنا أظبطه فوراً.\nغرفتك: '+roomUrl();
  const msgNever=i=>greet(i)+'\nغرفتك الخاصة في أنجلومانيا جاهزة وبانتظارك.\nادخل من هنا: '+roomUrl()+'\nرقم الدخول: هاتفك، والرقم السري المؤقت أرسلناه لك قبل كده. لو ضاع منك قولي وأعيده لك.';
  const msgIdle=i=>greet(i)+'\nغرفتك في أنجلومانيا مفعّلة لكن ما فيها ملفات.\nتحب أرشح لك الملفات المناسبة لمستواك وأضيفها لك؟\nغرفتك: '+roomUrl();
  const msgPend=i=>greet(i)+'\nشكراً لتسجيلك في أنجلومانيا. سنفعّل غرفتك الخاصة قريباً ويصلك رقم الدخول هنا على واتساب.\nلو حابب تبدأ حالاً قولي لي.';
  const chips=`<div class="row" role="group" aria-label="المدة" style="margin:6px 0 8px">${[7,14,30].map(n=>`<button type="button" class="chipb" data-ntd="${n}" aria-pressed="${NT.days===n}" style="${NT.days===n?'background:var(--g);border-color:var(--g);color:#fff':''}">${esc(ar(n))} يوماً</button>`).join('')}</div>`;
  $('#pane').innerHTML=(nothing?'<div class="nt-ok">لا توجد متابعات اليوم — كل شيء تمام ✔</div>':'')+
   sec('ملفات تنتهي قريباً',x.length,
     x.map(i=>row(i,esc(i.title)+' · ينتهي '+dfmt(i.expires_at)+' · بعد '+days(dleft(i.expires_at)),waHref(i.phone,msgRenew(i)),'تذكير بالتجديد')).join(''),
     'لا ملفات تنتهي خلال هذه المدة ✔',chips)+
   sec('لم يدخلوا غرفتهم بعد',f.never_logged.length,
     f.never_logged.map(i=>row(i,'فُعّلت غرفته · سجّل '+dfmt(i.created_at),waHref(i.phone,msgNever(i)),'تذكير بالدخول')).join(''),
     'الجميع دخلوا غرفهم ✔')+
   sec('غرف مفعّلة بلا ملفات',f.idle_rooms.length,
     f.idle_rooms.map(i=>row(i,'لا ملفات سارية في غرفته',waHref(i.phone,msgIdle(i)),'واتساب')).join(''),
     'كل الغرف فيها ملفات ✔')+
   sec('بانتظار التفعيل · آخر ٣٠ يوماً',f.pending_activation.length,
     f.pending_activation.map(i=>row(i,'سجّل '+dfmt(i.created_at),waHref(i.phone,msgPend(i)),'إشعار التفعيل')).join(''),
     'لا أحد ينتظر التفعيل ✔');
  $$('#pane [data-ntd]').forEach(b=>b.onclick=async()=>{
    const n=+b.dataset.ntd;if(n===NT.days)return;const old=NT.days;NT.days=n;
    $$('#pane [data-ntd]').forEach(z=>z.disabled=true);
    const j=await fetchEx();if(tab!=='followup')return;
    if(!j.ok){toast(j.error||'تعذّر التحميل.',true);NT.days=old;}
    badge();render();
  });
}
async function view(){
  $('#pane').innerHTML='<p class="empty">جارٍ التحميل…</p>';
  await loadAll(false);
}
NT.tabBtn=ADM.addTab({id:'followup',label:'متابعة',perm:'teachers',view});
const boot=()=>{if(ADM.can('teachers'))loadAll(true,true)};
ADM.on('ready',boot);
// session restore: the page emits 'ready' before this deferred script exists, so catch up here
if(window.TOK!==undefined||typeof TOK!=='undefined'){if(TOK&&!$('#app').hidden)boot()}
})();

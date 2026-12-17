/* admin-ext/bulk.js — «رفع جماعي»: bulk file upload (review table, sequential XHR queue, paste-a-list helper).
   Uses the page globals: $ $$ esc ar ic api toast openModal closeModal arm go A API TOK fsize latin logout ADM. */
(function () {
  if (!window.ADM) return;
  const EXTS = (typeof OK_EXT !== 'undefined' ? OK_EXT : 'pdf doc docx ppt pptx xls xlsx txt zip mp3 m4a wav mp4 png jpg jpeg webp epub'.split(' '));
  const MAXMB = typeof MAX_UPLOAD_MB !== 'undefined' ? MAX_UPLOAD_MB : 95;
  const MAXB = MAXMB * 1048576;
  const g = id => document.getElementById(id);
  const lat = s => String(s || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  const norm = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const baseTitle = n => n.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const extOf = n => (n.indexOf('.') > 0 ? n.split('.').pop() : '').toLowerCase();

  const S = { rows: [], seq: 0, def: { cat: '', kind: 'paid', price: '' }, byName: {}, byStem: {}, hasMap: false,
    paused: false, expired: false, pumping: false, started: false, priceNA: false, xhr: null, cur: null, cats: [], note: '' };

  /* ---------- styles ---------- */
  const css = document.createElement('style');
  css.textContent = `
  .bk-drop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;border:3px dashed var(--gold);background:#fffaea;border-radius:18px;padding:26px 14px;min-height:150px;cursor:pointer;color:var(--g)}
  .bk-drop svg.i{width:38px;height:38px}.bk-drop b{font-size:21px}.bk-drop small{color:var(--mu);font-size:15.5px;line-height:1.5}
  .bk-drop.on{background:var(--gl);border-style:solid}
  .bk-drop input{position:absolute;opacity:0;width:1px;height:1px}.bk-drop:focus-within{outline:3px solid var(--gold)}
  .bk-chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;max-height:112px;overflow:auto}
  .bk-chips .chipb.on{background:var(--g);border-color:var(--g);color:#fff}
  .bk-g{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}.bk-g .full{grid-column:1/-1}
  .bk-g3{display:grid;grid-template-columns:1.4fr 1fr 1fr;gap:8px;margin-top:8px}
  .bk-r{padding:12px 14px;margin-bottom:10px}
  .bk-r .bk-h{display:flex;align-items:center;gap:8px;margin-bottom:6px}
  .bk-r .bk-fn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr;text-align:start}
  .bk-r .fld{min-height:44px;font-size:17px}
  .bk-r .bk-x{min-height:34px;min-width:34px;padding:0 8px;border-radius:10px;border:1.5px solid var(--ln);background:#fff;color:var(--mu);font-size:18px;line-height:1}
  .bk-r.st-skip{background:#faf8ee;border-style:dashed}
  .bk-r.st-done{border-color:#9fd0b8;background:#f4fbf7}
  .bk-r.st-fail{border-color:#e6a49e;background:var(--errbg)}
  .bk-r.st-done .prog i{background:var(--g2)}
  .bk-r.st-up{border-color:var(--gold);background:#fffdf3}
  .bk-r.bad .fld[data-k=title],.bk-r.bad .fld[data-k=price]{border-color:var(--err)}
  .bk-r .prog{margin-top:8px;height:8px}.bk-r .er{min-height:0;margin-top:4px;font-size:15.5px}
  .bk-run.stk{position:sticky;top:70px;z-index:10;box-shadow:0 10px 24px -18px rgba(15,74,58,.7)}
  .bk-run .prog{height:14px}.bk-run .prog i{background:var(--g2)}
  .bk-sum{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:8px 0}
  .bk-sum div{text-align:center;border:2px solid var(--ln);border-radius:14px;padding:8px 4px;background:#fff}.bk-sum b{display:block;font-size:28px;line-height:1.2;color:var(--g)}.bk-sum span{font-size:15px;color:var(--mu)}
  .bk-sum .bad b{color:var(--err)}
  .bk-list{display:grid;grid-template-columns:1fr;gap:0}
  @media(min-width:760px){.bk-list{grid-template-columns:1fr 1fr;gap:0 12px}}
  @media(max-width:420px){.bk-g3{grid-template-columns:1fr 1fr}.bk-g3 .t{grid-column:1/-1}}
  .bk-pre{font-family:var(--num);direction:ltr;text-align:left;font-size:15px;line-height:1.5;min-height:180px}
  `;
  document.head.appendChild(css);

  /* ---------- rows ---------- */
  function skipReason(f) {
    const ex = extOf(f.name);
    if (!EXTS.includes(ex)) return 'نوع الملف غير مسموح (' + (ex || 'بدون امتداد') + ')';
    if (!f.size) return 'الملف فارغ';
    if (f.size > MAXB) return 'أكبر من ' + ar(MAXMB) + ' م.ب (' + fsize(f.size) + ')';
    return '';
  }
  function lookup(name) {
    if (!S.hasMap) return null;
    const l = name.toLowerCase();
    return S.byName[l] || S.byStem[l.replace(/\.[^.]+$/, '')] || null;
  }
  function mkRow(f) {
    const r = { id: ++S.seq, file: f, name: f.name, size: f.size, title: baseTitle(f.name), cat: S.def.cat, kind: S.def.kind, price: S.def.price,
      st: 'ready', pct: 0, err: '', warn: '', inRun: false, reason: skipReason(f) };
    if (r.reason) r.st = 'skip';
    const m = lookup(f.name);
    if (m) { if (m.title) r.title = m.title.slice(0, 120); if (m.price !== '') r.price = String(m.price); m.used = true; }
    return r;
  }
  function addFiles(list) {
    const files = [...list];
    if (!files.length) return;
    let dup = 0, add = 0;
    const have = new Set(S.rows.map(r => r.name + '|' + r.size + '|' + r.file.lastModified));
    for (const f of files) {
      const k = f.name + '|' + f.size + '|' + f.lastModified;
      if (have.has(k)) { dup++; continue; }
      have.add(k); S.rows.push(mkRow(f)); add++;
    }
    S.note = (dup ? 'تم تجاهل ' + ar(dup) + ' ملف مكرر في القائمة. ' : '');
    render();
    if (add) toast('تمت إضافة ' + ar(add) + ' ملف');
  }
  const existingTitles = () => S.ex || new Set();
  function dupKind(r, ex, cnt) {
    if (r.st === 'skip') return '';
    const n = norm(r.title);
    if (!n) return '';
    if (ex.has(n)) return 'ex';
    return cnt[n] > 1 ? 'in' : '';
  }
  function dupCounts() {
    const c = {};
    S.rows.forEach(r => { if (r.st !== 'skip' && r.st !== 'done') { const n = norm(r.title); if (n) c[n] = (c[n] || 0) + 1 } });
    return c;
  }
  function problem(r) {
    if (r.st !== 'ready') return '';
    if (r.title.trim().length < 2) return 'اكتب عنواناً (حرفان على الأقل).';
    const p = lat(r.price).trim();
    if (p && !/^\d{1,9}$/.test(p)) return 'السعر أرقام صحيحة فقط.';
    return '';
  }
  const cnt = st => S.rows.filter(r => r.st === st).length;
  const allCats = () => { const s = new Set(S.cats); S.rows.forEach(r => { if (r.cat) s.add(r.cat) }); return [...s].filter(Boolean) };

  /* ---------- rendering ---------- */
  function stTag(r) {
    if (r.st === 'skip') return '<span class="tag r" data-st>' + esc(r.reason) + '</span>';
    if (r.st === 'queued') return '<span class="tag n" data-st>في الانتظار</span>';
    if (r.st === 'up') return '<span class="tag w" data-st>جارٍ الرفع ' + ar(r.pct) + '٪</span>';
    if (r.st === 'done') return '<span class="tag g" data-st>تم الرفع ✔</span>';
    if (r.st === 'fail') return '<span class="tag r" data-st>فشل</span>';
    return '<span class="tag" data-st>جاهز</span>';
  }
  function dupTag(k) {
    return k === 'ex' ? '<span class="tag w" data-dup>عنوان موجود مسبقاً</span>' : k === 'in' ? '<span class="tag w" data-dup>عنوان مكرر في القائمة</span>' : '<span data-dup></span>';
  }
  function rowHtml(r, ex, cn) {
    if (r.st === 'skip') {
      return `<div class="card bk-r st-skip" data-r="${r.id}"><div class="bk-h"><span class="bk-fn ph">${esc(r.name)}</span><button class="bk-x" type="button" data-rm aria-label="إزالة">×</button></div>
        <div class="row">${stTag(r)}<span class="meta">لن يُرفع</span></div></div>`;
    }
    const lock = r.st === 'up' || r.st === 'done' || r.st === 'queued' ? ' disabled' : '';
    const bad = problem(r) ? ' bad' : '';
    const showProg = r.st === 'up' || r.st === 'done';
    return `<div class="card bk-r st-${r.st}${bad}" data-r="${r.id}"><div class="bk-h"><span class="bk-fn ph">${esc(r.name)}</span>${r.st === 'ready' || r.st === 'fail' ? '<button class="bk-x" type="button" data-rm aria-label="إزالة">×</button>' : ''}</div>
      <input class="fld" data-k="title" aria-label="العنوان" maxlength="140" value="${esc(r.title)}"${lock}>
      <div class="bk-g3"><input class="fld t" data-k="cat" aria-label="التصنيف" list="bkcats" maxlength="40" placeholder="التصنيف" value="${esc(r.cat)}"${lock}>
        <select class="fld" data-k="kind" aria-label="النوع"${lock}><option value="paid"${r.kind === 'paid' ? ' selected' : ''}>مدفوع</option><option value="free"${r.kind === 'free' ? ' selected' : ''}>مجاني</option></select>
        <input class="fld ltr" data-k="price" aria-label="السعر بالريال" inputmode="numeric" maxlength="9" placeholder="السعر ر.س" value="${esc(r.price)}"${lock}></div>
      <div class="row" style="margin-top:8px"><span class="meta">${fsize(r.size)}</span>${stTag(r)}${dupTag(dupKind(r, ex, cn))}</div>
      <div class="prog"${showProg ? '' : ' hidden'}><i style="width:${r.st === 'done' ? 100 : r.pct}%"></i></div>
      <div class="er" data-er>${esc(r.err || '')}${r.warn ? '<span class="meta" style="color:var(--amb)"> ' + esc(r.warn) + '</span>' : ''}</div>
      ${r.st === 'fail' ? '<button class="btn o s" type="button" data-retry>إعادة المحاولة</button>' : ''}</div>`;
  }
  function render() {
    const pane = g('pane');
    if (!pane) return;
    const ex = existingTitles(), cn = dupCounts();
    pane.innerHTML = `<div id="bk">
      <div class="card"><h2>رفع جماعي للملفات</h2>
        <p class="meta" style="margin-bottom:10px">اختر عدداً كبيراً من الملفات مرة واحدة، راجع العناوين، ثم ارفعها بالدور. المسموح: ${esc(EXTS.join('، '))} (حتى ${ar(MAXMB)} م.ب للملف).</p>
        <label class="bk-drop" id="bkdrop" for="bkf">${ic('up')}<b>اضغط لاختيار الملفات أو اسحبها هنا</b><small>يمكنك اختيار مئات الملفات دفعة واحدة</small><input id="bkf" type="file" multiple accept="${EXTS.map(e => '.' + e).join(',')}"></label>
        <div class="act"><button class="btn o s" type="button" id="bkpaste">لصق قائمة (اسم الملف، العنوان، السعر)</button>${S.hasMap ? '<span class="meta" style="align-self:center">القائمة المحفوظة تُطبَّق تلقائياً على الملفات الجديدة</span>' : ''}</div>
        ${S.note ? '<p class="meta" style="margin-top:6px">' + esc(S.note) + '</p>' : ''}
      </div>
      <datalist id="bkcats">${allCats().map(c => `<option value="${esc(c)}">`).join('')}</datalist>
      ${S.rows.length ? defHtml() : '<p class="empty">لم تُختر أي ملفات بعد.</p>'}
      <div id="bkrun"></div>
      <div class="bk-list" id="bklist">${S.rows.map(r => rowHtml(r, ex, cn)).join('')}</div></div>`;
    paintRun();
  }
  function defHtml() {
    return `<div class="card" id="bkdef"><h2>تطبيق على الكل</h2>
      <div class="bk-g"><div class="full"><label class="l" for="bkdc" style="margin-top:0">التصنيف</label><input class="fld" id="bkdc" list="bkcats" maxlength="40" placeholder="مثال: فونكس" value="${esc(S.def.cat)}">
        <div class="bk-chips" id="bkchips">${S.cats.map(c => `<button class="chipb${S.def.cat === c ? ' on' : ''}" type="button" data-chip="${esc(c)}">${esc(c)}</button>`).join('')}</div></div>
        <div><span class="l" style="display:block;font-weight:700;font-size:16px;margin:4px 0 4px">النوع</span><div class="seg" role="radiogroup" aria-label="النوع"><label><input type="radio" name="bkk" value="paid"${S.def.kind === 'paid' ? ' checked' : ''}><span>مدفوع</span></label><label><input type="radio" name="bkk" value="free"${S.def.kind === 'free' ? ' checked' : ''}><span>مجاني</span></label></div></div>
        <div><label class="l" for="bkdp" style="margin-top:4px">السعر (ر.س) — اختياري</label><input class="fld ltr" id="bkdp" inputmode="numeric" maxlength="9" placeholder="بدون" value="${esc(S.def.price)}"></div></div>
      <div class="act"><button class="btn s" type="button" id="bkapply">تطبيق على الكل</button><span class="meta" style="align-self:center">يُطبَّق على الملفات الجاهزة فقط (الفارغ يُترك كما هو).</span></div></div>`;
  }
  function runStats() {
    const runRows = S.rows.filter(r => r.inRun);
    const tot = runRows.reduce((a, r) => a + r.size, 0) || 1;
    const ld = runRows.reduce((a, r) => a + r.size * (r.st === 'done' || r.st === 'fail' ? 1 : r.st === 'up' ? r.pct / 100 : 0), 0);
    return { pct: Math.min(100, Math.round(ld / tot * 100)), n: runRows.length, fin: runRows.filter(r => r.st === 'done' || r.st === 'fail').length };
  }
  function paintRun() {
    const el = g('bkrun');
    if (!el) return;
    if (!S.rows.length) { el.innerHTML = ''; return }
    const ready = cnt('ready'), queued = cnt('queued'), up = cnt('up'), done = cnt('done'), fail = cnt('fail'), skip = cnt('skip');
    const busy = queued + up > 0;
    let h = '';
    if (S.priceNA) h += '<div class="warn" style="margin-bottom:10px">ميزة الأسعار غير متاحة بعد في الخادم، فتم رفع الملفات بدون أسعار.</div>';
    if (S.expired) {
      h += `<div class="warn" style="margin-bottom:10px"><b>انتهت الجلسة.</b> القائمة محفوظة ولم يضِع شيء. سجّل الدخول من جديد ثم اضغط «متابعة».<div class="act"><button class="btn s" type="button" id="bklogin">تسجيل الدخول من جديد</button></div></div>`;
    }
    if (busy) {
      const s = runStats(), c = S.cur;
      h += `<div class="card bk-run stk"><div class="who"><b>${S.paused ? 'متوقف مؤقتاً' : 'جارٍ الرفع…'}</b><span class="tag">${ar(s.fin)} من ${ar(s.n)}</span></div>
        ${c ? `<div class="meta ph" style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name)}</div>` : ''}
        <div class="prog"><i style="width:${s.pct}%"></i></div><div class="meta" style="margin-top:4px">${ar(s.pct)}٪${S.paused && up ? ' — سيتوقف بعد الملف الحالي' : ''}</div>
        <div class="act">${S.paused ? '<button class="btn s" type="button" id="bkresume">متابعة</button>' : '<button class="btn o s" type="button" id="bkpause">إيقاف مؤقت</button>'}<button class="btn dng s" type="button" id="bkcancel">إلغاء الرفع</button></div></div>`;
    } else {
      const fin = S.started && (done + fail) > 0;
      if (fin) {
        h += `<div class="card"><h2>${fail ? 'اكتمل الرفع مع بعض الأخطاء' : 'اكتمل الرفع ✔'}</h2>
          <div class="bk-sum"><div><b>${ar(done)}</b><span>تم رفعها</span></div><div class="${fail ? 'bad' : ''}"><b>${ar(fail)}</b><span>فشلت</span></div><div><b>${ar(skip)}</b><span>متجاهلة</span></div></div>
          <div class="act"><button class="btn s" type="button" id="bkall">عرض كل الملفات</button>${fail ? `<button class="btn o s" type="button" id="bkretryall">إعادة المحاولة للفاشلة (${ar(fail)})</button>` : ''}<button class="btn o s" type="button" id="bknew">رفع ملفات أخرى</button></div></div>`;
      }
      if (ready) {
        h += `<div class="card"><div class="row" style="justify-content:space-between"><span><b>${ar(ready)}</b> ملف جاهز للرفع${skip ? ' · <span style="color:var(--err)">' + ar(skip) + ' متجاهل</span>' : ''}</span><span class="meta">${fsize(S.rows.filter(r => r.st === 'ready').reduce((a, r) => a + r.size, 0))}</span></div>
          <div class="act"><button class="btn" type="button" id="bkstart">${ic('up')}ابدأ الرفع (${ar(ready)})</button><button class="btn dng s" type="button" id="bkclear">مسح القائمة</button></div>
          <div class="er" id="bkerr" role="alert"></div></div>`;
      } else if (!fin) {
        h += `<div class="card"><p class="meta">لا توجد ملفات صالحة للرفع. أزِل الملفات المتجاهلة أو أضف غيرها.</p><div class="act"><button class="btn dng s" type="button" id="bkclear">مسح القائمة</button></div></div>`;
      }
    }
    el.innerHTML = h;
  }
  function paintRow(r) {
    const el = document.querySelector('[data-r="' + r.id + '"]');
    if (!el) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = rowHtml(r, existingTitles(), dupCounts());
    el.replaceWith(tmp.firstElementChild);
  }
  function tick(r) {
    const el = document.querySelector('[data-r="' + r.id + '"]');
    if (el) {
      const i = el.querySelector('.prog i'); if (i) i.style.width = r.pct + '%';
      const t = el.querySelector('[data-st]'); if (t) t.textContent = 'جارٍ الرفع ' + ar(r.pct) + '٪';
    }
    const s = runStats(), run = document.querySelector('.bk-run');
    if (run) { const i = run.querySelector('.prog i'); if (i) i.style.width = s.pct + '%'; const m = run.querySelector('.meta:last-of-type'); if (m && !S.paused) m.textContent = ar(s.pct) + '٪' }
  }
  function refreshDups() {
    const ex = existingTitles(), cn = dupCounts();
    S.rows.forEach(r => {
      const el = document.querySelector('[data-r="' + r.id + '"] [data-dup]');
      if (!el) return;
      const k = dupKind(r, ex, cn);
      el.outerHTML = dupTag(k);
    });
  }

  /* ---------- upload queue ---------- */
  function send(r) {
    return new Promise(res => {
      const q = new URLSearchParams({ title: r.title.trim().slice(0, 120), kind: r.kind });
      if (r.cat.trim()) q.set('category', r.cat.trim().slice(0, 40));
      const x = new XMLHttpRequest();
      S.xhr = x;
      x.open('POST', API + '/api/admin/rf/file?' + q);
      x.setRequestHeader('Authorization', 'Bearer ' + TOK);
      x.setRequestHeader('Content-Type', r.file.type || 'application/octet-stream');
      x.setRequestHeader('X-Filename', encodeURIComponent(r.name));
      x.upload.onprogress = ev => { if (ev.lengthComputable) { r.pct = Math.min(99, Math.round(ev.loaded / ev.total * 100)); tick(r) } };
      x.onload = () => { let j; try { j = JSON.parse(x.responseText) } catch (_) { j = { ok: false, error: 'رد غير متوقع من الخادم.' } } res({ status: x.status, j }) };
      x.onerror = () => res({ net: 1 });
      x.ontimeout = () => res({ net: 1 });
      x.onabort = () => res({ aborted: 1 });
      x.send(r.file); // the File itself: never read into JS memory
    });
  }
  async function setPrice(r) {
    const p = lat(r.price).trim();
    if (!p || S.priceNA || !r.fid) return;
    let resp;
    try {
      resp = await fetch(API + '/api/admin/rf/file/price', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOK }, body: JSON.stringify({ file_id: r.fid, price: parseInt(p, 10) }) });
    } catch (e) { r.warn = 'تم الرفع لكن تعذّر حفظ السعر (انقطاع الاتصال).'; return }
    if (resp.status === 404) { S.priceNA = true; return }
    if (resp.status === 401) { S.paused = true; S.expired = true; r.warn = 'تم الرفع لكن لم يُحفظ السعر (انتهت الجلسة).'; return }
    let j = {}; try { j = await resp.json() } catch (_) {}
    if (!j.ok) r.warn = 'تم الرفع لكن تعذّر حفظ السعر' + (j.error ? ': ' + j.error : '.');
  }
  async function pump() {
    if (S.pumping) return;
    S.pumping = true;
    while (!S.paused) {
      const r = S.rows.find(x => x.st === 'queued');
      if (!r) break;
      r.st = 'up'; r.pct = 0; r.err = ''; r.warn = ''; S.cur = r;
      paintRow(r); paintRun();
      const o = await send(r);
      S.xhr = null; S.cur = null;
      if (o.aborted) break;
      if (o.status === 401) { r.st = 'queued'; r.pct = 0; S.paused = true; S.expired = true; paintRow(r); break }
      if (o.net) { r.st = 'fail'; r.err = 'انقطع الاتصال أثناء الرفع.' }
      else if (!o.j || !o.j.ok) { r.st = 'fail'; r.err = (o.j && o.j.error) || 'تعذّر الرفع.' }
      else {
        r.st = 'done'; r.pct = 100; r.fid = o.j.id; A.files = null;
        await setPrice(r);
      }
      paintRow(r); paintRun();
    }
    S.pumping = false; S.cur = null;
    paintRun();
    if (!S.paused && !cnt('queued') && !cnt('up') && S.started) {
      const f = cnt('fail');
      toast(f ? 'انتهى الرفع: ' + ar(cnt('done')) + ' تم، ' + ar(f) + ' فشل' : 'اكتمل رفع ' + ar(cnt('done')) + ' ملف ✔', !!f);
    }
  }
  function start() {
    const bad = S.rows.filter(r => problem(r));
    if (bad.length) {
      bad.forEach(r => paintRow(r));
      const e = g('bkerr'); if (e) e.textContent = 'راجع ' + ar(bad.length) + ' ملف مظلَّل بالأحمر (العنوان أو السعر).';
      const el = document.querySelector('[data-r="' + bad[0].id + '"]'); if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    S.rows.forEach(r => { if (r.st === 'ready') { r.st = 'queued'; r.inRun = true; r.pct = 0; paintRow(r) } });
    S.started = true; S.paused = false; S.expired = false;
    paintRun(); pump();
  }
  function cancelAll() {
    S.rows.forEach(r => { if (r.st === 'queued' || r.st === 'up') { r.st = 'ready'; r.pct = 0; r.inRun = false } });
    S.paused = false; S.expired = false;
    if (S.xhr) try { S.xhr.abort() } catch (_) {}
    render();
  }

  /* ---------- paste-a-list ---------- */
  function parseList(t) {
    const out = [];
    for (let line of String(t).split(/\r?\n/)) {
      line = line.replace(/^﻿/, '').trim();
      if (!line) continue;
      let p = line.indexOf('\t') >= 0 ? line.split('\t') : line.split(/[,،;]/);
      p = p.map(s => s.trim().replace(/^"(.*)"$/, '$1').trim());
      const name = p[0];
      if (!name) continue;
      if (['filename', 'file', 'name', 'اسم الملف', 'الملف'].includes(name.toLowerCase())) continue;
      const numLike = s => /^[\d٠-٩][\d٠-٩.,٬\s]*(ج\.?م\.?|جنيه|egp)?$/i.test(s);
      let title = '', price = '';
      if (p.length === 2) { if (numLike(p[1])) price = p[1]; else title = p[1] }
      else if (p.length >= 3) {
        const last = p[p.length - 1];
        if (!last || numLike(last)) { price = last; title = p.slice(1, -1).join(', ') } else title = p.slice(1).join(', ');
      }
      if (price) { const v = Math.round(parseFloat(lat(price).replace(/[,٬\s]/g, '').replace(/[^\d.]/g, ''))); price = isFinite(v) ? String(v) : '' }
      out.push({ name: name.toLowerCase(), title: title.replace(/\s+/g, ' ').trim(), price, used: false });
    }
    return out;
  }
  function applyList(items) {
    S.byName = {}; S.byStem = {};
    items.forEach(it => { S.byName[it.name] = it; S.byStem[it.name.replace(/\.[^.]+$/, '')] = it });
    S.hasMap = items.length > 0;
    let hit = 0;
    S.rows.forEach(r => {
      if (r.st !== 'ready') return;
      const m = lookup(r.name);
      if (m) { if (m.title) r.title = m.title.slice(0, 120); if (m.price !== '') r.price = m.price; m.used = true; hit++ }
    });
    const miss = items.filter(i => !i.used).length;
    S.note = 'تمت مطابقة ' + ar(hit) + ' ملف من القائمة' + (miss ? '، و' + ar(miss) + ' سطر بلا ملف مطابق (سيُطبَّق إن أضفت الملف لاحقاً).' : '.');
    render();
  }
  function openPaste() {
    openModal(`<h3>لصق قائمة الملفات</h3>
      <p class="meta" style="margin:6px 0">كل سطر: <b>اسم الملف</b> ثم <b>العنوان</b> ثم <b>السعر</b> (يفصل بينها Tab أو فاصلة). يمكنك نسخها مباشرة من الإكسل. السعر والعنوان اختياريان.</p>
      <textarea class="fld bk-pre" id="bkta" dir="auto" placeholder="phonics-1.pdf&#9;فونكس المستوى الأول&#9;150&#10;grammar_2.pdf,قواعد المستوى الثاني,120"></textarea>
      <div class="er" id="bkpe" role="alert"></div>
      <div class="act"><button class="btn s" type="button" id="bkpok">تطبيق</button><button class="btn o s" type="button" data-close>إلغاء</button></div>`);
    g('bkpok').onclick = () => {
      const items = parseList(g('bkta').value);
      if (!items.length) { g('bkpe').textContent = 'لم أجد أي سطر صالح.'; return }
      closeModal(); applyList(items);
    };
  }

  /* ---------- events ---------- */
  document.addEventListener('change', e => {
    if (e.target.id === 'bkf') { addFiles(e.target.files); e.target.value = ''; return }
    const rowEl = e.target.closest && e.target.closest('[data-r]');
    if (e.target.name === 'bkk') { S.def.kind = e.target.value; return }
    if (rowEl && e.target.dataset.k === 'kind') { const r = S.rows.find(x => x.id === +rowEl.dataset.r); if (r) r.kind = e.target.value }
  });
  document.addEventListener('input', e => {
    const t = e.target;
    if (t.id === 'bkdc') { S.def.cat = t.value; $$('#bkchips .chipb').forEach(b => b.classList.toggle('on', b.dataset.chip === t.value)); return }
    if (t.id === 'bkdp') { S.def.price = lat(t.value); return }
    const rowEl = t.closest && t.closest('[data-r]');
    if (!rowEl || !t.dataset.k || !g('bk')) return;
    const r = S.rows.find(x => x.id === +rowEl.dataset.r);
    if (!r) return;
    if (t.dataset.k === 'title') { r.title = t.value; refreshDups() }
    else if (t.dataset.k === 'cat') r.cat = t.value;
    else if (t.dataset.k === 'price') r.price = lat(t.value);
    if (rowEl.classList.contains('bad') && !problem(r)) rowEl.classList.remove('bad');
  });
  document.addEventListener('click', e => {
    if (!g('bk')) return;
    const t = e.target, id = x => t.closest('#' + x);
    if (id('bkpaste')) return openPaste();
    const chip = t.closest('[data-chip]');
    if (chip) { S.def.cat = chip.dataset.chip; const i = g('bkdc'); if (i) i.value = S.def.cat; $$('#bkchips .chipb').forEach(b => b.classList.toggle('on', b === chip)); return }
    if (id('bkapply')) {
      const d = S.def, price = lat(d.price).trim();
      if (price && !/^\d{1,9}$/.test(price)) { toast('السعر أرقام صحيحة فقط.', true); return }
      let n = 0;
      S.rows.forEach(r => { if (r.st !== 'ready') return; if (d.cat.trim()) r.cat = d.cat.trim(); r.kind = d.kind; if (price) r.price = price; n++ });
      render(); toast('تم التطبيق على ' + ar(n) + ' ملف'); return;
    }
    if (id('bkstart')) return start();
    if (id('bkpause')) { S.paused = true; paintRun(); return }
    if (id('bkresume')) { S.paused = false; S.expired = false; paintRun(); pump(); return }
    if (id('bkcancel')) { const b = id('bkcancel'); return arm(b, 'تأكيد الإلغاء؟', cancelAll) }
    if (id('bklogin')) { logout(true); return }
    if (id('bkclear')) { const b = id('bkclear'); return arm(b, 'تأكيد المسح؟', () => { S.rows = []; S.started = false; S.note = ''; render() }) }
    if (id('bkall')) { A.files = null; go('files'); return }
    if (id('bknew')) { S.rows = S.rows.filter(r => r.st !== 'done' && r.st !== 'skip'); S.started = false; S.note = ''; render(); return }
    if (id('bkretryall')) { S.rows.forEach(r => { if (r.st === 'fail') { r.st = 'queued'; r.err = ''; r.inRun = true } }); S.paused = false; render(); pump(); return }
    const rowEl = t.closest('[data-r]');
    if (!rowEl) return;
    const r = S.rows.find(x => x.id === +rowEl.dataset.r);
    if (!r) return;
    if (t.closest('[data-rm]')) { S.rows = S.rows.filter(x => x !== r); render(); return }
    if (t.closest('[data-retry]')) { r.st = 'queued'; r.err = ''; r.inRun = true; paintRow(r); paintRun(); if (!S.paused) pump(); return }
  });
  // drag & drop onto the drop zone
  ['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => { const d = e.target.closest && e.target.closest('#bkdrop'); if (d) { e.preventDefault(); d.classList.add('on') } }));
  document.addEventListener('dragleave', e => { const d = e.target.closest && e.target.closest('#bkdrop'); if (d) d.classList.remove('on') });
  document.addEventListener('drop', e => { const d = e.target.closest && e.target.closest('#bkdrop'); if (d) { e.preventDefault(); d.classList.remove('on'); addFiles(e.dataTransfer.files) } });
  window.addEventListener('beforeunload', e => { if (S.pumping) { e.preventDefault(); e.returnValue = '' } });

  /* ---------- tab ---------- */
  ADM.addTab({
    id: 'bulk', label: 'رفع جماعي', perm: 'bulk',
    view: async () => {
      const pane = g('pane');
      if (!S.rows.length) pane.innerHTML = '<p class="empty">جارٍ التحميل…</p>';
      if (!A.files) {
        const j = await api('/api/admin/rf/files');
        if (j.ok) A.files = j.files || [];
        else if (!S.rows.length) { pane.innerHTML = `<p class="empty">${esc(j.error || 'تعذّر التحميل.')}<br><button class="btn o s" id="again" type="button" style="margin-top:10px">إعادة المحاولة</button></p>`; return }
      }
      const cc = {};
      (A.files || []).forEach(f => { if (f.category) cc[f.category] = (cc[f.category] || 0) + 1 });
      S.ex = new Set((A.files || []).map(f => norm(f.title)));
      S.cats = Object.keys(cc).sort((a, b) => cc[b] - cc[a]).slice(0, 40);
      if (document.querySelector('.pill[data-t="bulk"][aria-selected="true"]')) render();
    }
  });
})();

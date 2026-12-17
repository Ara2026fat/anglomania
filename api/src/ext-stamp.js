// =====================================================================
// ext-stamp.js — per-buyer stamp on every downloaded PDF. Prefix: sx.
// Off by default (store setting stamp_mode = 'off'). Needs the vendored pdf-lib, which is only present in the
// build `worker-with-stamp.js` (api/build.py). In the plain `worker.js` this hook returns null and the original file is served.
// Stamp = small Latin footer line on every page: licensed phone + order id + ent id; plus PDF metadata. Arabic is deliberately avoided
// (pdf-lib cannot shape Arabic); the phone number and order id identify the buyer unambiguously.
// CPU note: stamping a 50-page PDF takes a few hundred ms of CPU, so it needs the Workers paid plan.
// =====================================================================
const SX_MAX_BYTES = 20 * 1024 * 1024;
async function stStampHook(env, obj, info) {
  if (typeof PDFLib === 'undefined' || !PDFLib.PDFDocument) return null;
  if (!obj || obj.size > SX_MAX_BYTES) return null;
  let mode = 'off';
  try { const r = await env.DB.prepare("SELECT v FROM store_settings WHERE k = 'stamp_mode'").first(); if (r) mode = JSON.parse(r.v); } catch (e) { /* table not there yet */ }
  if (mode !== 'worker') return null;
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const pdf = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const font = await pdf.embedFont(PDFLib.StandardFonts.Helvetica);
  const safe = (s) => String(s || '').replace(/[^\x20-\x7E]/g, '').slice(0, 40);
  const text = `Licensed to +${safe(info.phone)}  |  Order ${safe(info.order) || '-'}  |  Anglomania Edu - not for resale or sharing`;
  const size = 6.5;
  for (const page of pdf.getPages()) {
    const { width } = page.getSize();
    const w = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: Math.max(8, (width - w) / 2), y: 6, size, font, color: PDFLib.rgb(0.42, 0.42, 0.42), opacity: 0.85 });
  }
  pdf.setSubject('AE:' + safe(info.order) + ':' + safe(info.ent));
  pdf.setKeywords([safe(info.phone)]);
  return await pdf.save();
}

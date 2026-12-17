#!/usr/bin/env python3
"""Concatenate api/src/00-core.js + api/src/ext-*.js (sorted) into api/worker.js (single file, pasted into Cloudflare)."""
import glob,os,sys
d=os.path.dirname(os.path.abspath(__file__))
parts=[os.path.join(d,'src','00-core.js')]+sorted(glob.glob(os.path.join(d,'src','ext-*.js')))
out=[]
for p in parts:
    out.append('\n// ======== %s ========\n'%os.path.basename(p)); out.append(open(p,encoding='utf-8').read())
open(os.path.join(d,'worker.js'),'w',encoding='utf-8').write(''.join(out))
print('built',len(parts),'parts')

# optional build with the vendored PDF library (per-buyer stamping). Paste this one instead of worker.js only when stamping is wanted.
vend=os.path.join(d,'vendor','pdf-lib.min.js')
if os.path.exists(vend):
    open(os.path.join(d,'worker-with-stamp.js'),'w',encoding='utf-8').write('\n// ======== vendor: pdf-lib (MIT) ========\n'+open(vend,encoding='utf-8').read()+'\n'+open(os.path.join(d,'worker.js'),encoding='utf-8').read())
    print('built worker-with-stamp.js')

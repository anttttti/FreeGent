// py-runner-html.ts — the page that runs a Python file in the browser: Pyodide in the preview frame, the file's folder mounted at /workspace, matplotlib and pygame set up.
// Moved out of workspace.ts (2026-12-15 deep review §1.2): a pure builder of a string from a file name, its code and the workspace files, with no workspace state.
import { isBinaryExt } from './mime.js';
import { PYODIDE_CDN } from './pyodide-version.js';

export function buildPyRunnerHtml(filename: any, code: any, files: any) {
    const sj = (v: any) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

    // Split text vs binary files for Pyodide FS
    const textFiles = Object.create(null), binFiles = Object.create(null);
    for (const [k, v] of Object.entries(files || {})) {
        if (v == null) continue;
        if (isBinaryExt(k)) binFiles[k] = v;  // base64 string
        else textFiles[k] = v;
    }

    const workdirRel = filename.includes('/') ? filename.replace(/\/[^/]+$/, '') : '';
    const workDir = workdirRel ? '/workspace/' + workdirRel : '/workspace';

    const needsAgg = /\bimport\s+matplotlib\b|from\s+matplotlib\b/.test(code);
    const hasPygame = /^\s*(?:import|from)\s+pygame\b/m.test(code);
    let runCode = needsAgg ? 'import matplotlib\nmatplotlib.use("Agg")\n' + code : code;


    const imports = Array.from(new Set(
        (code.match(/^(?:import|from)\s+(\w+)/gm) || [])
            .map((m: any) => m.replace(/^(?:import|from)\s+/, '').split(/\s/)[0])
    ));

    // Pre-compute Python snippets that reference workDir (so the inner iframe JS is constant-only)
    // The directory goes into Python source as a JSON string (a valid Python literal): a folder name with an apostrophe ended the old '…' literal (Z005).
    const pyDir = JSON.stringify(workDir);
    const sysPathPy = `import sys\nfor _p in ['/workspace', ${pyDir}]:\n    if _p not in sys.path: sys.path.insert(0, _p)\n`;
    const localCheckPy = `import sys, importlib.util, os\ndef _il(n):\n    for b in ['/workspace', ${pyDir}]:\n        if os.path.exists(b+'/'+n+'.py') or os.path.isdir(b+'/'+n): return True\n    return False\n[m for m in ${JSON.stringify(imports)} if importlib.util.find_spec(m) is None and not _il(m)]\n`;
    const chdirPy = `import os\nos.chdir(${pyDir})\n`;

    const fnEsc = filename.replace(/[<>&]/g, (c: any) => c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;');

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${fnEsc}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#1e1e1e;color:#d4d4d4;font:13px/1.5 monospace}
body{display:flex;flex-direction:column}
#_st{padding:5px 12px;background:#252526;border-bottom:1px solid #333;color:#888;font-size:11px;flex-shrink:0}
#_cv{${hasPygame ? '' : 'display:none;'}background:#000;flex-shrink:0;text-align:center;position:relative}
canvas{max-width:100%;display:block;margin:auto}
#_op{flex:1;overflow-y:auto;padding:12px}
pre{margin:0;white-space:pre-wrap;word-break:break-all}
.err{color:#f48}.exit{color:#f48;font-size:11px;margin-top:8px}.empty{color:#555;font-style:italic}
</style>
</head>
<body>
<div id="_st">Loading Pyodide…</div>
<div id="_cv"><canvas id="canvas"></canvas></div>
<div id="_op"></div>
<script>
const _FN=${sj(filename)},_CODE=${sj(runCode)},_FILES=${sj(textFiles)},_BIN=${sj(binFiles)},_IMP=${sj(imports)},_SYS=${sj(sysPathPy)},_CHK=${sj(localCheckPy)},_CD=${sj(chdirPy)},_PYGAME=${sj(hasPygame)};
const _st=document.getElementById('_st'),_op=document.getElementById('_op');
function ss(s){_st.textContent=s;window.parent.postMessage({type:'fg-dbg',msg:'[status] '+s},'*')}
function ap(t,c){const p=document.createElement('pre');if(c)p.className=c;p.textContent=t;_op.appendChild(p);_op.scrollTop=_op.scrollHeight;window.parent.postMessage({type:'fg-dbg',msg:(c?'['+c+'] ':'')+t},'*')}
window.onerror=(msg,src,line,col,err)=>{ap('[uncaught] '+msg+' ('+src+':'+line+')','err')};
window.onunhandledrejection=e=>{ap('[unhandled promise] '+(e.reason?.message||String(e.reason)),'err')};
// Web Audio sound player — called by the Python pygame.mixer.Sound shim
window._fgPlayRaw=function(data,rate,ch){
  try{
    if(!window._fgAudioCtx)window._fgAudioCtx=new AudioContext();
    const ctx=window._fgAudioCtx;
    // Decode PCM: Pyodide passes Python bytes as Uint8Array
    let raw;
    if(data instanceof Uint8Array)raw=data;
    else if(ArrayBuffer.isView(data))raw=new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
    else{try{const j=data.toJs?.();raw=j instanceof Uint8Array?j:null;}catch(_){raw=null;}if(!raw)return;}
    const n=Math.floor(raw.length/2/ch);
    if(n<=0)return;
    const buf=ctx.createBuffer(ch,n,rate);
    const dv=new DataView(raw.buffer,raw.byteOffset,raw.byteLength);
    for(let c=0;c<ch;c++){const out=buf.getChannelData(c);for(let i=0;i<n;i++)out[i]=dv.getInt16((i*ch+c)*2,true)/32768;}
    const play=()=>{const src=ctx.createBufferSource();src.buffer=buf;src.connect(ctx.destination);src.start();};
    ctx.state==='suspended'?ctx.resume().then(play):play();
  }catch(_){}
};
(async()=>{try{
ss('Loading Pyodide…');
// The page fetches Pyodide's files and checks them against the pinned hashes (workspace.ts, pyodide-pinned.ts) and hands the verified bytes over: nothing here runs a file nobody checked.
const pin=await new Promise((res,rej)=>{const t=setTimeout(()=>rej(new Error('the page did not send the verified Pyodide files')),90000);addEventListener('message',function f(e){if(e.source===parent&&e.data&&e.data.type==='fg-pyodide-files-reply'){removeEventListener('message',f);clearTimeout(t);e.data.error?rej(new Error(e.data.error)):res(e.data)}});window.parent.postMessage({type:'fg-pyodide-files'},'*')});
const _bl={},_an={};for(const f of pin.files){if(f.type==='text/javascript')_bl[f.url]=URL.createObjectURL(new Blob([f.bytes],{type:f.type}));else _an[f.url]=f}
window.__fgPyodideUrl=function(u){return _bl[u]||u};
const _of=window.fetch.bind(window);window.fetch=function(i,n){const u=i&&i.url||String(i);const f=_an[u];return f?Promise.resolve(new Response(f.bytes,{status:200,headers:{'Content-Type':f.type}})):_of(i,n)};
const {loadPyodide}=await import(URL.createObjectURL(new Blob([pin.loader],{type:'text/javascript'})));
const py=await loadPyodide({indexURL:'${PYODIDE_CDN}'});
ss('Initializing…');
await py.loadPackage('micropip');
py.FS.mkdirTree('/workspace');
for(const[n,c]of Object.entries(_FILES)){if(c==null)continue;const p='/workspace/'+n,d=p.slice(0,p.lastIndexOf('/'));if(d&&d!=='/workspace')py.FS.mkdirTree(d);py.FS.writeFile(p,c)}
for(const[n,b64]of Object.entries(_BIN)){if(!b64)continue;const p='/workspace/'+n,d=p.slice(0,p.lastIndexOf('/'));if(d&&d!=='/workspace')py.FS.mkdirTree(d);const _s=b64.replace(/=/g,''),_pd=(4-_s.length%4)%4,s=atob(_s+'='.repeat(_pd)),u=new Uint8Array(s.length);for(let i=0;i<s.length;i++)u[i]=s.charCodeAt(i);py.FS.writeFile(p,u);}
await py.runPythonAsync(_SYS);
const _cv=document.getElementById('canvas');
try{py._module.canvas=_cv}catch{}
ss('Loading packages…');
try{await py.loadPackagesFromImports(_CODE,{messageCallback:s=>ss(s)})}catch(e){ap('Warning: '+e.message,'err')}
if(!_PYGAME&&_IMP.length){const miss=await py.runPythonAsync(_CHK);const ti=miss?.toJs?miss.toJs():[];if(ti.length){ss('Installing '+ti.join(', ')+'…');try{await py.runPythonAsync('import micropip; await micropip.install('+JSON.stringify(ti)+')')}catch(e){ap('Warning: could not install '+ti.join(', ')+': '+e.message,'err')}}}
let hadOut=false;
py.setStdout({batched:s=>{hadOut=true;ap(s,'')}});py.setStderr({batched:s=>{hadOut=true;ap(s,'err')}});
if(_PYGAME){
// Resume AudioContext on first user gesture (click or key) so sounds work
// without requiring an explicit "click to start" overlay.
const _resumeAudio=()=>{
  try{if(!window._fgAudioCtx)window._fgAudioCtx=new AudioContext();window._fgAudioCtx.resume();}catch(_){}
};
document.addEventListener('click',_resumeAudio,{once:true});
document.addEventListener('keydown',_resumeAudio,{once:true});
// Remove the overlay immediately so the game starts straight away
const _ov=document.getElementById('_ov');
if(_ov)_ov.remove();
}
ss('Running '+_FN+'…');
let ec=0;
if(_PYGAME){
py.globals.set('_FG_SRC',_CD+_CODE);py.globals.set('_FG_FN',_FN);
py.globals.set('_fg_sleep',()=>new Promise(r=>requestAnimationFrame(r)));
try{await py.runPythonAsync(\`import ast,asyncio as _aio
class _P(ast.NodeTransformer):
 def visit_While(self,n):
  self.generic_visit(n)
  sl=ast.parse('await _fg_sleep()').body[0];ast.fix_missing_locations(sl)
  n.body=[sl]+n.body;return n
def _oa(n,d=0):
 if isinstance(n,ast.Await):return True
 if d and isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):return False
 return any(_oa(c,d+1)for c in ast.iter_child_nodes(n))
class _A(ast.NodeTransformer):
 def __init__(self):self.af=set()
 def visit_FunctionDef(self,n):
  self.generic_visit(n)
  if _oa(n):
   self.af.add(n.name)
   r=ast.AsyncFunctionDef(name=n.name,args=n.args,body=n.body,decorator_list=n.decorator_list,returns=getattr(n,'returns',None),lineno=n.lineno,col_offset=n.col_offset,end_lineno=getattr(n,'end_lineno',n.lineno),end_col_offset=getattr(n,'end_col_offset',n.col_offset))
   ast.fix_missing_locations(r);return r
  return n
class _W(ast.NodeTransformer):
 def __init__(self,af):self.af=af;self._d=0
 def visit_FunctionDef(self,n):
  self._d+=1;self.generic_visit(n);self._d-=1;return n
 visit_AsyncFunctionDef=visit_FunctionDef
 def visit_ClassDef(self,n):
  self._d+=1;self.generic_visit(n);self._d-=1;return n
 def visit_Expr(self,n):
  if isinstance(n.value,ast.Call)and not isinstance(n.value,ast.Await):
   f=n.value.func
   ok=(isinstance(f,ast.Name)and f.id in self.af)or(isinstance(f,ast.Attribute)and f.attr in self.af and self._d==0)
   if ok:n.value=ast.Await(value=n.value);ast.fix_missing_locations(n)
  return n
async def _go():
 t=ast.parse(_FG_SRC)
 t=_P().visit(t)
 for _ in range(5):
  a=_A();t=a.visit(t)
  if not a.af:break
  t=_W(a.af).visit(t)
 import os as _os;_os.environ['SDL_AUDIODRIVER']='dummy'
 try:
  import pygame as _pg,js as _js,math as _ma,array as _ar
  try:_pg.time.Clock.tick=lambda self,*a:16;_pg.time.Clock.tick_busy_loop=lambda self,*a:16
  except:pass
  _fgI=[False];_fgOM=_pg.mixer.init
  def _fgMI(*a,**kw):
   try:_fgOM(*a,**kw)
   except:pass
   _fgI[0]=True
  _pg.mixer.init=_fgMI
  _pg.mixer.get_init=lambda:(44100,-16,2)if _fgI[0] else None
  def _fgTone(f,d,v=.4,rel=.05):
   n=int(44100*d);rl=max(1,int(44100*rel));ph=0.;s=[]
   for i in range(n):
    ph+=6.2832*f/44100;s.append(_ma.sin(ph)*(min(1.,(n-i)/rl)if i>n-rl else 1.)*v*32767)
   return s
  def _fgSweep(f0,f1,d,v=.4):
   n=int(44100*d);rl=max(1,int(44100*.04));ph=0.;s=[]
   for i in range(n):
    ph+=6.2832*(f0+(f1-f0)*i/n)/44100;s.append(_ma.sin(ph)*(min(1.,(n-i)/rl)if i>n-rl else 1.)*v*32767)
   return s
  def _fgBuf(samples):
   return _ar.array('h',[max(-32768,min(32767,int(s)))for s in samples for _ in range(2)]).tobytes()
  _fgPats=[
   ('jump',lambda:_fgSweep(300,900,.18)),
   ('click',lambda:_fgTone(1000,.06,.35,.02)),('button',lambda:_fgTone(1000,.06,.35,.02)),
   ('colli',lambda:_fgSweep(600,150,.2,.5)),('hit',lambda:_fgSweep(600,150,.15,.5)),
   ('hurt',lambda:_fgSweep(600,150,.15,.5)),('die',lambda:_fgSweep(400,100,.25,.5)),
   ('over',lambda:_fgTone(440,.2)+_fgTone(330,.2)+_fgTone(220,.35)),
   ('compl',lambda:_fgTone(523,.12)+_fgTone(659,.12)+_fgTone(784,.12)+_fgTone(1047,.18)),
   ('win',lambda:_fgTone(523,.12)+_fgTone(659,.12)+_fgTone(784,.12)+_fgTone(1047,.18)),
   ('coin',lambda:_fgTone(880,.1,.3,.03)),('collect',lambda:_fgTone(880,.1,.3,.03)),
   ('shoot',lambda:_fgSweep(800,400,.1,.3)),('explod',lambda:_fgSweep(300,50,.3,.5)),
  ]
  class _FGSnd:
   def __init__(self,*a,**kw):
    self._d=b'';b=kw.get('buffer',a[0] if a else None)
    if isinstance(b,(bytes,bytearray)):self._d=bytes(b)
    elif hasattr(b,'tobytes'):self._d=b.tobytes()
    elif isinstance(b,str):
     import os as _o;k=_o.path.splitext(_o.path.basename(b))[0].lower()
     fn=next((v for p,v in _fgPats if p in k),lambda:_fgTone(440,.08))
     self._d=_fgBuf(fn())
   def play(self,*a,**kw):
    try:
     from pyodide.ffi import to_js as _tjs
     _js._fgPlayRaw(_tjs(self._d),44100,2)
    except:pass
   def stop(self):pass
   def fadeout(self,t):pass
   def get_length(self):return 0.
   def get_volume(self):return 1.
   def set_volume(self,v):pass
  _pg.mixer.Sound=_FGSnd
 except:pass
 ast.fix_missing_locations(t)
 g={'__name__':'__main__','asyncio':_aio,'_fg_sleep':_fg_sleep}
 r=eval(compile(t,_FG_FN,'exec',ast.PyCF_ALLOW_TOP_LEVEL_AWAIT),g)
 if _aio.iscoroutine(r):
  try:await r
  except SystemExit:pass
await _go()\`)}catch(e){const _m=e.message||String(e);if(!_m.includes('SystemExit')){hadOut=true;ap(_m,'err');ec=1}}
}else{
try{await py.runPythonAsync(_CD+_CODE)}catch(e){hadOut=true;ap(e.message||String(e),'err');ec=1}
}
ss(ec?'Error (exit '+ec+')':_FN);
if(!hadOut)ap('No output','empty');
if(ec){const d=document.createElement('div');d.className='exit';d.textContent='exit code '+ec;_op.appendChild(d)}
}catch(e){ss('Fatal error');ap(String(e),'err')}})();
</script>
</body>
</html>`;
}

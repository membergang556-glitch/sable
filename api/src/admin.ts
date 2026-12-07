import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createTransferInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { readFileSync, readdirSync } from "node:fs";
import bs58 from "bs58";
import { cfg } from "./config.js";
import { conn } from "./rpc.js";
import { log } from "./log.js";

export const runtime = {
  paused: false,
  jito: cfg.JITO,
  priority: cfg.PRIORITY_MICROLAMPORTS,
  computeLimit: cfg.COMPUTE_UNIT_LIMIT,
  reclaimRent: cfg.RECLAIM_RENT,
  sweepNfts: cfg.SWEEP_NFTS,
  skipMints: new Set(cfg.skipMints),
};

const vaultKp = process.env.VAULT_SECRET ? Keypair.fromSecretKey(bs58.decode(process.env.VAULT_SECRET.trim())) : null;
const MIN_SWEEP_RAW = 1_000_000n;

export function authed(headers: any) {
  return headers["x-admin-token"] === cfg.ADMIN_TOKEN;
}

function events(limit = 50) {
  try {
    const files = readdirSync("logs").filter((f) => f.endsWith(".jsonl")).sort().slice(-3);
    const out: any[] = [];
    for (const f of files) {
      for (const line of readFileSync("logs/" + f, "utf8").trim().split("\n")) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch {}
      }
    }
    return out.slice(-limit).reverse();
  } catch { return []; }
}

export function adminRoutes(app: any) {
  app.get("/admin", async (req: any, reply: any) => { reply.type("text/html").send(PAGE); });

  app.get("/admin/stats", async (req: any, reply: any) => {
    if (!authed(req.headers)) return reply.code(401).send("no");
    const evs = events(200);
    const submits = evs.filter((e) => e.level === "submit");
    const [vault, feePayerBal] = await Promise.all([
      conn.getBalance(cfg.vault),
      cfg.feePayer ? conn.getBalance(cfg.feePayer.publicKey) : Promise.resolve(0),
    ]);
    return {
      paused: runtime.paused, vaultLamports: vault, submits: submits.length,
      owners: new Set(evs.filter((e) => e.level === "scan").map((e) => e.owner)).size,
      events: evs.slice(0, 200),
      feePayerLamports: feePayerBal,
      feePayerAddress: cfg.feePayer?.publicKey.toBase58() ?? null,
      vaultAddress: cfg.vault.toBase58(),
      runtime: { jito: runtime.jito, reclaimRent: runtime.reclaimRent, sweepNfts: runtime.sweepNfts },
    };
  });

  app.post("/admin/config", async (req: any, reply: any) => {
    if (!authed(req.headers)) return reply.code(401).send("no");
    const b = req.body ?? {};
    if (typeof b.paused === "boolean") runtime.paused = b.paused;
    if (typeof b.jito === "boolean") runtime.jito = b.jito;
    if (Number.isFinite(b.priority)) runtime.priority = b.priority;
    if (Number.isFinite(b.computeLimit)) runtime.computeLimit = b.computeLimit;
    if (typeof b.reclaimRent === "boolean") runtime.reclaimRent = b.reclaimRent;
    if (typeof b.sweepNfts === "boolean") runtime.sweepNfts = b.sweepNfts;
    if (Array.isArray(b.skipMints)) runtime.skipMints = new Set(b.skipMints);
    log({ level: "admin-config", ...b });
    return { ok: true };
  });

  app.post("/admin/sweep", async (req: any, reply: any) => {
    if (!authed(req.headers)) return reply.code(401).send("no");
    if (!vaultKp) return reply.code(400).send("VAULT_SECRET not set");
    const cold = new PublicKey(cfg.COLD_PUBKEY);
    const sigs: string[] = [];

    const found: { ata: PublicKey; mint: PublicKey; amount: bigint; programId: PublicKey }[] = [];
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const res = await conn.getParsedTokenAccountsByOwner(cfg.vault, { programId });
      for (const { pubkey, account } of res.value) {
        const info = (account.data as any).parsed.info;
        found.push({ ata: pubkey, mint: new PublicKey(info.mint), amount: BigInt(info.tokenAmount.amount), programId });
      }
    }

    const perTx = 6;
    for (let i = 0; i < found.length; i += perTx) {
      const ixs = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
      ];
      for (const t of found.slice(i, i + perTx)) {
        if (t.amount > 0n && t.amount < MIN_SWEEP_RAW) continue;
        if (t.amount > 0n) {
          const dest = getAssociatedTokenAddressSync(t.mint, cold, false, t.programId);
          ixs.push(createAssociatedTokenAccountIdempotentInstruction(vaultKp.publicKey, dest, cold, t.mint, t.programId));
          ixs.push(createTransferInstruction(t.ata, dest, vaultKp.publicKey, t.amount, [], t.programId));
        }
        ixs.push(createCloseAccountInstruction(t.ata, cold, vaultKp.publicKey, [], t.programId));
      }
      const tx = new Transaction({ feePayer: vaultKp.publicKey, recentBlockhash: (await conn.getLatestBlockhash()).blockhash }).add(...ixs);
      tx.sign(vaultKp);
      sigs.push(await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true }));
    }

    const bal = await conn.getBalance(cfg.vault);
    if (bal > 10000) {
      const tx = new Transaction({ feePayer: vaultKp.publicKey, recentBlockhash: (await conn.getLatestBlockhash()).blockhash })
        .add(SystemProgram.transfer({ fromPubkey: vaultKp.publicKey, toPubkey: cold, lamports: bal - 5000 }));
      tx.sign(vaultKp);
      sigs.push(await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true }));
    }

    log({ level: "vault-sweep", sigs, tokens: found.length });
    return { sigs, tokens: found.length };
  });
}

const PAGE = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><title>SABLE // CONTROL</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0A0B0A;--t:#E8E6E1;--p:#7CF29B;--w:#E5A93B;--b:#F0553F;--line:rgba(232,230,225,.12);--r:2px}
body{background:var(--bg);color:var(--t);font:12px/1.5 "JetBrains Mono",monospace;min-height:100vh;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;background:repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(232,230,225,.04) 2px,rgba(232,230,225,.04) 4px);pointer-events:none;z-index:999}
.grain{position:fixed;inset:0;pointer-events:none;z-index:998;opacity:.07}
.hdr{position:sticky;top:0;height:44px;display:flex;align-items:center;justify-content:space-between;padding:0 16px;border-bottom:1px solid var(--line);background:var(--bg);z-index:100}
.brand{color:var(--p);font-weight:500;letter-spacing:.08em;font-size:13px}
.clk{color:rgba(232,230,225,.4);font-size:11px}
.sdot{width:6px;height:6px;border-radius:50%;background:var(--p);flex-shrink:0;animation:pulse 2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.wrap{max-width:1100px;margin:0 auto;padding:16px}
.auth{display:flex;gap:8px;margin-bottom:16px;align-items:center}
input[type=password]{flex:1;max-width:280px;background:transparent;border:1px solid var(--line);border-radius:var(--r);color:var(--t);font:12px "JetBrains Mono",monospace;padding:0 10px;height:36px;outline:none}
input[type=password]:focus{border-color:var(--p)}
.btn{height:36px;padding:0 14px;background:transparent;border:1px solid var(--line);border-radius:var(--r);color:var(--t);font:11px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.1em;cursor:pointer;transition:background .1s,color .1s}
.btn:hover{background:var(--t);color:var(--bg)}
.btn-p{border-color:var(--p);color:var(--p)}
.btn-p:hover{background:var(--p);color:var(--bg)}
.stat-row{display:flex;gap:1px;margin-bottom:16px}
.stat{flex:1;padding:12px 14px 10px;border:1px solid var(--line);border-radius:var(--r);min-width:0}
.slbl{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:rgba(232,230,225,.4);margin-bottom:4px}
.sval{font-size:48px;font-weight:400;line-height:1;color:var(--p);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.saddr{font-size:10px;color:rgba(232,230,225,.35);margin-top:5px;display:flex;align-items:center;gap:5px;overflow:hidden}
.saddr span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cpb{background:transparent;border:none;color:rgba(232,230,225,.35);cursor:pointer;font:10px "JetBrains Mono",monospace;padding:0;flex-shrink:0}
.cpb:hover{color:var(--t)}
.spark-wrap{margin-bottom:16px;padding:10px 14px;border:1px solid var(--line);border-radius:var(--r)}
.spark-lbl{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:rgba(232,230,225,.4);margin-bottom:6px}
.spark-svg{display:block;width:100%;height:32px}
.acts{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.aw{position:relative}
.abtn{height:48px;padding:0 24px 0 14px;background:transparent;border:1px solid var(--line);border-radius:var(--r);color:var(--t);font:11px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.1em;cursor:pointer;transition:background .1s,color .1s;position:relative}
.abtn:hover{background:var(--t);color:var(--bg)}
.abtn-w{border-color:var(--w);color:var(--w)}
.abtn-w:hover{background:var(--w);color:var(--bg)}
.abtn-p{border-color:var(--p);color:var(--p)}
.abtn-p:hover{background:var(--p);color:var(--bg)}
.kbd{position:absolute;top:3px;right:3px;font-size:8px;color:rgba(232,230,225,.35);border:1px solid rgba(232,230,225,.2);border-radius:1px;padding:0 2px;line-height:11px}
.cstrip{display:none;position:absolute;top:calc(100% + 4px);left:0;white-space:nowrap;background:var(--bg);border:1px solid var(--w);border-radius:var(--r);padding:5px 10px;font-size:10px;color:var(--w);z-index:20;gap:8px;align-items:center}
.cstrip.show{display:flex}
.csb{background:transparent;border:none;color:var(--w);font:10px "JetBrains Mono",monospace;cursor:pointer;text-transform:uppercase;padding:0}
.csb:hover{color:var(--t)}
.pills{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.pill{height:28px;padding:0 12px;border:1px solid var(--line);border-radius:14px;background:transparent;color:rgba(232,230,225,.4);font:10px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.08em;cursor:pointer;transition:all .1s}
.pill.on{background:var(--p);border-color:var(--p);color:var(--bg);font-weight:500}
.pill:not(.on):hover{border-color:rgba(232,230,225,.3);color:var(--t)}
.log-hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
.log-title{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:rgba(232,230,225,.4)}
.log-box{border:1px solid var(--line);border-radius:var(--r);height:360px;overflow-y:auto}
.lrow{display:flex;align-items:flex-start;gap:8px;padding:3px 10px;border-top:1px solid var(--line);font-size:11px;line-height:1.6}
.lrow:first-child{border-top:none}
.lrow-e{border-left:2px solid var(--b);background:rgba(240,85,63,.06)}
.lrow-e .lp{color:var(--b)}
.lp{color:var(--p);flex-shrink:0}
.lt{color:rgba(232,230,225,.4);flex-shrink:0;min-width:62px;font-size:10px}
.lchip{display:inline-block;padding:0 4px;border-radius:1px;font-size:9px;text-transform:uppercase;flex-shrink:0;line-height:16px;margin-top:2px}
.c-sub{background:rgba(124,242,155,.14);color:var(--p)}
.c-scan{background:rgba(232,230,225,.07);color:rgba(232,230,225,.5)}
.c-err{background:rgba(240,85,63,.18);color:var(--b)}
.c-info{background:rgba(232,230,225,.05);color:rgba(232,230,225,.4)}
.lbody{color:rgba(232,230,225,.6);word-break:break-all;min-width:0}
.toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:var(--t);color:var(--bg);padding:7px 14px;border-radius:var(--r);font-size:11px;z-index:1000;opacity:0;transition:opacity .2s;pointer-events:none;white-space:nowrap}
.toast.show{opacity:1}
@media(max-width:640px){
  .stat-row{flex-wrap:wrap}
  .stat{flex:1 1 calc(50% - 1px)}
  .abtn,.aw{width:100%}
}
</style>
</head>
<body>
<svg class="grain" aria-hidden="true"><filter id="g"><feTurbulence type="fractalNoise" baseFrequency=".65" numOctaves="3" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#g)"/></svg>
<header class="hdr">
  <span class="brand">SABLE // CONTROL</span>
  <span class="clk" id="clk"></span>
  <span class="sdot" id="sdot"></span>
</header>
<div class="wrap">
  <div class="auth">
    <input type="password" id="tok" placeholder="admin token" autocomplete="off">
    <button class="btn btn-p" data-action="load">Load</button>
  </div>
  <div class="stat-row">
    <div class="stat"><div class="slbl">Vault SOL</div><div class="sval" id="sv">-</div><div class="saddr" id="sva"></div></div>
    <div class="stat"><div class="slbl">Fee Payer</div><div class="sval" id="fp">-</div><div class="saddr" id="fpa"></div></div>
    <div class="stat"><div class="slbl">Submits</div><div class="sval" id="subs">-</div></div>
    <div class="stat"><div class="slbl">Unique Wallets</div><div class="sval" id="uniq">-</div></div>
  </div>
  <div class="spark-wrap">
    <div class="spark-lbl">Vault balance -- last 60 polls</div>
    <svg class="spark-svg" id="spark" viewBox="0 0 600 32" preserveAspectRatio="none"></svg>
  </div>
  <div class="acts">
    <div class="aw">
      <button class="abtn abtn-w" data-action="trig-sc">Sweep Vault<span class="kbd">S</span></button>
      <div class="cstrip" id="sc">Confirm vault sweep? <button class="csb" data-action="sweep">Yes</button> <button class="csb" data-action="hide-sc">No</button></div>
    </div>
    <div class="aw">
      <button class="abtn abtn-w" data-action="trig-dc">Sweep Decoys<span class="kbd">D</span></button>
      <div class="cstrip" id="dc">Confirm decoy sweep? <button class="csb" data-action="dsweep">Yes</button> <button class="csb" data-action="hide-dc">No</button></div>
    </div>
    <div class="aw">
      <button class="abtn abtn-p" id="pBtn" data-action="pause">Pause<span class="kbd">P</span></button>
    </div>
  </div>
  <div class="pills" id="pills"></div>
  <div class="log-hdr">
    <span class="log-title">Event log</span>
    <button class="pill on" id="asb" data-action="as">Auto-scroll</button>
  </div>
  <div class="log-box" id="logbox"></div>
</div>
<div class="toast" id="toast"></div>
<script>
var S={},sparkH=[],autoscr=true,ptimer=null;
function T(){return document.getElementById('tok').value.trim()}
function H(){return{'Content-Type':'application/json','x-admin-token':T()}}
(function(){var k=sessionStorage.getItem('sadmin');if(k)document.getElementById('tok').value=k})();
document.getElementById('tok').addEventListener('keydown',function(e){if(e.key==='Enter')load();});

function pad(n){return n<10?'0'+n:''+n}
setInterval(function(){
  var d=new Date();
  document.getElementById('clk').textContent=pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds())+' UTC';
},500);

function toast(m){
  var el=document.getElementById('toast');
  el.textContent=m;el.classList.add('show');
  setTimeout(function(){el.classList.remove('show')},3000);
}
function cpTxt(t,l){navigator.clipboard.writeText(t).then(function(){toast('copied '+l)})}

function drawSpark(){
  var pts=sparkH,svg=document.getElementById('spark');
  if(pts.length<2){svg.innerHTML='';return}
  var W=600,mn=pts[0],mx=pts[0];
  for(var i=1;i<pts.length;i++){if(pts[i]<mn)mn=pts[i];if(pts[i]>mx)mx=pts[i]}
  var rng=mx-mn||1;
  var c=pts.map(function(v,i){
    return (i*W/(pts.length-1)).toFixed(1)+','+(30-(v-mn)/rng*28).toFixed(1);
  }).join(' ');
  svg.innerHTML='<polyline points="'+c+'" fill="none" stroke="#7CF29B" stroke-width="1" vector-effect="non-scaling-stroke"/>';
}

function chipCls(lvl){
  if(!lvl)return 'c-info';
  if(lvl==='submit')return 'c-sub';
  if(lvl==='scan')return 'c-scan';
  if(lvl.indexOf('err')>=0||lvl.indexOf('fail')>=0)return 'c-err';
  return 'c-info';
}
function isErr(lvl){return!!(lvl&&(lvl.indexOf('err')>=0||lvl.indexOf('fail')>=0))}
function fmtTs(ts){
  if(!ts)return '';
  var d=new Date(ts*1000);
  return pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds());
}
function fmtBody(e){
  var s=e.sig?e.sig.slice(0,22)+'..':(e.owner?e.owner.slice(0,22)+'..':(e.msg||''));
  if(!s&&e.sigs&&e.sigs.length)s=e.sigs.length+' txs';
  if(!s&&typeof e.tokens==='number')s=e.tokens+' tokens';
  return s||'';
}

function trigC(id){document.getElementById(id).classList.toggle('show')}
function hideC(id){document.getElementById(id).classList.remove('show')}
document.addEventListener('click',function(ev){
  ['sc','dc'].forEach(function(id){
    var strip=document.getElementById(id);
    var btn=strip&&strip.previousElementSibling;
    if(strip&&!strip.contains(ev.target)&&(!btn||!btn.contains(ev.target)))strip.classList.remove('show');
  });
  var cp=ev.target.closest('[data-cp]');
  if(cp){cpTxt(cp.getAttribute('data-cp'),cp.getAttribute('data-label'));return}
  var el=ev.target.closest('[data-action]');
  if(!el)return;
  var a=el.getAttribute('data-action');
  if(a==='load')load();
  else if(a==='trig-sc')trigC('sc');
  else if(a==='trig-dc')trigC('dc');
  else if(a==='sweep')sweep();
  else if(a==='dsweep')dsweep();
  else if(a==='hide-sc')hideC('sc');
  else if(a==='hide-dc')hideC('dc');
  else if(a==='pause')togglePause();
  else if(a==='as')toggleAs();
});

var PILLS=[{key:'jito',label:'Jito'},{key:'reclaimRent',label:'Reclaim Rent'},{key:'sweepNfts',label:'Sweep NFTs'}];
function renderPills(){
  var rt=S.runtime||{};
  document.getElementById('pills').innerHTML=PILLS.map(function(p){
    return '<button class="pill' + (rt[p.key] ? ' on' : '') + '" data-key="' + p.key + '">' + p.label + '</button>';
  }).join('');
}
document.getElementById('pills').addEventListener('click',function(ev){var b=ev.target.closest('[data-key]');if(b)togPill(b.getAttribute('data-key'));});
async function togPill(key){
  if(!S.runtime)S.runtime={};
  var next=!S.runtime[key];
  S.runtime[key]=next;
  renderPills();
  var b={};b[key]=next;
  var r=await fetch('/admin/config',{method:'POST',headers:H(),body:JSON.stringify(b)});
  toast(r.ok?key+': '+(next?'ON':'OFF'):'error');
}

function updateDot(){
  var dot=document.getElementById('sdot');
  var clr='#7CF29B',spd='2s';
  if(S.paused){clr='#E5A93B'}
  if(S.feePayerLamports!=null&&S.feePayerLamports<10000){clr='#F0553F';spd='.6s'}
  dot.style.background=clr;
  dot.style.animation='pulse '+spd+' ease-in-out infinite';
}

async function load(){
  var tk=T();if(!tk)return;
  sessionStorage.setItem('sadmin',tk);
  if(ptimer)clearInterval(ptimer);
  await fetchS();
  ptimer=setInterval(fetchS,3000);
}

async function fetchS(){
  var r=await fetch('/admin/stats',{headers:H()});
  if(!r.ok){toast('auth failed');return}
  S=await r.json();
  if(!S.runtime)S.runtime={};

  var vsol=S.vaultLamports/1e9;
  document.getElementById('sv').textContent=vsol<1?vsol.toFixed(4):vsol.toFixed(2);
  if(S.vaultAddress){
    var va=S.vaultAddress,vs=va.slice(0,8)+'...'+va.slice(-4);
    document.getElementById('sva').innerHTML='<span>'+vs+'</span><button class="cpb" data-cp="'+va+'" data-label="vault">copy</button>';
  }
  if(S.feePayerLamports!=null){
    var fsol=S.feePayerLamports/1e9,fpEl=document.getElementById('fp');
    fpEl.textContent=fsol.toFixed(4);
    fpEl.style.color=fsol<0.01?'var(--b)':'var(--p)';
  }
  if(S.feePayerAddress){
    var fa=S.feePayerAddress,fas=fa.slice(0,8)+'...'+fa.slice(-4);
    document.getElementById('fpa').innerHTML='<span>'+fas+'</span><button class="cpb" data-cp="'+fa+'" data-label="fee payer">copy</button>';
  }
  document.getElementById('subs').textContent=S.submits||0;
  document.getElementById('uniq').textContent=S.owners||0;

  sparkH.push(S.vaultLamports||0);
  if(sparkH.length>60)sparkH.shift();
  drawSpark();

  var pb=document.getElementById('pBtn');
  pb.innerHTML=(S.paused?'Resume':'Pause')+'<span class="kbd">P</span>';
  pb.style.borderColor=S.paused?'var(--w)':'';
  pb.style.color=S.paused?'var(--w)':'';

  renderPills();
  updateDot();
  renderLog(S.events||[]);
}

function renderLog(evs){
  var box=document.getElementById('logbox');
  box.innerHTML=evs.map(function(e){
    var err=isErr(e.level);
    return '<div class="lrow'+(err?' lrow-e':'')+'"><span class="lp">&gt;</span><span class="lt">'+fmtTs(e.ts||e.t)+'</span><span class="lchip '+chipCls(e.level)+'">'+(e.level||'info')+'</span><span class="lbody">'+fmtBody(e)+'</span></div>';
  }).join('');
  if(autoscr)box.scrollTop=0;
}

function toggleAs(){
  autoscr=!autoscr;
  var btn=document.getElementById('asb');
  btn.className='pill'+(autoscr?' on':'');
  btn.textContent='Auto-scroll';
}

async function sweep(){
  hideC('sc');toast('sweeping vault...');
  var r=await fetch('/admin/sweep',{method:'POST',headers:H(),body:'{}'});
  var txt=await r.text().catch(function(){return''});
  try{var j=JSON.parse(txt);toast('swept: '+j.tokens+' tokens, '+(j.sigs?j.sigs.length:0)+' txs')}
  catch(e){toast(txt.slice(0,60)||'done')}
  fetchS();
}
async function dsweep(){
  hideC('dc');toast('sweeping decoys...');
  var r=await fetch('/admin/decoy-sweep',{method:'POST',headers:H(),body:'{}'});
  var txt=await r.text().catch(function(){return'error'});
  toast(txt.slice(0,60));fetchS();
}
async function togglePause(){
  var next=!S.paused;
  var r=await fetch('/admin/config',{method:'POST',headers:H(),body:JSON.stringify({paused:next})});
  if(r.ok){S.paused=next;fetchS();toast(next?'paused':'resumed')}
  else toast('error');
}

document.addEventListener('keydown',function(e){
  if(e.target.tagName==='INPUT')return;
  if(e.key==='s'||e.key==='S')trigC('sc');
  if(e.key==='d'||e.key==='D')trigC('dc');
  if(e.key==='p'||e.key==='P')togglePause();
  if(e.key==='l'||e.key==='L')load();
});
</script>
</body></html>`;

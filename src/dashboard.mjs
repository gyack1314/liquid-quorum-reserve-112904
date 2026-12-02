// 零依赖值班员控制台页面（中文仪表盘，轮询 /api/report）。

export function dashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>合成水箱 · 边缘供液值班台</title>
<style>
  :root { --bg:#0f172a; --panel:#1e293b; --ink:#e2e8f0; --muted:#94a3b8; --ok:#22c55e; --warn:#f59e0b; --bad:#ef4444; --info:#38bdf8; --line:#334155; }
  * { box-sizing:border-box; }
  body { margin:0; font-family: "PingFang SC","Microsoft YaHei",system-ui,sans-serif; background:var(--bg); color:var(--ink); }
  header { padding:18px 24px; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; }
  header h1 { font-size:18px; margin:0; }
  header .meta { color:var(--muted); font-size:13px; }
  main { padding:18px 24px; max-width:1280px; margin:0 auto; display:grid; grid-template-columns:repeat(12,1fr); gap:16px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; grid-column:span 12; }
  .card.half { grid-column:span 6; } .card.third { grid-column:span 4; } .card.quarter { grid-column:span 3; }
  @media (max-width:960px){ .card.half,.card.third,.card.quarter{grid-column:span 12;} }
  h2 { font-size:15px; margin:0 0 12px; color:var(--info); }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; white-space:nowrap; }
  .b-above,.b-ready,.b-ok,.pass { background:rgba(34,197,94,.15); color:var(--ok); border:1px solid rgba(34,197,94,.4); }
  .b-below,.b-bad,.fail { background:rgba(239,68,68,.15); color:var(--bad); border:1px solid rgba(239,68,68,.4); }
  .b-review,.b-warn { background:rgba(245,158,11,.15); color:var(--warn); border:1px solid rgba(245,158,11,.4); }
  .b-unknown,.b-muted { background:rgba(148,163,184,.15); color:var(--muted); border:1px solid rgba(148,163,184,.4); }
  .b-commanded { background:rgba(56,189,248,.15); color:var(--info); border:1px solid rgba(56,189,248,.4); }
  .b-actuated,.b-flowing { background:rgba(168,85,247,.15); color:#c084fc; border:1px solid rgba(168,85,247,.4); }
  .metric { font-size:26px; font-weight:700; } .metric small { font-size:13px; color:var(--muted); font-weight:400; }
  .bar { height:10px; background:#0b1220; border-radius:999px; overflow:hidden; margin-top:8px; display:flex; }
  .bar i { display:block; height:100%; }
  .timeline { max-height:340px; overflow:auto; font-size:13px; }
  .timeline .row { padding:6px 4px; border-bottom:1px dashed var(--line); }
  .timeline .t { color:var(--info); font-variant-numeric:tabular-nums; margin-right:8px; }
  .checks li { list-style:none; margin:4px 0; font-size:13px; }
  .checks { padding:0; margin:0; }
  ul.points { margin:0; padding-left:18px; font-size:13px; line-height:1.7; }
  button { background:var(--info); color:#082f49; border:0; border-radius:8px; padding:8px 14px; font-weight:700; cursor:pointer; }
  button:disabled { opacity:.5; cursor:wait; }
  .banner { border-radius:10px; padding:12px 14px; font-size:14px; margin-bottom:12px; border:1px solid; }
  .banner.ok { background:rgba(34,197,94,.1); border-color:rgba(34,197,94,.4); }
  .banner.warn { background:rgba(245,158,11,.1); border-color:rgba(245,158,11,.4); }
  .muted { color:var(--muted); } .right { text-align:right; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  @media (max-width:960px){ .grid2{grid-template-columns:1fr;} }
  code { background:#0b1220; padding:1px 6px; border-radius:4px; }
</style>
</head>
<body>
<header>
  <div>
    <h1>💧 合成水箱 · 边缘供液值班台</h1>
    <div class="meta" id="source">加载中…</div>
  </div>
  <div>
    <span class="meta" id="clock"></span>
    <button id="replay" onclick="replay()">重新回放场景</button>
  </div>
</header>
<main>
  <section class="card" id="banner-card"></section>

  <section class="card quarter">
    <h2>运行阈值</h2>
    <div class="metric" id="threshold">–</div>
    <div class="muted">水位达到即判达标（相等算达到）</div>
  </section>
  <section class="card quarter">
    <h2>备用独立额度</h2>
    <div class="metric" id="reserve-cap">–</div>
    <div class="muted" id="reserve-avail"></div>
    <div class="bar" id="reserve-bar"></div>
  </section>
  <section class="card quarter">
    <h2>主箱证据裁决</h2>
    <div id="main-verdict"></div>
    <div class="muted" id="main-headline" style="margin-top:8px;font-size:13px"></div>
  </section>
  <section class="card quarter">
    <h2>备用计划撤销</h2>
    <div id="revoke-state"></div>
    <div class="muted" id="revoke-at" style="margin-top:8px;font-size:13px"></div>
  </section>

  <section class="card half">
    <h2>两个台架 · 需求 / 保证额度 / 实际供液</h2>
    <table id="benches-table">
      <thead><tr><th>台架</th><th>需求</th><th>备用保证</th><th>实际备用</th><th>实际主箱</th><th>在途未确认</th><th>剩余需求</th></tr></thead>
      <tbody></tbody>
    </table>
    <div class="muted" style="margin-top:8px;font-size:12px">“实际”只计设备回执确认的流量；命令已发、阀已动作但无 flow 回执的量列入“在途未确认”。</div>
  </section>

  <section class="card half">
    <h2>测点证据（chain 折叠网关转抄 · 半开有效时段）</h2>
    <div id="points"></div>
  </section>

  <section class="card half">
    <h2>放液动作台账</h2>
    <table>
      <thead><tr><th>动作</th><th>台架/通道</th><th>授权</th><th>命令</th><th>阀动</th><th>实流</th><th>状态/回执</th></tr></thead>
      <tbody id="actions-body"></tbody>
    </table>
  </section>

  <section class="card half">
    <h2>备用额度池台账</h2>
    <table>
      <thead><tr><th>动作</th><th>台架</th><th>授权冻结</th><th>确认实流</th><th>状态</th></tr></thead>
      <tbody id="ledger-body"></tbody>
    </table>
    <h2 style="margin-top:16px">关键不变量核对</h2>
    <ul class="checks" id="checks"></ul>
  </section>

  <section class="card">
    <h2>模拟运行时间线</h2>
    <div class="timeline" id="timeline"></div>
  </section>
</main>
<script>
const STATUS_LABEL = {created:'已建单',commanded:'命令已发',actuated:'阀已动作',flowing:'流水中',settled:'已结清',released:'已撤销',cancelled:'已取消',failed:'失败'};
const VERDICT_LABEL = {above:'达到阈值',below:'低于阈值',review:'需复核',unknown:'无有效读数'};
function cls(v){ return 'badge b-'+v; }
function fmtT(t){ return t==null ? '—' : 't='+t; }
function win(r){ if(!r.valid) return '[−,∞)'; const f=r.valid[0]==null?'−':r.valid[0]; const t=r.valid[1]==null?'∞':r.valid[1]; return '['+f+','+t+')'; }
function esc(s){ return String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
async function load(){
  const r = await fetch('/api/report');
  const rep = await r.json();
  render(rep);
}
function render(rep){
  const s = rep.snapshot;
  document.getElementById('source').textContent = '资料：' + rep.scenario.path + '　事件 ' + rep.scenario.eventCount + ' 条';
  document.getElementById('clock').textContent = '逻辑时钟 t=' + s.at;
  document.getElementById('threshold').textContent = s.threshold;
  const rv = s.reserve;
  document.getElementById('reserve-cap').innerHTML = rv.capacity + ' <small>单位额度</small>';
  document.getElementById('reserve-avail').textContent = '冻结 ' + rv.held + ' · 可分配 ' + rv.available + ' · 设备确认流出 ' + rv.confirmedOutflow;
  const heldPct = rv.capacity ? Math.round(rv.held/rv.capacity*100) : 0;
  document.getElementById('reserve-bar').innerHTML =
    '<i style="width:'+heldPct+'%;background:var(--warn)"></i>' +
    '<i style="width:'+(100-heldPct)+'%;background:var(--ok)"></i>';

  const ev = s.evidence;
  const mcClass = ev.mainCapability==='ready'?'b-above':ev.mainCapability==='below'?'b-below':ev.mainCapability==='review'?'b-review':'b-unknown';
  document.getElementById('main-verdict').innerHTML = '<span class="badge '+mcClass+'">'+({ready:'主箱可短时供液',below:'主箱低于阈值',review:'证据需复核',unverified:'单点未核定',unknown:'读数缺失'}[ev.mainCapability]||ev.mainCapability)+'</span>';
  document.getElementById('main-headline').textContent = s.headline;

  const bp = s.backupPlan;
  document.getElementById('revoke-state').innerHTML = bp.revoked
    ? '<span class="badge b-ok">备用计划已撤销</span>'
    : bp.revocable ? '<span class="badge b-above">现在可撤销</span>' : '<span class="badge b-warn">暂不可撤销</span>';
  document.getElementById('revoke-at').textContent = '最早满足撤销条件：' + (bp.earliestRevokeAt==null?'尚未出现':'t='+bp.earliestRevokeAt) + (bp.blockers.length? '；阻塞：'+bp.blockers.join('；') : '');

  const banner = document.getElementById('banner-card');
  if (rep.checksPassed) {
    banner.className = 'card banner ok';
    banner.innerHTML = '✅ 场景全部 ' + rep.checks.length + ' 项保守供液核对通过：网关转抄已折叠、独立冲突不挑序、在途额度不挪给第二台、阀不重复开、恢复时只补差额。';
  } else {
    banner.className = 'card banner warn';
    banner.innerHTML = '⚠️ 有 ' + rep.checks.filter(c=>!c.ok).length + ' 项核对未通过：' + rep.checks.filter(c=>!c.ok).map(c=>esc(c.id)).join('、');
  }

  const tb = document.querySelector('#benches-table tbody');
  tb.innerHTML = Object.entries(s.benches).map(([b,v]) =>
    '<tr><td><b>'+esc(b)+'</b></td><td>'+v.demand+'</td><td>'+v.guaranteedFromBackup+'</td>'+
    '<td>'+v.actuallyFlowed.backup+'</td><td>'+v.actuallyFlowed.main+'</td>'+
    '<td>'+(v.pendingNotConfirmed.backup+v.pendingNotConfirmed.main>0 ? (v.pendingNotConfirmed.backup+'/'+v.pendingNotConfirmed.main) : '0')+'</td>'+
    '<td><b>'+v.remainingNeed+'</b></td></tr>').join('');

  document.getElementById('points').innerHTML = '<ul class="points">' + ev.points.map(p => {
    const basis = p.basis?.kind==='point' ? '读数 '+p.basis.value : p.basis?.kind==='range' ? '区间 ['+p.basis.range.join(',')+']' : '—';
    const copies = p.duplicateCopies.length ? ' <span class="badge b-muted">转抄折叠×'+(p.duplicateCopies.length+1)+'</span>' : '';
    const windows = p.relays.map(r => r.reportId+' '+win(r)+' '+(r.status==='valid'?'✓有效':r.status)).join('；');
    return '<li><b>'+esc(p.pointId)+'</b> <span class="muted">('+esc(p.kind)+')</span> <span class="badge '+cls(p.verdict)+'">'+VERDICT_LABEL[p.verdict]+'</span> '+basis+copies+'<br><span class="muted">'+esc(windows)+'</span></li>';
  }).join('') + '</ul>';

  document.getElementById('actions-body').innerHTML = s.actions.map(a =>
    '<tr><td><code>'+esc(a.id)+'</code></td><td>'+esc(a.bench)+' / '+(a.channel==='backup'?'备用桶':'主箱')+'</td>'+
    '<td>'+a.authorized+'</td><td>'+fmtT(a.commandedAt)+'</td><td>'+fmtT(a.actuatedAt)+'</td><td>'+a.flowConfirmed+'</td>'+
    '<td><span class="badge b-'+a.status+'">'+(STATUS_LABEL[a.status]||a.status)+'</span>'+
    (a.receipts.length ? '<div class="muted" style="font-size:11px">'+a.receipts.map(r=>esc(r.receiptId)+':'+r.amount).join(', ')+'</div>' : '')+'</td></tr>').join('');

  document.getElementById('ledger-body').innerHTML = rv.entries.map(e =>
    '<tr><td><code>'+esc(e.actionId)+'</code></td><td>'+esc(e.bench)+'</td><td>'+e.authorized+'</td><td>'+e.confirmed+'</td>'+
    '<td><span class="badge '+(e.status==='released'?'b-ok':e.status==='settled'?'b-actuated':'b-warn')+'">'+({reserved:'冻结中',settled:'已结清',released:'已释放',cancelled:'已取消'}[e.status]||e.status)+'</span></td></tr>').join('');

  document.getElementById('checks').innerHTML = rep.checks.map(c =>
    '<li class="'+(c.ok?'pass':'fail')+'">'+(c.ok?'✓':'✗')+' <b>'+esc(c.id)+'</b> — <span class="muted">'+esc(c.detail)+'</span></li>').join('');

  document.getElementById('timeline').innerHTML = rep.steps.map(st =>
    '<div class="row"><span class="t">t='+st.at+'</span><b>#'+st.index+' '+esc(st.type)+'</b>　'+esc(st.title)+(st.detail?'<div class="muted" style="padding-left:52px">'+esc(st.detail)+'</div>':'')+'</div>').join('');
}
async function replay(){
  const btn = document.getElementById('replay'); btn.disabled = true; btn.textContent = '回放中…';
  try { await fetch('/api/replay',{method:'POST'}); await load(); } finally { btn.disabled=false; btn.textContent='重新回放场景'; }
}
load();
setInterval(load, 3000);
</script>
</body>
</html>`;
}

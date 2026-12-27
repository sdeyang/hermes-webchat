const chat = document.getElementById('chat');
// Stick-to-bottom: only auto-scroll while the reader is already near the
// bottom. Measured BEFORE each append (scroll events are async, so an
// event-tracked flag would lag behind programmatic scrolls).
function atBottom(){ return chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 140; }
const input = document.getElementById('input');
const statusEl = document.getElementById('status');
const statusbar = document.getElementById('statusbar');
const keyEl = document.getElementById('apikey');
const slist = document.getElementById('slist');
const attrow = document.getElementById('attrow');
const logoutBtn = document.getElementById('logout');
const autoCompactEl = document.getElementById('autocompact');
const notifyDoneEl = document.getElementById('notifyDone');
const compactBtn = document.getElementById('compactBtn');
let authenticated = false;
// Migration: older builds stored the real Hermes API key in localStorage. This
// gateway no longer needs it, so delete it proactively on first load.
localStorage.removeItem('hermes_key');
let currentAgent = localStorage.getItem('hermes_active_agent') || 'default';
const agentSelect = document.getElementById('agentSelect');
let agentCatalog = [];
const agentSessionKey = agent => agent === 'default' ? 'hermes_active_session' : 'hermes_active_session_' + agent;
const cacheScope = sid => currentAgent === 'default' ? sid : currentAgent + ':' + sid;
let currentSid = localStorage.getItem(agentSessionKey(currentAgent)) || '';
// Slug tabs (opened at https://…/<slug>, e.g. via Ctrl+click in a new tab):
// the URL — not the shared localStorage pointer — pins this tab's session, so
// tabs stay independent. True once the tab is on a slug URL (started there or
// re-pointed by syncSlugUrl). The top-50 sidebar list, message cache warm-up
// and tail poll still run in every tab, so all tabs share fresh data.
let _slugMode = /^\/([a-z0-9]{6,16})$/.test(location.pathname);
let viewEpoch = 0;
let activeJob = null;
let recoveryBusy = false;
let submitting=false;
let attachments = [];   // {name, size, isImage, dataUrl, path}
let aborter = null;
let streaming = false;

// ---- thinking intensity (reasoning effort) ----
const reasoningEl = document.getElementById('reasoning');
const savedEffort = localStorage.getItem('hermes_reasoning_effort') || '';
if ([...reasoningEl.options].some(o => o.value === savedEffort)) reasoningEl.value = savedEffort;
const EFFORT_NAMES = { '': '默认(xhigh)', low: '低', medium: '中', xhigh: '极高', none: '关闭' };
function updateEffortBadge(){
  const v = reasoningEl.value || '';
  const badge = document.getElementById('effortBadge');
  if (badge) badge.textContent = v === '' ? '' : EFFORT_NAMES[v];
  const gear = document.getElementById('settingsToggle');
  if (gear) gear.title = '设置 · 思考强度：' + EFFORT_NAMES[v];
}
reasoningEl.onchange = () => { localStorage.setItem('hermes_reasoning_effort', reasoningEl.value); updateEffortBadge(); };
updateEffortBadge();
function currentEffort(){ return reasoningEl.value || ''; }

// ---- model selection ----
// The gateway /v1/models only exposes the virtual aggregate id ("hermes-agent"),
// so the real provider catalog comes from /api/model/options (proxied by
// serve.py as /local/models). Selecting a model sends model+provider+
// require_model_lock on the chat request: the gateway persists the choice on
// the session row (browser_model_lock) and later turns reuse it automatically
// (the persisted lock is read back even when the body carries no model).
const modelSelEl = document.getElementById('modelSel');
const modelRefreshEl = document.getElementById('modelRefresh');
// model-default-20261206: "设为默认" writes the picked model into the gateway's
// GLOBAL default (serve.py POST /local/model-default -> hermes config set).
// The dropdown itself stays session-scoped; this button is the only path that
// touches model.default, and it is enabled only with an explicit selection.
const modelSetDefaultEl = document.getElementById('modelSetDefault');
const modelBadgeEl = document.getElementById('modelBadge');
let modelCatalog = { model:'', provider:'', providers:[] };
let _modelChoiceLocked = false;   // user picked a model this page visit: never auto-echo over it
const _modelNameByProvider = new Map();   // provider slug -> Set(model ids)
const _storedModel = new Map();           // sid -> model id stored on the session row

function currentModelChoice(){
  const v = modelSelEl ? (modelSelEl.value || '') : '';
  if (!v) return null;
  const [provider, ...rest] = v.split('::');
  return { provider, model: rest.join('::') };
}
function updateModelBadge(){
  if (!modelBadgeEl) return;
  const c = currentModelChoice();
  modelBadgeEl.textContent = c ? (c.model.length > 18 ? c.model.slice(0,17)+'…' : c.model) : '';
  // "设为默认" is only meaningful with an explicit dropdown selection.
  if (modelSetDefaultEl && !modelSetDefaultEl._busy) modelSetDefaultEl.disabled = !(c && c.model);
  const gear = document.getElementById('settingsToggle');
  if (gear){
    let t = '设置 · 思考强度：' + EFFORT_NAMES[currentEffort()];
    if (c) t += ' · 模型：' + c.model;
    gear.title = t;
  }
}
function rebuildModelSelect(){
  if (!modelSelEl) return;
  modelSelEl.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = modelCatalog.model ? ('默认（' + modelCatalog.model + '）') : '默认';
  modelSelEl.appendChild(def);
  for (const p of modelCatalog.providers || []){
    const slug = p.slug || '';
    if (!slug || !(p.models || []).length) continue;
    _modelNameByProvider.set(slug, new Set(p.models));
    const grp = document.createElement('optgroup');
    grp.label = p.name || slug;
    for (const m of p.models){
      const o = document.createElement('option');
      o.value = slug + '::' + m;
      o.textContent = m;
      grp.appendChild(o);
    }
    modelSelEl.appendChild(grp);
  }
  updateModelBadge();
}
async function loadModels({refresh=false, silent=true}={}){
  if (!modelSelEl) return false;
  try{
    // agent-scoped: the model catalog belongs to the selected Agent's gateway
    const qs = new URLSearchParams({agent: currentAgent});
    if (refresh) qs.set('refresh', '1');
    const d = await api('/local/models?' + qs.toString());
    if (d && Array.isArray(d.providers)) modelCatalog = d;
    rebuildModelSelect();
    return true;
  }catch(e){
    if (!silent) addNote('模型列表加载失败：' + e.message);
    return false;
  }
}
// Echo the model stored on the session row (sessions.model) into the dropdown.
// The stored model was already persisted by an earlier require_model_lock turn,
// so we only DISPLAY it here — sending it again would rewrite the lock every
// turn. Never overrides a choice the user made during this page visit.
function echoSessionModel(sid){
  if (!modelSelEl || !sid) return;
  const stored = _storedModel.get(sid) || '';
  if (!stored) return;
  if (_modelChoiceLocked) return;
  if (stored === (modelCatalog.model || '')) { modelSelEl.value = ''; updateModelBadge(); return; }
  let val = '';
  for (const [slug, names] of _modelNameByProvider){
    if (names.has(stored)){ val = slug + '::' + stored; break; }
  }
  if (val && [...modelSelEl.options].some(o => o.value === val)){
    modelSelEl.value = val;
    updateModelBadge();
  }
}
function setModelBadgeForRun(runtime){
  // run.completed carries the effective runtime: keep the badge truthful even
  // when the gateway fell back to a different model than requested.
  const r = runtime || {};
  if (r.model && modelBadgeEl) modelBadgeEl.textContent = r.model.length > 18 ? r.model.slice(0,17)+'…' : r.model;
}
// ---- context-window auto-follow (plan B) ----
// The gateway session API exposes no context_window, so the ctx ring denominator
// was a hardcoded default. Ask the gateway (/local/ctx-max) to probe the model's
// own OpenAI-compatible endpoint for its real window and remember it per
// 'provider::model'. Silently no-ops when the probe fails (endpoint down, no
// api_url/key_env) — the meter then keeps the default denominator.
const _ctxMaxInFlight = new Set();
function effectiveModelChoice(){
  // Same resolution the page uses when sending: the dropdown pick if the user
  // chose one, else the session's stored model, else the gateway default.
  const c = currentModelChoice();
  if (c && c.model) return c;
  const stored = currentSid ? (_storedModel.get(currentSid) || '') : '';
  if (stored) return { provider:'', model: stored };
  return (modelCatalog && modelCatalog.model) ? { provider:'', model: modelCatalog.model } : null;
}
function ctxMaxKeyFor(provider, model){
  if (!model) return '';
  if (!provider){
    // session-stored / default model: resolve the provider from the catalog map
    for (const [slug, names] of _modelNameByProvider){ if (names.has(model)){ provider = slug; break; } }
  }
  // provider may still be unknown (model not in any dropdown group): the key is
  // just the model id; the backend resolves the provider from its own catalog.
  return provider ? (provider + '::' + model) : model;
}
async function refreshCtxMaxFor(provider, model, {force=false}={}){
  const key = ctxMaxKeyFor(provider, model);
  if (!key) return;
  // ctxmax-ttl-20261212: only a FRESH entry short-circuits; a stale one falls
  // through to re-probe (the old value keeps painting until the probe lands).
  if (!force && ctxMaxFresh(CTX_MODEL_MAX[key])) { _ctxMaxKey = key; return; }
  if (_ctxMaxInFlight.has(key)) return;
  _ctxMaxInFlight.add(key);
  try{
    const qs = new URLSearchParams({agent: currentAgent, provider, model});
    const d = await api('/local/ctx-max?' + qs.toString());
    const n = d && Number(d.context_length);
    if (n > 0){
      const realKey = (d.provider && d.provider !== provider) ? (d.provider + '::' + model) : key;
      CTX_MODEL_MAX[realKey] = {v:n, t:Date.now()}; saveCtxModelMax();
      // Adopt only when this probe's model IS the effective one (a background
      // probe for the default model must not override a user's pick).
      const cur = effectiveModelChoice();
      const curKey = cur ? ctxMaxKeyFor(cur.provider, cur.model) : '';
      if (curKey === key){ _ctxMaxKey = realKey; renderCtx(); }
    }
  }catch(e){ /* probe unavailable: keep the default denominator */ }
  finally{ _ctxMaxInFlight.delete(key); }
}
// Adopt the per-model window for the currently effective model (and refresh the
// ring). Called after the model is known: session open, user pick, run start.
function syncCtxMaxToModel(){
  const c = effectiveModelChoice();
  if (!c) return;
  const key = ctxMaxKeyFor(c.provider, c.model);
  if (key && ctxMaxVal(CTX_MODEL_MAX[key]) > 0){
    if (_ctxMaxKey !== key){ _ctxMaxKey = key; renderCtx(); }
    // ctxmax-ttl-20261212: fresh → done; stale → fall through and re-probe
    // (the stale value already painted above keeps the ring honest meanwhile).
    if (ctxMaxFresh(CTX_MODEL_MAX[key])) return;
  }
  refreshCtxMaxFor(c.provider, c.model);
}
if (modelSelEl){
  modelSelEl.onchange = () => {
    _modelChoiceLocked = true; updateModelBadge();
    const c = currentModelChoice();
    if (c && c.model){ _ctxMaxKey = ctxMaxKeyFor(c.provider, c.model); refreshCtxMaxFor(c.provider, c.model, {force:true}); }
  };
}
if (modelRefreshEl){
  modelRefreshEl.onclick = async () => {
    modelRefreshEl.disabled = true; modelRefreshEl.textContent = '…';
    await loadModels({refresh:true, silent:false});
    modelRefreshEl.disabled = false; modelRefreshEl.textContent = '⟳';
    if (currentSid) echoSessionModel(currentSid);
  };
}
// model-default-20261206: write the picked model as the gateway's GLOBAL
// default. Confirmation carries old→new so the blast radius is visible before
// the write. Sessions with their own model lock are unaffected by this change.
if (modelSetDefaultEl){
  modelSetDefaultEl.onclick = async () => {
    const c = currentModelChoice();
    if (!c || !c.model) return;
    const cur = modelCatalog.model || '(未知)';
    if (c.model === cur && !confirm('「' + c.model + '」已是当前默认，仍要写入一次（并重新探测上下文窗口）吗？')) return;
    if (!confirm('把 Hermes 全局默认模型从「' + cur + '」改为「' + c.model + '」？\n写入 config.yaml，对所有平台的后续对话立即生效（已锁定模型的会话不受影响）。')) return;
    modelSetDefaultEl._busy = true; modelSetDefaultEl.disabled = true; modelSetDefaultEl.textContent = '设置中…';
    try{
      const d = await api('/local/model-default', {method:'POST',
        body: JSON.stringify({model: c.model, provider: c.provider || '', agent: currentAgent})});
      let note = '✓ 默认模型：' + (d.previous && d.previous.model ? d.previous.model + ' → ' : '') + d.model;
      if (d.context_length) note += ' · 窗口 ' + d.context_length;
      for (const t of (d.notes || [])) note += ' · ' + t;
      addNote(note);
      await loadModels({refresh:true});
      if (currentSid) echoSessionModel(currentSid);
    }catch(e){ addNote('✗ 设置默认模型失败：' + e.message); }
    finally{ modelSetDefaultEl._busy = false; modelSetDefaultEl.textContent = '设为默认'; updateModelBadge(); }
  };
}

// ---- real-time context usage meter ----
// The backend's last_input_tokens / last_output_tokens are authoritative when
// available. During streaming we add a lightweight local token estimate so the
// meter moves immediately instead of jumping only at run.completed.
const CTX_MAX_DEFAULT = Number(localStorage.getItem('hermes_ctx_max') || 262144);
// Per-model context-window overrides fetched from the gateway's /local/ctx-max
// probe (which asks the model's own OpenAI-compatible endpoint). Keyed by
// 'provider::model'; survives reloads so the ring denominator is right on the
// very first paint after a restart.
// ctxmax-ttl-20261212: entries are {v: tokens, t: probe-time-ms} and expire
// after CTX_MAX_TTL — the engine's --max-context can change between runs, and
// a never-expiring cache pinned the ring to a stale window (1M shown after a
// 524288 relaunch). TTL is deliberately > the gateway's 10-min probe cache so
// an expired re-probe always reads the engine fresh. Legacy plain-number
// entries migrate to t:0 (stale) so the first sync re-probes them; stale
// entries keep painting their old value while the re-probe is in flight.
const CTX_MAX_TTL = 15 * 60 * 1000;
const CTX_MODEL_MAX = (()=>{ try{
  const o=JSON.parse(localStorage.getItem('hermes_ctx_model_max')||'{}');
  if (!o || typeof o!=='object' || Array.isArray(o)) return {};
  for (const k of Object.keys(o)){
    const e=o[k];
    if (typeof e==='number') o[k]={v:e, t:0};                      // legacy → stale, re-probe
    else if (!e || typeof e!=='object' || !(e.v>0)) delete o[k];   // garbage → drop
    else if (typeof e.t!=='number') e.t=0;
  }
  return o;
}catch(e){ return {}; } })();
let _ctxMaxKey = '';   // 'provider::model' the current override belongs to
function saveCtxModelMax(){ try{ localStorage.setItem('hermes_ctx_model_max', JSON.stringify(CTX_MODEL_MAX)); }catch(e){} }
function ctxMaxFresh(e){ return !!(e && e.v>0 && (Date.now()-(e.t||0)) < CTX_MAX_TTL); }
function ctxMaxVal(e){ return (e && typeof e==='object') ? e.v : (typeof e==='number' ? e : 0); }
const ctxMeter = document.getElementById('ctxmeter');
const ctxRingFg = document.getElementById('ctxringfg');
const CTX_RING_C = 75.4; // 2π·r, r=12 — must match stroke-dasharray in the SVG
function setCtxRing(pct, stroke){
  const clamped = Math.min(100, Math.max(0, pct));
  ctxRingFg.style.strokeDashoffset = (CTX_RING_C * (1 - clamped/100)).toFixed(2);
  ctxRingFg.style.stroke = stroke;
}
const ctxTok = document.getElementById('ctxtok');
const ctxMax = document.getElementById('ctxmax');
const ctxState = {
  promptTokens: null,       // prompt tokens of the current/last model call
  outputTokens: 0,          // output tokens of this turn (exact or estimated)
  maxTokens: CTX_MAX_DEFAULT,
  exactPrompt: false,
  exactOutput: false,
  directTotal: null,
  backendPromptMarker: null,
  cumPromptBase: null,      // ctxfix-20261227: cumulative prompt total seen last
  cumCallsBase: null,       // ctxfix-20261227: api_call_count seen with it
};
// ctxfix-20261227: fallback for the system-prompt overhead when no backend
// usage has been observed yet. The real prompt always carries the full
// system prompt (measured ~22.5k tokens on this gateway); the old 512 base
// made a fresh session paint ≈776. This is only an estimate (≈ prefix) —
// the cumulative-delta logic in applyUsage replaces it with the exact last
// prompt size as soon as the backend counters move.
const CTX_SYSTEM_EST = 22000;
let ctxPollTimer = null;
let ctxPollBusy = false;
let ctxSaveTimer = null;
let autoCompactTimer = null;
let compactionInProgress = false;

function num(v){ if (v == null || v === '') return null; const n=Number(v); return Number.isFinite(n) && n >= 0 ? n : null; }
function firstNum(obj, keys){
  for (const k of keys) { const n=num(obj && obj[k]); if (n != null) return n; }
  return null;
}
function fmtTok(n){
  n = Math.max(0, Math.round(Number(n)||0));
  if (n >= 1000000) return (n/1000000).toFixed(n >= 10000000 ? 0 : 1) + 'm';
  if (n >= 1000) return (n/1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(n);
}
// Fast UI estimate, intentionally not presented as exact. Works reasonably for
// mixed Chinese/English without shipping a multi-megabyte tokenizer vocabulary.
function estimateTokenWeight(text){
  text = String(text ?? '');
  if (!text) return 0;
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g)||[]).length;
  const ascii = (text.match(/[\x00-\x7f]/g)||[]).length;
  const other = Math.max(0, text.length - cjk - ascii);
  return cjk * 1.05 + ascii / 3.8 + other / 2.0;
}
function estimateTokens(text){ const w=estimateTokenWeight(text); return w ? Math.max(1,Math.ceil(w)) : 0; }
let ctxOutputEstimateWeight=0;
function contextUsed(){
  if (ctxState.directTotal != null) return ctxState.directTotal;
  if (ctxState.promptTokens == null) return null;
  return Math.max(0, ctxState.promptTokens + (ctxState.outputTokens||0));
}
function effectiveCtxMax(){
  const v = ctxMaxVal(_ctxMaxKey ? CTX_MODEL_MAX[_ctxMaxKey] : null);   // ctxmax-ttl-20261212: {v,t} or legacy number
  return (v > 0) ? v : CTX_MAX_DEFAULT;
}
function saveCtxState(){
  if (!currentSid) return;
  const payload = {
    v: 2, // ctxfix-20261227: pre-fix caches held 512-base estimates (e.g. ≈776)
    promptTokens:ctxState.promptTokens, outputTokens:ctxState.outputTokens,
    maxTokens:ctxState.maxTokens, exactPrompt:ctxState.exactPrompt,
    exactOutput:ctxState.exactOutput, directTotal:ctxState.directTotal, ctxMaxKey:_ctxMaxKey
  };
  localStorage.setItem('hermes_ctx_state_' + cacheScope(currentSid), JSON.stringify(payload));
  // backward compatibility with the old one-number cache
  const used=contextUsed(); if (used != null) localStorage.setItem('hermes_ctx_' + cacheScope(currentSid), String(Math.round(used)));
}
function scheduleCtxSave(){
  if (ctxSaveTimer) return;
  ctxSaveTimer=setTimeout(()=>{ctxSaveTimer=null;saveCtxState();},500);
}
window.addEventListener('pagehide', saveCtxState);
function restoreCtxState(sid){
  try {
    const raw=localStorage.getItem('hermes_ctx_state_' + cacheScope(sid));
    if (raw) {
      const v=JSON.parse(raw);
      if (v.v !== 2) return false; // ctxfix-20261227: drop stale pre-fix estimates
      ctxState.promptTokens=num(v.promptTokens); ctxState.outputTokens=num(v.outputTokens)||0;
      let _m=num(v.maxTokens); if(_m===240000)_m=null; // migrate away the old 240k default
      ctxState.maxTokens=_m||effectiveCtxMax(); ctxState.exactPrompt=!!v.exactPrompt;
      ctxState.exactOutput=!!v.exactOutput; ctxState.directTotal=num(v.directTotal);
      _ctxMaxKey = (typeof v.ctxMaxKey==='string' && v.ctxMaxKey) ? v.ctxMaxKey : '';
      ctxState.backendPromptMarker=ctxState.exactPrompt ? ctxState.promptTokens : null;
      ctxState.cumPromptBase=null; ctxState.cumCallsBase=null; // re-baseline from next poll
      renderCtx(); return true;
    }
  } catch(e){}
  const old=num(localStorage.getItem('hermes_ctx_' + cacheScope(sid)));
  if (old != null) {
    ctxState.promptTokens=old; ctxState.outputTokens=0; ctxState.maxTokens=effectiveCtxMax();
    ctxState.exactPrompt=false; ctxState.exactOutput=false; ctxState.directTotal=null;
    renderCtx(); return true;
  }
  return false;
}
function resetCtx(){
  ctxState.promptTokens=null; ctxState.outputTokens=0; ctxState.maxTokens=effectiveCtxMax();
  ctxState.exactPrompt=false; ctxState.exactOutput=false; ctxState.directTotal=null;
  ctxState.backendPromptMarker=null; ctxState.cumPromptBase=null; ctxState.cumCallsBase=null; renderCtx();
}
function renderCtx(){
  const used=contextUsed();
  if (used == null) {
    compactBtn.style.display='none';
    if (ctxState.outputTokens > 0) {
      ctxMeter.style.display='flex'; ctxMeter.classList.add('estimate'); ctxMeter.classList.remove('danger');
      setCtxRing(0,'var(--ok)'); ctxTok.textContent='…';
      ctxMax.textContent=fmtTok(Math.max(1, effectiveCtxMax()));
      ctxMeter.title='上下文统计中… · 本轮输出 ≈' + fmtTok(ctxState.outputTokens);
    } else { ctxMeter.style.display='none'; setCtxRing(0,'var(--ok)'); compactBtn.style.display='none'; }
    return;
  }
  const max=Math.max(1, effectiveCtxMax());
  const pctRaw=used/max*100, pct=Math.min(100, Math.max(0, pctRaw));
  ctxMeter.style.display='flex';
  const exactTotal = ctxState.directTotal != null || (ctxState.exactPrompt && ctxState.exactOutput);
  ctxMeter.classList.toggle('estimate', !exactTotal);
  ctxMeter.classList.toggle('danger', pctRaw >= 90);
  setCtxRing(pct, pctRaw < 65 ? 'var(--ok)' : (pctRaw < 85 ? 'var(--warn)' : '#f14c4c'));
  const prefix=exactTotal ? '' : '≈';
  const tokTxt = prefix + fmtTok(used);
  ctxTok.textContent = tokTxt;
  ctxTok.classList.toggle('tiny', tokTxt.length > 4);
  ctxMax.textContent=fmtTok(max);
  const bits=[];
  if (ctxState.promptTokens != null) bits.push('输入 ' + (ctxState.exactPrompt?'':'≈') + fmtTok(ctxState.promptTokens));
  if (ctxState.outputTokens > 0) bits.push('本轮输出 ' + (ctxState.exactOutput?'':'≈') + fmtTok(ctxState.outputTokens));
  if (pctRaw >= 90) bits.push('建议压缩上下文');
  else if (pctRaw >= 80) bits.push('接近上下文上限');
  ctxMeter.title='上下文 ' + prefix + fmtTok(used) + '/' + fmtTok(max) + ' · ' + Math.round(pctRaw) + '%' + (bits.length ? '（' + bits.join(' · ') + '）' : '');
  compactBtn.style.display = pctRaw >= 72 ? 'inline-block' : 'none';
  compactBtn.disabled = streaming || compactionInProgress;
  const autoCompactHasBackendBase = ctxState.directTotal != null || ctxState.exactPrompt;
  if (autoCompactEl.checked && autoCompactHasBackendBase && pctRaw >= AUTO_COMPACT_THRESHOLD && !streaming && !compactionInProgress) {
    if (!autoCompactTimer) autoCompactTimer=setTimeout(()=>{autoCompactTimer=null; maybeAutoCompact();},1200);
  } else if (autoCompactTimer) { clearTimeout(autoCompactTimer); autoCompactTimer=null; }
  scheduleCtxSave();
}
function hideCtx(){ ctxMeter.style.display='none'; setCtxRing(0,'var(--ok)'); compactBtn.style.display='none'; }
function applyUsage(src, {allowSamePrompt=true}={}){
  src=src||{};
  const max=firstNum(src,['context_window','context_window_tokens','max_context_tokens','context_length','model_context_window']);
  const direct=firstNum(src,['context_tokens','context_used_tokens','current_context_tokens']);
  const prompt=firstNum(src,['last_input_tokens','current_input_tokens','last_prompt_tokens','prompt_tokens_last','context_input_tokens']);
  const out=firstNum(src,['last_output_tokens','current_output_tokens','last_completion_tokens','completion_tokens_last']);
  if (max) ctxState.maxTokens=max;
  // Backend's last_input_tokens = the model's REAL current prompt size = exact context
  // occupancy (core patch: session-chat usage now carries it). Prefer it over a prompt
  // estimate so the meter shows an exact number, not ≈.
  if (prompt != null) ctxState.directTotal=prompt;
  else if (direct != null) ctxState.directTotal=direct;
  if (prompt != null && (allowSamePrompt || ctxState.backendPromptMarker == null || prompt !== ctxState.backendPromptMarker)) {
    ctxState.promptTokens=prompt; ctxState.exactPrompt=true; ctxState.backendPromptMarker=prompt;
  }
  // ctxfix-20261227: the live backend never sends last_input_tokens — session
  // detail only carries CUMULATIVE input_tokens + cache_read/write_tokens +
  // api_call_count. The delta between two samples is the prompt size of the
  // call(s) since the last sample: exact when exactly one call landed,
  // an average (marked ≈) when a tool loop landed several. This is what
  // replaces the old 512-base estimate that painted ≈776.
  if (prompt == null && num(src && src.input_tokens) != null && ('cache_read_tokens' in src || 'cache_write_tokens' in src)) {
    // cache_* presence marks a session-detail sample; run.completed's bare
    // {input_tokens, output_tokens} lacks them and must not feed the delta.
    const cumTotal = num(src.input_tokens) + (num(src.cache_read_tokens) || 0) + (num(src.cache_write_tokens) || 0);
    const calls = num(src.api_call_count);
    if (ctxState.cumPromptBase == null) {
      ctxState.cumPromptBase = cumTotal; ctxState.cumCallsBase = calls;
      if (calls === 1) { ctxState.promptTokens = cumTotal; ctxState.exactPrompt = true; ctxState.directTotal = cumTotal; }
    } else if (cumTotal > ctxState.cumPromptBase) {
      const delta = cumTotal - ctxState.cumPromptBase;
      const dCalls = (calls != null && ctxState.cumCallsBase != null) ? calls - ctxState.cumCallsBase : 1;
      if (dCalls === 1) {
        ctxState.promptTokens = delta; ctxState.exactPrompt = true; ctxState.directTotal = delta;
      } else if (dCalls > 1) {
        ctxState.promptTokens = Math.round(delta / dCalls); ctxState.exactPrompt = false;
        ctxState.directTotal = null; // average estimate, not an exact last prompt
      }
      ctxState.cumPromptBase = cumTotal; if (calls != null) ctxState.cumCallsBase = calls;
    }
  }
  if (out != null) { ctxState.outputTokens=out; ctxState.exactOutput=true; }
  renderCtx();
  return {max,direct,prompt,out};
}
async function refreshContextUsage({silent=true,duringStream=false}={}){
  if (!currentSid || ctxPollBusy) return;
  ctxPollBusy=true;
  try {
    const sid=currentSid, agent=currentAgent;
    const d=await api('/api/sessions/' + sid);
    if (sid !== currentSid || agent !== currentAgent) return;
    const s=d.session||d.data||d||{};
    // During a run, ignore an unchanged prompt count: many backends keep the
    // previous turn's last_input_tokens until the new model request is registered.
    applyUsage(s,{allowSamePrompt:!duringStream});
  } catch(e) { if(!silent) addNote('上下文统计刷新失败: '+e.message); }
  finally { ctxPollBusy=false; }
}
function startCtxPolling(){
  stopCtxPolling();
  refreshContextUsage({silent:true,duringStream:true});
  // The local gateway injects usage.updated SSE events. This slow poll is only a fallback
  // for older gateways/backends that do not expose usage while streaming.
  ctxPollTimer=setInterval(()=>refreshContextUsage({silent:true,duringStream:true}),6000);
}
function stopCtxPolling(){ if(ctxPollTimer){clearInterval(ctxPollTimer);ctxPollTimer=null;} }
function beginEstimatedTurn(userText, imageCount=0){
  const prev=contextUsed();
  // If we know the previous context, the next prompt is approximately previous
  // context + this user turn + a little chat-format overhead. Image token cost
  // is model-dependent, so use a conservative placeholder and keep the ≈ badge.
  // Base = previous known context, or a conservative system-prompt overhead when
  // the baseline is unknown (new session / no cached estimate). Keeps the meter
  // at an ≈ value instead of stuck on "上下文统计中…" forever.
  const base = prev != null ? prev : CTX_SYSTEM_EST; // ctxfix-20261227: was 512
  ctxState.promptTokens=Math.round(base + estimateTokens(userText) + imageCount*1024 + 16);
  ctxState.exactPrompt=false;
  ctxState.outputTokens=0; ctxState.exactOutput=false; ctxState.directTotal=null; ctxOutputEstimateWeight=0;
  renderCtx();
}
function addEstimatedOutput(delta){
  ctxOutputEstimateWeight += estimateTokenWeight(delta);
  ctxState.outputTokens=Math.ceil(ctxOutputEstimateWeight);
  ctxState.exactOutput=false;
  renderCtx();
}
function seedOutputEstimate(text){
  if (!text || ctxState.exactOutput || ctxState.outputTokens > 0) return;
  ctxOutputEstimateWeight=estimateTokenWeight(text);
  ctxState.outputTokens=Math.ceil(ctxOutputEstimateWeight);
  ctxState.exactOutput=false;
  renderCtx();
}

const AUTO_COMPACT_THRESHOLD = 88;
// Persisted guard: auto-compaction used to re-arm on every page load and after
// every failure, spamming COMPACT_PROMPT into the same session. Record attempts
// in localStorage; a session is auto-compacted at most once per 6h.
const autoCompactGuardKey='hermes_auto_compact_guard';
function loadCompactGuard(){try{const m=JSON.parse(localStorage.getItem(autoCompactGuardKey)||'{}');const cutoff=Date.now()-6*3600*1000;for(const[k,v]of Object.entries(m)){if(!(typeof v==='number'&&v>cutoff))delete m[k];}return m;}catch(e){return{};}}
function markCompactAttempt(sid){const m=loadCompactGuard();m[sid]=Date.now();try{localStorage.setItem(autoCompactGuardKey,JSON.stringify(m));}catch(e){}}
const savedAutoCompact=localStorage.getItem('hermes_auto_compact');
autoCompactEl.checked = savedAutoCompact == null ? true : savedAutoCompact === '1';
autoCompactEl.onchange = () => localStorage.setItem('hermes_auto_compact', autoCompactEl.checked ? '1' : '0');

// ---- desktop notification on completion (2026-12-05) ----
// When this tab is in the background and a reply finishes, pop a desktop
// Notification (in addition to the existing title flash). Permission is
// requested inside the checkbox's change handler (a user gesture).
const NOTIFY_DONE_KEY='hermes_notify_done';
const savedNotifyDone=localStorage.getItem(NOTIFY_DONE_KEY);
notifyDoneEl.checked = savedNotifyDone === '1';   // default OFF until granted
notifyDoneEl.onchange = async () => {
  if(!notifyDoneEl.checked){ localStorage.setItem(NOTIFY_DONE_KEY,'0'); return; }
  if(!('Notification' in window)){ toast('该浏览器不支持桌面通知'); notifyDoneEl.checked=false; return; }
  if(Notification.permission!=='granted'){
    let p='denied';
    try{ p=await Notification.requestPermission(); }catch(e){}
    if(p!=='granted'){ toast('通知权限未授予，已取消勾选'); notifyDoneEl.checked=false; localStorage.setItem(NOTIFY_DONE_KEY,'0'); return; }
  }
  localStorage.setItem(NOTIFY_DONE_KEY,'1');
  toast('已开启回复完成桌面通知');
};
function notifyEnabled(){ return notifyDoneEl.checked && ('Notification' in window) && Notification.permission==='granted'; }
function sessionTitleFor(sid){
  const s=_lastSessionItems.find(x=>x.id===sid);
  return (s&&s.title)||'';
}
function notifyDone(label,body){
  if(!notifyEnabled() || !document.hidden) return;   // visible tab: the page itself is the reminder
  try{
    const n=new Notification(label,{ body:body||'', tag:'hermes-run-done' });
    n.onclick=()=>{ try{ window.focus(); }catch(e){} try{ n.close(); }catch(e){} };
    setTimeout(()=>{ try{ n.close(); }catch(e){} }, 12000);
  }catch(e){}
}

async function authStatus(){
  try {
    const r=await fetch('/auth/status',{cache:'no-store'});
    const d=await r.json();
    authenticated=!!d.authenticated;
  } catch(e) { authenticated=false; }
  logoutBtn.style.display=authenticated?'inline-block':'none';
  document.getElementById('savekey').style.display=authenticated?'none':'inline-block';
  keyEl.style.display=authenticated?'none':'block';
  if (authenticated) keyEl.value='';
  return authenticated;
}
async function login(){
  const accessKey=keyEl.value;
  if(!accessKey){ setStatus('⚠ 请输入访问口令'); return false; }
  const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:accessKey})});
  let d={}; try{d=await r.json();}catch(e){}
  if(!r.ok){ setStatus('⚠ 登录失败'); throw new Error(d.error||('HTTP '+r.status)); }
  keyEl.value=''; authenticated=true;
  await authStatus();
  document.getElementById('keyrow').classList.remove('open');
  setStatus('已安全登录');
  return true;
}
document.getElementById('savekey').onclick = () => login().then(ok=>{if(ok)initApp();}).catch(e=>addNote('登录失败: '+e.message));
logoutBtn.onclick = async () => {
  try{await fetch('/auth/logout',{method:'POST'});}catch(e){}
  stopSessionListPoll(); stopTailPoll(); clearMessageCache();   // no cached transcripts for a logged-out tab
  clearHistorySessions();   // 历史对话 is a per-visit concept; re-login starts clean
  detachStream(); ++viewEpoch; authenticated=false; currentSid=''; chat.innerHTML=''; slist.innerHTML=''; hideCtx();showWelcome(true);
  await authStatus(); document.getElementById('keyrow').classList.add('open'); setStatus('已退出');
};

function setStatus(t){ statusEl.textContent = t; }
function esc(s){ return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
// copyfix-20261122: navigator.clipboard exists only in secure contexts (https/localhost).
// Over LAN http it is undefined, so fall back to a hidden textarea + execCommand('copy').
function copyText(t){
  if(navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t);
  return new Promise((res,rej)=>{ try{
    const ta=document.createElement('textarea'); ta.value=t; ta.readOnly=true;
    ta.style.cssText='position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok=document.execCommand('copy'); ta.remove();
    ok?res():rej(new Error('execCommand copy failed'));
  }catch(e){ rej(e); } });
}
function safeUrl(raw){
  try { const u=new URL(raw, location.href); return ['http:','https:','blob:'].includes(u.protocol) ? u.href : (raw.startsWith('data:image/') || raw.startsWith('data:audio/') || raw.startsWith('data:video/') ? raw : ''); } catch(e){return '';}
}
function mediaTag(url, label=''){
  const u=safeUrl(url); if(!u)return esc(label||url);
  const clean=esc(u).replace(/"/g,'&quot;');
  const ext=u.split(/[?#]/)[0].toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/.test(ext)||u.startsWith('data:image/')) return '<a href="'+clean+'" target="_blank" rel="noopener"><img class="media-image" loading="lazy" src="'+clean+'" alt="'+esc(label)+'"></a>';
  if (/\.(mp4|webm|ogv|mov|m4v)$/.test(ext)||u.startsWith('data:video/')) return '<video class="media-video" controls playsinline preload="metadata" src="'+clean+'"></video>';
  if (/\.(mp3|wav|ogg|m4a|aac|flac|opus|weba)$/.test(ext)||u.startsWith('data:audio/')) return '<div class="audio-player"><span>🎵 '+esc(label||'音频')+'</span><audio controls preload="none" src="'+clean+'"></audio></div>';
  return '<a href="'+clean+'" target="_blank" rel="noopener noreferrer">'+esc(label||url)+'</a>';
}
function renderMathSpans(text, blocks, hold, streaming){
  if (typeof katex === 'undefined') return text; // vendor/katex missing -> plain text fallback
  const renderTex = (tex, display) => { try { return hold(katex.renderToString(tex, {displayMode:display, throwOnError:false, output:'html', strict:'ignore'})); } catch(e){ return null; } };
  // $$...$$ display math: accept a closed block, or an OPEN-ENDED one while
  // streaming ($$ with no closer yet) so the formula renders live instead of
  // flashing raw source on every delta. A match that ran to end-of-string
  // without consuming a closing $$ is the open-ended case.
  text = text.replace(/(\n?)\$\$([\s\S]*?)(?:\$\$(?!\$)|$)/g, (m, pre, tex) => {
    if (!tex.trim()) return m;
    if (!m.endsWith('$$') && !streaming) return m;
    const h = renderTex(tex.trim(), true);
    return h === null ? m : (pre||'') + h;
  });
  // $...$ inline math: no space/newline/$ right after opening $, no space
  // right before closing $, closing $ not followed by a digit, at most one
  // (non-blank) line break inside. Guards keep "$5 和 $10" as literal
  // currency. (?<!\\) honors \$ as an escaped $, which also protects
  // $$..$$ leftovers if the display pass skipped them.
  text = text.replace(/(?<!\\)\$(?![ \n$])((?:[^$\\\n]|\\\$|\\[^$\n]|\n(?![ \t]*\n))*?)(?<![ \n])\$(?!\d)/g, (m, tex, off, str) => {
    if (!tex.trim() || tex.indexOf('://') !== -1) return m;
    // A $..$ pair sitting inside a bare URL token (http://x?a$1$b) is not math:
    // bail when the text between the last whitespace and the opening $ has ://
    const pre = str.slice(Math.max(0, off - 300), off);
    const ws = Math.max(pre.lastIndexOf(' '), pre.lastIndexOf('\n'), pre.lastIndexOf('\t'));
    if (pre.slice(ws + 1).indexOf('://') !== -1) return m;
    const h = renderTex(tex, false);
    return h === null ? m : h;
  });
  return text;
}
function md(text, opts){
  text=String(text??'').replace(/\r\n/g,'\n');
  const blocks=[]; const hold=html=>{const id=blocks.length;blocks.push(html);return 'ZZBLOCK'+id+'ZZ';};
  text=text.replace(/```([^\n`]*)\n([\s\S]*?)(?:```|$)/g,(_,lang,code)=>{
    // ui-polish-20261117b: emit class="language-x" so vendored highlight.js can
    // color the block; unknown/absent lang stays plain (no hljs guess mode, which
    // mangles Chinese prose blocks).
    const l=String(lang||'').trim().toLowerCase().replace(/[^a-z0-9+#._-]/g,'');
    const cls=(l && typeof hljs!=='undefined' && hljs.getLanguage(l))?' class="language-'+l+'"':'';
    return hold('<div class="code-head"><span>'+esc((lang||'').trim()||'代码')+'</span><button class="copy-code" type="button">复制</button></div><pre><code'+cls+'>'+esc(code)+'</code></pre>');
  });
  // Stash inline code before math so `$x$` inside `code` stays literal.
  text=text.replace(/`([^`\n]+)`/g,(_,code)=>hold('<code>'+esc(code)+'</code>'));
  text=renderMathSpans(text, blocks, hold, !!(opts&&opts.streaming));
  text=text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g,(_,alt,url)=>hold(mediaTag(url,alt)));
  text=text.replace(/\[([^\]]+)\]\(([^)]+)\)/g,(_,label,url)=>hold(mediaTag(url,label)));
  text=text.replace(/(^|\s)(https?:\/\/[^\s<>"']+)/g,(_,prefix,url)=>prefix+hold(mediaTag(url)));
  text=esc(text);
  text=text.replace(/`([^`\n]+)`/g,'<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>');
  text=text.replace(/~~([^~\n]+)~~/g,'<del>$1</del>');
  text=text.replace(/^### (.+)$/gm,'<strong class="md-h md-h3">$1</strong>')
           .replace(/^## (.+)$/gm,'<strong class="md-h md-h2">$1</strong>')
           .replace(/^# (.+)$/gm,'<strong class="md-h md-h1">$1</strong>');
  text=text.replace(/^&gt; (.+)$/gm,'<blockquote>$1</blockquote>');
  // ui-polish-20261117: GFM pipe tables -> <table>. Line-based: header row +
  // |---| separator (+ optional : alignment) + body rows. Runs after esc(), so
  // cell content is already safe; code/links are ZZBLOCK placeholders here.
  {
    const lines=text.split('\n');
    const isDelim=l=>/\|/.test(l)&&/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(l);
    const cutRow=r=>r.replace(/^\s*\|/,'').replace(/\s*\|\s*$/,'').split('|');
    for(let i=0;i+1<lines.length;i++){
      if(!lines[i].includes('|')||!isDelim(lines[i+1]))continue;
      let j=i+2;
      while(j<lines.length&&lines[j].includes('|')&&lines[j].trim())j++;
      const head=cutRow(lines[i]);
      const align=cutRow(lines[i+1]).map(c=>{const t=c.trim();return t.startsWith(':')&&t.endsWith(':')?'center':t.endsWith(':')?'right':t.startsWith(':')?'left':'';});
      const cellAttr=k=>align[k]?' style="text-align:'+align[k]+'"':'';
      let h='<div class="md-tablewrap"><table class="md-table"><thead><tr>'+
        head.map((c,k)=>'<th'+cellAttr(k)+'>'+c.trim()+'</th>').join('')+'</tr></thead><tbody>';
      for(let r=i+2;r<j;r++){const cells=cutRow(lines[r]);h+='<tr>'+head.map((_,k)=>'<td'+cellAttr(k)+'>'+((cells[k]||'').trim())+'</td>').join('')+'</tr>';}
      h+='</tbody></table></div>';
      lines.splice(i,j-i,h);
    }
    text=lines.join('\n');
  }
  text=text.replace(/^([-*_]){3,}[ \t]*$/gm,'<hr class="md-hr">');
  // ui-polish-20261117: consecutive "- "/"* "/"1. " lines become a real
  // <ul>/<ol> (with ☑/☐ for task items) instead of bare text+<br>.
  text=text.replace(/(?:^|\n)((?:(?:[-*]|\d{1,9}\.) )[^\n]*(?:\n(?:(?:[-*]|\d{1,9}\.) )[^\n]*)*)/g,(m,block)=>{
    const ordered=/^\d/.test(block);
    const items=block.split('\n').map(l=>{
      let t=l.replace(/^(?:[-*]|\d{1,9}\.) /,'');
      const cm=t.match(/^\[([ xX])\] /); if(cm){ t=(cm[1].toLowerCase()==='x'?'☑ ':'☐ ')+t.slice(cm[0].length); }
      return '<li>'+t+'</li>';
    }).join('');
    return '\n'+(ordered?'<ol class="md-list">':'<ul class="md-list">')+items+(ordered?'</ol>':'</ul>')+'\n';
  });
  text=text.replace(/\n/g,'<br>');
  return text.replace(/ZZBLOCK(\d+)ZZ/g,(_,i)=>blocks[Number(i)]||'');
}
// ---- local file download buttons ----
// Recognized file extensions we'll turn a path into a download button for.
const FILE_EXT = 'apk|aab|ipa|xap|jar|exe|msi|dmg|deb|rpm|appimage|bin|iso|img|whl|exe|zip|tar|gz|tgz|rar|7z|bz2|xz|png|jpe?g|gif|webp|bmp|svg|ico|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|opus|pdf|docx?|xlsx?|pptx?|txt|md|csv|tsv|json|jsonl|py|js|ts|sh|html?|css|log|db|sqlite|ipynb|xml|ya?ml|toml|c|cpp|hpp|h|go|rs|swift|kt|java|lock';
function extractFilePaths(text){
  // A colon normally ends a URL (https://host/path) and must not start a path
  // match — but a label colon (MEDIA:/home/…) legitimately precedes one. Allow
  // a match to start after a colon only when that colon is NOT part of "://"
  // (otherwise "MEDIA:/home/x.tar.gz" truncates to the last /-delimited part).
  const re = new RegExp('(?:(?<![\\w:/])|(?<=:)(?!\\/\\/))((?:~|/)[\\w.+\\-~/\\u4e00-\\u9fff]*\\.(?:' + FILE_EXT + '))(?![\\w/])', 'gi');
  const seen = new Set(), out = [];
  let m;
  while ((m = re.exec(text))) {
    const p = m[1];
    if (p.indexOf('://') !== -1) continue;   // skip URLs
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}
function fmtSize(n){
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024*1024) return (n/1024).toFixed(1) + ' KB';
  if (n < 1024*1024*1024) return (n/1024/1024).toFixed(1) + ' MB';
  return (n/1024/1024/1024).toFixed(1) + ' GB';
}
// Turn recognized local file paths in an HTML fragment (already md-rendered)
// into download buttons. Uses unique placeholders (like md() does) so one path
// that is a substring of another (e.g. /a/data.json inside /a/data.jsonl) is
// replaced cleanly. Longest-first so the longer path is tokenized before the
// shorter one is searched.
function applyFileButtons(html, text){
  const paths = extractFilePaths(String(text ?? ''));
  if (!paths.length) return html;
  paths.sort((a, b) => b.length - a.length);
  const blocks = [];
  const hold = h => { const id = blocks.length; blocks.push(h); return 'ZZF' + id + 'ZZ'; };
  for (const p of paths) {
    const ep = esc(p);
    if (!html.includes(ep)) continue;
    const btn = '<a class="file-dl" href="file?path=' + encodeURIComponent(p) + '" data-path="' + ep.replace(/"/g, '&quot;') + '"><span class="ic">📦</span><span class="fn">' + ep + '</span><span class="fsz"></span></a>';
    html = html.split(ep).join(hold(btn));
  }
  return html.replace(/ZZF(\d+)ZZ/g, (_, i) => blocks[Number(i)] || '');
}
function bindFileDl(a){
  const fsz = a.querySelector('.fsz');
  a.onclick = async (e) => {
    e.preventDefault();
    const path = a.dataset.path;
    try {
      const ticket = await api('/file-ticket',{method:'POST',body:JSON.stringify({path})});
      const url = new URL(ticket.url, location.href).href;
      // Android DownloadManager cannot read the browser's HttpOnly cookie, so it
      // receives the short-lived signed URL returned by the local gateway.
      if (/HermesWebChatAndroid|;\s*wv\)/.test(navigator.userAgent)) {
        window.location.href = url;
        return;
      }
      const r = await fetch(url,{credentials:'same-origin'});
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const obj = URL.createObjectURL(blob);
      const tmp = document.createElement('a');
      tmp.href = obj; tmp.download = ticket.filename || path.split('/').pop() || 'download';
      document.body.appendChild(tmp); tmp.click(); tmp.remove();
      setTimeout(() => URL.revokeObjectURL(obj), 5000);
      if (fsz) fsz.textContent = fmtSize(blob.size);
      a.classList.add('ok'); a.classList.remove('err');
    } catch (err) {
      if (fsz) fsz.textContent = '失败' + (err && err.message ? ' ' + err.message : '');
      a.classList.add('err'); a.classList.remove('ok');
    }
  };
}
// A path mentioned in a reply may live on ANOTHER machine (e.g. a VPS log
// path). Before showing a download button, batch-probe /local/file-check;
// paths that are not real local files render as plain dim text instead.
const _fileCheckCache = new Map();
function demoteFileDl(a){
  const span = document.createElement('span');
  span.className = 'file-na';
  span.textContent = a.dataset.path;
  span.title = '本机不存在该文件（可能是其他机器上的路径）';
  a.replaceWith(span);
}
async function bindFileButtons(root){
  const btns = Array.from(root.querySelectorAll('.file-dl'));
  if (!btns.length) return;
  const unknown = [];
  for (const a of btns) {
    const p = a.dataset.path;
    if (_fileCheckCache.has(p)) { if (_fileCheckCache.get(p) === false) demoteFileDl(a); continue; }
    if (!unknown.includes(p)) unknown.push(p);
  }
  if (unknown.length) {
    let exists = {};
    try { const d = await api('/local/file-check',{method:'POST',body:JSON.stringify({paths:unknown})}); exists = d.exists || {}; }
    catch (e) { /* probe unavailable: keep buttons; click still fails gracefully */ }
    for (const p of unknown) _fileCheckCache.set(p, exists[p] === true);
  }
  for (const a of btns) {
    if (!a.isConnected) continue;
    if (_fileCheckCache.get(a.dataset.path) === false) demoteFileDl(a);
    else bindFileDl(a);
  }
}

function bindRendered(root){
  root.querySelectorAll('.copy-code').forEach(b=>b.onclick=()=>{const code=b.parentElement.nextElementSibling?.textContent||'';copyText(code).then(()=>{b.textContent='已复制';setTimeout(()=>b.textContent='复制',1200)},()=>{b.textContent='复制失败';setTimeout(()=>b.textContent='复制',1200)});});
  // ui-polish-20261117b: syntax highlight only explicit language-tagged blocks
  // (highlight.js vendored; guard for load failure / old cache pages).
  if(typeof hljs!=='undefined') root.querySelectorAll('pre code[class*="language-"]').forEach(el=>{ try{hljs.highlightElement(el);}catch(e){} });
  bindFileButtons(root);
}
function renderBody(el,text,opts){ el.innerHTML=applyFileButtons(md(text,opts),text); bindRendered(el); }
function safeMarkdownCut(text,from){
  // Commit completed paragraphs only while outside a fenced code block. The
  // committed prefix is never parsed again; only the small live tail changes.
  let inFence=false, cut=from, off=0;
  const lines=String(text||'').split('\n');
  for(let i=0;i<lines.length;i++){
    const line=lines[i], end=off+line.length+(i<lines.length-1?1:0);
    if(/^\s*```/.test(line)) inFence=!inFence;
    if(!inFence && line.trim()==='' && end>from) cut=end;
    off=end;
  }
  return cut;
}
function makeStreamRenderer(body){
  body.innerHTML='';
  const stable=document.createElement('div'), tail=document.createElement('div');
  stable.className='stream-stable'; tail.className='stream-tail'; body.append(stable,tail);
  let committed=0, raf=0, pendingText='';
  function appendChunk(text){
    if(!text)return;
    const chunk=document.createElement('div'); chunk.className='stream-stable';
    renderBody(chunk,text); stable.appendChild(chunk);
  }
  return {
    // ui-polish-20261117b: rAF coalescing — at 60 tok/s this was re-parsing the
    // live tail 60x/s (md()+KaTeX scan each time); cap it at one paint/frame.
    update(text,force=false){
      if(force){ doUpdate(text,true); return; }
      pendingText=text;
      if(!raf) raf=requestAnimationFrame(()=>{ raf=0; doUpdate(pendingText,false); });
    }
  };
  function doUpdate(all,force){
    const stick=atBottom();
    let cut=force?all.length:safeMarkdownCut(all,committed);
    if(cut<committed) cut=committed;
    if(cut>committed){ appendChunk(all.slice(committed,cut)); committed=cut; }
    const rest=all.slice(committed);
    if(force && rest){ appendChunk(rest); committed=all.length; tail.innerHTML=''; }
    else renderBody(tail,rest,{streaming:true});
    if(stick) chat.scrollTop=chat.scrollHeight;
  }
}
function fmtTime(ts){
  if(!ts) return '';
  const d = new Date(ts*1000);
  return d.toLocaleDateString('zh-CN',{month:'short',day:'numeric'}) + ' ' + d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
}
// ui-polish-20261117c: relative time for sidebar rows — "刚刚/5 分钟前/今天 14:32"
function fmtAgo(ts){
  if(!ts) return '';
  const d=new Date(ts*1000), now=new Date();
  const diff=(now-d)/1000;
  if(diff<60) return '刚刚';
  if(diff<3600) return Math.floor(diff/60)+' 分钟前';
  const sameDay=d.toDateString()===now.toDateString();
  const hm=d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  if(sameDay) return '今天 '+hm;
  const y=new Date(now.getTime()-86400000);
  if(d.toDateString()===y.toDateString()) return '昨天 '+hm;
  return fmtTime(ts);
}

async function api(path, opts={}){
  const h = Object.assign({}, opts.headers||{});
  if (opts.body && !h['Content-Type']) h['Content-Type'] = 'application/json';
  if (path.startsWith('/api/')) path += (path.includes('?') ? '&' : '?') + 'agent=' + encodeURIComponent(currentAgent);
  const r = await fetch(path, Object.assign({}, opts, {headers:h, signal: opts.signal, credentials:'same-origin'}));
  const ct = r.headers.get('content-type')||'';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (r.status===401) { authenticated=false; await authStatus(); document.getElementById('keyrow').classList.add('open'); setStatus('⚠ 登录已失效'); }
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + JSON.stringify(data).slice(0,200));
  return data;
}
async function localSessionState(sid){
  const d=await api('/local/session-state?sid='+encodeURIComponent(sid)+'&agent='+encodeURIComponent(currentAgent));
  return d.state||{};
}
async function saveLocalSessionState(sid,state){
  return api('/local/session-state',{method:'POST',body:JSON.stringify({sid,state,agent:currentAgent})});
}

function buildMsgEl(who, html, tools, extraHtml, ts){
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.innerHTML = '<div class="who">' + (who === 'user' ? '你' : 'Hermes')
    + (ts ? ' <span class="mtime">' + fmtTime(ts) + '</span>' : '') + '</div>';
  const body = document.createElement('div');
  body.className = 'body';
  body.innerHTML = html;
  d.appendChild(body);
  if (tools && tools.length) {
    const t = document.createElement('div');
    t.className = 'tools';
    t.innerHTML = tools.map(n => '<span class="t">🔧 ' + esc(n) + '</span>').join('');
    d.appendChild(t);
  }
  if (extraHtml) d.insertAdjacentHTML('beforeend', extraHtml);
  attachMsgActions(d, body, who);   // ui-polish-20261117: copy / edit-resend
  return { d, body };
}
function addMsg(who, html, tools, extraHtml, ts){
  const { d, body } = buildMsgEl(who, html, tools, extraHtml, ts);
  chat.appendChild(d);
  if (atBottom()) chat.scrollTop = chat.scrollHeight;
  return body;
}
function showWelcome(locked=false){
  chat.innerHTML='';
  const el=document.createElement('section');el.className='welcome';
  const mark=document.createElement('div');mark.className='welcome-mark';mark.textContent='✦';
  const title=document.createElement('h2');title.textContent=locked?'欢迎使用 Hermes':'开始与 '+agentName(currentAgent)+' 协作';
  const detail=document.createElement('p');detail.textContent=locked?'请先使用网关访问口令登录，再选择 Agent 和会话。':'你的开发、运维、文件分析与工具任务，都可以从这里开始。';
  el.append(mark,title,detail);
  if(!locked){
    const prompts=document.createElement('div');prompts.className='welcome-prompts';
    for(const value of ['检查系统运行状态','分析项目结构','协助定位错误']){
      const btn=document.createElement('button');btn.type='button';btn.textContent=value;
      btn.onclick=()=>{input.value=value;resizeComposer();input.focus();};
      prompts.appendChild(btn);
    }
    el.appendChild(prompts);
  }
  chat.appendChild(el);
}
function addNote(text){
  const d = document.createElement('div');
  d.className = 'toolnote';
  const stick = atBottom();
  d.textContent = text;
  chat.appendChild(d);
  if (stick) chat.scrollTop = chat.scrollHeight;
  return d;
}

// ---- ui-polish-20261117: toast ----
let _toastEl=null,_toastT=0;
function toast(msg){
  if(!_toastEl){_toastEl=document.createElement('div');_toastEl.className='toast';_toastEl.setAttribute('role','status');document.body.appendChild(_toastEl);}
  _toastEl.textContent=msg;_toastEl.hidden=false;
  clearTimeout(_toastT);_toastT=setTimeout(()=>{_toastEl.hidden=true;},1800);
}

// ---- ui-polish-20261117: per-message actions (copy / edit-resend) ----
let editingMsgEl=null;
function clearEditResend(){
  if(editingMsgEl){editingMsgEl.classList.remove('editing');editingMsgEl=null;}
  document.getElementById('editHint').hidden=true;
}
function startEditResend(d, body){
  if(streaming||compactionInProgress||submitting){toast('生成中，不能编辑重发');return;}
  const text=(body.innerText||'').trim();
  if(!text)return;
  if(editingMsgEl&&editingMsgEl!==d)editingMsgEl.classList.remove('editing');
  editingMsgEl=d; d.classList.add('editing');
  input.value=text; resizeComposer(); input.focus();
  document.getElementById('editHint').hidden=false;
}
document.getElementById('editCancel').onclick=clearEditResend;
function attachMsgActions(d, body, who){
  const bar=document.createElement('div'); bar.className='msg-actions'; bar.setAttribute('aria-hidden','true');
  const cp=document.createElement('button'); cp.className='ma'; cp.type='button'; cp.textContent='⧉'; cp.title='复制文本';
  cp.onclick=()=>{const t=(body.innerText||'').trim();if(!t)return;
    copyText(t).then(()=>toast('已复制消息'),()=>toast('复制失败（浏览器限制）'));};
  bar.appendChild(cp);
  if(who==='user'){
    const ed=document.createElement('button'); ed.className='ma'; ed.type='button'; ed.textContent='✎'; ed.title='编辑重发（原消息保留）';
    ed.onclick=()=>startEditResend(d,body);
    bar.appendChild(ed);
  }else{
    // ui-polish-20261117b: regenerate = re-send the last user message before
    // this bubble (history preserved; the old answer stays in the transcript).
    const rg=document.createElement('button'); rg.className='ma'; rg.type='button'; rg.textContent='↻'; rg.title='重新生成（重发上一条我的消息）';
    rg.onclick=()=>{
      if(streaming||compactionInProgress){toast('正在运行，先停止再重新生成');return;}
      let el=d.previousElementSibling, text='';
      while(el){
        if(el.classList&&el.classList.contains('user')){ text=(el.querySelector('.body')?.innerText||'').trim(); break; }
        el=el.previousElementSibling;
      }
      if(!text){toast('找不到可重发的消息');return;}
      if(input.value.trim()){
        if(!(window.__replaceDraftArmed && Date.now()-window.__replaceDraftArmed<3000)){
          window.__replaceDraftArmed=Date.now();
          toast('输入框有草稿 — 再点一次 ↻ 将覆盖草稿');
          return;
        }
      }
      input.value=text; resizeComposer(); send();
    };
    bar.appendChild(rg);
  }
  d.appendChild(bar);
}

// ---- ui-polish-20261117: back-to-bottom pill ----
const scrollBtn=document.getElementById('scrollBottom');
function updateScrollBtn(){ scrollBtn.hidden=atBottom(); }
chat.addEventListener('scroll',updateScrollBtn,{passive:true});
// content can grow while the scrollTop stays put (streaming above the fold) —
// re-check on DOM changes too, not just scroll events
new MutationObserver(updateScrollBtn).observe(chat,{childList:true,subtree:true,characterData:true});
scrollBtn.onclick=()=>{chat.scrollTo({top:chat.scrollHeight,behavior:'smooth'});};

// ---- ui-polish-20261117d: send queue (Enter while a run is in flight) ----
// Items live per session; flushed one-at-a-time when that session's run ends.
// Attachments ride along because they're already uploaded to the gateway
// (path exists) — no compression anywhere in this path.
// ui-polish-20261117f: the whole queue is mirrored to IndexedDB (QUEUE_STORE,
// one record per agent) so a refresh or a closed tab no longer evaporates
// queued messages; image dataUrls are original bytes, stored as-is.
const _sendQueue = [];   // {sid, text, atts}
const QUEUE_MAX = 10;
let _queueHydrated = false;
function queuePersist(){
  if (_idbBroken) return;
  idbReq(QUEUE_STORE, 'readwrite', st => {
    try {
      const mine = _sendQueue.filter(q => q.agent === currentAgent);
      if (mine.length) st.put({ agent: currentAgent, items: mine });
      else st.delete(currentAgent);
      return null;
    } catch(e){ return null; }
  }).catch(() => {});
}
async function queueHydrate(){
  if (_queueHydrated || _idbBroken) return;
  _queueHydrated = true;
  try {
    const rec = await idbReq(QUEUE_STORE, 'readonly', st => st.get(currentAgent));
    if (!rec || !Array.isArray(rec.items) || !rec.items.length) return;
    // drop items whose session vanished while the tab was closed
    let live = null;
    try { const d = await api('/api/sessions?limit=100'); live = new Set(((d.data||[]).map(s=>s.id))); } catch(e){}
    const items = rec.items.filter(q => q && q.sid && (!live || live.has(q.sid)));
    if (items.length) {
      _sendQueue.push(...items);
      renderQueueStrip();
      toast('已恢复 ' + items.length + ' 条排队消息');
    }
    if (items.length !== rec.items.length) queuePersist();
  } catch(e){ /* queue simply stays empty */ }
}
function enqueueSend(text){
  if(_sendQueue.filter(q=>q.sid===currentSid).length >= QUEUE_MAX){
    toast('排队已满（'+QUEUE_MAX+' 条）'); return;
  }
  if(!text && !attachments.length) return;
  _sendQueue.push({agent:currentAgent, sid:currentSid, text, atts:attachments.slice()});
  input.value=''; resizeComposer();
  attachments.forEach(a=>{if(a.previewUrl)URL.revokeObjectURL(a.previewUrl);});
  attachments=[]; renderAttachments();
  if(currentSid){try{localStorage.removeItem(draftKey(currentSid));}catch(e){}}
  renderQueueStrip();
  queuePersist();
  toast('已排队 · 本轮结束自动发送');
}
function renderQueueStrip(){
  const strip=document.getElementById('queueStrip');
  const mine=_sendQueue.map((q,i)=>({q,i})).filter(x=>x.q.sid===currentSid);
  if(!mine.length){ strip.hidden=true; strip.innerHTML=''; return; }
  strip.hidden=false; strip.innerHTML='';
  for(const {q,i} of mine){
    const row=document.createElement('div'); row.className='qi';
    const preview=(q.text||'').slice(0,60)||(q.atts.length?'（附件）':'');
    row.innerHTML='<span>⏳</span><span class="t">'+esc(preview)+'</span>';
    const x=document.createElement('span'); x.className='x'; x.textContent='✕'; x.title='移出队列';
    x.onclick=()=>{ _sendQueue.splice(i,1); renderQueueStrip(); queuePersist(); };
    row.appendChild(x); strip.appendChild(row);
  }
}
function flushQueue(){
  // called when a run for the CURRENT session just ended (or the session was
  // found idle by the tail poll / on open); send() re-guards
  // streaming/submitting itself, so a racing resume just re-queues once.
  const idx=_sendQueue.findIndex(q=>q.sid===currentSid);
  if(idx<0) return;
  // never stomp a draft the user is typing right now — retry on the next idle tick
  if(input.value.trim() || attachments.length) return;
  const [item]=_sendQueue.splice(idx,1);
  renderQueueStrip();
  queuePersist();
  input.value=item.text||''; resizeComposer();
  attachments=item.atts||[]; renderAttachments();
  // force=true: flushQueue already verified no run is active for this session.
  // Without it, send() called from attachStream's finally sees the OUTER send's
  // submitting flag still true and silently re-queues — the item then only
  // flushes via the tail poll, which is blocked in hidden tabs (background tab /
  // mobile screen off) => queued messages never sent.
  send(true).catch(()=>{});
}
function queueHasFor(sid){ return _sendQueue.some(q=>q.sid===sid); }

// ---- ui-polish-20261117d: in-session message search ----
const msgSearchBar=document.getElementById('msgSearchBar');
const msgSearchInput=document.getElementById('msgSearchInput');
const msgSearchCount=document.getElementById('msgSearchCount');
function setMsgSearchVisible(show){
  msgSearchBar.hidden=!show;
  if(show){ msgSearchInput.focus(); msgSearchInput.select(); }
  else { msgSearchInput.value=''; clearMsgFilter(); }
}
function clearMsgFilter(){
  chat.querySelectorAll('.msg').forEach(el=>{ el.style.display=''; el.querySelectorAll('mark.ms-hit').forEach(m=>m.replaceWith(m.textContent)); });
  chat.querySelectorAll('.day-sep').forEach(el=>el.style.display='');
  msgSearchCount.textContent='';
}
function applyMsgFilter(){
  const q=msgSearchInput.value.trim().toLowerCase();
  if(!q){ clearMsgFilter(); return; }
  let hits=0, first=null;
  chat.querySelectorAll('.msg').forEach(el=>{
    const ok=(el.innerText||'').toLowerCase().includes(q);
    el.style.display=ok?'':'none';
    if(ok){ hits++; if(!first) first=el; }
  });
  // hide day separators that now sit above a hidden run? keep them — simpler,
  // and they still label the visible groups.
  msgSearchCount.textContent=hits?hits+' 条':'无结果';
  if(first) first.scrollIntoView({block:'center'});
}
document.getElementById('msgSearchBtn').onclick=()=>setMsgSearchVisible(msgSearchBar.hidden);
document.getElementById('msgSearchClose').onclick=()=>setMsgSearchVisible(false);
msgSearchInput.addEventListener('input',applyMsgFilter);
msgSearchInput.addEventListener('keydown',e=>{
  if(e.key==='Escape'){ e.preventDefault(); setMsgSearchVisible(false); }
  if(e.key==='Enter'){ e.preventDefault();
    const vis=Array.from(chat.querySelectorAll('.msg')).filter(el=>el.style.display!=='none');
    if(!vis.length) return;
    const cur=vis.findIndex(el=>el.classList.contains('ms-focus'));
    vis.forEach(el=>el.classList.remove('ms-focus'));
    const next=vis[(cur+1)%vis.length]||vis[0];
    next.classList.add('ms-focus'); next.scrollIntoView({block:'center'});
  }
});

// ---- ui-polish-20261117e: dark/light theme toggle --------------------------
// boot.js already applied the saved (or system) theme pre-paint; this only
// handles flipping it and keeping the vendored highlight.js palette in sync.
function applyHljsTheme(){
  const light=document.documentElement.dataset.theme==='light';
  const d=document.getElementById('hljsDarkCss'), l=document.getElementById('hljsLightCss');
  if(d) d.media = light ? 'not all' : 'all';
  if(l) l.media = light ? 'all' : 'not all';
}
function setTheme(t){
  document.documentElement.dataset.theme=t;
  try{ localStorage.setItem('hermes_theme',t); }catch(e){}
  applyHljsTheme();
}
document.getElementById('themeToggle').onclick = () => {
  const cur=document.documentElement.dataset.theme==='light'?'light':'dark';
  const next=cur==='light'?'dark':'light';
  setTheme(next);
  toast(next==='light'?'浅色主题':'深色主题');
};
applyHljsTheme();

// ---- ui-polish-20261117b: export current session as Markdown (Obsidian 友好) ----
document.getElementById('exportChat').onclick = async () => {
  if(!currentSid){ toast('没有打开的会话'); return; }
  const btn=document.getElementById('exportChat'); btn.disabled=true;
  try{
    // pull the FULL transcript straight from the API (not the IndexedDB page,
    // which caps at 500 rows): page forward with order=oldest until exhausted.
    let rows=[], off=0;
    for(;;){
      const d=await api('/api/sessions/'+encodeURIComponent(currentSid)+'/messages?order=oldest&offset='+off+'&limit=500');
      const page=d.data||[]; rows=rows.concat(page);
      if(page.length<500)break; off+=page.length;
      if(rows.length>=5000)break;   // safety cap
    }
    const meta=await api('/api/sessions/'+encodeURIComponent(currentSid)).catch(()=>({session:{}}));
    const s=meta.session||{};
    const title=s.title||s.preview||currentSid;
    // ui-polish-20261117d: embed images as base64 data URIs — originals, byte for
    // byte (user rule: never compress images). Skipped for non-images and >8MB.
    const imgIds=[];
    for(const m of rows){
      const raw=typeof m.content==='string'?m.content:(Array.isArray(m.content)?m.content.map(x=>x.type==='text'?x.text:'').join('\n'):'');
      for(const id of attachmentIds(raw)) if(!imgIds.includes(id)) imgIds.push(id);
    }
    const attMap=imgIds.length?await fetchAttachmentMap(imgIds).catch(()=>({})):{};
    const imgCache={};
    async function embedImg(id){
      const a=attMap[id]; if(!a||!String(a.mime||'').startsWith('image/')) return null;
      if((a.size||0)>8*1024*1024) return '![图片过大未嵌入: '+a.filename+']';
      if(imgCache[id]) return imgCache[id];
      try{
        const resp=await fetch(a.media_url||('/media/'+encodeURIComponent(id)),{credentials:'same-origin'});
        if(!resp.ok) return null;
        const buf=await resp.arrayBuffer();
        let b64=''; const bytes=new Uint8Array(buf);
        for(let i=0;i<bytes.length;i+=0x8000) b64+=String.fromCharCode.apply(null,bytes.subarray(i,i+0x8000));
        imgCache[id]='![图片]('+'data:'+a.mime+';base64,'+btoa(b64)+')';
        return imgCache[id];
      }catch(e){ return null; }
    }
    let out='# '+title+'\n\n> Hermes 会话导出 · '+new Date().toLocaleString('zh-CN')
      +' · 模型 '+(s.model||'?')+' · '+rows.length+' 条\n\n';
    let lastDay='';
    const dayKey=ts=>{ if(!ts)return ''; const d=new Date(ts*1000); return d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate(); };
    for(const m of rows){
      const dk=dayKey(m.timestamp);
      if(dk&&dk!==lastDay){ lastDay=dk; out+='\n---\n\n## '+new Date(m.timestamp*1000).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric'})+'\n\n'; }
      const raw=typeof m.content==='string'?m.content:(Array.isArray(m.content)?m.content.map(x=>x.type==='text'?x.text:'[附件]').join('\n'):'');
      const t=m.timestamp?new Date(m.timestamp*1000).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):'';
      if(m.role==='user'){
        let body=raw.trim();
        for(const id of attachmentIds(raw)){
          const emb=await embedImg(id);
          const repl=emb||('[图片附件: '+(attMap[id]?.filename||id)+']');
          body=body.replace(new RegExp('\\[hermes-attachment:'+id+'\\]\\n?\\[[^\\]]*\\][^\\n]*','g'),repl);
        }
        out+='**🧑 用户**'+(t?' `'+t+'`':'')+'\n\n'+body+'\n\n';
      }
      else if(m.role==='assistant'){
        const tools=(m.tool_calls||[]).map(x=>x.function?x.function.name:'?');
        out+='**🤖 Hermes**'+(t?' `'+t+'`':'')+'\n\n'+(raw.trim()||'*(仅工具调用)*')+'\n\n';
        if(tools.length) out+='<details><summary>🔧 工具调用 '+tools.length+' 次</summary>\n\n'+tools.map(n=>'- '+n).join('\n')+'\n\n</details>\n\n';
      }
    }
    const fname=(title.replace(/[\\/:*?"<>|]/g,'_').slice(0,60)||'hermes-session')+'.md';
    const blob=new Blob([out],{type:'text/markdown;charset=utf-8'});
    const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=fname;
    a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),5000);
    toast('已导出 '+fname);
  }catch(e){ addNote('导出失败：'+e.message); }
  finally{ btn.disabled=false; }
};

// ---- ui-polish-20261117: image lightbox ----
const lightbox=document.getElementById('lightbox');
const lightboxImg=lightbox.querySelector('img');
chat.addEventListener('click',e=>{
  const img=e.target.closest('img.media-image');
  if(!img||!img.src)return;
  const a=img.closest('a'); if(a)e.preventDefault();   // don't also open a new tab
  lightboxImg.src=img.currentSrc||img.src;
  lightboxImg.alt=img.alt||'';
  lightbox.hidden=false;
});
function closeLightbox(){ if(!lightbox.hidden){lightbox.hidden=true;lightboxImg.removeAttribute('src');} }
lightbox.onclick=closeLightbox;

// ---- ui-polish-20261117: per-session draft (survives switching & reloads) ----
function draftKey(sid){ return 'hermes_draft_'+currentAgent+'_'+sid; }
let _draftT=0;
input.addEventListener('input',()=>{
  clearTimeout(_draftT);
  _draftT=setTimeout(()=>{
    if(!currentSid)return;
    try{ input.value.trim()?localStorage.setItem(draftKey(currentSid),input.value):localStorage.removeItem(draftKey(currentSid)); }catch(e){}
  },300);
});
function swapDraft(oldSid,newSid){
  try{
    if(oldSid&&oldSid!==newSid){const v=input.value.trim();v?localStorage.setItem(draftKey(oldSid),v):localStorage.removeItem(draftKey(oldSid));}
    input.value=(newSid&&localStorage.getItem(draftKey(newSid)))||'';
    resizeComposer();
  }catch(e){}
}

// ---- ui-polish-20261117: background-completion title flash ----
function flashTitle(label){
  if(!document.hidden)return;
  const old=document.title;
  document.title=label+' · '+old;
  setTimeout(()=>{document.title=old;},6000);
}

// ---- tool-call detail blocks (args + results) ----
// History: an assistant row carries tool_calls [{id, call_id, function:{name, arguments}}];
// the matching role='tool' row carries the result under tool_call_id. Render both as one
// collapsible block inside the .msg element (never inside .body — body is re-rendered while
// streaming). Live: tool.started carries tool_name/preview/args; tool.completed/failed close it.
function clipText(s, n){ s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '\n…（截断）' : s; }
function argTextOf(c){
  let a = (c && c.function && c.function.arguments) || '';
  if (a && typeof a !== 'string') { try { a = JSON.stringify(a, null, 1); } catch(e) { a = String(a); } }
  return a;
}
function buildToolCallsBlock(toolCalls, resMap){
  if (!toolCalls || !toolCalls.length) return null;
  const det = document.createElement('details');
  det.className = 'toolcalls';
  const sum = document.createElement('summary');
  sum.textContent = '🔧 工具调用 ' + toolCalls.length + ' 次：' + toolCalls.map(c => (c.function && c.function.name) || '?').join('、');
  det.appendChild(sum);
  for (const c of toolCalls) {
    const item = document.createElement('div'); item.className = 'tc-item';
    const head = document.createElement('div'); head.className = 'tc-head';
    head.textContent = '🔧 ' + ((c.function && c.function.name) || '?');
    item.appendChild(head);
    const args = argTextOf(c);
    if (args) { const pre = document.createElement('pre'); pre.className = 'tc-args'; pre.textContent = clipText(args, 4000); item.appendChild(pre); }
    let res = resMap.get(c.id); if (res == null) res = resMap.get(c.call_id);
    if (res != null && String(res).trim()) {
      const pre = document.createElement('pre'); pre.className = 'tc-res'; pre.textContent = clipText(res, 2500); item.appendChild(pre);
    }
    det.appendChild(item);
  }
  return det;
}
function toolResultMap(rows){
  const m = new Map();
  for (const r of rows) if (r && r.role === 'tool' && r.tool_call_id) m.set(r.tool_call_id, r.content);
  return m;
}
// live per-call entry (appended as the turn runs)
function liveToolItem(j){
  const item = document.createElement('div'); item.className = 'tc-item';
  const head = document.createElement('div'); head.className = 'tc-head';
  head.textContent = '⏳ ' + (j.tool_name || '工具');
  item.appendChild(head);
  let args = j.args; if (args && typeof args !== 'string') { try { args = JSON.stringify(args); } catch(e) { args = String(args); } }
  const body = (args && String(args).length >= String(j.preview || '').length) ? String(args) : String(j.preview || '');
  if (body) { const pre = document.createElement('pre'); pre.className = 'tc-args'; pre.textContent = clipText(body, 4000); item.appendChild(pre); }
  return item;
}

// ---- thinking (reasoning) box ----
function makeThinkBox(msgEl, initialText='', startCollapsed=false){
  const box = document.createElement('div');
  box.className = 'thinkbox' + (startCollapsed ? ' collapsed' : '');
  box.innerHTML = '<div class="th"><span class="arr">▼</span><span class="lab">💭 思考</span></div><div class="tt"></div>';
  const tt = box.querySelector('.tt');
  box.querySelector('.th').onclick = () => box.classList.toggle('collapsed');
  msgEl.insertAdjacentElement('afterbegin', box);
  if (initialText) tt.textContent = initialText;
  return {box, tt};
}

// ---- approval cards (dangerous-command consent on the session stream) ----
// The gateway emits approval.request on the session SSE (payload: run_id, request_id,
// command, description, choices[]). A tap POSTs /local/approval/respond, which proxies
// POST /v1/runs/{run_id}/approval. This stream path has NO approval.settled event, so
// cards self-settle: the tap itself, a 409 (answered elsewhere), or the next tool/
// terminal event (e.g. the user answered via Telegram /approve).
const APPR_LABELS = {once:'允许一次', session:'本会话允许', always:'总是允许', deny:'拒绝'};
function makeApprovalCard(msgEl, j, onSettle){
  const card = document.createElement('div'); card.className = 'apprcard';
  const head = document.createElement('div'); head.className = 'appr-head';
  head.textContent = '⚠️ 需要审批：' + (j.tool_name || '危险命令');
  card.appendChild(head);
  const desc = String(j.description || '');
  if (desc) { const d = document.createElement('div'); d.className = 'appr-desc'; d.textContent = desc; card.appendChild(d); }
  const cmd = String(j.command || '');
  if (cmd) { const pre = document.createElement('pre'); pre.className = 'appr-cmd'; pre.textContent = cmd; card.appendChild(pre); }
  const btns = document.createElement('div'); btns.className = 'appr-btns';
  const state = document.createElement('div'); state.className = 'appr-state';
  const choices = (Array.isArray(j.choices) && j.choices.length) ? j.choices : ['once','deny'];
  let settled = false;
  const settle = (label) => {
    if (settled) return;
    settled = true;
    card.classList.add('appr-settled');
    btns.querySelectorAll('button').forEach(b => { b.disabled = true; });
    state.textContent = label;
    if (onSettle) onSettle();
  };
  for (const c of choices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'appr-btn' + (c === 'deny' ? ' danger' : ' primary');
    b.textContent = APPR_LABELS[c] || c;
    b.onclick = async () => {
      btns.querySelectorAll('button').forEach(x => { x.disabled = true; });
      state.textContent = '提交中…';
      try {
        const r = await fetch('/local/approval/respond', {method:'POST', credentials:'same-origin',
          headers:{'Content-Type':'application/json'},
          body: JSON.stringify({run_id: j.run_id, choice: c, request_id: j.request_id || '', agent: currentAgent})});
        if (r.status === 409) { settle('该审批已过期（可能已在其他端处理）'); return; }
        if (!r.ok) {
          let detail = ''; try { detail = (await r.json()).error || ''; } catch(e){}
          state.textContent = '提交失败：' + (detail || ('HTTP ' + r.status));
          btns.querySelectorAll('button').forEach(x => { x.disabled = false; });
          return;
        }
        settle('已选择：' + (APPR_LABELS[c] || c));
      } catch (e) {
        state.textContent = '提交失败：' + e.message;
        btns.querySelectorAll('button').forEach(x => { x.disabled = false; });
      }
    };
    btns.appendChild(b);
  }
  card.appendChild(btns); card.appendChild(state);
  msgEl.appendChild(card);
  return {card, settle};
}

// Fetch the genuine reasoning for this turn from /messages (the live _thinking SSE
// delta is a content preview due to a server-side bug, so we can't trust it).
// Only fills the box when there is real reasoning content; leaves "思考中…" if the
// model produced none.
async function fillRealReasoning(sid, tt, box){
  try {
    const d = await api('/api/sessions/' + sid + '/messages');
    const rows = (d.data||[]).slice().reverse();
    const last = rows.find(m => m.role === 'assistant');
    const r = last && last.reasoning ? String(last.reasoning) : '';
    if (r && r.trim()) {
      tt.textContent = r;
      // default stays collapsed (user rule 2026-11-19); only scroll if the user is already viewing it expanded
      if (!box || !box.classList.contains('collapsed')) { if (atBottom()) chat.scrollTop = chat.scrollHeight; }
    }
  } catch(e) { /* non-fatal: leave the placeholder */ }
}

// ---- message cache (IndexedDB) → 快速打开对话 ----
// Goal: after login the page pulls the newest 50 sessions' transcripts into
// IndexedDB in the background, so opening a conversation paints instantly from
// cache and only fetches the delta. localStorage (~5MB) cannot hold this
// (top 52 sessions measured 15.5MB raw / 3.6MB gzip on 2026-11-16), hence IDB.
const SIDEBAR_MAX_SESSIONS = 50;
const CACHE_DB = 'hermes_webchat_cache', CACHE_VER = 2, CACHE_STORE = 'msgcache', QUEUE_STORE = 'sendqueue';
const CACHE_PAGE = 500;          // API max page — sessions at/above this are not cache-complete
const CACHE_MAX_ENTRIES = 120;   // LRU cap
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_OVERLAP = 2;         // id-verified delta sync overlap
let _idb = null, _idbBroken = false, _warmSeq = 0, _warmRun = null;

function idbOpen(){
  if (_idb) return Promise.resolve(_idb);
  if (_idbBroken || typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB unavailable'));
  return new Promise((res, rej) => {
    let req;
    try { req = indexedDB.open(CACHE_DB, CACHE_VER); } catch(e){ _idbBroken = true; return rej(e); }
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      // v2: cached pages now mean "the NEWEST page" (order=latest); any v1 entry
      // holds the OLDEST page under the old fetch — drop the store so nothing
      // renders a stale/oldest page under new semantics.
      if (ev.oldVersion < 2 && db.objectStoreNames.contains(CACHE_STORE)) db.deleteObjectStore(CACHE_STORE);
      if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE, { keyPath: 'sid' });
      // ui-polish-20261117f: queued-but-unsent messages survive reloads here
      if (!db.objectStoreNames.contains(QUEUE_STORE)) db.createObjectStore(QUEUE_STORE, { keyPath: 'agent' });
    };
    req.onsuccess = () => { _idb = req.result; res(_idb); };
    req.onerror = () => { _idbBroken = true; rej(req.error || new Error('IndexedDB open failed')); };
    req.onblocked = () => { _idbBroken = true; rej(new Error('IndexedDB blocked')); };
  });
}
function idbReq(store, mode, fn){
  return idbOpen().then(db => new Promise((res, rej) => {
    const tx = db.transaction(store, mode);
    let out;
    try { out = fn(tx.objectStore(store)); } catch(e){ return rej(e); }
    tx.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('IndexedDB transaction aborted'));
  }));
}
const cacheKey = sid => cacheScope(sid);
function cacheGet(sid){
  if (!sid || _idbBroken) return Promise.resolve(null);
  return idbReq(CACHE_STORE, 'readonly', st => st.get(cacheKey(sid)))
    .then(v => (v && Array.isArray(v.rows)) ? v : null)
    .catch(() => null);
}
function cachePut(sid, entry){
  if (!sid || _idbBroken) return Promise.resolve(false);
  return idbReq(CACHE_STORE, 'readwrite', st => st.put(Object.assign({ sid: cacheKey(sid) }, entry)))
    .then(() => true).catch(() => false);
}
function cacheDelete(sid){
  if (!sid || _idbBroken) return Promise.resolve(false);
  return idbReq(CACHE_STORE, 'readwrite', st => st.delete(cacheKey(sid))).then(() => true).catch(() => false);
}
function clearMessageCache(){
  // logout: drop the whole cache DB (not just the store) so a later login on a
  // shared browser starts from a clean slate.
  _warmSeq++; _warmRun = null;
  try { if (_idb) { _idb.close(); _idb = null; } } catch(e){}
  if (typeof indexedDB === 'undefined') return Promise.resolve(false);
  return new Promise(res => {
    let req;
    try { req = indexedDB.deleteDatabase(CACHE_DB); } catch(e){ return res(false); }
    req.onsuccess = req.onerror = req.onblocked = () => res(true);
  });
}
// LRU + TTL sweep, run after each warm pass so the cache stays bounded.
async function cachePrune(){
  if (_idbBroken) return;
  const all = await idbReq(CACHE_STORE, 'readonly', st => st.getAll()).catch(() => []);
  if (!all || !all.length) return;
  all.sort((a, b) => (b.lastRead || 0) - (a.lastRead || 0));
  const doomed = all.slice(CACHE_MAX_ENTRIES)
    .concat(all.filter(x => (x.fetchedAt || 0) < Date.now() - CACHE_TTL_MS));
  const seen = new Set();
  for (const e of doomed) {
    if (seen.has(e.sid) || e.sid === cacheKey(currentSid)) continue;
    seen.add(e.sid);
    await idbReq(CACHE_STORE, 'readwrite', st => st.delete(e.sid)).catch(() => {});
  }
}

// Full or delta fetch of one session's transcript. `base` = existing cache entry.
// Rows carry a globally monotonic id and history is append-only except for
// compaction/rewind, so an id-verified overlap check turns a re-open into a
// two-row request; any mismatch falls back to a full page.
async function fetchSessionRows(sid, base){
  if (base && base.complete && base.rows && base.rows.length >= CACHE_OVERLAP + 1) {
    const off = Math.max(0, base.rows.length - CACHE_OVERLAP);
    const d = await api('/api/sessions/' + encodeURIComponent(sid) + '/messages?order=oldest&offset=' + off + '&limit=' + CACHE_PAGE);
    const rows = d.data || [];
    const more = !!(d.pagination && d.pagination.returned >= CACHE_PAGE);   // gateway pages report {limit,offset,order,returned}
    const tail = base.rows.slice(-CACHE_OVERLAP).map(r => r.id);
    const head = rows.slice(0, CACHE_OVERLAP).map(r => r.id);
    if (rows.length >= CACHE_OVERLAP && head.every((v, i) => v === tail[i])) {
      const extra = rows.slice(CACHE_OVERLAP);
      if (!extra.length) return { rows: base.rows, changed: false, complete: base.complete };
      return { rows: base.rows.concat(extra), changed: true, complete: base.complete && !more };
    }
  }
  // ui-polish-20261117f: full-page fallback pulls the NEWEST page (same semantics
  // as openSession's cold path). The delta branch above only runs for complete
  // (<CACHE_PAGE) caches, where oldest-first and latest-first are the same rows.
  const d = await api('/api/sessions/' + encodeURIComponent(sid) + '/messages?order=latest&limit=' + CACHE_PAGE);
  const rows = d.data || [];
  const more = !!(d.pagination && d.pagination.returned >= CACHE_PAGE);
  return { rows, changed: !(base && base.rows && sameRowIds(base.rows, rows)), complete: !more };
}
function sameRowIds(a, b){
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].id !== b[i].id) return false;
  return true;
}
async function syncSessionCache(sid, force, count){
  if (!sid || _idbBroken) return null;
  const base = force ? null : await cacheGet(sid);
  const r = await fetchSessionRows(sid, base);
  await cachePut(sid, { rows: r.rows, fetchedAt: Date.now(), lastRead: Date.now(), complete: r.complete,
    maxId: (r.rows[r.rows.length-1]||{}).id || 0,
    countAt: (typeof count === 'number' ? count : null) });
  return r;
}
function touchCacheRead(sid){
  // LRU bookkeeping: a manual open marks the entry as most-recently-read even
  // when the warm pass had nothing to re-fetch.
  if (!sid || _idbBroken) return;
  idbReq(CACHE_STORE, 'readwrite', st => { try { const g = st.get(cacheKey(sid)); g.onsuccess = () => { if (g.result) { g.result.lastRead = Date.now(); st.put(g.result); } }; return g; } catch(e){ return null; } }).catch(() => {});
}

// Background warm: after every session-list load, diff the newest 50 against
// the cache and pull only what is missing or stale. One pass at a time,
// sequential (never N parallel transcript pulls), paused while the tab hidden.
function warmMessageCache(items){
  if (_idbBroken || !items || !items.length) return;
  if (_warmRun) return;              // a pass is running; next poll resyncs anything missed
  const wanted = items.slice(0, SIDEBAR_MAX_SESSIONS);
  const seq = ++_warmSeq;
  (async () => {
    _warmRun = true;
    try {
      for (let round = 0; round < 2; round++) {
        let did = 0;
        for (const s of wanted) {
          if (seq !== _warmSeq) return;          // a newer snapshot superseded this pass
          if (document.hidden) return;           // no background traffic for a hidden tab
          const c = await cacheGet(s.id);
          const want = Number(s.message_count || 0);
          if (c && c.complete) {
            // message_count (free, from the already-fetched session list) is the
            // cheap change detector: count matches ⇒ the cached page is current,
            // so idle sessions cost zero transcript traffic per poll. (mc===0
            // with an empty cached page also matches — empty sessions stay quiet.)
            if (c.rows.length === want) continue;
            // count differs (or unknown): give in-flight turns a 15s grace window
            if ((c.fetchedAt || 0) > Date.now() - 15000) continue;
          } else if (c) {
            // big sessions (>=CACHE_PAGE rows, not "complete"): delta sync is
            // impossible, so re-pull the full page only when the count actually
            // grew, and never more than once per ~90s.
            if (c.countAt === want) continue;
            if ((c.fetchedAt || 0) > Date.now() - 90000) continue;
          }
          try { await syncSessionCache(s.id, false, want); did++; } catch(e){ /* session may have been deleted elsewhere */ }
        }
        if (!did) break;                          // nothing to do; second round would repeat it
      }
      cachePrune().catch(() => {});
    } finally { _warmRun = null; }
  })();
}

// ---- 30s list poll: live message_count/last_active diff → incremental warm ----
let _listPollTimer = null;
const LIST_POLL_MS = 30000;
async function pollSessionList(){
  if (!authenticated || _idbBroken || document.hidden) return;
  try {
    const agent = currentAgent;
    const d = await api('/api/sessions');
    if (agent !== currentAgent) return;
    const items = visibleSessions(sortSessions(d.data||[])).slice(0, SIDEBAR_MAX_SESSIONS);
    const histSizeBefore = _historyItems.size;
    const changed = items.length !== _lastSessionItems.length
      || items.some((s,i) => { const o=_lastSessionItems[i]; return !o || o.id!==s.id || (o.message_count||0)!==(s.message_count||0); });
    _lastSessionItems = items;
    // prune AFTER updating the window (inTopWindow reads _lastSessionItems);
    // a session climbing into the top 50 must leave 历史对话
    if (pruneHistoryIntoWindow(items) !== histSizeBefore) {
      renderSessionList(items);
      warmMessageCache(items);
      return;
    }
    if (!searchQuery) renderSessionList(items);
    if (changed) warmMessageCache(items);
  } catch(e){ /* transient network hiccup; next poll retries */ }
}
function startSessionListPoll(){
  if (_listPollTimer) clearInterval(_listPollTimer);
  _listPollTimer = setInterval(() => pollSessionList(), LIST_POLL_MS);
}
function stopSessionListPoll(){ if(_listPollTimer){ clearInterval(_listPollTimer); _listPollTimer = null; } }
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && authenticated && !streaming && !compactionInProgress) { pollSessionList(); pollOpenSessionTail(); }
});

// ---- open-session live tail ----
// Turns that land in the OPEN session from anywhere else (another tab, the
// desktop app, Telegram, cron, direct API calls) have no durable-stream job
// this page subscribed to, and pollSessionList only refreshes the sidebar +
// IndexedDB cache — the open transcript never repainted. This poll closes the
// gap: every TAIL_POLL_MS it checks the open session's message_count, pulls
// the delta, and appends only rows newer than what is on screen. If another
// tab started a gateway job on the same session, join that stream instead.
let _tailTimer = null;
const TAIL_POLL_MS = 10000;
let _tailMc = null;      // last message_count seen for the open session
let _tailMaxId = 0;      // newest row id currently painted in the open view
let _tailBusy = false;
let _tailNotifMc = null;   // message_count already announced via desktop notification
let _tailSuppressUntil = 0; // after a stream this tab painted itself, the DB may
                            // lag the bubbles; don't let the tail re-append them
function dayKeyOf(ts){ if(!ts)return ''; const d=new Date(ts*1000); return d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate(); }
let _lastDayKey = '';    // day divider state of the CURRENT view (tail appends)
function tailBaseline(rows){ _tailMaxId = (rows && rows.length) ? (Number(rows[rows.length-1].id)||0) : 0; _tailMc = null; _tailNotifMc = null; _lastDayKey = ''; }
// After a stream this tab watched ends, reconcile the open view against the
// DB. The streamed bubbles are ephemeral and the run may have kept writing
// rows AFTER this page stopped listening (SSE-EOF "已同步" race, a cut-short
// stream, or a gateway restart mid-turn). The old code re-baselined _tailMaxId
// to the DB max WITHOUT rendering, so any row the view never painted was
// skipped forever — the "回复没上屏" bug. Now: compare, fill the gap, and only
// baseline past rows that are actually on screen.
// ctx: {streamText, terminal, tailMaxAtStart, assistantEl, userEl}
function tailResyncAfterStream(sid, ctx){
  if(!sid) return;
  ctx=ctx||{};
  const epoch=viewEpoch;
  _tailBusy=true;
  _tailSuppressUntil=Date.now()+15000;   // DB writes may still be settling
  const done=(maxId)=>{ if(sid===currentSid&&epoch===viewEpoch){ _tailMaxId=maxId; _tailMc=null; _tailNotifMc=null; } _tailBusy=false; };
  const blind=()=>{   // last resort: old re-baseline; never append blindly
    syncSessionCache(sid,false).then(r=>{
      done(r&&r.rows&&r.rows.length?(Number(r.rows[r.rows.length-1].id)||0):0);
    }).catch(()=>{ if(sid===currentSid&&epoch===viewEpoch){ _tailMc=null; _tailMaxId=Number.MAX_SAFE_INTEGER; } _tailBusy=false; });
  };
  syncSessionCache(sid,false).then(async r=>{
    if(sid!==currentSid||epoch!==viewEpoch){ _tailBusy=false; return; }
    const rows=(r&&r.rows)||[];
    if(!rows.length){ blind(); return; }
    const dbMax=Number(rows[rows.length-1].id)||0;
    let lastA=null;   // newest assistant row with real content = this turn's reply
    for(let i=rows.length-1;i>=0;i--){ const m=rows[i]; if(m.role==='assistant'&&String(m.content||'').trim()){ lastA=m; break; } }
    const lastAId=lastA?(Number(lastA.id)||0):0;
    const norm=s=>String(s||'').replace(/\s+/g,' ').trim();
    const viewLen=norm(ctx.streamText).length, dbLen=lastA?norm(lastA.content).length:0;
    const renderAfter=async(baselineId)=>{
      const fresh=rows.filter(x=>(Number(x.id)||0)>baselineId);
      if(fresh.length){
        const stick=atBottom();
        await paintTailRows(sid,fresh,epoch);
        if(stick&&sid===currentSid&&epoch===viewEpoch) chat.scrollTop=chat.scrollHeight;
        // advance the baseline PAST the rows just painted, else the next tail
        // poll re-renders them (duplicate bubbles) once the count moves again
        done(Number(fresh[fresh.length-1].id)||baselineId);
      }else{
        done(baselineId);
      }
    };
    if(ctx.terminal==='completed'){
      // run.completed reached this page: every delta was delivered, the bubble
      // is whole. Baseline to the reply row so anything appended AFTER it (an
      // external turn) still reaches the screen.
      await renderAfter(lastAId||dbMax);
    }else if(ctx.terminal==='failed'||ctx.terminal==='cancelled'){
      // explicit terminal event: the turn is over and the view shows the
      // partial text + the ⚠/⏹ note. Nothing is missing — baseline to DB max.
      done(dbMax);
    }else{
      // 'synced' / 'aborted' / unknown: no terminal event reached this page,
      // so the run may have kept writing after the bubbles froze.
      const startId=Number(ctx.tailMaxAtStart)||0;
      const fresh=rows.filter(x=>(Number(x.id)||0)>startId);
      if(dbLen>viewLen+20 && startId>0 && fresh.length){
        // DB reply is fuller than the frozen bubble: rebuild the turn tail from
        // the DB (authoritative reply + tool calls + reasoning) instead of
        // leaving the partial bubble and skipping the missing rows.
        try{ if(ctx.userEl&&ctx.userEl.parentElement) ctx.userEl.parentElement.remove(); }catch(e){}
        try{ if(ctx.assistantEl&&ctx.assistantEl.parentElement) ctx.assistantEl.parentElement.remove(); }catch(e){}
        const stick=atBottom();
        await paintTailRows(sid,fresh,epoch);
        if(stick&&sid===currentSid&&epoch===viewEpoch) chat.scrollTop=chat.scrollHeight;
        done(dbMax);
      }else{
        // DB has no fuller reply (still settling, or the view already matches):
        // keep the bubbles, baseline to DB max; the tail poll renders any row
        // that lands afterwards.
        done(dbMax);
      }
    }
  }).catch(blind);
}
function rawContentOf(m){
  if(typeof m.content==='string') return m.content;
  if(Array.isArray(m.content)) return m.content.map(x=>x.type==='text'?x.text:(x.type==='image_url'?'[screenshot]':JSON.stringify(x))).join('\n');
  return m.content==null?'':JSON.stringify(m.content);
}
async function paintTailRows(sid, rows, epoch){
  chat.querySelector('.welcome')?.remove();
  const resMap = toolResultMap(rows);
  const rawRows = rows.map(rawContentOf);
  const allIds=[];
  for(const raw of rawRows) for(const id of attachmentIds(raw)) if(!allIds.includes(id)) allIds.push(id);
  const attMap = allIds.length ? await fetchAttachmentMap(allIds).catch(()=>({})) : {};
  for(let ri=0; ri<rows.length; ri++){
    if(epoch!==viewEpoch || sid!==currentSid) return;
    const m=rows[ri], raw0=rawRows[ri];
    const dk=dayKeyOf(m.timestamp);
    if(dk && dk!==_lastDayKey){
      _lastDayKey=dk;
      const sep=document.createElement('div'); sep.className='day-sep';
      sep.textContent=new Date(m.timestamp*1000).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric'});
      chat.appendChild(sep);
    }
    if(m.role==='user'){
      const ids=attachmentIds(raw0);
      const oldUrls=[];
      let raw=raw0.replace(/\[图片 (uploads\/[^\s\]]+)\]/g,(mm,u)=>{oldUrls.push(u);return '';});
      const clean=cleanStoredUserText(raw);
      let html=clean?md(clean):'';
      for(const u of oldUrls) html+='<img class="attach" src="'+esc(u).replace(/"/g,'&quot;')+'">';
      for(const id of ids) html+=attachmentHtml(attMap[id]);
      addMsg('user',html||'（附件）',null,null,m.timestamp);
      const t=Number(m.timestamp||0); if(t>1e12) window.__lastLoadedUserTime=t/1000; else if(t) window.__lastLoadedUserTime=t;
    }else if(m.role==='assistant'){
      const tools=(m.tool_calls||[]).map(t=>t.function?t.function.name:'?');
      const content=typeof m.content==='string'?m.content:'';
      if(content||tools.length){
        const msgEl=addMsg('assistant',applyFileButtons(md(content),content)||'(工具调用)',tools,null,m.timestamp);
        bindFileButtons(msgEl);
        if(m.reasoning) makeThinkBox(msgEl,m.reasoning,true);
        const tcb=buildToolCallsBlock(m.tool_calls,resMap); if(tcb) msgEl.parentElement.appendChild(tcb);
      }
    }
  }
}
async function pollOpenSessionTail(){
  if(!authenticated || !currentSid || _tailBusy || streaming || compactionInProgress) return;
  if(document.hidden){
    // hidden tab: no repaint traffic, but if desktop notifications are on, do a
    // cheap message_count check so turns that land from OTHER entry points
    // (Telegram / cron / another tab / direct API) still raise a notification.
    // Own runs are already notified by attachStream's finally.
    // IMPORTANT: never write _tailMc here — the visible path must still see the
    // delta and repaint when the tab comes back; dedup uses _tailNotifMc.
    if(!notifyEnabled()) return;
    _tailBusy=true;
    const sid=currentSid, epoch=viewEpoch, agent=currentAgent;
    try{
      const d=await api('/api/sessions/'+encodeURIComponent(sid));
      if(epoch!==viewEpoch || sid!==currentSid || agent!==currentAgent) return;
      const mc=Number((d.session&&d.session.message_count)||0);
      if(_tailNotifMc==null){ _tailNotifMc=mc; return; } // baseline, don't announce pre-existing rows
      if(mc>_tailNotifMc && Date.now()>=_tailSuppressUntil){
        // only announce when the newest row is the assistant reply (the user
        // row landing from elsewhere must not fake a "reply finished")
        const last=await api('/api/sessions/'+encodeURIComponent(sid)+'/messages?order=latest&limit=1').catch(()=>null);
        const row=(last&&last.data&&last.data[0])||null;
        if(row && row.role==='assistant') notifyDone('✅ 回复完成', sessionTitleFor(sid));
        _tailNotifMc=mc;
      }
    }catch(e){ /* transient; next tick retries */ }
    finally{ _tailBusy=false; }
    return;
  }
  _tailBusy=true;
  const sid=currentSid, epoch=viewEpoch, agent=currentAgent;
  try{
    // a gateway job for this session started elsewhere → join its live stream
    if(!activeJob){
      try{
        const r=await api('/local/streams/active?agent='+encodeURIComponent(agent)+'&sid='+encodeURIComponent(sid));
        if(epoch===viewEpoch && agent===currentAgent && sid===currentSid && r.job && !streaming && !activeJob){
          const lastHistoryUser=Number(window.__lastLoadedUserTime||0);
          const submittedAt=Number(r.job.created||0);
          chat.querySelector('.welcome')?.remove();
          attachStream(r.job.id, epoch, !(lastHistoryUser>submittedAt-3));
          return;
        }
      }catch(e){ /* gateway route hiccup; the count path below still works */ }
    }
    const d=await api('/api/sessions/'+encodeURIComponent(sid));
    if(epoch!==viewEpoch || sid!==currentSid || agent!==currentAgent) return;
    // Track the session's stored model for the dropdown echo (see echoSessionModel).
    const sm=(d.session&&d.session.model)||'';
    if(sm)_storedModel.set(sid,sm);
    echoSessionModel(sid);
    syncCtxMaxToModel();
    // no active job anywhere for this session, yet something is queued →
    // the run ended while this tab was detached (session switch / refresh /
    // foreign run that already finished); flush instead of leaving ⏳ forever
    if(!activeJob && !submitting && !compactionInProgress && queueHasFor(sid)) flushQueue();
    const mc=Number((d.session&&d.session.message_count)||0);
    if(_tailMc==null){ _tailMc=mc; return; }   // first sight of this session: baseline only
    if(mc===_tailMc) return;
    if(Date.now()<_tailSuppressUntil) return;  // rows from a stream this tab painted may still be settling
    let r;
    if(_idbBroken){
      const d2=await api('/api/sessions/'+encodeURIComponent(sid)+'/messages?order=latest&limit='+CACHE_PAGE);
      r={ rows:d2.data||[], changed:true };
    }else{
      r=await syncSessionCache(sid,false,mc);
    }
    if(epoch!==viewEpoch || sid!==currentSid || !r) return;
    _tailMc=mc;
    const fresh=(r.rows||[]).filter(x=>(Number(x.id)||0)>_tailMaxId);
    if(fresh.length){
      const stick=atBottom();
      await paintTailRows(sid,fresh,epoch);
      if(epoch===viewEpoch && sid===currentSid){
        _tailMaxId=Number(fresh[fresh.length-1].id)||_tailMaxId;
        if(stick) chat.scrollTop=chat.scrollHeight;
        refreshContextUsage({silent:true});
      }
    }
  }catch(e){ /* transient; next tick retries */ }
  finally{ _tailBusy=false; }
}
function startTailPoll(){ if(_tailTimer) clearInterval(_tailTimer); _tailTimer=setInterval(pollOpenSessionTail, TAIL_POLL_MS); }
function stopTailPoll(){ if(_tailTimer){ clearInterval(_tailTimer); _tailTimer=null; } }

// ---- sessions & groups ----
// Shared "open in new tab" helper: a synthesized anchor click (inside the user
// gesture) = real browser new tab, no popup-blocker issues. The gateway's
// /open route mints or reuses the session's sub-link and 302s onto it.
function openUrlNewTab(url){
  const a = document.createElement('a');
  a.href = url; a.target = '_blank'; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
}
const newTabOpenUrl = (qs) => '/open?' + qs + '&agent=' + encodeURIComponent(currentAgent);
let groupData = {groups: [], assign: {}};
async function fetchGroups(){
  try {
    const d = await api('/local/groups?agent=' + encodeURIComponent(currentAgent));
    groupData = {groups: d.groups || [], assign: d.assign || {}};
  } catch(e) { groupData = {groups: [], assign: {}}; }
}
async function groupOp(payload){
  const d = await api('/local/groups', {method:'POST', body: JSON.stringify(Object.assign({agent: currentAgent}, payload))});
  if (Array.isArray(d.groups)) groupData = {groups: d.groups, assign: d.assign || {}};
  return d;
}
function groupOf(sid){
  const gid = groupData.assign[sid];
  return groupData.groups.some(g => g.id === gid) ? gid : '';
}
let _lastSessionItems = [];   // newest sidebar snapshot; search filters over it
// ui-polish-20261117b: pinned sessions sort to the top of the sidebar (and are
// guaranteed to survive the newest-50 slice — the API back-fills them anyway).
function sortSessions(items){
  return items.slice().sort((a,b)=>(b.pinned?1:0)-(a.pinned?1:0) || (b.last_active||0)-(a.last_active||0));
}
// ---- 历史对话: conversations the user OPENED this page-session that fall
// outside the newest-50 sidebar window (opened from search / an old link).
// Deliberately in-memory only: a page refresh wipes it, so after reload the
// sidebar shows nothing but the newest 50 (+ their groups).
const _historyItems = new Map();   // sid -> session meta snapshot
const HISTORY_MAX = 30;
let _histCollapsed = false;        // section collapse state for this visit only
// Each group card shows at most this many recent members (pinned first); the
// rest sit behind an inline "更早对话" expander. Expansion is per-visit (like
// 历史对话): a refresh folds everything back.
const GROUP_MAX = 4;
const _groupExpanded = new Set();  // group ids the user expanded this visit
function inTopWindow(sid){ return _lastSessionItems.some(s => s.id === sid); }
function rememberHistorySession(meta){
  if (!meta || !meta.id || inTopWindow(meta.id)) { _historyItems.delete(meta.id); return; }
  _historyItems.set(meta.id, meta);
  while (_historyItems.size > HISTORY_MAX) _historyItems.delete(_historyItems.keys().next().value);
}
function forgetHistorySession(sid){ _historyItems.delete(sid); }
function clearHistorySessions(){ _historyItems.clear(); _groupExpanded.clear(); }
// A session that climbed (or was re-listed) into the newest-50 window leaves
// the history section — the window is authoritative. Returns the new size so
// callers can fold the removal into their "did anything change" check.
function pruneHistoryIntoWindow(items){
  const inw = new Set(items.map(s => s.id));
  for (const sid of Array.from(_historyItems.keys())) if (inw.has(sid)) _historyItems.delete(sid);
  return _historyItems.size;
}
// Silent cron ledger ticks (monitor jobs leave one cron_suppressed 0-message
// session per tick as scheduler bookkeeping) are not conversations — hide them
// from every list. Cron runs that actually reported (message_count > 0) stay.
function visibleSessions(items){
  return items.filter(s => !(s.source === 'cron' && (s.message_count||0) === 0));
}
async function loadSessions(){
  const agent = currentAgent;
  try {
    const results = await Promise.all([api('/api/sessions'), fetchGroups()]);
    if (agent !== currentAgent) return;
    // Sidebar shows the newest 50 only, pinned first (the API back-fills pins
    // past the window, so the returned page can exceed 50 — truncate after sorting).
    const items = visibleSessions(sortSessions(results[0].data||[])).slice(0, SIDEBAR_MAX_SESSIONS);
    _lastSessionItems = items;
    pruneHistoryIntoWindow(items);
    if (searchQuery) renderSearchResults();   // keep search view authoritative over the list
    else renderSessionList(items);
    warmMessageCache(items);                  // keep the IndexedDB cache fresh for fast opens
  } catch(e) { /* sidebar non-fatal */ }
}
function makeSessionItem(s){
  const el = document.createElement('div');
  el.className = 'sitem' + (s.id === currentSid ? ' active' : '') + (s.pinned ? ' pinned' : '');
  const title = s.title || s.preview || s.id;
  el.innerHTML = '<button class="sdel" type="button" title="删除会话" aria-label="删除会话">✕</button>'
    + '<button class="smv" type="button" title="移动到分组" aria-label="移动到分组">🗂</button>'
    // ui-polish-20261117b: pin + rename (PATCH /api/sessions/{id} fields
    // title/pinned — probe-verified 2026-11-17; list back-fills pinned past the
    // recency window, and we sort pinned first below).
    + '<button class="spin' + (s.pinned ? ' on' : '') + '" type="button" title="' + (s.pinned?'取消置顶':'置顶') + '" aria-label="置顶会话">📌</button>'
    + '<button class="srn" type="button" title="重命名会话" aria-label="重命名会话">✎</button>'
    + '<button class="slink" type="button" title="复制会话子链接" aria-label="复制会话子链接">🔗</button>'
    + '<div class="st">' + esc(title.slice(0,40)) + '</div><div class="sm">'
    + (s.source==='api_server'?'网页':'telegram') + ' · ' + (s.message_count||0) + ' 条 · <span title="'+esc(fmtTime(s.last_active))+'">'+fmtAgo(s.last_active)+'</span></div>';
  const openNewTab = sid => openUrlNewTab(newTabOpenUrl('sid=' + encodeURIComponent(sid)));
  el.onclick = ev => {
    if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); openNewTab(s.id); return; }
    openSession(s.id);
  };
  el.onauxclick = ev => { if (ev.button === 1) { ev.preventDefault(); openNewTab(s.id); } };
  // stopPropagation is load-bearing: without it the item's own onclick opens the session.
  el.querySelector('.sdel').onclick = ev => { ev.stopPropagation(); askDeleteSession(s.id, title); };
  el.querySelector('.smv').onclick = ev => { ev.stopPropagation(); openMoveDialog(s.id, title); };
  el.querySelector('.spin').onclick = ev => {
    ev.stopPropagation();
    const btn=ev.currentTarget; btn.disabled=true;
    api('/api/sessions/'+encodeURIComponent(s.id), {method:'PATCH', body:JSON.stringify({pinned:!s.pinned})})
      .then(()=>{ s.pinned=!s.pinned; loadSessions(); toast(s.pinned?'已置顶':'已取消置顶'); })
      .catch(e=>{ addNote('置顶失败：'+e.message); })
      .finally(()=>{ btn.disabled=false; });
  };
  el.querySelector('.slink').onclick = ev => {
    ev.stopPropagation();
    const btn = ev.currentTarget; btn.disabled = true;
    copySessionLink(s.id).then(link => copyText(link)
      .then(() => toast('已复制子链接 ' + link), () => toast('链接已生成: ' + link + '（复制失败）')))
      .catch(e => toast('生成链接失败: ' + e.message))
      .finally(() => { btn.disabled = false; });
  };
  el.querySelector('.srn').onclick = ev => {
    ev.stopPropagation();
    const st=el.querySelector('.st');
    if(st.tagName==='INPUT')return;
    const inp=document.createElement('input'); inp.className='st-input'; inp.value=s.title||''; inp.maxLength=120;
    inp.placeholder=title.slice(0,40);
    st.replaceWith(inp); inp.focus(); inp.select();
    let done=false;
    const commit=save=>{
      if(done)return; done=true;
      const v=inp.value.trim();
      if(save && v && v!==(s.title||''))
        api('/api/sessions/'+encodeURIComponent(s.id), {method:'PATCH', body:JSON.stringify({title:v})})
          .then(()=>{ s.title=v; loadSessions(); toast('已重命名'); })
          .catch(e=>{ addNote('重命名失败：'+e.message); loadSessions(); });
      else loadSessions();
    };
    inp.onclick = ev2 => ev2.stopPropagation();
    inp.onkeydown = ev2 => { ev2.stopPropagation(); if(ev2.key==='Enter')commit(true); if(ev2.key==='Escape')commit(false); };
    inp.onblur = () => commit(true);
  };
  return el;
}
function makeGroupHeader(kind, name, count, opts){
  opts = opts || {};
  const gh = document.createElement('div');
  gh.className = 'sgh';
  gh.title = '点击折叠 / 展开';
  gh.innerHTML = '<span class="arr">▾</span><span class="gname">' + esc(name) + '</span>'
    + (opts.groupId ? '<span class="gact">'
        + '<button type="button" class="gnew" title="在此分组内新建对话">＋</button>'
        + '<button type="button" class="gup" title="上移分组">▲</button>'
        + '<button type="button" class="gdown" title="下移分组">▼</button>'
        + '<button type="button" class="gren" title="重命名分组">✎</button>'
        + '<button type="button" class="gdel" title="删除分组（不删除会话）">✕</button></span>' : '')
    + '<span class="gcount">' + count + '</span>';
  if (opts.groupId) {
    const gid = opts.groupId;
    // Ctrl/Cmd+click the ＋: create the session server-side in this group and
    // open it in a NEW tab (gateway /open?op=new); plain click stays in-tab.
    gh.querySelector('.gnew').onclick = ev => {
      ev.stopPropagation();
      if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); openUrlNewTab(newTabOpenUrl('op=new&group=' + encodeURIComponent(gid))); return; }
      newSessionInGroup(gid);
    };
    gh.querySelector('.gup').onclick = ev => { ev.stopPropagation(); moveGroup(gid, -1); };
    gh.querySelector('.gdown').onclick = ev => { ev.stopPropagation(); moveGroup(gid, 1); };
    gh.querySelector('.gren').onclick = ev => {
      ev.stopPropagation();
      const nameEl = gh.querySelector('.gname');
      if (nameEl.tagName === 'INPUT') return;
      const inp = document.createElement('input');
      inp.className = 'gname-input'; inp.value = name; inp.maxLength = 24;
      nameEl.replaceWith(inp); inp.focus(); inp.select();
      let done = false;
      const commit = save => {
        if (done) return; done = true;
        const v = inp.value.trim();
        if (save && v && v !== name) groupOp({op:'rename', id:gid, name:v}).then(()=>loadSessions()).catch(e=>addNote('分组重命名失败：'+e.message));
        else loadSessions();
      };
      inp.onclick = ev2 => ev2.stopPropagation();
      inp.onkeydown = ev2 => { ev2.stopPropagation(); if(ev2.key==='Enter')commit(true); if(ev2.key==='Escape')commit(false); };
      inp.onblur = () => commit(true);
    };
    const del = gh.querySelector('.gdel');
    del.onclick = ev => {
      ev.stopPropagation();
      // Two-step in-page confirm (native confirm() is suppressed in some WebViews).
      if (del.dataset.armed !== '1') {
        del.dataset.armed = '1'; del.classList.add('danger'); del.textContent = '确认?';
        setStatus('再点一次删除分组「' + name + '」（组内会话不会被删除）');
        clearTimeout(del._armTimer);
        del._armTimer = setTimeout(() => { del.dataset.armed='0'; del.classList.remove('danger'); del.textContent='✕'; }, 5000);
        return;
      }
      clearTimeout(del._armTimer);
      groupOp({op:'delete', id:gid})
        .then(() => { addNote('🗂 已删除分组「' + name + '」，组内会话恢复为未分组。'); loadSessions(); })
        .catch(e => addNote('删除分组失败：' + e.message));
    };
  }
  return gh;
}
function moveGroup(gid, delta){
  const ids = groupData.groups.map(x => x.id);
  const i = ids.indexOf(gid), j = i + delta;
  if (j < 0 || j >= ids.length) return;
  ids.splice(j, 0, ids.splice(i, 1)[0]);
  groupOp({op:'reorder', ids}).then(() => loadSessions()).catch(e => addNote('分组排序失败：'+e.message));
}
// Create a conversation directly inside a group: new session -> assign -> open.
// A collapsed group auto-expands so the fresh chat is visible where it was made.
async function newSessionInGroup(gid){
  const g = groupData.groups.find(x => x.id === gid);
  try {
    if (g && g.collapsed) {
      // refresh first so a stale local copy can't overwrite a newer remote state
      await fetchGroups();
      const cur = groupData.groups.find(x => x.id === gid);
      if (cur && cur.collapsed) { try { await groupOp({op:'collapse', id:gid, collapsed:false}); } catch(e){ /* cosmetic */ } }
    }
    const d = await api('/api/sessions', {method:'POST', body:'{}'});
    const sid = d.session.id;
    try { await groupOp({op:'assign', sid, group:gid}); }
    catch(e){ addNote('会话已新建，但放入分组「' + (g ? g.name : gid) + '」失败：' + e.message); }
    await loadSessions();
    openSession(sid);
    addNote('🗂 已在分组「' + (g ? g.name : gid) + '」内新建对话');
    if (window.innerWidth <= 760) sidebar.classList.remove('open');
  } catch(e) { addNote('新建对话失败：' + e.message); }
}
function renderSessionList(items){
  slist.innerHTML = '';
  let hist = sortSessions(Array.from(_historyItems.values()));
  if (searchQuery) {
    // live typing: filter the in-memory snapshot instantly; server results overlay async
    const ql = searchQuery.toLowerCase();
    const localMatch = s => ((s.title || s.preview || '') + ' ' + s.id).toLowerCase().includes(ql);
    items = items.filter(localMatch);
    hist = hist.filter(localMatch);
  }
  const pool = hist.length ? items.concat(hist) : items;
  // 0) "置顶对话" — every 📌 session, always the TOPMOST card. Double-display is
  //    deliberate (same rule as grouped sessions): a pin still appears in 所有对话
  //    and in its own group; this card only lifts it to the top.
  const pinned = pool.filter(s => s.pinned);
  if (pinned.length) {
    const pinSec = document.createElement('div');
    const pinCollapsed = localStorage.getItem('hermes_pin_collapsed') === '1';
    pinSec.className = 'sgroup sgroup-pin' + (pinCollapsed ? ' collapsed' : '');
    const pinH = makeGroupHeader('pin', '置顶对话', pinned.length);
    pinH.onclick = () => {
      pinSec.classList.toggle('collapsed');
      localStorage.setItem('hermes_pin_collapsed', pinSec.classList.contains('collapsed') ? '1' : '0');
    };
    const pinB = document.createElement('div');
    pinB.className = 'sgb';
    for (const s of pinned) pinB.appendChild(makeSessionItem(s));
    pinSec.append(pinH, pinB);
    slist.appendChild(pinSec);
  }
  // 1) grouped sections on top — a grouped session shows here even when it is
  //    also a "history" session (that's exactly why history joins the pool).
  //    Each group shows at most GROUP_MAX recent members (pinned first); the
  //    rest hide behind an inline "更早对话" expander (per-visit, like history).
  //    No cap while searching — matches must not hide behind the fold.
  for (const g of groupData.groups) {
    const members = sortSessions(pool.filter(s => groupOf(s.id) === g.id));
    const sec = document.createElement('div');
    sec.className = 'sgroup' + (g.collapsed ? ' collapsed' : '');
    const gh = makeGroupHeader('group', g.name, members.length, {groupId:g.id});
    gh.onclick = () => {
      sec.classList.toggle('collapsed');
      // persist collapsed state server-side so every device sees the same view
      groupOp({op:'collapse', id:g.id, collapsed: sec.classList.contains('collapsed')}).catch(()=>{});
    };
    const body = document.createElement('div');
    body.className = 'sgb';
    const cap = searchQuery ? members.length : GROUP_MAX;
    const shown = members.slice(0, cap);
    const rest = members.slice(cap);
    for (const s of shown) body.appendChild(makeSessionItem(s));
    if (rest.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'gmore';
      const expanded = _groupExpanded.has(g.id);
      more.textContent = expanded ? '收起' : '更早对话 ' + rest.length + ' 条 ▾';
      more.onclick = ev2 => {
        ev2.stopPropagation();
        if (_groupExpanded.has(g.id)) { _groupExpanded.delete(g.id); renderSessionList(_lastSessionItems); }
        else { _groupExpanded.add(g.id); renderSessionList(_lastSessionItems); }
      };
      body.appendChild(more);
      if (expanded) for (const s of rest) body.appendChild(makeSessionItem(s));
    }
    sec.append(gh, body);
    slist.appendChild(sec);
  }
  // 2) "所有对话" — the newest 50 only (history sessions deliberately excluded)
  const allSec = document.createElement('div');
  const allCollapsed = localStorage.getItem('hermes_all_collapsed') === '1';
  allSec.className = 'sgroup sgroup-all' + (allCollapsed ? ' collapsed' : '');
  const allH = makeGroupHeader('all', '所有对话', items.length);
  allH.onclick = () => {
    allSec.classList.toggle('collapsed');
    localStorage.setItem('hermes_all_collapsed', allSec.classList.contains('collapsed') ? '1' : '0');
  };
  const allB = document.createElement('div');
  allB.className = 'sgb';
  for (const s of items) allB.appendChild(makeSessionItem(s));
  allSec.append(allH, allB);
  slist.appendChild(allSec);
  // 3) "历史对话" — opened-this-visit sessions outside the newest-50 window.
  //    In-memory only: gone on the next page refresh, by design.
  if (hist.length) {
    const histSec = document.createElement('div');
    histSec.className = 'sgroup sgroup-hist' + (_histCollapsed ? ' collapsed' : '');
    const histH = makeGroupHeader('hist', '历史对话', hist.length);
    histH.onclick = () => {
      histSec.classList.toggle('collapsed');
      _histCollapsed = histSec.classList.contains('collapsed');
    };
    const histB = document.createElement('div');
    histB.className = 'sgb';
    for (const s of hist) histB.appendChild(makeSessionItem(s));
    histSec.append(histH, histB);
    slist.appendChild(histSec);
  }
}
// ---- sidebar search (server: title + message bodies over the WHOLE store) ----
const ssearch = document.getElementById('ssearch');
const sclear = document.getElementById('sclear');
let searchQuery = '';
let serverResults = null;   // last server response while a search is active
let searchSeq = 0;          // stale-response guard: only the newest query paints
let searchTimer = 0;
function hlMark(text, q){
  // esc first, then wrap case-insensitive hits; q here is raw (esc handles both sides)
  const e = esc(String(text ?? ''));
  const eq = esc(String(q ?? ''));
  if (!eq) return e;
  return e.replace(new RegExp(eq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => '<mark>' + m + '</mark>');
}
function renderSearchResults(){
  slist.innerHTML = '';
  if (!searchQuery) { renderSessionList(_lastSessionItems); return; }
  const ql = searchQuery.toLowerCase();
  const localMatch = s => ((s.title || s.preview || '') + ' ' + s.id).toLowerCase().includes(ql);
  const note = document.createElement('div');
  note.className = 'snote';
  if (serverResults === null) note.textContent = '🔍 搜索「' + searchQuery + '」…';
  else if (serverResults.length) note.textContent = '🔍 「' + searchQuery + '」：' + serverResults.length + ' 个会话命中（全库，含桌面/Telegram 会话）';
  else note.textContent = '🔍 「' + searchQuery + '」没有命中';
  slist.appendChild(note);
  const seen = new Set();
  if (serverResults) {
    for (const r of serverResults) {
      seen.add(r.id);
      const el = document.createElement('div');
      el.className = 'sitem sres' + (r.id === currentSid ? ' active' : '');
      const hits = (r.hits || []).slice(0, 2).map(h =>
        '<div class="shit">' + (h.role === 'user' ? '你: ' : 'AI: ') + hlMark(h.snippet, searchQuery) + '</div>').join('');
      const more = (r.hits_total || 0) > Math.min((r.hits || []).length, 2) ? ' · 共' + r.hits_total + ' 处' : '';
      el.innerHTML = '<div class="st sres-title">' + hlMark(r.title || r.preview || r.id, searchQuery) + '</div>'
        + '<div class="sm">' + (r.source === 'api_server' ? '网页' : esc(String(r.source || ''))) + ' · ' + (r.message_count || 0) + ' 条 · ' + fmtTime(r.last_active) + more + '</div>'
        + (hits ? '<div class="shits">' + hits + '</div>' : '');
      el.onclick = () => {
        // search-opened conversations outside the newest-50 window join the
        // transient 历史对话 section (result rows carry their own meta — no
        // extra fetch needed); in-window ones just open normally.
        if (!inTopWindow(r.id)) {
          rememberHistorySession({ id: r.id, title: r.title, preview: r.preview || '',
            source: r.source || 'api_server', message_count: r.message_count || 0,
            last_active: r.last_active || 0 });
        }
        openSession(r.id);
      };
      slist.appendChild(el);
    }
  }
  // sidebar sessions that match locally (title/preview) but the server did not return
  for (const s of _lastSessionItems) {
    if (seen.has(s.id) || !localMatch(s)) continue;
    const it = makeSessionItem(s);
    it.querySelector('.st').innerHTML = hlMark(s.title || s.preview || s.id, searchQuery);
    slist.appendChild(it);
  }
}
function runSearch(){
  const q = ssearch.value.trim();
  searchQuery = q;
  sclear.hidden = !q;
  serverResults = null;
  if (q.length < 2) { searchSeq++; renderSessionList(_lastSessionItems); if (q.length === 1) { const n0 = document.createElement('div'); n0.className='snote'; n0.textContent='再输入 ' + (2-q.length) + ' 个字符开始全库搜索…'; slist.prepend(n0); } return; }
  renderSearchResults(); // instant in-memory filter while the server round-trips
  const seq = ++searchSeq;
  api('/local/search?q=' + encodeURIComponent(q))
    .then(d => { if (seq !== searchSeq || searchQuery !== q) return; serverResults = d.results || []; renderSearchResults(); })
    .catch(e => { if (seq !== searchSeq || searchQuery !== q) return; addNote('搜索失败：' + e.message); });
}
ssearch.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); };
// ui-polish-20261117c: ↑/↓ in the search box walks the sidebar results, Enter opens
// the highlighted one. Focus ring only — the list rebuilds on every keystroke, so the
// index resets whenever the list is re-rendered.
let _navIdx = -1;
function sidebarNav(delta){
  const items = Array.from(slist.querySelectorAll('.sitem'));
  if(!items.length) return;
  _navIdx = Math.max(0, Math.min(_navIdx + delta, items.length - 1));
  items.forEach((el,i)=>el.classList.toggle('kbd-sel', i===_navIdx));
  items[_navIdx].scrollIntoView({block:'nearest'});
}
ssearch.onkeydown = e => {
  if (e.key === 'Escape') { e.preventDefault(); if (searchQuery || ssearch.value) { ssearch.value=''; runSearch(); } else ssearch.blur(); }
  if (e.key === 'Enter') {
    const sel = slist.querySelector('.sitem.kbd-sel');
    if (sel && _navIdx >= 0) { e.preventDefault(); sel.click(); ssearch.value=''; runSearch(); }
    else { clearTimeout(searchTimer); runSearch(); }
  }
  if (e.key === 'ArrowDown') { e.preventDefault(); sidebarNav(1); }
  if (e.key === 'ArrowUp') { e.preventDefault(); sidebarNav(-1); }
};
sclear.onclick = () => { ssearch.value = ''; runSearch(); ssearch.focus(); };

// ---- move a session to / from a group (in-page dialog; never native confirm) ----
const moveOverlay = document.getElementById('moveOverlay');
let moveTargetSid = '';
function openMoveDialog(sid, title){
  moveTargetSid = sid;
  const box = document.getElementById('moveList');
  box.textContent = '';
  const mk = (label, gid, hint) => {
    const b = document.createElement('button');
    b.className = 'agent-entry move-opt' + (groupOf(sid) === gid ? ' current' : '');
    b.type = 'button';
    b.innerHTML = '<span class="move-name">' + esc(label) + '</span>' + (hint ? '<small>' + esc(hint) + '</small>' : '');
    b.onclick = async () => {
      closeMoveDialog();
      try { await groupOp({op:'assign', sid, group:gid}); await loadSessions(); }
      catch(e){ addNote('移动会话失败：' + e.message); }
    };
    box.appendChild(b);
  };
  mk('未分组', '', '从所有分组移出');
  for (const g of groupData.groups) mk(g.name, g.id, g.count + ' 个会话');
  if (!groupData.groups.length) {
    const p = document.createElement('p');
    p.className = 'form-help';
    p.textContent = '还没有分组，先在侧栏「分组」里新建。';
    box.appendChild(p);
  }
  document.getElementById('moveTitle').textContent = '移动会话到分组';
  document.getElementById('moveSub').textContent = String(title || sid).slice(0, 60);
  moveOverlay.hidden = false;
}
function closeMoveDialog(){ moveOverlay.hidden = true; moveTargetSid = ''; }
document.getElementById('moveX').onclick = closeMoveDialog;
moveOverlay.onclick = ev => { if (ev.target === moveOverlay) closeMoveDialog(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !moveOverlay.hidden) closeMoveDialog(); });
// ---- group management dialog ----
const groupOverlay = document.getElementById('groupOverlay');
function showGroupDialog(show){
  groupOverlay.hidden = !show;
  if (show) renderGroupManage();
}
function renderGroupManage(){
  const box = document.getElementById('groupList');
  box.textContent = '';
  for (const g of groupData.groups) {
    const row = document.createElement('div');
    row.className = 'agent-entry';
    const info = document.createElement('div');
    info.className = 'agent-info';
    const nm = document.createElement('b');
    nm.textContent = g.name;
    const sub = document.createElement('small');
    sub.textContent = g.count + ' 个会话' + (g.collapsed ? ' · 已折叠' : '');
    info.append(nm, sub);
    row.append(info);
    const up = document.createElement('button'); up.className='ghost'; up.textContent='▲'; up.title='上移';
    up.onclick = () => moveGroup(g.id, -1);
    const dn = document.createElement('button'); dn.className='ghost'; dn.textContent='▼'; dn.title='下移';
    dn.onclick = () => moveGroup(g.id, 1);
    const re = document.createElement('button'); re.className='ghost'; re.textContent='重命名';
    re.onclick = () => {
      const inp = document.createElement('input');
      inp.value = g.name; inp.maxLength = 24;
      nm.replaceWith(inp); inp.focus(); inp.select();
      let done = false;
      const commit = async save => {
        if (done) return; done = true;
        const v = inp.value.trim();
        if (save && v && v !== g.name) { try { await groupOp({op:'rename', id:g.id, name:v}); } catch(e){ document.getElementById('groupFormStatus').textContent='重命名失败：'+e.message; } }
        renderGroupManage();
      };
      inp.onkeydown = ev => { ev.stopPropagation(); if(ev.key==='Enter')commit(true); if(ev.key==='Escape')commit(false); };
      inp.onblur = () => commit(true);
    };
    const del = document.createElement('button'); del.className='ghost'; del.textContent='删除';
    del.onclick = async () => {
      if (del.dataset.armed !== '1') {
        del.dataset.armed = '1'; del.classList.add('danger'); del.textContent = '确认删除？';
        document.getElementById('groupFormStatus').textContent = '再点一次删除分组「' + g.name + '」（组内会话不会被删除）';
        clearTimeout(del._armTimer);
        del._armTimer = setTimeout(() => { del.dataset.armed='0'; del.classList.remove('danger'); del.textContent='删除'; }, 5000);
        return;
      }
      clearTimeout(del._armTimer);
      try { await groupOp({op:'delete', id:g.id}); document.getElementById('groupFormStatus').textContent='已删除分组，组内会话已恢复未分组'; renderGroupManage(); loadSessions(); }
      catch(e){ document.getElementById('groupFormStatus').textContent='删除失败：' + e.message; }
    };
    const ng = document.createElement('button'); ng.className='ghost'; ng.textContent='新建对话'; ng.title='在此分组内新建对话';
    ng.onclick = async () => { showGroupDialog(false); await newSessionInGroup(g.id); };
    row.append(ng, up, dn, re, del);
    box.appendChild(row);
  }
  if (!groupData.groups.length) {
    const p = document.createElement('p');
    p.className = 'form-help';
    p.textContent = '还没有分组。新建后用会话上的 🗂 按钮把对话放进分组。';
    box.appendChild(p);
  }
}
document.getElementById('manageGroups').onclick = () => showGroupDialog(true);
document.getElementById('closeGroups').onclick = () => { showGroupDialog(false); loadSessions(); };
groupOverlay.onclick = ev => { if (ev.target === groupOverlay) showGroupDialog(false); };
document.getElementById('createGroup').onclick = async () => {
  const inp = document.getElementById('newGroupName');
  const name = inp.value.trim();
  const st = document.getElementById('groupFormStatus');
  if (!name) { st.textContent = '请输入分组名称'; return; }
  try { await groupOp({op:'create', name}); inp.value=''; st.textContent='已创建分组「' + name + '」'; renderGroupManage(); loadSessions(); }
  catch(e){ st.textContent = '创建失败：' + e.message; }
};
document.getElementById('newGroupName').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('createGroup').click(); } };

// ---- delete a session (in-page confirm dialog; NEVER native confirm() —
// it is suppressed in some WebViews and silently returns false, see the
// Agent-delete lesson) ----
const confirmOverlay = document.getElementById('confirmOverlay');
let confirmTargetSid = '';
function askDeleteSession(sid, title){
  confirmTargetSid = sid;
  document.getElementById('confirmText').textContent =
    '确定删除会话「' + String(title||sid).slice(0,60) + '」吗？该会话的全部消息将被永久删除，无法恢复。';
  confirmOverlay.hidden = false;
  document.getElementById('confirmOk').focus();
}
function closeConfirm(){ confirmOverlay.hidden = true; confirmTargetSid = ''; }
function purgeSessionLocalData(sid){
  // drop this session's client-side caches so nothing points at a dead sid
  forgetHistorySession(sid);       // 历史对话 section must not list a dead sid
  const scope = cacheScope(sid);
  localStorage.removeItem('hermes_ctx_state_' + scope);
  localStorage.removeItem('hermes_ctx_' + scope);
  localStorage.removeItem('hermes_draft_' + currentAgent + '_' + sid);  // ui-polish-20261117
  // ui-polish-20261117f: queued messages for a deleted session must go too
  if (_sendQueue.some(q => q.sid === sid)){
    for (let i = _sendQueue.length - 1; i >= 0; i--) if (_sendQueue[i].sid === sid) _sendQueue.splice(i, 1);
    renderQueueStrip(); queuePersist();
  }
  cacheDelete(sid);   // IndexedDB message cache
  try {
    const m = JSON.parse(localStorage.getItem(autoCompactGuardKey) || '{}');
    if (delete m[sid]) localStorage.setItem(autoCompactGuardKey, JSON.stringify(m));
  } catch(e){}
  if (localStorage.getItem(agentSessionKey(currentAgent)) === sid)
    localStorage.removeItem(agentSessionKey(currentAgent));
}
async function doDeleteSession(sid){
  // If a run is in flight for this session, stop it first so the gateway does
  // not keep writing to a session that is about to disappear.
  try {
    const a = await api('/local/streams/active?agent='+encodeURIComponent(currentAgent)+'&sid='+encodeURIComponent(sid));
    if (a.job && a.job.id) await api('/local/streams/'+encodeURIComponent(a.job.id)+'/cancel',{method:'POST',body:'{}'});
  } catch(e){ /* best-effort */ }
  await api('/api/sessions/'+encodeURIComponent(sid), {method:'DELETE'});
  // best-effort: clear the gateway-side compaction handoff state for this sid
  try { await saveLocalSessionState(sid, {}); } catch(e){}
  // best-effort: retire any sub-links minted for this session
  try { await api('/local/session-link', {method:'POST', body: JSON.stringify({op:'revoke_sid', sid, agent: currentAgent})}); } catch(e){}
  purgeSessionLocalData(sid);
  const wasCurrent = sid === currentSid;
  if (wasCurrent){
    detachStream(); currentSid = '';
    chat.innerHTML = '';
  }
  await loadSessions();
  addNote('🗑 已删除会话。');
  setStatus('会话已删除');
  if (wasCurrent){
    // land on the next live web session (or a fresh one) so the page is usable again
    try {
      const d = await api('/api/sessions');
      const entries = sortSessions((d.data||[]).filter(x=>x.source==='api_server'));
      let next = entries[0] && entries[0].id;
      if (!next){ const r = await api('/api/sessions',{method:'POST',body:'{}'}); next = r.session.id; }
      currentSid = next;
      if (!_slugMode) localStorage.setItem(agentSessionKey(currentAgent), next);
      await openSession(next);
      if (!streaming) setStatus('就绪');
    } catch(e){ /* leave the empty chat; 新会话 button still works */ }
  }
}
document.getElementById('confirmOk').onclick = async () => {
  const sid = confirmTargetSid; closeConfirm();
  if (!sid) return;
  try { await doDeleteSession(sid); }
  catch(e){ setStatus('删除失败'); addNote('删除会话失败：' + e.message); }
};
document.getElementById('confirmCancel').onclick = closeConfirm;
document.getElementById('confirmX').onclick = closeConfirm;
confirmOverlay.onclick = ev => { if (ev.target === confirmOverlay) closeConfirm(); };
// Escape closes it too (the global Escape only handles sidebar/agent dialog).
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !confirmOverlay.hidden) closeConfirm(); });

async function openSession(sid){
  detachStream();
  const epoch=++viewEpoch;
  const prevSid=currentSid;   // ui-polish-20261117: draft swap needs the old sid
  currentSid=sid;
  swapDraft(prevSid,sid);
  if(!_slugMode) localStorage.setItem(agentSessionKey(currentAgent),sid);   // slug tabs pin via URL
  syncSlugUrl(sid);   // address bar follows the session (sub-links)
  chat.innerHTML='';
  renderQueueStrip();   // ui-polish-20261117d: queue strip is per-session
  setMsgSearchVisible(false);
  if(!restoreCtxState(sid)) resetCtx();
  refreshContextUsage({silent:true});
  // Fetch the session's stored model so the ctx ring can follow the model's
  // REAL context window (plan B). Non-blocking: the probe is fire-and-forget.
  api('/api/sessions/'+encodeURIComponent(sid)).then(d=>{
    if(epoch!==viewEpoch || sid!==currentSid) return;
    const sm=(d.session&&d.session.model)||'';
    if(sm){ _storedModel.set(sid,sm); echoSessionModel(sid); }
    syncCtxMaxToModel();
  }).catch(()=>{});
  try{
    // Cache-first: paint from IndexedDB immediately (快速打开), then verify the
    // tail against the API and re-render only if rows actually changed.
    const cached = await cacheGet(sid);
    if(epoch!==viewEpoch)return;
    let rows, rendered = false;
    if(cached && cached.rows && cached.rows.length){
      touchCacheRead(sid);
      rows=cached.rows;
      renderLoadedRows(sid, rows, epoch); rendered=true;
      if(epoch!==viewEpoch)return;
      let r = null;
      try { r = await syncSessionCache(sid, false); } catch(e){ /* cached view stays; refresh failed */ }
      if(epoch!==viewEpoch)return;
      if(r && r.changed){
        // cached page was stale (new turns, compaction/rewind): repaint once
        // (the newer paint id also cancels the first paint if still pending)
        chat.innerHTML='';
        rows=r.rows;
        renderLoadedRows(sid, rows, epoch);
      }
      if(epoch!==viewEpoch)return;
    }else{
      // ui-polish-20261117f: order=latest pulls the NEWEST page (offset counts
      // back from the newest row; rows still come back oldest-first). The old
      // order=oldest first page hid the newest replies of any session at/above
      // CACHE_PAGE with no way to reach them.
      const d=await api('/api/sessions/'+encodeURIComponent(sid)+'/messages?order=latest&limit='+CACHE_PAGE);
      if(epoch!==viewEpoch)return;
      rows=d.data||[];
      cachePut(sid,{rows,fetchedAt:Date.now(),lastRead:Date.now(),complete:!(d.pagination&&d.pagination.returned>=CACHE_PAGE),maxId:(rows[rows.length-1]||{}).id||0});
    }
    _earlierInfo = { hasEarlier: rows.length >= CACHE_PAGE, oldestId: (rows[0]||{}).id || 0, offset: rows.length };
    updateLoadEarlierBtn();
    if(!rendered) renderLoadedRows(sid, rows, epoch);
    if(epoch!==viewEpoch)return;
    tailBaseline(rows);   // live-tail starts from the newest row now on screen
  }catch(e){if(epoch===viewEpoch)addNote('加载历史失败: '+e.message);}
  if(epoch!==viewEpoch)return;
  loadSessions();
  await resumeActiveJob(epoch);
  if(epoch===viewEpoch && sid===currentSid && !streaming) pollOpenSessionTail();  // baseline mc immediately
}
// ui-polish-20261117f: "load earlier" for sessions beyond one page. The first
// page is the NEWEST CACHE_PAGE rows; keyset paging (after_id is incompatible
// with offset paging upstream) walks backwards from the loaded oldest row.
// New bubbles are prepended with the scroll position re-anchored to the old
// top row so the viewport doesn't jump.
let _earlierInfo = { hasEarlier:false, oldestId:0, offset:0 };
const loadEarlierBtn = document.getElementById('loadEarlier');
function updateLoadEarlierBtn(){
  loadEarlierBtn.hidden = !(_earlierInfo && _earlierInfo.hasEarlier) || !currentSid;
}
loadEarlierBtn.onclick = async () => {
  if(!currentSid || streaming) return;
  const sid = currentSid, epoch = viewEpoch, oldest = _earlierInfo.oldestId;
  loadEarlierBtn.disabled = true; loadEarlierBtn.textContent = '加载中…';
  try{
    // order=latest pages back from the newest by offset (the upstream has no
    // before_id); rows inside a page still come oldest-first. A run that
    // appends mid-paging shifts the window, so rows already on screen are
    // filtered out by id.
    const d = await api('/api/sessions/'+encodeURIComponent(sid)+'/messages?order=latest&offset='+_earlierInfo.offset+'&limit='+CACHE_PAGE);
    if(epoch!==viewEpoch) return;
    const returned = (d.data||[]).length;
    const rows = (d.data||[]).filter(r => !oldest || r.id < oldest);
    _earlierInfo.offset += CACHE_PAGE;
    if(!rows.length){
      _earlierInfo.hasEarlier = returned >= CACHE_PAGE;   // all-duplicate page but more may exist further back
      updateLoadEarlierBtn();
      if(!_earlierInfo.hasEarlier) toast('已加载到最早的消息');
      return;
    }
    const oldScroll = chat.scrollTop, oldHeight = chat.scrollHeight;
    await prependLoadedRows(sid, rows, epoch);
    if(epoch!==viewEpoch) return;
    chat.scrollTop = oldScroll + (chat.scrollHeight - oldHeight);   // keep the viewport anchored
    _earlierInfo = { hasEarlier: returned >= CACHE_PAGE, oldestId: rows[0].id, offset: _earlierInfo.offset };
    updateLoadEarlierBtn();
  }catch(e){ if(epoch===viewEpoch) addNote('加载更早消息失败: '+e.message); }
  finally{ loadEarlierBtn.disabled=false; if(loadEarlierBtn.textContent==='加载中…')loadEarlierBtn.textContent='↑ 加载更早'; }
};
// Render an OLDER page above the current content (mirror of renderLoadedRows,
// prepending in oldest-first order so the timeline stays chronological).
function prependLoadedRows(sid, rows, epoch){
  const paint = ++_paintId;
  const alive = () => epoch === viewEpoch && paint === _paintId;
  const resMap = toolResultMap(rows);
  const rawRows = rows.map(m=>{
    if(typeof m.content==='string') return m.content;
    if(Array.isArray(m.content)) return m.content.map(x=>x.type==='text'?x.text:(x.type==='image_url'?'[screenshot]':JSON.stringify(x))).join('\n');
    return m.content==null?'':JSON.stringify(m.content);
  });
  const allIds=[];
  for(const raw of rawRows) for(const id of attachmentIds(raw)) if(!allIds.includes(id)) allIds.push(id);
  return Promise.all([
    allIds.length?fetchAttachmentMap(allIds).catch(()=>({})):{},
  ]).then(([attMap])=>{
    if(!alive())return;
    const first = chat.firstChild;
    const box = document.createDocumentFragment();
    let lastDay='';
    const dayKey=ts=>{ if(!ts)return ''; const d=new Date(ts*1000); return d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate(); };
    for(let ri=0;ri<rows.length;ri++){
      const m=rows[ri], raw0=rawRows[ri];
      const dk=dayKey(m.timestamp);
      if(dk && dk!==lastDay){
        lastDay=dk;
        const sep=document.createElement('div');sep.className='day-sep';
        sep.textContent=new Date(m.timestamp*1000).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric'});
        box.appendChild(sep);
      }
      if(m.role==='user'){
        const ids=attachmentIds(raw0);
        let raw=raw0.replace(/\[图片 (uploads\/[^\s\]]+)\]/g,(mm,u)=>{return '';});
        const clean=cleanStoredUserText(raw);
        let html=clean?md(clean):'';
        for(const id of ids) html+=attachmentHtml(attMap[id]);
        box.appendChild(buildMsgEl('user',html||'（附件）',null,null,m.timestamp).d);
      }else if(m.role==='assistant'){
        const tools=(m.tool_calls||[]).map(t=>t.function?t.function.name:'?');
        const content=typeof m.content==='string'?m.content:'';
        if(content||tools.length){
          const built=buildMsgEl('assistant',applyFileButtons(md(content),content)||'(工具调用)',tools,null,m.timestamp);
          bindRendered(built.d);
          if(m.reasoning) makeThinkBox(built.body,m.reasoning,true);
          const tcb=buildToolCallsBlock(m.tool_calls,resMap); if(tcb) built.d.appendChild(tcb);
          box.appendChild(built.d);
        }
      }
    }
    chat.insertBefore(box, first);
  });
}

// Render one transcript page into the chat pane (extracted from openSession so
// the cached fast path and the network path share one renderer).
// _paintId serialises overlapping paints: when openSession paints the cached
// rows and then repaints after the delta check, the older paint's still-pending
// attachment fetch must not append its bubbles on top of the newer render.
let _paintId = 0;
function renderLoadedRows(sid, rows, epoch){
  const paint = ++_paintId;
  const alive = () => epoch === viewEpoch && paint === _paintId;
  const resMap = toolResultMap(rows);
  const lastUserRow=rows.slice().reverse().find(m=>m.role==='user');
  window.__lastLoadedUserTime=Number(lastUserRow?.timestamp||0);
  if(window.__lastLoadedUserTime>1e12)window.__lastLoadedUserTime/=1000;
  const allIds=[];
  const rawRows=rows.map(m=>{
    if(typeof m.content==='string') return m.content;
    if(Array.isArray(m.content)) return m.content.map(x=>x.type==='text'?x.text:(x.type==='image_url'?'[screenshot]':JSON.stringify(x))).join('\n');
    return m.content==null?'':JSON.stringify(m.content);
  });
  for(const raw of rawRows) for(const id of attachmentIds(raw)) if(!allIds.includes(id)) allIds.push(id);
  const pending=Promise.all([
    allIds.length?fetchAttachmentMap(allIds).catch(()=>({})):{},
    localSessionState(sid).catch(()=>({}))
  ]).then(([attMap,st])=>{
    if(!alive())return;
    // ui-polish-20261117b: date dividers between days + chunked paint. A
    // 400-message session used to run 400 synchronous md()+KaTeX passes in one
    // tick (visible jank on open); yielding every PAINT_CHUNK rows keeps the
    // main thread responsive. `alive()` re-checked per chunk so a newer paint
    // aborts mid-flight exactly like the old whole-loop guard did.
    const PAINT_CHUNK=40;
    let lastDay='';
    _lastDayKey='';   // per-view divider state; tail appends continue from here
    const dayKey=ts=>{ if(!ts)return ''; const d=new Date(ts*1000); return d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate(); };
    const paintOne=(ri)=>{
      const m=rows[ri], raw0=rawRows[ri];
      const dk=dayKey(m.timestamp);
      if(dk && dk!==lastDay){
        lastDay=dk;
        _lastDayKey=dk;   // tail appends later must not redraw today's divider
        const sep=document.createElement('div');sep.className='day-sep';
        sep.textContent=new Date(m.timestamp*1000).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric'});
        chat.appendChild(sep);
      }
      if(m.role==='user'){
        const ids=attachmentIds(raw0);
        const oldUrls=[];
        let raw=raw0.replace(/\[图片 (uploads\/[^\s\]]+)\]/g,(mm,u)=>{oldUrls.push(u);return '';});
        const clean=cleanStoredUserText(raw);
        let html=clean?md(clean):'';
        for(const u of oldUrls) html+='<img class="attach" src="'+esc(u).replace(/"/g,'&quot;')+'">';
        for(const id of ids) html+=attachmentHtml(attMap[id]);
        addMsg('user',html||'（附件）',null,null,m.timestamp);
      }else if(m.role==='assistant'){
        const tools=(m.tool_calls||[]).map(t=>t.function?t.function.name:'?');
        const content=typeof m.content==='string'?m.content:'';
        if(content||tools.length){
          const msgEl=addMsg('assistant',applyFileButtons(md(content),content)||'(工具调用)',tools,null,m.timestamp);
          bindFileButtons(msgEl);
          if(m.reasoning) makeThinkBox(msgEl,m.reasoning,true);
          const tcb=buildToolCallsBlock(m.tool_calls,resMap); if(tcb) msgEl.parentElement.appendChild(tcb);
        }
      }
    };
    const paintAll=async()=>{
      for(let ri=0;ri<rows.length;ri++){
        if(!alive())return;
        paintOne(ri);
        if((ri+1)%PAINT_CHUNK===0 && ri+1<rows.length){
          chat.scrollTop=chat.scrollHeight;
          await new Promise(r=>requestAnimationFrame(r));   // yield the main thread
        }
      }
      if(!alive())return;
      if(st&&st.compacted_from) addNote('🗜️ 此会话由 '+String(st.compacted_from).slice(0,12)+'… 的压缩摘要接力；摘要会在下一条真实消息中自动注入一次。');
      if(ctxState.promptTokens==null&&rows.length){
        ctxState.promptTokens=Math.max(CTX_SYSTEM_EST,Math.round(estimateTokenWeight(rawRows.join('\n'))+CTX_SYSTEM_EST)); // ctxfix-20261227: rows exclude the system prompt
        ctxState.exactPrompt=false;
        renderCtx();
      }
      if(!rows.length) showWelcome();
      chat.scrollTop = chat.scrollHeight;   // open a session pinned to the latest
      const lastAssistant=rows.slice().reverse().find(m=>m.role==='assistant'&&typeof m.content==='string'&&m.content);
      if(lastAssistant) seedOutputEstimate(lastAssistant.content);
    };
    return paintAll();
  });
  return pending;
}

async function newSession(){
  const d = await api('/api/sessions', {method:'POST', body:'{}'});
  openSession(d.session.id);
}

async function showStatus(){
  if (!currentSid) { addNote('当前没有会话'); return; }
  const d = await api('/api/sessions/' + currentSid);
  const s = d.session;
  applyUsage(s);
  const used=contextUsed();
  addNote('会话 ' + s.id + '｜模型 ' + (s.model||'?') + '｜' + (s.message_count||0) + ' 条消息｜累计输入 ' +
    (s.input_tokens||0) + ' / 累计输出 ' + (s.output_tokens||0) + ' tokens' +
    (used!=null ? '｜当前上下文 ' + ((ctxState.directTotal!=null||(ctxState.exactPrompt&&ctxState.exactOutput))?'':'约 ') + fmtTok(used) + '/' + fmtTok(ctxState.maxTokens) : '') +
    '｜开始于 ' + fmtTime(s.started_at));
}

// ---- attachments (persisted on the local Agent machine) ----
const ATT_MARK_RE = /\[hermes-attachment:([A-Za-z0-9_]+)\]/g;
function attachmentIds(text){
  const out=[]; let m; ATT_MARK_RE.lastIndex=0;
  while((m=ATT_MARK_RE.exec(String(text||'')))) if(!out.includes(m[1])) out.push(m[1]);
  ATT_MARK_RE.lastIndex=0; return out;
}
async function fetchAttachmentMap(ids){
  if(!ids.length) return {};
  const d=await api('/local/attachments?ids='+encodeURIComponent(ids.join(',')));
  const map={}; for(const a of (d.data||[])) map[a.id]=a; return map;
}
function attachmentHtml(a){
  if(!a) return '<div class="local-attachment"><div class="meta"><div class="name">📎 本地附件已不存在</div></div></div>';
  const u=esc(a.media_url||('/media/'+encodeURIComponent(a.id))).replace(/"/g,'&quot;');
  const name=esc(a.filename||'附件');
  const mime=String(a.mime||'');
  if(mime.startsWith('image/')) return '<a href="'+u+'" target="_blank" rel="noopener"><img class="media-image" loading="lazy" src="'+u+'" alt="'+name+'"></a>';
  if(mime.startsWith('video/')) return '<video class="media-video" controls playsinline preload="metadata" src="'+u+'"></video>';
  if(mime.startsWith('audio/')) return '<div class="audio-player"><span>🎵 '+name+'</span><audio controls preload="none" src="'+u+'"></audio></div>';
  return '<div class="local-attachment"><span>📄</span><div class="meta"><div class="name">'+name+'</div><div class="sub">'+esc(mime||'文件')+' · '+fmtSize(a.size||0)+'</div></div></div>';
}
function cleanStoredUserText(raw){
  return String(raw||'')
    .replace(ATT_MARK_RE,'')
    .replace(/\[附件[^\]\n]*本机路径\]\s*[^\n]*/g,'')
    .replace(/\[图片附件[^\]\n]*本机路径\]\s*[^\n]*/g,'')
    .replace(/\[screenshot\]/g,'')
    .trim();
}

document.getElementById('attach').onclick = () => document.getElementById('file').click();
async function addFiles(files){
  if(!authenticated){ setStatus('⚠ 请先登录'); document.getElementById('keyrow').classList.add('open'); return; }
  for (const f of files) {
    if (!f) continue;
    if (f.size > 1024*1024*1024) { addNote('⚠ 文件 ' + (f.name||'粘贴文件') + ' 超过 1GB，已跳过'); continue; }
    const isImage = /^image\//.test(f.type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || '');
    const isAudio = /^audio\//.test(f.type)||/\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i.test(f.name||'');
    const isVideo = /^video\//.test(f.type)||/\.(mp4|webm|mov|m4v)$/i.test(f.name||'');
    let dataUrl=null;
    if(isImage){
      dataUrl=await new Promise((res,rej)=>{const rd=new FileReader();rd.onload=()=>res(rd.result);rd.onerror=rej;rd.readAsDataURL(f);});
    }
    try {
      // ui-polish-20261117e: XHR instead of fetch so we get upload progress
      // events (fetch has none). Bytes go up exactly as-is — no compression.
      const j=await new Promise((res,rej)=>{
        const xhr=new XMLHttpRequest();
        xhr.open('POST','/upload');
        xhr.withCredentials=true;
        xhr.setRequestHeader('Content-Type','application/octet-stream');
        xhr.setRequestHeader('X-Filename',encodeURIComponent(f.name||'attachment.bin'));
        xhr.setRequestHeader('X-Mime-Type',f.type||'application/octet-stream');
        xhr.setRequestHeader('X-Session-Id',currentSid||'');
        const label=(f.name||'粘贴文件');
        xhr.upload.onprogress=(ev)=>{
          if(!ev.lengthComputable)return;
          const pct=Math.round(ev.loaded/ev.total*100);
          if(pct<100) setStatus('⬆ '+label+' '+pct+'%');
        };
        xhr.onload=()=>{
          let parsed=null; try{ parsed=JSON.parse(xhr.responseText); }catch(e){}
          if(xhr.status>=200&&xhr.status<300&&parsed) res(parsed);
          else rej(new Error((parsed&&parsed.error)||('HTTP '+xhr.status)));
        };
        xhr.onerror=()=>rej(new Error('网络错误'));
        xhr.onabort=()=>rej(new Error('已取消'));
        xhr.send(f);
      });
      attachments.push({
        id:j.id,name:j.filename,size:j.size,mime:j.mime,path:j.path,url:j.media_url,
        isImage,isAudio,isVideo,dataUrl,
        previewUrl:(!isImage && (isAudio||isVideo))?URL.createObjectURL(f):null
      });
    } catch(err) {
      addNote('⚠ 本地附件保存失败（不会发送未持久化文件）：' + (f.name||'文件') + ' · ' + (err.message||err));
    }
    renderAttachments();
  }
}
document.getElementById('file').onchange = async (e) => { await addFiles(e.target.files); e.target.value=''; };

// ---- ui-polish-20261117f: whole-window drag & drop upload ----
// Files dragged anywhere into the page join the composer the same way 📎/paste
// does (addFiles uploads original bytes — no compression). dragenter/leave are
// counted because dragover fires continuously and enter/leave fires for every
// child element crossing.
const dropzone = document.getElementById('dropzone');
let _dragDepth = 0;
const _hasFiles = ev => {
  const dt = ev.dataTransfer;
  if (!dt) return false;
  if (Array.from(dt.types || []).includes('Files')) return true;
  return false;
};
window.addEventListener('dragenter', ev => {
  if (!_hasFiles(ev) || !authenticated) return;
  ev.preventDefault();
  _dragDepth++;
  dropzone.hidden = false;
});
window.addEventListener('dragover', ev => {
  if (!_hasFiles(ev) || !authenticated) return;
  ev.preventDefault();
  try { ev.dataTransfer.dropEffect = 'copy'; } catch(e){}
});
window.addEventListener('dragleave', ev => {
  if (!_hasFiles(ev)) return;
  _dragDepth = Math.max(0, _dragDepth - 1);
  if (!_dragDepth) dropzone.hidden = true;
});
window.addEventListener('drop', async ev => {
  if (!_hasFiles(ev)) return;
  ev.preventDefault();
  _dragDepth = 0; dropzone.hidden = true;
  if (!authenticated) return;
  await addFiles(ev.dataTransfer.files);
});
input.addEventListener('paste', async (e) => {
  const items=e.clipboardData&&e.clipboardData.items?e.clipboardData.items:[]; const files=[];
  for(const it of items){ if(it.kind==='file'){const f=it.getAsFile();if(f)files.push(f);} }
  if(files.length){e.preventDefault();await addFiles(files);addNote('📎 已保存 '+files.length+' 个本地附件');}
});
function renderAttachments(){
  attrow.innerHTML='';
  attachments.forEach((a,i)=>{
    const el=document.createElement('div'); el.className='att';
    const preview=a.isImage&&a.dataUrl?'<img src="'+a.dataUrl+'">':(a.isAudio?'🎵':a.isVideo?'🎬':'📄');
    el.innerHTML=preview+' '+esc(a.name)+' <span class="x" data-i="'+i+'">✕</span>';
    el.querySelector('.x').onclick=()=>{if(a.previewUrl)URL.revokeObjectURL(a.previewUrl);attachments.splice(i,1);renderAttachments();};
    attrow.appendChild(el);
  });
}

// ---- send + automatic context compaction ----
function appendRunNote(body,text){ const d=document.createElement('div');d.className='tools';d.textContent=text;body.appendChild(d); }
async function parseSseResponse(resp,onEvent){
  if(!resp.ok) throw new Error('HTTP '+resp.status+' '+(await resp.text()).slice(0,200));
  if(!resp.body) throw new Error('浏览器不支持流式响应');
  // ui-polish-20261117: eventId was never declared here — in sloppy mode it
  // silently became a GLOBAL shared by every stream (a stale cursor from one
  // session could leak into another). Now local to this parse.
  let eventId=0;
  const reader=resp.body.getReader(), dec=new TextDecoder(); let buf='';
  while(true){
    const {done,value}=await reader.read(); if(done)break;
    buf+=dec.decode(value,{stream:true});
    const parts=buf.split(/\r?\n\r?\n/); buf=parts.pop();
    for(const part of parts){
      let ev='',data='';
      for(const line of part.split(/\r?\n/)){
        if(line.startsWith('id:')) eventId=Number(line.slice(3).trim())||0;
        else if(line.startsWith('event:')) ev=line.slice(6).trim();
        else if(line.startsWith('data:')) data+=(data?'\n':'')+line.slice(5).trim();
      }
      if(!data)continue; let j={}; try{j=JSON.parse(data);}catch(e){continue;}
      if(ev==='usage.updated') applyUsage(j,{allowSamePrompt:true});
      else if(ev!=='run.completed'){
        if(j.usage) applyUsage(j.usage,{allowSamePrompt:true});
        if(j.last_input_tokens!=null||j.last_output_tokens!=null||j.context_tokens!=null) applyUsage(j,{allowSamePrompt:true});
      }
      await onEvent(ev,j,eventId);
    }
  }
}

// Disconnecting a page only closes the subscription, never the upstream job.
function detachStream(){
  if(aborter) aborter.abort();
  aborter=null; activeJob=null; streaming=false; stopCtxPolling();
  document.getElementById('send').style.display='inline-block';
  document.getElementById('send').textContent='发送';
  document.getElementById('stop').style.display='none';
  renderCtx();
}

async function resumeActiveJob(epoch){
  if(!currentSid || epoch !== viewEpoch || recoveryBusy)return;
  recoveryBusy=true;
  const agent=currentAgent, sid=currentSid;
  try {
    const r=await api('/local/streams/active?agent='+encodeURIComponent(agent)+'&sid='+encodeURIComponent(sid));
    if(epoch!==viewEpoch || agent!==currentAgent || sid!==currentSid)return;
    if(r.job){
      // The backend may persist the user turn only after the assistant finishes.
      // Recover its optimistic bubble from the durable stream when absent.
      const lastHistoryUser=Number(window.__lastLoadedUserTime||0);
      const submittedAt=Number(r.job.created||0);
      const hasUserInHistory=lastHistoryUser>submittedAt-3;

      const empty=chat.querySelector('.toolnote');
      chat.querySelector('.welcome')?.remove();
      // Do not lock recoveryBusy for the entire lifetime of this stream.
      attachStream(r.job.id, epoch, !hasUserInHistory).catch(err=>{if(epoch===viewEpoch)addNote('订阅失败：'+err.message);});
    }
  }catch(e){if(epoch===viewEpoch)addNote('流式恢复检查失败：'+e.message);}
  finally{recoveryBusy=false;}
}

async function attachStream(jobId, epoch, restoreUser=false){
  if(epoch!==viewEpoch) return;
  detachStream();
  activeJob=jobId; streaming=true;
  aborter=new AbortController();
  const signal=aborter.signal;
  const sid=currentSid, agent=currentAgent;
  const tailMaxAtStart=_tailMaxId;   // last DB row the view accounted for BEFORE this turn (reconcile anchor)
  chat.querySelector('.welcome')?.remove();
  const body=addMsg('assistant','',null,null,Date.now()/1000);
  const renderer=makeStreamRenderer(body), msgEl=body.parentElement;
  let streamText='', thinkTT=null, thinkBox=null, cursor=0, done=false, retries=0, insertedUser=false;
  let insertedUserEl=null, terminalReason='', drained=false;
  // live tool-call ledger: one <details> on the .msg, one .tc-item per call, closed in order
  let liveTools=null, openTc=[];
  // pending approval cards for THIS stream run (replay-safe: rebuilt per attachStream)
  let apprCards=[];
  const settleAppr = (label) => { for(const a of apprCards) a.settle(label); apprCards=[]; };
  const toolNote=addNote('⏳ Agent 正在处理…');
  // ui-polish-20261117: big self-hosted contexts can prefill for minutes; show
  // an elapsed clock until the first token so the page doesn't look frozen.
  const t0=Date.now(); let firstTok=false;
  const waitTimer=setInterval(()=>{
    if(firstTok)return;
    const s=Math.round((Date.now()-t0)/1000);
    toolNote.textContent='⏳ Agent 正在处理…等待首字 '+s+'s'+(s>=60?'（大会话预填充较慢，属正常）':'');
  },1000);
  // send stays visible during a run: clicking it (or Enter) enqueues the
  // message instead of dropping it — hiding it left mobile with no queue entry
  document.getElementById('send').textContent='排队';
  document.getElementById('stop').style.display='inline-block';

  setStatus('生成中…');statusbar.textContent='';startCtxPolling();renderCtx();
  try {
    while(!done && !signal.aborted && epoch===viewEpoch){
      try {
        const response=await fetch('/local/streams/events?job='+encodeURIComponent(jobId)+'&after='+cursor,
          {credentials:'same-origin',cache:'no-store',signal});
        await parseSseResponse(response, async(ev,j,eventId)=>{
          if(signal.aborted || epoch!==viewEpoch)return;
          if(eventId)cursor=Math.max(cursor,eventId);
          if(ev==='client.user' && restoreUser && !insertedUser){
            const text=cleanStoredUserText(String(j.text||''));
            const user=addMsg('user',md(text)||'（附件）',null,null,Date.now()/1000).parentElement;
            chat.insertBefore(user,msgEl);
            insertedUser=true; insertedUserEl=user;
          }else if(ev==='assistant.delta'&&j.delta){streamText+=j.delta;firstTok=true;addEstimatedOutput(j.delta);renderer.update(streamText);}
          else if(ev==='reasoning.delta'&&j.text){
            if(!thinkTT){const r=makeThinkBox(msgEl,'',true);thinkTT=r.tt;thinkBox=r.box;}
            thinkTT.textContent+=j.text;
            if(atBottom()) chat.scrollTop=chat.scrollHeight;
          }
          else if(ev==='tool.progress'&&j.tool_name==='_thinking'){
            if(!thinkTT){const r=makeThinkBox(msgEl,'思考中…',true);thinkTT=r.tt;thinkBox=r.box;}
          }else if(ev==='tool.started'){
            if(thinkTT&&thinkBox)thinkBox.classList.add('collapsed');
            toolNote.textContent='🔧 '+(j.tool_name||'工具')+(j.preview?'：'+String(j.preview).slice(0,80):'');
            if(!liveTools){liveTools=document.createElement('details');liveTools.className='toolcalls';
              const sum=document.createElement('summary');sum.textContent='🔧 工具调用';liveTools.appendChild(sum);
              msgEl.appendChild(liveTools);}
            const item=liveToolItem(j); openTc.push({el:item,name:j.tool_name||'工具'}); liveTools.appendChild(item);
          }else if(ev==='tool.completed'||ev==='tool.failed'){
            const t=openTc.find(x=>x.name===(j.tool_name||'工具')&&x.head!=='done');
            const headEl=t&&t.el.querySelector('.tc-head');
            if(headEl)headEl.textContent=(ev==='tool.failed'?'❌ ':'✅ ')+(j.tool_name||'工具');
            if(t)t.head='done';
            // the agent thread blocks while an approval is pending; any tool settling
            // means the prompt was resolved (our tap — idempotent — or another surface)
            settleAppr('已在其他端处理');
          }else if(ev==='approval.request'){
            apprCards.push(makeApprovalCard(msgEl, j, ()=>{
              if(toolNote.textContent==='⚠️ 等待你的审批')toolNote.textContent='⏳ Agent 正在处理…';
            }));
            toolNote.textContent='⚠️ 等待你的审批';
            setStatus('等待审批…');
            if(atBottom()) chat.scrollTop=chat.scrollHeight;
          }else if(ev==='assistant.commentary'&&j.text){
            if(!j.already_streamed){streamText+=j.text+'\n';addEstimatedOutput(j.text+'\n');renderer.update(streamText);}
          }else if(ev==='run.failed' || ev==='gateway.interrupted'){
            terminalReason='failed';
            settleAppr('审批已过期');
            renderer.update(streamText,true);
            appendRunNote(body,'⚠ '+(j.error||'生成中断'));
            setStatus('已中断');done=true;
          }else if(ev==='run.cancelled'){
            terminalReason='cancelled';
            settleAppr('审批已过期');
            renderer.update(streamText,true);appendRunNote(body,'⏹ 已停止');setStatus('已停止');done=true;
          }else if(ev==='run.completed'){
            terminalReason='completed';
            settleAppr('审批已过期');
            renderer.update(streamText,true);
            setModelBadgeForRun(j.runtime);   // effective provider/model from the run
            if(j.runtime&&j.runtime.model&&sid)_storedModel.set(sid,j.runtime.model);
            if(j.runtime&&j.runtime.model){ _ctxMaxKey=ctxMaxKeyFor(j.runtime.provider||'',j.runtime.model); refreshCtxMaxFor(j.runtime.provider||'',j.runtime.model,{force:true}); }
            const u=j.usage||{}, inTok=u.input_tokens||u.prompt_tokens||0, outTok=u.output_tokens||u.completion_tokens||0;
            const beforeOut=ctxState.outputTokens,got=applyUsage(u,{allowSamePrompt:true});
            if(got.out==null){ctxState.outputTokens=beforeOut;ctxState.exactOutput=false;renderCtx();}
            statusbar.textContent='tokens: 累计输入 '+inTok+' / 累计输出 '+outTok;
            setStatus('完成');done=true;
            if(thinkTT)fillRealReasoning(sid,thinkTT,thinkBox);
          }
        });
        // A finished event log ends normally. An unexpected network EOF is safe to retry.
        if(!done){
          const state=await api('/local/streams/active?agent='+encodeURIComponent(agent)+'&sid='+encodeURIComponent(sid));
          if(!state.job){
            // The job is no longer active, but this page's cursor may be BEHIND
            // its event log (the job finished between our last event fetch and
            // this check). Do ONE more replay pass from the cursor so the tail
            // events (run.completed + any late deltas) are not missed; only
            // conclude "已同步" after that drain comes back without a terminal.
            if(!drained){ drained=true; }
            else { terminalReason='synced'; done=true; setStatus('已同步'); }
          }
        }
        retries=0;
      }catch(e){
        if(signal.aborted || epoch!==viewEpoch)break;
        retries++;
        setStatus('连接中断 · 重连中');
        toolNote.textContent='↻ 正在重新订阅流式输出（Agent 仍在运行）…';
        await new Promise(resolve=>setTimeout(resolve,Math.min(8000,800*2**Math.min(retries,4))));
      }
    }
  }finally{
    clearInterval(waitTimer);
    // ui-polish-20261117: if this tab is in the background, mark it finished.
    // Only for the CURRENT view's own run — switching sessions aborts the
    // attachStream without ending the upstream job, and must not flash.
    // (capture BEFORE detachStream(): it nulls activeJob)
    const isCurrentRun = epoch===viewEpoch && activeJob===jobId;
    if(isCurrentRun){
      renderer.update(streamText,true);toolNote.remove();
      detachStream();refreshContextUsage({silent:true});loadSessions();
      tailResyncAfterStream(sid, {streamText, terminal:terminalReason, tailMaxAtStart, assistantEl:msgEl, userEl:insertedUserEl});   // reconcile the view against the DB (fills rows the stream never painted)
      flushQueue();   // ui-polish-20261117d: auto-send anything queued for this session
    }
    if(isCurrentRun){
      const endLabel = done ? '✅ 回复完成' : '⏹ 运行结束';
      flashTitle(endLabel);
      // desktop notification for a backgrounded tab (opt-in checkbox + permission)
      notifyDone(endLabel, sessionTitleFor(sid) || clipText(streamText.replace(/\s+/g,' ').trim(), 90));
    }
  }
}

async function send(force){
  const text=input.value.trim();
  if(!text&&!attachments.length)return;
  if(!authenticated){setStatus('⚠ 请先登录');document.getElementById('keyrow').classList.add('open');return;}
  if(force!==true && (streaming||compactionInProgress||submitting)){
    // ui-polish-20261117d: while a run is in flight, Enter queues the message
    // (per session, in-memory) instead of dropping it; flushed automatically
    // when that run ends.
    enqueueSend(text);
    return;
  }
  if(text==='/new'){input.value='';newSession().catch(e=>addNote(e.message));return;}
  if(text==='/status'){input.value='';showStatus().catch(e=>addNote(e.message));return;}
  if(text==='/compact'){input.value='';compactSession(true).catch(e=>addNote('压缩失败: '+e.message));return;}

  submitting=true; // Guard the entire asynchronous preparation, not just POST.
  rememberSend(text);
  const wasEditing=editingMsgEl; clearEditResend();  // ui-polish-20261117
  input.value=''; resizeComposer();
  if(currentSid){try{localStorage.removeItem(draftKey(currentSid));}catch(e){}}  // ui-polish-20261117
  const currentAttachments=attachments.slice();
  let userHtml=md(text)||'';
  for(const a of currentAttachments){
    userHtml+=attachmentHtml({id:a.id,filename:a.name,size:a.size,mime:a.mime,media_url:a.url});
  }
  chat.querySelector('.welcome')?.remove();
  const stick = atBottom();
  const userBody = addMsg('user',userHtml||'（附件）',null,null,Date.now()/1000);
  const userEl = userBody.closest('.msg');
  if(wasEditing)toast('已重发（原消息保留在记录中）');  // ui-polish-20261117
  if (stick) chat.scrollTop = chat.scrollHeight;   // always follow my own message

  const images=currentAttachments.filter(a=>a.isImage);
  const attachmentText=currentAttachments.map(a=>{
    const label=a.isImage?'图片附件':'附件';
    return '[hermes-attachment:'+a.id+']\n['+label+' '+a.name+'｜本机路径] '+a.path;
  }).join('\n');
  const visibleFullText=(text?text+'\n':'')+attachmentText;

  let state={};
  try{state=await localSessionState(currentSid);}catch(e){}
  const pendingBootstrap=state&&state.pending&&state.bootstrap?String(state.bootstrap):'';
  const agentFullText=pendingBootstrap
    ? '[会话压缩接力上下文：以下摘要是之前会话的已知事实，请直接延续，不要复述摘要]\n'+pendingBootstrap+'\n\n[当前用户消息]\n'+visibleFullText
    : visibleFullText;

  let msg;
  if(images.length){
    msg=[];
    if(agentFullText.trim())msg.push({type:'text',text:agentFullText.trim()});
    for(const a of images)msg.push({type:'image_url',image_url:{url:a.dataUrl}});
  }else msg=agentFullText.trim()||'（见附件）';

  beginEstimatedTurn(agentFullText,images.length);
  attachments=[]; renderAttachments();
  for(const a of currentAttachments) if(a.previewUrl) URL.revokeObjectURL(a.previewUrl);

  const effort=currentEffort(),sendBody={message:msg}; if(effort)sendBody.model_options={reasoning_effort:effort};
  // model choice: sending model+provider+require_model_lock makes the gateway
  // persist the pick on the session row (browser_model_lock). The lock is only
  // sent while the user has an explicit selection; the persisted lock then
  // carries later turns on its own (see echoSessionModel).
  const modelChoice=currentModelChoice();
  const sid=currentSid;
  if(modelChoice){
    sendBody.model=modelChoice.model;
    if(modelChoice.provider)sendBody.provider=modelChoice.provider;
    sendBody.require_model_lock=true;
    if(sid)_storedModel.set(sid,modelChoice.model);
    _ctxMaxKey=ctxMaxKeyFor(modelChoice.provider,modelChoice.model);
  }
  const agent=currentAgent;
  let requestAccepted=false;
  try {
    const result=await api('/local/streams',{method:'POST',body:JSON.stringify({agent,session_id:sid,request:sendBody,user_preview:text || (currentAttachments.length?'（附件）':'')})});
    requestAccepted=true;
    if(pendingBootstrap){
      saveLocalSessionState(sid,{
        compacted_from:state.compacted_from||'',created_at:state.created_at||Date.now()/1000,
        pending:false,summary_preview:pendingBootstrap.slice(0,1200)
      }).catch(()=>{});
    }
    const job=result.job_id;
    if(currentAgent===agent && currentSid===sid) await attachStream(job, ++viewEpoch);
  }catch(e){
    if(currentAgent===agent && currentSid===sid){
      addNote('⚠ 发送失败：'+e.message);setStatus('发送失败');
      // ui-polish-20261117f: the request never got accepted — roll the message
      // back instead of letting it evaporate: drop the optimistic bubble and
      // restore text+attachments into the composer (only if untouched since).
      if(!requestAccepted){
        userEl?.remove();
        if(!input.value.trim() && !attachments.length){
          input.value=text; resizeComposer();
          attachments=currentAttachments; renderAttachments();
          if(currentSid){try{input.value?localStorage.setItem(draftKey(currentSid),input.value):localStorage.removeItem(draftKey(currentSid));}catch(err){}}
          toast('已退回输入框');
        }
      }
    }
    if(pendingBootstrap&&!requestAccepted) saveLocalSessionState(sid,state).catch(()=>{});
    // HTTP 409 means an upstream task is already running; attach, don't send twice.
    if(String(e.message).includes('409') && currentAgent===agent && currentSid===sid) await resumeActiveJob(viewEpoch);
  }finally{submitting=false;}

}

const COMPACT_PROMPT=`请为“迁移到一个全新会话”生成一份高密度上下文交接摘要。只输出摘要本身，不要解释任务，也不要向用户提问。\n\n必须保留：\n1. 当前目标、已完成工作、下一步待办；\n2. 用户明确偏好、约束、禁止事项；\n3. 已确认的重要事实、数值、配置、接口、命令；\n4. 所有仍然有用的本机文件路径、附件路径、项目目录；\n5. 关键技术决策及原因、已发现的 bug/风险；\n6. 最近几轮对继续工作有直接影响的上下文。\n\n删除：寒暄、重复解释、已经失效的尝试、无关的中间过程。\n用清晰的 Markdown 分节，尽量控制在 4000~7000 中文字以内。摘要应让一个没有看到旧对话的同一 Agent 可以直接继续工作。`;
const autoCompactedSessions=new Set(Object.keys(loadCompactGuard()));
async function compactSession(manual=false){
  if(streaming||compactionInProgress||!currentSid)return;
  compactionInProgress=true;compactBtn.disabled=true;
  const oldSid=currentSid; const note=addNote('🗜️ 正在生成会话交接摘要…'); setStatus('压缩上下文…');
  markCompactAttempt(oldSid);
  let summary='';
  try{
    const resp=await fetch('/api/sessions/'+oldSid+'/chat/stream?agent='+encodeURIComponent(currentAgent),{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:COMPACT_PROMPT,model_options:{reasoning_effort:'medium'}})});
    await parseSseResponse(resp,async(ev,j)=>{
      if(ev==='assistant.delta'&&j.delta){summary+=j.delta;note.textContent='🗜️ 正在压缩… '+fmtTok(estimateTokens(summary))+' tokens';}
      else if(ev==='assistant.commentary'&&j.text&&!j.already_streamed)summary+=j.text+'\n';
      else if(ev==='run.failed')throw new Error(j.error||'压缩摘要生成失败');
    });
    summary=summary.trim(); if(summary.length<80)throw new Error('压缩摘要为空或过短');
    const created=await api('/api/sessions',{method:'POST',body:'{}'}); const newSid=created.session.id;
    await saveLocalSessionState(newSid,{bootstrap:summary,pending:true,compacted_from:oldSid,created_at:Date.now()/1000});
    autoCompactedSessions.add(oldSid); currentSid=newSid;if(!_slugMode)localStorage.setItem(agentSessionKey(currentAgent),newSid);
    // queued messages addressed to the old session belong to the continuing
    // conversation — carry them over so they aren't stranded in a closed tab
    let _carried=0;
    for(const q of _sendQueue) if(q.sid===oldSid){ q.sid=newSid; _carried++; }
    if(_carried){ renderQueueStrip(); queuePersist(); }
    resetCtx(); await openSession(newSid);
    addNote('✅ 已压缩到新会话。下一条真实消息会自动携带交接摘要一次，之后不再重复注入。');
    setStatus('压缩完成');
  }finally{
    note.remove();compactionInProgress=false;compactBtn.disabled=false;renderCtx();
  }
}
async function maybeAutoCompact(){
  if(!autoCompactEl.checked||streaming||compactionInProgress||!currentSid||autoCompactedSessions.has(currentSid))return;
  if(loadCompactGuard()[currentSid])return; // persisted 6h cooldown survives reloads
  const used=contextUsed(),max=effectiveCtxMax();if(used==null||used/max*100<AUTO_COMPACT_THRESHOLD)return;
  const sid=currentSid; autoCompactedSessions.add(sid);
  try{await compactSession(false);}catch(e){
    // No re-arm: failed auto-compaction stays suppressed for this session and,
    // after a failure, auto-compaction is switched off entirely until the user
    // re-enables it by hand. (Root cause of the 49x COMPACT_PROMPT spam.)
    addNote('⚠ 自动压缩失败：'+e.message);setStatus('自动压缩失败');
    autoCompactEl.checked=false;localStorage.setItem('hermes_auto_compact','0');
    addNote('⚠ 已自动关闭“自动压缩”开关，可手动点击压缩按钮或重新勾选。');
  }
}
compactBtn.onclick=()=>compactSession(true).catch(e=>addNote('压缩失败: '+e.message));

document.getElementById('send').onclick = () => send();
document.getElementById('stop').onclick = async () => {
  if(!activeJob)return;
  const jid=activeJob;
  document.getElementById('stop').disabled=true;
  try{await api('/local/streams/'+encodeURIComponent(jid)+'/cancel',{method:'POST',body:'{}'});setStatus('正在停止…');}
  catch(e){addNote('停止失败：'+e.message);}
  finally{document.getElementById('stop').disabled=false;}
};
document.getElementById('newchat').onclick = ev => {
  // Ctrl/Cmd+click: new session in a NEW tab (gateway /open?op=new mints the
  // slug and 302s); plain click keeps the in-tab behaviour.
  if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); openUrlNewTab(newTabOpenUrl('op=new')); return; }
  newSession().catch(e=>addNote(e.message));
  if (window.innerWidth <= 760) document.getElementById('sidebar').classList.remove('open');
};
const sidebar = document.getElementById('sidebar');
const overlay = document.getElementById('overlay');
function closeSidebar(){ sidebar.classList.remove('open'); overlay.classList.remove('open'); }
document.getElementById('menu').onclick = () => { const open = sidebar.classList.toggle('open'); overlay.classList.toggle('open',open); };
overlay.onclick = closeSidebar;
document.getElementById('settingsToggle').onclick = () => document.getElementById('keyrow').classList.toggle('open');
document.addEventListener('keydown', e => { if(e.key==='Escape'){closeLightbox();closeSidebar();showAgentDialog(false);showHelpDialog(false);document.getElementById('keyrow').classList.remove('open');if(!msgSearchBar.hidden)setMsgSearchVisible(false);} });
// ui-polish-20261117: Ctrl/Cmd+K focuses the sidebar search (and opens the
// drawer on mobile), so jumping between sessions needs no mouse.
// ui-polish-20261117g: if the sidebar is collapsed (◧ / html.side-hidden),
// ssearch is display:none and focus() silently no-ops — that looked like
// "Ctrl+K does nothing". Un-hide first, then focus.
document.addEventListener('keydown', e => {
  if((e.ctrlKey||e.metaKey) && (e.key==='k'||e.key==='K')){
    e.preventDefault();
    if(window.innerWidth<=760){sidebar.classList.add('open');overlay.classList.add('open');}
    else if(document.documentElement.classList.contains('side-hidden')){
      document.documentElement.classList.remove('side-hidden');
      try{localStorage.setItem('hermes_side_hidden','0');}catch(err){}
      const st=document.getElementById('sideToggle'); st.setAttribute('aria-expanded','true'); st.title='隐藏会话列表';
    }
    const s=document.getElementById('ssearch'); s.focus(); s.select();
  }
});
// ui-polish-20261117g: Ctrl/Cmd+F opens the in-session search instead of the
// browser's native find (which can't see our markdown-rendered bubbles well);
// ? toggles the shortcut cheat sheet whenever the user isn't typing.
document.addEventListener('keydown', e => {
  if((e.ctrlKey||e.metaKey) && (e.key==='f'||e.key==='F')){
    if(currentSid && authenticated){ e.preventDefault(); setMsgSearchVisible(true); }
    return;
  }
  if(e.key==='?' && !e.ctrlKey && !e.metaKey && !e.altKey){
    const t=e.target;
    const typing = t && (t.tagName==='INPUT' || t.tagName==='TEXTAREA' || t.tagName==='SELECT' || t.isContentEditable);
    if(!typing){ e.preventDefault(); showHelpDialog(helpOverlay.hidden); }
  }
});
const helpOverlay=document.getElementById('helpOverlay');
function showHelpDialog(show){ helpOverlay.hidden=!show; }
document.getElementById('helpBtn').onclick=()=>showHelpDialog(helpOverlay.hidden);
document.getElementById('helpClose').onclick=()=>showHelpDialog(false);
helpOverlay.addEventListener('click',e=>{if(e.target===helpOverlay)showHelpDialog(false);});
const originalOpenSession = openSession;
openSession = async function(sid){ closeSidebar(); return originalOpenSession(sid); };
function resizeComposer(){ input.style.height='48px'; input.style.height=Math.min(input.scrollHeight,180)+'px'; }
input.addEventListener('input',resizeComposer);
const isMobile = () => window.matchMedia('(max-width:760px)').matches;

/* swipe-drawer-20261114b: 触屏手势——移动端右滑打开会话列表、左滑收起回消息列表。
   用 touchstart/touchmove(非 passive)+ preventDefault + #chat touch-action:pan-y,
   防真实设备上合成器把触摸序列判为滚动后以 pointercancel 掐断(pointer 版实测不可靠);
   跟手拖拽 + 过半/甩动吸附;输入区/footer/竖向主导滑动/横向可滚代码块不劫持。 */
(function(){
  let g=null;
  const sbW=()=>Math.max(1,sidebar.getBoundingClientRect().width);
  const isOpen=()=>sidebar.classList.contains('open');
  function blocked(t,dir){
    if(!t||!t.closest)return true;
    if(t.closest('#keyrow,#agentOverlay,#confirmOverlay,input,select,textarea,audio,#attach'))return true;
    if(dir>0&&t.closest('footer'))return true;
    const pre=t.closest('pre');
    if(pre&&pre.scrollWidth>pre.clientWidth+2){
      if(dir>0&&pre.scrollLeft>2)return true;
      if(dir<0&&pre.scrollLeft<pre.scrollWidth-pre.clientWidth-2)return true;
    }
    return false;
  }
  function paint(p){
    sidebar.classList.add('dragging');
    sidebar.style.transform='translateX('+(-(sbW()*(1-p)))+'px)';
    if(p>0.02){overlay.classList.add('open');overlay.style.opacity=String(Math.min(1,p));}
  }
  function snap(c){
    sidebar.classList.remove('dragging');
    overlay.style.opacity='';
    const open=Math.abs(c.vx)>0.4?c.vx>0:c.progress>0.5; // 甩动优先,否则过半吸附
    if(open){sidebar.classList.add('open');overlay.classList.add('open');}
    else closeSidebar();
    sidebar.style.transform='';
  }
  document.addEventListener('touchstart',e=>{
    if(!isMobile())return;
    if(e.touches.length>1){g=null;return;} // 多指:放弃手势
    const t=e.touches[0];
    g={id:t.identifier,el:e.target,x0:t.clientX,y0:t.clientY,claimed:false,dir:0,progress:isOpen()?1:0,xL:t.clientX,tL:performance.now(),vx:0};
  },{passive:true});
  document.addEventListener('touchmove',e=>{
    if(!g||e.touches.length!==1||e.touches[0].identifier!==g.id)return;
    const t=e.touches[0];
    const dx=t.clientX-g.x0,dy=t.clientY-g.y0;
    if(!g.claimed){
      if(Math.abs(dx)<10&&Math.abs(dy)<10)return;
      if(Math.abs(dx)<Math.abs(dy)*1.4){g=null;return;} // 竖向为主:让位给页面滚动
      const dir=dx>0?1:-1;
      if(dir>0===isOpen()||blocked(g.el,dir)){g=null;return;}
      g.claimed=true;g.dir=dir;
    }
    e.preventDefault(); // 已接管:阻止合成器起滚动
    const now=performance.now();
    g.vx=(t.clientX-g.xL)/Math.max(1,now-g.tL);
    g.xL=t.clientX;g.tL=now;
    g.progress=Math.max(0,Math.min(1,(g.dir>0?0:1)+dx/sbW()));
    paint(g.progress);
  },{passive:false});
  document.addEventListener('touchend',e=>{
    if(!g)return;
    if(e.changedTouches&&e.changedTouches.length&&![...e.changedTouches].some(t=>t.identifier===g.id))return;
    const c=g;g=null;
    if(c.claimed)snap(c);else g=null;
  },{passive:true});
  document.addEventListener('touchcancel',()=>{
    const c=g;if(!c)return;g=null;
    if(c.claimed)snap(c); // 被系统打断也要收尾,否则抽屉卡在半途
  },{passive:true});
})();

/* sidebar-resize-20261116: 桌面端会话列表宽度可拖拽调节 + ◧ 隐藏/展开。
   宽度存 localStorage(hermes_side_w),隐藏态存 hermes_side_hidden;
   <head> 里的预置脚本在首帧前套用两者,避免闪烁。移动端 ≤760px 媒体查询里
   #resizer/#sideToggle 均不显示,#sidebar 走 absolute 抽屉,不受影响。 */
(function(){
  const SIDE_MIN=160, SIDE_DEF=276;
  const sideToggle=document.getElementById('sideToggle');
  const resizer=document.getElementById('resizer');
  const sideMax=()=>Math.max(SIDE_MIN,Math.min(800,Math.floor(window.innerWidth*0.6)));
  function savedW(){const v=parseInt(localStorage.getItem('hermes_side_w')||'',10);return (v>=SIDE_MIN)?Math.min(v,sideMax()):SIDE_DEF;}
  function applyW(w){document.documentElement.style.setProperty('--side-w',w+'px');}
  function saveW(w){applyW(w);try{localStorage.setItem('hermes_side_w',String(w));}catch(e){}}
  function curW(){return resizer.getBoundingClientRect().left;} // 视口内 sidebar 右缘 x
  applyW(savedW());
  function setHidden(h){
    document.documentElement.classList.toggle('side-hidden',h);
    sideToggle.setAttribute('aria-expanded',String(!h));
    sideToggle.title=h?'展开会话列表':'隐藏会话列表';
    try{localStorage.setItem('hermes_side_hidden',h?'1':'0');}catch(e){}
  }
  setHidden(localStorage.getItem('hermes_side_hidden')==='1');
  sideToggle.onclick=()=>setHidden(!document.documentElement.classList.contains('side-hidden'));
  resizer.ondblclick=()=>{try{localStorage.removeItem('hermes_side_w');}catch(e){}applyW(SIDE_DEF);};
  // 拖拽:用 pointer 事件(桌面鼠标;移动端 resizer 不渲染,不会与抽屉手势冲突)
  let rz=null;
  resizer.addEventListener('pointerdown',e=>{
    if(e.button!==undefined&&e.button!==0)return;
    rz={id:e.pointerId,x0:e.clientX,w0:curW()};
    resizer.setPointerCapture&&resizer.setPointerCapture(e.pointerId);
    resizer.classList.add('active');document.body.classList.add('side-resizing');
    e.preventDefault();
  });
  // move/up 挂在 window:有 pointer capture 时事件仍会冒泡到这里;
  // 没有 capture(或某些合成事件不重定向)时也能兜住,拖拽不会中途断。
  window.addEventListener('pointermove',e=>{
    if(!rz||e.pointerId!==rz.id)return;
    applyW(Math.max(SIDE_MIN,Math.min(sideMax(),rz.w0+(e.clientX-rz.x0))));
  });
  function endRz(e){
    if(!rz||(e&&e.pointerId!==rz.id))return;
    const w=parseInt(getComputedStyle(sidebar).width,10);
    rz=null;
    resizer.classList.remove('active');document.body.classList.remove('side-resizing');
    if(Number.isFinite(w))saveW(w);
  }
  window.addEventListener('pointerup',endRz);
  window.addEventListener('pointercancel',endRz);
  // 键盘微调(可选无障碍):分隔条可聚焦,←/→ 调 10px,Home 回默认
  resizer.tabIndex=0;
  resizer.onkeydown=e=>{
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      const w=Math.max(SIDE_MIN,Math.min(sideMax(),curW()+(e.key==='ArrowRight'?10:-10)));saveW(w);e.preventDefault();
    }else if(e.key==='Home'){try{localStorage.removeItem('hermes_side_w');}catch(_){}applyW(SIDE_DEF);e.preventDefault();}
  };
  // 窗口变窄时把宽度过大的侧栏夹回来(仅桌面态持久化)
  let rzT=0;
  window.addEventListener('resize',()=>{clearTimeout(rzT);rzT=setTimeout(()=>{
    if(window.innerWidth<=760)return;
    const cur=parseInt(localStorage.getItem('hermes_side_w')||'',10);
    if(Number.isFinite(cur)&&cur>sideMax())saveW(sideMax());
  },250);});
})();

// ---- ui-polish-20261117c: input history (↑/↓ recall own sent messages) ----
const _sendHistory = [];      // newest last; per page, capped
let _histIdx = -1;            // -1 = not browsing; else index from newest
function rememberSend(text){
  if(!text) return;
  if(_sendHistory[_sendHistory.length-1] !== text) _sendHistory.push(text);
  if(_sendHistory.length > 100) _sendHistory.shift();
  _histIdx = -1;
}
input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isMobile()) { e.preventDefault(); send(); }
  // ↑ on an empty box (or already browsing) walks back through sent messages;
  // ↓ walks forward. Never hijack ↑ inside multi-line edits.
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.isComposing && !e.ctrlKey && !e.metaKey) {
    const browsing = _histIdx >= 0;
    const emptyish = !input.value.trim() || browsing;
    const caretTop = input.selectionStart === 0 && input.selectionEnd === 0;
    if (e.key === 'ArrowUp' && _sendHistory.length && emptyish && (browsing || caretTop || input.value.split('\n').length === 1)) {
      e.preventDefault();
      _histIdx = Math.min(_histIdx + 1, _sendHistory.length - 1);
      input.value = _sendHistory[_sendHistory.length - 1 - _histIdx]; resizeComposer();
    } else if (e.key === 'ArrowDown' && browsing) {
      e.preventDefault();
      _histIdx--;
      input.value = _histIdx >= 0 ? _sendHistory[_sendHistory.length - 1 - _histIdx] : '';
      resizeComposer();
    }
  }
});

// Agent connection management. API credentials are saved only on the gateway.
const agentOverlay=document.getElementById('agentOverlay');
function agentName(id){return agentCatalog.find(a=>a.id===id)?.name||id;}
function showAgentDialog(show){agentOverlay.hidden=!show;if(show)renderAgentList();}
document.getElementById('manageAgents').onclick=()=>showAgentDialog(true);
document.getElementById('closeAgents').onclick=()=>showAgentDialog(false);
agentOverlay.addEventListener('click',e=>{if(e.target===agentOverlay)showAgentDialog(false);});
async function fetchAgents(){
  const d=await api('/local/agents');
  agentCatalog=d.agents||[];
  // Gateway 关闭多 Agent 时目录里只剩 default：整个切换控件不再展示。
  const switchEl=document.querySelector('.agent-switch');
  if(switchEl)switchEl.style.display=agentCatalog.length>1?'':'none';
  if(!agentCatalog.some(a=>a.id===currentAgent)){
    currentAgent='default';currentSid=localStorage.getItem(agentSessionKey(currentAgent))||'';
    localStorage.setItem('hermes_active_agent',currentAgent);
  }
  agentSelect.innerHTML='';
  for(const a of agentCatalog){const o=document.createElement('option');o.value=a.id;o.textContent=a.name;agentSelect.appendChild(o);}
  agentSelect.value=currentAgent;
  document.getElementById('sessionAgentName').textContent=agentName(currentAgent);
  renderAgentList();
}
async function switchAgent(agent){
  if(agent===currentAgent)return;
  detachStream();++viewEpoch;
  currentAgent=agent;currentSid=localStorage.getItem(agentSessionKey(agent))||'';
  localStorage.setItem('hermes_active_agent',agent);
  agentSelect.value=agent;
  document.getElementById('sessionAgentName').textContent=agentName(agent);
  chat.innerHTML='';slist.innerHTML='';resetCtx();
  searchQuery=''; ssearch.value=''; sclear.hidden=true; serverResults=null;
  clearHistorySessions();   // 历史对话 is per-agent; snapshots of the old agent are meaningless here
  loadModels();   // model catalog is per-agent: reload it for the new gateway
  try{
    const d=await api('/api/sessions');
    if(currentAgent!==agent)return;
    const entries=sortSessions((d.data||[]).filter(s=>s.source==='api_server'));
    if(!entries.some(s=>s.id===currentSid))currentSid=entries[0]?.id||'';
    if(!currentSid){const r=await api('/api/sessions',{method:'POST',body:'{}'});currentSid=r.session.id;}
    await openSession(currentSid);
    if(!streaming)setStatus('已切换 · '+agentName(agent));
  }catch(e){setStatus('Agent 离线');addNote('切换失败：'+e.message);}
  closeSidebar();
}
agentSelect.onchange=()=>switchAgent(agentSelect.value);
async function renderAgentList(){
  const box=document.getElementById('agentList');box.textContent='';
  for(const a of agentCatalog){
    const el=document.createElement('div');el.className='agent-entry';
    const dot=document.createElement('span');dot.className='agent-health';dot.title='检测中';
    const info=document.createElement('div');info.className='agent-info';
    const name=document.createElement('b');name.textContent=a.name+(a.is_default?' · 默认':'');
    const meta=document.createElement('small');meta.textContent=a.id+' · '+a.base;
    info.append(name,meta);el.append(dot,info);
    if(!a.is_default){
      const edit=document.createElement('button');edit.className='ghost';edit.textContent='编辑';
      edit.onclick=()=>{document.getElementById('agentId').value=a.id;document.getElementById('agentName').value=a.name;document.getElementById('agentBase').value=a.base;document.getElementById('agentKey').value='';};
      const del=document.createElement('button');del.className='ghost';del.textContent='删除';
      // Two-step in-page confirm: native confirm() is suppressed by some WebViews
      // (Android WebView returns false immediately), which made 删除 do nothing at all.
      del.onclick=async()=>{
        if(del.dataset.armed!=='1'){
          del.dataset.armed='1';del.classList.add('danger');del.textContent='确认删除？';
          setStatus('再点一次「确认删除」以移除 Agent「'+a.name+'」');
          clearTimeout(del._armTimer);
          del._armTimer=setTimeout(()=>{del.dataset.armed='0';del.classList.remove('danger');del.textContent='删除';},5000);
          return;
        }
        clearTimeout(del._armTimer);del.disabled=true;del.textContent='删除中…';
        try{
          const wasCurrent=a.id===currentAgent;
          await api('/local/agents',{method:'DELETE',body:JSON.stringify({id:a.id})});
          addNote('已删除 Agent「'+a.name+'」的连接配置（该 Agent 的 Hermes 会话未删除）。');
          if(wasCurrent)await switchAgent('default');
          await fetchAgents();
        }
        catch(e){
          del.disabled=false;del.dataset.armed='0';del.classList.remove('danger');del.textContent='删除';
          document.getElementById('agentFormStatus').textContent='删除失败：'+e.message;
          setStatus('删除失败');addNote('删除 Agent 失败：'+e.message);
        }
      };
      el.append(edit,del);
    }
    box.appendChild(el);
    api('/local/agents/health?id='+encodeURIComponent(a.id)).then(r=>{dot.className='agent-health '+(r.ok?'online':'offline');dot.title=r.ok?'已连接':'无法连接';
      if(a.id===currentAgent)document.getElementById('connectionDot').classList.toggle('offline',!r.ok);
    }).catch(()=>{dot.className='agent-health offline';});
  }
}
document.getElementById('agentForm').onsubmit=async e=>{
  e.preventDefault();const status=document.getElementById('agentFormStatus');status.textContent='正在保存…';
  const data={id:document.getElementById('agentId').value.trim(),name:document.getElementById('agentName').value.trim(),base:document.getElementById('agentBase').value.trim(),key:document.getElementById('agentKey').value};
  try{await api('/local/agents',{method:'POST',body:JSON.stringify(data)});status.textContent='已保存';
    document.getElementById('agentForm').reset();await fetchAgents();}
  catch(err){status.textContent='保存失败：'+err.message;}
};
// init
let initBusy=false;
// Per-session sub-links: mint (or reuse) a random root path for a session and
// return the full URL. Idempotent server-side: same sid always gets one link.
const _slugBySid = new Map();
async function copySessionLink(sid){
  const d = await api('/local/session-link', {method:'POST', body: JSON.stringify({op:'create', sid, agent: currentAgent})});
  if(!d || !d.link) throw new Error('网关未返回链接');
  _slugBySid.set(sid, d.link);
  return location.origin + '/' + d.link;
}
// Keep the address bar pointing at the session actually displayed:
// - tab opened at a slug, or already slug-tracking: switch to the session's
//   slug, minting one on demand if it has none;
// - plain /chat/ tab: only re-point when the session already HAS a slug
//   (never mint behind the user's back); once tracking starts it sticks.
async function syncSlugUrl(sid){
  if(!sid) return;
  try{
    let slug=_slugBySid.get(sid);
    if(!slug){
      if(_slugMode){
        const d=await api('/local/session-link',{method:'POST',body:JSON.stringify({op:'create',sid,agent:currentAgent})});
        slug=(d&&d.link)||'';
      }else{
        const d=await api('/local/session-link?sid='+encodeURIComponent(sid)+'&agent='+encodeURIComponent(currentAgent));
        slug=(d.links&&d.links[0])||'';
      }
      if(slug)_slugBySid.set(sid,slug);
    }
    if(slug&&location.pathname!='/'+slug){ history.replaceState(null,'','/'+slug); _slugMode=true; }
  }catch(e){ /* URL is cosmetic; never break a session switch */ }
}
// Deep-link entry: the page opened at a slug URL (https://…/<slug>). Resolve it
// to {sid, agent} and make initApp open that session instead of the default.
async function resolveSlugInUrl(){
  const m = /^\/([a-z0-9]{6,16})$/.exec(location.pathname);
  if(!m) return;
  try{
    const r = await api('/local/session-link', {method:'POST', body: JSON.stringify({op:'resolve', link: m[1]})});
    if(!r || !r.sid) return;
    const agent = r.agent || 'default';
    if(agent !== currentAgent){
      if(!agentCatalog.some(a=>a.id===agent)) return;   // link minted for an agent this page can't use
      currentAgent = agent;
      localStorage.setItem('hermes_active_agent', agent);
      agentSelect.value = agent;
      document.getElementById('sessionAgentName').textContent = agentName(agent);
    }
    currentSid = r.sid;
    _slugMode = true;   // already true from the pathname regex; explicit for clarity
    _slugBySid.set(r.sid, m[1]);
  }catch(e){ /* dead or forged slug: fall back to the normal open path */ }
}
async function initApp(){
  if(initBusy||!authenticated)return; initBusy=true;
  try{
    await fetchAgents();
    loadModels();   // non-blocking: the catalog fills the dropdown when ready
    await resolveSlugInUrl();
    if(!currentSid){
      const d=await api('/api/sessions');
      const mine=sortSessions((d.data||[]).filter(s=>s.source==='api_server'));
      currentSid=mine.length?mine[0].id:'';
    }
    if(!currentSid){const d=await api('/api/sessions',{method:'POST',body:'{}'});currentSid=d.session.id;}
    if(!_slugMode) localStorage.setItem(agentSessionKey(currentAgent),currentSid);
    await loadSessions();await openSession(currentSid);if(!streaming)setStatus('就绪');
    queueHydrate();   // ui-polish-20261117f: restore queued messages from a previous tab
    startSessionListPoll();   // login confirmed → keep sidebar + message cache live
    startTailPoll();          // keep the OPEN transcript live for turns from other surfaces
  }catch(e){setStatus('连接失败');addNote('无法连接本机 Hermes API：'+e.message+'（检查本机 API 是否在 '+location.hostname+' 的网关后可用）');}
  finally{initBusy=false;}
}
(async()=>{
  if(await authStatus()) await initApp();
  else { setStatus('⚠ 请登录'); showWelcome(true); document.getElementById('keyrow').classList.add('open'); }
})();

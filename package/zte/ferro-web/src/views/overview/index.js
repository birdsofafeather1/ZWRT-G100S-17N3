// SPDX-License-Identifier: GPL-2.0-only
// Network topology, live resources and active connections.

import {
  h, clearEl, createAutoRefresh, preserveUiState, ponInfo, fmtBytes, fmtBitRate, fmtSpeedPair, fmtDuration,
  fmtHwOffloadRatio, renderAlert, renderBadge, renderCard, renderDataTable,
  renderSignalBars, renderTabs,
} from '../../lib/ui-kit.js';
import {
  clientAccess, isMlo, isWifi, isWired,
} from '../../lib/client-access.js';
import { createCircuitPanel, instrument } from '../../lib/workbench.js';
import { createRing, memoryShares, offloadPercent } from '../../lib/ring.js';
import { svgEl as sEl } from '../../lib/dom.js';
import {
  renderBrandLogoSvg, renderTopoNodeSvg, renderTopoBadgeSvg, renderUiIconSvg,
  renderDeviceIconSvg, renderAppIconSvg,
} from '../../lib/icons.js';
import { renderBespokeSvg } from '../../lib/bespoke-svgs.js';
import { renderOverviewAppIcon } from './brands.js';
import { renderPortVisualSvg } from './ports.js';
import { overviewLink, optical, PON_STAGE_META, wanRates } from './link.js';
import { portDetail } from './port-detail.js';
import { fanout } from './gateway.js';

let svgUid = 0;
let trafficSamples = [];
let cachedRadar = null;
let cachedRadarAt = 0;
let cachedFttr = null;

const GOV_MAP = { performance: ['满速', 'info'], schedutil: ['自动', 'ok'], powersave: ['节能', 'ok'], ondemand: ['动态', 'info'], conservative: ['保守', 'muted'] };
const THERM_SPEC = [['处理器', 1], ['5G', 0], ['2.4G', 0], ['光模块', 1]];

const el = (t, c, ...ch) => h(t, c ? { class: c } : null, ...ch);
const btn = (c, l, onClick, ex) => h('button', { type: 'button', class: c, onClick, ...ex }, l);
const mb = (kb) => Math.round(+(kb || 0) / 1024);
const pos = (v) => Math.max(0, +(v || 0));
const clamp = (n) => Math.max(0, Math.min(100, Math.round(+(n || 0))));
const probeRtt = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};
const fmtDbm = (v, fb = '--') => (v != null && !Number.isNaN(+v) ? `${(+v).toFixed(2)} dBm` : fb);
const fmtCompactAddr = (addr) => {
  const s = String(addr || '').trim();
  if (!s) return '--';
  if (s.includes(':') && s.length > 24) return `${s.slice(0, 13)}…${s.slice(-9)}`;
  return s;
};
const fmtCount = (n) => {
  const v = pos(n);
  return v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v));
};
const txt = (n, v) => {
  if (!n) return;
  while (n.firstChild) n.removeChild(n.firstChild);
  n.textContent = v;
};
const cls = (n, v) => { if (n && n.className !== v) n.className = v; };
const vis = (n, on) => { if (n) n.style.display = on ? '' : 'none'; };
const setBadge = (n, t, l) => { cls(n, `badge badge-${t || 'muted'}`); txt(n, l); };
const fmtClock = (ts) => { if (!ts) return ''; const d = new Date(+ts * 1000); return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 8); };
const kvDl = (rows) => el('dl', 'kv-list', ...rows.flatMap(([k, v, mo]) => [el('dt', null, k), el('dd', mo ? 'mono' : null, v == null || v === '' ? '--' : v)]));
const ghostNav = (ctx, r, l) => btn('btn btn-sm btn-ghost', l, () => ctx.store.navigate(r));
const cardHead = (title, bdg, right) => el('div', 'spread', el('div', 'row ov-hd-left', el('h3', null, title), bdg || null), right || null);
const modalFooter = (ctx, ...links) => el('div', 'row', ...links.map(([r, l, p]) => btn(p ? 'btn btn-primary' : 'btn', l, () => { ctx.store.closeModal(); ctx.store.navigate(r); })));
const modalHero = (ic, title, sub, bdg) => el('div', 'row ov-modal-hero', ic, el('div', 'ov-modal-hero-txt', el('div', 't-sub', title), el('div', 'mono hint', sub)), bdg || null);

function makeBar(p = 0, t = 'blue') {
  const fill = el('i'), root = el('div', 'pbar', fill);
  const update = (v, nt = t) => {
    const c = Math.max(0, Math.min(100, +(v || 0)));
    fill.style.width = `${c}%`;
    fill.style.background = nt === 'ok' || nt === 'green' ? 'var(--green-dot)'
      : nt === 'warn' || nt === 'amber' ? 'var(--amber-dot)'
      : nt === 'danger' || nt === 'red' ? 'var(--red-dot)'
      : nt === 'auto' ? (c >= 85 ? 'var(--red-dot)' : c >= 65 ? 'var(--amber-dot)' : 'var(--chart-down)')
      : 'var(--chart-down)';
  };
  update(p, t);
  return { el: root, update };
}

function thermalMeta(v) {
  if (v == null || Number.isNaN(+v)) return { n: null, tone: 'muted', label: '未采集', color: 'var(--muted)', bar: 'blue' };
  const n = +v;
  return n > 75 ? { n, tone: 'danger', label: '偏高', color: 'var(--red)', bar: 'danger' }
    : n >= 60 ? { n, tone: 'warn', label: '温升', color: 'var(--amber)', bar: 'warn' }
    : { n, tone: 'ok', label: '正常', color: 'var(--green)', bar: 'ok' };
}

const fmtEndpoint = (ip, port) => { const a = String(ip || '').trim(), p = String(port ?? '').trim(); return !a ? '--' : !p ? a : a.includes(':') ? `[${a}]:${p}` : `${a}:${p}`; };
const bandLabel = (b, i) => { const s = String(b?.band ?? '').toLowerCase(), ch = +(b?.channel || 0); return s === '0' || s.includes('2') ? '2.4G' : s === '1' || s.includes('5') ? '5G' : ch > 0 && ch <= 14 ? '2.4G' : ch >= 36 ? '5G' : i === 0 ? '2.4G' : '5G'; };

function deriveWifiStatus(ov) {
  const w = ov?.wifi7_live?.mlo || {}, hw = ov?.home?.wifi || {};
  const list = Array.isArray(ov?.npu_live?.wifi?.bands) ? ov.npu_live.wifi.bands : [];
  let b24 = null, b5 = null;
  list.forEach((b, i) => { if (bandLabel(b, i) === '2.4G') b24 = b; else b5 = b; });
  const up = (b, fb) => (b?.ap_state != null ? String(b.ap_state).toUpperCase() === 'ENABLED' : typeof b?.en === 'boolean' ? b.en : typeof fb === 'boolean' ? fb : null);
  const up24 = up(b24, hw.ap24_up), up5 = up(b5, hw.ap5_up);
  const info = [b24 && `2.4G CH${b24.channel || '--'}${b24.width_mhz ? `·${b24.width_mhz}M` : ''}`, b5 && `5G CH${b5.channel || '--'}${b5.width_mhz ? `·${b5.width_mhz}M` : ''}`].filter(Boolean);
  const mk = (tone, badge, detail, degraded = false, reason = '') => ({ tone, badge, detail, degraded, reason, up24, up5, info, wifi7: w });

  if (w.configured) {
    if (w.active == null && !w.pending && w.links == null && !w.last_error) return mk('muted', 'MLO 待确认', '未收到链路状态');
    if (w.pending) return mk('info', 'MLO 应用中', '双频生效中…');
    if (w.active && (w.links == null || +w.links >= 2) && up5 !== false && up24 !== false) return mk('ok', 'Wi-Fi 7 MLO', `Wi-Fi 7 MLO${w.ssid ? ` · ${w.ssid}` : ''}`);
    if (w.links == null && up5 !== false && up24 !== false && !w.reason && !w.last_error) return mk('muted', 'MLO 未激活', '未收到链路详情');
    return mk('warn', 'MLO 异常', up5 === false ? '5G 未就绪 · MLO 降级' : `MLO 异常 (${w.links ?? 0}/2)`, true, w.reason || w.last_error || (up5 === false ? '5G 射频未就绪，MLO 已降级' : `MLO 仅 ${w.links ?? 0}/2 链路在线`));
  }
  if (up24 === true && up5 === true) return mk('ok', '双频在线', info.join(' / ') || '2.4G + 5G 在线');
  if (up24 === true && up5 === false) return mk('warn', '5G 未就绪', '仅 2.4G 在线 · 5G 未就绪', true, '5G 射频未运行，请检查无线设置');
  if (up5 === true && up24 === false) return mk('info', '仅 5G 在线', '5G 运行中');
  return mk('muted', up24 === false && up5 === false ? '无线关闭' : '无线待检', up24 === false && up5 === false ? '双频未开启' : '无线终端接入');
}

function extractSys(ov) {
  const home = ov?.home || {}, npu = ov?.npu_live || {}, cpu = home.cpu || {}, mem = home.memory || {}, th = home.thermal || {}, off = npu.offload || {};
  const homeNpu = home.npu || {};
  const eng = home.engines || ov?.engines || {};
  const engNpu = eng.npu || {}, engWoe = eng.woe || null, engSec = eng.sec || null;
  const ferro6 = home.ferro6 || ov?.ferro6 || {};

  const c0 = cpu.cpu0_pct != null ? clamp(cpu.cpu0_pct) : null;
  const c1 = cpu.cpu1_pct != null ? clamp(cpu.cpu1_pct) : null;
  const k0 = +(cpu.cpu0_khz || npu.system?.cpu_cur_khz || 0), k1 = +(cpu.cpu1_khz || 0);
  const rawPcts = Array.isArray(cpu.per_core_pct) && cpu.per_core_pct.length ? cpu.per_core_pct
    : Array.isArray(cpu.cores_pct) && cpu.cores_pct.length ? cpu.cores_pct : null;
  const rawKhz = Array.isArray(cpu.per_core_khz) && cpu.per_core_khz.length ? cpu.per_core_khz : null;
  const coreCount = Math.max(
    rawPcts ? rawPcts.length : 0,
    rawKhz ? rawKhz.length : 0,
    +(cpu.core_count || cpu.cores || home.device?.cpu_cores || ov?.board_capabilities?.cpu_cores || 0),
    2,
  );
  const cores = Array.from({ length: coreCount }, (_, i) => {
    const pv = rawPcts ? rawPcts[i] : (i === 0 ? cpu.cpu0_pct : i === 1 ? cpu.cpu1_pct : null);
    const kv = rawKhz ? +rawKhz[i] : (i === 0 ? k0 : i === 1 ? (k1 || k0) : k0);
    return { id: i, pct: pv != null ? clamp(pv) : null, mhz: kv > 0 ? Math.round(kv / 1000) : null };
  });
  const validCorePcts = cores.map((c) => c.pct).filter((v) => v != null);
  const cTot = cpu.total_pct != null ? clamp(cpu.total_pct)
    : validCorePcts.length ? clamp(validCorePcts.reduce((a, b) => a + b, 0) / validCorePcts.length) : null;
  const mTot = pos(mem.total_kb ?? ov?.memory?.total_kb);
  const avail = 'avail_kb' in mem ? mem.avail_kb : ov?.memory?.available_kb;
  const mAv = pos(avail);
  const mReading = mTot > 0 ? `${avail == null ? '--' : mb(mAv)} / ${mb(mTot)} MB` : '未采集';
  const layout = 'physical_kb' in mem || 'hw_reserved_kb' in mem ? mem : ov?.memory || {};
  const shares = memoryShares(mTot, avail, layout.physical_kb, layout.hw_reserved_kb);
  const physical = pos(layout.physical_kb), reserved = pos(layout.hw_reserved_kb);
  const pools = layout.hw_pools_kb;
  const fixed = physical - mTot - reserved;
  const mLayout = physical > 0 && physical >= mTot
    ? [reserved > 0 && fixed >= 0 ? `硬件引擎独占 ${mb(reserved)} MB` : '', `物理总计 ${mb(physical)} MB`].filter(Boolean).join(' · ') : '';
  const mFixed = mTot > 0 && reserved > 0 && mb(fixed) > 0 ? `内核等固定占用约 ${mb(fixed)} MB` : '';
  const cache = mem.cached_kb ?? ov?.memory?.cached_kb, buffers = mem.buffers_kb ?? ov?.memory?.buffers_kb;
  const mBuf = cache == null && buffers == null ? null : pos(cache) + pos(buffers);
  const mSlab = mem.slab_kb ?? ov?.memory?.slab_kb ?? null;
  const mAct = mem.active_kb ?? ov?.memory?.active_kb ?? null;

  const npuTop = ov?.npu || {};
  const ctTot = +(homeNpu.conntrack_total ?? homeNpu.ct_total ?? engNpu.conntrack_total ?? off.conntrack_total ?? npuTop.ct_total ?? 0);
  const hwF = +(off.conntrack_hw ?? homeNpu.conntrack_hw ?? homeNpu.ct_hw_offload ?? npuTop.ct_hw_offload ?? 0);
  const ftTot = +(engNpu.flowtable_total ?? homeNpu.flowtable_total ?? off.flowtable_total ?? npuTop.flowtable_total ?? 0);
  const ftHw = +(engNpu.flowtable_hw ?? homeNpu.flowtable_hw ?? off.flowtable_hw ?? npuTop.flowtable_hw ?? 0);
  const hasFt = ftTot > 0 && ftHw > 0 && ftHw <= ftTot;
  const ftPct = hasFt ? clamp(offloadPercent(ftHw, ftTot)) : 0;
  const ddrF = +(engNpu.hw_flows ?? homeNpu.hw_flows ?? homeNpu.ddr_flows ?? off.hw_flows ?? (ftHw > 0 ? ftHw : hwF));

  const l2brPonBridges = +(npuTop.l2br_pon_bridges ?? off.l2br_pon_bridges ?? 0);
  const l2brD13uArmed = Boolean(npuTop.l2br_d13u_armed ?? off.l2br_d13u_armed ?? false);
  const l2brUnmappedRejects = +(npuTop.l2br_unmapped_rejects ?? off.l2br_unmapped_rejects ?? 0);
  const offloadReceipt = ov?.offload_receipt || ov?.receipt || null;
  const l2Rejected = l2brUnmappedRejects > 0
    || (offloadReceipt?.health === 'Degraded' && /pon_omci_unmapped/i.test(String(offloadReceipt?.summary || '')));
  const l2Active = !l2Rejected && l2brPonBridges > 0 && npuTop.l2br_ppu_armed !== false
    && (l2brD13uArmed || offloadReceipt?.hw_programmed === 'true');

  const fullconeOn = Boolean(off.fullcone_active === true || homeNpu.fullcone === true || +(engNpu.fullcone || 0) > 0);
  const fullconeState = fullconeOn ? true : (off.fullcone_active === false || homeNpu.fullcone === false || engNpu.fullcone === 0) ? false : null;
  const woe = engWoe
    ? { active: Boolean(engWoe.active), stas: pos(engWoe.stas), errors: pos(engWoe.errors) }
    : { active: Boolean(home.wifi?.woe_enabled), stas: pos(home.wifi?.stas ?? npu.wifi?.stas), errors: 0 };
  const sec = engSec
    ? { present: Boolean(engSec.present), active: Boolean(engSec.active), hwPackets: pos(engSec.hw_packets), hwErrors: pos(engSec.hw_errors) }
    : { present: false, active: false, hwPackets: 0, hwErrors: 0 };

  return {
    home, npu, npuTop, homeNpu, cpu, mem, off, ferro6, woe, sec, fullconeOn, fullconeState,
    c0, c1, cTot, coreCount, cores,
    mhz0: cores[0]?.mhz ?? (k0 > 0 ? Math.round(k0 / 1000) : null),
    mhz1: cores[1]?.mhz ?? (k1 > 0 ? Math.round(k1 / 1000) : null),
    sirq: cpu.sirq_pct != null ? Math.round(+cpu.sirq_pct) : null, irq: cpu.irq_pct != null ? Math.round(+cpu.irq_pct) : null,
    gov: String(cpu.governor || npu.system?.cpu_gov || '').toLowerCase(),
    mTot, mAv, mAct, mBuf, mSlab, mReading, mLayout, mFixed, shares, pools,
    hwTot: ctTot, ctTot, hwF, ftTot, ftHw, ftPct, hasFt, ddrF, hwR: fmtHwOffloadRatio(hwF, ctTot),
    l2brPonBridges, l2brD13uArmed, l2brUnmappedRejects, offloadReceipt, l2Rejected, l2Active,
    zcU: 'zcam_used' in homeNpu ? homeNpu.zcam_used : engNpu.zcam_used ?? off.zcam_used ?? npuTop.zcam_used ?? null,
    zcC: +(engNpu.zcam_max ?? homeNpu.zcam_capacity ?? off.zcam_capacity ?? npuTop.zcam_capacity ?? 0) || null,
    therms: [th.soc_c ?? npu.system?.temp_cpu_c, th.wifi5_c ?? npu.system?.temp_wifi5_c, th.wifi24_c ?? npu.system?.temp_wifi24_c, th.optical_c],
  };
}

function bezierPath(pts, lo, hi) {
  if (!pts.length) return '';
  const f = (n) => n.toFixed(1), cl = (v) => f(Math.max(lo, Math.min(hi, v)));
  let d = `M ${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[i], c = pts[i + 1], e = pts[Math.min(pts.length - 1, i + 2)];
    d += ` C ${f(b[0] + (c[0] - a[0]) / 6)},${cl(b[1] + (c[1] - a[1]) / 6)} ${f(c[0] - (e[0] - b[0]) / 6)},${cl(c[1] - (e[1] - b[1]) / 6)} ${f(c[0])},${f(c[1])}`;
  }
  return d;
}

function syncTraffic(ov) {
  const hist = ov?.traffic_history;
  if (Array.isArray(hist) && hist.length >= 2) {
    return (trafficSamples = hist.slice(-90).map((p) => ({ rx: pos(p.rx_bps), tx: pos(p.tx_bps), ts: fmtClock(p.ts) })));
  }
  const w = ov?.home?.wan || {};
  trafficSamples.push({ rx: pos(w.rx_bps), tx: pos(w.tx_bps), ts: new Date().toTimeString().slice(0, 8) });
  if (trafficSamples.length > 90) trafficSamples.shift();
  return trafficSamples;
}

function getLiveApps(ov) {
  const raw = Array.isArray(ov?.live_apps) ? ov.live_apps : (Array.isArray(ov?.sqm_live?.active_apps) ? ov.sqm_live.active_apps : []);
  const out = [];
  for (const it of raw) {
    const full = String(it?.name || '').trim(), sep = full.indexOf(' · ');
    const name = (String(it?.app_name || '').trim() || (sep > 0 ? full.slice(sep + 3) : full)).trim();
    if (!name) continue;
    const devices = (Array.isArray(it.devices) ? it.devices : []).filter((d) => d && typeof d === 'object').map((d) => ({
      name: [d.nickname, d.name, d.hostname, d.ip, d.mac].map(appOwnerValue).find(Boolean) || '',
      ip: String(d.ip || '').trim(), mac: String(d.mac || '').trim(),
      liveBps: pos(d.live_bps), deltaBytes: pos(d.delta_bytes),
    })).filter((d) => d.name);
    out.push({
      name, catName: sep > 0 ? full.slice(0, sep).trim() : '应用', catId: +(it.cat_id || 0), appId: +(it.app_id || 0),
      liveBps: pos(it.live_bps), deltaBytes: pos(it.delta_bytes),
      devices, primaryDevice: appOwnerValue(it.primary_device) || devices[0]?.name || '',
      deviceCount: Number.isSafeInteger(+it.device_count) ? pos(it.device_count) : 0,
    });
  }
  return out;
}

const isIpOrMac = (s) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s) || /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i.test(s) || (s.includes(':') && /^[0-9a-f:.]+$/i.test(s));

function friendlyClientName(c) {
  if (!c) return '';
  const nick = String(c.nickname || '').trim();
  if (nick) return nick;
  const host = String(c.hostname || '').trim();
  const model = String(c.device_model || '').trim();
  const validHost = Boolean(host && host !== '*' && !isIpOrMac(host));
  if (validHost) {
    if (model && model.length > host.length && model.toLowerCase().includes(host.toLowerCase())) return model;
    return host;
  }
  if (model) return model;
  return String(c.vendor || c.ip || c.mac || '').trim();
}

function buildClientIndex(clients) {
  const byMac = new Map(), byIp = new Map(), byHost = new Map();
  for (const c of (Array.isArray(clients) ? clients : [])) {
    if (!c || typeof c !== 'object') continue;
    const mac = String(c.mac || '').trim().toLowerCase();
    const ip = String(c.ip || '').trim().toLowerCase();
    const ipv4 = String(c.ipv4 || '').trim().toLowerCase();
    const host = String(c.hostname || '').trim().toLowerCase();
    if (mac) byMac.set(mac, c);
    if (ip) byIp.set(ip, c);
    if (ipv4) byIp.set(ipv4, c);
    if (host && host !== '*') byHost.set(host, byHost.has(host) ? null : c);
  }
  return { byMac, byIp, byHost };
}

function appOwnerValue(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return /^(?:\*|--?|unknown|null|n\/a|未识别|未知|未知设备|未知终端|0\.0\.0\.0|::|00:00:00:00:00:00)$/i.test(s) ? '' : s;
}

function appDevLabel(a, idx, gatewayIps) {
  const list = [], seen = new Set();
  const primary = a.primaryDevice.toLowerCase();
  let main;
  for (const d of a.devices) {
    const mac = appOwnerValue(d.mac).toLowerCase(), ip = appOwnerValue(d.ip).toLowerCase();
    const raw = d.name.toLowerCase();
    const cli = (mac && idx.byMac.get(mac)) || (ip && idx.byIp.get(ip))
      || (!mac && !ip && (idx.byMac.get(raw) || idx.byIp.get(raw) || idx.byHost.get(raw)));
    const key = cli || mac || ip || raw;
    if (seen.has(key)) continue;
    seen.add(key);
    const gateway = !cli && (gatewayIps.has(ip || raw) || (!ip && !mac && raw === '本机网关'));
    const resolvedName = gateway ? '本机网关' : friendlyClientName(cli) || d.name;
    const owner = { ...d, resolvedName, gateway };
    list.push(owner);
    if (primary && [raw, ip, mac, resolvedName.toLowerCase()].includes(primary)) main = owner;
  }
  if (!list.length && primary) {
    const cli = idx.byMac.get(primary) || idx.byIp.get(primary) || idx.byHost.get(primary);
    const gateway = !cli && (gatewayIps.has(primary) || primary === '本机网关');
    list.push({ resolvedName: gateway ? '本机网关' : friendlyClientName(cli) || a.primaryDevice, gateway });
  }
  main ||= list[0];
  const count = Math.max(a.deviceCount, list.length);
  const name = main?.resolvedName || '未识别设备';
  const extra = !main && count ? `${count} 台` : count > 1 ? `+${count - 1}` : '';
  return { name, extra, count, list, gateway: !!main?.gateway };
}

const portTitle = (n, pon) => n === 'pon' ? ponInfo(pon).short + ' 光口'
  : n === 'usb' ? 'USB 3.0' : n === 'fttr0' ? 'FTTR 下联' : n.toUpperCase();

function portSpeed(p) {
  if (p?.sub) return p.sub;
  if (!p?.up) return '空闲';
  const s = +(p.speed || 0);
  return s >= 10000 ? '10G' : s >= 2500 ? '2.5G' : s >= 1000 ? '1G' : s > 0 ? `${s}M` : p.name === 'pon' ? '10G' : '已连接';
}

function buildPorts(ctx, ov, fttr) {
  const home = ov?.home || {}, npu = home.npu || {}, pon = home.pon || {};
  const caps = ctx?.board?.capabilities || ov?.capabilities || {};
  const raw = Array.isArray(home.ports) && home.ports.length ? home.ports : Array.isArray(ov?.npu_live?.ports) && ov.npu_live.ports.length ? ov.npu_live.ports : [];
  const by = Object.create(null);
  for (const p of raw) if (p?.name) by[String(p.name).toLowerCase()] = p;

  const board = [ov?.board_id, ov?.compatible, ctx.board?.board_id, ctx.board?.compatible]
    .map(v => String(v || '').trim()).find(v => v && v !== 'unknown');
  const isG100 = !board || /^(?:zte,)?(?:zxen-)?g100[sp]-17n[36](?:-256m)?$/i.test(board);
  const hasPon = caps.has_pon !== false;
  const hasFttr = caps.has_fttr !== false && fttr?.capabilities?.supported !== false && caps.fttr !== false;
  const io = (r, on) => (on ? { rx_bps: r.rx_bps, tx_bps: r.tx_bps, rx_bytes: r.rx_bytes, tx_bytes: r.tx_bytes } : { rx_bps: 0, tx_bps: 0, rx_bytes: 0, tx_bytes: 0 });
  const out = [];

  if (!isG100 && (!hasPon || (Array.isArray(caps.ports) && caps.ports.length > 0))) {
    if (hasPon) {
      const ponName = String(caps.pon_ifname || caps.pon_netdev || 'pon').toLowerCase();
      const ponR = by[ponName] || by.pon || by.pon0 || { name: 'pon' };
      const pi = ponInfo(pon), reg = optical(pon, pi);
      const ponUp = reg.online || (reg.tone === 'muted' && ponR.up === true), ponCap = pi.hasMode ? pi.cap : ponR.cap;
      out.push({
        ...ponR, name: 'pon', kind: 'pon', label: pi.short, up: ponUp, cap: ponCap,
        sub: ponUp ? [ponCap?.split('/')[0], reg.code || '在线'].filter(Boolean).join('·') : reg.title,
      });
    }
    if (hasFttr) {
      const olt = fttr?.olt_live || null, mod = olt?.['光模块'] || {}, run = String(olt?.['运行状态'] || '').toLowerCase() === 'running';
      const on = +(olt?.['在线从光猫数'] ?? 0), tot = +(olt?.['已登记从光猫总数'] ?? 0), up = run && on > 0;
      out.push({
        name: 'fttr0', kind: 'fttr', label: 'FTTR', up, running: run, speed: up ? 2500 : 0,
        fttrOlt: olt, fttrMod: mod, onlineOnus: on, totalOnus: tot,
        cap: mod['光模块型号'] ? `2.5G 下联 · ${mod['光模块型号']}` : '2.5G 下联光口',
        sub: up ? `在线 ${on} 台` : run ? '下联待机' : olt ? '已停用' : '下联待机',
      });
    }
    const specList = Array.isArray(caps.ports) && caps.ports.length
      ? caps.ports.filter((p) => String(p?.kind || '').toLowerCase() !== 'pon')
      : raw.filter((p) => p?.name && !/^pon\d*$/i.test(String(p.name)));
    for (const sp of specList) {
      const nm = String(sp.ifname || sp.id || sp.name || '').toLowerCase();
      if (!nm) continue;
      const r = by[nm] || { name: nm };
      const up = Boolean(r.up);
      const maxMbps = +(sp.max_speed_mbps || sp.max_mbps || 0);
      const speed = up ? +(r.speed || maxMbps || 0) : 0;
      out.push({
        ...r, name: nm, kind: sp.kind || r.kind || '',
        label: String(sp.label || nm.toUpperCase()).replace(/\s*\([^)]*\)\s*$/, ''),
        up, speed, cap: sp.speed_label || r.cap || (maxMbps >= 10000 ? '10G' : maxMbps >= 2500 ? '2.5G' : '1G'),
        sub: up ? portSpeed({ ...r, up, speed }) : '空闲', ...io(r, up),
      });
    }
    if (caps.has_usb === true) {
      const mounted = home.usb?.mounted;
      out.push({ name: 'usb', kind: 'usb', label: 'USB 3.0', up: null, mounted,
        sub: mounted === true ? '存储已挂载' : mounted === false ? '存储未挂载' : '状态未知' });
    }
    return out;
  }

  const hasSfp = npu.sfp_combo !== false;
  const sfpOn = hasSfp && Boolean(npu.sfp_active);
  const sfpIn = hasSfp && Boolean(npu.sfp_present);

  const ponR = by.pon || { name: 'pon' }, pi = ponInfo(pon), reg = optical(pon, pi);
  const ponUp = reg.online || (reg.tone === 'muted' && ponR.up === true), ponCap = pi.hasMode ? pi.cap : ponR.cap;
  out.push({
    ...ponR, name: 'pon', label: pi.short, up: ponUp, cap: ponCap,
    sub: ponUp ? [ponCap?.split('/')[0], reg.code || '在线'].filter(Boolean).join('·') : reg.title,
  });

  if (hasFttr) {
    const olt = fttr?.olt_live || null, mod = olt?.['光模块'] || {}, run = String(olt?.['运行状态'] || '').toLowerCase() === 'running';
    const on = +(olt?.['在线从光猫数'] ?? 0), tot = +(olt?.['已登记从光猫总数'] ?? 0), up = run && on > 0;
    out.push({
      name: 'fttr0', label: 'FTTR', up, running: run, speed: up ? 2500 : 0,
      fttrOlt: olt, fttrMod: mod, onlineOnus: on, totalOnus: tot,
      cap: mod['光模块型号'] ? `2.5G 下联 · ${mod['光模块型号']}` : '2.5G 下联光口',
      sub: up ? `在线 ${on} 台` : run ? '下联待机' : olt ? '已停用' : '下联待机',
    });
  }

  const l1 = by.lan1 || { name: 'lan1', cap: '2.5G' }, l1Up = Boolean(l1.up), l1Spd = +(l1.speed || 0);
  if (hasSfp) {
    const up = sfpOn && (typeof npu.sfp_link === 'boolean' ? npu.sfp_link : l1Up), spd = up ? +(npu.sfp_speed || l1Spd || 0) : 0;
    out.push({
      name: 'sfp', label: 'SFP', up, present: sfpIn, sfpActive: sfpOn, lan1Occupied: !sfpOn && l1Up,
      cap: '2.5G 光电复用', speed: spd, duplex: up ? l1.duplex || 'full' : '',
      sub: sfpOn ? portSpeed({ up, speed: spd }) : l1Up ? '2.5G 复用' : sfpIn ? '已插模块' : '2.5G 复用', ...io(l1, up),
    });
  }

  for (let n = 1; n <= 5; n++) {
    const nm = `lan${n}`, r = by[nm] || { name: nm }, muted = n === 1 && sfpOn, up = !muted && Boolean(r.up);
    out.push({
      ...r, name: nm, label: `LAN${n}`, up, sfpOccupied: muted,
      cap: n === 1 && hasSfp ? '2.5G 光电复用' : r.cap || (n === 1 ? '2.5G' : '1G'),
      sub: muted ? 'SFP 占用' : up ? portSpeed({ ...r, up }) : '空闲',
      speed: up ? +(r.speed || 0) : 0, ...io(r, up),
    });
  }
  const usbCaps = ctx?.board?.capabilities || ov?.capabilities || {};
  const hasUsb = typeof usbCaps.has_usb === 'boolean'
    ? usbCaps.has_usb
    : board
      ? /^(?:zte,)?(?:zxen-)?(?:g100|g7615|g7715v5|sk-d840|sg350)/i.test(board)
      : /(?:G100|G7615|G7715V5|SK-D840|SG350)/i.test(String(home.device?.model || '').trim());
  if (hasUsb) {
    const mounted = home.usb?.mounted;
    out.push({ name: 'usb', label: 'USB 3.0', up: null, mounted,
      sub: mounted === true ? '存储已挂载' : mounted === false ? '存储未挂载' : '状态未知' });
  }
  return out;
}

/* ── Modals ── */

function woeEngineLabel(ctx, ov) {
  const caps = ctx?.board?.capabilities || ov?.capabilities || {};
  const std = String(caps.wifi_standard || '');
  if (std.includes('Wi-Fi 7') || caps.wifi_mlo_supported === true || ov?.home?.wifi?.mlo_active === true) return 'WOE Wi-Fi 7';
  if (std.includes('Wi-Fi 6') || /mt791[56]/i.test(String(caps.wifi_chipset || ''))) return 'WOE Wi-Fi 6';
  return 'WOE Wi-Fi';
}

function openHealthAuditModal(ctx, ov, clients, verdict) {
  const m = extractSys(ov), home = m.home, pon = home.pon || {}, wan = home.wan || {}, wf = deriveWifiStatus(ov);
  const pi = ponInfo(pon), diag = diagnosePonStage(pon, pi), link = overviewLink(home, verdict);
  const { up: netUp, iface: wIf, wired: isPhys } = link;
  const rx = pon.rx_dbm != null && !Number.isNaN(+pon.rx_dbm) ? +pon.rx_dbm : null;
  const rtt = probeRtt(wan.rtt_ms);
  const on = Array.isArray(clients) ? clients.filter((c) => c && c.online !== false) : [];
  const wc = on.length ? on.filter(isWifi).length : +(home.clients?.wireless ?? m.npu.wifi?.stas ?? 0);

  const items = [];
  const push = (title, score, max, tone, status, detail, route) => items.push({ title, score, max, tone, status, detail, route });

  if (diag.online) {
    if (rx != null && rx >= -24 && rx <= -8) push('光路光衰余量', 15, 15, 'ok', '充沛', `${pi.short} ${pi.stateTag} · RX ${fmtDbm(rx)}`, 'wan/pon');
    else if (rx != null && rx >= -27 && rx <= -6) push('光路光衰余量', 9, 15, 'warn', '临界', `${pi.short} ${pi.stateTag} · RX ${fmtDbm(rx)}`, 'wan/pon');
    else if (rx == null) push('光路光衰余量', 12, 15, 'info', '在线', `${pi.short} ${pi.stateTag} · 光功率未采集`, 'wan/pon');
    else push('光路光衰余量', 4, 15, 'danger', '告警', `RX ${fmtDbm(rx)} 超出建议区间 (-24 ~ -8 dBm)`, 'wan/pon');
  } else if (isPhys && netUp) {
    push('上联物理链路', 15, 15, 'ok', '在线', `以太网 WAN (${wIf.toUpperCase()}) 正常上联`, 'wan/interfaces');
  } else if (diag.tone === 'muted') {
    push('光路注册', 0, 15, 'muted', diag.title, diag.reason, 'wan/pon');
  } else {
    push('光路光衰余量', 0, 15, diag.tone, '未注册', `${pi.short} ${pon.state || '等待注册'}`, 'wan/pon');
  }

  if (m.hasFt) {
    const sc = Math.round((m.ftPct / 100) * 20);
    push('NPU 转发硬解率', sc, 20, m.ftPct >= 80 ? 'ok' : m.ftPct >= 40 ? 'warn' : 'danger', `${m.ftPct}%`, `转发硬解 ${m.ftHw}/${m.ftTot} · 硬件流 ${m.ddrF} · ZCAM ${m.zcC && m.zcU != null ? m.zcU + '/' + m.zcC : '--'}`, 'lab/hwdiag');
  } else if (m.l2Active) {
    push('NPU 转发硬解率', 20, 20, 'ok', 'L2 直通', `L2 硬件桥已激活 (${m.l2brPonBridges})`, 'lab/hwdiag');
  } else if (m.hwF > 0) {
    const pct = m.hwR.pct ?? 0;
    push('NPU 转发硬解率', Math.round((pct / 100) * 20), 20, pct >= 70 ? 'ok' : 'warn', `${pct}%`, `硬解 ${m.hwR.text} · 硬件流 ${m.ddrF}`, 'lab/hwdiag');
  } else if (m.ctTot === 0) {
    push('NPU 转发硬解率', 16, 20, 'info', '空闲', '当前无活跃转发连接，NPU 待命', 'lab/hwdiag');
  } else {
    push('NPU 转发硬解率', 0, 20, 'danger', '未命中', `${m.hwR.text} · 活跃连接 ${m.ctTot} 条`, 'lab/hwdiag');
  }

  const woeName = woeEngineLabel(ctx, ov);
  if (m.woe.active) {
    push(`${woeName} 引擎`, m.woe.errors === 0 ? 15 : 7, 15, m.woe.errors === 0 ? 'ok' : 'warn', m.woe.errors === 0 ? '零错误' : `${m.woe.errors} 错`, `${m.woe.stas} STA 硬件无线加速`, 'lab/hwdiag');
  } else {
    push(`${woeName} 引擎`, 11, 15, 'muted', '待激活', '当前无线经 CPU 或无无线流量', 'lab/hwdiag');
  }

  if (m.sec.present && m.sec.hwErrors > 0) {
    push('BTTL SEC 硬解加密', 3, 10, 'danger', `${m.sec.hwErrors} 错`, `硬件加解密累计错误 ${m.sec.hwErrors}`, 'security/vpn');
  } else if (m.sec.present && m.sec.active) {
    push('BTTL SEC 硬解加密', 10, 10, 'ok', '加速中', `已硬解 ${fmtCount(m.sec.hwPackets)} 包 · 0 错`, 'security/vpn');
  } else if (m.sec.present) {
    push('BTTL SEC 硬解加密', 10, 10, 'info', '待命', 'BTTL SEC 密码引擎就绪待命', 'security/vpn');
  } else {
    push('BTTL SEC 硬解加密', 8, 10, 'muted', '未启用', '未检测到 SEC 隧道负载', 'security/proxy');
  }

  if (wf.degraded) {
    push('Wi-Fi 7 MLO 与无线', 5, 15, 'warn', wf.badge, wf.reason || wf.detail, 'wireless/radios');
  } else if (wf.wifi7.active) {
    push('Wi-Fi 7 MLO 与无线', 15, 15, 'ok', 'MLO 在线', `${wf.detail} · 无线终端 ${wc} 台`, 'wireless/radios');
  } else if (wf.tone === 'ok') {
    push('Wi-Fi 7 MLO 与无线', 13, 15, 'ok', wf.badge, `${wf.detail} · 无线终端 ${wc} 台`, 'wireless/radios');
  } else {
    push('Wi-Fi 7 MLO 与无线', 10, 15, 'muted', wf.badge, wf.detail, 'wireless/radios');
  }

  if (netUp && link.tone === 'warn') {
    push('外网连通与延迟', Math.round(15 * verdict.online / verdict.total), 15, link.tone, link.label, link.detail, 'wan/multiwan');
  } else if (!netUp || link.bridge) {
    push('外网连通与延迟', netUp ? 15 : 0, 15, link.tone, link.label, link.detail, 'wan/multiwan');
  } else if (rtt != null && rtt < 30) {
    push('外网连通与延迟', 15, 15, 'ok', `${rtt.toFixed(1)} ms`, `已联网 · ${wIf || 'WAN'} 延迟极佳`, 'wan/multiwan');
  } else if (rtt != null && rtt < 80) {
    push('外网连通与延迟', 12, 15, 'ok', `${rtt.toFixed(1)} ms`, `已联网 · ${wIf || 'WAN'} 延迟良好`, 'wan/multiwan');
  } else if (rtt != null) {
    push('外网连通与延迟', 8, 15, 'warn', `${rtt.toFixed(1)} ms`, '已联网 · 延迟偏高', 'wan/multiwan');
  } else {
    push('外网连通与延迟', 13, 15, 'ok', '已联网', `${wIf || 'WAN'} 连通正常`, 'wan/multiwan');
  }

  const f6 = m.ferro6 || {};
  const fPure = f6.pure_rust_tx !== false;
  push('配置安全回滚保护', fPure ? 10 : 8, 10, 'ok', '已开启', '网络变更未确认时自动恢复', 'system/ledger');

  const total = items.reduce((acc, it) => acc + it.score, 0);
  const [grade, gTone, ringCol] = verdict?.total > 1 && link.tone !== 'ok' ? [link.label, link.tone, 'var(--amber)'] : total >= 90 ? ['全链路极佳', 'ok', 'var(--green-dot)']
    : total >= 75 ? ['运行良好', 'info', 'var(--blue)']
    : total >= 55 ? ['建议关注', 'warn', 'var(--amber-dot)']
    : ['存在异常', 'danger', 'var(--red-dot)'];

  const ring = sEl('svg', { class: 'score-ring', viewBox: '0 0 100 100', 'aria-hidden': 'true' },
    sEl('circle', { cx: 50, cy: 50, r: 42, fill: 'none', stroke: 'var(--line)', 'stroke-width': 7 }),
    sEl('circle', {
      cx: 50, cy: 50, r: 42, fill: 'none', stroke: ringCol, 'stroke-width': 7, 'stroke-linecap': 'round',
      pathLength: 100, 'stroke-dasharray': `${total} 100`, transform: 'rotate(-90 50 50)', class: 'score-arc',
    }),
    (() => { const t = sEl('text', { x: 50, y: 54, fill: 'var(--ink)' }); t.textContent = String(total); return t; })(),
    (() => { const t = sEl('text', { x: 50, y: 70, fill: 'var(--muted)' }); t.textContent = '/ 100'; return t; })()
  );

  const body = el('div', 'stack',
    el('div', 'health-audit-hero',
      ring,
      el('div', 'stack',
        el('div', 'row', el('strong', 't-title', grade), renderBadge(gTone, `${total} 分`)),
        el('div', 'hint', '综合当前光路收光、硬件转发引擎、无线加速、硬件加密、Wi-Fi 7 MLO 与外网延迟实时评估。')
      )
    ),
    el('div', 'health-audit-list', ...items.map((it) => el('div', 'health-audit-row',
      el('div', 'ha-main',
        el('div', 'row', el('span', `status-dot is-${it.tone}`), el('b', null, it.title), renderBadge(it.tone, it.status)),
        el('div', 'hint mono', it.detail)
      ),
      el('div', 'ha-right',
        el('span', 'mono ha-pts', `${it.score}/${it.max}`),
        btn('btn btn-sm btn-ghost', '前往 →', () => { ctx.store.closeModal(); ctx.store.navigate(it.route); })
      )
    )))
  );

  ctx.store.openModal('全链路健康体检', body, modalFooter(ctx, ['lab/hwdiag', '硬件引擎诊断 →', false], ['system/ledger', '配置记录 →', true]));
}

function openPortModal(ctx, p, ov) {
  // Port configuration belongs to WAN / Devices. This panel is read-only.
  ctx.store.openModal('端口 · ' + portTitle(p.name, ov?.home?.pon), portDetail(p, ov));
}

function openAppModal(ctx, a, owners) {
  const { list, count, gateway } = owners;
  const summary = gateway && count === 1 ? '本机网关' : count ? `${count} 台设备` : '未识别设备';
  const rate = a.liveBps > 0 ? fmtBitRate(a.liveBps) : a.deltaBytes > 0 ? fmtBytes(a.deltaBytes) : '';
  ctx.store.openModal(`活跃应用 · ${a.name}`, el('div', 'stack',
    modalHero(renderOverviewAppIcon(a.name, a.catId, 36), a.name, `${a.catName} · ${summary}${rate ? ` · ${rate}` : ''}`),
    list.length
      ? el('div', 'app-dev-list ov-app-owners', ...list.map((d) => el('div', 'app-dev-row',
          el('div', 'adr-main', renderDeviceIconSvg(d.resolvedName, 'wifi', false, '', 32), el('div', 'ov-min0', el('div', 'adr-name', d.resolvedName), d.ip || d.mac ? el('div', 'adr-sub mono', [d.ip, d.mac].filter(Boolean).join(' · ')) : null)),
          el('span', 'adr-stat mono', d.liveBps > 0 ? fmtBitRate(d.liveBps) : d.deltaBytes > 0 ? fmtBytes(d.deltaBytes) : '活跃'))))
      : el('div', 'empty-box', '暂未识别到使用该应用的设备')
  ), modalFooter(ctx, ['traffic/apps', '应用管控 →', true]));
}

function diagnosePonStage(pon = {}, pi = ponInfo(pon)) {
  const stage = optical(pon, pi);
  const rx = pon.rx_dbm != null && Number.isFinite(+pon.rx_dbm) ? +pon.rx_dbm : null;
  const rxHealth = rx == null
    ? { tone: 'muted', label: '未采集', detail: '光功率未采集（正常参考区间 -8 ~ -24 dBm）' }
    : rx < -27
      ? { tone: 'danger', label: '光衰过弱', detail: `RX ${fmtDbm(rx)} 低于 -27 dBm，极易断光或无法注册（正常区间 -8 ~ -24 dBm）` }
      : rx < -24
        ? { tone: 'warn', label: '收光临界', detail: `RX ${fmtDbm(rx)} 偏弱，建议清洁法兰头或排查光纤弯折（正常区间 -8 ~ -24 dBm）` }
        : rx > -6
          ? { tone: 'danger', label: '光强过载', detail: `RX ${fmtDbm(rx)} 超过 -6 dBm，存在光模块过载风险（正常区间 -8 ~ -24 dBm）` }
          : rx > -8
            ? { tone: 'warn', label: '收光略强', detail: `RX ${fmtDbm(rx)} 略高于建议上限（正常区间 -8 ~ -24 dBm）` }
            : { tone: 'ok', label: '收光充沛', detail: `RX ${fmtDbm(rx)} 处于正常参考区间 (-8 ~ -24 dBm)` };

  return { ...stage, rxHealth };
}

function openNodeModal(ctx, kind, ov, verdict) {
  const m = extractSys(ov), home = m.home, pon = home.pon || {}, wan = home.wan || {}, wf = deriveWifiStatus(ov);
  const pi = ponInfo(pon), diag = diagnosePonStage(pon, pi);
  const link = overviewLink(home, verdict);
  let title, body, links;
  if (kind === 'internet') {
    const rates = wanRates(ov);
    const wanIp = wan.ipv4 || wan.ip || home.internet?.ip || '';
    const wanIp6 = wan.ipv6 || home.internet?.ipv6 || '';
    const protoTxt = link.type;
    const probeMs = probeRtt(wan.rtt_ms);
    title = '互联网与宽带拨号诊断';
    links = [['wan/interfaces', '拨号与接口设置 →', true], ['wan/multiwan', '多线设置 →', false], ['traffic/history', '流量统计 →', false]];
    body = el('div', 'stack',
      renderAlert(link.tone === 'muted' ? 'info' : link.tone, link.label, link.detail),
      kvDl([
        ['连接状态', link.label + ' · ' + protoTxt, 1],
        ['承载接口', link.iface || '--', 1],
        ['出口 IPv4', wanIp || (home.internet?.bridge_mode ? '桥接透传（由下级路由拨号）' : '--'), 1],
        ...(wanIp6 ? [['出口 IPv6', wanIp6, 1]] : []),
        ['实时吞吐', '↓ ' + fmtBitRate(rates.down) + ' / ↑ ' + fmtBitRate(rates.up), 1],
        ['累计流量', `${fmtBytes(wan.rx_bytes)} / ${fmtBytes(wan.tx_bytes)}`, 1],
        ['外网探测', probeMs != null ? `${probeMs.toFixed(1)} ms` : '—', 1],
        ['默认路由', wan.default_route === true ? '已就绪' : wan.default_route === false ? '无' : '--'],
      ]));
  } else if (kind === 'pon') {
    title = pi.label + ' 光路与注册状态';
    links = [['wan/pon', '光模块与认证设置 →', true], ['wan/interfaces', '管理接口 →', false]];
    const stepper = el('div', 'pon-stage-stepper', ...PON_STAGE_META.slice(0, 5).map((st) => {
      const done = diag.online || (diag.stageNum > st.num && diag.stageNum <= 5);
      const isCur = !diag.online && diag.stageNum === st.num;
      const clsName = done ? 'pon-stage-step is-done'
        : isCur ? `pon-stage-step ${diag.tone === 'danger' ? 'is-fault' : 'is-warn'}`
        : 'pon-stage-step';
      return el('div', clsName, el('strong', 'mono', st.code), el('span', null, st.label));
    }));
    body = el('div', 'stack',
      renderAlert(diag.tone, `${pi.label} · ${diag.title}`, diag.reason),
      pi.isEpon ? null : stepper,
      kvDl([
        ['当前注册阶段', `${diag.title}${pon.state ? ` (${pon.state})` : ''}`, 1],
        ['收光功率 RX', `${fmtDbm(pon.rx_dbm)} · ${diag.rxHealth.label}（正常参考 -8 ~ -24 dBm）`, 1],
        ['发光功率 TX', fmtDbm(pon.tx_dbm), 1],
        ['偏流 / 温度', `${pon.bias_ma != null ? `${(+pon.bias_ma).toFixed(2)} mA` : '--'} · ${pon.temp_c != null ? `${(+pon.temp_c).toFixed(1)} °C` : '--'}`, 1],
        ['局端 OLT / ONU', `${pon.olt_vendor || '--'} / ${pon.onu_id || '--'}`, 1],
      ]));
  } else if (kind === 'wifi') {
    const rf = (v) => (v === true ? '运行中' : v === false ? '未开启' : '未采集');
    title = '无线与 Wi-Fi 7 MLO 诊断'; links = [['wireless/radios', '无线设置 →', true], ['clients/list', '在线终端 →', false]];
    body = el('div', 'stack', wf.degraded ? renderAlert('warn', wf.badge, wf.reason) : null, kvDl([
      ['运行状态', `${wf.badge} · ${wf.detail}`],
      ['Wi-Fi 7 MLO', wf.wifi7.configured ? (wf.wifi7.active ? `在线 (${wf.wifi7.ssid || '已开启'})` : `异常 (${wf.wifi7.links ?? 0}/2)`) : '双频独立模式'],
      ['2.4G / 5G 射频', `${rf(wf.up24)} / ${rf(wf.up5)}`],
      ['信道与频宽', wf.info.join(' · ') || '未采集', 1],
    ]));
  } else {
    const model = home.device?.model || ov?.board_id || '光猫';
    const fVer = m.ferro6?.version || '';
    title = `${model} 硬件加速概览`; links = [['lab/hwdiag', '硬件诊断 →', true], ['traffic/qos', '流控加速 →', false]];
    body = el('div', 'stack',
      modalHero(renderBrandLogoSvg({ size: 42, variant: 'core', state: 'ok' }), `FerroOS ${fVer} · ${model}`, `${home.device?.kernel || 'Linux 7.3'} · 已运行 ${home.device?.uptime_sec != null ? fmtDuration(home.device.uptime_sec) : '--'}`),
      kvDl([
        [m.coreCount === 2 ? '双核处理器' : `${m.coreCount} 核处理器`, `${m.cores.map((c) => `CPU${c.id} ${c.pct ?? '--'}%`).join(' · ')}${m.mhz0 ? ` (${m.mhz0} MHz)` : ''}`, 1],
        ['系统可用 / 系统可见', [m.mReading, m.mLayout, m.mFixed].filter(Boolean).join(' · '), 1],
        ['NPU 硬件转发', m.l2Rejected ? 'L2 桥降级' : m.hasFt ? `转发硬解 ${m.ftPct}% (${m.ftHw}/${m.ftTot}) · ZCAM ${m.zcC && m.zcU != null ? m.zcU + '/' + m.zcC : '--'}` : m.hwF > 0 ? `硬解 ${m.hwR.text} · ZCAM ${m.zcC && m.zcU != null ? m.zcU + '/' + m.zcC : '--'}` : m.l2Active ? `L2 硬件桥 (${m.l2brPonBridges})` : m.hwR.text, 1],
        ['无线 / 加密引擎', `${m.woe.active ? `WOE ${m.woe.stas} STA` : 'WOE 待命'} · ${m.sec.active ? `SEC ${fmtCount(m.sec.hwPackets)} 包` : m.sec.present ? 'SEC 待命' : 'SEC 未启用'}`, 1],
        ['NAT 模式', m.fullconeOn ? 'FullCone 硬件加速' : m.fullconeState === false ? '标准对称 NAT' : '未采集'],
      ]));
  }
  ctx.store.openModal(title, body, modalFooter(ctx, ...links));
}

/* ── Row 1 [12 cols]: Full-Width 4-Stage Interactive Optical Topology + Inline Health Strip ── */

function createTopologyCtrl(ctx, getOv, getClients, getRadar) {
  const circuits = createCircuitPanel(ctx, 'overview');
  const getVerdict = () => circuits.verdict();
  const dot = el('i', 'status-dot'), lbl = el('span', null, '待采集');
  const bdg = btn('badge', [dot, lbl], () => openHealthAuditModal(ctx, getOv(), getClients(), getVerdict()),
    { title: '全链路体检', 'aria-label': '全链路体检', 'aria-haspopup': 'dialog' });
  let alertKey = '', lastWanSig = '', lastPonSig = '';
  const alertH = el('div', 'ov-hero-alert');
  vis(alertH, false);

  // Tunnel telemetry belongs to the IPsec branch, not both locations.
  const mkHealthPill = (titleText) => {
    const d = el('i', 'status-dot is-muted');
    const v = el('strong', 'hp-val mono', '--');
    const node = el('span', 'health-pill', el('span', 'hp-top', d, titleText), v);
    return { dot: d, val: v, el: node };
  };
  const hpCnLabel = el('span', null, '探测时延');
  const hpCn = mkHealthPill(hpCnLabel);
  const hpOpt = mkHealthPill('光路收光');
  const hpDns = mkHealthPill('DNS 解析');
  const healthStrip = el('div', 'health-inline-strip', hpCn.el, hpOpt.el, hpDns.el);

  const makeNode = (kind, route, title, hint) => {
    const icon = el('span', 'ov-topo-badge-slot');
    const step = el('span', 'ov-topo-step');
    const name = el('b', 'ov-topo-node-title', title);
    const node = btn('ov-topo-node ' + kind, [icon, el('div', 'ov-topo-node-meta', name, step)],
      () => openNodeModal(ctx, route, getOv(), getVerdict()), { title: hint });
    return { node, icon, step, name };
  };
  const internet = makeNode('is-wan', 'internet', '互联网', '查看宽带连接与地址');
  const line = makeNode('is-pon', 'pon', '光路', '查看光路注册阶段和光功率');
  const beams = () => el('div', 'ov-beams', el('i', 'is-dn'), el('i', 'is-up'));
  const shortLink = beams(), opticalLink = beams();
  const down = el('span', 'mono is-dn'), up = el('span', 'mono is-up');
  const rateLink = el('div', 'ov-rate-link', down, opticalLink, up);
  const coreTitle = el('b', 'ov-topo-node-title');
  const coreNode = btn('ov-topo-node is-core', [
    el('span', 'ov-topo-core-badge', renderBespokeSvg('g100s-router', { width: 36, style: { '--fo-link': 'var(--ok)' } })),
    coreTitle,
  ], () => openNodeModal(ctx, 'gateway', getOv()), { title: '光猫与硬件加速详情' });
  const fork = fanout();

  // Stage 4: Compact Inline Shadcn Endpoint Pills (Wi-Fi 7 / 有线 LAN / IPsec — zero truncation)
  const mkBranch = (clsName, iconNode, titleText, onClick) => {
    const t = el('b', null, titleText);
    const valNum = el('b', null, '0');
    const valUnit = el('span', null, ' 台');
    const node = btn(`ov-topo-branch ${clsName}`, [
      el('span', 'topo-br-ic', iconNode),
      el('span', 'topo-br-lbl', t),
      el('span', 'topo-br-val mono', valNum, valUnit),
    ], onClick);
    return { el: node, title: t, valNum, valUnit };
  };
  const brWifi = mkBranch('is-wifi', renderBespokeSvg('wifi7-mlo', { width: 15, style: { '--fo-accent': 'var(--accent)' } }), 'Wi-Fi 7', () => openNodeModal(ctx, 'wifi', getOv()));
  const brWired = mkBranch('is-wired', renderTopoNodeSvg('wired', 15), '有线 LAN', () => ctx.store.navigate('clients/list'));
  const brSec = mkBranch('is-sec', renderBespokeSvg('bttl-sec-shield', { width: 15, style: { '--fo-accent': 'var(--ok)' } }), 'IPsec', () => ctx.store.navigate('security/proxy'));
  const branchesWrap = el('div', 'ov-topo-branches', brWifi.el, brWired.el, brSec.el);

  const clientSummary = btn('btn btn-sm btn-ghost ov-client-summary', '在线终端 →', () => ctx.store.navigate('clients/list'));
  const stageWrap = el('div', 'ov-topo-stage-wrap',
    internet.node, shortLink, line.node, rateLink, coreNode, fork.svg, branchesWrap);
  const body = el('div', 'ov-topo-body', alertH, stageWrap,
    circuits.el);
  const topoTitle = el('h3', null, '光路拓扑');
  const card = renderCard(
    el('div', 'spread ov-topo-head',
      el('div', 'row ov-hd-left', topoTitle, bdg, clientSummary),
      el('div', 'ov-topo-head-ops', healthStrip)),
    body,
    null,
    'ov-span-12 ov-topo-card'
  );

  function update(ov, clients, radarSt = getRadar?.()) {
    circuits.update({ overview: ov });
    const caps = ctx?.board?.capabilities || ov?.capabilities || {};
    const hasPon = caps.has_pon !== false;
    const hasWifi = caps.has_wifi !== false;
    txt(topoTitle, hasPon ? '光路拓扑' : '网络拓扑');
    vis(line.node, hasPon);
    vis(shortLink, hasPon);
    vis(hpOpt.el, hasPon);
    vis(brWifi.el, hasWifi);
    const verdict = getVerdict();
    const m = extractSys(ov), home = m.home, pon = home.pon || {}, wan = home.wan || {}, wf = deriveWifiStatus(ov);
    const pi = ponInfo(pon), diag = diagnosePonStage(pon, pi), link = overviewLink(home, verdict);
    const netUp = link.up;
    const fault = tone => tone === 'danger' || tone === 'warn';
    const onEthernet = !hasPon || (link.wired && netUp && !diag.online);
    const opticalFault = hasPon && !onEthernet && fault(diag.tone);
    const alarm = hasPon && !onEthernet && diag.online && fault(diag.rxHealth.tone);
    // Registration is independent from WAN service. Never convert unknowns
    // (including O5 with no identified WAN) into a fault or a success.
    const alertInfo = opticalFault ? [diag.tone, '光路 · ' + diag.title, diag.reason]
      : fault(link.tone) ? [link.tone, link.label, link.detail]
      : alarm ? [diag.rxHealth.tone, diag.rxHealth.label, '收光 ' + fmtDbm(pon.rx_dbm)]
      : (hasWifi && wf.degraded) ? ['warn', wf.badge, wf.reason] : null;
    const [topTone, topLabel] = alertInfo || (!netUp ? [link.tone, link.label]
      : !hasPon ? ['ok', '外网在线']
      : onEthernet ? ['ok', '以太网上联'] : !diag.online ? ['info', '光路待确认']
      : link.bridge ? ['ok', '桥接已启用'] : ['ok', '全链路在线']);
    cls(bdg, 'badge badge-' + topTone); cls(dot, 'status-dot is-' + topTone); txt(lbl, topLabel);
    const nk = alertInfo ? alertInfo.join('|') : '';
    if (nk !== alertKey) {
      alertKey = nk; clearEl(alertH);
      if (alertInfo) alertH.appendChild(renderAlert(alertInfo[0], alertInfo[1], alertInfo[2]));
      vis(alertH, Boolean(alertInfo));
    }

    // Inline 4-Path Health Strip (探测时延 / IPsec 隧道 / 光路收光 / DNS 解析)
    const targets = Array.isArray(radarSt?.targets) ? radarSt.targets : [];
    const findMs = (re) => {
      const hit = targets.find(x => x?.ok === true && typeof x.label === 'string' && re.test(x.label) && probeRtt(x.rtt_ms) != null);
      return hit ? +hit.rtt_ms : null;
    };
    // WAN RTT comes from SQM autorate, not the broadband gateway.
    const gwMs = radarSt?.error ? null : findMs(/^宽带网关$/);
    const delayMs = gwMs ?? probeRtt(wan.rtt_ms);
    const delayLabel = gwMs != null ? '网关时延' : delayMs != null ? '外网探测' : '探测时延';
    const delayText = delayMs == null ? '—' : delayMs.toFixed(1) + ' ms';
    const dnsMs = findMs(/DNS/i);
    const tunTarget = targets.find((x) => /隧道|IPsec/i.test(String(x?.label || '')));
    const tunMs = tunTarget?.ok && tunTarget.rtt_ms != null && Number.isFinite(+tunTarget.rtt_ms) ? +tunTarget.rtt_ms : null;
    const msTone = (ms) => (ms == null ? 'muted' : ms < 35 ? 'ok' : ms < 90 ? 'info' : 'warn');

    cls(hpCn.dot, 'status-dot is-' + msTone(delayMs));
    if (hpCnLabel.textContent !== delayLabel) txt(hpCnLabel, delayLabel);
    if (hpCn.val.textContent !== delayText) txt(hpCn.val, delayText);

    const tunActive = Boolean(m.sec.active || tunMs != null);
    const tunTone = m.sec.hwErrors > 0 ? 'danger' : tunActive ? 'info' : m.sec.present ? 'ok' : 'muted';
    const rxVal = pon.rx_dbm != null && !Number.isNaN(+pon.rx_dbm) ? +pon.rx_dbm : null;
    const optTone = alarm ? diag.rxHealth.tone : diag.tone;
    cls(hpOpt.dot, 'status-dot is-' + (rxVal == null ? 'muted' : diag.rxHealth.tone));
    txt(hpOpt.val, fmtDbm(rxVal));

    const dnsTests = targets.filter(x => /DNS/i.test(String(x?.label || '')));
    const dnsFail = dnsTests.length > 0 && dnsTests.every(x => x.ok === false);
    cls(hpDns.dot, 'status-dot is-' + (dnsFail ? 'warn' : msTone(dnsMs)));
    txt(hpDns.val, dnsFail ? '未响应' : dnsMs != null ? dnsMs.toFixed(1) + ' ms' : '--');

    if (lastWanSig !== link.tone) {
      lastWanSig = link.tone;
      clearEl(internet.icon);
      internet.icon.appendChild(renderTopoBadgeSvg('globe', { size: 34, state: link.tone }));
    }
    internet.node.dataset.tone = link.tone;
    txt(internet.step, link.label);
    internet.node.title = [link.type, link.iface, link.label].filter(Boolean).join(' · ');
    const ponPowerPct = rxVal == null ? 0 : clamp((rxVal + 30) * 100 / 22);
    const ponSig = optTone;
    if (lastPonSig !== ponSig) {
      lastPonSig = ponSig;
      clearEl(line.icon);
      line.icon.appendChild(renderTopoBadgeSvg('fiber', { size: 34, state: optTone, powerPct: ponPowerPct }));
    }
    line.node.dataset.tone = optTone;
    txt(line.name, pi.short);
    txt(line.step, diag.title);
    line.node.title = 'RX ' + fmtDbm(rxVal) + ' · TX ' + fmtDbm(pon.tx_dbm);
    const rates = wanRates(ov);
    const flowing = hasPon ? (netUp && diag.online && !link.wired) : netUp;
    const speed = rate => !flowing || !rate ? 'off' : rate < 1e6 ? 'low' : rate < 50e6 ? 'med' : 'high';
    for (const rail of [shortLink, opticalLink]) {
      rail.dataset.down = speed(rates.down);
      rail.dataset.up = speed(rates.up);
    }
    txt(down, '↓ ' + fmtBitRate(rates.down).padStart(11));
    txt(up, '↑ ' + fmtBitRate(rates.up).padStart(11));
    rateLink.title = link.iface ? '采样接口：' + link.iface : '当前宽带接口速率';
    const model = home.device?.model || ov?.board_id || '光猫';
    txt(coreTitle, String(model).replace(/^(?:ZTE\s+)?ZXEN\s+/i, ''));

    // Stage 4: 3 Parallel Branches (Wi-Fi 7 MLO / 有线 LAN / IPsec 硬件隧道)
    let count = home.clients?.online, wc = home.clients?.wireless, lc = home.clients?.wired;
    if (Array.isArray(clients)) {
      const seen = new Set();
      wc = lc = count = 0;
      for (const c of clients) {
        if (!c || c.online === false || c.connection === 'offline') continue;
        const mac = c.mac?.toLowerCase();
        if (mac && seen.has(mac)) continue;
        if (mac) seen.add(mac);
        count++;
        if (isWifi(c)) wc++;
        else if (isWired(c)) lc++;
      }
    }
    txt(clientSummary, count == null ? '在线终端 →' : '在线 ' + count + ' 台 →');
    const rawPorts = Array.isArray(home.ports) ? home.ports : [];
    const lanUpCnt = rawPorts.filter((p) => /^lan\d+$/i.test(String(p?.name || '')) && p?.up).length;

    const branchLive = [wf.tone === 'ok' || wf.up24 || wf.up5, lanUpCnt > 0 || lc > 0, tunActive];
    fork.paths.forEach((path, i) => path.setAttribute('opacity', branchLive[i] ? '.82' : '.22'));
    cls(brWifi.el, `ov-topo-branch is-wifi${wf.degraded ? ' is-warn' : wf.tone === 'ok' ? ' is-ok' : ''}`);
    txt(brWifi.title, wf.degraded ? wf.badge : wf.wifi7.active ? 'Wi-Fi 7' : wf.tone === 'muted' ? wf.badge : 'Wi-Fi');
    brWifi.el.title = wf.info.length ? wf.info.join(' / ') : wf.detail;
    txt(brWifi.valNum, String(wc ?? '—'));
    txt(brWifi.valUnit, ' 台');

    cls(brWired.el, `ov-topo-branch is-wired${lc > 0 || lanUpCnt > 0 ? ' is-ok' : ''}`);
    brWired.el.title = lanUpCnt + ' 个网口已连接';
    txt(brWired.valNum, String(lc ?? '—'));
    txt(brWired.valUnit, ' 台');

    cls(brSec.el, `ov-topo-branch is-sec${tunTone === 'danger' ? ' is-danger' : tunTone === 'info' ? ' is-info' : tunTone === 'ok' ? ' is-ok' : ''}`);
    brSec.el.title = m.sec.active ? '硬件加速运行中' : 'IPsec';
    if (tunMs != null) {
      txt(brSec.valNum, tunMs.toFixed(0));
      txt(brSec.valUnit, ' ms');
    } else if (m.sec.active) {
      txt(brSec.valNum, fmtCount(m.sec.hwPackets));
      txt(brSec.valUnit, ' 包');
    } else {
      txt(brSec.valNum, m.sec.present ? '待命' : '未启用');
      txt(brSec.valUnit, '');
    }
  }

  return { el: card, update, getVerdict, onChange: circuits.onChange, start: () => circuits.start(), stop: () => circuits.stop() };
}

/* ── Row 2 Left [6 cols]: Real-time Throughput & Clear Optical Dual-Wave Chart ── */

function createTrafficCardCtrl(ctx, getVerdict) {
  const bdg = renderBadge('info', '实时采样');

  const mkKpi = (c, ic, l) => {
    const v = el('span', 'mono', '0'), ue = el('span', 'sk-unit', 'bps');
    return { v, u: ue, el: el('div', `speed-kpi${c ? ` ${c}` : ''}`, el('div', 'sk-head', el('span', 'sk-arrow', renderUiIconSvg(ic, 15)), l), el('div', 'sk-num', v, ue)) };
  };
  const kDl = mkKpi('', 'down', '实时下行'), kUl = mkKpi('is-up', 'up', '实时上行');

  // Clear Optical Dual-Wave Oscilloscope (NEVER a black box!)
  const W = 600, H = 148, pT = 14, baseY = H - 8, midY = (pT + baseY) / 2, id = ++svgUid;
  const gD = `fDl${id}`, gU = `fUl${id}`;
  const grad = (gid, c, op) => sEl('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, sEl('stop', { offset: '0%', 'stop-color': c, 'stop-opacity': op }), sEl('stop', { offset: '100%', 'stop-color': c, 'stop-opacity': '0.01' }));
  const mkP = (a) => sEl('path', { d: '', ...a });
  const dlA = mkP({ fill: `url(#${gD})` }), ulA = mkP({ fill: `url(#${gU})` });
  const dlL = mkP({ fill: 'none', stroke: 'var(--chart-down)', 'stroke-width': 2.1, 'vector-effect': 'non-scaling-stroke' });
  const ulL = mkP({ fill: 'none', stroke: 'var(--chart-up)', 'stroke-width': 1.8, 'vector-effect': 'non-scaling-stroke' });
  const gl = (y, st, da) => sEl('line', { x1: 0, y1: y, x2: W, y2: y, stroke: st, ...(da ? { 'stroke-dasharray': da } : {}) });
  const svg = sEl('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' },
    sEl('defs', {}, grad(gD, 'var(--chart-down)', '0.22'), grad(gU, 'var(--chart-up)', '0.16')),
    gl(pT, 'var(--line)', '4,4'), gl(midY, 'var(--line)', '4,4'), gl(baseY, 'var(--border)'), dlA, ulA, dlL, ulL);

  const sTop = el('span', 'ov-scale-top', '250 Kbps');
  const sMid = el('span', 'ov-scale-mid', '125 Kbps');
  const scale = el('div', 'ov-chart-scale mono t-micro', sTop, sMid, el('span', 'ov-scale-zero', '0'));
  const gV = el('span', 'ov-chart-guide');
  const dDl = el('span', 'ov-chart-dot is-dl');
  const dUl = el('span', 'ov-chart-dot is-ul');
  const tipDn = el('span', 'mono ov-tip-dn', '');
  const tipUl = el('span', 'mono ov-tip-ul', '');
  const tipTs = el('span', 'mono ov-tip-ts', '');
  const tip = el('div', 'chart-tip', tipDn, tipUl, tipTs);
  [gV, dDl, dUl, tip].forEach((n) => vis(n, false));
  const waveBox = h('div', {
    class: 'chart-box optical-well',
    tabindex: '0',
    'aria-label': '实时吞吐波形',

  }, svg, scale, gV, dDl, dUl, tip);

  let pts = [], cDl = [], cUl = [], idx = -1;
  const hide = () => { idx = -1; [gV, dDl, dUl, tip].forEach((e) => vis(e, false)); };
  const show = (i) => {
    if (!pts.length) return;
    idx = Math.max(0, Math.min(pts.length - 1, i));
    const p = pts[idx], [cx, yd] = cDl[idx], yu = cUl[idx][1], xp = (cx / W) * 100;
    const d = fmtSpeedPair(p.rx), u = fmtSpeedPair(p.tx);
    gV.style.left = dDl.style.left = dUl.style.left = `${xp}%`;
    dDl.style.top = `${(yd / H) * 100}%`; dUl.style.top = `${(yu / H) * 100}%`;
    txt(tipDn, `↓ ${d.val} ${d.unit}`);
    txt(tipUl, `↑ ${u.val} ${u.unit}`);
    txt(tipTs, p.ts || '');
    vis(tipTs, Boolean(p.ts));
    tip.style.left = xp > 56 ? '8px' : 'auto'; tip.style.right = xp > 56 ? 'auto' : '8px';
    [gV, dDl, dUl, tip].forEach((e) => vis(e, true));
  };
  const pick = (e) => { const r = waveBox.getBoundingClientRect?.(); if (r?.width && pts.length >= 2) show(Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (pts.length - 1))); };
  waveBox.addEventListener('pointermove', pick); waveBox.addEventListener('pointerdown', pick);
  waveBox.addEventListener('pointerleave', hide); waveBox.addEventListener('blur', hide);
  waveBox.addEventListener('keydown', (e) => {
    if (!pts.length) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); show(idx < 0 ? pts.length - 1 : idx + (e.key === 'ArrowRight' ? 1 : -1)); }
    else if (e.key === 'Escape') hide();
  });

  const speedPairRow = el('div', 'flat-metrics-2 ov-speed-pair', kDl.el, kUl.el);
  const body = el('div', 'traffic-body', speedPairRow, waveBox);
  const card = renderCard(
    cardHead('实时流量', bdg, ghostNav(ctx, 'traffic/history', '流量统计 →')),
    body,
    null,
    'ov-span-12 ov-traffic-card'
  );
  const setP = (l, a, c) => { const d = bezierPath(c, pT, baseY); l.setAttribute('d', d); a.setAttribute('d', `${d} L ${W},${baseY} L 0,${baseY} Z`); };

  function updateBadge(ov) {
    const home = ov?.home || {}, wan = home.wan || {};
    const wanState = overviewLink(home, getVerdict());
    const netUp = wanState.up;
    const wIf = String(wan.ifname || '').trim();
    setBadge(bdg, wanState.tone === 'ok' ? 'info' : wanState.tone, netUp && wanState.tone === 'ok' ? (wIf ? `WAN · ${wIf}` : '实时采样') : wanState.label);

  }

  function update(ov) {
    updateBadge(ov);
    const wan = ov?.home?.wan || {};
    const s = syncTraffic(ov), last = s[s.length - 1] || { rx: 0, tx: 0 };
    const rates = wanRates(ov);
    const shown = n => n == null ? {val: '--', unit: ''} : fmtSpeedPair(n);
    const dn = shown(rates.down), up = shown(rates.up);
    txt(kDl.v, dn.val); txt(kDl.u, dn.unit); kDl.el.title = '累计 ' + fmtBytes(wan.rx_bytes);
    txt(kUl.v, up.val); txt(kUl.u, up.unit); kUl.el.title = '累计 ' + fmtBytes(wan.tx_bytes);

    pts = s.length >= 2 ? s : [{ rx: last.rx, tx: last.tx, ts: '' }, { rx: last.rx, tx: last.tx, ts: '' }];
    let pRx = 0, pTx = 0;
    pts.forEach((p) => { if (p.rx > pRx) pRx = p.rx; if (p.tx > pTx) pTx = p.tx; });
    const t = Math.max(250_000, Math.max(pRx, pTx) * 1.15), pw = 10 ** Math.floor(Math.log10(t)), f = t / pw;
    const maxV = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pw;
    const xAt = (i) => (pts.length <= 1 ? 0 : (i / (pts.length - 1)) * W), yAt = (v) => pT + (1 - Math.min(1, v / maxV)) * (baseY - pT);
    cDl = pts.map((p, i) => [xAt(i), yAt(p.rx)]); cUl = pts.map((p, i) => [xAt(i), yAt(p.tx)]);
    setP(dlL, dlA, cDl); setP(ulL, ulA, cUl);
    const t1 = fmtSpeedPair(maxV), t2 = fmtSpeedPair(maxV / 2);
    txt(sTop, `${t1.val} ${t1.unit}`); txt(sMid, `${t2.val} ${t2.unit}`);
    const pkD = fmtSpeedPair(pRx), pkU = fmtSpeedPair(pTx);
    waveBox.title = '窗口峰值 ↓ ' + pkD.val + ' ' + pkD.unit + ' / ↑ ' + pkU.val + ' ' + pkU.unit;
    if (idx >= 0) show(Math.min(idx, pts.length - 1));
  }

  return { el: card, update, updateBadge };
}

// The same controllers stay mounted on both pages. SSE patches the numbers
// and SVG arcs, never the focused button or an open dialog.
function createSiliconCtrl(ctx, getOv, expanded = false) {
  const pools = { bmu: 'BMU', se_hash: 'SE Hash', idm: 'IDM', ipsec: 'IPsec',
    woe_ddr: 'WOE DDR', tcf: 'TCF', secmon: '安全监控', other: '其他硬件' };
  const capacity = kb => kb == null ? '—' : kb < 1024 ? kb + ' KiB' : mb(kb) + ' MB';
  const fmtCore = (load, freq) => [load == null ? '—' : load + '%', freq && freq + ' MHz'].filter(Boolean).join(' · ');
  function details(key, m) {
    if (key === 'cpu') return [
      ...m.cores.map((c) => [`CPU ${c.id}`, fmtCore(c.pct, c.mhz)]),
      ['调频策略', GOV_MAP[m.gov]?.[0] || m.gov || '—'],
      ['负载 · 1 / 5 / 15 分钟', [m.cpu.load1 ?? m.npu.system?.load1, m.cpu.load5, m.cpu.load15].map(n => n ?? '—').join(' / ')],
      ['软中断', m.sirq == null ? '—' : m.sirq + '%'], ['硬中断', m.irq == null ? '—' : m.irq + '%'],
      ['处理器温度', m.therms[0] == null ? '—' : m.therms[0] + ' °C'],
    ];
    if (key === 'memory') return [
      ['可用 / 系统可见', m.mReading],
      ...(m.mLayout ? [['内存分配', m.mLayout]] : []),
      ...(m.mFixed ? [['系统固定占用', m.mFixed]] : []),
      ['活跃', capacity(m.mTot ? m.mAct : null)], ['缓存和缓冲区', capacity(m.mTot ? m.mBuf : null)],
      ['Slab', capacity(m.mTot ? m.mSlab : null)],
      ...Object.entries(pools).filter(([id]) => m.shares?.layout && m.pools?.[id] > 0)
        .map(([id, title]) => [title, capacity(m.pools[id])]),
    ];
    return [
      ['硬件转发', m.l2Rejected ? 'L2 桥降级' : m.hasFt ? '转发硬解 ' + m.ftPct + '% (' + m.ftHw + '/' + m.ftTot + ')' : m.l2Active ? 'L2 硬件桥' : m.hwR.text],
      ['ZCAM', zcam(m)], ['硬件流', m.ddrF], ['活跃连接', m.ctTot],
      ['NAT', m.fullconeState == null ? '—' : m.fullconeOn ? 'FullCone' : '标准 NAT'],
      ['拥塞控制', m.off.tcp_cc?.toUpperCase() || '—'],
      ['BTTL SEC', m.sec.present ? fmtCount(m.sec.hwPackets) + ' 包 · ' + m.sec.hwErrors + ' 错' : '未启用'],
    ];
  }
  const zcam = m => m.zcC && m.zcU != null ? m.zcU + ' / ' + m.zcC : '未采集';
  const setTxt = (n, v) => { if (n && n.textContent !== v) txt(n, v); };
  const fmtGhzNum = (mhz) => (mhz % 100 === 0 ? (mhz / 1000).toFixed(1) : (mhz / 1000).toFixed(2).replace(/0$/, ''));
  const fmtFreq = (mhz) => {
    if (mhz == null || !(mhz > 0)) return '';
    return mhz >= 1000 ? fmtGhzNum(mhz) + 'GHz' : mhz + 'MHz';
  };
  const fmtFreqRange = (lo, hi) => {
    if (lo == null || hi == null) return '';
    if (lo === hi) return fmtFreq(hi);
    if (hi >= 1000) {
      const a = fmtGhzNum(lo), b = fmtGhzNum(hi);
      return a === b ? b + 'GHz' : `${a}–${b}GHz`;
    }
    return `${lo}–${hi}MHz`;
  };
  const loadTone = (pct) => (pct == null ? '' : pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '');

  function createCpuCoresStrip() {
    const box = el('span', 'cpu-cores');
    box.hidden = true;
    let slotKey = '';
    let slots = [];

    const ensureSlots = (layout, count) => {
      const nextKey = layout + ':' + count;
      if (slotKey === nextKey) return;
      slotKey = nextKey;
      box.dataset.layout = layout;
      clearEl(box);
      slots = Array.from({ length: count }, () => {
        const id = el('span', 'cpu-core-id');
        const freq = el('span', 'cpu-core-freq');
        const pct = el('span', 'cpu-core-pct');
        const item = el('span', 'cpu-core-item', id, freq, pct);
        box.appendChild(item);
        return { item, id, freq, pct };
      });
    };

    const patchSlot = (s, idText, freqText, pctText, tone = '') => {
      setTxt(s.id, idText);
      setTxt(s.freq, freqText);
      setTxt(s.pct, pctText);
      const hasFreq = freqText ? '1' : '0';
      const hasPct = pctText ? '1' : '0';
      if (s.item.dataset.hasFreq !== hasFreq) s.item.dataset.hasFreq = hasFreq;
      if (s.item.dataset.hasPct !== hasPct) s.item.dataset.hasPct = hasPct;
      if ((s.item.dataset.tone || '') !== tone) s.item.dataset.tone = tone;
    };

    function update(cores) {
      const list = Array.isArray(cores) ? cores : [];
      const hasData = list.some((c) => (c.mhz != null && c.mhz > 0) || c.pct != null);
      if (!hasData) {
        box.hidden = true;
        for (const s of slots) patchSlot(s, '', '', '', '');
        return;
      }
      box.hidden = false;
      const n = list.length;
      if (n <= 4 || (expanded && n <= 8)) {
        const layout = n <= 2 ? 'dual' : n <= 4 ? 'quad' : 'octa';
        ensureSlots(layout, n);
        for (let i = 0; i < n; i++) {
          const c = list[i];
          patchSlot(slots[i], 'C' + c.id, fmtFreq(c.mhz), c.pct != null ? c.pct + '%' : '', loadTone(c.pct));
        }
        return;
      }
      ensureSlots('summary', 2);
      const mhzVals = list.map((c) => c.mhz).filter((v) => v != null && v > 0);
      const minMhz = mhzVals.length ? Math.min(...mhzVals) : null;
      const maxMhz = mhzVals.length ? Math.max(...mhzVals) : null;
      const freqSpread = minMhz != null && maxMhz != null && minMhz !== maxMhz;
      let peak = list[0];
      for (let i = 1; i < n; i++) {
        const c = list[i];
        if (freqSpread) {
          if ((c.mhz ?? -1) > (peak.mhz ?? -1) || ((c.mhz ?? -1) === (peak.mhz ?? -1) && (c.pct ?? -1) > (peak.pct ?? -1))) peak = c;
        } else if ((c.pct ?? -1) > (peak.pct ?? -1)) {
          peak = c;
        }
      }
      const rangeText = fmtFreqRange(minMhz, maxMhz);
      const validPcts = list.map((c) => c.pct).filter((v) => v != null);
      const maxPct = validPcts.length ? Math.max(...validPcts) : null;
      patchSlot(slots[0], n + '核', rangeText, rangeText ? '' : (maxPct != null ? '峰值 ' + maxPct + '%' : ''), '');
      patchSlot(slots[1], '峰 C' + peak.id, fmtFreq(peak.mhz), peak.pct != null ? peak.pct + '%' : '', loadTone(peak.pct));
    }

    return { el: box, update };
  }

  const cpuCores = createCpuCoresStrip();
  const tile = (key, title, colors, route, link, extraEl = null) => {
    const ring = createRing(title, colors);
    const note = el('span', 'gauge-note');
    const name = el('b', 'gauge-title', title);
    const node = btn('gauge-button gauge-' + key, [name, ring.el, note, extraEl], () => {
      const rows = details(key, extractSys(getOv()));
      ctx.store.openModal(title + '详情', kvDl(rows), modalFooter(ctx, [route, link, true]));
    }, { 'aria-haspopup': 'dialog' });
    return { el: node, update(m, percent, legend, segments) {
      ring.update(percent, segments);
      if (key === 'memory' && m.shares?.layout && expanded) {
        const [used, available, reserved] = m.shares.segments;
        const signature = [used, available, reserved].map(mb).join('/');
        if (note.dataset.allocation !== signature) {
          clearEl(note);
          note.textContent = '';
          note.dataset.allocation = signature;
          for (const [tone, text] of [['used', '已用 ' + mb(used) + 'M'], ['available', '可用 ' + mb(available) + 'M'], ['reserved', '独占 ' + mb(reserved) + 'M']]) {
            note.appendChild(el('span', 'allocation-' + tone, text));
          }
        }
      } else {
        note.dataset.allocation = '';
        if (note.textContent !== legend) txt(note, legend);
      }
      node.setAttribute('title', details(key, m).map(([k, v]) => k + '：' + v).join('\n'));
    } };
  };
  const cpu = tile('cpu', 'CPU', ['blue'], 'system/general', '系统设置', cpuCores.el);
  const mem = tile('memory', '可用内存', ['blue', 'mint', 'ice'], 'system/logs', '日志与进程');
  const npu = tile('npu', '硬件转发', ['mint'], 'traffic/qos', '流控与加速');
  const chip = (title, route, iconKey, accentVar) => {
    const led = el('i'), titleEl = el('b', null, title), value = el('span');
    const ic = iconKey ? renderBespokeSvg(iconKey, { width: 16, className: 'engine-chip-ic', style: { '--fo-accent': accentVar } }) : null;
    const node = btn('engine-chip', [led, ic, titleEl, value], () => ctx.store.navigate(route));
    return { el: node, setTitle(t) { txt(titleEl, t); }, update(tone, label) {
      cls(led, 'status-dot is-' + tone); txt(value, label); node.dataset.tone = tone;
    } };
  };
  const woe = chip(woeEngineLabel(ctx, null), 'lab/hwdiag', 'wifi7-mlo', 'var(--accent)');
  const sec = chip('BTTL SEC', 'lab/hwdiag', 'bttl-sec-shield', 'var(--ok)');
  const hardware = el('div', 'gauge-panel' + (expanded ? ' is-expanded' : ''),
    el('div', 'ring-grid', cpu.el, mem.el, npu.el),
    el('div', 'engine-row', woe.el, sec.el));
  const installed = renderBadge('info', '');
  const card = renderCard(cardHead(expanded ? '资源使用情况' : '系统与硬件加速', expanded ? installed : null,
    expanded ? ghostNav(ctx, 'lab/hwdiag', '硬件诊断 →') : ghostNav(ctx, 'overview/resources', '系统资源 →')),
    hardware, null, expanded ? 'resource-summary' : 'ov-span-12 ov-hardware');

  function update(ov) {
    const m = extractSys(ov);
    const temp = thermalMeta(m.therms[0]);
    cpu.update(m, m.cTot, expanded && m.cpu.load1 != null ? '平均负载 ' + m.cpu.load1
      : temp.n == null ? '' : temp.n.toFixed(1) + ' °C');
    cpuCores.update(m.cores);
    const shares = m.shares;
    installed.hidden = !shares?.layout;
    if (shares?.layout) txt(installed, '物理内存 ' + mb(shares.total) + ' MB');
    const memoryLabel = !shares ? '未采集' : !shares.layout ? '可用 ' + mb(m.mAv) + 'M' :
      '可用 ' + mb(m.mAv) + 'M · 独占 ' + mb(shares.segments[2]) + 'M';
    mem.update(m, shares?.percent ?? null, memoryLabel, shares?.segments);
    const percent = m.ftTot > 0 ? offloadPercent(m.ftHw, m.ftTot)
      : m.ctTot > 0 || m.hwF > 0 ? offloadPercent(m.hwF, m.ctTot) : null;
    const state = m.l2Rejected ? 'L2 桥降级' : m.l2Active && !m.hasFt && !m.hwF ? 'L2 硬件桥'
      : percent === 0 ? '未命中' : m.zcC && m.zcU != null ? 'ZCAM ' + zcam(m) : percent == null ? '待采集' : '';
    npu.update(m, m.l2Rejected ? null : percent, state);
    npu.el.dataset.warning = String(m.l2Rejected || percent === 0);
    woe.setTitle(woeEngineLabel(ctx, ov));
    woe.update(m.woe.errors ? 'warn' : m.woe.active ? 'ok' : 'muted',
      (m.woe.active ? m.woe.stas + ' 台' : '待命') + (m.woe.active || m.woe.errors ? ' · ' + m.woe.errors + ' 错' : ''));
    sec.update(m.sec.hwErrors ? 'danger' : m.sec.active ? 'ok' : 'muted',
      (m.sec.active ? '硬解在线' : m.sec.present ? '待命' : '未启用') + (m.sec.active || m.sec.hwErrors ? ' · ' + m.sec.hwErrors + ' 错' : ''));
    sec.el.title = m.sec.present ? '硬解 ' + m.sec.hwPackets + ' 包' : 'BTTL SEC 未启用';
  }
  return { el: card, update };
}


/* ── Row 4 [12 cols]: Ultra-Slim 1x8 Mac Studio Anodized Backplane (Zero Nested Panel, Click -> Direct Modal) ── */

function createPortsCtrl(ctx, getOv) {
  const bdg = renderBadge('muted', '待采集');
  const strip = el('div', 'ports-strip-1x8');
  const usb = btn('btn btn-sm btn-ghost', 'USB 3.0', () => {
    const p = latestByName.get('usb');
    if (p) openPortModal(ctx, p, getOv());
  });
  const card = renderCard(cardHead('物理端口', bdg, el('div', 'row', usb, ghostNav(ctx, 'wan/interfaces', '接口设置 →'))), strip, null, 'ov-span-12 ov-ports-slim-card');
  let key = '', map = new Map(), latestByName = new Map();

  function update(ov, fttr) {
    const all = buildPorts(ctx, ov, fttr);
    latestByName = new Map(all.map(p => [p.name, p]));
    const list = all.filter(p => p.name !== 'usb');
    usb.hidden = !latestByName.has('usb');
    usb.title = latestByName.get('usb')?.sub || '';
    const n = list.filter(p => p.up).length;
    setBadge(bdg, n > 0 ? 'info' : 'muted', n + '/' + list.length + ' 已连接');

    const nk = list.map((p) => p.name).join('|');
    if (nk !== key) {
      key = nk; map = new Map(); clearEl(strip);
      strip.dataset.count = String(list.length);
      for (const p of list) {
        const pname = p.name;
        const led = el('i', 'status-dot');
        const ic = el('span', 'ov-port-ic'), nm = el('b', 'mono'), sp = el('small', 'mono');
        const b = btn('port-tile', [el('div', 'ov-port-top', nm, led), ic, sp], () => {
          const curP = latestByName.get(pname) || p;
          openPortModal(ctx, curP, getOv());
        }, { title: `点击查看 ${p.label || pname.toUpperCase()} 端口详情` });
        map.set(pname, { b, led, ic, nm, sp, sig: '' });
        strip.appendChild(b);
      }
    }
    for (const p of list) {
      const r = map.get(p.name);
      if (!r) continue;
      const isOpt = p.name === 'pon' || p.name === 'fttr0' || p.name === 'fttr' || p.name === 'sfp';
      const k = p.name === 'pon' ? ' is-pon' : p.name === 'fttr0' || p.name === 'fttr' ? ' is-fttr' : p.name === 'sfp' ? ' is-sfp' : '';
      cls(r.b, `port-tile${p.up ? ' is-up' : ''}${p.running ? ' is-running' : ''}${k}`);
      cls(r.led, `status-dot${p.up ? (isOpt ? ' is-info' : ' is-ok') : p.running ? ' is-info' : ''}`);
      txt(r.nm, p.name === 'pon' ? 'PON' : p.label || String(p.name).toUpperCase());
      txt(r.sp, portSpeed(p));
      const sg = `${Boolean(p.up)}:${p.speed || 0}:${Boolean(p.running)}:${Boolean(p.present)}:${p.kind || ''}`;
      if (sg !== r.sig) { r.sig = sg; clearEl(r.ic); r.ic.appendChild(renderPortVisualSvg(p.name, Boolean(p.up), p.speed, { running: p.running, present: p.present, kind: p.kind })); }
    }
  }
  return { el: card, update };
}

/* ── Row 4 Left: Shadcn Compact Data Table for Online Clients ── */

function createOnlineClientsCtrl(ctx) {
  const bdg = renderBadge('muted', '0 台');
  const host = el('div', 'ov-clients-host');
  const card = renderCard(
    cardHead('在线终端', bdg, ghostNav(ctx, 'clients/list', '终端管理 →')),
    host,
    null,
    'ov-clients-card'
  );
  let lastSig = '';

  function formatClientBadge(c) {
    if (isMlo(c)) return { cls: 'band-pill is-mlo', text: 'MLO · 5G+2.4G' };
    if (isWifi(c)) {
      const std = String(c.wifi_standard || '').trim();
      const band = String(c.band || '').trim();
      const lbl = std && band && !std.includes(band) ? `${std} · ${band}` : (std || (band ? `Wi-Fi ${band}` : 'Wi-Fi'));
      const tone = /2\.?4/i.test(band) ? 'is-24g' : 'is-5g';
      return { cls: `band-pill ${tone}`, text: lbl };
    }
    const iface = String(c.port_label || c.interface || '').trim().toUpperCase();
    return { cls: 'band-pill is-wired', text: /^LAN\d+$/i.test(iface) ? iface : '有线 LAN' };
  }

  function update(clients, ov) {
    const raw = Array.isArray(clients)
      ? clients
      : Array.isArray(ov?.home?.clients?.list)
        ? ov.home.clients.list
        : [];
    const seen = new Set();
    const online = [];
    for (const c of raw) {
      if (!c || c.online === false || c.connection === 'offline') continue;
      const key = String(c.mac || c.ip || c.hostname || '').toLowerCase();
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      const bps = pos(c.rx_bit_s ?? c.rx_bps) + pos(c.tx_bit_s ?? c.tx_bps);
      online.push({ ...c, _bps: bps });
    }
    online.sort((a, b) => (b._bps - a._bps) || (isMlo(b) ? 1 : 0) - (isMlo(a) ? 1 : 0));
    const totalCount = online.length || pos(ov?.home?.clients?.online);
    setBadge(bdg, totalCount > 0 ? 'info' : 'muted', `${totalCount} 台`);

    const top = online.slice(0, 8);
    const sig = top.map((c) => `${c.mac || c.ip}|${friendlyClientName(c)}|${c.ip}|${c.signal_dbm ?? ''}|${Math.round(c._bps / 1000)}`).join(';');
    if (sig === lastSig && host.firstChild) return;
    lastSig = sig;
    clearEl(host);

    if (!top.length) {
      host.appendChild(el('div', 'empty-box ov-compact-empty', '暂无在线终端'));
      return;
    }

    const tbody = el('tbody', null, ...top.map((c) => {
      const name = friendlyClientName(c) || c.ip || c.mac || '在线设备';
      const ip = fmtCompactAddr(c.ip || c.ipv4 || c.mac);
      const acc = formatClientBadge(c);
      const speedTxt = c._bps > 0 ? `↓ ${fmtBitRate(pos(c.rx_bit_s ?? c.rx_bps) || c._bps)}` : '在线';
      const sigCell = isWifi(c) && c.signal_dbm != null && Number.isFinite(+c.signal_dbm)
        ? renderSignalBars(c.signal_dbm)
        : el('span', 't-caption t-muted', isWired(c) ? '有线直连' : '--');
      return h('tr', {
        class: 'ov-client-row',
        tabindex: '0',
        onClick: () => ctx.store.navigate('clients/list'),
        onKeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ctx.store.navigate('clients/list'); } },
      },
        el('td', null,
          el('div', 'ov-cli-cell',
            renderDeviceIconSvg(name, clientAccess(c), isMlo(c), c.device_category || '', 28),
            el('div', 'ov-min0',
              el('div', 'ov-cli-name', name),
              el('div', 'mono ov-cli-ip', ip)))),
        el('td', null, el('span', acc.cls, acc.text)),
        el('td', 'ov-cli-sig-col', sigCell),
        el('td', 'ta-right mono ov-cli-rate', speedTxt)
      );
    }));

    host.appendChild(el('div', 'table-wrap',
      el('table', 'data-table ov-clients-table',
        el('thead', null, el('tr', null,
          el('th', null, '终端'),
          el('th', null, '接入方式'),
          el('th', 'ov-cli-sig-col', '信号'),
          el('th', 'ta-right', '实时速率')
        )),
        tbody
      )
    ));
  }

  return { el: card, update };
}

/* ── Row 4 Right: Shadcn Compact Activity List for Active Apps ── */

function createAppsCtrl(ctx, getClients) {
  const bdg = renderBadge('muted', '待命');
  const listEl = el('div', 'ov-apps-activity-list');
  const host = el('div', 'ov-apps-host', listEl);
  const card = renderCard(
    cardHead('活跃应用', bdg, ghostNav(ctx, 'traffic/apps', '应用管控 →')),
    host,
    null,
    'ov-apps-card'
  );
  let refs = new Map();

  function makeRow(a) {
    const owner = el('span', 'ov-app-owner'), extra = el('span', 'ov-app-extra');
    const dev = el('span', 'ov-app-dev-tag', owner, extra);
    const speed = el('span', 'ov-app-rate mono');
    const barFill = el('i');
    const bar = el('div', 'ov-app-meter-bar', barFill);
    const ref = { owner, extra, dev, speed, barFill };
    ref.tile = btn('ov-app-activity-row', [
      el('span', 'ov-app-tile-icon', renderOverviewAppIcon(a.name, a.catId, 20)),
      el('div', 'ov-app-activity-main',
        el('div', 'ov-app-activity-top',
          el('div', 'ov-app-activity-title', el('span', 'ov-app-tile-name', a.name), dev),
          speed),
        bar),
    ], () => openAppModal(ctx, ref.app, ref.owners));
    return ref;
  }

  function update(ov, clients = getClients?.()) {
    const list = getLiveApps(ov).slice(0, 8), warm = Boolean(ov?.live_apps_warming);
    setBadge(bdg, list.length ? 'ok' : warm ? 'info' : 'muted', list.length ? `实时 ${list.length}` : warm ? '采集中' : '待命');
    if (!list.length) {
      refs.clear();
      cls(listEl, 'ov-apps-activity-list is-idle');
      const label = warm ? '正在采集应用流量…' : '暂无活跃应用';
      if (listEl.textContent !== label) { clearEl(listEl); listEl.appendChild(el('div', 'empty-box ov-compact-empty', label)); }
      return;
    }
    const idx = buildClientIndex(clients);
    const { lan, wan } = ov.home || {};
    const gatewayIps = new Set(['127.0.0.1', '::1', lan?.ip, lan?.ipv4, wan?.ip, wan?.ipv4]
      .map(appOwnerValue).filter(Boolean).map((ip) => ip.toLowerCase()));
    const maxVal = Math.max(1, ...list.map((a) => a.liveBps || a.deltaBytes || 1));
    const next = new Map();
    for (const a of list) {
      const key = `${a.catId}:${a.appId}:${a.name}`;
      const r = refs.get(key) || makeRow(a);
      const owners = appDevLabel(a, idx, gatewayIps);
      const rate = a.liveBps > 0 ? fmtBitRate(a.liveBps) : a.deltaBytes > 0 ? fmtBytes(a.deltaBytes) : '活跃';
      const pct = Math.max(8, Math.min(100, Math.round(((a.liveBps || a.deltaBytes || 0) / maxVal) * 100)));
      r.app = a;
      r.owners = owners;
      r.tile.setAttribute('title', [a.name, owners.name, owners.extra, rate].filter(Boolean).join(' · '));
      cls(r.dev, `ov-app-dev-tag${owners.gateway ? ' is-gw' : ''}`);
      if (r.owner.textContent !== owners.name) txt(r.owner, owners.name);
      if (r.extra.textContent !== owners.extra) txt(r.extra, owners.extra);
      if (r.speed.textContent !== rate) txt(r.speed, rate);
      r.barFill.style.width = `${pct}%`;
      next.set(key, r);
    }

    if (!refs.size) clearEl(listEl);
    cls(listEl, 'ov-apps-activity-list');
    const order = [...next.keys()];
    for (const [k, r] of refs) if (!next.has(k)) r.tile.remove();
    refs = new Map(order.map((k, i) => {
      const r = next.get(k);
      const at = listEl.children[i];
      if (!at) listEl.appendChild(r.tile);
      else if (at !== r.tile) listEl.insertBefore(r.tile, at);
      return [k, r];
    }));
  }
  return { el: card, update, stop: () => {} };
}

/* ── Sub-View: Semantic Aggregated Active Connections (#6, #1, #15) ── */

function isPrivateOrLanIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return false;
  if (s.startsWith('192.168.') || s.startsWith('10.') || s.startsWith('127.') || s.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(s)) return true;
  if (s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
  return false;
}

const KNOWN_DNS_HOSTS = {
  '223.5.5.5': '阿里公共 DNS',
  '223.6.6.6': '阿里公共 DNS',
  '119.29.29.29': '腾讯 DNSPod',
  '119.28.28.28': '腾讯 DNSPod',
  '114.114.114.114': '114 公共 DNS',
  '1.1.1.1': 'Cloudflare DNS',
  '1.0.0.1': 'Cloudflare DNS',
  '8.8.8.8': 'Google DNS',
  '8.8.4.4': 'Google DNS',
};

function classifySemanticService(remoteIp, proto, dport, clientApp) {
  const p = String(proto || '').toLowerCase();
  const port = +(dport || 0);
  const ip = String(remoteIp || '').trim();

  if (KNOWN_DNS_HOSTS[ip] && (port === 53 || port === 853 || port === 443)) {
    return { key: `dns:${KNOWN_DNS_HOSTS[ip]}`, title: KNOWN_DNS_HOSTS[ip], icon: 'DNS', catId: 12 };
  }
  if (p === 'esp' || port === 500 || port === 4500) {
    return { key: 'ipsec', title: 'IPsec 加密隧道承载', icon: 'VPN', catId: 10, isTunnel: true };
  }
  if (port === 51820) return { key: 'wg', title: 'WireGuard 异地组网', icon: 'WireGuard', catId: 10, isTunnel: true };
  if (port === 41641) return { key: 'ts', title: 'Tailscale 异地组网', icon: 'Tailscale', catId: 10, isTunnel: true };
  if (port === 53) return { key: 'dns', title: 'DNS 域名解析', icon: 'DNS', catId: 12 };
  if (port === 853) return { key: 'dot', title: 'DoT 加密域名解析', icon: 'DNS', catId: 12 };
  if (port === 123) return { key: 'ntp', title: 'NTP 时间同步', icon: 'NTP', catId: 12 };
  if (port === 22) return { key: `ssh:${ip}`, title: 'SSH 远程终端', icon: 'SSH', catId: 7 };
  if (port === 3389) return { key: `rdp:${ip}`, title: '远程桌面 RDP', icon: '远程桌面', catId: 7 };
  if (port === 445 || port === 139) return { key: 'smb', title: 'SMB 局域网共享', icon: 'Samba', catId: 8 };
  if (port === 554 || port === 8554) return { key: 'rtsp', title: 'RTSP 实时监控流', icon: '视频', catId: 4 };
  if (port === 1935) return { key: 'rtmp', title: 'RTMP 直播流', icon: '直播', catId: 3 };
  if (port === 3478 || port === 19302) return { key: 'rtc', title: '实时音视频通话 (STUN)', icon: '微信', catId: 2 };
  if (port === 5222 || port === 5223 || port === 5228) return { key: 'push', title: '移动长连接推送通道', icon: 'Apple', catId: 5 };
  if (port >= 27015 && port <= 27050) return { key: 'steam', title: 'Steam 游戏联机与下载', icon: 'Steam', catId: 1 };
  if (port === 3074 || port === 3659) return { key: 'console-game', title: '主机游戏联机通道', icon: '游戏', catId: 1 };
  if (p === 'icmp' || p === 'icmpv6') return { key: 'icmp', title: 'ICMP 连通性探测', icon: 'DNS', catId: 12 };

  if (p === 'udp' && port === 443) {
    if (clientApp) return { key: `app-quic:${clientApp.name}`, title: `${clientApp.name} · QUIC 高速流`, icon: clientApp.name, catId: clientApp.catId || 4 };
    return { key: 'quic-443', title: 'QUIC / HTTP3 超清媒体流', icon: 'QUIC', catId: 4 };
  }
  if (p === 'tcp' && port === 443) {
    if (clientApp) return { key: `app-tls:${clientApp.name}`, title: `${clientApp.name} · HTTPS 服务`, icon: clientApp.name, catId: clientApp.catId || 6 };
    return { key: 'https-443', title: 'HTTPS 加密服务', icon: 'HTTPS', catId: 6 };
  }
  if (port === 80 || port === 8080) {
    return { key: 'http', title: 'HTTP 网页与 CDN 下载', icon: 'HTTP', catId: 9 };
  }
  if (port > 0 && port < 10000) {
    return { key: `${p}:${port}`, title: `${p.toUpperCase()} 服务 (:${port})`, icon: p.toUpperCase(), catId: 6 };
  }
  return p === 'udp'
    ? { key: 'udp-high', title: 'UDP 实时传输 / 多路流', icon: 'UDP', catId: 2 }
    : { key: 'tcp-high', title: 'TCP 高位并发数据流', icon: 'TCP', catId: 9 };
}

function classifyForwardingPath(r, remoteIp, svc, secActive, wanIp) {
  const s = `${r.src || ''} ${r.dst || ''} ${r.reply_src || ''} ${r.reply_dst || ''}`;
  const isTunnelIp = s.includes('10.250.') || svc?.isTunnel
    || (secActive && wanIp && r.reply_dst && r.reply_dst !== wanIp && !isPrivateOrLanIp(r.reply_dst));
  if (isTunnelIp) {
    return { kind: 'ipsec', label: r.hw_offload ? 'IPsec 硬件加密隧道' : 'IPsec 加密隧道', tone: 'info', pillCls: 'band-pill is-mlo' };
  }
  if (r.hw_offload) {
    return { kind: 'hw', label: '硬件加速卸载 · 国内直连', tone: 'ok', pillCls: 'band-pill is-5g' };
  }
  if (isPrivateOrLanIp(remoteIp)) {
    return { kind: 'direct', label: '内网直连', tone: 'muted', pillCls: 'band-pill is-wired' };
  }
  return { kind: 'direct', label: r.sw_offload ? '国内直连 · 软件快转' : '国内直连', tone: r.sw_offload ? 'info' : 'muted', pillCls: 'band-pill' };
}

function openTupleDrawer(ctx, group) {
  let kw = '';
  const listHost = el('div');
  const qIn = h('input', {
    class: 'input',
    type: 'search',
    placeholder: '在当前会话内筛选 IP、端口或状态…',
    onInput: () => { kw = String(qIn.value || '').trim().toLowerCase(); paint(); },
  });

  function paint() {
    clearEl(listHost);
    const filtered = group.flows.filter((r) => !kw || `${r.proto} ${r.src} ${r.sport} ${r.dst} ${r.dport} ${r.state}`.toLowerCase().includes(kw));
    listHost.appendChild(renderDataTable([
      { key: 'proto', label: '协议', mono: true, render: (r) => String(r.proto || '--').toUpperCase() },
      { key: 'src', label: '源地址', mono: true, render: (r) => fmtEndpoint(r.src, r.sport) },
      { key: 'dst', label: '目标地址', mono: true, render: (r) => fmtEndpoint(r.dst, r.dport) },
      { key: 'state', label: '状态', render: (r) => r.state || '--' },
      { key: 'path', label: '底层加速', render: (r) => renderBadge(r.hw_offload ? 'ok' : r.sw_offload ? 'info' : 'muted', r.hw_offload ? '硬件卸载' : r.sw_offload ? '软件快转' : '处理器') },
      { key: 'bytes', label: '累计流量 / 包', align: 'right', mono: true, render: (r) => (r.bytes > 0 || r.packets > 0 ? `${fmtBytes(r.bytes)} · ${r.packets} 包` : '--') },
    ], filtered, '无匹配五元组明细'));
  }

  paint();
  ctx.store.openDrawer(
    `${group.clientName} · ${group.serviceTitle}`,
    el('div', 'stack',
      el('div', 'soft-panel spread',
        el('div', 'row',
          renderAppIconSvg(group.appIcon, group.catId, 26),
          el('div', null,
            el('div', 't-sub', `${group.flows.length} 条底层并发五元组`),
            el('div', 'mono hint', `${group.clientIp || '本机'} · ${group.pathLabel}`))),
        el('strong', 'mono t-sub', group.liveBps > 0 ? fmtBitRate(group.liveBps) : fmtBytes(group.totalBytes))),
      qIn,
      listHost),
    { subtitle: `累计流量 ${fmtBytes(group.totalBytes)} · 硬件卸载 ${group.hwCount}/${group.flows.length} 条`, wide: true }
  );
}

async function renderConnectionsSub(ctx, root) {
  let rows = [], summary = {}, ok = true, err = '', pathMode = 'all', clientFilter = 'all';
  let prevByteMap = new Map(), prevAtMs = 0;
  const bdg = renderBadge('info', '加载中…');
  const kpiHost = el('div');
  const errH = el('div'), host = el('div'), tabsH = el('div');
  const clientSel = h('select', {
    class: 'select',
    style: { width: 'auto', minWidth: '150px' },
    onChange: () => { clientFilter = clientSel.value || 'all'; paint(); },
  }, h('option', { value: 'all' }, '全部发起终端'));
  const qIn = h('input', { class: 'input filter-input', type: 'search', placeholder: '搜索终端、应用服务或目标 IP…', onInput: () => paint() });

  const pathTabs = [
    { id: 'all', label: '全部路径' },
    { id: 'hw', label: '硬件加速卸载' },
    { id: 'direct', label: '国内直连' },
    { id: 'ipsec', label: 'IPsec 加密隧道' },
  ];
  const paintTabs = () => {
    clearEl(tabsH);
    tabsH.appendChild(renderTabs(pathTabs, pathMode, (m) => { pathMode = m; paintTabs(); paint(); }));
  };

  function buildAggregatedGroups() {
    const ov = ctx.store.getState().overview || {};
    const clients = Array.isArray(ctx.store.getState().clients) ? ctx.store.getState().clients : [];
    const clientByIp = new Map();
    for (const c of clients) {
      const ip = String(c?.ip || '').trim();
      if (ip) clientByIp.set(ip, c);
    }
    const liveApps = getLiveApps(ov);
    const appByClientIp = new Map();
    const appByClientName = new Map();
    for (const a of liveApps) {
      for (const d of a.devices) {
        if (d.ip && !appByClientIp.has(d.ip)) appByClientIp.set(d.ip, a);
        if (d.name && !appByClientName.has(d.name)) appByClientName.set(d.name, a);
      }
      if (a.primaryDevice && !appByClientName.has(a.primaryDevice)) appByClientName.set(a.primaryDevice, a);
    }

    const wanIp = String(ov?.home?.wan?.ip || ov?.home?.wan?.ipv4 || '').trim();
    const lanGwIp = String(
      ov?.home?.lan?.ip || ov?.home?.lan?.ipaddr || ov?.lan?.ipaddr || globalThis.location?.hostname || '192.168.8.1'
    ).trim();
    const secActive = Boolean(ov?.home?.engines?.sec?.active || ov?.engines?.sec?.active);

    const groupsMap = new Map();
    for (const r of rows) {
      const src = String(r.src || '').trim(), dst = String(r.dst || '').trim();
      let clientIp = src, remoteIp = dst, remotePort = r.dport;
      if (!clientByIp.has(src) && !isPrivateOrLanIp(src) && (clientByIp.has(dst) || isPrivateOrLanIp(dst))) {
        clientIp = dst; remoteIp = src; remotePort = r.sport;
      } else if (!clientByIp.has(src) && r.reply_dst && clientByIp.has(r.reply_dst)) {
        clientIp = r.reply_dst;
      }
      const cli = clientByIp.get(clientIp) || null;
      const isGw = !cli && (
        clientIp === wanIp
        || clientIp === lanGwIp
        || clientIp === '127.0.0.1'
        || clientIp === '::1'
        || clientIp === '0000:0000:0000:0000:0000:0000:0000:0001'
      );
      const clientName = cli
        ? (cli.nickname || (cli.hostname && cli.hostname !== '*' ? cli.hostname : '') || cli.device_model || cli.vendor || clientIp)
        : isGw ? '本机网关' : (clientIp || '未知终端');
      const clientKey = cli ? (cli.mac || clientIp) : (isGw ? '_gw_' : clientIp);
      const clientApp = appByClientIp.get(clientIp) || appByClientName.get(clientName) || null;

      const svc = classifySemanticService(remoteIp, r.proto, remotePort, clientApp);
      const path = classifyForwardingPath(r, remoteIp, svc, secActive, wanIp);
      const gKey = `${clientKey}|${svc.key}|${path.kind}`;

      let g = groupsMap.get(gKey);
      if (!g) {
        g = {
          key: gKey,
          clientKey,
          clientName,
          clientIp: isGw ? (wanIp || lanGwIp) : clientIp,
          clientObj: cli,
          serviceTitle: svc.title,
          appIcon: svc.icon,
          catId: svc.catId,
          pathKind: path.kind,
          pathLabel: path.label,
          pathTone: path.tone,
          pathPillCls: path.pillCls,
          flows: [],
          targets: new Set(),
          totalBytes: 0,
          totalPackets: 0,
          liveBps: 0,
          hwCount: 0,
        };
        groupsMap.set(gKey, g);
      }
      g.flows.push(r);
      if (remoteIp) g.targets.add(remotePort ? fmtEndpoint(remoteIp, remotePort) : remoteIp);
      g.totalBytes += pos(r.bytes);
      g.totalPackets += pos(r.packets);
      g.liveBps += pos(r._bps);
      if (r.hw_offload) g.hwCount += 1;
    }

    return [...groupsMap.values()].sort((a, b) => (b.liveBps - a.liveBps) || (b.totalBytes - a.totalBytes) || (b.flows.length - a.flows.length));
  }

  function syncClientOptions(allGroups) {
    const counts = new Map();
    const names = new Map();
    for (const g of allGroups) {
      counts.set(g.clientKey, (counts.get(g.clientKey) || 0) + g.flows.length);
      names.set(g.clientKey, g.clientName);
    }
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (clientFilter !== 'all' && !counts.has(clientFilter)) clientFilter = 'all';
    clearEl(clientSel);
    clientSel.appendChild(h('option', { value: 'all', selected: clientFilter === 'all' }, `全部发起终端 (${entries.length})`));
    for (const [ck, cnt] of entries) {
      clientSel.appendChild(h('option', { value: ck, selected: clientFilter === ck }, `${names.get(ck)} (${cnt} 流)`));
    }
    clientSel.value = clientFilter;
  }

  function paint() {
    clearEl(errH); clearEl(host); clearEl(kpiHost);
    if (err) {
      setBadge(bdg, 'danger', '读取异常');
      return errH.appendChild(el('div', 'stack', renderAlert('danger', '无法读取活跃连接', err), el('div', 'row', btn('btn btn-sm btn-primary', '重试', () => load(false)))));
    }
    const allGroups = buildAggregatedGroups();
    syncClientOptions(allGroups);

    const hwRows = rows.filter((r) => r.hw_offload).length;
    const tunFlows = allGroups.filter((g) => g.pathKind === 'ipsec').reduce((acc, g) => acc + g.flows.length, 0);
    const activeClients = new Set(allGroups.map((g) => g.clientKey)).size;
    const ctTotal = summary.conntrack_total ?? '--';
    const ftTot = +(summary.flowtable_total || 0), ftHw = +(summary.flowtable_hw || 0);
    const hwRatio = ftTot > 0 && ftHw > 0
      ? `${clamp(summary.flowtable_hw_pct ?? Math.round((ftHw * 100) / ftTot))}% (${ftHw}/${ftTot})`
      : fmtHwOffloadRatio(hwRows, rows.length).text;

    setBadge(bdg, ok ? 'info' : 'warn', ok ? `${allGroups.length} 组聚合 · ${rows.length} 条流` : `前 ${rows.length} 条流（已截断）`);

    kpiHost.appendChild(instrument('activity', '连接与转发', [
      { label: '聚合活跃会话', value: `${allGroups.length} 组` },
      { label: '并发连接', value: `${ctTotal} 条` },
      { label: '硬件加速卸载', value: hwRatio, tone: ftHw || hwRows ? 'ok' : 'muted' },
      { label: '列表硬件卸载', value: `${hwRows} 条` },
      { label: 'IPsec / 隧道流', value: `${tunFlows} 条` },
      { label: '活跃发起终端', value: `${activeClients} 台` },
    ]));

    const kw = String(qIn.value || '').trim().toLowerCase();
    const filtered = allGroups.filter((g) => {
      if (pathMode !== 'all' && g.pathKind !== pathMode) return false;
      if (clientFilter !== 'all' && g.clientKey !== clientFilter) return false;
      if (!kw) return true;
      const sampleTargets = [...g.targets].slice(0, 8).join(' ');
      return `${g.clientName} ${g.clientIp} ${g.serviceTitle} ${g.pathLabel} ${sampleTargets}`.toLowerCase().includes(kw);
    });

    host.appendChild(renderDataTable([
      {
        key: 'client', label: '发起终端',
        render: (g) => el('div', 'ov-cli-cell',
          renderDeviceIconSvg(g.clientName, g.clientObj ? clientAccess(g.clientObj) : 'wired', g.clientObj ? isMlo(g.clientObj) : false, g.clientObj?.device_category || '', 30),
          el('div', 'ov-min0',
            el('div', 't-body', el('strong', null, g.clientName)),
            el('div', 'mono t-micro t-muted', g.clientIp || '--'))),
      },
      {
        key: 'service', label: '识别应用 / 目标服务',
        render: (g) => {
          const tArr = [...g.targets];
          const tHint = tArr.length <= 1 ? (tArr[0] || '--') : `${tArr[0]} 等 ${tArr.length} 个节点`;
          return el('div', 'row',
            renderAppIconSvg(g.appIcon, g.catId, 24),
            el('div', 'ov-min0',
              el('div', 't-body', el('strong', null, g.serviceTitle)),
              el('div', 'mono t-micro t-muted ov-cli-sub', tHint)));
        },
      },
      {
        key: 'path', label: '转发路径',
        render: (g) => el('span', `${g.pathPillCls} mono`, g.pathLabel),
      },
      {
        key: 'flows', label: '并发流数', mono: true,
        render: (g) => el('div', 'row',
          el('strong', 'mono', `${g.flows.length} 条`),
          g.hwCount > 0 ? renderBadge('ok', g.hwCount === g.flows.length ? '全硬解' : `硬解 ${g.hwCount}`) : null),
      },
      {
        key: 'traffic', label: '实时吞吐 / 流量', align: 'right', mono: true,
        render: (g) => el('div', null,
          el('div', 'mono', el('strong', null, g.liveBps > 0 ? fmtBitRate(g.liveBps) : fmtBytes(g.totalBytes))),
          el('div', 'mono t-micro t-muted', g.liveBps > 0 ? `累计 ${fmtBytes(g.totalBytes)}` : `${fmtCount(g.totalPackets)} 包`)),
      },
      {
        key: 'ops', label: '操作', align: 'right',
        render: (g) => btn('btn btn-sm', '五元组明细', () => openTupleDrawer(ctx, g)),
      },
    ], filtered, rows.length ? '无匹配聚合连接' : '当前暂无活跃连接'));
  }

  function ingestPayload(d) {
    const nowMs = Date.now();
    const dtSec = prevAtMs > 0 ? Math.max(0.5, (nowMs - prevAtMs) / 1000) : 0;
    const nextMap = new Map();
    const rawList = Array.isArray(d?.connections) ? d.connections : [];
    rows = rawList.map((r) => {
      const k = `${r.proto}:${r.src}:${r.sport}:${r.dst}:${r.dport}`;
      const curB = pos(r.bytes);
      nextMap.set(k, curB);
      const prevB = prevByteMap.get(k);
      const bps = dtSec > 0 && prevB != null && curB >= prevB ? ((curB - prevB) * 8) / dtSec : 0;
      return { ...r, _bps: bps };
    }).sort((a, b) => (b._bps - a._bps) || (pos(b.bytes) - pos(a.bytes)));
    prevByteMap = nextMap;
    prevAtMs = nowMs;
    summary = d || {};
    ok = d?.complete !== false;
    err = '';
    preserveUiState(host, paint);
  }

  async function load(silent = false) {
    err = '';
    try {
      const d = await ctx.api.get('/api/overview/connections?limit=300');
      ingestPayload(d);
    } catch (e) {
      if (!silent) { err = String(e?.message || e || '请求失败'); rows = []; preserveUiState(host, paint); }
    }
  }

  if (!Array.isArray(ctx.store.getState().clients)) {
    ctx.api.get('/api/clients/list').then((r) => {
      if (Array.isArray(r?.clients)) {
        ctx.store.setState({ clients: r.clients });
        preserveUiState(host, paint);
      }
    }).catch(() => {});
  }

  createAutoRefresh({ root, ctx, event: 'connections.delta', onData: ingestPayload, intervalMs: 5000, onTick: () => load(true) });
  paintTabs();
  await load(false);
  return el('div', 'stack',
    kpiHost,
    renderCard(
      cardHead('活跃连接（按终端与服务语义聚合）', bdg, null),
      el('div', 'stack',
        el('div', 'spread', tabsH, el('div', 'row', clientSel, qIn)),
        errH,
        host)
    ));
}

/* System resources */

function createResources(ctx, getOv) {
  const summary = createSiliconCtrl(ctx, getOv, true);
  const temperatures = THERM_SPEC.map(([label, precision]) => {
    const value = el('strong');
    return { el: el('div', 'temperature-reading', el('span', null, label), value), update(v) {
      const tm = thermalMeta(v);
      value.style.color = tm.n == null || tm.n >= 60 ? tm.color : '';
      txt(value, tm.n == null ? '—' : tm.n.toFixed(precision) + '°');
    } };
  });
  const thermal = renderCard(cardHead('硬件温度', null, el('span', 'temp-unit', '°C')),
    el('div', 'temperature-line', ...temperatures.map(t => t.el)));
  const space = (title) => {
    const value = el('b'), name = el('span', null, title), bar = makeBar();
    const node = el('div', 'space-meter', el('div', 'spread', name, value), bar.el);
    return { el: node, update(used, total) {
      const valid = total > 0 && used != null && used >= 0 && used <= total;
      txt(value, valid ? mb(used) + ' / ' + mb(total) + ' MB' : '未采集');
      bar.update(valid ? used * 100 / total : 0, 'auto');
    } };
  };
  const overlay = space('闪存'), zram = space('zRAM');
  const disk = renderCard('存储占用', el('div', 'storage-line', overlay.el, zram.el));
  const identity = ['设备型号', '固件版本', '内核版本', '连续运行'].map(title => {
    const value = el('strong');
    return { value, el: el('div', 'resource-fact', el('span', null, title), value) };
  });
  const device = renderCard(cardHead('系统信息', null, ghostNav(ctx, 'system/general', '系统设置 →')),
    el('div', 'resource-identity', ...identity.map(x => x.el)));
  const body = el('div', 'stack resource-page', summary.el,
    el('div', 'resource-pair', thermal, disk), device);
  function update(ov) {
    summary.update(ov);
    const m = extractSys(ov), dev = m.home.device || {};
    temperatures.forEach((t, i) => t.update(m.therms[i]));
    overlay.update(dev.overlay_free_kb == null ? null : dev.overlay_total_kb - dev.overlay_free_kb, dev.overlay_total_kb);
    zram.update(m.mem.zram_used_kb ?? ov.memory?.zram_used_kb, m.mem.zram_total_kb ?? ov.memory?.zram_total_kb);
    const version = m.ferro6.version || dev.fw_version;
    [dev.model || ctx.board?.model, version && 'FerroOS ' + String(version).replace(/^FerroOS\s*/i, ''), dev.kernel,
      dev.uptime_sec == null ? null : fmtDuration(dev.uptime_sec)].forEach((v, i) => txt(identity[i].value, v || '—'));
  }
  return { el: body, update };
}


/* ── Route Subscription & Entrypoint ── */

function isLeft(st, sub) {
  return Boolean((st?.auth?.checked && st.auth.authenticated === false) || (st?.route && (st.route.domain !== 'overview' || (st.route.subRoute && st.route.subRoute !== sub))));
}

function subscribeLive(ctx, wrap, sub, onChange) {
  if (typeof window === 'undefined' || typeof ctx.store?.subscribe !== 'function') return () => {};
  let seen = Boolean(wrap.isConnected), unsub = null;
  const off = () => { if (unsub) { unsub(); unsub = null; } };
  unsub = ctx.store.subscribe((st, ch) => {
    const dead = isLeft(st, sub);
    if (wrap.isConnected) seen = true;
    else if (seen || dead) { off(); return; }
    else return;
    if (!Array.isArray(ch)) return;
    if (dead) { off(); return; }
    onChange(st, ch);
  });
  return off;
}

export async function renderView(ctx, subRoute) {
  if (subRoute === 'timemachine') {
    ctx.store.navigate('lab/blackbox');
    return el('div', 'empty-box', '正在前往 17 分钟黑盒子…');
  }

  const tab = subRoute === 'connections' ? 'connections' : subRoute === 'resources' ? 'resources' : 'overview';
  const wrap = el('div', 'stack');
  wrap._handlesSse = true;
  if (tab === 'connections') { wrap.appendChild(await renderConnectionsSub(ctx, wrap)); return wrap; }

  let ov = ctx.store.getState().overview || null, err = '';
  if (!(ov && (ov.home || ov.npu)) || typeof window === 'undefined') {
    try {
      const d = (typeof window !== 'undefined' && typeof ctx.store.refreshOverview === 'function')
        ? await ctx.store.refreshOverview()
        : await ctx.api.get('/api/overview');
      if (d && typeof d === 'object') {
        const cur = +(ctx.store.getState().overview?.sample_seq || 0), nxt = +(d.sample_seq || 0);
        if (!cur || !nxt || nxt >= cur) { ov = d; ctx.store.setState({ overview: d }); }
        else ov = ctx.store.getState().overview;
      }
    } catch (e) { err = String(e?.message || e || '接口不可达'); }
  }
  ov = ov || {};
  const errH = el('div');
  if (err && !ov.home && !ov.npu) errH.appendChild(renderAlert('warn', tab === 'resources' ? '资源采集异常' : '总览采集异常', err));
  errH.hidden = !errH.firstChild;
  wrap.appendChild(errH);

  let curOv = ov;
  if (tab === 'resources') {
    const resources = createResources(ctx, () => curOv);
    resources.update(ov); wrap.appendChild(resources.el);
    wrap._cleanup = subscribeLive(ctx, wrap, 'resources', (st, ch) => {
      if (ch.includes('overview') && st.overview && st.overview !== curOv) { curOv = st.overview; errH.hidden = true; clearEl(errH); resources.update(curOv); }
    });
    return wrap;
  }

  let fttr = cachedFttr, lastCl = null;
  const initCl = ctx.store.getState().clients;
  let cl = Array.isArray(initCl) ? initCl : Array.isArray(ov?.home?.clients?.list) ? ov.home.clients.list : null;
  const rSt = { loading: !cachedRadar, targets: cachedRadar || [], error: '', updatedAt: cachedRadarAt };

  const topo = createTopologyCtrl(ctx, () => curOv, () => cl, () => rSt);
  const clientsCard = createOnlineClientsCtrl(ctx);
  const apps = createAppsCtrl(ctx, () => cl);
  const traffic = createTrafficCardCtrl(ctx, topo.getVerdict);
  topo.onChange(() => {
    topo.update(curOv, cl, rSt);
    traffic.updateBadge(curOv);
  });
  const silicon = createSiliconCtrl(ctx, () => curOv);
  const ports = createPortsCtrl(ctx, () => curOv);

  const patch = (s) => {
    curOv = s;
    topo.update(s, cl, rSt);
    clientsCard.update(cl, s);
    apps.update(s, cl);
    traffic.update(s);
    silicon.update(s);
    ports.update(s, fttr);
  };
  const alive = () => !isLeft(ctx.store?.getState?.(), 'overview') && !(typeof window !== 'undefined' && wrap && 'isConnected' in wrap && wrap.isConnected === false);

  async function fetchRadar() {
    rSt.loading = true; rSt.error = '';
    try {
      const r = await ctx.api.get('/api/overview/radar');
      if (!alive()) return;
      if (Array.isArray(r?.targets)) {
        rSt.targets = cachedRadar = r.targets;
        rSt.updatedAt = cachedRadarAt = Math.floor(Date.now() / 1000);
      }
    } catch (e) {
      if (!alive()) return;
      rSt.error = String(e?.message || e || '探测失败');
    } finally {
      rSt.loading = false;
      if (alive()) topo.update(curOv, cl, rSt);
    }
  }

  lastCl = cl;
  patch(ov);
  wrap.appendChild(el('div', 'home-grid ov-bento', topo.el, silicon.el, traffic.el, ports.el, clientsCard.el, apps.el));

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onOpenAudit = () => { if (alive()) openHealthAuditModal(ctx, curOv, cl, topo.getVerdict()); };
    window.addEventListener?.('ferro:open-health-audit', onOpenAudit);
    // Stagger secondary non-blocking probes (3 timers + optional 40ms health-audit timer)
    const staggerTimers = [
      setTimeout(() => {
        if (!alive()) return;
        topo.start();
        if (ctx?.board?.capabilities?.has_fttr !== false && curOv?.capabilities?.has_fttr !== false) {
          ctx.api.get('/api/wireless/fttr').then((r) => {
            if (alive() && r && typeof r === 'object') { fttr = cachedFttr = r; ports.update(curOv, fttr); }
          }).catch(() => {});
        }
      }, 350),
      setTimeout(() => {
        if (!alive() || Array.isArray(ctx.store.getState().clients)) return;
        ctx.api.get('/api/clients/list').then((r) => {
          if (!alive() || !Array.isArray(r?.clients)) return;
          cl = r.clients; ctx.store.setState({ clients: r.clients });
          if (lastCl !== cl) { lastCl = cl; clientsCard.update(cl, curOv); apps.update(curOv, cl); topo.update(curOv, cl, rSt); }
        }).catch(() => {});
      }, 700),
      setTimeout(() => {
        if (alive()) fetchRadar();
      }, 1200),
    ];
    if (window.__ferroPendingHealthAudit) {
      window.__ferroPendingHealthAudit = false;
      staggerTimers.push(setTimeout(onOpenAudit, 40));
    }
    const unsubLive = subscribeLive(ctx, wrap, 'overview', (st, ch) => {
      if (ch.includes('overview') && st.overview && st.overview !== curOv) { errH.hidden = true; clearEl(errH); patch(st.overview); }
      if (ch.includes('clients') && Array.isArray(st.clients) && st.clients !== lastCl) { cl = lastCl = st.clients; clientsCard.update(cl, curOv); apps.update(curOv, cl); topo.update(curOv, cl, rSt); }
    });
    const prevCleanup = wrap._cleanup;
    wrap._cleanup = () => {
      window.removeEventListener?.('ferro:open-health-audit', onOpenAudit);
      for (const tid of staggerTimers) clearTimeout(tid);
      topo.stop();
      apps.stop();
      unsubLive?.();
      prevCleanup?.();
    };
  }
  return wrap;
}

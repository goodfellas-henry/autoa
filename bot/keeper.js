// AutoA 運用ロボット（複数の金庫に対応）
// ---------------------------------------------------------------------------
// やること:
//   1. 一定間隔で各金庫を確認し、価格が範囲から外れていたら rebalance() を呼ぶ
//   2. 設定した間隔で collectFees() を呼び、手数料を回収する
//   3. 何かあれば Discord に通知する（任意）
// このロボットの鍵では、金庫からお金を引き出すことはできません。
// ---------------------------------------------------------------------------
import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- 設定の読み込み
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv(path.join(here, ".env"));

const cfg = {
  rpc: process.env.RPC_URL || "https://mainnet.base.org",
  key: process.env.KEEPER_PRIVATE_KEY,
  vaults: (process.env.VAULT_ADDRESS || "").split(/[\s,]+/).filter(Boolean),
  intervalSec: Number(process.env.CHECK_INTERVAL_SEC || 60),
  collectHours: Number(process.env.COLLECT_FEES_EVERY_HOURS || 24),
  reportHours: Number(process.env.REPORT_EVERY_HOURS || 24),
  lowGasEth: Number(process.env.LOW_GAS_WARN_ETH || 0.0003),
  // 値段が範囲の外に出てから、この分数のあいだ外にいたら置き直す（すぐ戻る小さな上下で置き直して損をしないため）
  rebalanceWaitMin: Number(process.env.REBALANCE_WAIT_MIN ?? 120),
  // ETH が24時間の高値からこの%以上下がったら、Discord に知らせる
  dropAlertPct: Number(process.env.DROP_ALERT_PCT || 7),
  discord: process.env.DISCORD_WEBHOOK_URL || "",
  expectedChainId: BigInt(process.env.CHAIN_ID || 8453),
  // 定期報告を送る時刻（日本時間の「時」。off にすると REPORT_EVERY_HOURS の間隔で送る）
  reportHourJst: (process.env.REPORT_HOUR_JST || "9").trim(),
  // 各金庫に入れた ETH の量（VAULT_ADDRESS と同じ順に、カンマ区切り）。成績の比べる相手になる
  startEth: (process.env.START_ETH || "").split(/[\s,]+/).filter(Boolean).map(Number),
};
const STATE_FILE = path.join(here, "state.json");
const EXPLORER = cfg.expectedChainId === 8453n ? "https://basescan.org/tx/" : "tx: ";

const VAULT_ABI = [
  "function owner() view returns (address)",
  "function keeper() view returns (address)",
  "function weth() view returns (address)",
  "function fee() view returns (uint24)",
  "function paused() view returns (bool)",
  "function feesToOwner() view returns (bool)",
  "function positionId() view returns (uint256)",
  "function tickLower() view returns (int24)",
  "function tickUpper() view returns (int24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function currentTick() view returns (int24)",
  "function inRange() view returns (bool)",
  "function needsRebalance() view returns (bool)",
  "function positionManager() view returns (address)",
  "function pool() view returns (address)",
  "event FeesCollected(uint256 amount0, uint256 amount1, bool sentToOwner)",
  "function rebalance()",
  "function collectFees()",
  "error PriceUnstable(int24 tick, int24 twapTick)",
  "error TooSoon()",
  "error InRange()",
  "error IsPaused()",
  "error NoPosition()",
  "error NotKeeperOrOwner()",
];
const ERC20_ABI = [
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
];
const NPM_ABI = [
  "function positions(uint256) view returns (uint96, address, address, address, uint24, int24, int24, uint128 liquidity, uint256, uint256, uint128, uint128)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
];
const POOL_ABI = ["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)"];
const MAX128 = (1n << 128n) - 1n;

// ---------------------------------------------------------------- 記録（成績の計算用）
// 持ち主の財布へ送った手数料は金庫から出ていくので、ここに足し上げて成績に含める
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch (_) { return {}; }
}
function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); } catch (e) { console.log("記録の保存に失敗:", e.message); }
}

// 集中流動性の「預けている量」を計算する（Uniswap V3 の公式どおり）
export function amountsFor(L, sqrtP, tickLo, tickHi) {
  const a = Math.sqrt(Math.pow(1.0001, Number(tickLo))), b = Math.sqrt(Math.pow(1.0001, Number(tickHi)));
  if (sqrtP <= a) return [(L * (b - a)) / (a * b), 0];
  if (sqrtP >= b) return [0, L * (b - a)];
  return [(L * (b - sqrtP)) / (sqrtP * b), L * (sqrtP - a)];
}

// ---------------------------------------------------------------- 便利関数
const now = () => new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
const log = (...a) => console.log(`[${now()}]`, ...a);
const isUsd = (s) => /USD|^DAI$/i.test(s);
const unitOf = (v) => (v.stable ? "USDC" : "ETH");
const niceSym = (s) => (s === "WETH" ? "ETH" : s === "cbBTC" ? "BTC" : s);

// ---------------------------------------------------------------- 夜間はお知らせを控える
// 夜の間（既定 23時〜8時、日本時間）は急ぎでないお知らせをためておき、朝にまとめて送る。
// 🛑 停止・❗ エラー・⛽ ガス代不足・⚠️ 注意 は急ぎなので、夜でもすぐ送る。
const PENDING_FILE = path.join(here, "pending.json");
const URGENT = /^(🛑|❗|⛽|⚠️)/u;
const headOf = (p) => (typeof p === "string" ? p : p.content || p.embeds?.[0]?.title || "");
export function quietNow() {
  const m = String(process.env.QUIET_HOURS_JST ?? "23-8").trim().match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return false; // off などにすると夜も送る
  const from = Number(m[1]), to = Number(m[2]);
  const h = new Date(Date.now() + 9 * 3600e3).getUTCHours();
  return from === to ? false : from < to ? h >= from && h < to : h >= from || h < to;
}
function loadPending() {
  try { return JSON.parse(fs.readFileSync(PENDING_FILE, "utf8")); } catch (_) { return []; }
}
function savePending(list) {
  try { fs.writeFileSync(PENDING_FILE, JSON.stringify(list)); } catch (_) {}
}
// 文字（string）か、Discord のカード（{ content, embeds }）を送る
export async function notify(payload) {
  if (cfg.discord && !URGENT.test(headOf(payload)) && quietNow()) {
    log("（夜間のため朝にまとめて送ります）", headOf(payload));
    const list = loadPending();
    list.push({ at: new Date().toISOString(), payload });
    savePending(list.slice(-30));
    return true;
  }
  return await post(payload);
}
// 文字のお知らせをカードに直す（夜のまとめ用）
const asEmbeds = (p, at) =>
  typeof p === "string"
    ? [{ description: p.slice(0, 4000), color: COLOR.gray, timestamp: at }]
    : [...(p.content ? [{ description: p.content, color: COLOR.gray, timestamp: at }] : []), ...(p.embeds || []).map((e) => ({ ...e, timestamp: e.timestamp || at }))];
// 夜が明けたら、ためておいたお知らせを1通にまとめて送る（カードは1通に10枚まで）
export async function flushPending() {
  if (quietNow()) return;
  const list = loadPending();
  if (!list.length) return;
  savePending([]);
  const embeds = list.flatMap((x) => asEmbeds(x.payload ?? x.text, x.at));
  for (let i = 0; i < embeds.length; i += 10) {
    await post({ content: i === 0 ? `🌙 **夜の間のお知らせ**（${list.length}件）` : "", embeds: embeds.slice(i, i + 10) });
  }
}

async function post(payload) {
  // Discord は本文2000字まで。超えると丸ごと断られるので、少し手前で切る
  const body = typeof payload === "string" ? { content: payload.slice(0, 1900) } : { ...payload, ...(payload.content ? { content: payload.content.slice(0, 1990) } : {}) };
  log(headOf(payload), body.embeds ? `（カード ${body.embeds.length} 枚）` : "");
  if (!cfg.discord) return true;
  try {
    const r = await fetch(cfg.discord, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "AutoA", ...body }),
    });
    if (!r.ok) { log("Discord 通知に失敗:", r.status, (await r.text()).slice(0, 200)); return false; }
    return true;
  } catch (e) {
    log("Discord 通知に失敗:", e.message);
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 公開の接続口は一度に大量の問い合わせを受けると失敗することがあるため、
// 読み取りは1つずつ順番に行い、失敗したら少し待ってやり直す
async function read(fn, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}
async function readAll(fns) {
  const out = [];
  for (const f of fns) out.push(await read(f));
  return out;
}

function fmt(n) {
  return n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toPrecision(4);
}

function shortErr(e) {
  if (e?.revert?.name) return `${e.revert.name}(${(e.revert.args || []).join(", ")})`;
  return e?.shortMessage || e?.reason || e?.message || String(e);
}

// ---------------------------------------------------------------- 金庫ごとの準備
async function prepareVault(addr, wallet, provider) {
  const vault = new ethers.Contract(addr, VAULT_ABI, wallet);
  const [keeperOnChain, t0, t1, weth, fee] = await readAll([
    () => vault.keeper(), () => vault.token0(), () => vault.token1(), () => vault.weth(), () => vault.fee(),
  ]);
  const c0 = new ethers.Contract(t0, ERC20_ABI, provider), c1 = new ethers.Contract(t1, ERC20_ABI, provider);
  const [dec0, dec1, s0, s1] = await readAll([() => c0.decimals(), () => c1.decimals(), () => c0.symbol(), () => c1.symbol()]);
  const sym0 = niceSym(s0), sym1 = niceSym(s1);
  const wethIs0 = t0.toLowerCase() === weth.toLowerCase();
  const quoteIsUsd = isUsd(wethIs0 ? sym1 : sym0);
  // ドルとの組み合わせ → ETH の価格をドルで。仮想通貨どうし → BTC 等の価格を ETH で。
  const baseIs0 = isUsd(s0) && isUsd(s1) ? !wethIs0 : quoteIsUsd ? wethIs0 : !wethIs0;
  const base = baseIs0 ? sym0 : sym1, quote = baseIs0 ? sym1 : sym0;
  // ドル同士の金庫（USDC と DAI・USDT）。金庫の「weth」の席に USDC が入っていて、成績は USDC（ドル）の量で数える
  const stable = isUsd(s0) && isUsd(s1);
  const D = Number(dec0) - Number(dec1);
  const priceOf = (tick) => {
    const p = Math.pow(1.0001, Number(tick)) * Math.pow(10, D);
    return baseIs0 ? p : 1 / p;
  };
  const name = `${base}/${quote}`;
  const [npmAddr, poolAddr] = await readAll([() => vault.positionManager(), () => vault.pool()]);
  const v = {
    addr, vault, name, base, quote, quoteIsUsd, priceOf, lastCollect: Date.now(),
    c0, c1, dec0: Number(dec0), dec1: Number(dec1), wethIs0,
    stable, unitDec: Number(wethIs0 ? dec0 : dec1),
    npm: new ethers.Contract(npmAddr, NPM_ABI, provider),
    pool: new ethers.Contract(poolAddr, POOL_ABI, provider),
  };

  log(`金庫 ${name}（手数料 ${Number(fee) / 10000}%）: ${addr}`);
  // 空の金庫は使っていないので、登録の注意は出さない
  if (keeperOnChain.toLowerCase() !== wallet.address.toLowerCase() && (await read(() => vault.positionId())) !== 0n) {
    await notify(
      `⚠️ [${name}] この鍵は金庫のロボットとして登録されていません。\n登録中: ${keeperOnChain}\nこの鍵: ${wallet.address}\n操作画面の「ロボットを変更」で登録してください。`
    );
  }
  return v;
}

async function snapshot(v) {
  const [pid, lo, hi, tick, inR, paused] = await readAll([
    () => v.vault.positionId(), () => v.vault.tickLower(), () => v.vault.tickUpper(),
    () => v.vault.currentTick(), () => v.vault.inRange(), () => v.vault.paused(),
  ]);
  const a = v.priceOf(lo), b = v.priceOf(hi);
  return { pid, paused, inRange: inR, price: v.priceOf(tick), lo: Math.min(a, b), hi: Math.max(a, b) };
}

// 金庫の中身（預けている分＋未回収の手数料＋待機分）を ETH の量に換算する
async function valueInEth(v, provider) {
  const [slot, pid, lo, hi, b0, b1, ethRaw] = await readAll([
    () => v.pool.slot0(), () => v.vault.positionId(), () => v.vault.tickLower(), () => v.vault.tickUpper(),
    () => v.c0.balanceOf(v.addr), () => v.c1.balanceOf(v.addr), () => provider.getBalance(v.addr),
  ]);
  const sqrtP = Number(slot.sqrtPriceX96) / 2 ** 96;
  let a0 = Number(b0), a1 = Number(b1); // 生の単位
  if (pid !== 0n) {
    const pos = await read(() => v.npm.positions(pid));
    const [p0, p1] = amountsFor(Number(pos.liquidity), sqrtP, lo, hi);
    a0 += p0; a1 += p1;
    try {
      const r = await read(() =>
        v.npm.collect.staticCall({ tokenId: pid, recipient: v.addr, amount0Max: MAX128, amount1Max: MAX128 }, { from: v.addr })
      );
      a0 += Number(r[0]); a1 += Number(r[1]);
    } catch (_) {}
  }
  return toEth(v, a0, a1, sqrtP) + (v.stable ? 0 : Number(ethers.formatEther(ethRaw)));
}

// token0/token1 の生の量を、今の価格で ETH の量に直す（ドル同士の金庫では USDC の量に直す）
export function toEth(v, raw0, raw1, sqrtP) {
  const p = sqrtP * sqrtP; // 1 token0 あたりの token1（生の単位）
  const one = 10 ** (v.unitDec ?? 18);
  return v.wethIs0 ? (raw0 + raw1 / p) / one : (raw1 + raw0 * p) / one;
}

// ---------------------------------------------------------------- 円での成績
// 入れた記録（deposits.json）と、ETH の円の値段（CoinGecko（コインゲッコー）の無料公開情報）を使う
function loadDeposits() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(here, "deposits.json"), "utf8"));
    const out = {};
    for (const [k, d] of Object.entries(raw)) if (/^0x/i.test(k)) out[k.toLowerCase()] = d;
    return out;
  } catch (_) { return {}; }
}
async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
export async function jpyNow() {
  try {
    const v = (await getJson("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=jpy"))?.ethereum?.jpy;
    return v > 0 ? v : null;
  } catch (_) { return null; }
}
// 入れた時刻ちょうどの ETH の円の値段（一度調べたら記録しておく）
async function jpyAt(st, ts) {
  if (!(ts > 0)) return null;
  st.jpyAt ||= {};
  const key = String(Math.round(ts / 60e3));
  if (st.jpyAt[key] > 0) return st.jpyAt[key];
  try {
    const from = Math.floor(ts / 1000) - 3600, to = Math.floor(ts / 1000) + 3600;
    const prices = (await getJson(`https://api.coingecko.com/api/v3/coins/ethereum/market_chart/range?vs_currency=jpy&from=${from}&to=${to}`))?.prices || [];
    let best = null;
    for (const [t, v] of prices) if (v > 0 && (!best || Math.abs(t - ts) < Math.abs(best[0] - ts))) best = [t, v];
    if (best) { st.jpyAt[key] = best[1]; saveState(st); return best[1]; }
  } catch (_) {}
  return null;
}
const yenText = (n) => (n < 0 ? "−" : "") + Math.round(Math.abs(n)).toLocaleString("ja-JP") + "円";
const signedYen = (n) => (n >= 0 ? "+" : "−") + Math.round(Math.abs(n)).toLocaleString("ja-JP") + "円";
const mark = (x, eps) => (x > eps ? "🟢" : x < -eps ? "🔴" : "⚪");
const pctText = (p) => `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(2)}%`;

const COLOR = { good: 0x2ecc71, bad: 0xe5534b, gray: 0x5865f2, warn: 0xf0b232, info: 0x3498db };
const NUM = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"];
const mdDay = (iso) => (iso ? new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(5, 10).replace("-", "/").replace(/^0/, "") : "");

// ---------------------------------------------------------------- Aave（守る役）の残高（読むだけ）
// Base の Aave に預けた USDC。預けた証明の aUSDC の残高は、利息がつくと毎秒少しずつ増える
const AAVE_AUSDC = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB";
// USDC 1枚の円の値段（今）
export async function usdJpyNow() {
  try {
    const v = (await getJson("https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=jpy"))?.["usd-coin"]?.jpy;
    return v > 0 ? v : null;
  } catch (_) { return null; }
}
// 預けた時刻の USDC の円の値段（一度調べたら記録しておく）
async function usdJpyAt(st, ts) {
  if (!(ts > 0)) return null;
  st.usdJpyAt ||= {};
  const key = String(Math.round(ts / 60e3));
  if (st.usdJpyAt[key] > 0) return st.usdJpyAt[key];
  try {
    const from = Math.floor(ts / 1000) - 3600, to = Math.floor(ts / 1000) + 3600;
    const prices = (await getJson(`https://api.coingecko.com/api/v3/coins/usd-coin/market_chart/range?vs_currency=jpy&from=${from}&to=${to}`))?.prices || [];
    let best = null;
    for (const [t, v] of prices) if (v > 0 && (!best || Math.abs(t - ts) < Math.abs(best[0] - ts))) best = [t, v];
    if (best) { st.usdJpyAt[key] = best[1]; saveState(st); return best[1]; }
  } catch (_) {}
  return null;
}
function loadAaveDeposit() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(here, "deposits.json"), "utf8"))?.aave_usdc;
    return Number(d?.usdc) > 0 ? d : null;
  } catch (_) { return null; }
}
// Aave の成績（預けた記録が deposits.json の aave_usdc にあるときだけ）
export async function aaveOf(st, owner, provider) {
  const dep = loadAaveDeposit();
  if (!dep || !owner) return null;
  const token = new ethers.Contract(AAVE_AUSDC, ["function balanceOf(address) view returns (uint256)"], provider);
  const bal = Number(await read(() => token.balanceOf(owner))) / 1e6;
  const usdc = Number(dep.usdc);
  const nowU = await usdJpyNow();
  const r = { bal, usdc, interest: bal - usdc };
  if (nowU) {
    const thenU = Number(dep.jpy) > 0 ? Number(dep.jpy) / usdc : await usdJpyAt(st, Date.parse(dep.at || ""));
    r.nowYen = bal * nowU;
    r.interestYen = r.interest * nowU;
    if (thenU) {
      r.inYen = usdc * thenU;
      r.fxYen = r.nowYen - r.inYen - r.interestYen;
    }
  }
  return r;
}

// ---------------------------------------------------------------- 本当に入った手数料
// 金庫は手数料を回収するたびに FeesCollected を残す（範囲の置き直しの時も、閉じる前に手数料だけ先に回収して残す）。
// 入れた時刻から後のこの記録を足し上げ、まだ回収していない分も足す。記録は state.json に覚えておき、次からは続きだけ読む。
const FEES_TOPIC = ethers.id("FeesCollected(uint256,uint256,bool)");
const FEES_IFACE = new ethers.Interface(["event FeesCollected(uint256 amount0, uint256 amount1, bool sentToOwner)"]);
// 手数料は、ロボットが自分で出した取引（毎朝の回収・範囲の置き直し）の控えから数える。
// 公開の接続先は「記録を探す読み方」を断るため、探さずに済むこの方法にしている。
// それより前の分は deposits.json の fees_base（記録サイトから一度だけ数えた合計と、その時刻 upTo）を使う。
export function recordFees(v, st, rc) {
  const k = v.addr.toLowerCase();
  let r0 = 0n, r1 = 0n;
  for (const l of rc.logs || []) {
    if (String(l.address).toLowerCase() !== k || l.topics?.[0] !== FEES_TOPIC) continue;
    const e = FEES_IFACE.parseLog(l);
    r0 += e.args.amount0; r1 += e.args.amount1;
  }
  if (r0 === 0n && r1 === 0n) return;
  st.feeLog ||= {};
  const f = (st.feeLog[k] ||= { items: [] });
  if (f.items.some((x) => x.h === rc.hash)) return;
  f.items.push({ h: rc.hash, at: new Date().toISOString(), r0: r0.toString(), r1: r1.toString() });
  saveState(st);
}

// 入れた時刻から後に入った手数料（ETH の量で）。最初の合計（fees_base）が無ければ null
export async function feesSince(v, st) {
  const k = v.addr.toLowerCase();
  const dep = loadDeposits()[k] || {};
  const base = dep.fees_base;
  if (!base || !base.upTo) return null;
  const upTo = Date.parse(base.upTo);
  let r0 = BigInt(base.raw0 || "0"), r1 = BigInt(base.raw1 || "0");
  for (const x of st.feeLog?.[k]?.items || []) {
    if (Date.parse(x.at) <= upTo) continue;
    r0 += BigInt(x.r0); r1 += BigInt(x.r1);
  }
  // まだ回収していない手数料
  const pid = await read(() => v.vault.positionId());
  if (pid !== 0n) {
    try {
      const r = await read(() =>
        v.npm.collect.staticCall({ tokenId: pid, recipient: v.addr, amount0Max: MAX128, amount1Max: MAX128 }, { from: v.addr })
      );
      r0 += r[0]; r1 += r[1];
    } catch (_) {}
  }
  const slot = await read(() => v.pool.slot0());
  const sqrtP = Number(slot.sqrtPriceX96) / 2 ** 96;
  return toEth(v, Number(r0), Number(r1), sqrtP);
}

// 1つの金庫の成績を数字で返す
export async function perfOf(v, totalEth, st, startEnv, nowJ) {
  const k = v.addr.toLowerCase();
  const dep = loadDeposits()[k] || {};
  // 入れ直した（入れた記録の時刻が変わった）ら、前の回の「財布へ送った手数料」と「前回の報告」は数えない
  if (dep.at) {
    st.depAt ||= {};
    if (st.depAt[k] !== dep.at) {
      st.depAt[k] = dep.at;
      if (st.sentToOwnerEth) delete st.sentToOwnerEth[k];
      if (st.lastTotal) delete st.lastTotal[k];
      saveState(st);
    }
  }
  const depAmt = Number(v.stable ? dep.usdc : dep.eth);
  const start = depAmt > 0 ? depAmt : startEnv;
  const sent = st.sentToOwnerEth?.[k] || 0;
  const all = totalEth + sent;
  const r = { all, start, sent, day: mdDay(dep.at), nowJ, depTs: Date.parse(dep.at || "") || null };
  if (start > 0) {
    r.ethGain = all - start;
    r.pctEth = (r.ethGain / start) * 100;
    if (nowJ) {
      r.inYen = Number(dep.jpy) > 0 ? Number(dep.jpy) : null;
      if (r.inYen == null) {
        const h = await (v.stable ? usdJpyAt : jpyAt)(st, Date.parse(dep.at || ""));
        if (h) r.inYen = start * h;
      }
      if (r.inYen != null) {
        r.nowYen = all * nowJ;
        r.gain = r.nowYen - r.inYen;
        r.pct = (r.gain / r.inYen) * 100;
        r.opYen = r.ethGain * nowJ;
        r.priceYen = r.gain - r.opYen;
      }
    }
  }
  const prev = st.lastTotal?.[k];
  if (typeof prev === "number" && prev > 0) {
    r.prevPct = ((all - prev) / prev) * 100;
    if (nowJ) r.prevYen = (all - prev) * nowJ;
  }
  return r;
}

// ---------------------------------------------------------------- 月間の成績
// 毎朝の報告の数字を日ごとに記録しておき、月の初めと比べる
export function recordDaily(st, day, list) {
  st.daily ||= {};
  const row = {};
  for (const x of list) if (x.p) row[x.v.addr.toLowerCase()] = { all: x.p.all, yen: x.p.nowYen ?? null };
  st.daily[day] = row;
  const keys = Object.keys(st.daily).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete st.daily[k];
}
// month（例 "2026-10"）が始まる直前の記録。なければ入れたときの数字を使う
function baseOf(st, addr, month, p) {
  // 入れた日より前の記録（前の回の数字）は使わない
  const depDay = p.depTs ? new Date(p.depTs + 9 * 3600e3).toISOString().slice(0, 10) : "";
  const keys = Object.keys(st.daily || {}).filter((k) => k < `${month}-01` && k > depDay).sort();
  for (let i = keys.length - 1; i >= 0; i--) {
    const b = st.daily[keys[i]]?.[addr];
    if (b) return { all: b.all, yen: b.yen };
  }
  // その月より前から入れているのに記録が無い（ロボットを引っ越した直後など）なら、月の成績は出さない
  if (depDay && depDay < `${month}-01`) return null;
  return { all: p.start, yen: p.inYen ?? null };
}
// 1つの月の成績（全金庫の合計）。end を省くと今の数字で計算する
export function monthStats(st, month, list, end = null) {
  let gain = 0, op = 0, ok = 0;
  for (const x of list) {
    const p = x.p;
    if (!p || !(p.start > 0) || !p.nowJ) continue;
    const k = x.v.addr.toLowerCase();
    // 入れたのがこの月より後なら対象外
    if (p.depTs && new Date(p.depTs + 9 * 3600e3).toISOString().slice(0, 7) > month) continue;
    const b = baseOf(st, k, month, p);
    const e = end?.[k] || { all: p.all, yen: p.nowYen };
    if (!b || b.yen == null || e.yen == null) continue;
    gain += e.yen - b.yen;
    op += (e.all - b.all) * p.nowJ;
    ok++;
  }
  return ok ? { gain, op } : null;
}
// 入れてからの「運用の成果」を1か月あたりに直した目安
export function monthlyPace(list) {
  // 金庫ごとに始めた日が違うので、1つずつ1か月あたりに直してから足す
  let perMonth = 0, netPerMonth = 0, inY = 0, days = Infinity;
  for (const x of list) {
    const p = x.p;
    if (p?.opYen == null || !p.depTs) continue;
    const d = (Date.now() - p.depTs) / 864e5;
    if (!(d >= 1)) continue; // 始めて1日たっていない金庫は、まだ目安に入れない
    perMonth += ((p.feeYen ?? p.opYen) / d) * 30;
    netPerMonth += (p.opYen / d) * 30;
    inY += p.inYen;
    days = Math.min(days, d);
  }
  if (!(inY > 0)) return null;
  return { perMonth, netPerMonth, pct: (perMonth / inY) * 100, days };
}

// 全体のまとめのカード（ひと目で分かるように、一言まとめ→今のお金→内訳→ペース→金庫の様子の順）
// opt.reinvested：今回、手数料を金庫に戻して再投資したか
export function summaryEmbed(title, list, st = null, opt = {}) {
  const ok = list.filter((x) => x.p?.gain != null);
  if (!ok.length) {
    return { title, color: COLOR.gray, description: list.map((x) => `金庫${x.no} ${x.p ? `${x.p.all.toFixed(6)} ${unitOf(x.v)}` : "計算できませんでした"}`).join("\n") + "\n（円の値段を取得できませんでした）" };
  }
  const sum = (f) => ok.reduce((a, x) => a + (x.p[f] || 0), 0);
  const a = opt.aave?.inYen != null ? opt.aave : null;
  const vIn = sum("inYen"), vNow = sum("nowYen");
  const inY = vIn + (a ? a.inYen : 0), nowY = vNow + (a ? a.nowYen : 0);
  const g = nowY - inY, pct = (g / inY) * 100, op = sum("opYen");
  // 値動きの分は、ETH の金庫（ETH の値動き）とドル同士の金庫（ドルと円の動き）で分ける
  const part = (f, stable) => ok.reduce((t, x) => t + (!!x.v.stable === stable ? x.p[f] || 0 : 0), 0);
  const hasEth = ok.some((x) => !x.v.stable), hasStable = ok.some((x) => x.v.stable);
  const pr = part("priceYen", false), fx = part("priceYen", true) + (a ? a.fxYen : 0);
  // 本当に入った手数料が全部の金庫で分かる時だけ、手数料と往復の損を分けて出す
  const hasFee = ok.every((x) => x.p.feeYen != null);
  const fee = hasFee ? sum("feeYen") : null, swing = hasFee ? sum("swingYen") : null;
  const lines = [];
  // 一言まとめ
  if (hasFee && swing < -0.5 && fee + swing < -0.5) lines.push("手数料は入っています。ただ、値段の往復による損の方が今は大きく、その分マイナスです。");
  else if (!hasFee && op < -0.5) lines.push("手数料と値段の往復の差し引きが、今はマイナスです。");
  else if (!hasEth) lines.push("手数料は順調に稼げています。");
  else if (pr < -0.5) lines.push("手数料は順調に稼げています。減っているのは、ETH の値段が下がった分です。");
  else lines.push("手数料も ETH の値段も、どちらもプラスです。");
  lines.push(
    "",
    `💴 **今のお金　${yenText(nowY)}**`,
    `入れたお金 ${yenText(inY)} → **${signedYen(g)}**（${pctText(pct)}）`,
    "",
    "**内訳**",
    ...(hasFee
      ? [`✅ 入った手数料　${signedYen(fee)}`, `🔄 値段の往復による${swing < 0 ? "損" : "差"}　${signedYen(swing)}`]
      : [`${op >= 0 ? "✅" : "🔻"} 手数料と往復の差し引き　${signedYen(op)}`]),
    ...(hasEth ? [`${pr >= 0 ? "📈" : "📉"} ETH の値動きの分　${signedYen(pr)}`] : []),
  );
  if (a) lines.push(`🏦 Aave の利息　${signedYen(a.interestYen)}`);
  if (Math.abs(fx) >= 1) lines.push(`💱 ドルと円の動きの分　${signedYen(fx)}`);
  // 金庫を使わずに、入れた ETH をそのまま持っていた場合との差（手数料＋往復の損）
  const opEth = part("opYen", false), opUsd = part("opYen", true);
  if (hasEth) lines.push("", `🆚 ETH をそのまま持っていた場合より　${mark(opEth, 0.5)} ${signedYen(opEth)}`);
  if (hasStable) lines.push(...(hasEth ? [] : [""]), `💵 ドル同士の金庫　ドルをそのまま持っていた場合より　${mark(opUsd, 0.5)} ${signedYen(opUsd)}`);
  const pace = monthlyPace(list);
  if (pace && pace.perMonth > 0) {
    lines.push("", hasFee ? "**稼ぐペース（入った手数料）**" : "**稼ぐペース**", `1日 約${yenText(pace.perMonth / 30)} → 1か月で 約${yenText(pace.perMonth)}（金庫に入れたお金の ${pace.pct.toFixed(1)}%）`);
    // 手数料だけのペースは多めに見えるので、往復の損を引いた本当の稼ぎも並べる（同じ期間なので割合で直す）
    if (hasFee && fee > 0) lines.push(`往復の損を引いた本当の稼ぎは　1か月で 約${signedYen(pace.netPerMonth)}`);
    if (pace.days < 14) lines.push(`（始めて${Math.floor(pace.days)}日分からの目安です）`);
  }
  const withPrev = ok.filter((x) => x.p.prevYen != null);
  if (withPrev.length) {
    const d = withPrev.reduce((a, x) => a + x.p.prevYen, 0);
    lines.push("", `前回の報告から　${mark(d, 0.5)} ${signedYen(d)}`);
  }
  // 今月の増減は、先月より前から入れている金庫があるときだけ出す（今月入れただけなら上の数字と同じなので）
  if (st) {
    const month = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7);
    const older = ok.some((x) => x.p.depTs && new Date(x.p.depTs + 9 * 3600e3).toISOString().slice(0, 7) < month);
    const ms = older ? monthStats(st, month, list) : null;
    if (ms) lines.push(`今月（${Number(month.slice(5))}月）　${mark(ms.gain, 0.5)} ${signedYen(ms.gain)}（うち手数料と往復の差し引き ${signedYen(ms.op)}）`);
  }
  // 置き場所ごとの様子（空の金庫は出さない）
  const active = list.filter((x) => x.s.pid !== 0n);
  if (active.length || a) lines.push("", "**置き場所**");
  for (const x of active) lines.push(`${statusLine(x)}\n　今 ${yenText(x.p?.nowYen ?? 0)}（入れたお金 ${yenText(x.p?.inYen ?? 0)}）`);
  if (a) lines.push(`🏦 Aave（守る役）\n　今 ${yenText(a.nowYen)}＝${a.bal.toFixed(2)} ドル（預けた分 ${a.usdc.toFixed(2)} ドル、利息 +${a.interest.toFixed(4)} ドル）`);
  if (opt.reinvested) lines.push("🔁 手数料は金庫に戻して、再投資しました");
  return { title, color: g >= 0 ? COLOR.good : COLOR.bad, description: lines.join("\n") };
}

// 金庫の様子を1行で
export function statusLine(x) {
  const { v, no, s } = x;
  const state = s.paused ? "⏸ 一時停止中" : s.inRange ? "✅ 範囲内（手数料が入っています）" : "⚠️ 範囲外（ロボットが置き直します）";
  return `金庫${no} ${state}\n　${v.base} ${priceText(v, s.price)}（範囲 ${priceText(v, s.lo)}〜${priceText(v, s.hi)}）`;
}

// 金庫ごとのカード
export function vaultEmbed(x) {
  const { v, no, s, p } = x;
  const state = s.pid === 0n ? "⏸ 運用していません" : s.paused ? "⏸ 一時停止中" : s.inRange ? "✅ 範囲内" : "⚠️ 範囲外";
  const lines = [];
  if (p?.gain != null) {
    lines.push(`今のお金 **${yenText(p.nowYen)}**（入れたお金 ${yenText(p.inYen)}）`);
    lines.push(`増えた金額 ${mark(p.gain, 0.5)} ${signedYen(p.gain)}（${pctText(p.pct)}）`);
    lines.push(`運用の成果 ${mark(p.opYen, 0.5)} ${signedYen(p.opYen)}（${unitOf(v)} の量で ${pctText(p.pctEth)}）`);
    if (p.prevYen != null) lines.push(`前回の報告から ${mark(p.prevYen, 0.5)} ${signedYen(p.prevYen)}`);
  } else if (p?.start > 0) {
    lines.push(`今 **${p.all.toFixed(6)} ${unitOf(v)}**（入れた ${p.start} ${unitOf(v)}）`);
    lines.push(`増えた量 ${mark(p.pctEth, 0.05)} ${pctText(p.pctEth)}`);
  } else if (p) {
    lines.push(`今 **${p.all.toFixed(6)} ${unitOf(v)}**`);
  } else if (s.pid === 0n) {
    lines.push("空です（今は使っていません。成績の合計にも入れていません）");
  } else {
    lines.push("成績を計算できませんでした");
  }
  if (s.pid !== 0n) lines.push(`${v.base} ${priceText(v, s.price)}（範囲 ${priceText(v, s.lo)}〜${priceText(v, s.hi)}）`);
  const color = s.pid === 0n || s.paused ? COLOR.gray : !s.inRange ? COLOR.warn : p?.gain != null ? (p.gain >= 0 ? COLOR.good : COLOR.bad) : COLOR.info;
  return { title: `金庫${no} ${v.name.replace("/", " / ")}　${state}`, color, description: lines.join("\n") };
}

function priceText(v, n) {
  if (v.stable) return `$${n.toFixed(4)}`; // ドル同士は細かい差しか動かないので4けたまで出す
  const t = n >= 100 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : fmt(n);
  return v.quoteIsUsd ? `$${t}` : `${t} ${v.quote}`;
}

function describe(v, s) {
  if (s.pid === 0n) return `【${v.name}】運用中のポジションはありません`;
  return `【${v.name}】${v.base} の価格 ${priceText(v, s.price)} ／ 範囲 ${priceText(v, s.lo)}〜${priceText(v, s.hi)} ／ ${
    s.inRange ? "範囲内（手数料が入っています）" : "範囲外"
  }${s.paused ? " ／ 一時停止中" : ""}`;
}

// ---------------------------------------------------------------- 本体
async function main() {
  if (!cfg.key || cfg.vaults.length === 0) {
    console.error("設定が足りません。.env に KEEPER_PRIVATE_KEY と VAULT_ADDRESS を書いてください。");
    process.exit(1);
  }
  for (const a of cfg.vaults) {
    if (!ethers.isAddress(a)) {
      console.error(`金庫の住所の形が正しくありません: ${a}`);
      process.exit(1);
    }
  }
  const provider = new ethers.JsonRpcProvider(cfg.rpc, undefined, { batchMaxCount: 1 });
  const net = await read(() => provider.getNetwork());
  if (net.chainId !== cfg.expectedChainId) {
    console.error(`つながっているネットワークが違います（chainId ${net.chainId}、期待値 ${cfg.expectedChainId}）。`);
    process.exit(1);
  }
  const wallet = new ethers.Wallet(cfg.key, provider);
  log(`ロボットの住所: ${wallet.address}`);

  const vaults = [];
  for (const a of cfg.vaults) vaults.push(await prepareVault(a, wallet, provider));
  // 入れた記録（deposits.json）にだけある金庫も見る（サーバーの設定を書き換えずに金庫を足せるように）
  for (const a of Object.keys(loadDeposits())) {
    if (!ethers.isAddress(a) || cfg.vaults.some((x) => x.toLowerCase() === a)) continue;
    // 足した金庫が読めなくても、元の金庫は止めない
    try { vaults.push(await prepareVault(ethers.getAddress(a), wallet, provider)); }
    catch (e) { await notify(`⚠️ 金庫 ${a} を読めませんでした。ほかの金庫はそのまま動かします（${shortErr(e)}）`); }
  }

  const state = loadState();
  state.sentToOwnerEth ||= {};
  state.lastTotal ||= {};

  // 全金庫の状態と成績を集める。save: 「前回の報告」として記録する
  const gather = async ({ save = false } = {}) => {
    const ethJ = await jpyNow();
    const usdJ = vaults.some((v) => v.stable) ? await usdJpyNow() : null;
    const list = [];
    for (const [i, v] of vaults.entries()) {
      const s = await snapshot(v);
      const nowJ = v.stable ? usdJ : ethJ;
      let p = null;
      // 空の金庫（運用していない）は成績に含めない
      if (s.pid !== 0n) try {
        p = await perfOf(v, await valueInEth(v, provider), state, cfg.startEth[i] || 0, nowJ);
        if (save) state.lastTotal[v.addr.toLowerCase()] = p.all;
        // 本当に入った手数料と、値段の往復による損を分ける（読めなくても報告は止めない）
        try {
          const feeEth = await feesSince(v, state);
          if (feeEth != null && nowJ && p.opYen != null) {
            p.feeYen = feeEth * nowJ;
            p.swingYen = p.opYen - p.feeYen;
          }
        } catch (e) {
          log(`[${v.name}] 手数料の記録を読めませんでした:`, shortErr(e));
        }
      } catch (e) {
        log(`[${v.name}] 成績の計算に失敗:`, shortErr(e));
      }
      list.push({ v, no: NUM[i] || `${i + 1}`, s, p });
    }
    if (save) saveState(state);
    return list;
  };
  // カードを普通の文字に直す（スマホの「テキストをコピー」でそのままコピーできるように）
  const asText = (e) => [`**${e.title}**`, e.description, e.footer?.text ? `\n${e.footer.text}` : ""].filter(Boolean).join("\n").slice(0, 1990);
  // Aave の残高（読めなくても報告は止めない）
  let ownerAddr = null;
  const aaveSafe = async () => {
    try {
      ownerAddr ||= await read(() => vaults[0].vault.owner());
      return await aaveOf(state, ownerAddr, provider);
    } catch (e) {
      log("Aave の残高を読めませんでした:", shortErr(e));
      return null;
    }
  };
  const footer = (bal, list = []) => {
    // 動いている金庫に「財布へ送った手数料」があるときだけ注記する
    const sent = list.some((x) => x.s.pid !== 0n && (state.sentToOwnerEth?.[x.v.addr.toLowerCase()] || 0) > 0);
    return { text: `⛽ ロボットのガス代の残り ${Number(ethers.formatEther(bal)).toFixed(5)} ETH${sent ? " ・ 財布へ送った手数料も成績に含めています" : ""}` };
  };

  if (process.argv.includes("--status")) {
    for (const x of await gather()) {
      const e = vaultEmbed(x);
      console.log(`${e.title}\n${e.description.replace(/\*\*/g, "")}\n`);
    }
    const bal = await read(() => provider.getBalance(wallet.address));
    console.log(`ロボットのガス代残高: ${ethers.formatEther(bal)} ETH`);
    return;
  }

  {
    const list = await gather();
    const bal = await read(() => provider.getBalance(wallet.address));
    const sum = summaryEmbed("今の成績", list, state, { aave: await aaveSafe() });
    sum.footer = footer(bal, list);
    await notify({ content: `🤖 ロボットを起動しました（金庫 ${vaults.length} 個）\n\n${asText(sum)}`.slice(0, 1990) });
  }

  let lastReport = Date.now();
  // 日本時間の日付（例 2026-10-22）。決まった時刻に1日1回送るために使う
  const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const jstHour = () => new Date(Date.now() + 9 * 3600e3).getUTCHours();
  const fixedHour = /^\d{1,2}$/.test(cfg.reportHourJst) ? Number(cfg.reportHourJst) : null;
  // 起動したのが報告時刻より後なら、今日の分は送ったことにする（再起動のたびに送らないため）
  if (fixedHour !== null && jstHour() >= fixedHour) state.lastReportDay = state.lastReportDay || jstDay();
  state.lastCollectDay ||= {};
  if (fixedHour !== null && jstHour() >= fixedHour) {
    for (const v of vaults) state.lastCollectDay[v.addr.toLowerCase()] ||= jstDay();
  }
  let lastLowGasWarn = 0;
  const errors = new Map(); // 金庫ごとの連続エラー回数

  async function send(v, fnName) {
    // 失敗しそうな取引は送らない（事前に試算する）
    await v.vault[fnName].staticCall();
    const gas = await v.vault[fnName].estimateGas();
    const tx = await v.vault[fnName]({ gasLimit: (gas * 13n) / 10n });
    log(`[${v.name}] ${fnName} を送信しました: ${tx.hash}`);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`${fnName} が失敗しました: ${tx.hash}`);
    try { recordFees(v, state, rc); } catch (e) { log(`[${v.name}] 手数料の控えを数えられませんでした:`, shortErr(e)); }
    return rc;
  }

  async function checkVault(v) {
    const k0 = v.addr.toLowerCase();
    state.outSince ||= {};
    // 「範囲の外にいる時間」は、値段と範囲だけで数える。
    // needsRebalance() は値段が急に動いている間（平均値段とのずれが大きい間）も false を返すので、
    // それで時間を数えると、下げ相場で待ち時間が何度もやり直しになり、いつまでも置き直さなくなる（12/5に起きた）。
    const [pid0, paused0, inR0] = await readAll([() => v.vault.positionId(), () => v.vault.paused(), () => v.vault.inRange()]);
    const out = pid0 !== 0n && !paused0 && !inR0;
    if (!out && state.outSince[k0]) { delete state.outSince[k0]; saveState(state); }
    if (out && !state.outSince[k0]) { state.outSince[k0] = Date.now(); saveState(state); log(`[${v.name}] 範囲の外に出ました。${cfg.rebalanceWaitMin}分待ってから置き直します`); }
    // 待ち時間が過ぎたら、値段が落ち着いていて置き直せる時（needsRebalance）に置き直す
    const waited = out && Date.now() - state.outSince[k0] >= cfg.rebalanceWaitMin * 60e3 && (await read(() => v.vault.needsRebalance()));
    if (waited) {
      const before = await snapshot(v);
      const rc = await send(v, "rebalance");
      delete state.outSince[k0];
      saveState(state);
      const after = await snapshot(v);
      const no = NUM[vaults.indexOf(v)] || "";
      await notify({
        embeds: [{
          title: `🔁 金庫${no} ${v.name.replace("/", " / ")} の範囲を置き直しました`,
          color: COLOR.info,
          description: [
            `${v.base} の値段 **${priceText(v, after.price)}** が範囲の外に出たため、すぐ隣に置き直しました。`,
            `前　${priceText(v, before.lo)}〜${priceText(v, before.hi)}`,
            `後　${priceText(v, after.lo)}〜${priceText(v, after.hi)}`,
            `値段が少し戻ると、また手数料が入り始めます。[取引の記録](${EXPLORER}${rc.hash})`,
          ].join("\n"),
          timestamp: new Date().toISOString(),
        }],
      });
    }
    // 手数料の回収は、定期報告と同じ朝の時刻にまとめて行う（夜中にお知らせが来ないように）
    const k = v.addr.toLowerCase();
    const collectDue =
      fixedHour !== null
        ? cfg.collectHours > 0 && jstHour() >= fixedHour && state.lastCollectDay[k] !== jstDay()
        : cfg.collectHours > 0 && Date.now() - v.lastCollect > cfg.collectHours * 3600e3;
    if (collectDue) {
      v.lastCollect = Date.now();
      state.lastCollectDay[k] = jstDay();
      saveState(state);
      const [pid, paused] = await readAll([() => v.vault.positionId(), () => v.vault.paused()]);
      if (pid !== 0n && !paused) {
        const rc = await send(v, "collectFees");
        const toOwner = await read(() => v.vault.feesToOwner());
        if (toOwner) {
          // 財布へ送った手数料を ETH に換算して記録（金庫から出ていった分も成績に含めるため）
          try {
            const slot = await read(() => v.pool.slot0());
            const sqrtP = Number(slot.sqrtPriceX96) / 2 ** 96;
            for (const lg of rc.logs) {
              if (lg.address.toLowerCase() !== v.addr.toLowerCase()) continue;
              const ev = v.vault.interface.parseLog(lg);
              if (ev?.name !== "FeesCollected") continue;
              const k = v.addr.toLowerCase();
              state.sentToOwnerEth[k] = (state.sentToOwnerEth[k] || 0) + toEth(v, Number(ev.args[0]), Number(ev.args[1]), sqrtP);
              saveState(state);
            }
          } catch (e) {
            log(`[${v.name}] 手数料の記録に失敗:`, shortErr(e));
          }
        }
        collected.push(`金庫${NUM[vaults.indexOf(v)] || ""} ${v.name.replace("/", " / ")} → ${toOwner ? "財布へ送りました" : "金庫に保管しました"}（[記録](${EXPLORER}${rc.hash})）`);
      }
    }
  }

  let collected = [];
  let reinvested = false;
  async function checkDrop() {
    const v = vaults.find((x) => x.quoteIsUsd && !x.stable);
    if (!v || !(cfg.dropAlertPct > 0)) return;
    const now = Date.now();
    state.priceLog ||= [];
    const last = state.priceLog[state.priceLog.length - 1];
    if (last && now - last.t < 10 * 60e3) return;
    const p = v.priceOf(await read(() => v.vault.currentTick()));
    state.priceLog.push({ t: now, p });
    state.priceLog = state.priceLog.filter((x) => now - x.t <= 24 * 3600e3);
    const hi = Math.max(...state.priceLog.map((x) => x.p));
    const drop = (1 - p / hi) * 100;
    if (drop >= cfg.dropAlertPct && now - (state.lastDropAlert || 0) > 12 * 3600e3) {
      state.lastDropAlert = now;
      await notify(
        `⚠️ ETH が急に下がっています：24時間の高値 $${Math.round(hi).toLocaleString("en-US")} → 今 $${Math.round(p).toLocaleString("en-US")}（−${drop.toFixed(1)}%）\n` +
        `金庫①の中は、ほとんど ETH になっています。お金は金庫の中で安全です。守り（Aave）を増やすかどうかは Claude に相談してください。`
      );
    }
    saveState(state);
  }

  async function round() {
    await flushPending();
    collected = [];
    const bal = await read(() => provider.getBalance(wallet.address));
    if (Number(ethers.formatEther(bal)) < cfg.lowGasEth && Date.now() - lastLowGasWarn > 6 * 3600e3) {
      lastLowGasWarn = Date.now();
      await notify(`⛽ ロボットのガス代が少なくなっています（${ethers.formatEther(bal)} ETH）。\nBase の ETH を ${wallet.address} に少し送ってください。`);
    }

    // 1つの金庫で問題が起きても、他の金庫は止めない
    for (const v of vaults) {
      try {
        await checkVault(v);
        errors.set(v.addr, 0);
      } catch (e) {
        const n = (errors.get(v.addr) || 0) + 1;
        errors.set(v.addr, n);
        const msg = shortErr(e);
        // 価格が不安定・間隔が短すぎる等は「待てば解決する」ので静かに次回へ
        if (/PriceUnstable|TooSoon|InRange|IsPaused|NoPosition/.test(msg)) log(`[${v.name}] 今回は見送り:`, msg);
        else if (n === 3 || n % 60 === 0) await notify(`❗ [${v.name}] エラーが続いています（${n}回）: ${msg}`);
        else log(`[${v.name}] エラー:`, msg);
      }
    }

    // ETH の急落を見張る（10分に1回だけ値段を控え、24時間の高値から大きく下がったら知らせる）
    try { await checkDrop(); } catch (e) { log("急落の確認:", shortErr(e)); }

    // 金庫に戻して再投資しただけなら、別のお知らせは出さず、毎日の報告に1行で書く
    if (collected.length && collected.every((t) => t.includes("金庫に保管"))) reinvested = true;
    else if (collected.length) {
      await notify({ embeds: [{ title: "💰 手数料を回収しました", color: COLOR.info, description: collected.join("\n"), timestamp: new Date().toISOString() }] });
    }

    const due =
      fixedHour !== null
        ? jstHour() >= fixedHour && state.lastReportDay !== jstDay()
        : cfg.reportHours > 0 && Date.now() - lastReport > cfg.reportHours * 3600e3;
    if (due) {
     try {
      const list = await gather({ save: true });
      const [y, m, d] = jstDay().split("-");
      // 動いている金庫が2つ以上のときだけ、金庫ごとのカードも付ける（空の金庫は出さない）
      const active = list.filter((x) => x.s.pid !== 0n);
      const sum = summaryEmbed(`📊 ${Number(m)}月${Number(d)}日の成績`, list, state, { reinvested, aave: await aaveSafe() });
      reinvested = false;
      sum.footer = footer(bal, list);
      // まとめは普通の文字で送る（コピーできるように）。金庫が2つ以上動いているときだけ、金庫ごとのカードを付ける
      const vaultCards = active.length > 1 ? active.map(vaultEmbed) : [];
      const sent = await notify(vaultCards.length ? { content: asText(sum), embeds: vaultCards } : { content: asText(sum) });
      if (!sent) throw new Error("Discord に送れませんでした");
      lastReport = Date.now();
      state.lastReportDay = jstDay();
      state.reportFails = 0;
      saveState(state);
      // 月の初めの報告では、先月のまとめも送る
      if (d === "01") {
        const prev = new Date(Date.UTC(Number(y), Number(m) - 2, 1)).toISOString().slice(0, 7);
        const end = {};
        for (const x of list) if (x.p) end[x.v.addr.toLowerCase()] = { all: x.p.all, yen: x.p.nowYen ?? null };
        const ms = monthStats(state, prev, list, end);
        if (ms) {
          const pace = monthlyPace(list);
          await notify({ embeds: [{
            title: `🗓 ${Number(prev.slice(5))}月のまとめ`,
            color: ms.gain >= 0 ? COLOR.good : COLOR.bad,
            description: [
              `**増えた金額　${mark(ms.gain, 0.5)} ${signedYen(ms.gain)}**`,
              `├ 運用の成果　${mark(ms.op, 0.5)} ${signedYen(ms.op)}`,
              `└ 値動き（ETH・ドルと円）　${mark(ms.gain - ms.op, 0.5)} ${signedYen(ms.gain - ms.op)}`,
              ...(pace ? ["", `入れてからの1か月あたりのペース　運用の成果 約 ${signedYen(pace.perMonth)}（月 ${pctText(pace.pct)}）`] : []),
            ].join("\n"),
          }] });
        }
      }
      recordDaily(state, jstDay(), list);
      saveState(state);
     } catch (e) {
      // 報告を作れなかった・送れなかった時は「今日の分は済み」にせず、次の見回りでやり直す
      state.reportFails = (state.reportFails || 0) + 1;
      log("毎日の報告を送れませんでした（次の見回りでやり直します）:", shortErr(e));
      // 30回（約30分）続けて失敗したら、短いお知らせだけ送っておく
      if (state.reportFails === 30) await notify(`⚠️ 今日の成績の報告がうまく作れません。ロボットはやり直しを続けています（${shortErr(e)}）`);
     }
    }
  }

  // 無限ループ（エラーが出ても止まらない）
  for (;;) {
    try {
      await round();
    } catch (e) {
      log("エラー（通信など）:", shortErr(e));
    }
    await new Promise((r) => setTimeout(r, cfg.intervalSec * 1000));
  }
}

// 直接実行されたときだけ動かす（計算部分を試験で読み込めるようにするため）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (e) => {
    await notify(`🛑 AutoA ロボットが停止しました: ${shortErr(e)}`);
    process.exit(1);
  });
}

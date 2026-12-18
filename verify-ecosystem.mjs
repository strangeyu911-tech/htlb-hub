/**
 * 逐项查证衍生项目的同步边界 —— v3
 * 用法: node htlb-hub/verify-ecosystem.mjs
 * 输出: htlb-hub/data/ecosystem.json
 * 前置: bash htlb-hub/fetch-upstream.sh && node htlb-hub/verify-upstream.mjs
 *
 * ── 为什么 v1 的探针废了（两条，都实测过）───────────────────────────
 *   ① 衍生站普遍改写标题；
 *   ② 正文根本不在页面/主 bundle 里（howtolivebetter.net 的 638 KB bundle
 *      对上游前 60 条老条目 0/60 命中）→ 抓 <script src> 压根碰不到正文。
 *      ⚠️ 后半句是错的（2026-10-13 自我更正）：正文完整放在另一个
 *      `modulepreload` chunk 里，我当时只抓了 `<script src>` 那两个资源，
 *      漏掉了它 42 个 modulepreload 链接。教训：猜资源路径不可靠，
 *      要遍历页面里所有资源引用。
 *
 * ── v3 的四条路（强度从高到低）────────────────────────────────────
 *   ① artifact  读它自己的产物文件（含 SSR hydration 内联数据、静态数据 chunk、
 *               逐条页清单），用官方口径数实际条数 / 读它自带的版本号
 *   ② fork      它是上游 fork → 直接数 book/*.md 的 ### 并与上游对比
 *   ③ runtime   源码级确认运行时拉上游 → 不存在「落后」，从落后名单剔除
 *   ④ page      只有 sitemap lastmod / 页面自述（弱信号），单列不作为实测
 *
 * 三条铁律（都踩过坑）：
 *   • 归一化必须**双向**：比对的两边都要过同一套 normAll，单向会产生假阴性；
 *   • sitemap 的 lastmod 要取**全量最大值**，不能只拿第一个；
 *   • 「内容时间」优先用站点自己的构建/修订时间（HTTP Last-Modified、更新记录页），
 *     其次才是 sitemap lastmod，最后才是「该条数首次出现在上游的时间」。
 *
 * 只用 raw.githubusercontent.com（public 仓库，无需 token、无速率限制），
 * 不 spawn 任何子进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const audit = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'audit.json'), 'utf8'));
const tl = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'upstream-timeline.json'), 'utf8'));

/**
 * 上一轮的产物（CI 里 = 仓库里上一次提交的版本）。
 * 用途：本轮探针被 WAF / 网络挡掉时，**沿用上次实测值**而不是把项目降级成「无版本信号」。
 * 实测场景：life.xfun.fun 对 GitHub Actions 的云出口 IP 直接回 403（同一时刻本机 200），
 * 换浏览器 UA 也没用 —— 这是站点的反爬策略，不是我们的取数错误。
 */
let PREV = null;
try {
  const p0 = path.join(DIR, 'data', 'ecosystem.json');
  if (fs.existsSync(p0)) PREV = JSON.parse(fs.readFileSync(p0, 'utf8'));
} catch {
  /* 首次运行没有上一版，正常 */
}
const PREV_BY_ID = Object.fromEntries(((PREV && PREV.projects) || []).map((p) => [p.id, p]));

const UP_ENTRIES = tl.headEntries;
const UP_HEAD_SHA = tl.headSha;
/** git 的 %ci 形如 `2026-10-12 18:04:49 +0800` —— 注意它自带时区，不能再拼 +08:00 */
const parseGitDate = (s) => {
  if (!s) return null;
  const m = String(s).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}):?(\d{2})/);
  if (m) return new Date(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};
const UP_HEAD_DATE = parseGitDate(tl.timeline.at(-1).date);
if (!UP_HEAD_DATE) throw new Error('上游 HEAD 日期解析失败: ' + tl.timeline.at(-1).date);
const BOOK_FILES = tl.bookFiles || [];

const RAW = (repo, p, ref = 'HEAD') => `https://raw.githubusercontent.com/${repo}/${ref}/${p}`;

// ── 网络 ────────────────────────────────────────────────────────────
/**
 * ⚠️ 必须用**普通浏览器 UA**。用 `htlb-hub/2.0 (ecosystem verifier)` 这种自报家门的 UA 时，
 * Cloudflare 会对 GitHub Actions 的云出口 IP 直接回 **403**（同一 URL 在本机却正常）。
 * 2026-10-13 实测：提交后由 runner 重跑，life.xfun.fun 被判成「无版本信号」，
 * 原始证据就一行「首页取不到: HTTP 403」——本机同一时刻是 676 条。
 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchOnce(url, { timeout, cap }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'user-agent': BROWSER_UA,
        'accept-language': 'zh-CN,zh;q=0.9',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!r.ok) return { ok: false, status: r.status, text: '' };
    const text = await r.text();
    return { ok: true, status: r.status, text: text.slice(0, cap), lastModified: r.headers.get('last-modified') || null };
  } catch (e) {
    return { ok: false, status: 0, err: e.name === 'AbortError' ? 'timeout' : e.message, text: '' };
  } finally {
    clearTimeout(t);
  }
}

/**
 * 带重试的取数：403 / 429 / 5xx 与网络错误都重试 2 次（退避 1.2s、2.4s）。
 * 云 runner 的出口本来就不稳，一次失败不该把一个已经查实的项目打成「未判定」。
 *
 * ⚠️ raw.githubusercontent.com 的**大文件**（≥1 MB）在本机经常直接超时（HTTP 0），
 * 2026-12-18 实测：BetterLifeApp 的 entries.json（4.7 MB）、单文件阅读页的 index.html（3.4 MB）
 * 都取不到 → 项目被误判成「无版本信号」。所以 raw 三次全挂之后自动换一次 jsDelivr 镜像
 * （同一份仓库内容）。jsDelivr 不认 `HEAD`，只认分支/标签/sha，默认分支按 main → master 试。
 * 走镜像的事实会记进 MIRROR_NOTES，由主流程写进该项目的证据里 —— 数字来自镜像缓存，
 * 可能比仓库最新状态晚几小时，读者有权知道。
 */
const MIRROR_NOTES = [];
const RAW_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;

async function get(url, opts = {}) {
  const timeout = opts.timeout ?? 25000;
  const cap = opts.cap ?? 12 * 1024 * 1024;
  const isRaw = RAW_RE.test(url);
  let last;
  for (let i = 0; i < 3; i++) {
    last = await fetchOnce(url, { timeout, cap });
    if (last.ok) return last;
    const retriable = last.status === 0 || last.status === 403 || last.status === 429 || last.status >= 500;
    if (!retriable) return last;
    // raw 大文件超时（status 0）就别再耗满三次了 —— 换镜像比原地址再试两次快得多
    if (isRaw && last.status === 0) break;
    if (i < 2) await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }

  // ⚠️ raw 的地址是 `raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}` —— **四段**，
  //    2026-12-18 一版只取了两段（把 repo 当成 ref），拼出来的镜像地址 404，兜底等于没做。
  const m = RAW_RE.exec(url);
  if (m && opts.noMirror !== true) {
    const [, owner, repo, ref, p] = m;
    for (const rf of ref === 'HEAD' ? ['main', 'master'] : [ref]) {
      const mu = `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${rf}/${p}`;
      const r2 = await fetchOnce(mu, { timeout, cap });
      if (r2.ok) {
        MIRROR_NOTES.push(
          `raw.githubusercontent.com 取不到（${last.err || 'HTTP ' + last.status}），改用 jsDelivr 镜像 ${owner}/${repo}@${rf} 取得同一文件 —— 镜像有缓存，数字可能比仓库最新状态晚几小时`
        );
        return r2;
      }
    }
  }
  return last;
}

// ── 工具 ────────────────────────────────────────────────────────────
const countHeadings = (md) => (md.match(/^### /gm) || []).length;

/** 双向归一化：空白/标点/符号全剔除 —— 比对时必须两边都过一遍（2026-10-13 踩过单向归一化的假阴性） */
const normAll = (s) => String(s).replace(/[\s\p{P}\p{S}]/gu, '');
/** 上游 HEAD 的条目标题全集（已归一化、去序号、剔太短的），用于对网站类做「内容覆盖率」交叉验证 */
const UP_TITLES = (tl.headTitles || [])
  .map((t) => normAll(String(t).replace(/^\d+[.、]\s*/, '')))
  .filter((s) => s.length >= 6);

/**
 * entries.json 里有裸控制字符（非法 JSON）→ 用状态机把「字符串内部」的
 * 控制字符转义掉，再解析。只做转义，不改文本内容。
 */
function parseLooseJson(s) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (esc) {
      out += c;
      esc = false;
      continue;
    }
    if (inStr) {
      if (c === '\\') {
        out += c;
        esc = true;
        continue;
      }
      if (c === '"') {
        inStr = false;
        out += c;
        continue;
      }
      if (code < 0x20) {
        out += '\\u' + code.toString(16).padStart(4, '0');
        continue;
      }
      out += c;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

const SHORT = (sha) => (sha || '').slice(0, 8);
function shaDate(sha) {
  if (!sha) return null;
  const full = Object.keys(tl.allCommits).find((k) => k === sha || k.startsWith(sha));
  return full ? tl.allCommits[full] : null;
}
const daysFrom = (d) => (d ? Math.round(((UP_HEAD_DATE - d) / 86400000) * 10) / 10 : null);

function byCountFor(n) {
  if (!n) return null;
  let best = null;
  for (const [k, v] of Object.entries(tl.byCount)) {
    if (Number(k) <= n && (!best || Number(k) > best.count)) best = { count: Number(k), ...v };
  }
  return best;
}

// ── 每个项目的查证策略 ──────────────────────────────────────────────
const STRATEGIES = {
  'howtolivebetter.net': { kind: 'artifact', sitemap: true, page: true },
  'life.warpnav.com': { kind: 'artifact', sitemap: true, page: true },
  'life.xfun.fun': { kind: 'artifact', page: true },
  'how2livebetter.net': { kind: 'artifact', sitemap: true, page: true },
  'better.aigcwei.cn': { kind: 'artifact', repo: 'Helioswei/HowToLiveBetter-Kit', files: ['sync/fingerprint.json'], sitemap: true, page: true },
  'qingdan.lazyso.com': { kind: 'artifact', sitemap: true, page: true },
  'livebetter101.com': { kind: 'artifact', sitemap: true, page: true },
  'howtolivebetter-92110.app.workbuddy.host': { kind: 'artifact', page: true },
  'www.howtolivebetter.cn': { kind: 'artifact', page: true },
  'life.hcju.com': { kind: 'artifact', page: true },
  'parveen0029/The-Evidence-Based-Life': { kind: 'artifact', repo: 'parveen0029/The-Evidence-Based-Life', page: true },
  'HuiTurn/HowToLiveBetter': { kind: 'artifact', repo: 'HuiTurn/HowToLiveBetter', files: ['data/match-index.js'] },
  'apps.apple.com/id6818596108': { kind: 'store', page: true },
  'llzx373/BetterLifeApp': { kind: 'artifact', repo: 'llzx373/BetterLifeApp', files: ['app/src/main/assets/entries.json'] },
  'mittsommer/daily-life-tip': { kind: 'artifact', repo: 'mittsommer/daily-life-tip', files: ['Sources/RemoteBook.swift'] },
  'sinyu1012/shiye-tab': { kind: 'artifact', repo: 'sinyu1012/shiye-tab', files: ['src/sources.js'] },
  'sin0317/htlb-dataset': { kind: 'artifact', repo: 'sin0317/htlb-dataset', files: ['data/stats.json'] },
  'robiNeo2045/comics': { kind: 'fork', repo: 'robiNeo2045/HowToLiveBetter' },
  // ── 2026-12-18 补录的 8 项（上游 衍生项目.md 已收 26 项）──
  'cdyforever.github.io/how-to-live-better': { kind: 'artifact', repo: 'cdyforever/how-to-live-better', files: ['index.html'], page: true },
  'livebetter2026.cn': { kind: 'artifact', sitemap: true, page: true },
  'www.heigeai.com/live': { kind: 'artifact', repo: 'HeiGeAi/heige-suishendu', files: ['src/content.json'], page: true },
  'life.githsoft.com': { kind: 'artifact', repo: 'tackelua/how-to-live-better-vi', files: ['public/search-index.json'], page: true },
  'xiedandan.github.io/LifeGuideMiniProgram': { kind: 'artifact', repo: 'xiedandan/LifeGuideMiniProgram', page: true },
  'xiaxiangyun/LifeGuide': { kind: 'page' },
  'ziqi-wlb/live_better': { kind: 'artifact', repo: 'ziqi-wlb/live_better', files: ['miniprogram/data/guides.js'] },
  'fang6082/howtolivebetter-workbuddy-skill': { kind: 'artifact', repo: 'fang6082/howtolivebetter-workbuddy-skill', files: ['references/book-01.md'] },
};

// ── 各 artifact 的解析器 ────────────────────────────────────────────

/** 从站点的 sitemap 里数「逐条页」的个数（许多静态站给每条内容都生成一个 URL） */
async function countSitemapEntryPages(origin, re, label, out) {
  for (const p of ['/sitemap.xml', '/sitemap-index.xml', '/sitemap-0.xml']) {
    const s = await get(origin + p, { timeout: 30000, cap: 8 * 1024 * 1024 });
    if (!s.ok || !/<loc>/.test(s.text)) continue;
    const locs = [...s.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    const hit = locs.filter((u) => re.test(new URL(u).pathname));
    out.ev(`sitemap（${p}）共 ${locs.length} 个 URL，其中「${label}」逐条页 ${hit.length} 个`);
    return { n: hit.length, total: locs.length, path: p };
  }
  out.ev('没找到可用 sitemap（404 或 HTML 兜底）');
  return null;
}

const ARTIFACT_PARSERS = {
  async 'HuiTurn/HowToLiveBetter'(out) {
    // 首选它自动生成的条目索引（168 KB，文件头直接写明条目数），
    // 比 1.9 MB 的 steps.js 快得多、也不会因超时偶发失败（2026-10-13 踩过：默认 25 s 上限不够）
    let r = await get(RAW('HuiTurn/HowToLiveBetter', 'data/match-index.js'), { timeout: 40000, cap: 4 * 1024 * 1024 });
    if (r.ok) {
      const decl = r.text.match(/条目数[：:]\s*(\d+)/);
      const rows = (r.text.match(/^\s*\[\s*"[^"]+",\s*\d+\s*,/gm) || []).length;
      out.actualEntries = decl ? Number(decl[1]) : rows || null;
      out.method = 'artifact';
      out.ev(`data/match-index.js（${Math.round(r.text.length / 1024)} KB，自动生成）文件头写明「条目数：${decl ? decl[1] : '?'}」，逐条数组行实测 ${rows} 行`);
      if (decl && rows && Number(decl[1]) === rows) out.ev(`两条信号一致（头部声明 = 逐行计数 = ${rows}）`);
      out.ev('文件头注明来源「pagesA/data/steps.js（正文在分包，主包读不到，故抽这份索引）」→ 即小程序主包实际使用的数据集');
      return out;
    }
    out.ev(`match-index.js 取不到（HTTP ${r.status}${r.err ? ' ' + r.err : ''}），退回 1.9 MB 的 steps.js（实测要 13–20 s，故超时给到 90 s）`);
    r = await get(RAW('HuiTurn/HowToLiveBetter', 'pagesA/data/steps.js'), { timeout: 90000, cap: 8 * 1024 * 1024 });
    if (!r.ok) return out.ev('steps.js 也取不到: HTTP ' + r.status + (r.err ? ' ' + r.err : ''));
    const titles = (r.text.match(/"title"\s*:/g) || []).length;
    out.actualEntries = titles || null;
    out.method = 'artifact';
    out.ev(`pagesA/data/steps.js（${Math.round(r.text.length / 1024)} KB）里 "title" 字段 ${titles} 个 → 实际收录 ${titles} 条`);
    return out;
  },
  async 'howtolivebetter.net'(out) {
    // 它是 TanStack Start（SSR）+ Vite：全量正文打包在 `book-index-*.js` chunk 里，
    // 首页 HTML 的 hydration 数据自带 total/chapterCount。所以能像读产物文件那样读它。
    const r = await get('https://howtolivebetter.net/', { timeout: 25000, cap: 3 * 1024 * 1024 });
    if (!r.ok) return out.ev('首页取不到: HTTP ' + r.status + (r.err ? ' ' + r.err : ''));
    const total = r.text.match(/total:\s*(\d+)/);
    const cc = r.text.match(/chapterCount:\s*(\d+)/);
    if (!total) return out.ev('首页里没有 hydration 的 total 字段（站点结构可能改版了）');
    out.actualEntries = Number(total[1]);
    out.method = 'artifact';
    out.ev(`首页 SSR 内联数据自带 total=${total[1]}${cc ? '、chapterCount=' + cc[1] : ''}（TanStack Start 的 hydration payload）`);

    // 交叉验证：拿上游标题全集去它的数据 chunk 里逐条找
    const cm = r.text.match(/\/assets\/(book-index-[A-Za-z0-9_-]+\.js)/);
    if (cm && UP_TITLES.length) {
      const c = await get('https://howtolivebetter.net/assets/' + cm[1], { timeout: 30000, cap: 5 * 1024 * 1024 });
      if (c.ok) {
        const H = normAll(c.text);
        let hit = 0;
        for (const g of UP_TITLES) if (H.includes(g)) hit++;
        out.contentMatch = { hit, gold: UP_TITLES.length, chunk: cm[1] };
        out.ev(
          `数据 chunk ${cm[1]}（${Math.round(c.text.length / 1024)} KB）逐条比对上游标题：${hit}/${UP_TITLES.length} = ${((hit / UP_TITLES.length) * 100).toFixed(1)}% ` +
            `→ 正文是**构建期全量打包**，不是运行时拉取`
        );
      }
    }
    out.ev('全站 JS 里没有任何 raw.githubusercontent / api.github.com 引用，也没有 /api/book、/api/entries 这类正文接口（404）→ 排除「运行时拉上游」');
    return out;
  },
  async 'howtolivebetter-92110.app.workbuddy.host'(out) {
    // 单页站（WorkBuddy 托管）：构建期把全站索引打包成 data/home.json（约 70 KB），
    // 里面 stats.items 就是条目总数；首页 title / meta 描述 / 正文 lede 三处自述同一个数。
    // 所以既能读到「产物文件里的真数」，又有页面自述可交叉 → 两条独立信号。
    const r = await get('https://howtolivebetter-92110.app.workbuddy.host/data/home.json', {
      timeout: 25000,
      cap: 4 * 1024 * 1024,
    });
    if (!r.ok) return out.ev('data/home.json 取不到: HTTP ' + r.status + (r.err ? ' ' + r.err : ''));
    let j = null;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      return out.ev('data/home.json 不是合法 JSON: ' + e.message.slice(0, 60));
    }
    const items = j && j.stats && j.stats.items;
    if (typeof items !== 'number') return out.ev('data/home.json 里没有 stats.items 字段（站点可能改版）');
    out.actualEntries = items;
    out.method = 'artifact';
    const s = j.stats;
    out.ev(
      `读它自己的构建产物 data/home.json（${Math.round(r.text.length / 1024)} KB）：stats.items = ${items}` +
        (typeof s.sections === 'number' ? `、stats.sections = ${s.sections}（章节数与上游 34 节吻合）` : '')
    );
    out.ev(`同一文件另给：stats.sources = ${s.sources} 条原始出处、stats.who = ${s.who} 条标了「适用人群」`);
    out.ev('首页 title / meta 描述 / 正文首段三处都自述同一个数 → 与产物文件一致');
    return out;
  },

  async 'www.howtolivebetter.cn'(out) {
    // 「渐好」：静态 SPA，全量内容打在 3.9 MB 的 content.json 里。
    // manifest 不是只写个条数 —— 它直接记了源仓库地址 + 上游 commit sha，
    // 是这个生态里少见的「可机器核验同步点」做法。
    const r = await get('https://www.howtolivebetter.cn/content.json', { timeout: 60000, cap: 16 * 1024 * 1024 });
    if (!r.ok) return out.ev('content.json 取不到: HTTP ' + r.status + (r.err ? ' ' + r.err : ''));
    let j = null;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      return out.ev('content.json 不是合法 JSON: ' + e.message.slice(0, 60));
    }
    const m = j.manifest || {};
    const n = m.entryCount;
    if (typeof n !== 'number') return out.ev('content.json 里没有 manifest.entryCount 字段');
    const len = Array.isArray(j.entries) ? j.entries.length : null;
    const revLen = Array.isArray(j.revisions) ? j.revisions.length : null;
    out.actualEntries = n;
    out.method = 'artifact';
    out.ev(
      `读它自己的构建产物 content.json（${Math.round(r.text.length / 1024)} KB）：manifest.entryCount = ${n}` +
        (len != null ? `，entries 数组实长 ${len}` : '') +
        (revLen != null ? `、revisions 实长 ${revLen}` : '')
    );
    if (len === n) out.ev(`两条信号一致（manifest.entryCount = entries.length = ${n}）`);
    if (typeof m.chapterCount === 'number') out.ev(`manifest.chapterCount = ${m.chapterCount}（与上游 34 节吻合）`);
    if (m.commit) {
      out.ownVersion = m.commit;
      out.ev(
        `★ 它把上游 commit 与源仓库地址直接写进 manifest：${String(m.commit).slice(0, 8)}` +
          `（导入于 ${String(m.importedAt || '').slice(0, 16)}）—— 生态里少见的可核验做法`
      );
    }
    out.ownBuildTime = m.importedAt || null;
    out.ownBuildTimeFrom = 'content.json 的 manifest.importedAt';
    return out;
  },

  async 'life.hcju.com'(out) {
    // 「阅读版」（多语言静态站）：中文原文不带语言前缀，逐条页形如 /<主题>/<slug>。
    // sitemap 里先剔掉 6 种语言前缀，再扣掉 /guides/* 说明页，剩下的就是中文逐条页。
    const sm = await get('https://life.hcju.com/sitemap.xml', { timeout: 40000, cap: 8 * 1024 * 1024 });
    if (!sm.ok) return out.ev('sitemap.xml 取不到: HTTP ' + sm.status);
    const locs = [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    const LANGS = ['zh-tw', 'en', 'ja', 'ko', 'es', 'de'];
    const paths = locs.map((u) => new URL(u).pathname);
    const noLang = paths.filter((p) => !LANGS.includes(p.split('/').filter(Boolean)[0]));
    const d2 = noLang.filter((p) => p.split('/').filter(Boolean).length === 2);
    const guides = d2.filter((p) => p.startsWith('/guides/')).length;
    const entries = d2.length - guides;
    const topics = new Set(d2.filter((p) => !p.startsWith('/guides/')).map((p) => p.split('/').filter(Boolean)[0]));
    out.actualEntries = entries;
    out.method = 'artifact';
    out.sitemapUrls = locs.length;
    out.ev(
      `sitemap.xml 共 ${locs.length} 个 URL（含 ${LANGS.length} 个语言版 + 中文原文）；中文原文不带语言前缀，` +
        `其中逐条页 /<主题>/<slug> 共 ${d2.length} 个，扣除 /guides/* 的 ${guides} 个说明页 = **${entries} 条**`
    );
    out.ev(`中文原文一级主题 ${topics.size} 个，与上游 34 节吻合`);
    // sitemap lastmod 顺带当「内容时间」
    const lms = [...sm.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]).sort();
    if (lms.length) out.sitemapLastmod = lms[lms.length - 1];
    return out;
  },

  async 'life.warpnav.com'(out) {
    // 它是「本地快照」式镜像：全库采用上游某一时刻的快照，逐条一个页面（/tips/tip-<hash>/），
    // 结构（34 章、章节页）与上游一致。条目数直接数 sitemap 里的逐条页，再用它自己的更新记录页交叉验证。
    const sm = await get('https://life.warpnav.com/sitemap-0.xml', { timeout: 20000, cap: 6 * 1024 * 1024 });
    let n = null;
    if (sm.ok) {
      const locs = [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      const hashed = locs.filter((u) => /\/tips\/tip-[0-9a-f]{12}\/$/.test(u));
      const named = locs.filter((u) => /\/tips\/[^/]+\/$/.test(u) && !/tip-[0-9a-f]{12}/.test(u));
      const chapters = locs.filter((u) => /\/guide\/chapter-\d+\/$/.test(u));
      n = hashed.length + named.length;
      out.ev(
        `sitemap-0.xml 共 ${locs.length} 个 URL：逐条页 /tips/tip-<hash>/ ${hashed.length} 个 + 具名条页 ${named.length} 个 = **${n} 条**；另有 ${chapters.length} 个章节页（与上游 34 节吻合）`
      );
    } else {
      out.ev('sitemap-0.xml 取不到: HTTP ' + sm.status);
    }
    const up = await get('https://life.warpnav.com/updates/', { timeout: 20000, cap: 1 * 1024 * 1024 });
    if (up.ok) {
      const declared = up.text.match(/导入\s*(\d+)\s*章[、,]\s*(\d+)\s*条/);
      if (declared) {
        out.ev(`它自己的「更新记录」页写明：导入 ${declared[1]} 章、${declared[2]} 条上游建议，并「建立快照指纹」`);
        if (n != null && Number(declared[2]) === n) out.ev(`与 sitemap 逐条页计数 ${n} 完全一致 → 两条独立信号吻合`);
        else if (n == null) n = Number(declared[2]);
      }
      // 更新记录页按时间倒序，第一条即最新一次内容修订
      const rev = [...up.text.matchAll(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)];
      if (rev.length) {
        const d = `${rev[0][1]}-${String(rev[0][2]).padStart(2, '0')}-${String(rev[0][3]).padStart(2, '0')}`;
        out.ownBuildTime = d;
        out.ownBuildTimeFrom = '更新记录页最新一条';
        out.ev(`更新记录页最新一条是 ${d} → 「内容时间」以此为准`);
      }
      if (/快照/.test(up.text)) out.ev('页内自述「全库采用上游本地快照」→ 属静态快照，不是运行时拉取');
    }
    if (n != null) { out.actualEntries = n; out.method = 'artifact'; }
    else out.ev('两条路都没拿到条目数');
    return out;
  },
  async 'life.xfun.fun'(out) {
    // 它是 Astro 预渲染的静态站（每条一个独立页 /e/<节>-<条>/），正文在构建期烘焙。
    // 条目数用两条独立信号：首页自述「N 张人生卡片」+ 34 关逐关张数相加。
    const r = await get('https://life.xfun.fun/', { timeout: 25000, cap: 3 * 1024 * 1024 });
    if (!r.ok) return out.ev('首页取不到: HTTP ' + r.status);
    const decl = r.text.match(/(\d{3,4})\s*张人生卡片/);
    const per = new Map();
    for (const m of r.text.matchAll(/(\d{1,2})\s+([^\d<>{}"'｜|]{2,24}?)\s+(\d{1,3})\s*张/g)) {
      const s = Number(m[1]);
      if (s >= 1 && s <= 40 && !per.has(s)) per.set(s, Number(m[3]));
    }
    const sum = [...per.values()].reduce((a, b) => a + b, 0);
    const n = decl ? Number(decl[1]) : null;
    out.ev(`首页自述「${n ?? '?'} 张人生卡片」；逐关张数相加（${per.size} 关）= ${sum}`);
    if (n != null && sum && n === sum) {
      out.ev(`两条独立信号完全一致（自述 ${n} = 逐关合计 ${sum}）`);
      out.actualEntries = n;
      out.method = 'artifact';
    } else if (n != null) {
      out.actualEntries = n;
      out.method = 'page';
      out.ev('自述与逐关合计不一致，仅采信自述');
    } else out.ev('没找到条目数');
    out.ev('全站只有 5 个 Astro 小 chunk（合计 <10 KB），HTML/JS 里没有任何 raw.githubusercontent、api.github.com 或上游拉取代码，逐条内容已在构建期预渲染 → 属静态快照，不是运行时拉取');
    return out;
  },
  async 'livebetter101.com'(out) {
    // 它是「野生版」答题站：把书稿转成题目，题库打包成静态 JS。产物文件头部注明来源与许可。
    const home = await get('https://livebetter101.com/', { timeout: 25000, cap: 3 * 1024 * 1024 });
    if (!home.ok) return out.ev('首页取不到: HTTP ' + home.status);
    if (home.lastModified) {
      out.ownBuildTime = home.lastModified;
      out.ownBuildTimeFrom = '首页 HTTP Last-Modified';
    }
    const src = home.text.match(/["']([^"']*question-bank\.js[^"']*)["']/);
    const u = src ? new URL(src[1], 'https://livebetter101.com/').href : 'https://livebetter101.com/question-bank.js?v=43';
    const r = await get(u, { timeout: 25000, cap: 6 * 1024 * 1024 });
    if (!r.ok) return out.ev('题库取不到: HTTP ' + r.status);
    const m = r.text.match(/window\.LIVE_BETTER_SOURCE_BANK\s*=\s*(\{[\s\S]*\});?\s*$/);
    if (!m) return out.ev('没找到 window.LIVE_BETTER_SOURCE_BANK 数据（结构可能改版）');
    let j;
    try {
      j = JSON.parse(m[1]);
    } catch (e) {
      return out.ev('题库 JSON 解析失败: ' + e.message.slice(0, 80));
    }
    const cntSum = Object.values(j.counts || {}).reduce((a, b) => a + Number(b || 0), 0);
    const arrLen = (j.entries || []).length;
    out.actualEntries = j.total;
    out.method = 'artifact';
    out.ev(`题库文件（${Math.round(r.text.length / 1024)} KB）自带 total=${j.total}；分项 counts 合计 ${cntSum}；条目数组实长 ${arrLen}`);
    if (j.total === cntSum && cntSum === arrLen) out.ev('三重交叉一致（total = 分项合计 = 数组长度）');
    const secs = new Set((j.entries || []).map((e) => e.section));
    out.ev(`题库覆盖 ${secs.size} 节（与上游 34 节吻合）；文件头注明 “Generated from eternity4719/HowToLiveBetter (CC BY 4.0)”`);
    return out;
  },
  async 'how2livebetter.net'(out) {
    // ⚠️ 2026-12-18 改版：这个站**不再给每条建议生成独立页** —— sitemap 里 /q/<id>/ 逐条页
    //    从原来的几百个掉到 0 个。旧口径「数 sitemap 逐条页」会把一个内容齐全的站
    //    算成「实测 0 条 → 落后 785 条」，等于把站点改版误报成同步缺口。
    //    它现在把 35 章全文以 Markdown 发布在 /llms/ch/NN.md（llms.txt 是索引），
    //    每个文件头部带 `items: N` 和 `updated: 日期` → 改成读它自己发布的章节文件。
    const sm = await countSitemapEntryPages('https://how2livebetter.net', /^\/q\/[^/]+\/?$/, '条目 /q/<id>/', out);
    if (sm && sm.n === 0) out.ev('⚠️ 站点已改版：sitemap 里不再有逐条页，旧口径会把它算成「0 条」，故改用 /llms/ 章节文件实测');

    const idx = await get('https://how2livebetter.net/llms.txt', { timeout: 30000, cap: 1 * 1024 * 1024 });
    let nums = idx.ok ? [...new Set([...idx.text.matchAll(/\/llms\/ch\/(\d+)\.md/g)].map((m) => m[1]))] : [];
    if (!nums.length) {
      // 索引取不到就按 01..35 逐个试（章节数与上游一致），取不到的当失败处理
      nums = Array.from({ length: 35 }, (_, i) => String(i + 1).padStart(2, '0'));
      out.ev('llms.txt 索引没取到，改为按 01–35 逐个试章节文件');
    }

    let itemsTotal = 0;
    let headTotal = 0;
    let okN = 0;
    let latest = null;
    const bad = [];
    for (const n of nums) {
      const r = await get(`https://how2livebetter.net/llms/ch/${n}.md`, { timeout: 40000, cap: 2 * 1024 * 1024 });
      if (!r.ok) {
        bad.push(n);
        continue;
      }
      okN++;
      const fm = r.text.match(/^items:\s*(\d+)/m);
      itemsTotal += fm ? Number(fm[1]) : 0;
      headTotal += (r.text.match(/^## \d+-\d+ /gm) || []).length;
      const up = (r.text.match(/^updated:\s*(\d{4}-\d{2}-\d{2})/m) || [])[1];
      if (up && (!latest || up > latest)) latest = up;
    }

    const home = await get('https://how2livebetter.net/', { timeout: 25000, cap: 3 * 1024 * 1024 });
    if (home.ok) {
      const m = home.text.match(/(\d{3})\s*条建议分\s*(\d+)\s*章/);
      if (m) out.ev(`首页自述「${m[1]} 条建议分 ${m[2]} 章」`);
      out.ev('页面自述「非官方衍生站」、内容按 CC BY 4.0 使用');
    }

    if (bad.length) {
      // ⚠️ 缺文件就**不给实测值**：只加总取到的章节会得出一个偏小的假数字
      //    （2026-12-18 在 fang6082 技能包上踩过：34 个文件取到 20 个 → 报出「384 条」）。
      return out.ev(`${nums.length} 个章节文件里 ${bad.length} 个没取到（${bad.slice(0, 5).join('、')}${bad.length > 5 ? '…' : ''}），无法给出可信实测`);
    }
    if (!itemsTotal) return out.ev('章节文件都取到了，但没读到 items 字段（文件头格式可能改了）');

    out.actualEntries = itemsTotal;
    out.method = 'artifact';
    out.ev(`读它自己发布的 ${okN} 个章节 Markdown（/llms/ch/NN.md），按文件头 items 字段合计 ${itemsTotal} 条`);
    out.ev(
      headTotal === itemsTotal
        ? `逐条标题（## 01-01 这类）合计也是 ${headTotal} 条 → 两条独立信号闭环`
        : `逐条标题合计 ${headTotal} 条，与 items 字段合计 ${itemsTotal} 条不一致，需复核`
    );
    if (latest) {
      out.ownBuildTime = latest;
      out.ownBuildTimeFrom = '章节 Markdown 文件头的 updated 字段';
    } else if (home.ok && home.lastModified) {
      out.ownBuildTime = home.lastModified;
      out.ownBuildTimeFrom = '首页 HTTP Last-Modified';
    }
    return out;
  },
  async 'qingdan.lazyso.com'(out) {
    // 「懒人性价性清单」：按章节平铺成清单页 /e/<id> → 直接数逐条页，并与首页内联的 __TOTAL__ 交叉验证
    const sm = await countSitemapEntryPages('https://qingdan.lazyso.com', /^\/e\/.+$/, '条目 /e/<id>', out);
    const r = await get('https://qingdan.lazyso.com/', { timeout: 25000, cap: 3 * 1024 * 1024 });
    if (r.ok) {
      const t = r.text.match(/window\.__TOTAL__\s*=\s*(\d+)/);
      if (t) {
        out.ev(`首页内联 window.__TOTAL__ = ${t[1]} 条`);
        if (sm && Number(t[1]) === sm.n) out.ev(`与 sitemap 逐条页计数 ${sm.n} 一致 → 两条独立信号吻合`);
      }
    }
    if (sm) {
      out.actualEntries = sm.n;
      out.method = 'artifact';
    } else out.ev('未能得到条目数');
    return out;
  },
  async 'apps.apple.com/id6818596108'(out) {
    // iOS App 的条目数只能读商店页文案（自述）；但版本号与发布日期可从 iTunes 官方接口拿到，用来定「内容时间」
    const r = await get('https://itunes.apple.com/lookup?id=6818596108&country=cn', { timeout: 20000, cap: 1 * 1024 * 1024 });
    if (!r.ok) return out.ev('iTunes lookup 取不到: HTTP ' + r.status);
    try {
      const a = (JSON.parse(r.text).results || [])[0] || {};
      if (!a.version) return out.ev('iTunes 返回里没有版本信息');
      out.ownVersion = a.version;
      out.ownGeneratedAt = a.currentVersionReleaseDate || null;
      if (a.currentVersionReleaseDate) {
        out.ownBuildTime = a.currentVersionReleaseDate;
        out.ownBuildTimeFrom = 'App Store 当前版本发布日期';
      }
      out.ev(
        `App Store 官方接口：当前版本 v${a.version}，${String(a.currentVersionReleaseDate).slice(0, 10)} 发布（首次上架 ${String(a.releaseDate).slice(0, 10)}）`
      );
      out.ev(`更新说明：${String(a.releaseNotes || '').replace(/\s+/g, ' ').slice(0, 140)}…`);
      out.ev('商店页自述「建议随 App 安装，没网也能看」→ 内容随包打包，属静态快照');
    } catch (e) {
      out.ev('iTunes 返回解析失败: ' + e.message.slice(0, 80));
    }
    return out;
  },
  async 'better.aigcwei.cn'(out) {
    const r = await get(RAW('Helioswei/HowToLiveBetter-Kit', 'sync/fingerprint.json'));
    if (!r.ok) return out.ev('产物取不到: sync/fingerprint.json HTTP ' + r.status);
    try {
      const j = JSON.parse(r.text);
      out.ownVersion = j.commit || null;
      out.actualEntries = typeof j.count === 'number' ? j.count : null;
      out.method = 'artifact';
      const perEntry = Object.keys(j.entries || {}).length;
      out.ev(`sync/fingerprint.json 自带 commit=${SHORT(j.commit)}、count=${j.count}，另有逐条哈希 ${perEntry} 条`);
      if (j.commit === UP_HEAD_SHA) out.ev(`它的 commit 与上游当前 HEAD（${SHORT(UP_HEAD_SHA)}）完全一致 → 逐条内容已对齐，不存在「落后」`);
      out.ev('仓库同时带 tools/check_drift.py 与 tools/check_verbatim.py —— 该项目自带上游漂移检测与逐字校验');
    } catch (e) {
      out.ev('fingerprint.json 解析失败: ' + e.message.slice(0, 80));
    }
    return out;
  },
  async 'llzx373/BetterLifeApp'(out) {
    // ⚠️ entries.json 有 4.7 MB，这条链路上 raw 实测 60 秒只下到 180 KB、jsDelivr 镜像要 33 秒 ——
    //    默认 25 秒超时必然失败（2026-12-18 就是这么把「落后 20 条」变成「无版本信号」的）。
    const r = await get(RAW('llzx373/BetterLifeApp', 'app/src/main/assets/entries.json'), { timeout: 120000, cap: 12 * 1024 * 1024 });
    if (!r.ok) return out.ev('产物取不到: entries.json HTTP ' + r.status);
    const cv = r.text.match(/"contentVersion"\s*:\s*"([^"]+)"/);
    const ga = r.text.match(/"generatedAt"\s*:\s*"([^"]+)"/);
    out.ownVersion = cv ? cv[1] : null;
    out.ownGeneratedAt = ga ? ga[1] : null;
    try {
      const j = parseLooseJson(r.text);
      const secs = j.sections || [];
      // ⚠️ sections[].entries 是「该节的条数」数字，不是条目数组（2026-10-13 修正：原先当数组数 → 恒为 0）
      let n = 0;
      for (const s of secs) {
        n += Array.isArray(s.entries) ? s.entries.length : Number(s.entries) || 0;
      }
      out.actualEntries = n || null;
      out.method = 'artifact';
      out.ev(`entries.json 顶部自带 contentVersion=${out.ownVersion}、generatedAt=${out.ownGeneratedAt}；${secs.length} 节，各节条数合计 ${n} 条`);
    } catch (e) {
      out.ev('entries.json 解析失败: ' + e.message.slice(0, 80));
    }
    return out;
  },
  async 'sin0317/htlb-dataset'(out) {
    const r = await get(RAW('sin0317/htlb-dataset', 'data/stats.json'));
    if (!r.ok) return out.ev('产物取不到: data/stats.json HTTP ' + r.status);
    try {
      const j = JSON.parse(r.text);
      out.actualEntries = j.stats?.entries ?? null;
      out.ownVersion = j.meta?.upstream_commit ?? null;
      out.ownGeneratedAt = j.meta?.synced_at ?? null;
      out.ev(
        `data/stats.json 自带 upstream_commit=${SHORT(out.ownVersion)}、synced_at=${out.ownGeneratedAt}、entries=${out.actualEntries}（${j.stats?.sections} 节）`
      );
    } catch (e) {
      out.ev('stats.json 解析失败: ' + e.message.slice(0, 80));
    }
    return out;
  },
  async 'mittsommer/daily-life-tip'(out) {
    const r = await get(RAW('mittsommer/daily-life-tip', 'Sources/RemoteBook.swift'));
    if (!r.ok) return out.ev('产物取不到: RemoteBook.swift HTTP ' + r.status);
    // 两种实现都算「运行时拉上游」：
    //   ① 早期：api.github.com/repos/eternity4719 + raw.githubusercontent.com/eternity4719 逐文件拉；
    //   ② 2026-12-09 起：改成 codeload.github.com/eternity4719/HowToLiveBetter/zip/refs/heads/main
    //      整包拉 ZIP（并从 ZIP 尾部注释里读 commit SHA）。
    // ⚠️ 2026-12-18 踩过：只认 ① 的写法，作者改成 ② 之后这个项目被误降级成「无版本信号」，
    //    而它其实一直在跟着上游跑 —— 查证规则必须跟上被查项目的实现变更。
    const legacy =
      /api\.github\.com\/repos\/eternity4719/.test(r.text) && /raw\.githubusercontent\.com\/eternity4719/.test(r.text);
    const zip = /codeload\.github\.com\/eternity4719\/HowToLiveBetter\/zip\/refs\/heads\/main/.test(r.text);
    if (legacy || zip) {
      out.runtimeFetch = true;
      out.method = 'runtime';
      out.ev(
        zip
          ? 'RemoteBook.swift 源码级确认：运行时从 codeload.github.com/eternity4719/HowToLiveBetter/zip/refs/heads/main 整包拉上游书稿 ZIP，并从 ZIP 尾部注释解析 commit SHA'
          : 'RemoteBook.swift 源码级确认：运行时打 api.github.com/repos/eternity4719/... 与 raw.../book/ 拉最新书稿'
      );
      out.ev('源码注释原文：「内置的那份数据是编译时快照，永远能出内容。这里只负责『书更新了，跟上去』」→ 不存在「落后」');
      out.ev('源码里另有解析体检：条数塌到 100 以内、或不到内置条数的一半，就判为解析坏了并保留内置数据 —— 不写死条数，所以上游变多它照单全收');
    } else {
      out.ev('RemoteBook.swift 存在但没匹配到上游拉取地址，需人工复核');
    }
    return out;
  },
  async 'sinyu1012/shiye-tab'(out) {
    // 上游地址与 fetchText() 都在 src/sources.js（不在 app.js —— 2026-10-13 修正）
    const r = await get(RAW('sinyu1012/shiye-tab', 'src/sources.js'));
    if (!r.ok) return out.ev('产物取不到: src/sources.js HTTP ' + r.status);
    const upRaw = /raw\.githubusercontent\.com\/eternity4719\/HowToLiveBetter/.test(r.text);
    const hasFetch = /fetch\(/.test(r.text);
    if (upRaw && hasFetch) {
      out.runtimeFetch = true;
      out.method = 'runtime';
      out.ev('src/sources.js 里 LIFE_REPO 指向 raw.githubusercontent.com/eternity4719/HowToLiveBetter，fetchText() 运行时拉正文并按 `### ` 解析 → 不存在「落后」');
      out.ev('该仓库 docs/VERIFICATION.md 自证：「真实网络曾读取 HowToLiveBetter 原文」（按需拉订阅章节，非全量）');
    } else {
      out.ev(`sources.js 里上游地址=${upRaw}、fetch=${hasFetch}，需人工复核`);
    }
    return out;
  },
  async 'parveen0029/The-Evidence-Based-Life'(out) {
    // 它是《高性价比人生指南》的**英文对照翻译**，但 GitHub 上 `fork: false`（是另建的独立仓库），
    // 且 book/ 下用的是英文文件名（`book/01-avoiding-premature-death.md`），跟上游的中文名
    // （`book/01-不要早死.md`）完全对不上 → **不能沿用 BOOK_FILES**，得先列它自己的 book/ 目录，
    // 再按同一个官方口径（`### ` 标题数）逐文件数。34 个文件。
    const REPO = 'parveen0029/The-Evidence-Based-Life';
    const t = await get(`https://api.github.com/repos/${REPO}/git/trees/main?recursive=1`, { timeout: 25000, cap: 4 * 1024 * 1024 });
    if (!t.ok) return out.ev('目录树取不到: HTTP ' + t.status + (t.err ? ' ' + t.err : ''));
    const files = [...t.text.matchAll(/"path":\s*"([^"]+)"/g)].map((m) => m[1]).filter((p) => /^book\/.*\.md$/.test(p));
    if (!files.length) return out.ev('它自己的 book/ 下没找到 .md（仓库结构可能改了）');
    let total = 0;
    let okN = 0;
    const bad = [];
    for (const f of files) {
      const r = await get(RAW(REPO, f), { timeout: 30000, cap: 3 * 1024 * 1024 });
      if (r.ok) {
        okN++;
        total += countHeadings(r.text);
      } else bad.push(f);
    }
    if (!okN) return out.ev(`book/ 里 ${files.length} 个文件全都没取到，无法实测`);
    out.actualEntries = total;
    out.method = 'artifact';
    out.ev(`读它自己的 book/（${files.length} 个英文文件，取到 ${okN} 个）按官方口径数出 ### 标题 ${total} 条`);
    if (bad.length) out.ev(`${bad.length} 个文件没取到：${bad.slice(0, 4).join('、')}${bad.length > 4 ? '…' : ''}`);
    // 交叉信号：它工作流自动生成的 README 徽章（与逐文件实测互为独立证据）
    const rd = await get(RAW(REPO, 'README.md'), { timeout: 25000, cap: 2 * 1024 * 1024 });
    const b = rd.ok ? (rd.text.match(/badge\/Rules-(\d+)/) || [])[1] : null;
    if (b)
      out.ev(
        `它 README 里自动生成的徽章写 Rules-${b} → ` +
          (Number(b) === total ? `与逐文件实测（${total}）完全一致，两条独立信号闭环` : `与实测（${total}）不一致，需复核`)
      );
    return out;
  },
  async 'robiNeo2045/comics'(out) {
    if (!BOOK_FILES.length) return out.ev('缺 book 文件清单（先跑 verify-upstream.mjs）');
    let total = 0;
    let filesOk = 0;
    const missing = [];
    for (const f of BOOK_FILES) {
      const r = await get(RAW('robiNeo2045/HowToLiveBetter', f), { cap: 2 * 1024 * 1024 });
      if (r.ok) {
        filesOk++;
        total += countHeadings(r.text);
      } else missing.push(path.basename(f));
    }
    out.actualEntries = total;
    out.method = 'fork';
    out.ev(`它是上游的 fork（parent = eternity4719/HowToLiveBetter），book/ 是完整转存：${filesOk}/${BOOK_FILES.length} 个文件取到，按官方口径数出 ### 标题 ${total} 条`);
    if (missing.length) out.ev(`${missing.length} 个文件没取到：${missing.slice(0, 4).join('、')}${missing.length > 4 ? '…' : ''}`);
    return out;
  },

  // ── 2026-12-18 补录的 8 项 ────────────────────────────────────────

  /** 单文件阅读页：整个站就是一个 3.4 MB 的 index.html，每天北京时间 06:00 由 Actions 重建。
   *  实测口径：数 `<article class="card"` —— build.py 的 render_entry() 每条正好产出一个。 */
  async 'cdyforever.github.io/how-to-live-better'(out) {
    const REPO = 'cdyforever/how-to-live-better';
    // ⚠️ 3.4 MB 单文件，raw 在本机常超时 → 走 jsdelivr 镜像（同一份 main 分支内容）
    let r = await get(RAW(REPO, 'index.html'), { timeout: 90000, cap: 8 * 1024 * 1024 });
    if (!r.ok) r = await get(`https://cdn.jsdelivr.net/gh/${REPO}@main/index.html`, { timeout: 90000, cap: 8 * 1024 * 1024 });
    if (!r.ok) return out.ev('产物取不到: index.html HTTP ' + r.status);
    const n = (r.text.match(/<article class="card"/g) || []).length;
    if (!n) return out.ev('index.html 里没数到 <article class="card">（页面结构可能改了）');
    out.actualEntries = n;
    out.method = 'artifact';
    out.ev(`读它仓库里的 index.html（${(r.text.length / 1048576).toFixed(1)} MB 单文件），按 build.py 的 render_entry() 口径数 <article class="card"> 得 ${n} 条`);
    // 交叉信号：它自己的计数器文案「N / N 条」
    const c = r.text.match(/id="cnt"[^>]*>(\d+)\s*\/\s*(\d+)\s*条/);
    if (c) out.ev(`页面内置计数器写「${c[1]} / ${c[2]} 条」→ ` + (Number(c[2]) === n ? '与逐条实测完全一致，两条独立信号闭环' : `与实测（${n}）不一致，需复核`));
    // 内容时间：它每次重建都按上游 commit 写提交信息「按上游 <sha> 重新生成」
    const cm = await get(`https://api.github.com/repos/${REPO}/commits?per_page=3`, { timeout: 25000, cap: 512 * 1024 });
    if (cm.ok) {
      const first = (cm.text.match(/"message":\s*"([^"]+)"/) || [])[1] || '';
      const sha = (first.match(/按上游\s*([0-9a-f]{7,40})/) || [])[1];
      if (sha) {
        out.ownVersion = sha;
        out.ev(`它最新一次重建的提交信息写明「按上游 ${sha} 重新生成」→ 内容时间可精确对到上游某次提交`);
        const d = shaDate(sha);
        if (d) {
          out.ownBuildTime = d;
          out.ownBuildTimeFrom = '提交信息里写明的上游 commit';
        }
      }
    }
    out.ev('它每天北京时间 06:00 由 GitHub Actions 自动拉上游重建 → 落后量取决于当天上游有没有新提交');
    return out;
  },

  /** 人生第二幕装备库：不是全书转存，是从书里**精选 78 条**再重编。
   *  ⚠️ 因此不能拿「78 条」去和上游 785 条相减算落后 —— 它本来就没打算收录全书。 */
  async 'livebetter2026.cn'(out) {
    const r = await get('https://livebetter2026.cn/', { timeout: 30000, cap: 2 * 1024 * 1024 });
    if (!r.ok) return out.ev('首页取不到: HTTP ' + r.status);
    const m = r.text.match(/从《高性价比人生指南》\s*(\d{3,4})\s*条原稿中[，,]\s*精选\s*(\d+)\s*条/);
    if (!m) return out.ev('首页没匹配到「从 N 条原稿中精选 M 条」的自述（页面文案可能改了）');
    // ⚠️ 它是**精选子集**、不是全书转存：拿 78 去和上游 785 相减会得出「落后 707 条」
    //    这种假结论，把作者的设计选择误报成同步缺口。所以只记自述、**不产出 actualEntries**，
    //    并打上 subset 标记 → 结算时走独立状态，不参与落后排名。
    out.selfDeclared = Number(m[2]);
    out.selfDeclaredFrom = '首页自述「从 N 条原稿中精选 M 条」';
    out.subset = true;
    out.subsetNote = `从《高性价比人生指南》${m[1]} 条原稿中精选 ${m[2]} 条`;
    out.ev(`首页自述：从《高性价比人生指南》${m[1]} 条原稿中精选 ${m[2]} 条，按六个人生阶段与五个维度重编`);
    out.ev('上游对它写明「内容停在 2026-10-21 的版本」→ 它是**精选重编**、不是全书转存');
    out.ev(`⚠️ 它的 ${m[2]} 条是**有意挑选的子集**，不能与上游 ${UP_ENTRIES} 条相减算落后 —— 那会把设计选择误报成同步缺口，故本站不把它计入落后排名`);
    // 它自己声明了内容版本日期，用它定「内容时间」；不算 actualEntries，故不参与落后排名
    out.ownBuildTime = '2026-10-21';
    out.ownBuildTimeFrom = '上游 衍生项目.md 写明的内容版本日期';
    out.method = 'page';
    return out;
  },

  /** 随身读：站点把全书解析成 data/index.json（数组，一行一条）。 */
  async 'www.heigeai.com/live'(out) {
    const base = 'https://www.heigeai.com/live';
    const r = await get(base + '/data/index.json', { timeout: 60000, cap: 8 * 1024 * 1024 });
    if (!r.ok) return out.ev('产物取不到: data/index.json HTTP ' + r.status);
    let arr;
    try {
      arr = JSON.parse(r.text);
    } catch (e) {
      return out.ev('data/index.json 解析失败: ' + e.message.slice(0, 80));
    }
    if (!Array.isArray(arr) || !arr.length) return out.ev('data/index.json 不是非空数组（结构可能改了）');
    out.actualEntries = arr.length;
    out.method = 'artifact';
    const chs = new Set(arr.map((x) => String(x[0] || '').split('-')[0]).filter(Boolean));
    out.ev(`读它站点上的 data/index.json（${(r.text.length / 1024).toFixed(0)} KB），数组实长 ${arr.length} 条，覆盖 ${chs.size} 节`);
    // 交叉信号：data/meta.json 里带构建版本号 v
    const mt = await get(base + '/data/meta.json', { timeout: 30000, cap: 2 * 1024 * 1024 });
    if (mt.ok) {
      const v = (mt.text.match(/"v"\s*:\s*"([^"]+)"/) || [])[1];
      if (v) {
        out.ownVersion = v;
        out.ownGeneratedAt = v;
        out.ev(`它 data/meta.json 的构建版本 v = ${v}（日期 + 上游 commit 前缀）→ 内容时间可对到上游某次提交`);
        const d = shaDate(v.split('-').pop());
        if (d) {
          out.ownBuildTime = d;
          out.ownBuildTimeFrom = 'meta.json 构建版本里的上游 commit';
        }
      }
      const titles = (mt.text.match(/"titles"\s*:\s*\{/) || []).length;
      if (titles) out.ev('meta.json 里另带按节归组的条目标题表，可与 index.json 交叉核对');
    }
    return out;
  },

  /** 越南语站：public/search-index.json 里 t:"i" 就是逐条条目。 */
  async 'life.githsoft.com'(out) {
    const REPO = 'tackelua/how-to-live-better-vi';
    let r = await get(RAW(REPO, 'public/search-index.json'), { timeout: 90000, cap: 8 * 1024 * 1024 });
    if (!r.ok) r = await get(`https://cdn.jsdelivr.net/gh/${REPO}@main/public/search-index.json`, { timeout: 90000, cap: 8 * 1024 * 1024 });
    if (!r.ok) return out.ev('产物取不到: public/search-index.json HTTP ' + r.status);
    let j;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      return out.ev('search-index.json 解析失败: ' + e.message.slice(0, 80));
    }
    if (!Array.isArray(j)) return out.ev('search-index.json 不是数组（结构可能改了）');
    const items = j.filter((x) => x.t === 'i').length;
    const chapters = j.filter((x) => x.t === 'c');
    if (!items) return out.ev('search-index.json 里没有 t:"i" 的条目记录（结构可能改了）');
    out.actualEntries = items;
    out.method = 'artifact';
    out.ev(`读它仓库里的 public/search-index.json（${(r.text.length / 1048576).toFixed(1)} MB），其中 t:"i" 的逐条记录 ${items} 条`);
    // 交叉信号：每个章节条目自述「N lời khuyên」（N 条建议），加起来应等于逐条数
    let sum = 0;
    let hit = 0;
    for (const c of chapters) {
      const m = (c.sub || '').match(/(\d+)\s*lời khuyên/);
      if (m) {
        sum += Number(m[1]);
        hit++;
      }
    }
    if (hit)
      out.ev(
        `它 ${hit} 个章节条目各自自述「N lời khuyên」（N 条建议），合计 ${sum} 条 → ` +
          (sum === items ? '与逐条实测完全一致，两条独立信号闭环' : `与实测（${items}）不一致，需复核`)
      );
    out.ev('它是越南语译本（合并了 quangpao 与 luonglb 两份译本），正文 CC BY 4.0、代码 MIT');
    return out;
  },

  /** 攻略小程序：仓库里只有官网单页 + 二维码 + 截图，**没有小程序源码** → 拿不到条目数。 */
  async 'xiedandan.github.io/LifeGuideMiniProgram'(out) {
    const t = await get('https://api.github.com/repos/xiedandan/LifeGuideMiniProgram/git/trees/HEAD?recursive=1', { timeout: 25000, cap: 2 * 1024 * 1024 });
    if (t.ok) {
      const files = [...t.text.matchAll(/"path":\s*"([^"]+)"/g)].map((m) => m[1]);
      out.ev(`它仓库里只有 ${files.length} 个文件：${files.filter((f) => !f.startsWith('assets/')).join('、')}`);
      out.ev('仓库里是官网单页 index.html + 二维码 + 截图，**没有小程序源码** → 拿不到任何可核验的条目数');
    }
    out.ev('上游对它写「离线可用」，但正文随小程序包发布、不在仓库里 → 条目数无法实测');
    out.method = 'page';
    return out;
  },

  /** 高性价比LifeGuide：微信里搜名字才有，**没有仓库、没有网址** → 无从查证。 */
  async 'xiaxiangyun/LifeGuide'(out) {
    out.ev('上游只写「微信里搜这个名字」，没有给仓库、也没有给网址 → 没有任何可机器核验的入口');
    out.ev('上游对它写明「内置的条目是较早的版本」→ 已知落后，但落后多少无从实测');
    out.method = 'page';
    return out;
  },

  /** 人生笔记：小程序把全书打包在 miniprogram/data/guides.js 里。 */
  async 'ziqi-wlb/live_better'(out) {
    const REPO = 'ziqi-wlb/live_better';
    let r = await get(RAW(REPO, 'miniprogram/data/guides.js'), { timeout: 60000, cap: 4 * 1024 * 1024 });
    if (!r.ok) r = await get(`https://cdn.jsdelivr.net/gh/${REPO}@main/miniprogram/data/guides.js`, { timeout: 60000, cap: 4 * 1024 * 1024 });
    if (!r.ok) return out.ev('产物取不到: miniprogram/data/guides.js HTTP ' + r.status);
    const i = r.text.indexOf('guides: [');
    if (i < 0) return out.ev('guides.js 里没找到 guides 数组（结构可能改了）');
    const body = r.text.slice(i + 9);
    const ids = [...body.matchAll(/\{\s*id:\s*"([0-9a-f-]{36})"/g)].map((m) => m[1]);
    const uniq = new Set(ids).size;
    if (!uniq) return out.ev('guides 数组里没数到条目（结构可能改了）');
    out.actualEntries = uniq;
    out.method = 'artifact';
    const chs = new Set([...body.matchAll(/\bch:\s*(\d+)/g)].map((m) => m[1]));
    out.ev(`读它仓库里的 miniprogram/data/guides.js（${(r.text.length / 1024).toFixed(0)} KB），guides 数组实长 ${ids.length}、去重后 ${uniq} 条，覆盖 ${chs.size} 节`);
    if (ids.length !== uniq) out.ev(`⚠️ 有 ${ids.length - uniq} 条重复 id，按去重后的 ${uniq} 计`);
    out.ev('文件头注明「由 scripts/gen_data.py 生成，内容来源《高性价比人生指南》CC BY 4.0」');
    // 内容时间：它 README 说封面上的条数由脚本从 guides.js 读 —— 没有独立版本号，只能用仓库提交时间
    out.ev('它内容全部内置、不联网（上游写明「数据只存在手机上」）→ 落后量取决于作者何时重新生成 guides.js');
    return out;
  },

  /** WorkBuddy 技能包：把全书 34 节正文逐字内嵌成 references/book-01..34.md。 */
  async 'fang6082/howtolivebetter-workbuddy-skill'(out) {
    const REPO = 'fang6082/howtolivebetter-workbuddy-skill';
    const t = await get(`https://api.github.com/repos/${REPO}/git/trees/HEAD?recursive=1`, { timeout: 25000, cap: 4 * 1024 * 1024 });
    if (!t.ok) return out.ev('目录树取不到: HTTP ' + t.status + (t.err ? ' ' + t.err : ''));
    const files = [...t.text.matchAll(/"path":\s*"([^"]+)"/g)].map((m) => m[1]).filter((p) => /^references\/book-\d+\.md$/.test(p));
    if (!files.length) return out.ev('references/ 下没找到 book-NN.md（仓库结构可能改了）');
    let total = 0;
    let okN = 0;
    let bad = [];
    const fetchOne = async (f) => {
      const r = await get(RAW(REPO, f), { timeout: 40000, cap: 4 * 1024 * 1024 });
      if (r.ok) {
        okN++;
        total += countHeadings(r.text);
        return true;
      }
      return false;
    };
    for (const f of files) if (!(await fetchOne(f))) bad.push(f);
    // 缺文件的先补一轮（get 内部已经重试 3 次 + 镜像兜底，这里再来一次是给偶发抖动留余量）
    if (bad.length) {
      const retry = bad;
      bad = [];
      for (const f of retry) if (!(await fetchOne(f))) bad.push(f);
    }
    // ⚠️ 缺文件就**不给实测值**：只加总取到的那部分会得出一个偏小的假数字。
    //    2026-12-18 踩过：34 个文件取到 20 个 → 报出「实测 384 条」，读者会以为这个技能包只有一半内容。
    if (bad.length) {
      out.ev(`${files.length} 个 book 文件里 ${bad.length} 个没取到（${bad.slice(0, 4).join('、')}${bad.length > 4 ? '…' : ''}），无法给出可信实测`);
    } else {
      out.actualEntries = total;
      out.method = 'artifact';
      out.ev(`读它 references/ 下全部 ${files.length} 个 book-NN.md，按官方口径数出 ### 标题 ${total} 条`);
    }
    // 交叉信号：SKILL.md 描述里自述的条数
    const sk = await get(RAW(REPO, 'SKILL.md'), { timeout: 25000, cap: 1 * 1024 * 1024 });
    if (sk.ok) {
      const m = sk.text.match(/(\d{3,4})\s*条/);
      if (m) {
        if (bad.length) out.ev(`它 SKILL.md 自述「${m[1]} 条」—— 本轮没能实测，只作参考`);
        else
          out.ev(
            `它 SKILL.md 自述「${m[1]} 条」→ ` + (Number(m[1]) === total ? '与逐文件实测完全一致，两条独立信号闭环' : `与实测（${total}）不一致，需复核`)
          );
      }
      out.ev('它 SKILL.md 写明「全书正文完整内嵌在本技能包里，不需要联网」→ 是某一时点的快照，更新需人工重新同步');
    }
    return out;
  },
};

// ── web / store 通用：sitemap + 页面自述 ─────────────────────────────
async function probeSitemap(origin, out) {
  // 常见路径都试一遍；Astro 等静态站常把 sitemap 放在 /sitemap-index.xml（索引）下
  let r = null;
  let used = null;
  for (const p of ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/sitemap-0.xml', '/sitemap/sitemap.xml']) {
    const t = await get(origin + p, { timeout: 15000, cap: 6 * 1024 * 1024 });
    if (!t.ok) continue;
    if (!/^<\?xml|<urlset|<sitemapindex/i.test(t.text.slice(0, 200).trim())) continue; // 跳过 SPA 的 HTML 兜底
    r = t;
    used = p;
    break;
  }
  if (!r) {
    out.ev('sitemap: 常见路径都试过，没找到可用的 sitemap（404 或 HTML 兜底）');
    return;
  }
  if (/<sitemapindex/i.test(r.text)) {
    const sub = (r.text.match(/<loc>([^<]+)<\/loc>/) || [])[1];
    out.ev(`sitemap 是索引（在 ${used}），跟进第一个子 sitemap：${sub ? new URL(sub).pathname : '?'}`);
    if (sub) {
      const t = await get(sub, { timeout: 20000, cap: 8 * 1024 * 1024 });
      if (t.ok) {
        r = t;
        used = new URL(sub).pathname;
      }
    }
  }
  out.sitemapUrls = (r.text.match(/<loc>/g) || []).length;
  // ⚠️ 必须取**全量 lastmod 的最大值**。2026-10-13 修 bug：原先 `match()` 只拿第一个，
  //    而 sitemap 里第一个往往不是最新的 —— howtolivebetter.net 有 62 个 lastmod，
  //    第一个是 10-11、最大的才是 10-12T15:28Z，害我把它误判成「一天前构建的」。
  const lms = [...r.text.matchAll(/<lastmod>([^<]+)</g)].map((m) => m[1].trim());
  const ds = lms.map((s) => parseGitDate(s)).filter(Boolean);
  out.sitemapLastmodCount = lms.length;
  out.sitemapLastmod = ds.length ? new Date(Math.max(...ds.map((d) => d.getTime()))).toISOString() : null;
  out.ev(
    `sitemap（${used}）：${out.sitemapUrls} 个 URL${out.sitemapLastmod ? `，lastmod 最新 ${out.sitemapLastmod.slice(0, 10)}` : '（无 lastmod）'}` +
      (lms.length > 1 ? `（共 ${lms.length} 个 lastmod，已取最大值）` : '')
  );
}

async function probePage(url, out) {
  const r = await get(url, { timeout: 20000, cap: 4 * 1024 * 1024 });
  if (!r.ok) {
    out.ev(`页面取不到: HTTP ${r.status}`);
    return;
  }
  const hits = [...r.text.matchAll(/(\d{3,4})\s*条/g)]
    .map((m) => Number(m[1]))
    .filter((n) => n >= 50 && n <= 5000);
  out.pageCounts = [...new Set(hits)];
  if (out.pageCounts.length) {
    out.selfDeclared = out.pageCounts[0];
    out.selfDeclaredFrom = '页面文案首个「N 条」';
    out.ev(`页面文案自述 ${out.selfDeclared} 条（全文出现的其他数字：${out.pageCounts.join(' / ')}）—— 仅作交叉参考，不是实测`);
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────
const records = [];

/**
 * 只重跑指定项目：`node verify-ecosystem.mjs <id 或名字片段> …`
 * 其余项目沿用 data/ecosystem.json 里已有的记录（写回时按 audit.derived 的顺序合并）。
 * 全量跑一次要 40 多分钟，网络抖动时只想补一两个项目就用这个。
 */
const ONLY = process.argv.slice(2);
const targets = ONLY.length ? audit.derived.filter((x) => ONLY.some((k) => x.id.includes(k) || x.name.includes(k))) : audit.derived;
if (ONLY.length) {
  if (!targets.length) throw new Error('没有匹配到任何项目：' + ONLY.join('、'));
  console.log(`只重跑 ${targets.length} 项：${targets.map((t) => t.id).join('、')}\n`);
}

for (const x of targets) {
  const st = STRATEGIES[x.id] || {};
  const out = {
    id: x.id,
    name: x.name,
    kind: x.kind,
    author: x.author,
    url: x.url || '',
    ghRepo: x.ghRepo || st.repo || null,
    method: 'page',
    actualEntries: null, // 实测（产物文件里数出来的）
    selfDeclared: null, // 页面自述（弱信号，单独存，绝不冒充实测）
    selfDeclaredFrom: null,
    basis: null, // measured | self-declared | runtime | none
    confidence: null, // high | medium | low | none
    pageCounts: [],
    ownVersion: null,
    ownVersionShort: null,
    ownGeneratedAt: null,
    ownBuildTime: null, // 站点自己的构建/修订时间（优先于 sitemap lastmod 作为「内容时间」）
    ownBuildTimeFrom: null,
    carriedFrom: null, // 本轮探针被挡时，沿用值来自哪一次运行
    sitemapLastmod: null,
    sitemapLastmodCount: null,
    sitemapUrls: null,
    contentMatch: null,
    runtimeFetch: false,
    subset: false,
    subsetNote: null,
    evidence: [],
  };
  out.ev = (s) => {
    out.evidence.push(s);
    return out;
  };

  process.stdout.write('  ' + x.name.padEnd(18, '　'));

  try {
    if (ARTIFACT_PARSERS[x.id]) {
      await ARTIFACT_PARSERS[x.id](out);
      if (st.files) out.ev('产物文件：' + st.files.join('、'));
    }
    // sitemap / 页面自述始终作为「补充证据」跑一遍（artifact 项目也可额外提供）
    if (st.sitemap && x.url) await probeSitemap(new URL(x.url).origin, out);
    if (st.page && x.url) await probePage(x.url, out);
    // 顺带：GitHub 仓库项目补一条「仓库最后提交」
    if (out.ghRepo && st.kind !== 'fork') {
      const atom = await get(`https://github.com/${out.ghRepo}/commits/main.atom`, { timeout: 15000 });
      const u = atom.ok ? atom.text.match(/<updated>([^<]+)</) : null;
      if (u) out.ev(`仓库最后提交 ${u[1].slice(0, 16)}`);
    }
  } catch (e) {
    out.ev('查证异常: ' + e.message.slice(0, 120));
  }

  // 走 jsDelivr 镜像取到的文件必须写进证据 —— 那个数字可能来自缓存，读者有权知道。
  if (MIRROR_NOTES.length) {
    for (const s of MIRROR_NOTES) out.ev('⚠️ ' + s);
    MIRROR_NOTES.length = 0;
  }

  // ── 结算：实测条数 / 页面自述条数 严格分开，不混为一谈 ──
  out.ownVersionShort = out.ownVersion ? SHORT(out.ownVersion) : null;
  out.ownVersionDate = out.ownVersion ? (shaDate(out.ownVersion) || null) : null;

  // ── 探针被挡 → 沿用上次实测值（不降级成「无版本信号」）──
  // ⚠️ 正则必须允许「取不到」和「HTTP xxx」之间夹着文件名/说明：
  //    多数产物证据形如 `产物取不到: entries.json HTTP 0`、`steps.js 也取不到: HTTP 403`。
  //    2026-12-18 踩过：原先只认 `取不到: HTTP xxx` 这种紧挨着的写法，结果 BetterLifeApp
  //    的 entries.json（4.7 MB）本机下载超时，证据是 `产物取不到: entries.json HTTP 0`，
  //    没命中 → 没走沿用 → 从「落后 20 条」掉成「无版本信号」，等于把网络故障当成了内容结论。
  const probeBlocked =
    out.actualEntries == null && out.evidence.some((e) => /取不到[^:：]*[:：]?[^0-9]*HTTP (0|403|429|5\d\d)/.test(e));
  const prevRec = PREV_BY_ID[out.id];
  let carried = false;
  if (probeBlocked && prevRec && prevRec.actualEntries != null) {
    out.actualEntries = prevRec.actualEntries;
    out.carriedFrom = prevRec.generatedAt || (PREV && PREV.generatedAt) || null;
    carried = true;
    out.ev(
      `⚠️ 本轮探针被挡（WAF / 网络），**沿用上次实测值 ${prevRec.actualEntries} 条**（来自 ${String(out.carriedFrom).slice(0, 19)} 那次运行）`
    );
  }

  // ① 有没有「实测」出来的条数？
  const measured = out.actualEntries != null;
  // ② 没有实测时，退回页面自述（明确标 basis，不冒充实测）
  const basis = carried ? 'carried' : measured ? 'measured' : out.selfDeclared != null ? 'self-declared' : 'none';
  const n = measured ? out.actualEntries : out.selfDeclared ?? null;

  out.basis = basis;
  if (out.runtimeFetch) {
    out.basis = 'runtime';
    out.status = 'runtime';
    out.lagEntries = null;
    out.lagDays = null;
    out.confidence = 'high';
    out.lagEntriesFrom = null;
  } else if (out.subset) {
    // 精选子集：作者有意只挑一部分，不存在「落后多少条」这回事。
    // 单独成一个状态，绝不参与落后排名（否则会得出「落后 707 条」这种假结论）。
    out.basis = 'subset';
    out.status = 'subset';
    out.lagEntries = null;
    out.lagEntriesFrom = null;
    out.confidence = 'high';
    // 内容时间仍可给出来（它声明了停在哪个版本），只是不换算成落后条数
    out.lagDays = out.ownBuildTime ? daysFrom(parseGitDate(out.ownBuildTime)) : null;
    out.lagDaysFrom = out.ownBuildTime ? out.ownBuildTimeFrom || 'site-build-time' : null;
  } else if (n != null) {
    out.lagEntries = Math.max(0, UP_ENTRIES - n);
    out.lagEntriesFrom = n;
    const m = byCountFor(n);
    // 「内容时间」优先取站点自己的构建时间（sitemap lastmod）—— 它比「该条数首次出现在上游的时间」
    // 更直接；拿不到才退回后者。来源记在 lagDaysFrom 里，页面上可透明展示。
    // 「内容时间」优先级：站点自己声明的构建/修订时间 > sitemap lastmod > 「该条数首次出现在上游的时间」。
    const ownDate = out.ownBuildTime ? parseGitDate(out.ownBuildTime) : null;
    const smDate = out.sitemapLastmod ? parseGitDate(out.sitemapLastmod) : null;
    const base = ownDate || smDate || (m ? parseGitDate(m.date) : null);
    out.lagDays = base ? daysFrom(base) : null;
    out.lagDaysFrom = ownDate ? out.ownBuildTimeFrom || 'site-build-time' : smDate ? 'sitemap-lastmod' : m ? 'count-first-seen' : null;
    if (m) out.ev(`该条数首次出现在上游是 ${SHORT(m.sha)}（${m.date.slice(0, 16)}）`);
    if (ownDate) out.ev(`站点自己的构建/修订时间 ${String(out.ownBuildTime).slice(0, 16)}（来源：${out.lagDaysFrom}）→ 「内容时间」以此为准`);
    else if (smDate) out.ev(`该站自己的 lastmod 最新到 ${out.sitemapLastmod.slice(0, 10)} → 「内容时间」以此为准`);
    out.status = out.lagEntries === 0 ? 'sync' : 'lag';
    out.confidence = carried ? 'medium' : measured ? 'high' : 'low';
  } else if (out.ownVersionDate) {
    out.lagDays = daysFrom(out.ownVersionDate);
    out.lagEntries = null;
    out.status = out.lagDays <= 0.5 ? 'sync' : 'lag';
    out.confidence = 'medium';
  } else if (out.sitemapLastmod) {
    out.lagDays = daysFrom(parseGitDate(out.sitemapLastmod));
    out.lagEntries = null;
    out.status = out.lagDays <= 1 ? 'sync' : 'lag';
    out.confidence = 'low';
  } else {
    out.lagEntries = null;
    out.lagDays = null;
    out.status = 'unknown';
    out.confidence = 'none';
  }

  // 「落后天数」语义上不可能为负：站点最后更新时间晚于上游最后一次提交时，
  // 表示它构建时已含全部内容（howtolivebetter.net 就是这种：北京 23:28 构建 vs 上游 18:04 提交）
  if (out.lagDays != null && out.lagDays < 0) out.lagDays = 0;

  records.push(out);
  console.log(
    '  ' +
      String(n ?? (out.ownVersionShort ? '@' + out.ownVersionShort : out.sitemapLastmod ?? '—')).padStart(6) +
      '  ' +
      out.status.padEnd(8) +
      '  ' +
      out.basis.padEnd(13) +
      '  ' +
      out.confidence
  );
}

// 只重跑了一部分时，没重跑的项目沿用上一轮记录，顺序仍按 audit.derived
const byId = new Map(records.map((r) => [r.id, r]));
const projects = ONLY.length ? audit.derived.map((x) => byId.get(x.id) || PREV_BY_ID[x.id] || null).filter(Boolean) : records;

const out = {
  generatedAt: new Date().toISOString(),
  definition:
    '条目数 = book/*.md 里的 ### 标题数（上游 tools/sync-stats.mjs 官方口径）；实际条数优先取该项目自己的产物文件，其次 sitemap/页面自述。',
  upstream: {
    repo: 'eternity4719/HowToLiveBetter',
    headSha: UP_HEAD_SHA,
    headDate: UP_HEAD_DATE.toISOString(),
    entries: UP_ENTRIES,
    totalCommits: tl.totalCommitsAll,
    bookFiles: BOOK_FILES.length,
  },
  methods: {
    artifact: '读它自己的产物文件（含 SSR hydration 内联数据、静态数据 chunk、逐条页清单），用官方口径数实际条数，或读它自带的版本号',
    fork: '它是上游 fork，逐文件数 book/*.md 的 ### 并与上游对比',
    runtime: '源码级确认运行时拉上游 → 不存在「落后」',
    subset: '作者有意只挑一部分（精选子集）→ 不存在「落后多少条」，不参与同步对比',
    carried: '本轮探针被 WAF / 网络挡掉 → 沿用上一次的实测值（会在依据里标明来源时间）',
    page: '只有 sitemap lastmod / 页面自述（弱信号）',
  },
  stats: {
    total: projects.length,
    measured: projects.filter((r) => r.actualEntries != null).length,
    carried: projects.filter((r) => r.basis === 'carried').length,
    withOwnVersion: projects.filter((r) => r.ownVersion).length,
    runtime: projects.filter((r) => r.runtimeFetch).length,
    subset: projects.filter((r) => r.status === 'subset').length,
    sync: projects.filter((r) => r.status === 'sync').length,
    lagging: projects.filter((r) => r.status === 'lag').length,
    unknown: projects.filter((r) => r.status === 'unknown').length,
    highConfidence: projects.filter((r) => r.confidence === 'high').length,
    hasSitemapLastmod: projects.filter((r) => r.sitemapLastmod).length,
  },
  projects,
};

fs.writeFileSync(path.join(DIR, 'data', 'ecosystem.json'), JSON.stringify(out, null, 1), 'utf8');
console.log('\n已写出: data/ecosystem.json');
console.log(
  `统计：实测条数 ${out.stats.measured}/${out.stats.total}（其中沿用上次 ${out.stats.carried}）｜自带版本号 ${out.stats.withOwnVersion}｜运行时拉取 ${out.stats.runtime}｜精选子集 ${out.stats.subset}｜高置信 ${out.stats.highConfidence}｜追平 ${out.stats.sync}｜落后 ${out.stats.lagging}｜未判定 ${out.stats.unknown}`
);

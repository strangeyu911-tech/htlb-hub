/**
 * HowToLiveBetter 生态采集器
 * 用法: node .workbuddy/tmp/htlb-collect.mjs
 * 输出: htlb-hub/data/audit.json
 *
 * 用 node:https 直连（不走 HTTP_PROXY 环境变量），与 curl --noproxy '*' 的口径一致。
 */
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, 'data', 'audit.json');
const UPSTREAM = 'eternity4719/HowToLiveBetter';

function req(url, { timeout = 18000, maxRedirect = 4, method = 'GET' } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (o) => {
      if (done) return;
      done = true;
      resolve({ ...o, ms: Date.now() - t0 });
    };
    const go = (u, left) => {
      let parsed;
      try {
        parsed = new URL(u);
      } catch (e) {
        return finish({ ok: false, err: 'bad-url' });
      }
      const mod = parsed.protocol === 'http:' ? http : https;
      const r = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
          path: parsed.pathname + parsed.search,
          method,
          headers: {
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9',
          },
          timeout,
        },
        (res) => {
          const ip = res.socket?.remoteAddress || '';
          const cdn = res.headers['cf-ray'] ? 'Cloudflare' : res.headers['x-vercel-id'] ? 'Vercel' : res.headers['server'] || '';
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
            res.resume();
            return go(new URL(res.headers.location, u).toString(), left - 1);
          }
          const chunks = [];
          let total = 0;
          const CAP = 400 * 1024;
          const doneWith = (truncated) =>
            finish({
              ok: true,
              status: res.statusCode,
              ip,
              cdn,
              server: res.headers['server'] || '',
              len: res.headers['content-length'] || '',
              body: Buffer.concat(chunks).toString('utf8'),
              truncated,
            });
          res.on('data', (c) => {
            if (total < CAP) {
              chunks.push(c);
              total += c.length;
            }
            // ⚠️ 读够 CAP 就收工，别等 'end'。可达性问的是「能不能打开」，不是「整页能不能下完」。
            //    2026-12-18 踩过：单文件阅读页的首页是一个 3.4 MB 的单文件，本机 120 秒只下到 32 KB，
            //    等 'end' 必然超时 → 明明能打开，却被记成「0/3 通」。
            if (total >= CAP) {
              res.destroy();
              doneWith(true);
            }
          });
          res.on('end', () => doneWith(total >= CAP));
        }
      );
      r.on('timeout', () => {
        r.destroy();
        finish({ ok: false, err: 'timeout' });
      });
      r.on('error', (e) => finish({ ok: false, err: e.code || e.message }));
      r.end();
    };
    go(url, maxRedirect);
  });
}

async function ghApi(p) {
  const r = await req('https://api.github.com' + p, { timeout: 12000 });
  if (!r.ok || r.status !== 200) return null;
  try {
    return JSON.parse(r.body);
  } catch {
    return null;
  }
}

function pick(body, res) {
  const sig = [];
  if (!body) return sig;
  const n = body.match(/(\d{3,4})\s*条/g);
  if (n) sig.push('条目数出现: ' + [...new Set(n)].slice(0, 6).join(' / '));
  const dates = body.match(/20\d{2}-[01]\d-[0-3]\d/g);
  if (dates) {
    const uniq = [...new Set(dates)].sort();
    sig.push('页面日期: ' + uniq.slice(0, 3).join(' / ') + (uniq.length > 3 ? ` …共${uniq.length}个，最新 ${uniq[uniq.length - 1]}` : ''));
  }
  const m = body.match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i);
  if (m) sig.push('title: ' + m[1].replace(/\s+/g, ' ').trim());
  if (/evidence|证据/.test(body)) sig.push('含「证据」字段');
  if (/\bA\s*450|\bB\s*190|\bC\s*47/.test(body)) sig.push('★ 含上游证据分级计数 A450/B190/C47');
  return sig;
}

const DERIVED = [
  { id: 'howtolivebetter.net', name: '打勾清单', author: 'littleben', kind: '网站', gh: 'littleben', url: 'https://howtolivebetter.net/', note: '加待办、标记做到没有、收藏' },
  { id: 'life.warpnav.com', name: 'WarpNav 人生手册', author: 'SatoMini', kind: '网站', url: 'https://life.warpnav.com/', note: '按生活场景进入、搜索筛选、收藏导入导出、接着上次读；不用注册；页面有广告' },
  { id: 'life.xfun.fun', name: '手绘地图版', author: 'sagiriiiiii', kind: '网站', url: 'https://life.xfun.fun/', note: '各节画成可拖动地图，每条是可翻面卡片，支持拼音搜索和生成分享海报' },
  { id: 'how2livebetter.net', name: '人生阶段指南', author: 'marsbuildlog', kind: '网站', url: 'https://how2livebetter.net/', note: '按五个阶段重排；处境自测、行动清单、每日打卡；阅读免费，打卡/复查提醒以后收费' },
  { id: 'better.aigcwei.cn', name: 'better.aigcwei.cn + MCP', author: 'Helioswei', kind: '网站+MCP', url: 'https://better.aigcwei.cn/', ghRepo: 'Helioswei/HowToLiveBetter-Kit', note: '按节/按场景读、检索全部条目；MCP 装进 Cursor/Claude Code 后助手回答前先查《高性价比人生指南》并注明第几节第几条，可按性价比/成本/证据等级/收益筛选；不用注册、没有广告' },
  { id: 'qingdan.lazyso.com', name: '懒人性价性清单', author: 'lazyvip', kind: '网站', url: 'https://qingdan.lazyso.com/', note: '按「0元、不费毅力、收益大、证据A」组合筛选；打勾记进度、每日一条；不用注册、无广告' },
  { id: 'livebetter101.com', name: 'LiveBetter 101', author: 'PlatoTheOne', kind: '网站', url: 'https://livebetter101.com/', note: '闯关游戏：建议改编成生活场景选择题，分急救/钱包/时间/关系/安全几块练；不用注册、无广告' },
  { id: 'howtolivebetter-92110.app.workbuddy.host', name: '循证建议地图', author: 'felixlee0608', kind: '网站', url: 'https://howtolivebetter-92110.app.workbuddy.host/', note: '有词云和条目关系图，挑条目进清单，能生成分享卡片图；不登录也能用，用微信登录可以把清单存到云端' },
  { id: 'www.howtolivebetter.cn', name: '渐好', author: 'Fitem', kind: '网站', url: 'https://www.howtolivebetter.cn/', note: '按生活主题或原书章节读、全文搜索、收藏和记笔记；把想试的建议写成小行动，再按周回顾有没有用；不用注册，记录存在浏览器里，能导出备份' },
  { id: 'life.hcju.com', name: '阅读版（7 语言）', author: 'fantadust', kind: '网站', url: 'https://life.hcju.com/', note: '每条一个网址，按节、按生活场景和适用人群浏览，支持拼音搜索；另有繁体、英、日、韩、西、德 6 个语言版，外语版按当地官方资料补了急救电话、劳动、租房、医保等当地要点' },
  { id: 'parveen0029/The-Evidence-Based-Life', name: 'The Evidence-Based Life', author: 'parveen0029', kind: '网站', url: 'https://parveen0029.github.io/The-Evidence-Based-Life/', ghRepo: 'parveen0029/The-Evidence-Based-Life', note: '全书的英文对照阅读站：34 节条目英文阅读与检索，保留成本标签、收益量级与原始文献出处；仓库里另带一个给 Claude Code / Codex 用的 AI 决策助手 Skill；不用注册、没有广告（非官方翻译）' },
  { id: 'HuiTurn/HowToLiveBetter', name: '微信小程序版', author: 'HuiTurn', kind: '小程序', ghRepo: 'HuiTurn/HowToLiveBetter', note: '分类、收藏、每日一读、全文搜索，离线可用' },
  { id: 'apps.apple.com/id6818596108', name: '行动版 iOS App', author: 'GUGU VITALITY LIMITED', kind: 'iOS App', url: 'https://apps.apple.com/cn/app/id6818596108', note: '左右滑卡片决定做不做，做一次的进清单，要重复的设打卡，离线可用；免费版清单/打卡有数量限制' },
  { id: 'llzx373/BetterLifeApp', name: 'BetterLifeApp', author: 'llzx373', kind: 'Android App', ghRepo: 'llzx373/BetterLifeApp', note: '按个人情况推荐、每日打卡、条目库；AI 问答要自填 API Key；测试版，内置条目较早' },
  { id: 'mittsommer/daily-life-tip', name: '今日一条', author: 'mittsommer', kind: 'macOS 小组件', ghRepo: 'mittsommer/daily-life-tip', note: '每天一条，可换一条、一键生成带出处分享图，每天自动同步本仓库正文；免费无签名（MIT）' },
  { id: 'sinyu1012/shiye-tab', name: '拾页 Shiye Tab', author: 'sinyu1012', kind: 'Chrome 插件', ghRepo: 'sinyu1012/shiye-tab', note: '新标签页随机显示一条建议，可放 GitHub 周榜和 RSS；不用注册（MIT）' },
  { id: 'sin0317/htlb-dataset', name: '结构化数据集', author: 'sin0317', kind: '数据集', ghRepo: 'sin0317/htlb-dataset', note: '全书条目解析成 JSON/CSV/SQLite，每天自动同步（正文 CC BY 4.0，代码 MIT）' },
  { id: 'robiNeo2045/comics', name: '四格漫画 PDF', author: 'robiNeo2045', kind: '漫画', ghRepo: 'robiNeo2045/HowToLiveBetter', note: '基于 2026-10-03 PDF 快照，34 章 654 条，固定快照不自动同步（CC BY 4.0）' },
  // ── 2026-12-18 补录：上游 衍生项目.md 已收 26 项，本地此前停在 18 项（漏了下面 8 项）──
  { id: 'cdyforever.github.io/how-to-live-better', name: '单文件阅读页', author: 'cdyforever', kind: '网站', url: 'https://cdyforever.github.io/how-to-live-better/', ghRepo: 'cdyforever/how-to-live-better', note: '把全书渲染成零外部资源的单个 HTML 文件，双击即开、断网可读；支持关键词搜索、只看 A 级证据、只看说人话，带目录联动、明暗主题和手机适配，每天北京时间 06:00 自动拉上游重新生成；不用注册、没有广告' },
  { id: 'livebetter2026.cn', name: '人生第二幕装备库', author: '公众号「人生第二幕2026」', kind: '网站', url: 'https://livebetter2026.cn/', note: '从全书挑出 78 条，按人生阶段、生活领域和处境交叉浏览，附一份人生盘点问卷生成个人清单，另有分阶段的一页纸行动清单；不用注册、没有广告，打包下载的原稿要在公众号里领取，内容停在 2026-10-21 的版本' },
  { id: 'www.heigeai.com/live', name: '随身读', author: 'HeiGeAi', kind: '网站', url: 'https://www.heigeai.com/live/', ghRepo: 'HeiGeAi/heige-suishendu', note: '手机阅读站：打开就是目录，按处境、按换回什么找条目，记得读到哪，读过的条目原书改了会提醒，全书存进手机后断网也能读；不用注册、没有广告' },
  { id: 'life.githsoft.com', name: 'Sống Đáng Giá（越南语）', author: 'tackelua', kind: '网站', url: 'https://life.githsoft.com/', ghRepo: 'tackelua/how-to-live-better-vi', note: '越南语阅读站：把两份越南语译本合在一起读，支持不带声调的越南语搜索和筛选，能收藏、导出、生成分享图片，另有越南常见误区小测验和按越南规定算的离职补偿、个税计算器；不用注册、没有广告（正文 CC BY 4.0，代码 MIT），非官方翻译' },
  { id: 'xiedandan.github.io/LifeGuideMiniProgram', name: '高性价比人生指南攻略', author: 'xiedandan', kind: '小程序', url: 'https://xiedandan.github.io/LifeGuideMiniProgram/', ghRepo: 'xiedandan/LifeGuideMiniProgram', note: '微信小程序：分类、收藏、每日一条、全文搜索，可按个人情况、性价比、证据等级和三项成本筛选，带生活自查，离线可用；不用注册、没有广告' },
  { id: 'xiaxiangyun/LifeGuide', name: '高性价比LifeGuide', author: 'xiaxiangyun', kind: '小程序', gh: 'xiaxiangyun', note: '微信小程序（微信里搜「高性价比LifeGuide」）：浏览和筛选条目，能把条目一键设成习惯或待办；内置的条目是较早的版本' },
  { id: 'ziqi-wlb/live_better', name: '高性价比人生笔记', author: 'ziqi-wlb', kind: '小程序', ghRepo: 'ziqi-wlb/live_better', note: '微信小程序：按性价比、证据等级、三项成本和适用人群筛选，可以只看有争议的条目，收藏后按准备做、进行中、已完成记清单；不用注册、没有广告，不联网，数据只存在手机上' },
  { id: 'fang6082/howtolivebetter-workbuddy-skill', name: 'WorkBuddy 技能包', author: 'fang6082', kind: 'AI 技能', ghRepo: 'fang6082/howtolivebetter-workbuddy-skill', note: 'WorkBuddy 技能：全书正文内嵌在技能包里，问人生决策时先查书再回答，注明第几节第几条、成本、收益和证据等级；不用注册、没有广告' },
];

const out = { generatedAt: new Date().toISOString(), upstream: {}, derived: [] };

// ── 上游指纹 ──
const up = await ghApi(`/repos/${UPSTREAM}`);
const commits = await ghApi(`/repos/${UPSTREAM}/commits?per_page=1`);
const rel = await req(`https://raw.githubusercontent.com/${UPSTREAM}/main/%E8%A1%8D%E7%94%9F%E9%A1%B9%E7%9B%AE.md`);
out.upstream = {
  stars: up?.stargazers_count,
  forks: up?.forks_count,
  license: up?.license?.spdx_id,
  created: up?.created_at,
  pushed: up?.pushed_at,
  size: up?.size,
  homepage: up?.homepage,
  latestSha: commits?.[0]?.sha,
  latestCommitAt: commits?.[0]?.commit?.author?.date,
  latestCommitMsg: commits?.[0]?.commit?.message?.split('\n')[0],
  derivativesMdChars: rel.ok ? rel.body.length : null,
  derivativesMdLinks: rel.ok ? (rel.body.match(/\]\(http/g) || []).length : null,
};
const readmeBadges = (() => {
  // 用 commit sha 拉 README，抓版本指纹
  return out.upstream.latestSha ? `https://raw.githubusercontent.com/${UPSTREAM}/${out.upstream.latestSha}/README.md` : null;
})();
const rd = readmeBadges ? await req(readmeBadges) : { ok: false };
out.upstream.fingerprint = rd.ok
  ? {
      条目数: (rd.body.match(/条目-(\d+)/) || [])[1] || (rd.body.match(/(\d{3})\s*条建议/) || [])[1] || null,
      证据分级: (rd.body.match(/证据分级-([^)]*)/) || [])[1]?.replace(/--/g, ' · ') || null,
      原始文献: (rd.body.match(/原始文献-(\d+)/) || [])[1] || null,
      章节数: (rd.body.match(/第\s*(\d+)\s*节/g) || []).length || null,
    }
  : null;

console.log('上游:', JSON.stringify(out.upstream, null, 1));

// ── 逐项采集 ──
/**
 * 只重跑指定项目：`node collect.mjs <id 或名字片段> …`
 * 其余项目沿用 data/audit.json 里已有的记录（写回时按原顺序合并，上游块也保留原来的）。
 * 用途：某个站的探针结果不对劲、只想重测它一个（比如 3.4 MB 单文件站被记成 0/3 通）。
 */
const ONLY = process.argv.slice(2);
const targets = ONLY.length ? DERIVED.filter((d) => ONLY.some((k) => d.id.includes(k) || d.name.includes(k))) : DERIVED;
if (ONLY.length) {
  if (!targets.length) throw new Error('没有匹配到任何项目：' + ONLY.join('、'));
  console.log(`只重测 ${targets.length} 项：${targets.map((t) => t.id).join('、')}\n`);
}

for (const d of targets) {
  const rec = { ...d, probes: [], gh: null, signals: [] };
  const target = d.url || (d.ghRepo ? `https://github.com/${d.ghRepo}` : null);
  if (target) {
    for (let i = 0; i < 3; i++) {
      const r = await req(target);
      rec.probes.push({ ok: r.ok, status: r.status, ms: r.ms, ip: r.ip, cdn: r.cdn, err: r.err, bytes: r.body ? Buffer.byteLength(r.body) : 0 });
      if (i === 0 && r.ok && r.body) rec.signals = pick(r.body, r);
    }
  }
  if (d.ghRepo) {
    const g = await ghApi(`/repos/${d.ghRepo}`);
    if (g) {
      const c = await ghApi(`/repos/${d.ghRepo}/commits?per_page=1`);
      rec.gh = {
        stars: g.stargazers_count,
        forks: g.forks_count,
        pushed_at: g.pushed_at,
        created_at: g.created_at,
        archived: g.archived,
        license: g.license?.spdx_id || null,
        desc: (g.description || '').slice(0, 160),
        lastCommitAt: c?.[0]?.commit?.author?.date,
        lastCommitMsg: c?.[0]?.commit?.message?.split('\n')[0]?.slice(0, 90),
      };
    }
  }
  out.derived.push(rec);
  const okn = rec.probes.filter((p) => p.ok).length;
  console.log(`${okn}/3  ${d.id}  ${rec.probes.map((p) => (p.ok ? p.status : p.err)).join(',')}  ${rec.gh ? 'gh: ' + rec.gh.pushed_at : ''}`);
}

let final = out;
if (ONLY.length) {
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch {}
  if (!prev || !Array.isArray(prev.derived)) throw new Error('没有可合并的 data/audit.json，不能只重测部分项目');
  const fresh = new Map(out.derived.map((r) => [r.id, r]));
  const merged = prev.derived.map((r) => fresh.get(r.id) || r);
  for (const r of out.derived) if (!merged.some((p) => p.id === r.id)) merged.push(r);
  // 上游块保留原来的：只重测一个站时没必要把上游信息也刷一遍，刷挂了反而把好数据覆盖成 null
  final = { ...prev, generatedAt: new Date().toISOString(), upstream: prev.upstream, derived: merged };
  console.log(`合并：重测 ${out.derived.length} 项，沿用 ${merged.length - out.derived.length} 项`);
}

fs.writeFileSync(OUT, JSON.stringify(final, null, 1), 'utf8');
console.log('\n已写出: ' + OUT);

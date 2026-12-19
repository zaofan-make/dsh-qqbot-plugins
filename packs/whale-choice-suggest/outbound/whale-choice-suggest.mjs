/**
 * whale-choice-suggest.mjs —— 私聊(c2c) 专属：QQ「自动建议」suggest_prompt 气泡
 *
 * 双模自适应（新旧插件全兼容，minPluginVersion 保持 1.13.43）：
 *   · 新版插件（支持 ctx.setSuggestPrompt）：
 *       export const order = -10，先于情绪按钮等出站扩展执行：
 *       剥掉 [建议] 标记（ctx.rewrite）→ 挂载 ctx.setSuggestPrompt(suggestions) → return next()，
 *       不劫持/不 annihilate 主链，可与情绪按钮、TTS、表情包等任意出站扩展和平共存；
 *       同时优先使用 ctx.getConfig / ctx.sessionModel / ctx.signal / ctx.deadlineMs。
 *   · 旧版插件（无 ctx.setSuggestPrompt）：
 *       自动回退到 card-decorators 协作钩子（与情绪按钮同发）及独立兜底发气泡路径，
 *       旧版用户零感知无缝使用。
 *
 * 两种选项来源（同一时间只取其一）：
 *   ① 正文标记（默认开）：在正文里写 `[建议]选项[/建议]`，一个标记 = 一个自动建议，最多 3 个。
 *   ② API 自动生成（默认关）：用当前会话模型的 OpenAI 兼容 /chat/completions 生成 1~3 个选项。
 *   优先级：正文有 [建议] 标记时只用标记、不调 API；无标记且 API 开关打开才调 API。
 */
import { existsSync, readFileSync, appendFileSync, mkdirSync, statSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'whale-choice-suggest';
/** 在 v2 出站链里优先于默认 order=0 的情绪按钮执行，先剥 [建议] 标记再让下游按干净正文选情绪/按钮 */
export const order = -10;
const EXT_ID = 'whale-choice-suggest';

// ⚠️ qqbotSettingsPage 必须是纯字面量（不能引用外部变量！）：
//    宿主 settings-host.js 的 parseSettingsPageFromSource 会用 new Function('return (' + literal + ')')()
//    静态求值；引用外部变量会 ReferenceError 退回 import()，不仅可能打不开设置页，还会意外执行顶层副作用。
export const qqbotSettingsPage = {
  title: '自动建议 · 选项气泡',
  desc:
    '仅私聊(c2c)生效：给机器人的消息挂 QQ「自动建议」suggest_prompt 气泡（点一下=直接发出这句）。' +
    '两种来源：正文标记 [建议]选项[/建议]（默认开，最高 3 个，标记会从正文剥掉）；' +
    '或用当前会话模型的 API 自动生成 1~3 个选项（默认关，提示词可改）。有正文标记时优先用标记、不调 API。',
  schema: [
    { key: 'enabled', type: 'bool', label: '启用（私聊自动建议气泡）', default: true, hint: '关掉后完全不介入任何消息。' },
    {
      key: 'textMarkerEnabled', type: 'bool', label: '识别正文 [建议] 标记', default: true,
      hint: '正文里写 [建议]选项[/建议]，一个标记=一个气泡，最多取 3 个；标记从正文里剥掉不显示（群聊误写也会自动剥掉）。',
    },
    {
      key: 'apiGenerateEnabled', type: 'bool', label: 'API 自动生成选项（默认关）', default: false,
      hint: '打开后：正文没有 [建议] 标记时，用当前会话模型独立调一次 chat/completions 生成选项。',
    },
    {
      key: 'apiOptionCount', type: 'select', label: 'API 生成选项数量', default: '3', options: ['1', '2', '3'],
      hint: '只影响 API 自动生成；正文标记有几个就算几个（最多 3 个）。',
    },
    {
      key: 'systemPrompt', type: 'list', label: '系统提示词（一行一条，可改）',
      default: [
        '你是一个「自动建议选项生成器」，只负责为对方生成下一句可选回复。',
        '输入是机器人（AI）刚说的一句话。请站在用户（对方）的角度，生成 {count} 个可以回复它的选项，可按需带一点互动或分支选择的趣味。',
        '要求：',
        '1. 每条 4~16 个汉字，绝不超过 20 个汉字，不能为空；',
        '2. 选项之间要有区分度：风格各异（如温柔回应 / 俏皮调侃 / 直接追问）；',
        '3. 用第一人称口语，像用户要说出口的台词，不要旁白；',
        '4. 不要编号、不要引号、不要括号、不要 Markdown；',
        '5. 只输出一个 JSON 对象：{"options":["...","..."]}，其中恰好 {count} 条，不要输出任何多余文字。',
      ],
      hint: '可用 {count} 代表本次要生成的选项数量（1~3）；模型需只输出 JSON：{"options":["..."]}。不一定是 galgame，随便你调教。',
    },
    {
      key: 'sourceMode', type: 'select', label: '取值优先级', default: '当前会话优先',
      options: ['当前会话优先', '面板设置优先'],
      hint: '当前会话优先：用 getEffectiveModel 的 provider/model + 宿主凭据；面板设置优先：先用手填的 Key/Base URL/模型',
    },
    {
      key: 'apiKey', type: 'string', secret: true, label: 'API Key', default: '',
      placeholder: '留空=按 provider 读宿主凭据', hint: '优先留空读宿主凭据；填了会明文存在 ext-config 的 json 里（面板会回显）',
    },
    { key: 'baseUrl', type: 'string', label: 'Base URL', default: '', placeholder: '留空=按 provider 内置默认（只接受 https，本机回环可用 http）' },
    { key: 'model', type: 'string', label: '模型', default: '', placeholder: '留空=用当前会话正在用的模型' },
    { key: 'timeoutMs', type: 'number', label: 'LLM 超时毫秒（到点就放弃气泡、照常发原文）', default: 5000, hint: '默认 5000；超过宿主钩子预算会被自动夹小（宿主默认 8 秒）' },
    { key: 'maxTokens', type: 'number', label: 'max_tokens', default: 180, hint: '最多 3 个选项的 JSON 很短，180 足够；0=不传' },
    {
      key: 'thinkingJson', type: 'string', label: '关闭思考参数（JSON，留空=自动）', default: '',
      placeholder: '例: {"reasoning_effort":"none"} 或 {"thinking":{"type":"disabled"}}',
      hint: '自动规则：opencode→reasoning_effort:"none"；deepseek→thinking:{type:"disabled"}；GLM/火山→thinking:{type:"disabled"}；qwen→enable_thinking:false',
    },
    { key: 'debug', type: 'bool', label: '打诊断日志', default: true, hint: '写 {dataRoot}/.qqbot/galgame-choice-diag.log（>2MB 自动转 .1）' },
  ],
};

const DEFAULT_SYSTEM_PROMPT = (
  qqbotSettingsPage.schema.find((s) => s.key === 'systemPrompt')?.default ?? []
).join('\n');

const DEFAULTS = {
  enabled: true,
  textMarkerEnabled: true,
  apiGenerateEnabled: false,
  apiOptionCount: 3,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  sourceMode: '当前会话优先',
  apiKey: '',
  baseUrl: '',
  model: '',
  timeoutMs: 5000,
  maxTokens: 180,
  thinkingJson: '',
  debug: true,
};

/** 超过这个字数直接放行——普通通道会按 textChunkLimit 分块，本扩展整段塞一条会超长被拒 */
const MAX_TEXT_CHARS = 2000;

// ── 诊断落盘（出站 ctx.note 不可用，自己写文件；>2MB 轮转防无限增长）──────────
function diag(ctx, cfg, line) {
  try {
    if (cfg && cfg.debug === false) return;
    const root = String(ctx?.dataRoot ?? '');
    if (!root) return;
    const dir = join(root, '.qqbot');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'galgame-choice-diag.log');
    try { if (existsSync(p) && statSync(p).size > 2 * 1024 * 1024) renameSync(p, p + '.1'); } catch { /* ignore */ }
    appendFileSync(p, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch { /* 诊断失败绝不影响主链 */ }
}

// ── 读设置（优先走 v2 ctx.getConfig，旧插件回退直读 ext-config JSON）────────────
function readSettings(ctx) {
  const out = { ...DEFAULTS };
  try {
    let raw = null;
    if (typeof ctx?.getConfig === 'function') {
      raw = ctx.getConfig();
    } else {
      const root = String(ctx?.dataRoot ?? '');
      if (root) {
        const p = join(root, '.qqbot-extensions', '.state', 'ext-config', `${EXT_ID}.json`);
        if (existsSync(p)) raw = JSON.parse(readFileSync(p, 'utf8'));
      }
    }
    if (!raw || typeof raw !== 'object') return out;
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.textMarkerEnabled === 'boolean') out.textMarkerEnabled = raw.textMarkerEnabled;
    if (typeof raw.apiGenerateEnabled === 'boolean') out.apiGenerateEnabled = raw.apiGenerateEnabled;
    if (raw.apiOptionCount !== undefined) {
      const cnt = Number(raw.apiOptionCount);
      if (Number.isFinite(cnt)) out.apiOptionCount = Math.min(3, Math.max(1, Math.round(cnt)));
    }
    if (Array.isArray(raw.systemPrompt)) out.systemPrompt = raw.systemPrompt.map((x) => String(x)).join('\n');
    else if (typeof raw.systemPrompt === 'string') out.systemPrompt = raw.systemPrompt;
    if (typeof raw.sourceMode === 'string') out.sourceMode = raw.sourceMode;
    if (typeof raw.apiKey === 'string') out.apiKey = raw.apiKey;
    if (typeof raw.baseUrl === 'string') out.baseUrl = raw.baseUrl;
    if (typeof raw.model === 'string') out.model = raw.model;
    if (Number.isFinite(Number(raw.timeoutMs))) out.timeoutMs = Math.max(1000, Math.min(30000, Number(raw.timeoutMs)));
    if (Number.isFinite(Number(raw.maxTokens))) out.maxTokens = Math.max(0, Math.floor(Number(raw.maxTokens)));
    if (typeof raw.thinkingJson === 'string') out.thinkingJson = raw.thinkingJson;
    if (typeof raw.debug === 'boolean') out.debug = raw.debug;
  } catch { /* 读坏了用默认值 */ }
  return out;
}

// ── provider → 默认 baseUrl / 宿主凭据键名（同 model_see）────────────────────
const DEFAULT_BASE = {
  deepseek: 'https://api.deepseek.com',
  deepseekai: 'https://api.deepseek.com',
  deepseekaiweb: 'https://api.deepseek.com',
  deepseekofficial: 'https://api.deepseek.com',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  zhipuai: 'https://open.bigmodel.cn/api/paas/v4',
  bigmodel: 'https://open.bigmodel.cn/api/paas/v4',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  openai: 'https://api.openai.com/v1',
  moonshot: 'https://api.moonshot.cn/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  volcengine: 'https://ark.cn-beijing.volces.com/api/v3',
  volce: 'https://ark.cn-beijing.volces.com/api/v3',
  ark: 'https://ark.cn-beijing.volces.com/api/v3',
  siliconflow: 'https://api.siliconflow.cn/v1',
  opencode: 'https://opencode.ai/inference/go/openai/v1',
  'opencode-go': 'https://opencode.ai/inference/go/openai/v1',
  huoshancoding: 'https://ark.cn-beijing.volces.com/api/coding/v3',
  scnet: 'https://api.scnet.cn/api/llm/v1',
};

const KEY_REFS = {
  deepseek: ['DEEPSEEK_API_KEY'],
  deepseekai: ['DEEPSEEK_API_KEY'],
  deepseekaiweb: ['DEEPSEEK_API_KEY'],
  deepseekofficial: ['DEEPSEEK_API_KEY'],
  zhipu: ['ZHIPU_API_KEY', 'GLM_API_KEY', 'BIGMODEL_API_KEY'],
  zhipuai: ['ZHIPU_API_KEY', 'GLM_API_KEY', 'BIGMODEL_API_KEY'],
  bigmodel: ['BIGMODEL_API_KEY', 'ZHIPU_API_KEY', 'GLM_API_KEY'],
  glm: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  dashscope: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'],
  qwen: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'],
  volcengine: ['VOLCE_API_KEY', 'ARK_API_KEY', 'HUOSHAN_API_KEY'],
  volce: ['VOLCE_API_KEY', 'ARK_API_KEY', 'HUOSHAN_API_KEY'],
  ark: ['ARK_API_KEY', 'VOLCE_API_KEY'],
  siliconflow: ['SILICONFLOW_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
  'opencode-go': ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY'],
  huoshancoding: ['HUOSHANCODING_API_KEY', 'VOLCE_API_KEY', 'HUOSHAN_API_KEY'],
  scnet: ['SCNET_API_KEY'],
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const OPENCODE_FAMILY = new Set(['opencode', 'opencode-go']);
const KNOWN_PROVIDERS = [...new Set([...Object.keys(DEFAULT_BASE), ...Object.keys(KEY_REFS)])];

function sanitizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') return s;
    if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) return s;
    return '';
  } catch { return ''; }
}

function providerKeys(provider) {
  const pl = String(provider || '').trim().toLowerCase();
  const first = pl.split('-')[0] || pl;
  const heads = [];
  for (const k of KNOWN_PROVIDERS) {
    if (!k || k === pl) continue;
    if (pl.startsWith(k + '-') && !heads.includes(k)) heads.push(k);
  }
  heads.sort((a, b) => b.length - a.length);
  if (!heads.includes(first)) heads.push(first);
  const upper = pl.replace(/[^a-z0-9]+/gi, '_').toUpperCase();
  return { pl, head: heads[0] || pl, heads, upper };
}
const ownRef = (obj, k) => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);

function baseUrlOf(provider) {
  const { pl, heads } = providerKeys(provider);
  const exact = ownRef(DEFAULT_BASE, pl);
  if (exact) return exact;
  for (const h of heads) {
    const hit = ownRef(DEFAULT_BASE, h);
    if (hit) return hit;
  }
  return '';
}

function keyRefsOf(provider) {
  const { pl, heads, upper } = providerKeys(provider);
  const out = [];
  const push = (r) => { if (r && !out.includes(r)) out.push(r); };
  for (const r of ownRef(KEY_REFS, pl) || []) push(r);
  for (const h of heads) for (const r of ownRef(KEY_REFS, h) || []) push(r);
  push(`${upper}_API_KEY`);
  for (const h of heads) push(`${h.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}_API_KEY`);
  return out;
}

function isOpencodeFamily(provider) {
  const { pl, heads } = providerKeys(provider);
  return OPENCODE_FAMILY.has(pl) || heads.some((h) => OPENCODE_FAMILY.has(h));
}

/** 根据 Base URL 的 host 猜 provider 家族（仅用于「关思考参数」的自动选择，不用于凭据） */
function hostProviderHint(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
    if (host.endsWith('bigmodel.cn')) return 'zhipu';
    if (host.endsWith('volces.com')) return 'ark';
    if (host.endsWith('dashscope.aliyuncs.com')) return 'dashscope';
    if (host === 'api.openai.com') return 'openai';
    if (host.endsWith('opencode.ai')) return 'opencode';
    if (host.endsWith('moonshot.cn')) return 'moonshot';
    if (host.endsWith('siliconflow.cn')) return 'siliconflow';
    return '';
  } catch { return ''; }
}

/** 宿主 ~/.dsh/.credentials.yaml 的 refs.* 兜底读（只读，按 mtime 缓存） */
let _credCache = { mtime: -1, refs: {} };
function hostCredRefs() {
  try {
    const home = String(process.env.DSH_HOME || '').trim()
      || join(String(process.env.USERPROFILE || process.env.HOME || ''), '.dsh');
    const f = join(home, '.credentials.yaml');
    if (!existsSync(f)) return {};
    const st = statSync(f);
    if (_credCache.mtime === st.mtimeMs) return _credCache.refs;
    const text = readFileSync(f, 'utf8');
    const refs = {};
    let inRefs = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
      if (inRefs && /^\S/.test(line)) inRefs = false;
      if (!inRefs) continue;
      const m = /^\s{2}([A-Za-z0-9_]+):\s*["']?([^"'\s#]+)/.exec(line);
      if (m) refs[m[1]] = m[2];
    }
    _credCache = { mtime: st.mtimeMs, refs };
    return refs;
  } catch { return {}; }
}

/**
 * 当前会话正在用的模型（provider/model）。
 * 出站 ctx 没有统一能力包的 env.manager，所以找宿主在 middleware-setup 里登记的
 * globalThis.__qqbotManagers（按 dataRoot 反查 manager）—— 和 settings-host 同一份。
 * 拿不到就返回空，由面板设置的 model/baseUrl/apiKey 兜底。
 */
function normPath(p) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  try {
    const abs = resolve(s);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return process.platform === 'win32' ? s.toLowerCase() : s;
  }
}

function resolveCurrentRoute(ctx) {
  try {
    // 优先使用 v2 一等公民快照 ctx.sessionModel
    if (ctx?.sessionModel && (ctx.sessionModel.model || ctx.sessionModel.provider)) {
      return {
        provider: String(ctx.sessionModel.provider ?? ''),
        model: String(ctx.sessionModel.model ?? ''),
        effort: ctx.sessionModel.effort,
      };
    }
    let manager = ctx?.manager;
    if (!manager || typeof manager.getEffectiveModel !== 'function') {
      const gm = globalThis.__qqbotManagers;
      if (gm && typeof gm.get === 'function') {
        const dr = String(ctx?.dataRoot ?? '');
        const drNorm = normPath(dr);
        let m = gm.get(dr);
        if (!m && drNorm) {
          for (const [k, v] of gm) {
            if (normPath(k) === drNorm || normPath(v?.dataRoot) === drNorm) { m = v; break; }
          }
        }
        if (!m && gm.size === 1) m = [...gm.values()][0];
        if (m && typeof m.getEffectiveModel === 'function') manager = m;
      }
    }
    if (manager && typeof manager.getEffectiveModel === 'function') {
      const peerId = String(ctx?.target?.targetId ?? ctx?.target?.peerId ?? '');
      const m = manager.getEffectiveModel('c2c', peerId);
      if (m) return { provider: String(m.provider ?? ''), model: String(m.model ?? ''), effort: m.effort };
    }
  } catch { /* ignore */ }
  return {};
}

/** 按 provider 自动给「关闭思考」参数（每家用一个开关，不叠加多个可能被严格网关 400） */
function thinkingOffFor(provider) {
  const { pl, heads } = providerKeys(provider);
  const has = (n) => pl === n || heads.includes(n);
  if (has('opencode') || has('opencode-go')) return { reasoning_effort: 'none' };
  if (pl.startsWith('deepseek')) return { thinking: { type: 'disabled' } };
  if (has('zhipu') || has('zhipuai') || has('bigmodel') || has('glm') || has('volcengine') || has('volce') || has('ark')) {
    return { thinking: { type: 'disabled' } };
  }
  if (has('dashscope') || has('qwen')) return { enable_thinking: false };
  if (has('openai')) return { reasoning_effort: 'none' };
  return {};
}

// ── 宿主出站钩子硬超时的配合（默认 8 秒；留 1.5 秒余量）────────────────────────
function hookTimeoutMs() {
  const v = Number(process.env.QQBOT_EXT_HOOK_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 2000 ? v : 8000;
}

/** 把 promise 包一层超时：超时返回 { __timeout: true }（原 promise 的结局仍被订阅，不会 unhandled） */
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ __timeout: true }); } }, Math.max(50, ms));
    Promise.resolve(promise).then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, err: { code: 'THROWN', human: e instanceof Error ? e.message : String(e) } }); } },
    );
  });
}

/** 进程内单调递增的 msg_seq（随机高位起步，避开 SDK 自己用的 1..N 序号） */
let _seq = 100000 + Math.floor(Math.random() * 800000);
function nextMsgSeq() {
  _seq += 1;
  if (_seq > 2000000000) _seq = 100000 + Math.floor(Math.random() * 800000);
  return _seq;
}

/** OpenAI 兼容返回的 message.content → 文本（string 或 [{type:'text',text}] 皆可） */
function pickText(json) {
  const c = json?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    return c.map((b) => (typeof b === 'string' ? b : String(b?.text ?? ''))).join('').trim();
  }
  return '';
}

/** 一条选项：去编号/引号、压空白、按 code point 截到 20 个汉字以内（不劈开 emoji） */
function cleanOption(raw) {
  let s = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
  s = s.replace(/^\s*(?:[-*•·]\s*|\d+\s*[.、:：)]\s*|[A-Ca-c]\s*[.、:：)）]\s*|选项\s*[A-Ca-c一二三]\s*[:：]?\s*)/u, '');
  s = s.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu, '').trim();
  s = s.replace(/\s+/g, ' ');
  const arr = Array.from(s);
  if (arr.length > 20) s = arr.slice(0, 20).join('');
  return s.trim();
}

const FALLBACK_OPTIONS = ['摸摸头，辛苦啦', '哼，才没在看你呢', '其实我很喜欢你'];

/** 从模型的文本里抠出 count 个选项（严格 JSON 优先，其次数组/逐行兜底；count 1~3） */
function parseOptions(content, count = 3) {
  const n = Math.max(1, Math.min(3, Math.floor(Number(count) || 3)));
  let s = String(content ?? '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  const tryArr = (v) => {
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      for (const k of ['options', 'choices', 'items', 'suggestions']) if (Array.isArray(v[k])) return v[k];
    }
    return null;
  };
  let arr = null;
  const x = s.indexOf('{'); const y = s.lastIndexOf('}');
  if (x >= 0 && y > x) {
    try { arr = tryArr(JSON.parse(s.slice(x, y + 1))); } catch { /* 再试数组 */ }
  }
  if (!arr) {
    const c = s.indexOf('['); const d = s.lastIndexOf(']');
    if (c >= 0 && d > c) { try { arr = tryArr(JSON.parse(s.slice(c, d + 1))); } catch { /* 逐行兜底 */ } }
  }
  if (!arr) {
    arr = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^[\[\]{},]+$/.test(l));
  }
  const out = [];
  for (const it of arr) {
    const t = cleanOption(typeof it === 'string' ? it : (it?.text ?? it?.label ?? ''));
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= n) break;
  }
  for (const fb of FALLBACK_OPTIONS) {
    if (out.length >= n) break;
    if (!out.includes(fb)) out.push(fb);
  }
  return out.slice(0, n);
}

/** 调当前会话模型的 OpenAI 兼容 chat/completions，返回 count 个选项（1~3）；失败抛错，调用处捕获 */
async function generateOptions(ctx, text, cfg, route, timeoutMs, count) {
  const panelFirst = /面板/.test(String(cfg.sourceMode || ''));
  const curModel = String(route.model || '').trim();
  const cfgModel = String(cfg.model || '').trim();
  const model = panelFirst ? (cfgModel || curModel) : (curModel || cfgModel);
  if (!model) throw new Error('拿不到模型名：当前会话取不到 getEffectiveModel，面板的「模型」也为空');

  const routeProvider = String(route.provider || '').trim();
  const cfgBaseRaw = String(cfg.baseUrl || '').trim();
  const cfgBase = sanitizeBaseUrl(cfgBaseRaw);
  const defBase = sanitizeBaseUrl(baseUrlOf(routeProvider));
  // endpointKind: 'provider' = 在用 route.provider 的默认端点；'panel' = 面板自填的其它端点
  let baseUrl = '';
  let endpointKind = 'provider';
  if (panelFirst) {
    if (cfgBaseRaw) {
      if (!cfgBase) throw new Error(`面板 Base URL 不合法（只接受 https，本机回环可 http）：${cfgBaseRaw}`);
      baseUrl = cfgBase;
      endpointKind = (defBase && cfgBase === defBase) ? 'provider' : 'panel';
    } else if (defBase) {
      baseUrl = defBase;
    } else {
      throw new Error(`不知道 provider「${routeProvider || '(未知)'}」的 API 地址，请在面板填 Base URL`);
    }
  } else if (defBase) {
    baseUrl = defBase;
  } else if (cfgBaseRaw) {
    if (!cfgBase) throw new Error(`面板 Base URL 不合法：${cfgBaseRaw}`);
    baseUrl = cfgBase;
    endpointKind = 'panel';
  } else {
    throw new Error(`不知道 provider「${routeProvider || '(未知)'}」的 API 地址，请在面板填 Base URL`);
  }
  const useProvider = endpointKind === 'provider' && !!routeProvider;
  const providerHint = useProvider ? routeProvider : hostProviderHint(baseUrl);

  // Key：① 用面板自填的其它端点 → 只认面板 apiKey（绝不把 route.provider 的宿主 Key 发过去）
  //      ② 用 provider 默认端点 → 宿主 credentials → .credentials.yaml refs → 面板 apiKey
  const cfgKey = String(cfg.apiKey || '').trim();
  let hostKey = '';
  let hostFrom = '';
  if (endpointKind === 'panel') {
    if (!cfgKey) throw new Error('用面板自填的 Base URL 时必须同时在面板填 API Key（不会把当前会话 provider 的宿主凭据发往别的地址）');
  } else {
    const cands = keyRefsOf(routeProvider);
    const cred = (() => { try { return ctx?.kernel?.get?.('credentials'); } catch { return undefined; } })();
    if (cred && typeof cred.resolve === 'function') {
      for (const ref of cands) {
        try {
          const r = await cred.resolve(ref);
          if (r && r.value) { hostKey = String(r.value); hostFrom = `credentials:${ref}${r.source ? '@' + r.source : ''}`; break; }
        } catch { /* 换下一个 */ }
      }
    }
    if (!hostKey) {
      const refs = hostCredRefs();
      for (const ref of cands) if (refs[ref]) { hostKey = refs[ref]; hostFrom = `credentials.yaml:${ref}`; break; }
    }
  }
  const apiKey = endpointKind === 'panel' ? cfgKey : (panelFirst ? (cfgKey || hostKey) : (hostKey || cfgKey));
  const keyFrom = apiKey === cfgKey ? '面板设置' : hostFrom;
  if (!apiKey) throw new Error(`没有 API Key（provider=${routeProvider || '未知'}）；请留空读宿主凭据或在面板填 apiKey`);

  const n = Math.max(1, Math.min(3, Math.floor(Number(count) || 3)));
  const promptTmpl = String(cfg.systemPrompt || '').trim() || DEFAULT_SYSTEM_PROMPT;
  const sys = promptTmpl.replace(/\{\{?\s*count\s*\}?\}/gi, String(n));
  const user = `她刚刚说：\n"""\n${String(text).slice(0, 2000)}\n"""\n请输出 JSON。`;

  const body = {
    model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    stream: false,
    temperature: 0.9,
  };
  const mt = Number(cfg.maxTokens ?? 0) || 0;
  if (mt > 0) body.max_tokens = Math.floor(mt);
  // 关思考参数：只有「用 provider 默认端点」才按 route.provider 自动选；自填端点按 host 猜
  if (providerHint) Object.assign(body, thinkingOffFor(providerHint));
  const tj = String(cfg.thinkingJson || '').trim();
  if (tj) {
    try {
      const o = JSON.parse(tj);
      if (o && typeof o === 'object' && !Array.isArray(o)) Object.assign(body, o);
    } catch { /* 填坏了就忽略，用自动参数 */ }
  }

  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  // x-opencode-session 只在真正走 opencode 默认端点时带（不往别人的 endpoint 夹带）
  if (useProvider && isOpencodeFamily(routeProvider)) {
    headers['x-opencode-session'] = String(ctx?.turnId || ctx?.sessionKey || '') || randomUUID();
  }
  const started = Date.now();
  let res, raw = '';
  try {
    const tSig = AbortSignal.timeout(Math.max(200, timeoutMs));
    const reqSig = (ctx?.signal && typeof AbortSignal.any === 'function')
      ? AbortSignal.any([tSig, ctx.signal])
      : tSig;
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify(body),
      signal: reqSig,
      redirect: 'error',
    });
    raw = await res.text();
  } catch (e) {
    throw new Error(`请求失败（${baseUrl}, ${Date.now() - started}ms）：${e instanceof Error ? e.message : String(e)}`);
  }
  const ms = Date.now() - started;
  if (!res.ok) throw new Error(`上游 HTTP ${res.status}（${routeProvider}/${model}, ${ms}ms）：${raw.slice(0, 400)}`);
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error(`上游返回不是 JSON：${raw.slice(0, 200)}`); }
  const contentText = pickText(json);
  if (!contentText) throw new Error(`模型没给正文（可能被截断/拒答）：${raw.slice(0, 200)}`);
  const options = parseOptions(contentText, n);
  return { options, ms, model, provider: routeProvider, keyFrom, baseUrl };
}

// ── 与 whale-emotion-buttons 同款：协议标记/已有键盘一律不接管 ─────────────────
const DIRECTIVE_TAGS = ['MEDIA', 'RECALL', 'rf', '语音合成', '语音', '图片', '引用', '群聊的聊天记录'];
const DIRECTIVE_RE = new RegExp('\\[(?:' + DIRECTIVE_TAGS.join('|') + ')[^\\]]*\\]', 'i');
function hasDirectives(text) { return DIRECTIVE_RE.test(String(text ?? '')); }
function hasKeyboardMarkup(ctx) {
  if (ctx?.kind === 'card') return true;
  const raw = JSON.stringify(ctx?.segments ?? []);
  return raw.includes('"keyboard"') || raw.includes('inline_keyboard');
}

/**
 * 通过官方单聊接口发「正文 + 原版情绪按钮键盘 + suggest_prompt」。
 *  · 被动(带 msg_id)失败 → 摘掉 msg_id 转主动再试；
 *  · Markdown(msg_type:2)失败 → 换纯文本(msg_type:0，官方同样支持 suggest_prompt)再试；
 *  · 每次重试都用新的 msg_seq；整段受 budgetEnd 限制（返回 false 时调用方照常发原文）。
 */
async function postWithChoices(ctx, cfg, peerId, msgId, text, suggestions, budgetEnd, keyboard) {
  const url = '/v2/users/' + encodeURIComponent(peerId) + '/messages';
  const attempts = [];
  if (msgId) attempts.push({ kind: 'md+passive', type: 2, anchor: true });
  attempts.push({ kind: 'md+active', type: 2, anchor: false });
  if (msgId) attempts.push({ kind: 'text+passive', type: 0, anchor: true });
  attempts.push({ kind: 'text+active', type: 0, anchor: false });
  let lastErr = '';
  for (const at of attempts) {
    const left = budgetEnd - Date.now();
    if (left < 200) { lastErr = '钩子预算不足，未发气泡'; break; }
    const seq = nextMsgSeq();
    const body = at.type === 2
      ? { msg_type: 2, markdown: { content: text }, ...(keyboard ? { keyboard } : {}), suggest_prompt: suggestions }
      : { msg_type: 0, content: text, suggest_prompt: suggestions };
    if (at.anchor && msgId) { body.msg_id = msgId; body.msg_seq = seq; }
    let r;
    try {
      r = await withTimeout(ctx.apiCall('POST', url, body), left);
    } catch (e) {
      lastErr = `抛出异常 ${e instanceof Error ? e.message : String(e)}`;
      break;
    }
    if (r && r.__timeout) { lastErr = `apiCall 超出预算(${left}ms)`; break; }
    if (r && typeof r === 'object' && r.ok === false) {
      const code = String(r?.err?.code ?? '?');
      const human = String(r?.err?.human ?? '').slice(0, 80);
      lastErr = `ok=false code=${code} ${human}`.trim();
      diag(ctx, cfg, `[galgame] 发送尝试 ${at.kind} 失败: ${lastErr}`);
      // 超时/网络错误结果不确定（可能已发出去），不再重试以免重复
      if (code === 'TIMEOUT' || code === 'NETWORK_ERROR') break;
      continue;
    }
    diag(ctx, cfg, `[galgame] 已发带气泡消息(${at.kind}, seq=${seq}) → ${suggestions.map((s) => s.text).join(' / ')}`);
    return { ok: true, kind: at.kind };
  }
  return { ok: false, reason: lastErr };
}

/** 生成 count 个选项（只调 LLM，不发 QQ 消息；默认提示词是 galgame 风格，可在设置里改） */
async function prepareChoices(ctx, text, cfg, budgetEnd, count) {
  const route = resolveCurrentRoute(ctx);
  if (!route.model && !cfg.model) {
    diag(ctx, cfg, `[galgame] 取不到当前模型(route=${JSON.stringify(route)}) 且面板没填模型`);
    return null;
  }
  const t0 = Date.now();
  const llmTimeout = Math.min(Number(cfg.timeoutMs) || 5000, Math.max(300, budgetEnd - Date.now() - 300));
  let gen;
  try {
    gen = await generateOptions(ctx, text, cfg, route, llmTimeout, count);
  } catch (e) {
    diag(ctx, cfg, `[galgame] 生成选项失败: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (Date.now() > budgetEnd - 200) {
    diag(ctx, cfg, `[galgame] LLM 已耗时 ${Date.now() - t0}ms，逼近钩子预算，放弃发气泡`);
    return null;
  }
  const suggestions = gen.options.map((t) => ({ text: Array.from(String(t)).slice(0, 20).join('') }));
  diag(ctx, cfg, `[galgame] 选项已生成 | ${gen.provider || '?'}/${gen.model} → ${gen.options.join(' / ')} | ${gen.ms}ms | key=${gen.keyFrom} | base=${gen.baseUrl}`);
  return { gen, suggestions };
}

/**
 * 抽出正文里的 [建议]选项[/建议] 标记：一个标记 = 一个选项，最多取 3 个。
 * 返回 { found: 是否出现过完整标记, options: 1~3 个选项（已清理/截断）, cleaned: 剥掉标记后的正文 }。
 */
function extractSuggestionMarkers(text) {
  const options = [];
  let found = false;
  const rest = String(text ?? '').replace(/\[建议\]([\s\S]*?)\[\/建议\]/g, (_m, body) => {
    found = true;
    if (options.length < 3) {
      const t = cleanOption(body);
      if (t && !options.includes(t)) options.push(t);
    }
    return '';
  });
  const cleaned = rest.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { found, options, cleaned };
}

/** 校验本扩展在「当前实例（ctx.dataRoot）」是否仍处于已装载状态（防多实例串号 / 停用后残留） */
function isLoadedInCurrentInstance(ctx) {
  try {
    const ob = globalThis[Symbol.for('im-qqbot.outbound')];
    const list = typeof ob?.list === 'function' ? ob.list() : null;
    if (!Array.isArray(list) || list.length === 0) return true;
    const drNorm = normPath(ctx?.dataRoot);
    const sameName = list.filter((e) => e && (e.name === name || e.name === EXT_ID));
    if (sameName.length === 0) return false;
    if (!drNorm) return true;
    const sep = process.platform === 'win32' ? '\\' : '/';
    const prefix = drNorm.endsWith(sep) ? drNorm : drNorm + sep;
    const hasPathInfo = sameName.some((e) => typeof e.path === 'string' && e.path);
    if (!hasPathInfo) return true;
    return sameName.some((e) => normPath(e.path).startsWith(prefix));
  } catch {
    return true;
  }
}

/** 统一解析选项（标记优先，未出现标记且开启 API 时才调 LLM） */
async function resolveChoices(ctx, rawText, cfg, budgetEnd) {
  let text = rawText;
  let suggestions = null;
  let markerFound = false;
  if (cfg.textMarkerEnabled) {
    const ex = extractSuggestionMarkers(rawText);
    if (ex.found) {
      markerFound = true;
      text = ex.cleaned || '…';
      if (ex.options.length) {
        suggestions = ex.options.slice(0, 3).map((t) => ({ text: Array.from(String(t)).slice(0, 20).join('') }));
        diag(ctx, cfg, `[galgame] 正文 [建议] 标记取到 ${suggestions.length} 个选项 → ${suggestions.map((s) => s.text).join(' / ')}（优先标记，不调 API）`);
      } else {
        diag(ctx, cfg, '[galgame] 正文有 [建议] 标记但选项为空，已剥掉标记且不走 API');
      }
    }
  }
  if (!suggestions && !markerFound && cfg.apiGenerateEnabled) {
    const prepared = await prepareChoices(ctx, text, cfg, budgetEnd, cfg.apiOptionCount);
    if (prepared) suggestions = prepared.suggestions;
  }
  return { text, suggestions, markerFound };
}

/** 计算本次出站预算截止时间（优先尊重 v2 宿主传入的 ctx.deadlineMs） */
function computeBudgetEnd(ctx) {
  const fallback = Date.now() + Math.max(1500, hookTimeoutMs() - 1500);
  if (typeof ctx?.deadlineMs === 'number' && Number.isFinite(ctx.deadlineMs)) {
    return Math.min(ctx.deadlineMs - 500, fallback);
  }
  return fallback;
}

/**
 * ★ 与旧版 whale-emotion-buttons 的协作钩子（兼容旧插件 < 1.15.9 及混装旧版情绪按钮场景）。
 *
 * 新版插件 + 新版情绪按钮均走一等公民装饰槽位（ctx.setSuggestPrompt / ctx.setKeyboard），
 * 不会再调用本钩子；若用户仍在使用旧版插件或旧版情绪按钮，本钩子会自动接管同发：
 *   beforeSend({ ctx, text, buildKeyboard }) 返回：
 *     true       = 已自己把这条（带原版键盘 + suggest_prompt）发出去，原版不用再发；
 *     string     = 用这段改后的正文继续（如剥掉 [建议] 标记后的正文）；
 *     undefined  = 不改，原版照常走。
 */
async function decorateBeforeSend(args) {
  const ctx = args?.ctx;
  const rawText = String(args?.text ?? '');
  const buildKeyboard = args?.buildKeyboard;
  try {
    const cfg = readSettings(ctx);
    if (!cfg.enabled) return undefined;
    if (!isLoadedInCurrentInstance(ctx)) return undefined;
    if (!rawText.trim()) return undefined;
    if (ctx?.signal?.aborted || ctx?.silenced) return undefined;

    const scope = String(ctx?.target?.scope ?? '');
    // 群聊不发气泡，但若 AI 误写了 [建议]…[/建议]，开启标记模式时帮忙剥掉防穿帮
    if (scope !== 'c2c') {
      if (cfg.textMarkerEnabled) {
        const ex = extractSuggestionMarkers(rawText);
        if (ex.found) return ex.cleaned || '…';
      }
      return undefined;
    }

    if (Array.from(rawText).length > MAX_TEXT_CHARS || hasKeyboardMarkup(ctx) || hasDirectives(rawText)) {
      if (cfg.textMarkerEnabled) {
        const ex = extractSuggestionMarkers(rawText);
        if (ex.found && ex.cleaned) return ex.cleaned;
      }
      return undefined;
    }

    const budgetEnd = computeBudgetEnd(ctx);
    // 混装场景：新版插件 + 新版自动建议（order=-10 已算好并挂到 ctx.decorations.suggestPrompt）+ 旧版情绪按钮
    // 直接复用已算好的 suggestPrompt，避免重复调一次 API
    const preMounted = Array.isArray(ctx?.decorations?.suggestPrompt) && ctx.decorations.suggestPrompt.length > 0
      ? ctx.decorations.suggestPrompt
      : null;
    const { text, suggestions } = preMounted
      ? { text: rawText, suggestions: preMounted }
      : await resolveChoices(ctx, rawText, cfg, budgetEnd);
    const nextText = text !== rawText ? text : undefined;
    if (!suggestions || !suggestions.length) return nextText;
    if (ctx?.signal?.aborted) return nextText;

    const peerId = String(ctx?.target?.targetId ?? ctx?.target?.peerId ?? '');
    const msgId = String(ctx?.target?.msgId ?? '');
    if (!peerId || typeof ctx?.apiCall !== 'function') return nextText;

    const keyboard = typeof buildKeyboard === 'function' ? buildKeyboard(text) : null;
    const sent = await postWithChoices(ctx, cfg, peerId, msgId, text, suggestions, budgetEnd, keyboard);
    if (sent.ok) {
      diag(ctx, cfg, `[galgame] 气泡已随原版情绪按钮卡片同发（${sent.kind}），选项=${suggestions.map((s) => s.text).join(' / ')}`);
      return true;
    }
    diag(ctx, cfg, `[galgame] 气泡挂载失败（${sent.reason}），回落原版按钮卡片（保留情绪按钮，无气泡）；选项=${suggestions.map((s) => s.text).join(' / ')}`);
    return nextText;
  } catch (e) {
    diag(ctx, null, `[galgame] decorator 异常已忽略: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

const DECORATOR_KEY = Symbol.for('im-qqbot.card-decorators');
const decoratorEntry = { name, beforeSend: decorateBeforeSend };

/** 把自己的 beforeSend 注册进全局装饰器表（同名替换旧版本，热重载不重复） */
function registerDecorator() {
  try {
    let arr = globalThis[DECORATOR_KEY];
    if (!Array.isArray(arr)) { arr = []; globalThis[DECORATOR_KEY] = arr; }
    const i = arr.findIndex((x) => x && x.name === name);
    if (i >= 0) arr[i] = decoratorEntry; else arr.push(decoratorEntry);
  } catch { /* ignore */ }
}
registerDecorator();

/** 热重载/停用时按精确引用摘掉自己的全局装饰器（不误删新重载的版本） */
export function dispose() {
  try {
    const arr = globalThis[DECORATOR_KEY];
    if (!Array.isArray(arr)) return;
    const i = arr.indexOf(decoratorEntry);
    if (i >= 0) arr.splice(i, 1);
  } catch { /* ignore */ }
}

/**
 * 出站中间件（双模自适应）：
 *   ① 新版插件（typeof ctx.setSuggestPrompt === 'function'）：
 *      · 群聊/静默/带指令正文：开启标记模式时剥掉 [建议] 标记防穿帮，直接 next()；
 *      · 私聊正常正文：解析标记或调 API → ctx.rewrite(干净正文) + ctx.setSuggestPrompt(suggestions) → return next()；
 *        不 annihilate，不抢发，由宿主 sendDecorated 与其他出站扩展（如情绪按钮）自动合发。
 *   ② 旧版插件（无 ctx.setSuggestPrompt）：
 *      · 装了情绪按钮且其已接管 annihilate → 走上方 decorateBeforeSend；
 *      · 未装情绪按钮 → 自己在 send 阶段剥标记并经 postWithChoices 发带气泡私聊消息 + annihilate。
 */
export default async function onOutbound(ctx, next) {
  const safeNext = typeof next === 'function' ? next : () => undefined;
  try {
    if (ctx?.phase !== 'send') return safeNext();
    if (ctx?.source !== 'assistant/message') return safeNext();
    const rawText = String(ctx?.text ?? '');
    if (!rawText.trim()) return safeNext();

    const cfg = readSettings(ctx);
    if (!cfg.enabled) return safeNext();

    const scope = String(ctx?.target?.scope ?? '');
    // 群聊或静默回合：只做标记清理防穿帮，不发气泡也不调 API
    if (scope !== 'c2c' || ctx?.silenced === true) {
      if (cfg.textMarkerEnabled) {
        const ex = extractSuggestionMarkers(rawText);
        if (ex.found && typeof ctx.rewrite === 'function') ctx.rewrite(ex.cleaned || '…');
      }
      return safeNext();
    }

    const hasV2Slot = typeof ctx?.setSuggestPrompt === 'function';

    // 带媒体/TTS/引用/已有键盘（仅旧路径避让）/超长正文：不抢发，但若混入了 [建议] 标记则先剥掉再放行
    if (Array.from(rawText).length > MAX_TEXT_CHARS || (!hasV2Slot && hasKeyboardMarkup(ctx)) || hasDirectives(rawText)) {
      if (cfg.textMarkerEnabled) {
        const ex = extractSuggestionMarkers(rawText);
        if (ex.found && ex.cleaned && typeof ctx.rewrite === 'function') ctx.rewrite(ex.cleaned);
      }
      return safeNext();
    }

    const budgetEnd = computeBudgetEnd(ctx);
    const { text, suggestions } = await resolveChoices(ctx, rawText, cfg, budgetEnd);
    const cleanedChanged = text !== rawText;
    if (ctx?.signal?.aborted) return safeNext();

    // ── ① 新版插件路径：挂载一等公民装饰槽位，放行给下游扩展与宿主统一合发 ──
    if (hasV2Slot) {
      if (cleanedChanged && typeof ctx.rewrite === 'function') ctx.rewrite(text);
      if (suggestions && suggestions.length) {
        ctx.setSuggestPrompt(suggestions);
        diag(ctx, cfg, `[galgame] v2 装饰槽位已挂载 suggest_prompt，选项=${suggestions.map((s) => s.text).join(' / ')}`);
      }
      return safeNext();
    }

    // ── ② 旧版插件独立兜底路径：直接发带气泡消息并 annihilate ──
    if (!suggestions || !suggestions.length) {
      if (cleanedChanged && typeof ctx.rewrite === 'function') ctx.rewrite(text);
      return safeNext();
    }

    const peerId = String(ctx?.target?.targetId ?? ctx?.target?.peerId ?? '');
    const msgId = String(ctx?.target?.msgId ?? '');
    if (!peerId || typeof ctx?.apiCall !== 'function') {
      if (cleanedChanged && typeof ctx.rewrite === 'function') ctx.rewrite(text);
      return safeNext();
    }

    const sent = await postWithChoices(ctx, cfg, peerId, msgId, text, suggestions, budgetEnd, null);
    if (sent.ok) {
      const killed = typeof ctx.annihilate === 'function'
        ? ctx.annihilate('已改为带自动建议气泡的私聊消息（独立模式）')
        : false;
      if (killed) {
        diag(ctx, cfg, `[galgame] 独立模式已发带气泡消息(${sent.kind})，选项=${suggestions.map((s) => s.text).join(' / ')}`);
        return;
      }
      diag(ctx, cfg, '[galgame] 独立模式气泡已发但 annihilate 被拒，跳过 next 以免重复');
      return;
    }
    diag(ctx, cfg, `[galgame] 独立模式发气泡失败（${sent.reason}），回落普通正文`);
    if (cleanedChanged && typeof ctx.rewrite === 'function') ctx.rewrite(text);
    return safeNext();
  } catch (e) {
    diag(ctx, null, `[galgame] onOutbound 异常已忽略: ${e instanceof Error ? e.message : String(e)}`);
    return safeNext();
  }
}

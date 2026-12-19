/**
 * auto_suggest_guide.mjs —— 「自动建议气泡」的占位说明工具（教 AI 写扩展）
 *
 * 这个工具不产生任何副作用：不调 HTTP、不发消息、不读写配置。
 *   · 它的 tool description 本身就是给 AI 看的用法提示：正文标记怎么写；
 *   · AI 调用它以后，返回更详细的原理介绍（尤其是「怎么写出站扩展 / 扩展包」）。
 *
 * 配套：同包 outbound/whale-choice-suggest.mjs（出站主体，挂在 whale-emotion-buttons 的
 * sendButtonCard 的 beforeSend 装饰器钩子上）、qqbot-pack.json、README.md。
 */

const GUIDE = [
  '【自动建议气泡 · 原理与扩展写法（教 AI 写扩展）】',
  '',
  '════ 一、这个气泡到底是什么 ════',
  '· QQ 官方「单聊消息」接口（POST /v2/users/{user_openid}/messages）支持请求体字段',
  '  suggest_prompt: [{ "text": "选项文字" }, …]',
  '  —— 只对「文本(msg_type=0)」和「Markdown(msg_type=2)」消息有效；一个消息最多 3 条、',
  '  每条最多 20 个汉字、不能为空、不能重复。QQ 客户端会把这 3 条画成可点的气泡，',
  '  点一下 = 直接把这段 text 当作用户发的消息发出去。群聊消息接口没有这个字段，只能在私聊(c2c)用。',
  '',
  '════ 二、本包怎么让你挂气泡（正文标记，默认开）════',
  '在回复正文里写（半角方括号，必须成对闭合）：',
  '  主人早上好呀～[建议]摸摸头[/建议][建议]喂白饭[/建议]',
  '· 一个 [建议]选项[/建议] = 一个选项，一个正文最多取前 3 个（多出来的被忽略但标记也会被剥掉）。',
  '· 标记会被从正文里剥掉，最终只发「主人早上好呀～」+ 三个按钮 + 三条自动建议。',
  '· 选项会 trim、去引号/编号、按 Unicode 码点截到 20 字以内；空选项丢弃。',
  '· 标记优先：只要正文里出现过完整 [建议]…[/建议]（哪怕内容为空），就不会再调 API 生成。',
  '· 只在私聊(c2c)发气泡；群聊里若误写了 [建议]…[/建议]，开启标记模式时也会自动剥掉防穿帮。',
  '· 如果开启 API 自动生成而正文没写标记：由当前会话模型独立调一次 chat/completions 生成 1~3 个选项（默认关）。',
  '',
  '════ 三、要写一个「出站扩展」需要知道的契约 ════',
  '1) 文件放哪：{dataRoot}/.qqbot-extensions/outbound/*.mjs（散装），',
  '   或 {dataRoot}/extension-packs/<包>/outbound/*.mjs（扩展包；还需 qqbot-pack.json）。',
  '   改完发 /tools-reload 热重载。',
  '2) 导出：export default async function onOutbound(ctx, next) { ... }（也认 export const onOutbound）。',
  '   加载顺序：内置 .qqbot-extensions/outbound 按文件名 a→z 先加载，然后才是各扩展包（按包目录名排序）。',
  '3) ctx 上有什么（出站扩展）：',
  '   · ctx.text          本条正文（字符串；要改请用 ctx.rewrite(新文本)，它会把 ctx.text 同步更新）',
  '   · ctx.phase         "send"（正文发送前）或 "turnEnd"（回合真正结束，用来配图/收尾）',
  '   · ctx.source        产生本条的事件，如 "assistant/message"（机器人回复正文）',
  '   · ctx.kind          "text" | "markdown" | "media" | "card" | "forward" | "other"',
  '   · ctx.target        { scope: "c2c"|"group", targetId, peerId, msgId?, eventId? }',
  '                       （兼容旧版插件请写 ctx.target?.targetId ?? ctx.target?.peerId）',
  '   · ctx.setSuggestPrompt(items) / ctx.setKeyboard(kb)  【新版出站 v2 一等公民装饰槽位】',
  '                       挂载气泡或键盘后直接 return next()，宿主会在最终正文块统一合发，无需 annihilate',
  '   · ctx.getConfig(defaults?) / ctx.sessionModel / ctx.signal / ctx.deadlineMs / ctx.silenced',
  '                       【新版出站 v2】直接读面板配置、当前会话模型快照、超时中止信号与静默守卫',
  '   · export const order = -10 / export function dispose()  【新版出站 v2】声明执行顺序与热重载清理',
  '   · ctx.sender        宿主 bot 发送器（sendDecorated / sendMarkdownWithKeyboard / sendMedia / openStream）',
  '   · ctx.apiCall       (method, path, body) → { ok:true, data } | { ok:false, err:{code,human} }',
  '   · ctx.dataRoot / ctx.kernel / ctx.logger / ctx.background(fn) / ctx.send(text) / ctx.sendMedia({path,kind})',
  '4) 动作：',
  '   · ctx.rewrite(text)   改写正文（同 phase 内后续扩展看到新文本；turnEnd 里 rewrite 后的文本会被宿主按正常管道发出）',
  '   · ctx.transform(fn)   登记同步文本变换 —— ⚠️ fn 必须同步！写成 async 会被当成 Promise 导致整条消息变空',
  '   · ctx.annihilate(reason)  消灭本条正文 → 终止整条出站链（之后不要再调 next()；否则日志会告警）',
  '   · next()              交给下一个出站扩展（必须 await/return；不调 next 且不 annihilate 会被引擎替放行并 warn）',
  '   · ctx.background(fn)  丢后台跑的重活（合成语音/选图/调平台 API），不阻塞正文',
  '',
  '════ 四、最小出站扩展示例 ════',
  '```js',
  '// {dataRoot}/.qqbot-extensions/outbound/my-ext.mjs',
  'export const name = "my-ext";',
  'export default async function onOutbound(ctx, next) {',
  '  if (ctx.phase !== "send" || ctx.kind !== "text") return next();',
  '  const t = String(ctx.text || "");',
  '  if (!t.includes("[害羞]")) return next();',
  '  ctx.rewrite(t.replace(/\\[害羞\\]/g, "（脸红）")); // 改完继续放行',
  '  return next();',
  '}',
  '```',
  '',
  '════ 五、本包（whale-choice-suggest）实际怎么做的（双模自适应）════',
  '· 新版插件（支持 ctx.setSuggestPrompt）：',
  '    导出 export const order = -10 先于情绪按钮运行 → 剥掉 [建议] 标记并 ctx.rewrite(干净正文) →',
  '    调 ctx.setSuggestPrompt(suggestions) 后 return next()，不 annihilate 也不抢发；',
  '    下游情绪按钮（ctx.setKeyboard）和其它出站扩展照常执行，最后由宿主 sendDecorated 合发成同一条消息。',
  '· 旧版插件兼容（无 ctx.setSuggestPrompt）：',
  '    自动回退到全局协作表 globalThis[Symbol.for("im-qqbot.card-decorators")]（与情绪按钮同发）',
  '    及独立兜底发气泡路径（postWithChoices + annihilate），旧插件用户无需升级即可使用。',
  '· 选项解析：① 仅 scope==="c2c" 挂气泡（群聊仅剥误写标记）；② 优先正文 [建议]…[/建议] 标记；',
  '  ③ 无标记且开启 API 生成时读 ctx.sessionModel（旧版回退 __qqbotManagers），自动关思考生成 1~3 个选项。',
  '',
  '════ 六、扩展设置页（qqbotSettingsPage）写法 ════',
  '在扩展文件顶层：export const qqbotSettingsPage = { title, desc, schema: [ { key, type, label, default, hint, options?, secret? } ] };',
  '· ⚠️ 必须是纯字面量对象，不要在里面引用外部 const 变量！宿主面板用 new Function 静态求值，引用外部变量会失败并退回 import()。',
  '· type 支持：bool / number / string（secret:true → 密码框）/ select（options 数组或 {value,label}）/ list（多行文本 → string[]）。',
  '· 面板按「扩展文件名(不含.mjs)」存 JSON：{dataRoot}/.qqbot-extensions/.state/ext-config/<文件名>.json。',
  '  出站 ctx 里没有 getConfig，直接 join(ctx.dataRoot, ".qqbot-extensions", ".state", "ext-config", "whale-choice-suggest.json") 读。',
  '· 注意：面板的 secret 字段只是输入框遮蔽，ext-config 里是明文，设置接口会原样回显 —— hint 里提醒用户优先留空读宿主凭据。',
  '',
  '════ 七、踩过的坑（务必避开）════',
  '· 出站按文件名/目录顺序串行；内置扩展永远先于扩展包。要让后加载的扩展影响先加载的，得用共享的 globalThis 符号做协作钩子。',
  '· ctx.transform 必须同步返回（async 会把消息变空，issue #62）。',
  '· 带 [MEDIA:…]/[语音合成]/[rf:…]/[图片]/[引用] 等协议的正文千万不能抢去自己发（会绕开媒体/TTS/引用解析，标记原样泄露）；',
  '  像 whale-emotion-buttons 那样先 hasDirectives(text) → 放行。',
  '· 宿主对整条出站链有硬超时（默认 8000ms，可读环境变量 QQBOT_EXT_HOOK_TIMEOUT_MS）；',
  '  超时宿主会按原文发出去，你的异步扩展之后若再发一次 = 双发。时间预算要留 1.5s 余量。',
  '· webTurnSilent 的回合：send 阶段整条被跳过，但 turnEnd 钩子照常跑；不要在 turnEnd 里无脑调 API 发消息，否则 Web 私密对话会漏到 QQ。',
  '· QQ 普通被动回复 msg_id 有效期 5 分钟 / 私聊最多 4 次（event_id 为 60 分钟；管理员群最多 50 次）；msg_id+msg_seq 相同会去重失败。',
  '  重试多发一定要用递增的新 msg_seq；超时/网络错结果不确定时不要重试发送。',
  '· 改完记得 /tools-reload；写过全局注册的务必同时导出 dispose() 清理自己，并在回调里按 ctx.dataRoot 校验当前实例是否仍启用。',
  '',
  '—— 想自己写新扩展？照「四、最小示例」起手，把设置页和 hasDirectives/超时预算抄过去就行。',
].join('\n');

export default {
  name: 'auto_suggest_guide',
  description:
    '自动建议气泡（QQ suggest_prompt）的用法提示牌 + 教 AI 写扩展的占位工具（无副作用）。' +
    '要主动给回复挂「自动建议气泡」：在私聊(c2c)回复的正文里写 [建议]选项[/建议] —— 一个标记 = 一个气泡（点一下=对方直接发出这句），' +
    '最多 3 个、每个 ≤20 个汉字，标记会从正文里剥掉不外显、选项文字不要带引号编号。' +
    '例：主人辛苦啦～[建议]摸摸头[/建议][建议]喂白饭[/建议]。仅私聊生效；有标记时优先用标记、不调 API 生成。' +
    '调用本工具本身不改变任何东西，只返回更详细的原理介绍（含出站扩展/扩展包写法、ctx 契约、踩坑与设置页写法）。',
  inputSchema: {
    topic: { type: 'string', description: '可选：all（默认）/ marker（只看正文标记用法）/ extension（只看怎么写这类出站扩展/扩展包）' },
  },
  run: async (args) => {
    const topic = String(args?.topic || 'all').toLowerCase();
    if (topic === 'marker') {
      const lines = GUIDE.split('\n');
      const a = lines.findIndex((l) => l.startsWith('════ 一、'));
      const b = lines.findIndex((l) => l.startsWith('════ 三、'));
      return { ok: true, msg: lines.slice(a, b).join('\n') };
    }
    if (topic === 'extension') {
      const lines = GUIDE.split('\n');
      const a = lines.findIndex((l) => l.startsWith('════ 三、'));
      return { ok: true, msg: lines.slice(a).join('\n') };
    }
    return { ok: true, msg: GUIDE };
  },
};

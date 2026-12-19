# 自动建议气泡 · 选项分支（whale-choice-suggest）

私聊(c2c)专属：给机器人的消息挂上 QQ 的「自动建议」`suggest_prompt` 气泡（点一下＝直接以对方身份发出这句）。

**新旧插件双模自适应**（`minPluginVersion: 1.13.43`）：
- **新版插件（支持出站装饰槽位）**：通过 `order = -10` + `ctx.setSuggestPrompt()` 挂载气泡并放行，不劫持主链，可与「戳一戳？」情绪按钮、TTS、表情包等任意出站扩展和平共存；自动复用 `ctx.getConfig()`、`ctx.sessionModel` 与 `ctx.signal`。
- **旧版插件**：自动回退到协作钩子（`card-decorators`）与独立兜底路径，老用户无需升级插件即可直接使用。

两种来源，二选一：

- ① 正文标记（**默认开**，优先级最高）：在正文里写 `[建议]选项[/建议]`
- ② API 自动生成（**默认关**）：用当前会话模型的 OpenAI 兼容接口生成 1~3 个选项，提示词可改

以及与**原版情绪按钮**（`whale-emotion-buttons.mjs`，私聊+群聊的按钮卡片）共存：同一条消息＝原版那排情绪按钮 + 三条自动建议气泡。

---

## 一、正文标记用法

```
主人早上好～[建议]摸摸头[/建议] [建议]喂白饭[/建议]
```

- 一个 `[建议]选项[/建议]` = 一个选项；一条正文最多取前 **3** 个（多出来的被忽略、标记同样会剥掉）。
- 必须是半角方括号、成对闭合；写成 `[建议]…[建议]` 不认。
- 选项会被 trim、去掉外层引号/序号、按 Unicode 截到 **20 个汉字**以内；空选项丢弃。
- 标记会**从正文里剥掉**不显示；剩下的正文照常发。
- **只在私聊发气泡**；群聊里若 AI 误写了 `[建议]…[/建议]`，开启标记模式时也会自动剥掉防穿帮，群聊原版按钮照旧。
- **优先级**：只要正文里出现过完整 `[建议]…[/建议]`（哪怕内容为空），就**不调 API**；仅当没有标记且 API 生成开着时才调 API。

## 二、API 自动生成（可选）

打开「API 自动生成选项」后，正文没写标记时：

1. 取当前会话正在用的模型（`manager.getEffectiveModel('c2c', peerId)` → provider/model）；
2. 按 provider 找默认 Base URL 和宿主凭据里对应的 Key；也可以在面板里手填 API Key / Base URL / 模型（「面板设置优先」）；
3. 独立打一次 OpenAI 兼容 `POST {baseUrl}/chat/completions`，默认带关思考参数（opencode→`reasoning_effort:"none"`、deepseek/GLM/火山→`thinking:{type:"disabled"}`、qwen→`enable_thinking:false`，可在设置里用 JSON 覆盖）；
4. 系统提示词就是你设置页里那份，`{count}` 会替换成选项数量（1/2/3）；
5. 解析模型返回的 JSON `{"options":[…]}`；失败就回落原版按钮卡片（无气泡）。

## 三、设置页字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 启用 | 开 | 总开关 |
| 识别正文 [建议] 标记 | 开 | 正文标记模式 |
| API 自动生成选项 | 关 | 打开才调 API |
| API 生成选项数量 | 3 | 1 / 2 / 3 |
| 系统提示词 | galgame 风格 | 多行，一行一条；`{count}`=数量；模型需只输出 JSON `{"options":[…]}` |
| 取值优先级 | 当前会话优先 | 当前会话优先 / 面板设置优先 |
| API Key / Base URL / 模型 | 空 | 留空按当前会话的 provider 走；填 Base URL 指向别家时必须同时填 Key |
| LLM 超时毫秒 | 5000 | 会被宿主 8 秒出站钩子预算自动夹小 |
| max_tokens | 180 | 0=不传 |
| 关闭思考参数 | 空=自动 | JSON 覆盖，如 `{"reasoning_effort":"none"}` |
| 打诊断日志 | 开 | 写 `{dataRoot}/.qqbot/galgame-choice-diag.log`（>2MB 转 `.1`） |

配置存 `{dataRoot}/.qqbot-extensions/.state/ext-config/whale-choice-suggest.json`。
⚠️ 面板的 API Key 是明文存 json 并回显的 —— 优先留空读宿主凭据。

## 四、与其他出站扩展（如情绪按钮）怎么共存

- **新版插件**：本包在 `order = -10` 处先剥掉 `[建议]` 标记、调用 `ctx.setSuggestPrompt(...)` 后继续 `next()`，情绪按钮（`poke`）在 `order = 0` 处按干净正文计算情绪并调用 `ctx.setKeyboard(...)`，最终由宿主 `sendDecorated` 合并为**同一条消息**发出（自动被动优先降级）。
- **旧版插件**：自动通过全局协作表 `globalThis[Symbol.for('im-qqbot.card-decorators')]` 与情绪按钮同发，或在未装情绪按钮时走独立兜底路径。

## 五、工具 `auto_suggest_guide`

占位说明工具，无副作用。它的介绍里写了正文标记用法；被调用后返回详细原理（含出站扩展 / 扩展包写法、`ctx` 契约、踩坑、设置页写法），专门给 AI 看、教 AI 写扩展。可选 `topic: marker | extension | all`。

## 六、排查

看 `{dataRoot}/.qqbot/galgame-choice-diag.log`，常见行：

- `正文 [建议] 标记取到 N 个选项` → 标记生效
- `选项已生成 | provider/model → ...` → API 生效
- `气泡已随原版情绪按钮卡片同发（md+passive）` → 成功
- `气泡挂载失败（...）` → 看原因（Key / 地址 / 超时 / QQ 返回），此时会回落原版按钮

## 七、文件结构

```
extension-packs/whale-choice-suggest/
  qqbot-pack.json
  README.md
  outbound/whale-choice-suggest.mjs   # 出站：标记解析 / API 生成 / sendButtonCard 装饰器
  tools/auto_suggest_guide.mjs        # 占位说明工具（教 AI 写扩展）
```

> ⚠️ 原来散装在 `.qqbot-extensions/outbound/whale-choice-suggest.mjs` 的旧文件必须删掉（本包已迁移），否则同名冲突 / 重复注册。

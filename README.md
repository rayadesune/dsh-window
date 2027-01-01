# 上下文窗口切换器 · dsh-window

在 DSH 输入框的工具行右侧，为**当前会话**临时切换上下文窗口大小（`contextWindow`）；
新建会话自动恢复 Profile 默认值。

对标 WorkBuddy：模型详情面板中「思考强度」+「上下文窗口」两个配置项并列，会话级临时生效。

## 维护说明

本仓库是 [luyiheng1111/dsh-context-window-picker](https://github.com/luyiheng1111/dsh-context-window-picker)
的**延续维护版**。原作者发布 v0.1.0 后未再维护（MIT 许可），本仓库自 v0.2.0 起接手开发，
v0.4.0 起定名为 `dsh-window`（包名、插件 id、API 前缀、bundle patch 同步变更；
仓库也一并改名为 `dsh-window`），原作者的署名与版权完整保留。

> npm 上的 `dsh-window` 已被别人占用，所以发布名是 **`@rayadesu/dsh-window`**。
> 插件 id / API 前缀仍然是 `dsh-window`，不带 scope。

## 安装

```bash
npm i @rayadesu/dsh-window
```

或者从源码装：

```bash
git clone https://github.com/rayadesune/dsh-window.git
```

然后在 DSH 的 Plugins 页面里用本地目录安装（Install from path / 本地 bundle）指向刚 clone 的目录。
插件没有构建步骤、没有运行时依赖（React 由宿主提供），
默认走 bundle patch 里的 `presets`/`completionRatio` 等默认值，无需任何配置。

> **注意**：如果之前安装过原版 `dsh-context-window-picker`，请先卸载再装本插件。
> 两者是不同的插件 id，同时安装会对 `llm` 服务产生双重包装。

## 交互

1. 输入框工具行里，**模型按钮左边**有一个 **`1M`** 这样的纯文字按钮 —— 不带图标、不带箭头。
2. 点一下**直接展开档位菜单**（和「允许完全访问」那个审批按钮同一套 `Menu` 组件）：
   - 默认（跟随模型）
   - 300K（只列出不超过当前模型默认窗口的档位；目录查询失败时会列出全部档位、
     由服务端的上下限校验兜底；
     选中与默认相同的档位等同于回到「默认」）
   当前档位右侧有勾选标记。
3. 选中后菜单关闭、焦点回到按钮，覆盖立即写入当前会话；
   再发一条消息，`request/context` 事件里的上下文窗口即为新值。
4. 新建会话不携带该选择，自动回到适配器目录里的默认窗口（配置了 `defaultWindow` 时回到该窗口）。

菜单的定位、材质、键盘行走（`↑`/`↓`/`Tab`/`Enter`/`Esc`）、选中后回焦、点击外部关闭
全部由原生 `Menu` 组件负责，插件不重写其中任何一条。

## 为什么不是「改 Profile 配置」

`defaultContextWindow` 是适配器目录（`llm-pi-ai.providers.*.models[].contextWindow` / `llm-deepseek`）
的全局值，改它会影响所有会话。本插件只在宿主内存里按 **sessionId** 记录覆盖值，
不写任何配置文件，也不写会话日志（不污染 session log）。

## 实现要点

### 客户端半：只用官方开放槽位，不碰原生模型弹窗

- **`conversation.input.right`**（`list` / `session` / `replaceRisk: none`）
  注册一个独立控件 —— 就是工具行上的那个窗口按钮。这是本插件唯一的交互入口。
- **`conversation.input.model.label`**（`inline single` / `session` / `replaceRisk: none`）
  严格按官方契约只渲染**非交互**的 `model.name` 文本，
  同时把 owner props 里的 `provider.id` / `model.id` 当作纯数据记录下来，
  供控件向宿主查询当前模型的基准窗口。它不注入控件、不隐藏节点、不抢焦点。
- 菜单直接用原生 `Menu` 组件（`@deepseek-ai/dsh-client-ui-primitives`，平台共享模块）：
  `side="top"`、`align="end"`、`portal`，items 就是「默认 / 300K」两行数据。
  材质、圆角、行高、字号、勾选样式、键盘行走、选中回焦、外部点击关闭全部来自组件本身，
  插件不复制任何一条规则、也不接管焦点。
- 触发器只写一份 5 条规则的小样式表，数值直接取自官方 `ModelSelect` 的 `.trigger`：
  `28px` 高、`13px/20px`、`--dsw-alias-label-secondary`、`--dsw-radius-sm`、
  hover 用 `--dsw-alias-interactive-bg-hover`、focus ring 用 `--dsw-focus-ring-color`，
  再补 `padding:0 8px`（没有图标也没有箭头，左右对称）和
  `margin-right:-6px`（官方兄弟控件收紧间距的写法，把容器 12px 的 gap 收成 6px）。
  不再运行时解析官方 CSS Module 哈希，也就没有 fallback 分支。

因为整条链路都在官方槽位契约内，插件的交互节点从未进入原生模型弹窗，
所以不存在「点击后被官方 `onBlur` 关掉」的问题，也不会因为官方改弹窗内部结构而失效。

### 宿主半

在 `llm` 服务的原型上包装两个公开方法（插件卸载时精确还原）：

- `llm.prepareCall(config, signal, configure)`：通过官方 `configure` 回调收紧 `maxTokens`，
  并在返回的冻结调用对象上把 `context.contextWindow` 换成会话覆盖值。
  这一步保证 `request/context` 事件、token 计量、压缩阈值看到的是同一个窗口。
- `llm.resolveModelInfo(provider, model)`：`compaction-basic` 通过它取窗口，
  所以压缩压力判断同样使用会话覆盖值。
- `Session#requestHeader` 在覆盖生效期间夹紧 `config.maxTokens`，
  避免压缩策略拿旧的 256K 完成预留去比新的小窗口而直接抛错。

客户端与宿主之间走本机回环 JSON 接口（路径固定挂在**根路径**，与宿主注册的
exact 路由一致，页面部署在子路径下也能命中）：
`GET /dsh-window/api/{state,health}`、`POST /dsh-window/api/set`。
请求校验与平台自带的 `isTrustedApiRequest` 对齐：Host 必须是回环地址
（`localhost`/`[::1]`/`127.x.x.x`，不含 `0.0.0.0`/`::`）或 `webRuntime.trustedHosts`
里的精确 `host[:port]`，回环 Host 从远程 socket 进来直接拒绝；
拒绝 `sec-fetch-site: cross-site`；`Origin` 缺失、为 `dsh-app://app` 或与 Host
**全 authority（host:port）同源**。详见 [SECURITY.md](SECURITY.md)。

## 压缩阈值

自动压缩由 `compaction-basic` 按路由到的窗口定价。DSH 0.4.0 的官方规则是
`阈值 = min(窗口 × 0.9, 窗口 − 32768)`（不再扣本次输出预留，headroom 固定 32K）。
这套参数是按 Profile 里的目录窗口（例如 1M）调的，所以只改窗口不改阈值时，
选了 300K 的会话仍会在 1M 的压力点上才压缩 —— 请求早就超窗了。

本插件按档位切换策略：

| 档位 | 压缩阈值 | 规则 |
| --- | --- | --- |
| 默认 | `min(窗口 × 0.9, 窗口 − 32768)` | 官方规则，插件不干预 |
| 300K | **285,354** | 所选窗口减去最小合法余量 21,846 |

DSH 0.4.0 在构造压缩策略时会校验：触发阈值之上剩余的空间（按输出上限折算后）
必须至少能给摘要请求留出 `minSummaryTokens`（默认 16,384）。覆盖会话仍用
`thresholdRatio 1`，但 `headroomTokens` 改为刚好通过校验的最小值
`ceil(minSummaryTokens × 4 / 3)`（默认 16,384 → **21,846**，再小 1 都不行），
因此阈值 = 窗口 − 21,846。默认会话透传官方配置对象，不干预。

阈值略低于整个窗口之所以安全：覆盖只缩小 DSH 的**规划**窗口，适配器真实的
`contextWindow` 仍是目录里的值（这台机器是 1M）。请求实际能装下的空间没有变小，
所以「接近 300K 才压缩」不会超窗，只是把压缩点推到了窗口附近。

实现上，宿主半边在 `compaction` 服务的 `compactIfNeeded` / `compactNow` 外面包一层，
把当前会话绑定到这次调用；`llm.resolveModelInfo` 返回覆盖窗口后，`compaction-basic`
读取策略视图里的 `thresholdRatio` 与 `headroomTokens` 定价（覆盖会话为
`ratio 1` + 最小合法 headroom，其余会话透传官方配置对象），默认会话完全不会被改写。

## 配置（bundle patch 或 profile patch 里可改）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `presets` | `[307200]` | 候选窗口（300K；只显示不超过模型默认值的） |
| `completionRatio` | `0.25` | 单次输出上限 ≤ 窗口 × 该比例 |
| `headroomTokens` | `65536` | 与压缩策略的 headroom 对齐，保证压缩不会因预留不足报错 |
| `minimumWindow` | `131072` | 最小可选窗口；低于它的模型只显示「默认」 |
| `defaultWindow` | `0` | 未手动选档位的会话统一使用的窗口；`0` 为不启用（超过模型自带窗口时等同不启用） |

## 文件

- `index.js` — 宿主插件（llm 拦截、按会话覆盖、回环 API）
- `client.js` — 客户端 UI（工具行按钮 + `Menu` 档位菜单）
- `cordis.patch.yml` — bundle patch，插入宿主插件行
- `locale/{zh,en}.json` — 插件管理器 / 市场展示元数据（控件内文案在 `client.js` 内联字典）
- `test/` — 单测与生命周期测试（`npm test`，零依赖 `node --test`）
- `scripts/compat-gate.mjs` — dsh 兼容性门回归（`npm run compat`）
- `SECURITY.md` / `CHANGELOG.md` / `CONTRIBUTING.md` — 安全模型、变更记录、贡献指南
- `icon.svg` — 插件图标

## 已验证

- 宿主（DSH 0.4.0-rc.2，512,000 基准窗口的模型）：`GET /dsh-window/api/state` 给出
  `默认 → 阈值 460,800`（官方规则）、覆盖 131,072 → 阈值 109,226，
  `compaction.mode` 分别为 `official` / `window`；`POST /api/set` 设值与传 `null`
  清回默认两条路径都验证过。覆盖后下一条请求的 `request/context` 记录新的
  `contextWindow`，`request/header.maxTokens` 同步收紧（由既有单测覆盖）。
- 客户端：`node --check client.js` 通过；菜单走原生 `Menu`，客户端里没有自绘卡片、
  没有焦点/定位/外部点击代码，也没有官方 CSS 哈希解析。
- 测试：`npm test` 28 项全绿（含并发压缩归因、信任围栏、补丁还原等生命周期用例）；
  `npm run compat` 用运行时自带的 `evaluatePluginCompatibility` 验证 `engines.dsh`。
- **待复测**（升级 dsh 运行时后必做）：`compaction-basic` 构造期会把配置解耦成
  冻结副本，本插件的阈值切换依赖引擎在**定价时**逐字段读 `engine.config`。
  DSH 0.4.0-rc.2 下已核对 `/api/state` 返回的阈值（默认 460,800、覆盖 131,072 →
  109,226）；真实会话里触发一次自动压缩、确认 `/dsh-window/api/health` 的
  `diagnostics.policyViewHits` 大于 0 仍待补测。

> 改 profile 的 `cordis.patch.yml`（例如换档位）由 HMR 热加载，连 `index.js`
> 的新代码也会一起重新求值，不需要重启 DSH。`client.js` 仍需刷新窗口。

## 安全说明

宿主半边通过包装 `llm` 服务原型的方法（`prepareCall` / `resolveModelInfo`）、
`Session#requestHeader`，以及 `compaction` 服务的 `compactIfNeeded` / `compactNow`
来施加覆盖——DSH 目前没有官方的「按会话改上下文窗口 / 压缩阈值」接口。
这些包装在插件卸载时精确还原。所有对客户端暴露的接口都是本机回环 JSON：

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/dsh-window/api/state` | GET | 读取当前会话的基准窗口 / 覆盖值 / 候选档位 |
| `/dsh-window/api/set` | POST | 设置或（传 `null`）清除本会话覆盖 |
| `/dsh-window/api/health` | GET | patch 计数与当前配置（诊断用） |

请求会被校验（详见 [SECURITY.md](SECURITY.md)）：Host 必须是回环地址或
`webRuntime.trustedHosts` 中的精确 `host[:port]` 授权域，且不接受远程 socket 伪造的
回环 Host；拒绝 `sec-fetch-site: cross-site`；`Origin` 必须缺失、为 `dsh-app://app`
或与 Host 全 authority 同源。此外这些路由沿用平台 `webServer` 的默认
`auth: 'required'`——没有已认证 Peer 的请求在进入插件代码前就会被 503 拦下。

## 已知限制

- 候选档位只显示**不超过**模型基准窗口的值（放大窗口属于模型/Profile 层面的能力）。
- 覆盖只影响之后发出的请求；正在执行的 step 保持它启动时的窗口。
- 压缩阈值等于所选窗口是建立「适配器真实窗口远大于所选窗口」这个前提上的：
  若某天所选值接近模型真实上限，请把档位调低。
- 入口在输入框工具行，**不在原生模型弹窗内部**。官方的 root pane 行列表是硬编码 JSX，
  没有对应的 list/chain 槽位，第三方无法合规地往那里追加一行；
  而 `conversation.input.model.label` 的契约明确要求只渲染非交互内联内容。
  把入口放在 `conversation.input.right` 是当前唯一无契约风险的方案。
- 输入框上的模型按钮不追加窗口后缀；窗口只在工具行的独立按钮上展示。

## 许可

[MIT](LICENSE) © 2026 [luyiheng1111](https://github.com/luyiheng1111)（原作者）
© 2026 rayadesune（当前维护者）

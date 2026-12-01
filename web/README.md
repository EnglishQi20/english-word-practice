# 七年级上册英语单词背记网页（单机版 · v5）

面向 1 名学生 + 1 位家长的单机背词与考试系统。277 词、10 个单元、6 周计划，全部数据落盘在本机 `E:\初一英语单词库\data`。

**v5 改造（当前版本）**：自定义词汇录入改为「查到即联网自动填好、零人工操作」，并支持**短语**：

- 输入英文单词**或短语** → 点击「查找并自动添加」：命中时服务端一次性把**中文释义、例句、例句中文释义、音标、英音缓存**全部联网填充并**直接入库**，前端无需任何填写或确认。
- 未命中（词典未收录，或无法填齐上述字段）→ 弹出「未找到对应词汇」提示，**所有字段留空**，等待手动填入后添加。
- 短语与单词走完全相同的处理逻辑；`words.json` 仍恒为 277 词，其余页面、考试、统计、错词本、重出链路**零改动**。
- 联网只在录入时发生：Free Dictionary API（词条/例句/音标/英音）＋ MyMemory 英译中（中文释义兜底、例句中文翻译）；取回即落盘，`network.enabled=false` 时回到纯离线手填模式。

**v4 改造**：

1. **R1 错题重出**：阶段 B 答错后，间隔 2~3 题插入同词、**换题型**的重出题；再错再换，直到答对或达上限。后台可见每个单词的错误次数与「曾错题型」。
2. **R2 单词本**：`/wordbook` 分「已掌握」（严格按 `mastered === true`）与「自定义词汇」；首页「开始背词」可勾选「使用自定义单词本」。自定义词通过「本地 ECDICT 子集 + 联网仅补例句/英音」自动补全释义、例句、发音，英音 mp3 下载缓存到本地，断网也能播。
3. **R3 错词本**：`/wrongbook` 收录错误次数 `>1`（阈值默认 2）的单词，支持独立背诵（默认一次 10 个，后台可调）；背过的词打「已记忆」标记但**不移除错词本**；后台可见错词明细并可导出真正的 `.docx`。
4. **R4 前后按钮**：阶段 B 增加「前一个 / 后一个」，已答题只读回看，禁止改答案、禁止跳过未作答题。
5. **R5 发音复核 + 决策项**：联网再次复核全部词汇与例句发音（默认做朗读文本体检并生成 CSV 报告，可选补下载英音缓存）；**不做跟读打分**；Word 导出用手写 `.docx`（零新增 npm 依赖）。

> v3 能力全部保留：每日任务量真正生效、6 档语速英式发音、删除挖词填空改为「根据中文填写英文」、后台可设各题型题数、新词/复习数可从 0 起。考试页、成绩页、组卷与统计口径零回归。

---

## 一、快速开始

- 环境：Node.js 18 及以上（验证环境 Node 22.22.2）；项目另自带 `runtime\node.exe`，本机系统未安装 Node 时可直接用它启动
- 依赖：仅 Express 4，已随项目安装在 `web/node_modules`；**核心功能不需要联网**
- 启动：

```bash
cd E:\初一英语单词库\web
npm start
```

本机系统未装 Node 时的等价命令：

```bash
E:\初一英语单词库\runtime\node.exe E:\初一英语单词库\web\server.js
```

- 浏览器打开：`http://127.0.0.1:8787`
- 服务仅监听 `127.0.0.1:8787`；无登录、无数据库、无 CDN、无访问口令，仅供本机使用
- 仅当 `data\words.json` 丢失时重新导入词库：`npm run init`
- 扩展本地词典（可选）：把完整 ECDICT CSV 放到 `data\ecdict.csv`，然后执行 `node scripts/build_dict.js`

**首次启动自动完成**：解析词库手册 → 生成 277 词 `words.json` → 生成默认 `config.json` → 备份 → 幂等迁移（只补字段、不改已有值）→ 启动。旧数据升级无需手工改文件。

---

## 二、目录结构

| 路径 | 说明 |
|---|---|
| `web\server.js` | 服务入口；scope 抽象、R1 动态插题、全部 v4 新接口、音频白名单静态服务 |
| `web\lib\store.js` | 原子写、备份、幂等迁移、回滚、jsonl 追加、CSV 导出；v4 新增 `AUDIO_DIR` 与 3 个默认数据对象 |
| `web\lib\srs.js` | 队列/记忆盒/组卷/判分；v4 新增 `questionQid` / `buildRetryQuestion` / `insertRetryQuestion`，`applyAnswer` 累积 `qTypes` |
| `web\lib\dict.js` | **v4 新建 / v5 扩展**：本地 ECDICT 查词、Free Dictionary API 查词条/例句/英音、MyMemory 英译中、音频缓存、朗读文本体检；v5 新增 `cleanTerm` / `translateToZh` / `autoFill`（单词+短语自动填充） |
| `web\lib\docx.js` | **v4 新建**：手写 ZIP store + 最小 OOXML，生成真正 `.docx`，零第三方依赖 |
| `web\scripts\build_dict.js` | **v4 新建**：由 `words.json` + 内置扩展 101 词（+ 可选 `ecdict.csv`）生成 `dict_ecdict.json` |
| `web\public\wordbook.html` | **v4 新建**：单词本页 |
| `web\public\wrongbook.html` | **v4 新建**：错词本页 |
| `web\public\learn.html` | 两阶段背词；v4 新增 scope、前后按钮、插题后整卷同步 |
| `web\public\index.html` | 欢迎页；v4 新增自定义词本开关 + 单词本/错词本入口 |
| `web\public\admin.html` | 管理页；v4 新增重出参数、错词本参数、联网开关、Word 导出、发音复核 |
| `web\public\js\common.js` | 公共脚本；v4 新增本地英音缓存优先播放与 `<audio>.playbackRate` 语速映射 |
| `web\public\css\common.css` | **未改动** |
| `data\words.json` | 277 词快照（**始终未改动**，自定义词绝不入库） |
| `data\dict_ecdict.json` | v4 本地词典子集，当前 378 词条（教材 277 + 常见扩展 101） |
| `data\custom_words.json` | v4 自定义词汇，缺省 `{"schemaVersion":1,"items":[]}` |
| `data\speech_verify.json` | v4 发音复核结果 |
| `data\audio\` | v4 英音缓存，文件名 `uk-[a-z0-9]+.mp3` |
| `data\config.json` / `progress.json` / `wrongbook.json` | 启动时幂等补 v4 字段 |
| `data\*.jsonl` | 会话 / 作答 / 考试记录，只追加 |
| `data\backup\` / `export\` / `logs\` | 启动备份（保留最近 30 份）/ 导出文件 / 运行日志 |

---

## 三、七个页面

| 页面 | 地址 | 功能 |
|---|---|---|
| 欢迎页 | `/` | 今日任务、印章、开始背词（可切自定义词本）、单词本、错词本、进入考试、开发者模式 |
| 背词页 | `/learn` | 阶段 A 卡片 → 阶段 B 循环练习 → 结算；`?scope=custom` / `?scope=wrongbook` 进入独立词表 |
| **单词本** | `/wordbook` | 已掌握单词（发音/例句/释义）＋ 自定义词汇的查词、编辑、添加、删除 |
| **错词本** | `/wrongbook` | 收录错词、独立背诵、已记忆 tab、手动打标 |
| 考试页 | `/exam` | 独立计时、全程无答案、交卷统一判分（未改动） |
| 成绩页 | `/result` | 得分、正确率、错题清单（未改动） |
| 管理页 | `/admin` | 口令 5321；参数、总览、错词明细、Word 导出、发音复核、CSV 导出 |

---

## 四、R1 错题重出（阶段 B）

- 任意题型答错 → 间隔 `retryGap` 题（默认 2，即中间隔两题）插入同词重出题，**题型必换**（从其余 3 型按固定种子轮选，均有兜底，绝不空题）。
- 重出题再错 → 继续换型重出，直到答对或达到 `maxRetry`（默认 3）/ `maxRetryTotal`（默认 30）上限，不会无限插题。
- 重出题标记 `attempt=n`、`retryOf=原题 qid`、`drill=true`、`isFirst=false`；**不污染当日正确率**，`events` 里 `stage='drill'`。
- 插入题目时同步右移 `answers` 键，保证 `answers[i]` 始终对应 `questions[i]`；前端收到 `inserted` 后重新拉取整卷同步。
- 每次答错累加 `wrongbook.items[id].count` 与 `lastWrongAt`，并把题型写入 `qTypes`；后台错词明细可见。

---

## 五、R2 单词本与自定义词本

**已掌握**：服务端按 `progress.items[id].mastered === true` 筛选，不是按「背过」或 `firstSeenAt`。

**自定义词汇**：

- **v5 主流程（零人工）**：输入单词**或短语** → `POST /api/wordbook/auto-add`：服务端查词并自动补齐中文释义、双例句、例句中文、音标后**直接入库**；前端只展示已填好的结果（可一键撤销），无需填写或确认。
- **未找到**：返回 `found=false` + 「未找到对应词汇」+ 全空字段；前端弹窗提示并展示空白表单，手填后走 `POST /api/wordbook/add`。
- 数据来源：**本地 ECDICT 子集**（378 词条，命中即用其内置中文释义/音标）＋ **Free Dictionary API**（词条、例句、音标、英式音频）＋ **MyMemory 英译中**（中文释义兜底、例句中文翻译）。命中判定只以词典为准，翻译结果不参与判定，避免把无意义串误判为词汇。
- 旧 `POST /api/wordbook/lookup`（可编辑预览、不写库）与 `POST /api/wordbook/add`（手填入库）**原样保留**，手填路径不受影响。
- **英音缓存**：英式 mp3 下载到 `data\audio\uk-*.mp3`，播放优先本地文件、失败回退 `en-GB` Web Speech；`<audio>.playbackRate` 跟随 6 档语速。断网也能播。
- 隐私：联网只上传**单个词条与待翻译的公开例句文本**，不上传学习记录、进度、错词。
- 去重：与内置 277 词及已有自定义词比对（忽略大小写），重复返回 409。
- 自定义词**绝不写入 `words.json`**（277 词硬校验不变）；词条结构与内置词一致，复用组卷、干扰项与发音。
- 首页勾选「使用自定义单词本」后，「开始背词」进入 `/learn?scope=custom`，背诵逻辑与正常背词完全一致。

---

## 六、R3 错词本与 Word 导出

- 收录 `wrongbook.items[id].count >= threshold`，默认 `threshold=2`（对应「错误次数 > 1」），可在后台调。
- 独立背诵：默认一次 `batchSize=10`（后台 0–30 可调）；词表只来自错词本，内置词仅在词数 < 4 时并入**干扰项池**，不计入本轮词表。
- 「已记忆」仅打标 `memorizedAt`，**不移除错词本**；错词本页提供「全部错词 / 已记忆」两个 tab 与手动打标/取消。
- 后台 `/api/admin/wrongwords` 可见 `count` / `lastWrongAt` / `qTypes` / `memorizedAt` / `inBook`。
- **Word 导出**：`POST /api/admin/export/wrongbook-docx` 生成 `export\错词本_<时间>.docx`，含 9 列表格（单词、音标、词义、双例句中英、错误次数、最近错误、曾错题型、已记忆）。由 `lib\docx.js` 手写 ZIP + OOXML 生成，Word / WPS 可直接打开，**零新增 npm 依赖**。

---

## 七、R4 前后按钮 / R5 发音复核 / D3 不做跟读打分

- **前后按钮**：`learn.html` 用 `viewIndex` 与服务端 `quizPos` 分离；已答题只读回看（显示当时选择与正误），提交答案时强制 `viewIndex === quizPos`，「后一个」最多到 `quizPos`，不得跳过未作答题。
- **发音复核**：`POST /api/admin/speech/verify` 覆盖内置 277 词 + 554 例句 + 自定义词非空例句，做朗读文本标准化体检，输出 `export\发音复核报告_<时间>.csv`（含音频来源列，例句层明确标注「本地 TTS，无在线真人音频」）。可选 `downloadAudio:true` 联网补下载缺失英音缓存。
- **不做跟读打分**：全站无 `getUserMedia` / `SpeechRecognition` / `MediaRecorder`，不申请麦克风权限、不做发音评分。

---

## 八、scope 抽象与统计隔离

| scope | 会话 | 词表 | 统计 |
|---|---|---|---|
| `normal` | `progress.today` | 今日队列（内置 277 词） | 沿用 v3 口径，零改动 |
| `custom` | `progress.customSession` | `custom_words.json` | 独立记忆盒/错词容器；`events.source='scope:custom'`，`isFirst=false` |
| `wrongbook` | `progress.wrongbookSession` | 错词本收录词 | 仍写 `state.wrongbook`；`events.source='scope:wrongbook'`，`isFirst=false` |

三类独立会话**互不改动 `progress.today`**，自定义/错词本的作答不污染 277 词掌握率与今日正确率。切换作用域时练习卷签名加 `|scope` 后缀，避免复用旧卷；`normal` 的签名保持 v3 原值，保证用户进行中的练习卷不重建。

---

## 九、管理页参数（v4 新增项加粗）

| 参数 | 范围 | 默认值 |
|---|---|---|
| 每日新词数 / 复习数 | 0–20 / 0–30 | 10 / 15 |
| 阶段 B 四项题数 | 各 0–60，合计 ≤120；全 0 = 自动 | 全 0 |
| **重出间隔 retryGap** | 2–3 | 2 |
| **单词最多重出 maxRetry** | 1–10 | 3 |
| **全卷插题上限 maxRetryTotal** | 5–60 | 30 |
| **错词本每轮词量 batchSize** | 0–30 | 10 |
| **错词本收录阈值 wrongbookThreshold** | 1–99 | 2 |
| **默认使用自定义词本 useCustom** | 开/关 | 关 |
| **联网查词 networkEnabled / 超时** | 开/关；1000–30000 ms | 开 / 5000 |
| 考试时段 | 支持 `每天`、`周末`（周六+周日任意一天）等 | 每天 00:00-23:59 |

保存参数后今日队列与作用域会话自动重建，学生端刷新即生效。口令固定 `5321`；连错 3 次锁定 60 秒。

---

## 十、接口清单（v4 新增项加粗）

原有接口路径与返回结构未改；`GET /api/queue/today`、`POST /api/answer` 作为旧入口保留。所有 `/api/learn/*` 均可通过 URL 或 body 带 `scope`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/bootstrap` | v4 回显 `scope`、`counts.customWords/wrongbook`、`config.wordbook/wrongbook/network` |
| GET/POST | `/api/learn/session` / `card` / `quiz` | 按 scope 返回；`/api/learn/quiz` 新增 `question.qid/attempt/drill`、`answerDetails` |
| POST | `/api/learn/quiz/answer` | v4 答错返回 `inserted`（重出题）与 `scope` |
| POST | `/api/learn/quiz/finish` | 按 scope 结算；错词本完成后打 `memorizedAt` |
| **GET** | **`/api/wordbook`** | 已掌握（`mastered===true`）＋ 自定义词 |
| **POST** | **`/api/wordbook/lookup`** | 离线 ECDICT ＋ 可选联网预览（不写库） |
| **POST** | **`/api/wordbook/auto-add`** | **v5 新增**：查到即联网自动填充中文释义/例句/例句中文并直接入库；未找到返回 `found=false` +「未找到对应词汇」+ 全空字段 |
| **POST** | **`/api/wordbook/add` / `remove`** | 增删自定义词 |
| **GET** | **`/api/wrongbook`** | 收录错词、阈值、批量、已记忆数 |
| **POST** | **`/api/wrongbook/session`** | `start` / `memorize` / `unmemorize` |
| **POST** | **`/api/admin/export/wrongbook-docx`** | 导出 Word |
| **POST** | **`/api/admin/speech/verify`** | 发音复核 + CSV 报告 |
| **GET** | **`/audio/:file`** | 本地英音缓存，文件名白名单防路径穿越 |

---

## 十一、数据规则与 v4 字段

1. 每个 JSON 带 `schemaVersion`；启动 `deepFill` **只补 `undefined`/`null` 字段，只增不删、不改已有值**。
2. `config.json` 新增 `quiz.retryGap/maxRetry/maxRetryTotal`、`wrongbook.{batchSize,threshold}`、`wordbook.useCustom`、`network.{enabled,timeoutMs,retries}`。
3. `progress.json` 新增 `customSession` / `wrongbookSession`（独立会话快照）；练习卷题目新增 `qid` / `attempt` / `retryOf` / `drill`，旧卷由 `ensureQids()` 只增不删补齐，保证续答。
4. `wrongbook.items[id]` 新增 `memorizedAt` / `qTypes`。
5. `events.jsonl` 新增 `source='scope:custom'|'scope:wrongbook'` 与重出题 `stage='drill'`；三类 jsonl **只追加、不重写、不清空**。
6. 统计口径不变：当日正确率只计首次作答（`isFirst`），重出题/补题/独立作用域强制 `isFirst=false`。
7. `words.json` 恒为 277 词；`loadState()` 硬校验，自定义词绝不写入。
8. 每次启动先备份再迁移；迁移失败自动回滚并拒绝启动，jsonl 与 `words.json` 不动。

---

## 十二、v4 变更清单、迁移与回滚

| 文件 | 改动 |
|---|---|
| `lib\store.js` | 新增 `AUDIO_DIR`、3 个默认数据对象、v4 配置项；迁移/回滚覆盖新文件 |
| `lib\srs.js` | `questionQid` / `buildRetryQuestion` / `insertRetryQuestion`；`applyAnswer` 累积 `qTypes`；`publicQuizQuestion` 下发 `qid/attempt/drill` |
| `lib\dict.js`、`lib\docx.js`、`scripts\build_dict.js` | **新建**：离线词典 + 联网补全 + 音频缓存 + 朗读体检；手写 OOXML；词典子集生成 |
| `server.js` | scope 抽象、R1 动态插题、9 个新接口、音频静态服务、迁移补字段 |
| `public\js\common.js` | 本地英音优先播放 + 语速映射 |
| `public\learn.html` / `index.html` / `admin.html` | scope、前后按钮、插题整卷同步 / 开关与入口 / 新参数与导出复核 |
| `public\wordbook.html` / `wrongbook.html` | **新建** |
| `lib\dict.js` / `server.js` / `public\wordbook.html` | **v5 改动**：`cleanTerm` / `translateToZh` / `autoFill`、新增 `/api/wordbook/auto-add`、前端改为「查到即自动添加 / 未找到提示留空 / 支持短语」；其余文件零改动 |
| `data\words.json` / `css\common.css` / 考试页 / 成绩页 | **未改动** |

**升级**：停止服务 → 直接启动新版 → 自动备份 → 自动补字段 → 旧练习卷补 `qid` 后可续答。无需手工改数据。

**回滚**：停止服务 → 复制 `data\backup\<时间戳>\` 内文件回 `data\` → 回退 `web\` 相关文件 → 重启。v4 改造前的逐字节存档另存于 `E:\初一英语单词库\_tmp_doc\pre-v4-data\`。

---

## 十三、已知限制与说明

1. **发音依赖系统语音包**：优先选 `en-GB` 英式语音；本机无英式语音时浏览器按 `lang='en-GB'` 使用可用英文语音。Web Speech API 无外部请求。
2. **本地词典是子集**：随项目分发 378 词条（教材 277 + 常见扩展 101），未强行打包完整 ECDICT 76 万条；把 `data\ecdict.csv` 放入后重跑 `build_dict.js` 可扩展到全量。词典未收录的词由联网翻译补中文释义；翻译失败或词典无例句时按「未找到对应词汇」留空手填。
3. **联网功能可关**：`network.enabled=false` 时完全离线，仅损失「自动补例句/英音」；查词、背诵、错词本、前后按钮、Word 导出均不依赖网络。英音下载过一次即落盘，日常离线播放。
4. **例句层无真人音频**：例句发音走本地 TTS，发音复核报告明确标注；只有单词有在线英音缓存。
5. **练习答案存储**：完整题目（含 `correctIndex`）落盘 `progress.json`，仅服务端读取；下发题目绝无答案字段。
6. **题型降级**：277 词中 2 词例句无法定位目标词、4 个多写法词条不适合输入题；配题自动换词/换型。
7. **中文释义来自联网翻译（v5）**：本地 ECDICT 未收录的词（含多数短语）由 MyMemory 英译中直接填充，个别结果偏口语化（如 `brilliant` →「棒极了」）；不满意可在结果卡片一键撤销后手填。
8. **短语例句覆盖率（v5）**：Free Dictionary API 对多数常用短语提供例句（`take care of` / `find out` / `give up` / `turn on` 等），但少数短语（如 `look forward to`）只有释义、无例句，此时按「未找到对应词汇」留空手填——与「单词无例句」的处理逻辑一致。
9. **仅本机可用**：服务只监听 `127.0.0.1`，无访问口令、无公网入口；异地设备无法直接打开，管理页由 `5321` 口令保护。

---

## 十四、交付前自测（v5，2026-11-29）

| 组 | 结果 |
|---|---|
| 原 62 项全量接口/数据自测（干净状态重跑） | **62 / 62 通过**，考试、管理端、统计、导出、口令锁定零回归 |
| v3 任务量与输入题专项 23 项 | **23 / 23 通过**（脚本已改为自包含基线，可重复运行） |
| 接口链路回归 36 项（v4 动态卷兼容版） | **36 / 36 通过**：R1 插题、收敛、幂等、刷新续接、再练错词、旧接口与考试链路 |
| **v4 专项 90 项** | **90 / 90 通过**：R1 换题型/间隔 2 题/上限收敛/错误次数/qTypes；R2 已掌握口径、离线 ECDICT、去重、277 硬校验、custom 统计隔离；R3 阈值/独立背诵/已记忆不移除/Word 导出；R4 只读回看；R5 831 项发音复核；D2/D3/D5 |
| **v5 专项 52 项** | **52 / 52 通过**：单词与短语自动填充（中文释义 + 双例句 + 例句中文均非空）、未找到提示与全空留空、零人工直接入库、重复判定、277 硬校验、旧预览/手填接口零回归、短语进入 custom 组卷不报错 |
| 算法层 43 项 | **43 / 43 通过** |
| 发音引擎与全库朗读文本 28 项 | **28 / 28 通过** |
| `.docx` 结构 | Python `zipfile` + `xml.dom.minidom` 校验：ZIP 完整、7 个 OOXML 部件齐全、全部 XML 合法、含标题与 9 行表格 |
| 语法与静态资源 | 全部后端 JS + 内联脚本 + 回归脚本全通过；9 个页面/资源 HTTP 200 |
| 旧数据兼容 | 用户真实数据逐字节恢复后启动：只补字段，`stage=quiz, quizPos=26/28, answers=26` 完好，自定义词 `wonderful` 保留，events 66 行、277 词不变 |

**合计 334 项回归全绿**（62 + 23 + 36 + 90 + 52 + 43 + 28）。

---

## 十五、回退说明（2026-11-30）

按 `背词页v4改造提示词.md` 的 v4 基线 + v5 改造回退，**只移除 v6（异地手机访问）**，v5 全部保留：

| 项 | 处理 |
|---|---|
| `server.js` v6 全站访问口令（`WB_ACCESS_CODE` / `/api/access/*` / `app.use('/api')` 令牌校验） | 已移除 |
| `public/js/common.js` v6 门禁（令牌注入 / 401 挂起重放 / `showAccessGate`） | 已移除，`api()` 恢复为 v4/v5 直连 |
| v6 启动日志中的口令提示 | 已移除 |
| 根目录 `一键启动.bat` / `一键停止.bat` / `phone-access.ps1` / `current-url.txt` | 移入 `_tmp_doc\removed-v6\` 归档，不再随项目交付 |
| v5 的 `/api/wordbook/auto-add`、`dict.js` 的 `autoFill` / `cleanTerm` / `translateToZh`、单词本「查找并自动添加」页 | **完整保留** |
| `data/` 下 277 词、进度、错词、自定义词、events/sessions/exams | **完整保留，未改动** |

回退后的交付态：无访问口令、无公网入口，服务仅监听 `127.0.0.1:8787`，本机浏览器直接打开即可使用。

**回退验收（2026-11-30）**：每个回归脚本在「干净态 + 全新服务进程」中独立运行（避免脚本间配置/管理员锁定串扰），**334 项全绿**：62 + 23 + 36 + 90 + 52 + 43 + 28。其中 v5 专项 52 项全通过，确认 v5 能力完整保留；`/api/access/status`、`/api/access/verify` 均返回 404，确认 v6 已移除；无令牌访问 `/api/bootstrap` 返回 200。10 个页面/资源全 `200`，`words.json` 恒为 277 词。真实数据在回归后逐字节恢复，指纹比对一致（events 76 行、sessions 3078 行、6 个自定义词、错词 10 条）。

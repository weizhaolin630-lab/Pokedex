# 宝可梦图鉴 + 卡牌识别 Demo

零 npm 依赖、本地运行的宝可梦图鉴引擎 + 卡牌识别 Demo。核心数据、混合检索、图像感知匹配与卡牌识别全部在本地完成；仅 JEV 分类与最终回答调用大模型（用户自备 Key，缺失时自动降级本地回答）。

## ✨ 功能
 
| 功能 | 说明 |
|---|---|
| 📖 **图鉴问答** | JEV 意图分类 → 程序路由 → 本地数据 + 混合检索（BM25 + RRI 语义向量）→ DeepSeek 生成回答（无 Key 时本地降级） |
| 🧠 **游戏知识库** | 道具 / 技能 / 性格 / 特性 / 进化链 / 生蛋繁殖 / 商店 / 主线剧情 / 组合别名（御三家、三神柱等）|
| 🎴 **卡牌识别** | 上传 / 拍照 → 纯本地感知指纹匹配（TheFusion21/PokemonCards，**约 1.3 万张**），**不调用AI** |
| 🖼 **精灵图识别** | 三级智能识别：离线感知匹配 → DeepSeek 确认 + JEV 门控 → 视觉大模型兜底，逐级降级不失效 |
| ⚔️ **宝可梦对比** | 双精灵属性克制倍率、六维种族值逐项对比与综合结论 |
| 🥊 **对战引擎** | 三代伤害公式的回合制对战，内置丰缘联盟四大天王 + 冠军阵容，支持自动战斗 |
| 🕹 **游戏模拟器** | 内置 mGBA 网页模拟器 + 绿宝石 386 ROM，键盘/触屏操作 + 即时存档 |

**设计理念**：全程「可解释、可降级、零依赖」。任何外部服务不可用时，系统都会逐级回退到确定性的本地逻辑，核心数据永远可用。

---
## 🚀 快速开始

| 项目 | 要求 |
|---|---|
| 运行环境 | Node.js ≥ 18（无需任何 npm 依赖，无需 `npm install`） |
| 浏览器 | Chrome / Edge 等现代浏览器 |
| 大模型 Key | 可选，不填也能用（本地降级），见下文「API Key 配置」 |

```bash
cd Pokemon
node server.js
# 浏览器访问 http://localhost:3456
```

> ⚠️ 必须通过 `http://localhost:3456` 访问，**不要直接双击 `public/index.html`**——那样后端不会启动，所有请求都会报「Failed to fetch」。看到顶部状态显示 `LOCAL + VISION` 或 `LOCAL ENGINE` 即表示后端连接正常。

## 🎮 使用指南

页面为 Game Boy 掌机风格：顶部「问答 / 对比 / 对战」三个标签切换模式，右上角齿轮打开 API 设置，中部主屏展示精灵图与雷达图，底部为聊天/操作区。

### 图鉴问答

底部输入框输入后点击「发送 ➤」或回车。支持名称、俗称、拼音、特征描述、地点、对比等多种问法：

| 提问示例 | 返回内容 |
|---|---|
| `火焰鸡` | 完整图鉴资料（编号/属性/种族值/特性/进化/描述） |
| `火鸡战士` / `huoyanji` / `hyj` | 俗称 / 拼音全拼 / 首字母同样可查 |
| `绿色的龙` | 按特征描述反查精灵 |
| `火焰鸡 vs 喷火龙` | 触发对比，返回并排对比结论 |
| `火焰鸡在哪抓` | 捕捉地点/方式攻略 |
| `三神柱怎么抓` | 知识库攻略（附带攻略配图） |
| `水跃鱼怎么进化` / `伊布进化表` | 进化链 / 进化条件查询 |
| `大师球在哪买` / `超级球在哪买` | 商店售卖地点查询 |
| `固执性格` / `地震` / `威吓特性` | 性格 / 招式 / 特性条目查询 |
| `第1个道馆怎么打` | 主线剧情 / 道馆攻略 |
| `路卡利欧` | Gen4+ 会提示「超出支持范围」（仅覆盖 Gen1–3） |

结果展示：顶部主屏显示精灵图 + 六维雷达图 + 图鉴描述；聊天区输出结构化 Markdown（结论 → 详细表格 → 捕捉攻略 → 对战建议）。未配置 DeepSeek Key 时，回答降级为本地表格，数据同样准确。

### 🧠 游戏知识库

系统内置《口袋妖怪 绿宝石 386》扩展知识库，覆盖：

| 类别 | 数据文件 | 示例查询 |
|---|---|---|
| 道具 | `items.json` | `大师球`、`超级球`、`进化石` |
| 技能 | `skills.json` | `地震`、`十万伏特`、`破坏死光` |
| 性格 | `natures.json` | `固执`、`性格修正表` |
| 特性 | `species_cn.json` | `威吓`、`漂浮` |
| 进化 | `evolutions.json` / `index.json` | `木守宫怎么进化` |
| 繁殖 | `breeding.json` | `怎么生蛋`、`蛋群` |
| 商店 | `shops_detail.json` | `天元市卖什么`、`在哪买超级球` |
| 剧情 | `story.json` / `story_detail.json` | `第1个道馆`、`四大天王` |
| 组合别名 | 内置 | `御三家`、`三神柱` |

查询命中时自动附带对应攻略配图（见 `public/guide/`）。

### ⚔️宝可梦对比

1. 点击顶部 **「对比」** 标签。
2. 在 **A / B** 槽位输入精灵名称/俗称/拼音（自动弹出联想下拉）。
3. 点击 **「开始对比」**，查看属性克制倍率、六维种族值逐项对比与综合结论。
4. 辅助按钮：`⇄` 交换 A/B，`🧽` 清空。

### 🥊对战引擎

1. 点击顶部 **「对战」** 标签，在搜索框点选精灵组建我方阵容（0–6 只）。
2. 选择对手：`挑战天王`（内置丰缘联盟天王/冠军，自动载入其阵容）或 `自定义对手`。
3. 点击 **「开始对战」**，进入回合制：点击招式出招（按属性着色、标注威力），或点 **「自动战斗 ▶」** 让 AI 自动选招到分出胜负。
4. 右侧战斗日志实时显示三代伤害公式计算与回合结果。

### 卡牌识别（上传 / 拍照）

识别**实体宝可梦集换式卡牌（TCG）**，纯本地指纹匹配，不调用任何 AI：

- **上传**：点底部 **📷** 选一张卡牌照片，系统自动压缩转 PNG 后返回最高匹配卡 + 次高 3 张候选（含卡名/系列/HP/匹配度/编号）。若卡牌映射到图鉴精灵，会出现「查看图鉴：XXX」按钮。
- **拍照**：点底部 **🎥**，首次需在浏览器地址栏**允许摄像头权限**（需 HTTPS 或 localhost），对准卡牌点「拍照识别」。

> 识别技巧：让卡牌主体占满画面、光线充足、避免反光，可显著提升匹配度。

### 游戏模拟器

内置 mGBA 网页模拟器 + 绿宝石 386 ROM。通过**对战面板或问答结果中的「进入游戏」**跳转，或直接访问 `http://localhost:3456/game/`。支持键盘/触屏操作与即时存档。

## 🔑 API Key 配置（可选）

点击右上角**齿轮**打开设置面板。三个 Key 均**非必填**，仅存本机浏览器 localStorage，服务端不落盘：

| 序号 | 名称 | 用途 | 不填的后果 |
|---|---|---|---|
| ① | DeepSeek | 问答 AI 自然语言回答 | 回答降级为本地表格（数据准确） |
| ② | TypeSafe/JEV | 问答意图分类 | 回退本地关键词分类 |
| ③ | GLM-4V | 旧版精灵图识别 | 卡牌识别纯本地，不受影响 |

填入 Key → 可点「测试 DeepSeek」验证 → 「保存」生效。DeepSeek Key 获取：<https://platform.deepseek.com/api_keys>。

## 📁 目录结构


```
Pokemon/
├─ server.js            # 服务入口（HTTP 服务 + 全部路由）
├─ config.js            # 全局配置（端口/API/阈值/范围/检索权重）
├─ package.json         # 脚本定义（零依赖）
├─ modules/             # 核心逻辑（17 个模块）
│  ├─ jevClassifier.js  #   JEV 意图分类（TypeSafe API + 本地关键词回退）
│  ├─ router.js         #   置信度路由 + 名称抽取 + 知识库查询 + 范围门控
│  ├─ localDataset.js   #   本地数据集（493 条记录 + 多通道模糊搜索 + 数据校正层）
│  ├─ vectorRag.js      #   混合检索（BM25 + RRI 稠密向量）
│  ├─ embeddings.js     #   稠密向量（Reflective Random Indexing 本地训练）
│  ├─ aiResponder.js    #   DeepSeek 最终回答生成
│  ├─ formatter.js      #   Markdown + 可视化 JSON 格式化
│  ├─ imageProcessor.js #   三级图片识别（离线感知 → LLM 确认 → 视觉兜底）
│  ├─ imagePerceiver.js #   感知指纹（色彩/aHash/dHash/边缘/形状）
│  ├─ pngDecoder.js     #   纯 JS PNG 解码
│  ├─ cardMatcher.js    #   卡牌识别（纯本地，1.3 万张）
│  ├─ comparison.js     #   A vs B 对比
│  ├─ battleEngine.js   #   三代伤害公式回合制对战
│  ├─ webSearch.js      #   DuckDuckGo 补充搜索
│  └─ pinyin.js         #   汉字 → 无调拼音字典
├─ data/
│  ├─ pokemon/          # 图鉴主数据（index/aliases/embeddings/image_fingerprints/moves/move_meta/pinyin/meta）
│  ├─ cards/            # 卡牌数据（cards.json 元数据 + fingerprints.json 指纹 + train.csv；img/ 缓存已忽略走 CDN 回退）
│  ├─ raw/              # 原始 PokeAPI CSV + 493 精灵图（sprites/）
│  ├─ sources/          # 特征词表（feature_lexicon.json）+ 昵称表（nicknames.json）
│  └─ *.json            # 地点/商店/道具/技能/性格/剧情/繁殖/进化/特性/携带道具/攻略图/类型克制表
├─ public/
│  ├─ index.html        # 主界面（问答/识别/对比/对战，单文件，约 2100 行）
│  ├─ game/             # mGBA 模拟器（mgba.js/wasm + rom.gba + rom.sa1）
│  └─ guide/            # 攻略配图（属性相克表/性格修正表/三神柱/狩猎区 + 通用资料大全）
└─ scripts/             # 构建 & 测试脚本
   ├─ lib/              #   CSV 解析 / 枚举 / 类型数据
   ├─ build*.js         #   buildDataset / buildCardDataset / buildLocationData / buildTypeChart / build_single_html
   ├─ fetch*.js         #   fetchSprites / fetchMoves / fetchSpecies / fetchPokeApi
   ├─ extract*.js       #   extractGameData / extractGuideData
   ├─ analyzeCards.js   #   卡牌数据统计分析
   └─ test*.js          #   testApi / testFrontend / testRetrieval / testImageMatch / testCardMatcher / testAcceptance
```

---
## 🔌 API 一览


| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/chat` | 完整工作流（分类 → 路由 → 检索 → 回答） |
| POST | `/api/llm/test` | 测试 DeepSeek 连接 |
| GET | `/api/llm/config` | 返回 LLM 配置（**绝不暴露 Key**，仅告知是否有服务端预置 Key） |
| POST | `/api/image-search` | 精灵图 → 宝可梦（三级分级识别） |
| POST | `/api/card-search` | 卡牌图 → 匹配卡（纯本地，无 AI） |
| GET | `/cards/{id}.png` | 本地卡牌缩略图镜像（离线展示） |
| GET | `/api/pokemon/:id` | 名称 / 别名 / 编号查询（含防御面、招式、捕捉地点） |
| GET | `/api/search?q=` | 候选模糊检索（对比槽位联想） |
| GET\|POST | `/api/compare` | 双精灵对比 |
| GET | `/api/battle/elite` | 四大天王 + 冠军阵容 |
| POST | `/api/battle/new` | 创建对战（玩家阵容 + 对手） |
| POST | `/api/battle/turn` | 执行一个回合 |
| GET | `/api/types` | 属性克制表 + 标签 |
| GET | `/api/game-data` | 修改器 / 游戏页对照表（道具/技能/性格/地图/特性） |
| GET | `/api/scope` | 覆盖范围报告 |
| GET | `/api/stats` | 数据集 + 向量检索统计 |
| GET | `/api/health` | 健康检查（数据规模 / 向量 / 图像 / 卡牌状态） |
| GET | `/sprites/{id}.png` | 精灵图镜像（本地离线） |

---

## 📊 数据来源


### 数据规模

| 数据集 | 规模 |
|---|---|
| 图鉴记录（镜像） | **493** 条（#001–#493；回答仅服务 #001–#386 Gen1–3） |
| 别名表 | **4203** 条（俗称/昵称/译名映射） |
| 精灵图 | **493** 张（本地镜像，离线可用） |
| 卡牌库 | **13139** 张卡牌元数据 + **13089** 条指纹 |
| 超范围名称表 | **532** 个（Gen4+ 精确提示用） |
| 属性克制 | 18×18 密集矩阵 |
| 数据校正 | 修复 PokeAPI 上游 habitat/color 标注错误 + 追加常用别名/御三家标签 |

### 数据来源

- **图鉴数据**：PokeAPI 导出（`data/raw/`），覆盖 #001–#386（Gen1–3），并镜像 #387–#493 用于精确的「超出范围」提示
- **卡牌数据**：[TheFusion21/PokemonCards](https://github.com/TheFusion21/PokemonCards)（`data/cards/train.csv`）
- **知识库**：《口袋妖怪 绿宝石 386》攻略资料（剧情/商店/性格/繁殖/进化等）

> 卡牌图片缓存（`data/cards/img/`）已被 `.gitignore` 忽略，识别结果卡图自动回退 CDN；如需离线展示，运行 `node scripts/buildCardDataset.js` 重新生成。

### 混合检索

- **词法通道**：BM25（字符 bigram / 词 token），擅长精确与部分表面匹配
- **语义通道**：Reflective Random Indexing（RRI）本地训练的稠密向量，擅长「不点名描述」（如「能喷水的乌龟」「会放电的老鼠」）
- **融合**：加权分数融合（默认，词法 0.35 + 稠密 0.68）或倒数排名融合（RRF，k=60）
- **缓存**：向量索引以 int8 量化的 base64 持久化到 `data/pokemon/embeddings.json`，语料哈希校验，首查构建、重启复用

---

## 🛠 构建与测试脚本

```bash
# 构建
node scripts/buildDataset.js          # 构建图鉴主数据（index/aliases/embeddings 等）
node scripts/buildTypeChart.js        # 构建属性克制表
node scripts/buildCardDataset.js      # 构建卡牌数据集 + 指纹库
node scripts/buildLocationData.js     # 构建捕捉地点数据

# 抓取
node scripts/fetchSprites.js          # 抓取精灵图（镜像到 data/raw/sprites/）
node scripts/fetchMoves.js            # 抓取招式数据
node scripts/fetchSpecies.js          # 抓取物种数据
node scripts/fetchPokeApi.js          # 抓取 PokeAPI 原始 CSV

# 测试
node scripts/testApi.js               # API 接口测试
node scripts/testFrontend.js          # 前端测试
node scripts/testRetrieval.js         # 检索质量测试
node scripts/testImageMatch.js        # 图片匹配测试
node scripts/testCardMatcher.js       # 卡牌匹配测试
node scripts/testAcceptance.js        # 验收测试
```

也可通过 npm scripts 调用（`npm test`、`npm run build:dataset` 等），详见 `package.json`。

---
## ❓ 常见问题（FAQ）

| 现象 | 原因 | 解决 |
|---|---|---|
| 提示「Failed to fetch / 后端服务未连接」 | 后端未启动或直接双击打开 HTML | 运行 `node server.js`，通过 `http://localhost:3456` 访问 |
| 回答是表格而非自然语言 | 未配置 DeepSeek Key | 齿轮 → 填 DeepSeek Key → 保存 |
| 意图分类总走本地（JEV 无响应） | TypeSafe 在部分地区不可用（451） | 正常现象，自动降级，问答不受影响 |
| 摄像头无法打开 | 权限未授权或非 HTTPS/localhost | 地址栏允许摄像头；确保走 localhost |
| 卡牌识别不出 | 照片模糊/反光/未占满画面 | 让卡牌占满画面、光线充足、避免反光 |
| 卡图不显示（裂图） | 本地卡图缓存未生成 | 正常，自动回退 CDN；或运行 `node scripts/buildCardDataset.js` 重建 |
| 图片识别失败 | 图片主体占比过小 / 格式非 PNG | 换成截图再传，主体占画面 1/3 以上；直接 API 调用需先转 PNG |
| Gen4+ 精灵返回「超出范围」 | 系统仅覆盖 Gen1–3（#001–#386） | 属预期设计 |

## 📜 许可与声明

- 项目代码：MIT License
- 本仓库仅供学习与技术演示。宝可梦及其相关素材版权归任天堂 / The Pokémon Company 所有；`public/game/rom.gba` 等游戏文件请自行确认使用合规性。

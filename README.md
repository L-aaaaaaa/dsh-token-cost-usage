# Jardias3 · 佳递叶思

角色持久化 + 经验文档 + 摘要金字塔 + 义体迭代。上下文是一个**持续存在的对象**，不是每轮算完就散的函数值。

- 设计文档在 [`doc/`](doc/)，执行计划见 [`doc/开发计划.md`](doc/开发计划.md)，场景对照见 [`doc/验收对照表.md`](doc/验收对照表.md)。
- 本仓库是从零重写的 TypeScript 工程；Python 版与 Jardias2 只作语义参考。

## 快速开始

```bash
node --version        # 需要 >= 24（原生跑 .ts，无构建链）
npm test              # 253 个断言（串行；并行也验证过稳定）
npm run typecheck     # tsc --noEmit（需先 npm install，仅开发期依赖）
npm run web           # 网页版 http://127.0.0.1:8090
npm run yiti:auto     # 角色自主：复制义体 → 开发功能 → 跑测试 → 人格转移
```

接真实模型只改环境变量（不配也能用回声 IPU 把链路跑通）：

命名约定：缩写 IPU 在类型与函数名里全大写（`IPUMessage`、`createIPUFromConfig`），
JSON 字段与变量仍保持小写 `ipu`；不再使用 `Ipu` 这种半大写写法。

```bash
export DEEPSEEK_API_KEY=sk-...     # 变量名来自 ipu_config.json 的 api_key_env
export JARDIAS_PROVIDER=deepseek   # 可选，默认第一个供应商
export JARDIAS_IPU=v4-flash        # 可选，默认该供应商第一个 IPU
npm run web
```

**密钥永远不落配置文件**：`ipu_config.json` 只写环境变量的名字（`api_key_env`），运行时从 `process.env` 取。

其他可配项：`PORT`、`CHARACTER_ROOT`（角色目录）、`WORKSPACE_ROOT`（工具工作区）、
`IPU_CONFIG`（配置路径）、`YITI_ROOT`（义体根目录，默认 `../Jardias3-yiti`）。

## 网页版（8090）

聊天优先：左栏角色列表（可搜索、可置顶、可删除）+ 新建 + 待审批（角标、详情、批量批准）；右边对话、
流式输出、推理折叠、每条消息的编辑/复制/右键菜单、本轮智点。

- **上下文查看器**：四块原文、块 2 分摘要区/原文区、摘要条目「跳到原文」；
- **设置**：模型/IPU、temperature/top_p/max_icp/思考模式、身份正文；
- **指标页**：回合、工具、审批、调度、智点；
- **时策页**：任务列表与取消；
- **文件页**：工作区目录树、查看、编辑保存；
- **全局搜索**：角色名与消息内容；
- **主题**：明/暗切换并持久化；快捷键 Ctrl/Cmd+Enter 发送、Esc 关闭；
- **停止生成**：客户端断流 + 服务端中断在途回合。

界面是**壳 + 插件**：`shell.js` 负责角色上下文、事件总线、注册表，功能都在
`plugins/*.js`，可用 `?plugins=characters,chat` 启停。详见 [`doc/GUI插件化.md`](doc/GUI插件化.md)。

## 义体迭代（自己的事自己做）

**定义**：义体迭代是角色自己创建义体（完整 Jardias3 仓库）、在义体里开发调试、
完成后把角色数据放入义体、唤醒角色、旧仓库停止运行。义体是整个身体，插件只是零件。

- 命名统一 `yiti`：`src/yiti/`、`character_data/<角色>/yiti.json`、
  工具 `yiti_create / yiti_test / yiti_transfer / yiti_merge_back`；
- 位置在**仓库外**：`YITI_ROOT`（默认 `E:\Code\AIProjects\Jardias3-yiti`），
  `git clone` 完整仓库并建 `yiti/<角色>-<id>` 分支，不嵌套主仓库；
- 开发期不带人格：克隆不含 `character_data`，转移时才复制；
- 工具可达：`yiti_read_file / yiti_list / yiti_search / yiti_write_file /
  yiti_patch_file / yiti_exec / yiti_test / yiti_typecheck`，路径越界拒绝；
- 回流：`yiti_merge_back` 把义体分支 fetch + merge 回主仓库，冲突中止；
- 转移在**回合结束后**执行（回复先落盘），新身体另起端口、旧运行时退出、启动补唤醒。

实测（`npm run yiti:auto`，真实模型）：角色两轮完成「创建 → 实现 `src/yiti-feature.ts`
→ 写测试 → 229→233 全绿 → 转移」。结果 yitiId `038eb8`，新身体
`E:\Code\AIProjects\Jardias3-yiti\义体迭代员-038eb8`，历史 31 条完整带过去，
旧仓库 `stopped=true`，新身体能回答自己在哪个身体、哪个分支。详见
[`doc/义体迭代.md`](doc/义体迭代.md)。

## 开发能力（角色自己改代码用）

| 能力 | 工具 |
|---|---|
| 精确补丁 | `patch_file` / `yiti_patch_file`（唯一原文替换，多义拒绝，留快照） |
| 单文件测试 | `run_tests` 的 `pattern`、`yiti_test` 的 `pattern` |
| 类型检查 | `typecheck` / `yiti_typecheck`（`npm run typecheck`） |
| 跨轮任务 | `task_add / task_list / task_update`（`character_data/<角色>/tasks.json`） |
| 堆栈定位 | `read_stack_trace`（解析文件:行并回读上下文） |
| 风格检查 | `style_check`（Tab/行尾空白/CRLF/超长行/末尾换行） |
| 格式化 | `format_file` |
| 分支 | `git_branch_list / git_branch_switch / git_branch_delete` |
| 历史 | `git_log` / `git_blame` |
| 影响面/符号 | `impact_of` / `symbol_search` |
| 失败重试 | 只读工具遇网络/超时自动重试一次；IPU 层按可重试错误重试 |

## 核心能力

| 能力 | 说明 |
|---|---|
| 四块经验文档 | 块 0 系统提示词 / 块 1 历史（摘要 + 原文）/ 块 2 状态 / 块 3 本轮消息 |
| 摘要金字塔 | L1 真提炼、入口递归升级、话题摘要、区间去重 |
| 记忆归档与回忆 | `archive_memory_tool` / `recall_memory`，按时间区间精确操作 |
| 块 2 状态 | 框架每轮自动写 `state.json`（上轮/累计消耗、错误），角色只读，没有写入工具 |
| 跨角色对话 | `create_character` / `send_to_character`，跳数上限 + 角色级串行锁 |
| 时策定时任务 | `shice_schedule_add / list / cancel`，按块 3 的 `t_sent` 计算绝对时间戳；到点唤醒、只触发一次、错过补偿 |
| 自我手术 | `update_identity` 改身份；`update_runtime` 换智能基元/温度，下一轮生效 |
| 用户编辑上下文 | `PATCH /messages/{id}`，留改前改后记录，已被摘要覆盖的区间拒改 |
| 启动补唤醒 | 开机时把"最后一条是用户消息"的角色补答一轮 |
| 审批 + 监理 | 危险动作默认排队；可选监理代批；`report_work` 打回；可叫停/恢复 |
| 持续监督 | `POST /api/supervise` 或 `JARDIAS_SUPERVISE_MINUTES` 定期巡检 |
| 逐字流 | 模型 SSE 增量 → `turn/delta` → 界面实时追加 |
| 智点用量 | 每轮记录上下文规模与 ICP 估算 |
| 多模态 | 图片/视频/文件 part 统一投影；无视觉能力时换文字占位；单轮预算与 detail 降级；`read_image` 可把本地图片真正喂给视觉模型 |
| 权限与审批 | 三档权限预设 + 一次性提权；Always allow 规则（工具 + 路径前缀 + 有效期）；只读命令（`dir`/`git status` 等）免审批；路径白名单（额外绝对目录与工作区同等可寻址，写入仍需审批）；审批审计 JSONL；可选 token 鉴权 |
| 提问卡 | `ask_user` 阻塞式提问（选项 / 多选 / 超时 / 取消），回答作为工具结果回 loop |
| 工作区 | 多工作区注册与切换；文件页上传/下载/重命名/删除/图片预览/本机打开；worktree 面板 |
| 改动与交付 | 写入登记改动集（复用快照回滚）、git diff 卡；`present` 交付物卡与下载 |
| 后台任务 | `job_start/list/output/stop`，进程与函数两种；重启对账；时策任务在列表里以 schedule 呈现 |
| 编排 | Skills（`skills/<name>/SKILL.md`）、子代理与并行子代理、MCP（stdio/HTTP，动态工具）、飞书连接器 |
| MiniMax 能力 | 三协议（Chat/Responses/Anthropic）、图片生成/编辑、视频生成（异步 job）、TTS / ASR / 音色、额度面板、模型分工三槽 |
| 插件拔插 | 内置界面插件可运行时挂载/卸载（`window.Jardias.setPluginEnabled`）；DSH bundle 安装后由插件运行层加载，启停即时生效、刷新页面拿到新的浏览器半边；设置与内核插件只展示、无开关（设置是入口，其余提示走义体迭代） |
| 界面 | 思考五档 + 仅最终答案、上下文占用环、工具卡嵌套、朗读、录音转写、四语言、额度徽标、任务页 |
| DSH 插件系统 | 包格式、服务端与浏览器端都按 DSH 契约；角色可从市场装插件、自己写插件装进自己；同一个包也能装进 DSH |

## 插件系统（与 DSH 同构）

佳递叶思保留自己的宿主，插件层按 DSH 的契约做：

- 包：npm 包 + `dsh.bundle.patch` + `dsh.client` + `exports["./client"]`；
- 服务端：Cordis 插件，`inject` / `apply(ctx, config)`，标准服务 `webServer` / `tools`；
- 浏览器端：`window.__ModuleLoader__.load` + `factory(require)` + `ctx.slots.register`；
- 安装：本地目录或 npm 规格，装到 `plugins/dsh/`，`state.json` 记录启停。

角色工具：`plugin_market_search`、`plugin_install`、`plugin_scaffold`、`plugin_list`、
`plugin_enable`、`plugin_remove`；安装与写盘先走审批。市场默认读随包索引快照
（7,919 条 npm 条目），拿不到再退回 npm registry 搜索。

旧 `dsh-plugin/` 是"把佳递叶思工具暴露给 DSH 的接入方式"，不是这套插件系统本身；
`/jardias/api/*` 仍保留为外部集成接口，由 `tests/plugin-api.test.ts` 守着。

验证：`npm test` 里的 `tests/plugin-bundle.test.ts`；端到端证据见
[`doc/插件互通迁移.md`](doc/插件互通迁移.md)。

## 目录

```
src/
├── kernel/      插件装载（依赖排序、事件总线、disposer、配置强校验）
├── data-shape/  纯数据：消息 / 摘要 / 经验文档 / 时间区间
├── character/   角色目录、config.json、身份与系统提示词、任务清单
├── experience/  经验文档：覆盖算法、渲染、拆消息、金字塔、话题、回忆、存储
├── ipu/         模型接口：回声 / 假 / openai 兼容适配器
├── tool/        工具注册表、循环、审批、文件/git/写入/开发/义体工具
├── multi-character/  多角色：投递、串行 runner、三源唤醒、时策触发、监理审查
├── shice/            时策调度（绝对时间戳队列 + 错过补偿 + 落盘）
├── integrations/     可选集成：浏览器/CUA/PTY/Office/OCR
├── mcp/              MCP 客户端、服务端配置与凭据、动态工具编排
├── connectors/       外部连接器（飞书）
├── minimax/          MiniMax HTTP 客户端：图片/视频/语音/额度
├── skills/           Skill 发现与加载
├── plugin-manager/   插件市场（本地 + 远端索引安装/启停/卸载）
├── yiti/        义体登记、克隆、人格转移、回流
├── plugins/     经验文档插件（回合生命周期）
├── config/      ipu_config、运行时覆盖
└── server/      HTTP/SSE、宿主、网页版静态资源
```

## 硬约束

1. **核心运行时零依赖**：HTTP 用 `node:http`，测试用 `node:test`；`typescript` 与
   `@types/node` 只在开发期做类型检查。插件运行层额外依赖 `@deepseek-ai/cordis`、
   `js-yaml` 与 `preact`（作为 React 替身）；角色、经验文档、摘要金字塔等核心链路不依赖它们。
2. **经验文档是上下文唯一来源**：四块固定，消息数 O(1)；界面显示的就是模型看到的。
3. **只增不减**：`history.json` 没有 update/delete 接口，从类型上封死。
4. **默认拒绝/默认打回**：危险动作没批准不执行；监理没给「结论：通过」就算打回。
5. **落盘原子化**：统一 `writeFileAtomically`（临时文件 + rename + Windows 重试）。
6. **工作区约束不是沙箱**：文件工具只能在 `WORKSPACE_ROOT` 内活动。
7. 代码风格：零自定义继承、禁下划线私有、禁单词缩写、单行 if 不换行、参数 >2 用对象。

## 已知缺口

- **国际化**：界面外壳与主要按钮支持中/英/日/繁（`?lang=` 或右上角按钮循环）；模型回复与数据内容不翻译；
- **依赖图/调用链**：只有单文件影响面，没有全仓依赖图；
- **冲突解决辅助**：merge 冲突会中止，但没有逐块解决工具；
- 虚拟滚动是「最近 200 条 + 展开更早」，不是按视口回收；
- 插件是经典脚本 + 全局注册表，没有模块隔离；但支持运行时挂载/卸载（拔插不需要刷新）。
- 沙箱只有策略层（路径 + 环境变量白名单），没有进程隔离；执行结果会明确标注「未启用进程隔离」。
- PR/Forge 面板未做（没有远端仓库概念）；worktree 面板只做本地列表/新建/删除。

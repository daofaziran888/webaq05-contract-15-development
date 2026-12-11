# 合同审阅编辑台

编辑合同条款，批注风险点与修改建议，保存后可按版本对照审阅结果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

使用 Node.js 22.22.2 或更高的 22.x 版本。

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 条款编辑 | `clause` | 条款编辑 | 条款标题、条款正文、文档编号 |
| 风险标注 | `risk` | 风险标注 | 条款编号、风险等级、风险说明 |
| 修改建议 | `revision` | 修改建议 | 条款编号、原条款摘录、修改后文本 |
| 版本对照 | `diff` | 版本对照 | 文档编号、旧版编号、新版编号 |
| 签约主体 | `party` | 签约主体 | 主体名称、统一信用代码、法定代表人 |
| 审批流转 | `approval` | 审批流转 | 文档编号、审批节点、审批意见 |
| 合同模板 | `template` | 合同模板 | 模板名称、适用类型、默认条款 |
| 谈判记录 | `negotiation` | 谈判记录 | 文档编号、对方立场、我方回复 |
| 签署登记 | `signing` | 签署登记 | 文档编号、签署方式、签署日期 |
| 归档管理 | `archive` | 归档管理 | 归档编号、保存期限、归档位置 |
| 补充协议 | `amend` | 补充协议 | 主合同编号、补充内容、生效条件 |
| 到期提醒 | `expiry` | 到期提醒 | 文档编号、到期日期、续约意向 |
| 争议记录 | `dispute` | 争议记录 | 文档编号、争议条款、当前状态 |
| 见证记录 | `witness` | 见证记录 | 见证编号、见证人、见证日期 |
| 合规审查 | `compliance` | 合规审查 | 文档编号、审查结论、审查日期 |
| 用印登记 | `seal` | 用印登记 | 印章类型、用印日期、用印事由 |
| 案件交接 | `handover` | 案件交接 | 文档编号、交接律师、接手律师 |
| 审阅汇总 | `summary` | 审阅汇总 | 总体评价、关键风险、汇总结论 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `contract-review-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 合同材料流转

从侧栏进入“合同材料流转”。可从条款编辑里整理已核准条款，也可载入示例、粘贴 JSON 或选择本地文件。材料由合同编号、版本、交付对象和带阅览范围的段落组成。审阅记录同时保存经办原件和交付预览；签发后从“签发和归档”下载独立交付件、登记收件回执及归档。交付件只保留明确标为“对方可阅”的段落。当前工作台使用同一浏览器保存经办台账，交付件通过下载交接。收件人可在“交付件查验”中打开下载件并生成回执文件。经办人将回执载入对应签发记录后，可核对回执是否对应同一份正文再归档。收件人也可以选中交付件的一段正文并回传修订。经办人将回传载入原签发件，可创建待审阅的后续版本。已签发件仍供回查。同一交付对象的多份签发件可登记为交接批次。收件人从交接包选择其中一份查阅，回执仍对应具体签发件。

## 生产发布交接

在 `frontend` 中从同一次生产构建拆出公开目录、私有调试资料和交接清单。交接目录可放在项目外。

```bash
INTERNAL_DEBUG=1 npm run build
node scripts/release-set.mjs pack R1 dist ../out/R1
node scripts/release-set.mjs verify ../out/R1
```

部署人员将 `../out/R1/public/` 交给静态站点，两处入口为 `index.html` 和 `desk.html`。`release.json` 与 `private/` 随内部交接保存。排障人员先核对交接清单，再使用 `node scripts/release-set.mjs sources ../out/R1 <公开脚本相对路径>` 查看本次发布的源码清单。故障单已有生产脚本路径及从 1 开始的行列时，用 `node scripts/release-set.mjs trace <交接目录> <公开脚本相对路径> <行> <列>` 核对私有源码位置。`dist/` 是构建中间目录。

内部值班员可用 `compare` 对比两次已校验的发布交接，清单分别显示同路径公开文件和私有映射的增删与变化。用 `locate` 在交接目录的上级目录按生产文件路径及 SHA-256 找候选版本。同一脚本可出现于多个版本，命令会返回所有匹配交接，供值班员结合故障来源核对。

值班员完成公开站点部署后，可用 `deploy` 登记一份指向该交接目录的发布回执。故障单用 `report` 登记实际部署回执、公开脚本及行列，再用 `resolve` 读取私有调试资料并保存定位结果。用一次独立的发布回执区分同一交接包在两个渠道的运行记录。

### 批量办理发布交班通知

一份交接档案就是一个发布批次，批内的每个公开入口（`index.html` 工作台、`desk.html` 现场简报）各有一条交班通知。通知会固定这个入口的回执、入口页面及其脚本/样式的摘要、签认人和签认时间，接班人不必再逐条猜哪个入口已实投、哪个仍在等。工作台与简报可以同属一张部署回执，也可以分别切换；`switch` 只动列出的入口，`availability` 在切换期分别核对两个入口是否仍能用公开地址打开。

```bash
node scripts/release-set.mjs switch <值班档案> prod <发布回执> [index.html,desk.html]
node scripts/release-set.mjs availability <值班档案> [渠道]
node scripts/release-set.mjs account <值班档案> <账号> <viewer|clerk|supervisor|debug-lead> [index.html,desk.html]
node scripts/release-set.mjs batch-open <值班档案> <批号> <交接目录> [index.html,desk.html] [--combined]
node scripts/release-set.mjs batch-continue <值班档案> <批号> [入口] [--late] [--candidate-required]
node scripts/release-set.mjs candidate-approve <值班档案> <批号> <候选交接目录> <调试负责人账号>
node scripts/release-set.mjs notice-sign <值班档案> <批号> <入口> <发布回执> [值班主管账号]
node scripts/release-set.mjs notice-sign-group <值班档案> <批号> <入口:回执,...> [值班主管账号]
node scripts/release-set.mjs batch-hold <值班档案> <批号>
node scripts/release-set.mjs notice-claim <值班档案> <批号> <交班岗账号>
node scripts/release-set.mjs notice-report <值班档案> <故障号> <批号> <入口> <公开脚本> <行> <列> [账号]
node scripts/release-set.mjs batch-show <值班档案> <批号> [账号]
```

`batch-open` 默认分批办理：首张通知只给工作台，简报要再 `batch-continue` 出第二张；加 `--combined` 则一次给出两个入口的通知。交接时工作台已入场、简报候选的私有资料迟到时，原简报继续服务：调试负责人用 `candidate-approve` 在本班补齐并核准候选发布，值班主管可以先用 `notice-sign` 只签工作台的生效通知（沿用原简报回执用 `notice-report` 报简报故障），也可以用 `batch-hold` 留置整组通知，等候选核准后用 `notice-sign-group` 给两个入口一起签新的生效依据。已经生效的通知不能替换；迟到材料只能用 `batch-continue --late` 从原批续办，不能重开批号把工作台通知打掉。交班岗用 `notice-claim` 领到本账号最早能领的生效通知，分批时首张只够办工作台，新简报要等第二张或继续沿用原简报；`notice-report` 只按对应入口的生效通知取摘要。给 `batch-show` 或 `resolve` 带上只许查看工作台的账号时，能核对工作台通知与已办故障，但简报通知、简报故障和候选交接目录（私有调试位置）都不会透出。

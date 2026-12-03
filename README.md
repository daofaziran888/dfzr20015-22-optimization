# 田间巡检记录助手

农技员在田间进行作物长势巡检、病虫害调查和农事记录，支持离线拍摄、GPS定位标记和恢复草稿，返回工作站后同步上传巡检成果。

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
| 地块档案 | `plot` | 地块 | 地块编号、种植作物、播种日期 |
| 田间巡检 | `inspection` | 巡检记录 | 巡检日期、作物阶段、长势评分 |
| 病虫害记录 | `pest` | 虫害记录 | 发现日期、病虫种类、发生程度 |
| 植保措施 | `treatment` | 防治记录 | 药剂名称、施药用量、施用日期 |
| 施肥管理 | `fertilizer` | 施肥记录 | 肥料名称、施肥方式、用量公斤 |
| 灌溉记录 | `irrigation` | 浇灌记录 | 灌溉方式、水量立方、灌溉日期 |
| 生长监测 | `growth` | 监测数据 | 株高厘米、叶片数量、果穗状态 |
| 播种记录 | `sowing` | 播种档案 | 种子品种、播种方式、播种密度 |
| 土壤检测 | `soil` | 检测报告 | 取样地点、pH值、有机质 |
| 收割测产 | `harvest` | 测产记录 | 地块编号、理论亩产、实际亩产 |
| 离线草稿 | `draft` | 草稿箱 | 草稿类型、创建时间、最后编辑 |
| 同步队列 | `sync_queue` | 待同步 | 记录类型、数据大小、创建时间 |
| 设备管理 | `equipment` | 设备档案 | 设备名称、设备型号、购置日期 |
| 任务派发 | `task_assign` | 巡检任务 | 任务内容、执行人员、截止日期 |
| GPS标点 | `marker` | 坐标标记 | 经度坐标、纬度坐标、标记描述 |
| 影像相册 | `photo_album` | 照片记录 | 拍摄时间、拍摄地点、影像描述 |
| 总结报告 | `report` | 巡检报告 | 报告周期、覆盖地块、问题汇总 |
| 离线缓存 | `offline_cache` | 缓存数据 | 数据模块、缓存时间、数据大小 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 `/desk/index.html`（静态页面，源码在 `frontend/public/desk/`，Vite 会原样发布；
Service Worker 预缓存同目录资源，支持离线打开）。使用 HTTPS 或 localhost 首次在线打开。

移动端按**巡检地块**分别保存续办草稿：

- 草稿（笔记、点位名称、坐标、最后编辑时间）以地块编号为键存于 `localStorage`
  （`field-notebook:drafts:v2`），每次输入同步落盘，并在 `pagehide` / `visibilitychange(hidden)`
  时再次 flush；旧版单草稿键 `field-notebook-draft` 首次打开自动迁移。
- 点「保存到本机」时先落 `committing` 保存意图（幂等 `commitId`），再把正式观察写入
  IndexedDB（`field-notebook-v1` / `observations`，主键为草稿稳定 id，重复保存幂等）。
- 刷新或重开时按地块对账（`inspection-core.js` 的 `reconcilePlot`）：正式库有记录 →
  该地块本次巡检为**只可回查的正式记录**，不再出现在未交草稿列表；正式库无记录 →
  恢复为该地块**唯一可续办草稿**，笔记与坐标原样继续填写。
- 每次定位请求绑定 `{ plotId, draftId, requestId }` 令牌；迟到回调只按令牌写回对应地块
  草稿，切换到另一地块填写时不会串坐标；已登记地块忽略迟到读数，可显式「释放定位回调」。
- 支持定位、离线重开及 JSON 导出（含正式登记与全部草稿），数据按设备及站点保留。

核心状态机与路由是零依赖 ESM `frontend/public/desk/inspection-core.js`，桌面页面
`main.js` 只负责 DOM 绑定；同一份实现由 `frontend/src/__tests__/inspection-draft.test.js`
（fake-indexeddb + 可控定位，覆盖 A/B 休眠-重开-迟到回调剧本）与
`frontend/src/__tests__/desk-ui.test.js`（happy-dom 加载真实 desk 页面的端到端流程）覆盖。

```bash
cd frontend
npm test          # 含原有领域规则测试与移动端草稿场景测试
npm run build     # vue-tsc 类型检查 + Vite 构建（public/desk 一并拷贝到 dist/desk）
```

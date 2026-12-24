# AGENTS.md — 项目知识与协作指南（收房租 H5）

> 本文件面向后续在本仓库工作的 AI / 开发者，汇总项目定位、架构、核心规则与注意事项。
> 修改代码前请先通读本文，尤其是「必须保持的不变量」一节。

## 1. 项目定位

- **名称**：`zyj-collect-rent`（收房租）
- **形态**：移动端优先的 H5 单页应用，部署在 GitHub Pages
- **用途**：记录每月房租、水费、电费、燃气费、垃圾清理费、押金，支持：
  - 按月查看 / 按年统计 / 收款状态管理
  - 水 / 电 / 气抄表计算（楼上分表、楼下总表扣减逻辑）
  - 生成文字账单与 Canvas 账单图，分享给租客
  - localStorage 本地持久化 + GitHub 私有仓库云同步（多设备）
- **线上地址**：https://zhouyj-hub.github.io/collect-rent/

## 2. 技术栈

| 分类 | 技术 |
|---|---|
| 框架 | Vue 3（Composition API + `<script setup>`） |
| 语言 | TypeScript（strict 模式） |
| 状态管理 | Pinia（setup store 写法） |
| 路由 | Vue Router，**hash 模式** |
| UI 组件 | Vant 4（全量引入）+ `@vant/touch-emulator` |
| 构建 | Vite 6，`base: './'` |
| 部署 | GitHub Actions → GitHub Pages |
| 数据 | localStorage + GitHub Contents API（无后端） |

## 3. 常用命令

```bash
npm install        # 安装依赖
npm run dev        # 启动开发服务器（--host，局域网可手机访问）
npm run build      # 类型检查（vue-tsc）+ 生产构建
npm run type-check # 仅类型检查
npm run preview    # 本地预览构建产物
npm run deploy     # gh-pages 手动部署（备用方案，主路径是 Actions）
```

- Node 版本：CI 使用 20；本机若 nvm 报 "No active Node.js version"，先 `nvm install 20` + `nvm use 20`。
- 项目目前**没有测试框架**；核心纯函数适合后续用 Vitest 补测。

## 4. 目录结构与职责

```
├── AGENTS.md               # 本文件
├── deploy.sh               # GitHub Pages 手动部署脚本（备用）
├── index.html
├── .github/workflows/deploy.yml  # 推 main 自动构建并发布 Pages（主部署路径）
├── vite.config.ts          # base './'，@ 别名指向 src
├── tsconfig.json           # strict + noUnusedLocals 等严格配置
└── src/
    ├── main.ts             # 入口：注册 Pinia / Router / Vant
    ├── App.vue             # 布局：路由视图 + 底部 Tabbar；初始化 sync store
    ├── router/index.ts     # hash 路由 + 懒加载 404 自动刷新兜底
    ├── types/index.ts      # 数据模型 + 费用/抄表纯函数（核心领域层）
    ├── stores/
    │   ├── rent.ts         # 核心业务 store：CRUD、汇总、持久化、软删除
    │   └── sync.ts         # GitHub 云同步：拉取/合并/上传/自动调度
    ├── styles/main.css     # 全局样式与主题变量
    ├── types/index.ts      # RentRecord 等类型定义
    ├── utils/
    │   ├── bill.ts         # 文字账单文案生成
    │   ├── billImage.ts    # Canvas 账单图渲染（含照片拼贴）
    │   ├── image.ts        # 照片压缩（JPEG dataURL）、blob→dataURL
    │   ├── clipboard.ts    # 文字/图片剪贴板（含降级方案）
    │   ├── base64.ts       # UTF-8 安全 Base64（GitHub API 用）
    │   ├── format.ts       # 金额/时间格式化
    │   └── id.ts           # 记录 ID 生成（crypto.randomUUID 优先）
    └── views/
        ├── HomeView.vue       # 月度记录列表（汇总、滑动删除、分享）
        ├── RecordFormView.vue # 新增/编辑表单（抄表、弥补费等最复杂）
        ├── StatsView.vue      # 年度统计（费用构成、月度条形图）
        └── SyncView.vue       # 云同步配置与手动同步
```

## 5. 数据模型（src/types/index.ts）

### 5.1 核心类型

- `RentRecord`：一条月度收租记录
  - 基础：`id / year / month / tenant / note / paid / createdAt / updatedAt`
  - 费用：`rent / water / electricity / gas / garbage / deposit`
  - 可选：`houseType`（`upstairs` 楼上 / `downstairs` 楼下）
  - 抄表：`meters?: Partial<Record<MeterKey, MeterInfo>>`，key 为 `water / electricity / gas`
  - 楼下专用：`refRange`（楼上用量计算期间）、`waterGasAllowance`（水气误差弥补）、`parkingFee`（停车开门弥补）
  - 软删除：`deleted? / deletedAt?`（同步墓碑）
- `MeterInfo`：`lastReading / currentReading / unitPrice / refUsage / photo(dataURL)`
- `RefRange`：楼下计算楼上用量时选择的起止年月

### 5.2 展示配置（多处共用）

- `HOUSE_TYPES`：楼上（⬆️ 蓝）/ 楼下（⬇️ 金）
- `FEE_META`：房租 / 水费 / 电费 / 燃气费 / 垃圾费 / 押金 的文案、emoji、颜色
- `METER_META`：水表 / 电表 / 燃气表 的单位、对应费用 key

### 5.3 关键计算规则（改代码前务必理解）

- **用量**：`calcMeterUsage = currentReading - lastReading - (refUsage ?? 0)`
  - 楼上：`refUsage` 为空，即 本次 − 上次
  - 楼下（总表）：`refUsage` = 本月楼上用量，即 本次 − 上次 − 楼上用量
- **费用**：`calcMeterFee = 用量 × unitPrice`，信息不全或用量为负返回 `null`
- **单条合计** `recordTotal`：
  - `rent + water + electricity + gas + garbage + deposit − parkingFee`
  - 再减 `waterGasAllowance`，结果取 `max(0, …)`，保留两位小数
  - 注意：`parkingFee` 只在楼下使用；`waterGasAllowance` 是合计层面的扣减项

## 6. 状态管理

### 6.1 rent store（src/stores/rent.ts）

- localStorage 键：`zyj-collect-rent:records:v1`，存 `RentRecord[]`
- 启动时经 `isRentRecord` 结构校验过滤脏数据，`deposit` 缺省补 0
- `watch(records, …, { deep: true })` 自动写回 localStorage；**写失败目前静默吞掉**
- `sortedRecords`：过滤 `deleted` 墓碑后，按 年月倒序 → 租客名（zh-CN）→ updatedAt 倒序
- 查询方法：
  - `recordsOfMonth / monthSummary / yearSummary / feeTotals / availableYears`
  - `findPrevMeter`：同楼层、指定月份之前最近一次某表读数（**与租客无关**，有意设计）
  - `findLatestHouseRecord`：某楼层某年月最新一条（楼下取楼上本月用量）
  - `findPrevHouseRecord`：某楼层指定月份前最近完整记录（带出上次照片）
  - `findDuplicate`：同楼层 + 同年月 + 同租客判重
- 写操作：
  - `saveRecord(draft, id?)`：新增 / 更新，自动 trim 租客与备注，更新 `updatedAt`
  - `removeRecord`：**软删除**，置墓碑，保留在数组中用于同步
  - `togglePaid`：切换收款状态
  - `replaceAll`：云同步合并后整体替换本地数据

### 6.2 sync store（src/stores/sync.ts）

- 配置存 localStorage 键 `zyj-collect-rent:sync:v1`：
  - `owner / repo / branch / path / token / lastSyncAt`
  - 默认值：用户名 `zhouYJ-hub`、仓库 `rent-data`、分支 `main`、路径 `data/records.json`（新设备打开即预填）
- Token 仅存本机浏览器，**不会进入构建产物**；建议只授权单个私有仓库 Contents 读写
- GitHub API：`GET/PUT /repos/{owner}/{repo}/contents/{path}?ref={branch}`
  - 读取：Base64 → UTF-8 解码
  - **坑：文件超过 1MB 时 Contents API 只返回元信息（content 为空、encoding 为 none）**，代码会用 `Accept: application/vnd.github.raw` 二次拉取原文（GitHub 支持到 100MB）；不要删掉这段回退逻辑
  - 写入：payload 结构 `{ version: 1, exportedAt, records: [...] }`，带 `sha` 做乐观并发控制
- **合并规则**（`mergeRecords`）：
  - 按 `id` 对齐，`updatedAt` 较新者整条胜出（last-write-wins）
  - 删除通过墓碑同步，最后操作的一方生效
  - 远端文件不存在时按空数组处理（首次上传）
- 同步调度：
  - 手动 `sync()`：双向合并 + 强制上传
  - 启动后 800ms 静默 `backgroundPull()`：完整同步一次（拉取合并，本地有未上传改动也会顺带写入）
  - 页面切回可见且距上次同步 > 5 分钟时自动拉取
  - 「修改后自动同步」**无条件开启**（配置好同步即生效，无开关）：本地记录变化经 3 秒防抖自动上传；同步进行中的改动会在该轮结束后自动补传
  - `suppressEcho` 防止合并替换本地数据时触发自动上传回声
  - `resetAll()`：清空本机 + 云端全部记录（云同步页「危险操作」，二次确认后调用），是唯一允许不合并直接覆盖云端的路径
- 错误处理：
  - 401/403 → Token 无效或权限不足
  - 409 → 云端刚被其他设备改，提示再同步一次
  - 404/422 → `diagnose404()` 自动区分：仓库不存在/无权、分支不存在（空仓库）、路径不可写

## 7. 路由与页面

路由在 `src/router/index.ts`，hash 模式：

| 路径 | 视图 | Tabbar | 说明 |
|---|---|---|---|
| `/` | HomeView | ✅ | 月度列表，默认当前月 |
| `/stats` | StatsView | ✅ | 年度统计（懒加载） |
| `/sync` | SyncView | ✅ | 云同步配置（懒加载） |
| `/edit/:id?` | RecordFormView | ❌ | 新增/编辑，无 id 为新增 |
| `*` | 重定向 `/` | | 兜底 |

- `App.vue` 中 `useSyncStore()` 的作用是**初始化 store**，注册自动同步监听
- 懒加载资源 404（部署后旧缓存）时，router.onError 会带 `_r` 时间戳自动整页刷新一次

### 各页面要点

- **HomeView**：月份切换、月度汇总（已收/未收）、卡片点击编辑、滑块切换已收、左滑删除、分享（文字 + 账单图）、账单照片分组拼贴
- **RecordFormView**：项目中最复杂的视图；费用直填或按读数计算、上次读数/照片自动带出、楼下可选「楼上用量计算期间」（`refRange`）、水气误差弥补（默认 100）、停车弥补、同月同租客判重提醒
- **StatsView**：年度应收汇总、费用构成（含弥补费负数行）、12 个月条形图
- **SyncView**：GitHub 配置表单、自动同步开关、手动同步、错误提示

## 8. 部署

- **主路径（推荐）**：`.github/workflows/deploy.yml`
  - 推送到 `main` 或手动触发 → `npm ci` → `npm run build` → 发布 Pages
  - 首次使用需在 GitHub Settings → Pages 把 Source 设为 **GitHub Actions**
- **备用路径**：`npm run deploy`（gh-pages 分支）或 `deploy.sh`
- 兼容性设计：
  - `vite.config.ts` 中 `base: './'` 相对路径
  - hash 路由避免 Pages 刷新 404
  - 二者保证项目页（`/仓库名/`）与自定义域名都能直接用

## 9. 代码约定

- TypeScript strict + `noUnusedLocals` / `noUnusedParameters`，不要留未用变量
- 组件统一 `<script setup lang="ts">`
- 路径别名 `@` → `src/`（配置在 vite + tsconfig 两处）
- **领域纯函数集中在 `src/types/index.ts`**（费用合计、用量公式等），视图只做展示与交互
- 工具函数按职责拆分在 `src/utils/`
- 注释与 UI 文案均使用中文，函数注释解释「为什么」而非复述代码
- localStorage / 云端读入的数据都要经 `isRentRecord` 校验后再使用

## 10. 必须保持的不变量（改动前自查）

1. **软删除墓碑不能被清理**：`records` 数组保留 `deleted: true` 的记录，否则其他设备删除会「复活」
2. **所有界面读取必须过滤 `deleted`**：统一走 `sortedRecords` / `recordsOfMonth` 等
3. **`updatedAt` 是同步胜出依据**：任何业务写操作（含 togglePaid、软删除）都必须更新它
4. **同步前必须先拉取合并**：任何 push 都走 `syncCore`，禁止直接把本地数据覆盖云端；唯一例外是 `resetAll()`（用户主动全量清空，云端 git 历史兜底）
5. **路由保持 hash 模式、`base` 保持 `./`**：GitHub Pages 部署依赖这两点
6. **Token 只能存 localStorage**：不得写入代码、构建配置或仓库文件
7. **云端 payload 格式**为 `{ version, exportedAt, records }`，同时兼容解析纯数组（旧格式）
8. `recordTotal` 的扣减口径（`parkingFee`、`waterGasAllowance`、`max(0,…)`）是业务规则，改动需同步更新账单文案、账单图与统计页

## 11. 已知风险与注意事项

- **localStorage 容量（约 5MB）**：抄表照片压缩后 50~150KB/张、以 base64 存在记录里，长期使用会逼近上限；且持久化失败目前静默吞掉，用户无感知。改进方向：照片迁移 IndexedDB、超期清理、写入失败告警。2026-10 实测云端文件已达 1.12MB（8 条记录），raw 拉取已兼容，但 localStorage 5MB 仍是更紧的约束
- **字段级冲突**：合并按整条记录 `updatedAt` 胜出，多设备同时改同一条的不同字段会丢一处；单人错峰使用可接受
- **同步 409 无自动重试**：失败只写入 `lastError`，需手动再点同步
- **墓碑延迟落地会造成「记录突然消失」的错觉**：某设备长时间未同步时，云端已有的删除墓碑会在同步恢复后合并进该设备并隐藏记录（数据仍在，只是被标记删除）。2026-12 发生过一次（6 条 9 月的墓碑在 12 月同步修复后落地）。排查：读云端 JSON 看 `deleted` 与 `updatedAt`；恢复：去掉 `deleted` 标记并把 `updatedAt` 改得比墓碑新后写回，手机下次拉取即恢复
- **Token 安全**：静态站若引入第三方 JS，Token 有被 XSS 读取的风险；保持零第三方脚本纪律
- **`findPrevMeter` 跨租客**：按楼层取上次读数（有意设计），同楼层多租客时会带错
- **无测试**：`calcMeterUsage` / `calcMeterFee` / `recordTotal` / `mergeRecords` / `isRentRecord` 是最值得优先补单测的纯函数
- Vant 全量引入，bundle 偏大；如需优化可改按需引入（内部工具优先级低）

## 12. 相关文档

- 用户侧功能说明、部署细节、同步配置教程：见 `README.md`
- 线上站点：https://zhouyj-hub.github.io/collect-rent/

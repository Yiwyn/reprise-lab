# M9.5｜内部 API、模板工作台与实例维护

**G5**：对使用者呈现的是“选择能力、绑定本地资源、验证业务结果、决定是否启用”四个问题，而不是要求理解包格式或手工复制目录。所有关键拒绝由服务端执行；隐藏按钮不能代替授权与校验。

## W01 · 平台服务契约｜服务代理

建议 `packages/server/src/template-routes.ts` 注册至 `app.ts`，`runtime/src/templates/service.ts` 统一读取和命令，协议从 `protocol/src/templates/` 导出，`web/src/api.ts` 接类型化客户端。下表省略 `/api`。花括号代表若干固定动作，不是任意方法分发。只在平台管理面提供，不给模型或公开对话 API 提供安装入口。

### 身份、并发和结果

- 管理端制作、查看正文、导入、绑定、实验、查看证据、批准及恢复均需对应管理授权；普通对话角色只能按实际访问策略使用已生效场景。管理员身份不等于对每个来源拥有再分发权。每条引用都重新核对工作区、场景代次与授权，不能凭已知 ID 越域。
- 新建需 `requestId`，变更还需 `expectedRevision`，冻结后动作要带 `planDigest`，涉及现场时另带 `expectedHead`，新装用显式 `absent`。确认令牌由服务端生成并绑定操作者、动作、目标、权益范围、变更摘要和到期时间。状态、费用、权限判定、工作区归属和验收结论不得由客户端自报。
- 先授权，再检查 `主体 + 工作区 + 动作 + 资源 + requestId`。同键同内容重放返回原收据和当下状态，不重新收费、发布或创建版本；同键异内容 409。首次执行再检查前提与有效期。一次动作结果未知时先查操作号。只读刷新不能推进业务。异步任务复用事件、取消与进度服务。
- 成功读取 200、新建 201、已受理 202。输入错误 400、未认证 401、禁止 403、找不到或范围不可见 404、冲突 409、过大 413、内容不满足业务规则 422、依赖暂不可用 503。统一脱敏错误 `code, message, field?, reasons[], nextAction?, retryable, operationId?, currentRevision?`。`blocked` 的合法计划预览返回 200，尝试冻结才拒绝。
- 列表 `cursor,limit`（默认 20、上限 100），稳定时间和 ID 排序；游标绑定范围和筛选。摘要、受权详情和下载分离；下载只取不可变发行内容，不接受客户端文件路径。管理页不展示系统真实路径、连接私密字段或封存题明细。

### 最小路由清单

| 方法与路径 | 核心输入 | 输出 / 限制 |
|---|---|---|
| GET `/scenarios/:sid/template-source` | 目标场景及代次 | 源资源、真实归属、可分发状态；不执行工具 |
| POST `/template-drafts` | `sourceRef,selection,publicMetadata` | 创建私有草稿；拒绝对不属本人的来源写入 |
| GET `/template-drafts`、GET / PUT `/template-drafts/:id` | 筛选或完整草稿修订 | 返回来源新鲜度和阻断；写入清掉旧审阅资格 |
| POST `/template-drafts/:id/{inspect,review,release}` | 选材、冻结摘要、权利和逐项审查结果 | 分别返回披露预览、审阅收据、本地不可变发行条目；不上传 |
| GET `/templates`、`/templates/:id` | 工作区、筛选和本地 catalogId | 列表或版本详情；标发行来源和本地可用性 |
| GET `/templates/:id/download` | 已授权的本地发行条目 | 原始固定字节；不得绕过退役状态、再分发授权或外发审查 |
| POST `/templates/:id/{retire,cleanup-preview,cleanup}` | 修订及必要确认 | 退役、列出引用、清理明确的无引用项 |
| POST `/template-inspections` | 上传单文件与请求号 | 受限解析结果及有效期，不注册目标场景 |
| GET `/template-inspections/:id`、POST `.../:id/register` | 检查 ID、摘要、来源确认、谱系选择 | 获取审阅材料或登记；同版本异内容拒绝 |
| POST `/installation-plans` | `operation,catalogId?,installationId?,target,expectedHead` | 创建计划。create 需模板；update 需模板和安装；fork 需已选来源与新 ID；restore 由恢复预览产生 |
| GET `/installation-plans/:id`、PUT `.../:id` | 当前修订、参数、映射、决议、方法选择 | 返回五项预览和失效原因；修改后生成新修订 |
| GET `/installation-plans/:id/options` | 能力键 | 当前允许绑定的本地候选与不可用原因，无自动探测 |
| POST `/installation-plans/:id/{freeze,verify,cancel,reject}` | 冻结确认、验证级别与授权或终止原因 | verify 返回验证与作业引用，取消受切头边界限制 |
| GET `/template-verifications/:id` | 验证 ID | 分层结果、真实成本、未知量、可比性和资格到期时间 |
| POST `/installation-plans/:id/{approval-preview,approve}` | 计划摘要、验收 ID、头前提、短期确认 | 预览不变更生效状态；批准只提交一次，返回操作号 |
| GET `/template-operations/:id` | 操作 ID | 当前阶段、是否已切头、可恢复项、收据和下一步 |
| GET `/installations`、`/installations/:id`、`/installations/:id/history` | 场景、谱系或状态 | 现场头、更新候选、漂移、维护影响、历史操作 |
| POST `/installations/:id/{diff,restore-preview,detach-preview,remove-preview}` | 目标摘要、预期头 | 变更、影响、阻断与确认引用；恢复预览可产生私有计划，不写现场 |
| POST `/installations/:id/{pause,resume,detach,remove}` | 权限、头前提及动作确认 | 紧急暂停不依赖验证；其余重核权限、依赖和预览 |
| POST `/installations/:id/{refresh,post-check,import-methods}` | 精确头、请求号、必要授权 | 只做对应补办，不再创建安装/发布，不绕过已批准的方法清单 |

### 两个可直接做消费者测试的响应片段

```json
{
  "planId":"plan_demo","revision":3,"operation":"create","state":"blocked",
  "target":{"scenarioId":"ops-local","expectedHead":"absent"},
  "blockers":[{"code":"binding_missing","key":"deploy","nextAction":"bind_capability"}],
  "notices":[{"code":"optional_omitted","key":"traffic","effect":"不能判断错误率变化"}],
  "allowedActions":["edit","cancel"]
}
```

```json
{
  "code":"plan_stale","message":"部署查询工具在验证后发生变化。",
  "reasons":["binding_revision_changed"],"nextAction":"review_bindings",
  "retryable":false,"currentRevision":4
}
```

### 错误和动作映射

| 原因 | 前端主操作 | 不得做 |
|---|---|---|
| `disclosure_blocked` | 定位需修改的字段 | 允许忽略后发行 |
| `lineage_collision` | 核对版本和来源 | 自动覆盖同版本 |
| `binding_missing / capability_not_enforceable` | 返回资源绑定或撤销选材 | 用全量能力兜底 |
| `merge_conflict` | 比较并解决冲突 | 默认选择模板内容 |
| `plan_stale / approval_expired` | 刷新差异、重新冻结或验证 | 自动重试审批 |
| `fixture_mismatch / evidence_incomplete` | 查看缺失证据 | 记业务零分或视为通过 |
| `usage_unknown` | 查看费用记录并人工对账 | 隐式重跑 |
| `refresh_pending / recovery_required` | 只刷新或进入恢复说明 | 再次批准/用旧配置接新请求 |

**验收**：服务端路由测试覆盖角色、错误归属、无授权内容下载、过期检查、冲突、重复请求、重启后的请求号查询、迟到作业和所有破坏性动作确认。输出可复用的响应样例、测试字段和前端错误码表。

## W02 · 作者与首次安装体验｜前端代理

建议新增 `pages/TemplatesPage.tsx`、`templates/{Catalog,Author,Inspect,Bindings,PlanReview,Verification}.tsx`。场景设置页放“从模板新建”和“制作模板”，不让用户在两个并行配置中心维护同一实例。已有设计系统、主题、键盘与语言规范统一使用。

### 信息架构

- `/templates`：本地模板库；切换“可用模板 / 制作草稿 / 已安装”。首屏显示名称、用途、发行版、来源核对、必需能力和本地阻断数。无内容时提供“导入文件”“从场景制作”“查看合成示例”。示例清楚标为演示，不能混入真实发布列表。
- `/templates/author/:draftId`：三步制作。① 选资源：真实来源、选中理由、不能带走什么。② 通用化：参数、能力、预览、合成自检和缺口。③ 发行：逐字段审查最终文件、许可、摘要和变更说明。主操作写“生成本地发行文件”，不能让人误以为已上传。未通过处可回到原字段。
- `/templates/import/:inspectionId`：展示来源声明、核对状态、摘要、文本正文、能力列表、自检数量和“不会执行任何内容”。先查看，再决定存入本地或放弃。不要在拖入文件时直接安装。
- `/templates/plans/:id/:step`：`target → bindings → verify → approve`。URL 只带 ID 和步骤，不携带正文、敏感值或确认令牌。刷新从服务端恢复，不自动重发命令。输入存在未保存变动时切步提示；不把审批状态永久写进浏览器。

### 四步首次安装

| 页面 | 重点信息和操作 | 不能继续时 |
|---|---|---|
| 目标 | 新建场景 ID、名称、工作区、发行摘要、模板用途与非目标 | 同名时提示换 ID 或进入对应实例的更新页，不能覆盖 |
| 资源绑定 | 每行“需要 → 本地选择 → 当前状态 → 映射说明”，下方显示最终权限 | 展开缺失字段或不可执行的权限；提供去管理资源和刷新按钮 |
| 差异与验证 | 列出新写资源、复用的本地依赖、排除项、可选方法与成本；显式冻结再选离线或授权验证 | 区别“自检通过，尚未业务验证”和“可以批准”；执行错误给可重试条件 |
| 人工批准 | 看完整目标结论、影响范围、最终允许的工具、复测开销、失效时间 | 只有后端允许时展示确认操作。确认文案如“启用场景 ops-local”，取消不变更现场 |

发布结果显示“已生效 / 刷新待完成 / 复测未运行 / 复测失败 / 恢复待处理”。完成后主操作“在新场景中对话”，另有查看实例、查看安装记录、查看方法草稿。聊天不显示草稿场景。真实验证不可用时可在隔离演示中走完全链，但必须明确“演示验证，不能用于真实启用”。

建议稳定交互 ID：`template-export-inventory`、`template-review-final`、`template-import-file`、`binding-row-<key>`、`plan-effective-tools`、`plan-freeze`、`verification-outcome`、`install-approve`、`install-actual-head`。验证空态、超长文件名、中文、半关闭弹窗、切工作区、慢请求、409、超时、明暗主题、窄屏和键盘。

## W03 · 实例维护与恢复｜前端代理

建议 `templates/{Installation,Compare,Resolve,History,Recovery}.tsx`。路由 `/templates/installations/:id`，从场景详情跳转同一视图。头部优先级：恢复待处理 → 已暂停 → 必需绑定不可用 → 刷新待完成 → 本地定制 → 有新发行版 → 正常。多个状态可并列，主操作按最高优先级选。

1. 顶部区分“来源发行版 1.1.0”“本地安装修订 7”“当前生效资源头”。展示是否有本地编辑、谁维护、最后验证类型和建议动作。切历史只切展示，不改变审批依据。
2. 对比页先列影响数量，再按逻辑键展示原厂基准、本地实况、新发行内容和拟采用结果。窄屏用可切换视图而非强制横向四栏。展示“为什么是冲突”和“接受后会失去什么”，保留本地删除标记。未解冲突、缺能力、过期验证时禁止更新。
3. 示例：“你已把证据顺序改成按时间排列；新版改为按来源排列。请选择保留本地、采用新版，或编辑合并后的内容。”切换决定立即重算影响，下游自检减少要明确说明。禁止批量默认全选接受。
4. 历史页显示更新前实况、变更、验收结论、批准时间、复测和回滚关系。恢复预览明确将恢复的本地内容、无法恢复的授权、仍会保留的独立资源。按 E03 将“暂停”“恢复上一状态”“解除维护”“移除未使用实例”分开，不共用泛化确认框。
5. 提供异常恢复路径：请求超时先查操作号，刷新失败只重试刷新，清理失败只重试清理。两个标签页并行操作，后到响应不能覆盖新界面；未完成请求切场景时取消订阅并忽略迟到数据。409 后保留本地输入，显示需要重新决议的项目。

**G5 签收**：从制作、导入、缺依赖、补绑定、验证、批准到新会话走完一次；更新冲突、恢复时现场已改、重复按钮、取消、刷新失败、退役、解除关系各独立演示。保存受控数据截图、操作步骤、服务端结果和最终资源摘要；不能以截图证明资源真的切换。

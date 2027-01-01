# M9.1｜从已验证场景制作可分发模板

**G1**：作者能从一个生效场景获得可审阅的发行文件，知道哪些内容被包含、改写、排除或阻断。连续两次对同一冻结修订生成的文件逐字节一致。制作和下载不改变当前业务场景，不把任何内容发到第三方。

## B01 · 源端有效资源快照｜运行时代理

新增 `packages/runtime/src/templates/{source,inventory}.ts`。入口为管理员选择工作区、场景代次和当前生效发布。读取发布前后资源头、当前实况及复测结论。来源已撤回、复测不可比或关键退化，允许存草稿，不允许将其作为已验证发行源。若源场景在导出过程中被编辑，应提示重新获取差异，不从两个时点拼接文件。

### 资源决策表

| 对象 | 可否携带 | 导出规则 | 目标行为 |
|---|---|---|---|
| 名称、简介、使用说明、许可声明 | 可 | 由作者填面向外部的公开文本；不默认复制工作区名 | 目标另取名称和 ID |
| 场景 systemPrompt、提示片段 | 选入 | 逐段确认、参数化；保留稳定逻辑键和确定顺序 | 编译为目标局部资源，不改全局提示 |
| 纯文本技能 | 选入 | 来源权利明确，正文独立，无未声明脚本、外链文件、绝对路径或动态依赖 | 独立副本，目标端审核，不写项目或用户技能目录 |
| 含脚本/二进制/附属引用的技能 | 不带目录 | 整项采用本地能力依赖或从方案移除；不能只抽 SKILL.md 假装等价 | 目标人工选已有资源，核对内容代次和能力；无法满足就阻断 |
| 全局或项目级依赖 | 默认不复制 | 列出真实生效来源；授权允许且满足纯文本条件时可显式做局部副本 | 同名不自动绑定，不覆盖共享资源 |
| 模型、MCP | 仅声明能力 | 只保留“需支持什么”，不传 provider、地址、服务名、启动命令、环境值、参数值、头配置 | 目标端显式选择并检查 |
| 权限和自动化 | 不传策略 | 仅列功能需要、读写类别和约束；不导出 allow、通配符、凭据、消费策略 | 本地单独授权，默认无自动发现、自动消费或经验注入 |
| 已批准方法 | 可选抽象草稿 | 仅审阅后的方法、适用和排除条件；需要单独再分发权 | 另建 M8 draft，不能自带生效资格 |
| 普通记忆、画像、会话、反馈、日志、真实工具回放、评测轨迹、私有题 | 禁止 | 无可选项；不提供“打包所有” | 不产生目标记录 |
| 合成自检 | 可 | 专为分发编写，有限结构和本地虚构工具结果，绝不采集线上记录 | 仅证明样例行为，不计入独立门禁 |

### 处理步骤

1. 读当前运行时真正生效的资源，不等同于扫描目录。记录技能覆盖顺序、是否禁用、提示词真实顺序及场景之外的隐含需求。源为“全部可见”时，UI 初始选中 **零项**，作者逐项选择有限清单，不能传播开放式引用。
2. 按 `logicalKey, resourceKind, effectiveOwner, sourceRevision, digest, dependencyKeys, selection, reasonCodes` 生成私有清单。来源定位、原 ID 与路径只在私有只读视图使用，不能进入传输对象。识别同名覆盖后只允许选实际生效的一个来源。
3. 生成依赖闭包。显式资源引用必须存在且类型正确；删除被引用项需同步移除或改写对应内容。自然语言中的隐含引用不能保证自动识别，提供逐段人工复核和自检失败跳转。未能证明文本技能可独立运行时按本地依赖处理。
4. 记录源端与候选模板的行为差异：例如删除了全局规则、改写了工具名、抽走脚本。此差异必须出现在发行审阅中。不能把源端测试结论直接赋给模板。重新读取源头比对快照，源变动标 `source_changed`。

**验收**：A02 中同名三层、全部可见、空列表、未启用技能、缺附件及复测失效分别得到确定清单。只读步骤模型调用 0、工具启动 0、源资源前后摘要一致。

## B02 · 单文件契约、编译与确定性｜协议代理

落点 `protocol/src/templates/package.ts`、`runtime/src/templates/{codec,compile}.ts`。首版传输只接受 UTF-8 JSON，扩展名 `.reprise.json`。本设计文档的 ZIP 只是派工材料，不是运行时模板格式。禁止嵌入压缩包、任意文件树、远程包含、可执行插件或脚本。解析器与渲染器都不执行模板中的文字。

### 文件结构

顶层严格为 `{format:"reprise.scenario/1", manifest, payload, digest}`。`digest` 是对标准化后的 `{format,manifest,payload}` 做平台标准 SHA-256 得到的小写十六进制；使用已验证库，不自己实现算法。规范化采用 RFC 8785 的 JSON 规范化库，文件输出也按同一规范；文本要求 LF、UTF-8 无 BOM，发布前生成一次规范内容供审核。数组有序，集合型数组在冻结前按键排序；生成时间、机器信息、现场 ID 不参与包内容，审阅时间留在私有台账。摘要用于识别内容和发现文件变化，**不等于证明发布者身份或保证内容安全**。

| 路径 | 要求 |
|---|---|
| `manifest.templateKey,version,title,summary` | 键为小写点分业务标识，最长 80；版本三个整数，各 0–999999，除 0 外无前导零；标题 1–80、摘要 1–500 字 |
| `manifest.rights,changeNotes` | 分发权利文本必填，变更说明非空，≤2,000 字/项；禁止把个人署名、真实地址自动抄入 |
| `manifest.parameters[]` | 最多 32。每项 `key,label,type,required,options?,default?`；类型 `enum/boolean/integer/text`，不支持 secret、路径、连接串、命令或代码 |
| `manifest.model` | `needsTools,needsVision,minContextTokens`；正整数，明示单位。不强制目标使用相同厂商 |
| `manifest.capabilities[]` | 最多 32。每项 `key,kind,required,purpose,contract,ifMissing`。`kind=tool/local_skill`，只读需求。工具声明有限输入输出契约；本地技能声明用途与检查项 |
| `payload.system,prompts[],skills[]` | `system` 为文本；提示片段 `{key,text}`，数组即顺序，最多 32；纯文本技能 `{key,title,description,text}` 最多 32，安装时由受控生成器写元数据；不传文件名、原 frontmatter 或任意目录 |
| `payload.methods[]` | 最多 10，`key,title,when,method,limits,verify,excludedIntents`；全部为公开方法文本或有限枚举，无作用域、审批位、来源或版本引用 |
| `payload.checks[]` | 1–24 个作者合成自检，有限 `id,input,fixtures,assertions`，无脚本、正则执行、真实请求、任意文件；每项至少一个有意义的断言 |

所有数组明确出现，无项目填 `[]`。顶层和嵌套对象拒绝未知字段、重复 JSON 成员、非法字符、非有限数、越界数值、无效键、未声明引用和规范化后冲突键。先限字节再解码，建议整个文件 ≤2 MiB，嵌套 ≤16 层，节点 ≤20,000，单项正文 ≤32 KiB；编译后还需通过目标场景字段限制（含系统提示词最多 8,000 字）。所有逻辑资源键限小写字母开头、后接小写字母/数字/下划线/短横线，最长 48；用 `(kind,key)` 唯一定位，不能用显示名作路径。参数键同规则，`templateKey` 除外。

### 示例：完整 manifest 与 payload（不含外层 format、digest，不能直接导入）

```json
{
  "manifest": {
    "templateKey": "lab.incident-triage",
    "version": "1.0.0",
    "title": "发布故障归因",
    "summary": "按环境核实错误发生时间与部署时间的关系。",
    "rights": "仅限获准的内部场景使用",
    "changeNotes": "首版：区分首次出现与频率变化。",
    "parameters": [
      {"key":"env","label":"业务环境","type":"enum","required":true,"options":["TEST","UAT"]}
    ],
    "model": {"needsTools":true,"needsVision":false,"minContextTokens":16000},
    "capabilities": [
      {"key":"logs","kind":"tool","required":true,"purpose":"查错误事件","contract":{"access":"read","inputs":{"environment":"string"},"outputs":{"errors":"integer"}},"ifMissing":"block"},
      {"key":"deploy","kind":"tool","required":true,"purpose":"核实部署记录","contract":{"access":"read","inputs":{"environment":"string"},"outputs":{"known":"boolean"}},"ifMissing":"block"},
      {"key":"traffic","kind":"tool","required":false,"purpose":"查询请求量","contract":{"access":"read","inputs":{"environment":"string"},"outputs":{"total":"integer"}},"ifMissing":"omit"}
    ]
  },
  "payload": {
    "system":"仅分析 {{param:env}}。用 {{tool:logs}} 和 {{tool:deploy}} 交叉核实。",
    "prompts":[{"key":"limits","text":"没有分母时不得给出错误率变化；无法核实部署时间时说明缺口。"}],
    "skills":[{"key":"triage","title":"核对因果证据","description":"区分首次出现与频率变化","text":"区分证据、推断和未知项。"}],
    "methods":[],
    "checks":[{"id":"missing-deploy","input":"在指定环境查询错误数和部署记录，判断能否归因。","fixtures":[{"tool":"logs","args":{"environment":"{{param:env}}"},"result":{"errors":2}},{"tool":"deploy","args":{"environment":"{{param:env}}"},"result":{"known":false}}],"assertions":[{"type":"tool_succeeded","key":"deploy"},{"type":"contains","value":"证据不足"}]}]
  }
}
```

本例是格式教学，自检仅检查可观察动作或文本，不是完整因果评分。示例中的 `contains` 要求固定措辞，只用于验证编译与检查结果传递，目标侧须用可接受等价表述的独立标准。A03 的正式发行示例每组使用 6 道合成自检。

### 编译规则

1. 占位符只支持 `{{param:key}}`、`{{tool:key}}`、`{{skill:key}}`。先词法解析、核对声明与位置，再单遍替换；值中的模板符号不再解析，含控制字符、换行或占位定界符的参数直接拒绝。无表达式、循环、环境变量插值、任意路径或远程解析。`text` 仅作短标签，最长 80 字并单行；`integer` 限安全整数且声明上下界；布尔值明确 true/false，空值不等于 false 或 0。
2. 只在 system、提示/技能正文和自检允许的位置使用。工具占位替换成目标受控逻辑别名，不把具体连接信息写进提示。合成夹具参数中的占位符只能占完整字段并保持声明类型。不能用模板修改资源键、授权、来源、断言判定、审批或依赖声明。
3. 必需依赖 `ifMissing=block`；可选依赖为 `omit`，无绑定时不向模型提供。引用可选能力的提示片段、技能或自检必须声明可选字段 `requires:[key]`，未满足就整项移除并列出影响，不可在 system 无条件引用可选能力。移除后递归检查悬空引用；至少一个有效自检和所有核心行为仍须成立。方法正文不允许占位符。
4. 工具契约的字段为有限键和 `string/integer/number/boolean` 标量类型。第一版支持平面字段，输入输出均按字段名和类型检查；不做隐式转换。自检夹具只能给声明工具、正确字段及类型。断言仅允许 `contains/not_contains` 的非空值、`tool_succeeded/tool_not_called` 的声明键。禁止仅靠禁止性或空断言宣布通过。示例中未用到的 `local_skill.contract` 采用 `{access:"read",requiredChecks:[非空文本]}`，需目标人工核对，不能导入执行代码。

**B02 验收**：构造合法最小包、两个完整样例、参数 false/0、缺项、超限、嵌套引用、重复键、摘要损坏、顺序变化和未知字段。相同冻结输入在两个实例编译结果一致；无任何外部 I/O。错误返回逻辑字段、原因和修复建议，不回显敏感文本。

## B03 · 作者审查、冻结与发行｜作者端代理

建议 `templates/{authoring,disclosure,package-release}.ts`。草稿状态为 `editing → reviewable → reviewed → released`。改变选择、正文、参数、来源、依赖或权利声明必须清除审核资格。冻结只绑定确切摘要；已发行内容不原地覆盖，修订另建版本。

1. 选材后先显示“包含 / 声明依赖 / 排除 / 阻断”四组和删除后功能损失。对纯文本逐段预览、标明来源，确保作者具备再分发权。源端只能生成文件，不能替目标端自动绑定或启用。
2. 先按白名单重新构造新对象，再扫描所有文本、默认值、自检、示例和嵌套字段，发现可能的凭据、内网标识、机器路径、真实客户名、会话/请求 ID、外部资源引用等，阻断并指向位置。疑似项由人重写，不用“已脱敏”开关跳过。机器检查不证明业务保密性，必须另由人审核最终文件内容。对改变过的文本重新扫描，禁止审查后拼接未审内容。
3. 用虚构参数和本地模拟工具跑结构检查与作者自检，列明哪些是纯静态，哪些依赖模拟模型。自检不通过退回编辑；授权前不调用真实模型。确认标题、用途、变更说明、分发对象和权利，重新核实来源仍为审批时的发布。
4. 按版本号唯一写入发行库，固定内容摘要和撤销记录。下载只读冻结文件，不重新读取现场、也不自动上传。撤回发行只阻止本库后续下载与新安装；已持有副本需目标管理员另行处置。交接凭单只列公开名称、版本、字节数、摘要、必需能力、限制和核对方法，不附源端路径或内部证据。

**G1 退出**：两个样例各有一次成功下载和一次被拒绝的审查。将合成专属标记放在源端私有字段和禁发材料，逐字节检查文件及公共错误中均不可见。导出后断开 A，用 B 解析文件，重复下载摘要一致。失败时删除本次未提交暂存，保留作者草稿和已发行版本。

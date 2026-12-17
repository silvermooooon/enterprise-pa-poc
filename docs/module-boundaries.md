# Enterprise PA 模块职责与开发入口

先读[产品原意与总体架构](enterprise-pa-design.md)。本文对应当前可编译的结构，给每个后续功能指定落点、依赖方向和最小验收场景。R1 至 R11 沿用设计基线的编号。

当前有两个入口。**新增企业能力从 Go 的 pa-local 组合入口及 VM Runtime 开始**。旧 Web UI 与 TypeScript control-plane 继续运行已有 PoC，以便对照迁移。两条路径不互相转发，VM 服务不可用时新路径返回失败。新增模块无需全部部署成服务。

**模块评审稿**　[01 持久调度与唤醒](modules/workflow.md)规定等待和投递的责任。[02 前后台与任务委派](modules/delegation.md)规定何时委派、复用个人流程、怎样交付成果及[如何观测与治理](modules/delegation.md#ops)。[03 Memory](modules/memory.md)管理证据、版本与失效。[04 异步确认与工作流建议](modules/confirmations.md)区分邀请、起草、保存及正式审批。[05 Dreaming](modules/dreaming.md)按分区和处理器整理个人工作经历和项目长期经验。[06 原始记录与回放](modules/journal.md)独立保留历史，供授权分析反复读取。界面只参考 Orca 实机。下图显示已实现路径，评审稿中的异步接口尚未落地。

## 1. 运行路径

```text
用户端 enterpriseClient
  └─ Go gateway                 解析连接身份、白名单操作
       ├─ im.Client             普通消息，场内适配，未配置时返回 501
       ├─ work.Service          发起、执行、批准、查询
       │    ├─ access.Directory     当前成员及角色
       │    ├─ work.Store.Commit    事项版本、操作者、待投递事件
       │    └─ work.Executor ────────────┐
       └─ 即时对话 ────────────────────────┤
                                     dispatch.Service
                                       ├─ access.Directory
                                       ├─ worker.Catalog
                                       └─ run.Transport
                                            └─ 本地 sandboxd 或场内 VM 适配
                                                 └─ VM 内 TypeScript Runtime
                                                      ├─ contracts / memory / workspace
                                                      └─ loop → agent-core → 模型及获准工具

独立消费路径    workflow.Outbox → workflow.Deliver → workflow.Engine → Temporal
```

本地验证使用模拟模型、演示身份和进程内事项库。最后一行已定义接口，投递器有独立测试。pa-local 没有启动它，也没有承诺重启恢复。当前不提供企业 IM、生产身份、持久工作流或真实知识库。

## 2. 按职责查找代码

### Go 业务和控制

| 负责什么 | 入口与稳定边界 | 不应进入此模块的逻辑 |
|---|---|---|
| 进程装配 | [cmd/pa-local](../go/cmd/pa-local/main.go) 构造本地实现。场内用已有 Go 服务的装配入口 | 业务条件、模型调用 |
| 用户操作 | [gateway](../go/internal/gateway/http.go) 接受 Authenticate，逐操作解码，分别转交 IM、聊天和事项服务 | 读取模型上下文、直接透传 IM API、接受请求体声明的用户身份 |
| 身份与角色 | [access.Directory](../go/internal/access/access.go) 裁定某人在某一 Room 以某个角色能否执行特定动作 | 决定事项流转、拼接提示词 |
| 消息 | [im.Client](../go/internal/im/port.go) 发送、补读确认消息、按受众发布。适配端必须验证会话权限并映射群与 Room | 从聊天文本推定审批、把原生凭证给客户端 |
| 事项和审批 | [work.Service](../go/internal/work/service.go) 持有 Policy 快照，检查状态与工件，要求 Store 原子提交，借 Executor 委派 | 调用具体 VM 驱动，按收到卡片的顺序决定审批 |
| 专业能力 | [worker.Catalog](../go/internal/worker/worker.go) 解析版本、说明、基线及当前授权工具 | 常驻进程、成员个人密钥、自动扩大权限 |
| Journal | [事件段](../go/internal/journal/segment.go)按分区封装与复原原始字节，当前只验证本地格式 | 解释工作含义、授予分析权限、把控制面普通日志当作历史 |
| Dreaming | [处理器](../go/internal/dreaming/processor.go)按独立进度准备增量或回填。[工作识别](../go/internal/dreaming/recognition.go)核对系列和凭据。[个人](../go/internal/dreaming/personal.go)关联请求与当前验收，[项目](../go/internal/dreaming/room.go)按策略和受众区分讨论与正式依据。尚未在 pa-local 装配 | 写入正式偏好或审批，跨模式合并来源，在控制面运行模型 |
| 工作流建议 | [suggestion](../go/internal/suggestion/policy.go) 根据已完成任务的结构化元数据与提醒历史判断资格。尚未在 pa-local 装配 | 读取会话、自动整理、决定是否保存或执行、自己发送通知 |
| 可靠调度 | [workflow](../go/internal/workflow/ports.go) 定义持久事件、待投递队列、计划和 Temporal 客户端边界。参见 [Workflow 详细设计（评审稿）](modules/workflow.md) | 在工作流历史中写入私聊和工具原文，另造计时服务 |
| 运行派发 | [dispatch.Service](../go/internal/dispatch/service.go) 解析当前授权、组装请求、施加预算、检查回执和返回资格 | 解释提示词、调用模型、替事项宣布批准 |
| VM 协议与实现 | [run](../go/internal/run/contract.go) 定义请求和回执。[sandbox](../go/internal/adapters/sandbox/transport.go) 对接本地 VM，按成员复用个人 VM，协作按尝试使用临时独立 VM | 将平台报文、地址、执行文件路径泄漏给产品接口 |
| 开发用实现 | [local](../go/internal/adapters/local/) 的固定成员、演示 Worker、内存库 | 作为场内身份或持久化默认值 |

### TypeScript 客户端和执行

| 模块 | 稳定边界 | 后续接入位置 |
|---|---|---|
| [Web 客户端](../ts/packages/web-ui/src/enterprise.ts) | 只持 Gateway 连接凭证。个人和 Room 使用显式接口 | 由组件调用该客户端。原有 App 还在使用 PoC API |
| [contracts](../ts/packages/contracts/src/run.ts) | 严格校验 VM 请求，区分 personal、room、worker 三种执行身份。产品只有个人和合作两种模式 | Go 和 TS 同时变更协议时用真实跨语言验证检查兼容 |
| [runtime](../ts/packages/runtime/src/runtime.ts) | 组装本次上下文，注入模型、记忆读取和工作区，控制调用步数、时限、取消和资源释放 | 真实 VM 入口替换 [local/guest.ts](../ts/packages/runtime/src/local/guest.ts) 的模拟实现 |
| [loop](../ts/packages/runtime/src/loop.ts) 与 [agent-core](../ts/packages/agent-core/) | PA 适配层保留历史与模型原始响应。本地核心负责通用推理与工具参数校验 | 企业策略放在适配层之外，源码升级保留[第三方声明](../THIRD_PARTY_NOTICES.md) |
| [model](../ts/packages/model/src/) | 模型类型与已有兼容客户端，支持旧 PoC 复用 | 模型网关、流式事件、费用、引用、推理项回放 |
| [memory](../ts/packages/memory/src/recall.ts) | 先限定可查分区才检索。个人只查个人与本轮，协作只查获准 Room、当前角色与本轮，专业执行另查匹配的 Worker 版本。拒绝分区错配和未生效结果，按预算只取版本引用与摘要 | 由存储服务先按委托和资料权限过滤，再接 pgvector。后续写入和发布单独授权 |
| [workspace](../ts/packages/workspace/src/workspace.ts) | 每次尝试独立打开、清理副本，提供具名工具，Runtime 只暴露授权交集 | 增加项目基线检出、工件提交、检查点和版本控制 |
| [tools](../ts/packages/tools/src/) | 从旧路径拆出的网页工具与来源处理 | 后续分别迁移浏览器、文件、执行、搜索与连接器。工具执行端需要核对当前授权 |

`npm run verify:enterprise` 检查 TS 源码导入和 Go 内部包依赖。目标路径不得反向导入旧 control-plane，业务域不得导入本地适配，浏览器不得导入 VM 执行逻辑。检查会覆盖静态导入，无法替代进程和数据隔离验证。

### 观测与治理

[ActivityFeed](../go/internal/gateway/activity.go) 只从 Gateway 成功的 PA 操作生成租户内用户假名和动作。[ModelCallFeed](../ts/packages/runtime/src/observation.ts) 记录新 VM Runtime 每次模型调用的耗时、结果和可用的 Token 计数。两处都由装配端按需注入，默认关闭。各进程自行消费有界缓冲，丢弃数独立可查，当前没有跨进程导出。授权、预算及业务审计不能依赖这些事件。

后续模块评审须列出成功证据、观测口径与敏感字段、限制及其执行位置、依赖不可用时的行为、恢复和回滚办法。无需每个模块自建统计系统。

## 3. 三条可执行路径

- **即时对话**　个人请求和 Room 请求经过同一派发器，后者必须给出有权使用的角色。当前两者都不授予执行工具。无工具的模型调用也在 VM 内运行。
- **演示事项**　创建时绑定规则版本与角色。执行时以期望版本取得任务，状态从 ready 进入 running。专业 Worker 在独立 VM 创建空白临时目录，用唯一获准的 workspace_status 工具报告目标基线。它没有检出或修改真实项目。返回的文本和 SHA-256 摘要构成演示工件，进入 awaiting_approval。任一获准审批人对匹配的版本与摘要提交一次决定后进入 approved。批准不等同于已发布。未知、耗尽预算或不匹配的回执进入 needs_review，不能直接重跑。
- **普通消息**　只交给 IM 客户端。未接入时明确拒绝该操作，不启动模型或事项。投递、受理、批准和发布是不同事实。

本地私有协议通过 sandboxd 传入 JSON 文件和运行包，Node 在 Guest 中执行并返回 JSON 回执。该适配只用于本地演示。场内实现应由可信服务传入短期授权及受控输入引用，在 VM 侧验证后装配，不能把用户提交的 JSON 视作可信授权。当前应用使用同步调用，一分钟派发上限，最多四次模型调用，单次 Guest 命令最多 45 秒。超时不证明外部动作失败。

## 4. 本地运行

需要仓库已有的 Go、Node 与 npm 环境。以下均从仓库根目录开始。macOS 的 Unix 套接字有路径长度限制，示例使用较短临时目录。

```sh
(cd go && TMPDIR=/tmp go test ./... && TMPDIR=/tmp go test -race ./internal/...)
(cd ts && npm ci --ignore-scripts && npm run typecheck && npm run verify:enterprise)
(cd ts && npm run build && npm run build:runtime)
```

本机 Apple Silicon 已按 [README](../README.md) 准备签名的 sandboxd 与 Linux 镜像后，运行完整新路径。命令会启动临时 Go 服务和真实 VM，生成三个一次性本地会话，完成验证后关闭进程。可用 PA_SANDBOXD_BIN 和 PA_GOLDEN_DIR 指向已有产物。

```sh
(cd ts && npm run verify:enterprise:vm)
```

手工调试时先启动独立的本地 sandboxd。只在本地使用测试身份，三个环境变量需分别设置不同的临时随机值。请勿传入企业令牌。第二个终端执行下列 Go 命令，端口默认为 18091。配置参数见 [pa-local](../go/cmd/pa-local/main.go)。

```sh
TMPDIR=/tmp ./bin/sandboxd --listen 127.0.0.1:18080 --golden-dir "$PWD/data/images/golden" --work-dir "$PWD/data/pa-local"
```

```sh
export PA_LOCAL_ALICE="$(openssl rand -hex 24)"
export PA_LOCAL_BOB="$(openssl rand -hex 24)"
export PA_LOCAL_CHEN="$(openssl rand -hex 24)"
(cd go && go run ./cmd/pa-local)
```

Alice 担任 project 的 lead 和 developer。Bob 与 Chen 担任 reviewer。使用 Bearer 连接凭证访问本地 /pa/v1 下的操作。具体可运行调用见[跨组件用例](../ts/verify/verify_enterprise_vm.ts)。

| 路径 | 输入 | 返回 |
|---|---|---|
| POST /personal/turns | input | 本次运行结果 |
| POST /rooms/{room}/turns | role、input | 受限协作回答 |
| POST /rooms/{room}/items | goal | 事项和版本 |
| GET /rooms/{room}/items/{id} | 查询参数 role | 获准的事项状态和候选结果 |
| POST /rooms/{room}/items/{id}/execute | revision | 候选版本、内容与摘要 |
| POST /rooms/{room}/items/{id}/approve | revision、artifact | 签署人与新状态 |
| POST /conversations/{conversation}/messages | id、text | 场内消息引用，默认 501 |

## 5. 后续可以独立开发的任务

| 任务 | 从哪个边界开始 | 最小验收 |
|---|---|---|
| R1、R7 平台传输 | 实现 run.Transport，按需扩展受理、查询、进度和取消。把公司统一请求体转换限制在适配器 | 个人纯对话和协作委托均在正确 VM 内，断流不重做，服务不可用不切换到共享推理 |
| R2、R4 企业权限 | 替换 access.Directory 与 Gateway 身份源，关联事项和工件可见范围 | 成员调岗后旧凭证、订阅、卡片、工具及索引权限失效 |
| R3、R7 聊天和前端 | 实现 im.Client，区分确认消息与命令。Web UI 按模式切换客户端与历史 | 普通消息不唤醒全群，重复回调和补拉只受理一次，不向客户端提供原生 Token |
| R4、R6 事项持久化 | 实现 work.Store 与 workflow.Outbox，补操作号、证据和正式审计记录 | 版本、授权、决定与待发事件同事务生效，崩溃后可核对并恢复 |
| R6 Temporal | 实现 workflow.Engine，增加独立消费进程、持久等待、定时计划和退回分支 | VM 休眠仍可触发，补跑按计划策略，过期计时器不推进新版本 |
| R11 Journal | 接入持久接收、S3 清单、历史回放、删除治理和恢复核对 | 原消息、修订、实际运行输入与交付可独立还原，损坏或缺失有标记，热缓冲有硬上限 |
| R2、R4、R9、R11 Dreaming | 接入确认消息、任务事实与独立增量批次。个人与项目各用自己的策略和权限 | 三轮追问只计一件工作，撤销后可重算。项目能在角色更替后继续，不触发任何个人邀请 |
| R2、R5 记忆 | 接入受限读写、确认发布和撤销，后台整理复用相同分区 | 私密合成标记不进入协作候选、模型和日志，继任人只看到获准经验 |
| R5 工作区与 Worker | 替换演示 Catalog 和 Workspaces，持久化项目工件与检查点 | 两人并行不覆盖，删除 VM 后可从获准版本恢复，冲突必须重新验证 |
| R1、R8 Runtime | 接企业模型、对话历史、预算、浏览器接管、受控工具和长任务 | 不同领域真实任务能改向、取消、给出证据，记录耗时、调用次数和费用 |
| R9 异步确认 | 将个人 Dreaming 的独立完成记录接入 suggestion，持久化受众、修订与决定，列表与聊天共用同一条记录 | 多端重复确认只启动一次整理。拒绝或忽略不生成流程草稿，偏好确认前保持原值 |
| R9 前后台与流程 | 分开执行身份和空间，委派个人任务，按版本复用定义 | 做周报期间可继续聊天、改向和取消。相同周期的有效任务可查询 |
| R10 运行治理 | 接入有界采集、用量对账、受控动作审计和停派开关 | 可区分用户活动和系统唤醒，能发现统计丢失，停派不妨碍核对在途动作 |

内网依赖沿用已有 Go 模块及 npm 锁文件。新入口直接声明锁中已有的 esbuild 0.28.2 为开发依赖。Nexus 需提供对应构建平台的 @esbuild 二进制包。编译后的本地 Guest 包使用 Node 内置模块和项目源码，无需在 VM 内安装 npm 包。Temporal SDK、内网 OpenIM、Substrate、pgvector 驱动均未作为本轮已接入依赖。

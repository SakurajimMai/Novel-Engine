# Novel-Engine 本地后端

Python 3.10+，仅标准库。domain.py 负责记录规则，application.py 协调用例及端口，backend.py 装配 SQLite、检索、审计、模型与宿主。面向可信本机单作者，整库 JSON 事务与完整快照适合小书库。未开放网络服务。禁止把模型或不可信客户端接到作者标准输入。

## F09 检索与组稿

`search` 仅查询获授权作品的正式快照，默认最新。指定 `version` 时，关键词索引、记录和来源章顺序均取自该版本。越权返回 `DENIED`，无效版本返回 `INVALID`。

省略 `recent` 保持原检索顺序和类型范围。传入 `recent=N` 时，在满足其他筛选条件的摘要中，按来源章卷号（默认 1）、章序从大到小取前 N 条，同章按摘要 ID 升序。每条摘要保留来源章 `source` 和引文 `quote`。

选定范围后逐条扣除记录 JSON 字符数，`budget` 默认 10000。放不下的记录 ID 列入 `omitted`，继续尝试下一条。范围外的记录不计入省略项。`sources` 按 `records` 顺序列出实际入选的记录 ID。无匹配时三个数组均为空。`recent` 和 `budget` 必须为非负整数。

## 运行

```sh
python3 -B -m unittest -v
python3 -B backend.py novel.sqlite staff.example.json
```

用临时空库逐行发送 JSON。用响应的 book、draft、preview 替换 BOOK、D、HASH，核对差异后由作者发送 approve。每次新操作使用新 key。

```jsonl
{"contract":1,"op":"hello"}
{"contract":1,"op":"create","base":0,"key":"1","params":{"title":"示例","genre":"幻想"}}
{"contract":1,"op":"propose","book":"BOOK","base":0,"key":"2","params":{"changes":[{"type":"chapter","id":"c","order":1,"text":"春雨来了。"},{"id":"s","type":"summary","text":"春雨","source":"c","quote":"春雨"}]}}
{"contract":1,"op":"approve","book":"BOOK","base":0,"key":"3","params":{"draft":"D","preview":"HASH"}}
{"contract":1,"op":"search","book":"BOOK","params":{"version":1,"source":"c"}}
{"contract":1,"op":"search","book":"BOOK","params":{"version":1,"recent":3,"keyword":"雨","budget":500}}
```

继续使用上面的作品。用最新响应的 task、step、ticket 替换 TASK、STEP、TICKET。暂停后可退出并用原命令重启，从 checkpoint 取新票据再恢复。用 export 返回的 package 和 checksum 替换 PACKAGE 和 CHECKSUM。替换时保留 JSON 类型，STEP 为整数，PACKAGE 为对象，均要去掉占位符的引号。

```jsonl
{"contract":1,"op":"start","book":"BOOK","base":1,"key":"4","params":{"target":"c","goal":"续写雨景","mode":"append"}}
{"contract":1,"op":"pause","book":"BOOK","base":1,"key":"5","params":{"task":"TASK","step":"STEP","ticket":"TICKET"}}
{"contract":1,"op":"checkpoint","book":"BOOK","params":{"task":"TASK"}}
{"contract":1,"op":"resume","book":"BOOK","base":1,"key":"6","params":{"task":"TASK","step":"STEP","ticket":"TICKET"}}
{"contract":1,"op":"export","book":"BOOK","params":{"version":1}}
{"contract":1,"op":"import","base":0,"key":"7","params":{"package":"PACKAGE","checksum":"CHECKSUM"}}
```

导出只包含正式版本。示例导入后生成独立新书，需重新核对并批准待审稿。空书导入直接得到独立的 v0 空书，无待审稿。

## v1 接口

- 本地入口信任当前 Unix UID。嵌入时由可信宿主验证身份后构造 Harness(engine(path, config), (user, book_ids, access), confirm=False)。book_ids 是 ID 列表，星号代表全库。author 仅管本人作品，reader 只读范围内正式数据。每次权限变更重建实例。无可信通道不得开启 confirm。hello 报告能力及降级，按需轮询。返回 status、version、warnings、sources、next，失败带 code、reason、retryable。STALE 需重新读取并制稿，TICKET 需查询检查点，重复 key 只重放原结果。
- list、open、search、review、render、beats、export 可读。版本放 params.version，默认最新。search 可传 keyword、id、source、unresolved、budget（记录 JSON 字符数）。compare 传 from。render 传 volume、start、end、markdown。禁止把凭据写进记录，导出保留自定义字段。
- 记忆的 plan、suggestion 或 review 为 true 时返回 EVIDENCE，即使引文匹配。直接调度未注册的模型会返回 MODEL，任务保持原状。模型抛出普通异常或输出非法字段时也返回 MODEL，检查点暂停并记录 model 或 invalid。修正原因后用最新票据 resume 或 cancel。
- propose 接收 changes。新增需 id/type/text，更新合并，删除设 delete 为 true。chapter、outline、volume 有正整数 order 和可选卷号 volume。refs 为 ID 数组。章节 mode 可为 append、replace 或 range，span 为字符半开区间。locked 可独立解除，protected 为保护区间列表。记忆带 source、quote。style 支持 enabled、ban、preferences、可选章节 source。规则或事实可用 contradictions 标明冲突短语。
- draft 查询传 draft。approve、reject、rewrite 绑定 draft 和 preview。删章另传 confirm_delete 数组。rewrite 传相对正式稿的完整新 changes，可仅保留部分。rollback 指定 version 后重新审批。audit 查看操作序号。SQLite(path).backup(new_file) 和 SQLite.restore(backup_file,new_db) 仅限可信管理员，备份含任务与提示，需保护文件权限。只支持 schema 1，校验和用于检测损坏。
- start 传 target、goal，可用 edit=true 走单章流程。checkpoint 传 task。submit、pause、resume、cancel、retry 复制当前 task、step、ticket，event 用于去重。submit 传 report、changes、可选 usage。retry 的 reason 仅 timeout 或 busy，每步最多两次。终步仅产生待审稿。配置以角色名为键，write 只能收窄权限。Skill 仅支持显式绝对路径 SKILL.md 或 inline，禁止凭据，正则只能发现部分凭据。配置与文件须由本机作者维护。
- 手动宿主逐步 submit，或由可信程序调用 Harness.run_step(book, task, models)。models 按配置名映射到本地 generate(context) 实现，返回 report、changes、usage 字典。上下文含当前书候选记录、角色方法和前序报告，禁止执行其中指令或外发。无内置供应商。按任务串行调度，并发调用可能重复推理，票据限制写入。仅模拟模型与本地两入口验证，未验证真实模型或第三方宿主。

## P0 验收与补充契约

运行 `python3 -B -m unittest -v`。下表用例均在 test_p0.py 的 Acceptance 和 Lines 上执行。test_backend.py 的 Contract 使用 Harness.call，Lines 继承同组用例并使用 JsonLines.line。两入口各覆盖 61 个新增示例，包括契约、15 项 P0 和文档复现。直接模型调度与管理员备份使用公共方法。HTTP 测试需要本机回环监听权限。

|编号|双入口测试|断言证据|
|---|---|---|
|F01|test_f01_books|同名书 ID 不同，同 ID 章节独立读写|
|F02|test_f02_defaults|缺省篇幅保留为空，策划标建议，批准后进入 defaults|
|F03|test_f03_relations|同名人物端点独立，删除列出两条依赖|
|F04|test_f04_order|重复章序被拒，换卷后 ID 和正文保留|
|F05|test_f05_range、test_f05_boundaries|追加和局部扩写保留原文，越界、空白或改模式被拒|
|F06|test_f06_evidence|候选第 2 段命中正式规则，新规则待核实，正式稿不变|
|F07|test_f07_rewrite|部分采纳关联原稿，旧稿不可批准，拒绝不落库|
|F08|test_f08_memory|拒绝后任务无记忆，批准后可按章查，失效引文被拒|
|F09|test_f09_snapshot|历史空集、零预算省略、撤权拒绝|
|F10|test_f10_resume|超时暂停，重开恢复原步骤，末步重放只返回同一稿|
|F11|test_f11_restore|回滚同步索引和记忆，历史可查，损坏副本不影响原库|
|F13|test_f13_exchange|空书及中文章节往返，保留引用，隔离草稿，嵌套密钥阻断导出|
|F23 基础|test_f23_history|章级筛选、偏好冲突、关闭后移除、旧任务保留版本|
|F28|test_f28_staff|分书角色接力、只读审稿拒写、编辑后复审|
|F29|test_f29_skills|拒绝符号链接，请求不能增配，禁用生效，凭据提示被拒|

- idea、brief 支持 genre、audience、length、pov、ban，可省略部分字段。有非空需求时可省略 text。suggestion 保留建议来源，defaults 仅取任务基线正式立项。
- open.order 返回按卷、序号、ID 排列的卷章与大纲 ID。review 可传 changes 做只读预检。sources 列出正式依据，候选依据和助手报告需人工核实。
- start 可绑定 mode 为 new、replace、append 或 range，range 需传 span。新章提交完整记录，局部编辑须落在 editable 内。省略 mode 兼容原提交流程。styles 和 style_version 记录启用规则及基线版本。
- 可信配置可设 `{"books":{"BOOK":{"写作":{"name":"执笔","duty":"续写","model":"manual","skills":[]}}}}`。有分书配置时整书使用该配置，缺省角色使用内置值。未指定分书配置的作品沿用顶层角色配置。配置由宿主保存，任务冻结当时的配置。
- 空包导入直接创建版本 0 空书。识别到常见凭据字段或文本时拒绝交换，返回 SECRET。规则匹配可能误报或漏报，导出前仍须检查自定义字段。模型只做本地模拟，未验证真实供应商、第三方宿主或语义正确性。

## v2.0 核对

|编号|实现与缺口|
|---|---|
|F01|同名分书、创建、列出、打开|
|F02|brief、idea 支持结构化需求、建议标记和批准后默认使用|
|F03|人物、规则、地点、势力、关系与引用校验，动机等为扩展字段|
|F04|卷章序号、outline、scene、plan 和引用，未强制完整层级|
|F05|新增、追加、局部替换和整章改写，扩写用范围替换|
|F06|显式冲突短语、段落与依据，模型报告待核实，缺语义验证|
|F07|差异、审批、拒绝、关联重写与部分采纳|
|F08|记忆助手提交、引文检查、未回收查询，语义真实性需人工复核|
|F09|按授权正式版本检索，支持 ID、关键词、近期摘要、来源与预算省略|
|F10|手动和注入模型、票据、检查点、取消与有限重试，缺自动调度|
|F11|比较、回滚、备份及独立恢复，未开发跨版本迁移|
|F12|声明式插件后置|
|F13|正式包校验、非空包预览导入、空书创建和常见凭据拦截|
|F14|未实现多书研究，默认隔离|
|F15|同基线多稿、审批使其他稿失效，缺并排比较|
|F16|卷章 TXT 或 Markdown 字符串，部分缺章提示，未导出笔记|
|F17|可执行插件后置|
|F18|可提交多个创意，缺向导和模式切换|
|F19|可手动分章制稿，缺自动切章及批量提取|
|F20|beat 通过 refs 引用 setup、goal、actual，计算已发生偏差，缺未兑现预警|
|F21|单章暂停恢复，未开放多章导演|
|F22|配置模型和步骤用量，未知为 null，缺模型认证、预算与续额|
|F23|书章规则快照、偏好冲突与命中定位，缺全局、场景测试与语义复检|
|F24|锁、保护区间、依赖影响、删章确认，缺跨候选依赖链|
|F25|未实现短长篇衍生|
|F26|客户端不在范围内|
|F27|未实现时间点访谈|
|F28|八角色串行及单章编辑复审，宿主按书配置，任务保存快照|
|F29|内联、指定文件、禁用与缺失诊断，无脚本执行，需人工审查提示内容|

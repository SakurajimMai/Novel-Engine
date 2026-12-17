# Novel-Engine DSH 原生插件

`dsh-novel-engine` 是 Novel-Engine 的 DeepSeek Harness（DSH）原生 Cordis 插件组合包（`dsh.bundle`）。它在 DSH 宿主内向 `ctx.tools` 注册 13 个契约版本 1 的原生工具，通过参数数组 `[NOVEL_PYTHON || "python3", "-B", dsh_bridge.py]` 单次子进程调用随包附带的本机 Python 桥与创作引擎核心（`dsh_bridge.py`、`backend.py`、`application.py`、`domain.py`）。

## 安全边界与审批分离

- 桥接进程固定以 `confirm=False` 运行，**本插件不提供且显式拒绝** `approve`、`reject`、`rewrite`、`rollback`、`import`、`fail`、`retry` 或任何任意命令。
- 仅开放以下 13 个原生工具（逐一映射契约 1 白名单操作）：
  - 能力与读取：`novel_hello`、`novel_list`、`novel_open`、`novel_search`、`novel_draft`、`novel_checkpoint`
  - 建书与候选提案：`novel_create`、`novel_propose`
  - 创作任务协作：`novel_start`、`novel_submit`、`novel_pause`、`novel_resume`、`novel_cancel`
- `novel_propose` 与 `novel_submit` 最终一步仅生成 `status: "pending"` 待审草稿，不会改动正式正文或正式记忆。
- 作者审批、拒绝、重写与回滚必须在本机 Web 审批台完成。

## Web 与 DSH 共享同一 `NOVEL_DB`

DSH 插件与本机 Web 服务共享同一个 SQLite 数据库文件，由环境变量 `NOVEL_DB`（或插件配置 `dbPath`）指定：

- `NOVEL_DB` 必须是**绝对路径**。
- 未配置 `dbPath` 且未设置 `NOVEL_DB` 时，默认使用 `~/.novel-engine/novel.sqlite`（即 `"$HOME/.novel-engine/novel.sqlite"`）。
- `NOVEL_PYTHON` 可选，未设置时默认调用 `python3`（要求 Python 3.10+，仅标准库，不写 `.pyc`）。

示例：让 DSH 与 Web 使用同一数据库文件，在 DSH 内生成待审草稿后，在 Web 中核对差异并批准或拒绝：

```sh
export NOVEL_DB="$HOME/.novel-engine/novel.sqlite"

# 1. 在另一个终端启动本机 Web 审批台（显式传入同一绝对路径）
"${NOVEL_PYTHON:-python3}" -B web_server.py "$NOVEL_DB"

# 2. 在 DSH 中使用 novel_* 工具创建作品、执行任务或提交 novel_propose 待审草稿
# 3. 打开 http://127.0.0.1:8765/，按 book ID 与 draft ID 核对基线、差异与警告后批准或拒绝
```

> 仅限可信单用户本机环境。不要向模型暴露 Web 作者审批接口、环境变量控制权或数据库直写权限。

## 打包

在 `/root/code/Novel-Engine` 目录执行（无需构建脚本，纯 ESM JS + Python 标准库）：

```sh
npm pack
```

生成 `dsh-novel-engine-0.1.0.tgz`，包内包含：

- `dsh/index.js`、`dsh/tools.js`、`dsh/bridge.js`（Cordis 插件入口、13 个原生工具与子进程桥客户端）
- `cordis.patch.yml`（DSH bundle 配置层）
- `dsh_bridge.py`、`backend.py`、`application.py`、`domain.py`（本机桥接与创作引擎核心）
- `DSH_PLUGIN.md`、`DSH_BRIDGE.md`、`README.md`

## 安装到 DSH Profile

需要 Node 24+ 与兼容的 `@deepseek-ai/dsh`（`engines.dsh: ">=0.3.0-rc.3 <0.4.0"`）。建议先在独立 profile 验证：

```sh
# 从打包好的 tarball 安装（无需构建脚本授权）
dsh plugin --profile novel add ./dsh-novel-engine-0.1.0.tgz

# 检查组合后的配置树（应可见 `# == dsh-novel-engine` 层）
dsh --profile novel --dump-config

# 查看插件配置 JSON Schema（可选）
dsh --profile novel --dump-config-schema
```

卸载：

```sh
dsh plugin --profile novel remove dsh-novel-engine
```

### 可选插件配置（`cordis.patch.yml`）

可在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中按 `id: novel-engine` 覆盖配置（配置优先级高于环境变量）：

```yaml
- id: novel-engine
  name: dsh-novel-engine
  config:
    dbPath: /absolute/path/to/novel.sqlite
    python: python3
    timeoutMs: 30000
```

- `dbPath`：可选，必须为绝对路径；留空时读取 `NOVEL_DB`，均未设置时默认 `~/.novel-engine/novel.sqlite`。
- `python`：可选，Python 3.10+ 可执行文件名或路径；留空时读取 `NOVEL_PYTHON`，默认 `python3`。
- `timeoutMs`：可选，单次桥接调用超时毫秒数（整数 `1..300000`，默认 `30000`）。

## 运行测试

```sh
# JS 插件与契约测试（使用临时 SQLite 库与真实 dsh_bridge.py 子进程）
npm test

# Python 桥接与引擎单元测试
python3 -B -m unittest -v
```

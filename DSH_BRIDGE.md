# DSH 本机桥接

在项目根目录用 Python 3.10+ 标准库运行。宿主用参数数组调用 `[NOVEL_PYTHON 或 "python3", "-B", dsh_bridge.py 的绝对路径]`。解释器由可信宿主选择，桥接不启动其他程序。请求只通过 stdin 传递，写完关闭 stdin。每个进程只接受一个 UTF-8 JSON 对象，最多 2 MiB。stdout 只输出一条 JSON，按 Harness 原始结果的 `status` 和 `code` 判断成败。

`NOVEL_DB` 由本机环境提供，必须是绝对路径，未设置时使用 `~/.novel-engine/novel.sqlite`。首次运行创建缺失目录和库，使用 umask 077。请选用本人控制的目录。仅供可信单用户环境，按 Unix UID 访问本人在该库的所有作品。任何可直接读写该库或调用作者接口的进程都在此信任范围内。不要把环境、命令行、Web 作者入口或数据库控制权交给模型。

## 临时库示例

在同一个 shell 中逐条执行。将第三条请求中的 BOOK 换成新建作品返回的完整 book ID。

```sh
export NOVEL_DB="$(mktemp -d)/novel.sqlite"
printf '%s\n' '{"contract":1,"op":"hello"}' | "${NOVEL_PYTHON:-python3}" -B dsh_bridge.py
printf '%s\n' '{"contract":1,"op":"create","base":0,"key":"demo1","params":{"title":"雨"}}' | "${NOVEL_PYTHON:-python3}" -B dsh_bridge.py
printf '%s\n' '{"contract":1,"op":"propose","book":"BOOK","base":0,"key":"demo2","params":{"changes":[{"id":"c","type":"chapter","order":1,"text":"春雨来了。"}]}}' | "${NOVEL_PYTHON:-python3}" -B dsh_bridge.py
"${NOVEL_PYTHON:-python3}" -B web_server.py "$NOVEL_DB"
```

提案返回 `pending` 后保留完整的 `book` 和 `draft`。作者使用同一 Unix 用户和同一数据库，在 http://127.0.0.1:8765/ 打开对应作品，输入 Draft ID 查询，核对基线、差异与警告后明确批准或拒绝。Web 启动时须显式传入数据库路径，桥接使用默认库时传 `"$HOME/.novel-engine/novel.sqlite"`。正式稿和检索仅在批准后更新。

## 请求范围

只接受顶层字段 `contract`、`op`、`book`、`base`、`key`、`params`。契约版本为整数 1。参数和记录格式见 [README](README.md)。

| 操作 | 使用方式 |
| --- | --- |
| hello | 先协商能力。轮询模式，无流式输出，无确认权限。model 表示支持宿主分步提交，桥接本身不调用模型。 |
| list、open、search | 列出本人作品，按 book 打开或检索正式快照。 |
| create、propose、draft | 新建作品用 base 0。提案提交 params.changes。按 book 和 params.draft 查询草稿。 |
| start、checkpoint | 启动时传 params.target，可指定 goal 和 mode。断线后凭 book 和 params.task 查询最新步骤。 |
| submit、pause、resume、cancel | 用最新的 task、step、ticket 填入 params。提交另带 report 和角色允许的 changes。最后一步只生成待审稿。 |

写请求携带读取的整数基线 `base` 和唯一 `key`，重试重发相同请求。遇 `TICKET` 查检查点，遇 `STALE` 重新读取并制稿。引擎返回的 `next` 可能含其他入口的操作，桥接仅接受表内操作。`approve`、`reject`、`rewrite`、`rollback`、任意命令及其他操作均返回 `DENIED`。格式错误返回 `INVALID`，超限返回 `TOO_LARGE`，版本不兼容返回 `CONTRACT`。存储失败检查 `STORE` 及 `retryable`。

运行 `python3 -B -m unittest -v test_dsh_bridge`。测试使用临时库、真实 Python 子进程与随机本机回环端口，覆盖模拟助手提交、恢复及 Web API 审批。未调用真实模型、DSH 宿主或浏览器。

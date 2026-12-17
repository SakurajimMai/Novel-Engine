# 本地工作台接口

在项目目录运行 `python3 -B web_server.py`，默认使用 novel.sqlite。联调用 `python3 -B web_server.py "$(mktemp -d)/test.sqlite"`。访问 http://127.0.0.1:8765/ ，静态资源放在 web/，使用独立 JS 和 CSS 文件。Ctrl+C 停止。

同源 POST /api，发送 Content-Type: application/json 和 X-Novel-Client: workspace。浏览器自动发送与地址匹配的 Host、Origin。正文为 README 的 contract 1 请求，UTF-8，最多 2 MiB。仅允许 hello、list、create、open、propose、draft、approve、reject、search。HTTP 200 原样返回 Harness 结果，检查 status 和 code。请求边界错误返回 4xx JSON。

仅适用于可信单用户机器，使用服务进程 UID。其他本机进程可以伪造请求头，禁止端口转发。前端必须将稿件作为纯文本展示，作者核对作品、基线与差异并明确确认后才能发送 approve，绑定 book、base、key 和 params 中的 draft、preview。服务端无法独立验证点击。拒绝同样绑定预览。已有待审稿不会自动生效，可用 draft 按 ID 查询。遇 STALE 重新读取并制稿。同一操作重试沿用原 key 与完整请求。

运行 `python3 -B -m unittest -v`。接口测试使用临时目录和随机回环端口。

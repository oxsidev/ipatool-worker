# P0.3 Apple 登录退避重试

基底为 `b86a041`，分支为 `feat/login-backoff-retry`。通过只读方式比对了 Docker v2.4.3 的 [PR #43](https://github.com/ruanrrn/ipaTool/pull/43) 中 `server/src/apple_auth.rs` 的补丁。Docker 实现使用 1、2、4 秒退避，并在 HTTP 429 时结束登录。Worker 版沿用该退避基数，并按本任务要求处理 Retry-After。

## 行为

- `Store.authenticate` 在单次登录流程外执行退避。添加账号、下载流程的首次登录和 2042 触发的重新登录共用此入口。单次登录仍处理 Apple 重定向，并通过现有 Worker 请求签名。IndexedDB 仍用于持久化账号凭据。
- 浏览器请求网络错误、HTTP 5xx 和 HTTP 429 可重试。凭据错误、锁定、验证码或双重认证（含 `-5000`）、SAP 签名失败及未知错误立即结束。可识别的账号错误优先于 HTTP 临时状态。401 会区分站点会话和 Apple 登录。
- 初次请求后最多再试 3 次。默认等待 1、2、4 秒，各自加入 ±20% 均匀抖动。单次等待最多 10 秒。429 优先使用 Retry-After 的秒数或 HTTP 日期。有效值超过 10 秒时结束并提示稍后手动重试，避免提前请求。
- 桌面与移动端共享重试进度组件，显示当前次数和倒计时。取消会中断浏览器等待或正在进行的登录请求，恢复操作界面。2042 恢复模块保持原样，恢复流程仍由它决定是否重放原请求。

## 文件

- `frontend/utils/appleLoginRetry.js` 实现分类、退避、取消和提示。
- `frontend/utils/appleApi.js` 接入登录重试并读取代理和 Apple 返回的状态及 Retry-After。
- `frontend/utils/ipaPipeline.js` 和 `frontend/composables/useAppleAccountManager.js` 将取消与状态回调传入登录。
- `frontend/components/AppleLoginRetry.vue` 和 `frontend/composables/useAppleLoginRetry.js` 提供共享的重试状态、取消和倒计时。
- `frontend/components/SettingsShell.vue` 和 `frontend/components/DownloadShell.vue` 接入共享组件。
- `frontend/tests/appleLoginRetry.test.js` 覆盖退避序列、上限、抖动、错误分类、重试成功和耗尽、取消以及 Retry-After。

## 验证

- `node --test --experimental-test-isolation=none frontend/tests/*.test.js` 通过 10 项，其中新增 6 项。
- `npm run worker:test -- -- --no-cache` 通过 63 项。禁用 Vitest 缓存以避开共享依赖只读目录。
- `npm run worker:typecheck` 通过。
- `npm run build -- --configLoader runner` 通过。默认 loader 需要写共享依赖目录，因此改用 runner，并通过临时 Node 预加载文件提供现有 Vite 配置使用的 `__dirname`。
- `git diff --check` 通过。
- 真实 Apple 登录无法代测。真实账号的验证码、限流、恢复流程以及桌面和移动端实际交互未实测。

## 提交状态

linked worktree 的 Git 元数据目录只读，`git add` 创建 `index.lock` 失败，改动已留在工作树。提交待协调员完成。建议提交信息为 `feat: P0.3 Apple 登录退避重试`，作者和提交者邮箱均使用 `92413270+chuyiyue@users.noreply.github.com`。暂存时请使用本报告的具体文件列表和本报告，排除依赖符号链接。

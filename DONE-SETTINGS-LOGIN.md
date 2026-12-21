# 设置页 Apple ID 直接登录排查与修复

## 核查结论

1. 已 fetch，排查基线与 `origin/main` 均为 `8cba55e`。`8101c662` 在本地及已 fetch 的引用中没有对应 Git 对象。直接核对基线源码，设置页密码标签已经是「Apple ID 密码」。相对 bag URL 解析、登录路径规范化、密码步 Apple 上游 HTTP 404 后尝试原生 fast 端点，以及 404 的阶段、状态和主机类别信息均存在，设置页实际调用了这些代码
2. `frontend/components/SettingsShell.vue` 的 `onAddAccount` 以当前表单或挑战状态调用 `submitLogin`。`frontend/utils/ipaPipeline.js` 的 `authenticate` 调用同一个 `submitLogin`，下载流程按需登录、遇到过期会话可发起重新登录，并把验证结果带回下载流程。直接登录由设置页展示反馈和保存账号，不会创建下载历史项
3. `frontend/utils/appleApi.js` 的 `_resolveAuthEndpoint` 请求 init bag，按顺序检查顶层和嵌套的 authenticateAccount，将相对商店路径和原生路径解析到对应主机，并验证 HTTPS 登录目标。`Store.authenticate` 使用密码步 attempt 4、验证码步 attempt 2，验证码接在密码末尾。两步使用同一 Store GUID，验证码沿用发出挑战的端点。浏览器向站点代理发 JSON，代理转发的登录 POST 使用 `application/x-apple-plist`，`sapSignature: true` 由 `worker/src/apple.ts` 的 `handleAppleProxy` 触发会话签名，签名覆盖转发的原始字节。签名 POST 的重定向由客户端处理
4. 原有 404 回退识别的是代理成功信封里的 Apple 上游 HTTP 404，密码步至多切换一次到原生 fast，验证码步的 404 直接反馈。站点代理自身的 404 在 bag 阶段曾被当作普通发现失败，导致向同一站点路由再发密码 POST。两种 404 的路径现已分别覆盖。登录 query 原先保留 bag 或重定向提供的 GUID，可能与 plist 的 GUID 不同。现在以 Store GUID 为准，并保留其他 query 参数
5. `frontend/utils/appleLoginState.js` 和 `appleLoginFlow.js` 将挑战、验证码拒绝、明确密码拒绝和终止失败映射为界面状态。403 上游回复里的 token 字段曾能被当作成功，现先拒绝这种回复。代理信封损坏、空 plist、无法解析或缺少登录字段有分类。HTTP 403 有访问拒绝分类，429 和 Apple `-8` 有限流分类。保留成功 HTTP 回复中 `-5000` 的一次密码步重试，HTTP 错误中的同一业务码直接反馈。缺少 Location 的旧端点 301 回退限于密码步
6. `SettingsShell.vue` 仅在 `LOGIN_STEPS.done` 后调用 `saveAppleAccount`。`frontend/utils/credentials.js` 在本地事务中写入并读回，支持取消。失败、待验证码和取消路径没有账号写入或删除。删除是独立的显式操作。当前代码没有证据表明直接登录失败与历史账号消失同源，也没有现场错误原文或网络记录可确定 Roye 当次失败的具体原因

## 反馈改动

- 请求处理中禁用重复提交，密码按钮显示「登录中…」，验证码组件保留忙碌状态。验证通过并确认本地保存后，成功提示保留在表单外。保存失败与列表刷新失败有各自反馈
- 网络、超时、404／403／429、Apple 业务拒绝、解析及签名错误通过状态机返回阶段和分类。HTTP 状态和 Apple 数字码在存在时显示。验证码挑战打开第二步，ⓘ 展示请求详情，拒绝显示剩余次数
- 显式取消和离开缓存中的设置页会取消进行中的请求或挑战。取消和失败摘要在设置页表单关闭或刷新后仍可查看。离线恢复后由用户手动重试，避免验证码步骤在联网时被无验证码自动提交
- `settingsLoginDiagnostic.js` 保存由固定文案、阶段、HTTP 状态、数字业务码和类别组成的摘要，不保存 Apple 原始文案、账号、密码、验证码或 token。成功保存账号后清除摘要。浏览器禁用 localStorage 时仍可在当前页面查看

## 改动文件

- 设置页与诊断存储：`frontend/components/SettingsShell.vue`、`frontend/utils/settingsLoginDiagnostic.js`
- 登录链：`frontend/utils/appleApi.js`、`frontend/utils/appleLoginFlow.js`、`frontend/utils/appleLoginRetry.js`、`frontend/utils/appleLoginState.js`、`frontend/utils/loginFailureDetail.js`
- 回归测试：`frontend/tests/appleAuthChain.test.js`、`frontend/tests/appleLoginRetry.test.js`、`frontend/tests/navigationPresentation.test.js`

## 验证

- `node --test frontend/tests/*.test.js`：170 通过
- `npm run worker:test`：15 个文件、174 个测试通过。补齐了共享依赖目录中缺失的既有 `@xmldom/xmldom@0.9.12`
- `npm run worker:typecheck`、`npm run build` 和 `git diff --check` 通过
- 将回归测试复制到基线源码运行，旧代码出现 14 项失败。夹具覆盖相对 bag 地址、GUID、签名请求标志、404 回退成功和再次失败、挑战、拒绝及传输异常。测试断言状态机输出和设置页模板绑定，未在真实 Apple 服务上复现。没有使用真实 Apple 凭据

## Roye 复测

1. 协调员复跑并部署后，桌面或手机打开设置 → Apple 账号 → 添加账号。确认标签为「Apple ID 密码」且提交后显示「登录中…」
2. 如果 Apple 推送验证码，确认设置页进入验证码步骤，ⓘ 显示请求详情。取消后确认显示阶段和取消类别，刷新设置页后确认仍有上次登录记录
3. 完成正常登录，确认表单关闭后仍显示「账号已添加」、账号出现在列表中、刷新后账号仍可读取
4. 如果再次失败，记录发生时间、完整提示、阶段、HTTP 状态、Apple 错误码、类别及主机类别。刷新后核对上次登录摘要，账号或凭据不需要出现在截图中

分支为 `feat/settings-login-failure`。本次工作未合并 main，未部署

## 补充：点击无任何反应（16:19 SGT）

- 模板原先 @click="onAddAccount" 会把 MouseEvent 当作 code 参数传入；normalizeCode 原先 String(event) 得到非空字符串。现模板改 onAddAccount()，normalizeCode 只接受字符串/数字。
- 下一步按钮原先在邮箱或密码为空时 disabled，自动填充未触发 input 时点击无反馈。现按钮始终可点，点击时从输入框 DOM 读回实际值校验，空值显示 validation 分类文案；输入框加 autocomplete 与回车提交。
- verifying 改由 activeLogin 派生，点击立即进入处理中；重复点击有处理中状态可见。
- 请求可靠层新增 runWithDeadline：bag、代理、响应体、本地保存、列表刷新均有截止时间，永不 resolve 的 Promise 也会以 timeout 分类返回；Worker SAP 签名加 65 秒截止（不改签名算法）。
- Codex 额度在补充审计中途耗尽，协调员复核未提交改动并独立重跑：前端 176、Worker 175、类型检查、构建、diff 检查全过后提交。

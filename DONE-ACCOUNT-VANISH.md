# 本地 Apple 账号消失排查与修复

已 fetch，`origin/main` 与工作分支起点均为 `284613d`。以该提交及其历史排查。简报所述部署标识 `8101c662` 在本地 Git 对象和 GitHub 仓库提交 API 中均无法解析，线上二进制和事故浏览器当时的 IndexedDB 快照未参与本次验证。

## 逐项结论

1. **自动删除、升级、缓存与登出。** 全仓检查了 IndexedDB 的删除、清空、升级、版本和对象存储操作，以及 Web Storage 清理、Service Worker 与登出。历史 `f9744aa` 的 `clearAllData()` 会在元数据无可用导出密钥时清空 `apple` 并删除 `master`，`6f4585a` 已移除该路径。当前 [credentials.js](frontend/utils/credentials.js#L26) 打开 `ipatool-creds` v2，升级仅补建缺少的 `meta`、`apple`；删除单条记录由 Settings 的用户操作触发。备份设置使用独立的 `ipatool-account-backup` 库。Service Worker 的 [activate](frontend/public/service-worker.js#L21) 清理的是 Cache Storage。前端 [logoutAdmin](frontend/stores/app.js#L42) 重置管理员状态，Worker [handleLogout](worker/src/auth.ts#L204) 处理会话 KV 和 Cookie。默认账号、草稿、下载历史各自只清理对应 Web Storage 键。另确认旧兼容入口 `setMasterPin` 曾可覆盖密钥并使原记录无法解密，现委托现有初始化逻辑；当前 UI 无该入口的调用链。
2. **验证码、登录、2034/2042、购买和下载。** [Settings 登录](frontend/components/SettingsShell.vue#L530) 只有状态为 `done` 才写账号。[下载管线](frontend/utils/ipaPipeline.js#L249) 在验证码或登录失败时于 `onAuthUpdated` 前退出；可恢复的下载授权失败至多重新登录一次，购买失败没有直接凭据写入。成功认证后即使后续购买或下载失败，成功取得的会话仍可保存。对 15:46 的失败分支，代码中没有失败即删除、清会话或写空的路径；[现有失败测试](frontend/tests/appleDownloadFlow.test.js#L418) 明确禁止被拒的验证码调用更新回调。旧的成功更新是跨事务读后无条件 `put`，可覆盖新账号版本或复活已删记录，见第 5 项。
3. **恢复、字段与选择。** [decryptAccount](frontend/utils/accountBackup.js#L82) 返回 `email/password/region`，两个备份入口共用 [importAccounts](frontend/utils/accountBackup.js#L196) 与 `saveAppleAccount`，所写行和普通添加相同。恢复不带会话令牌，列表用主键枚举，不按令牌、地区或解密结果过滤。证实旧 [accountSelection.js](frontend/utils/accountSelection.js#L30) 会修剪恢复记录的邮箱主键，造成选中值与 IndexedDB、地区映射键不一致，带首尾空白的有效备份可以复现。这个问题会使账号不可用，但单独不能解释设置列表也为空。远端 WebDAV 文件删除与 [Worker KV DELETE](worker/src/account-backups.ts#L137) 仅影响备份。
4. **初始化与默认值。** `f5c147f` 把凭据读取错误改为显式抛出，列表读取失败保留内存快照。当时默认值 watcher 仅从 `localStorage` 读取，设置默认值及清理默认值只操作偏好键，未把空列表写回 IndexedDB。旧 manager 的多个调用者可以并发触发初始化及列表刷新，设置还维护独立快照。现在共享初始化中的 Promise，旧列表读取结果不覆盖更新结果，设置直接使用共享列表，并在恢复提交后发起新读取。
5. **多标签页/窗口。** 初始化密钥的 `meta.add` 冲突会重读另一标签页已提交的密钥。确认 [DownloadShell](frontend/components/DownloadShell.vue#L868) 原先在启动认证后可能遇到另一页恢复、重登或删除，同一邮箱的旧认证结果仍可覆盖或复活该行。现以下载实际使用的记录为基准，在同一个读写事务内比较并写入；过期更新报告未保存。恢复时对确认列表中未出现的行使用仅新建检查，避免预览确认后出现的新行被静默覆盖。窗口重新聚焦或从往返缓存恢复时重读列表；其他仍在后台的窗口等到重新激活才刷新。
6. **配额与持久化。** 基线无 `navigator.storage.persist()` 请求。配额写失败可见于 IndexedDB 请求错误，旧代码没有在事务内验证写入行的读回结果。现验证主键、IV、密文与写入值一致，再等待事务提交，验证失败回滚；列表在同一只读事务核对主键数与记录数，发现不一致或不可用主键会显示读取错误。首次看到已有账号或首次成功写入时发起尽力持久化请求，请求失败或不支持不阻断功能。没有事故浏览器的存储权限、配额和站点数据日志，无法证明发生了回收。浏览器按源回收通常会清理整源数据，历史仍在不支持简单归因为整源回收。参见 [MDN 存储配额与回收](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)。
7. **Origin 与历史。** [downloadHistory.js](frontend/utils/downloadHistory.js#L33) 使用页面的 localStorage；[credentials.js](frontend/utils/credentials.js#L26) 使用同一页面 origin 下的 IndexedDB。协议、主机或端口变化时，两套存储均会切换；仓库当前配置和 SPA/Worker 路径中未发现将站点在 www 与裸域之间重定向的代码。匹配到原下载历史使单纯切换至一个新 origin 的解释较弱，但无法替代当时浏览器的地址栏、重定向及存储分区证据。同一 origin 下的 IndexedDB 记录缺失、读取异常、局部数据清理或不同容器状态，仍可能与 localStorage 保留同时出现。

## 根因范围与防御

已复现恢复账号主键失配，也确认旧会话更新可覆盖更新后的账号记录，以及旧兼容入口可替换现有密钥。当前证据无法确认 15:43 至 16:03 之间同时清空侧边栏和设置列表的具体原因。旧清库代码确实存在过，但没有证据表明事故时运行了该版本。当前修复还会在记录存在但密钥丢失时拒绝生成替代密钥，避免将原记录误作全新安装。用户主动删除本地账号需要两次确认，提交结果有 Toast 和不含邮箱或凭据的浏览器控制台日志。设置和侧边栏显示加载、已读空列表或读取失败状态。数据库版本、WebDAV/KV 备份格式均沿用现有格式，凭据仅存浏览器本地，SAP 文件无改动。

## 改动文件

| 文件 | 用途 |
| --- | --- |
| `frontend/utils/credentials.js` | 保护密钥、验证写入、核对列表、持久化请求、事务内防止陈旧更新、删除日志 |
| `frontend/utils/accountSelection.js` | 邮箱主键在选择、地区查询和默认偏好中保持一致 |
| `frontend/composables/useAppleAccountManager.js` | 共享初始化、按请求顺序刷新、重新激活时读库 |
| `frontend/components/AccountBackup.vue` | 新恢复账号写入时检测并发创建 |
| `frontend/components/AccountSelector.vue`、`frontend/components/Shell.vue` | 侧边栏显示读取状态与设置入口 |
| `frontend/components/DownloadShell.vue` | 会话保存使用认证起点的记录 |
| `frontend/components/SettingsShell.vue` | 共享列表、恢复后重读、删除双确认和反馈 |
| `frontend/tests/accountRegion.test.js`、`frontend/tests/credentials.test.js`、`frontend/tests/credentialWrite.test.js` | 主键、读回回滚、列表不一致、密钥保护、陈旧会话、权限拒绝和写入错误验证 |
| `DONE-ACCOUNT-VANISH.md` | 排查与复测记录 |

## 验证

- 前端 `node --test frontend/tests/*.test.js`，157/157
- Worker `npm run worker:test`，15 个文件，174/174。原工作树依赖链接缺少锁文件中的 `@xmldom/xmldom`，使用独立目录按 Worker 锁文件 `npm ci` 后全量通过
- Worker `npm run worker:typecheck` 通过
- 前端 `npm run build` 通过
- 把回归测试运行在原始 `284613d` 源码上，带空白的主键选择断言失败，模拟写后无法读回时旧代码错误地报告成功
- 临时 localhost + 全新 Chromium 配置使用合成备份及真正的 IndexedDB/Web Crypto 验证。两条连接并发初始化后成功恢复和读取账号，地区选择正常，替换后旧连接的会话更新被拒，第三条连接读回新记录
- 测试未使用真实 Apple 凭据，未合并 main，未部署

## 协调员复跑后，Roye 复测

1. 在原 Chrome 配置访问常用地址，核对地址栏的完整 origin、下载历史条数、侧边栏与设置。保留现有站点数据和备份。需要恢复时，仅使用自己手中仍存在的受信备份，记录恢复成功时间及账号地区
2. 使用原标签页刷新，关闭并重新打开页面，再另开相同 origin 的标签页。检查账号、地区和搜索可用状态一致。重新聚焦旧标签页检查刷新结果
3. 协调员可在隔离环境用模拟验证码失败或模拟 2034/2042 验证下载。Roye 若在日常使用中再次遇到验证码失败，记下时间和用户可见错误，刷新后检查账号是否仍在
4. 若再次消失，在恢复或清理前记下 origin、Chrome 配置、时间及侧边栏/设置文案。通过 DevTools Application 只记录 `ipatool-creds` 是否存在及 `apple` 的记录数、`meta` 是否有 `master`，以及 `navigator.storage.persisted()` 返回值。不要复制邮箱键、密文、密钥、验证码或密码
5. 在隔离浏览器配置里用合成账号检查删除交互。取消任一确认应保留记录，两次确认后应看到删除结果

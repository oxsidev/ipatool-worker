<template>
  <div class="backup">
    <fieldset :disabled="Boolean(busy) || !loaded">
      <div
        v-if="kv"
        class="actions"
      >
        <label>
          <input
            type="checkbox"
            :checked="kvEnabled"
            @change="toggleKv"
          >
          启用 KV 账号同步
        </label>
        <InfoHint
          label="关于 KV 账号同步"
          :lines="[
            '备份存放在自己的 Worker KV，无需填写地址或 WebDAV 密码',
            '仍需使用备份主密码加密，开启后可手动备份和恢复',
          ]"
        />
      </div>
      <template v-else>
        <MobileInput
          v-model="config.url"
          label="WebDAV 地址"
          type="url"
        />
        <MobileInput
          v-model="config.username"
          label="WebDAV 用户名"
        />
        <MobileInput
          v-model="config.password"
          label="WebDAV 密码"
          type="password"
          autocomplete="off"
        />
        <MobileInput
          v-model="config.directory"
          label="远程目录"
        />
      </template>

      <div
        v-if="!kv || kvEnabled"
        class="actions"
      >
        <MobileButton
          v-if="!kv"
          size="small"
          :loading="busy === 'test'"
          @click="testConnection"
        >
          测试连接
        </MobileButton>
        <MobileButton
          size="small"
          :disabled="!ready"
          @click="openBackup"
        >
          立即备份
        </MobileButton>
        <MobileButton
          size="small"
          :loading="busy === 'list'"
          :disabled="!ready"
          @click="openRestore()"
        >
          从云端恢复
        </MobileButton>
      </div>

      <RetryNote
        v-if="status"
        :message="status"
        :tone="tone"
        :retryable="canRetry"
        :retrying="Boolean(busy)"
        :retry-label="offline ? '网络恢复后重试' : '重试'"
        @retry="retryLast"
      />

      <template v-if="mode === 'restore'">
        <p v-if="records.length">
          {{ kv ? '请选择本页要恢复的账号（默认不勾选）' : '请选择要恢复的账号（默认不勾选）' }}
        </p>
        <div
          v-for="{ name, file, email, error } in records"
          :key="name"
          class="restore-item"
        >
          <label class="restore-row">
            <span class="restore-row__text">
              {{ file?.email || email || '旧版账号备份' }}
              <small v-if="file">{{ file.region }} · {{ formatTime(file.updatedAt) }}</small>
              <small v-if="kv">{{ name }}</small>
              <small v-if="error">读取失败 · {{ error }}</small>
            </span>
            <input
              v-if="!error"
              v-model="selected"
              type="checkbox"
              class="restore-row__check"
              :value="name"
            >
          </label>
          <MobileButton
            v-if="kv"
            size="small"
            :loading="busy === 'delete' && deleting === name"
            @click="removeBackup(name, file)"
          >
            删除备份
          </MobileButton>
        </div>
        <MobileButton
          v-if="kv && nextCursor"
          size="small"
          :loading="busy === 'next'"
          @click="openRestore(nextCursor)"
        >
          下一页
        </MobileButton>
      </template>

      <template v-if="mode === 'backup' || (mode === 'restore' && records.some(record => !record.error))">
        <MobileInput
          v-model="master"
          label="备份主密码"
          type="password"
          autocomplete="off"
        >
          <template #label-info>
            <InfoHint
              label="关于备份主密码"
              :lines="[
                '至少 8 位，短密码有离线爆破风险',
                '忘记主密码后无法恢复备份',
                kv ? '主密码仅在当前操作中使用' : '主密码仅在当前操作中使用，WebDAV 配置保存在此浏览器',
              ]"
            />
          </template>
        </MobileInput>
        <MobileInput
          v-if="mode === 'backup'"
          v-model="confirmation"
          label="再次输入主密码"
          type="password"
          autocomplete="off"
        />
        <div class="actions">
          <MobileButton
            v-if="mode === 'backup'"
            size="small"
            type="primary"
            :loading="busy === 'backup'"
            @click="runBackup"
          >
            开始备份
          </MobileButton>
          <MobileButton
            v-else
            size="small"
            type="primary"
            :disabled="!selected.length"
            :loading="busy === 'preview'"
            @click="runPreview"
          >
            解密并预览
          </MobileButton>
          <MobileButton
            size="small"
            @click="cancel"
          >
            取消
          </MobileButton>
          <InfoHint
            v-if="mode === 'backup'"
            label="关于备份文件名"
            :lines="['文件名显示地区和邮箱前缀，备份正文仍加密']"
          />
        </div>
      </template>

      <template v-if="mode === 'preview'">
        <p>确认要导入的账号</p>
        <ul class="results">
          <li
            v-for="entry in preview"
            :key="entry.email"
          >
            {{ entry.email }} · {{ entry.region }}<strong v-if="localEmails.has(entry.email)"> · 将覆盖本地同邮箱账号</strong>
          </li>
        </ul>
        <div class="actions">
          <MobileButton
            size="small"
            type="primary"
            :loading="busy === 'import'"
            @click="runImport"
          >
            确认导入
          </MobileButton>
          <MobileButton
            size="small"
            @click="cancel"
          >
            取消
          </MobileButton>
        </div>
      </template>
    </fieldset>

    <ul
      v-if="restoreResults.length"
      class="results"
      aria-label="恢复结果"
    >
      <li
        v-for="result in restoreResults"
        :key="result.email"
      >
        {{ result.name || result.email }} · {{ result.message }}
      </li>
    </ul>
    <details v-if="lastBackup && (!kv || kvEnabled)">
      <summary>上次备份 · {{ formatTime(lastBackup.time) }} · {{ summarize(lastBackup.results) }}</summary>
      <ul class="results">
        <li
          v-for="result in lastBackup.results"
          :key="result.email"
        >
          {{ result.name || result.email }} · {{ result.message }}
        </li>
      </ul>
      <p v-if="!lastBackup.results.length">
        本地没有可备份的账号
      </p>
    </details>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import MobileButton from './MobileButton.vue'
import MobileInput from './MobileInput.vue'
import InfoHint from './InfoHint.vue'
import RetryNote from './RetryNote.vue'
import { useConnectivity } from '../composables/useConnectivity.js'
import { backupAccounts, importAccounts, listBackups, previewRestore } from '../utils/accountBackup.js'
import { readBackupSetting, writeBackupSetting } from '../utils/backupSettings.js'
import { listAppleAccounts, loadAppleAccount, saveAppleAccount } from '../utils/credentials.js'
import { createDav, davDefaults } from '../utils/webdav.js'
import { backupToKv, deleteKvBackup, kvEnabledSetting, listKvBackups, loadKvBackup, readKvEnabled } from '../utils/kvBackup.js'

const props = defineProps({ ready: Boolean, kv: Boolean })
const kvEnabled = ref(false)
const nextCursor = ref(null)
const deleting = ref('')
const lastBackupKey = props.kv ? 'kvLastBackup' : 'lastBackup'
const emit = defineEmits(['restored'])
const config = reactive({ ...davDefaults })
const loaded = ref(false)
const lastBackup = ref(null)
const status = ref('')
const busy = ref('')
const mode = ref('')
// 记住最后一次操作，网络恢复或点重试时原样重跑
const lastAction = ref(null)
const retryable = ref(false)
const tone = ref('info')
const { online } = useConnectivity()
const offline = computed(() => !online.value)
const canRetry = computed(() => retryable.value && !busy.value)
const master = ref('')
const confirmation = ref('')
const records = ref([])
const selected = ref([])
const preview = ref([])
const restoreResults = ref([])
const localEmails = ref(new Set())

onMounted(async () => {
  try {
    if (props.kv) kvEnabled.value = await readKvEnabled()
    else Object.assign(config, await readBackupSetting('config'))
    lastBackup.value = await readBackupSetting(lastBackupKey)
  } catch {
    status.value = '读取本地备份设置失败'
    tone.value = 'error'
  } finally {
    loaded.value = true
  }
})

function toggleKv(event) {
  const enabled = event.target.checked
  event.target.checked = kvEnabled.value
  clearFlow()
  return run('toggle', '正在保存 KV 设置…', async () => {
    await writeBackupSetting(kvEnabledSetting, enabled)
    kvEnabled.value = enabled
    status.value = enabled ? '已启用 KV 账号同步' : '已关闭 KV 账号同步'
  })
}

function removeBackup(name, file) {
  if (!window.confirm(`删除 ${file.email}（${file.region}）在 Worker KV 中的备份？`)) return
  deleting.value = name
  return run('delete', '正在删除备份…', async () => {
    await deleteKvBackup(name)
    records.value = records.value.filter(record => record.name !== name)
    selected.value = selected.value.filter(value => value !== name)
    status.value = '备份已删除'
  }).finally(() => { deleting.value = '' })
}

function formatTime(value) {
  return new Date(value).toLocaleString()
}

function summarize(results) {
  const count = results.filter(result => result.ok).length
  return `${count} 成功，${results.length - count} 失败或跳过`
}

function clearFlow() {
  mode.value = ''
  master.value = ''
  confirmation.value = ''
  records.value = []
  nextCursor.value = null
  selected.value = []
  preview.value = []
  restoreResults.value = []
}

function cancel() {
  clearFlow()
  status.value = '已取消'
}

async function run(action, pending, operation) {
  if (busy.value) return
  lastAction.value = action
  busy.value = action
  status.value = pending
  retryable.value = false
  tone.value = 'info'
  try {
    await operation()
  } catch (error) {
    const message = error.message || '操作失败'
    status.value = message
    tone.value = 'error'
    retryable.value = !['toggle', 'delete', 'next'].includes(action)
    if (/离线|网络/.test(message) || error.offline) {
      tone.value = 'warning'
    }
  } finally {
    busy.value = ''
  }
}

function configuredDav() {
  return createDav({ ...config })
}

// Persisting the form must never abort the operation the user just asked for;
// the worst case is that an untested address has to be retyped next visit.
async function rememberConfig(target) {
  try {
    await writeBackupSetting('config', { ...config })
  } catch {
    status.value = `${target} · 无法在本地保存 WebDAV 配置`
    return false
  }
  return true
}

// Every failing action leaves a retry entry; the retry replays the last one.
function retryLast() {
  const action = lastAction.value
  if (!action || busy.value) return
  if (action === 'test') testConnection()
  else if (action === 'list') openRestore()
  else if (action === 'backup') runBackup()
  else if (action === 'preview') runPreview()
  else if (action === 'import') runImport()
}

// 网络恢复后自动重试被离线打断的备份/恢复
watch(online, (isOnline, wasOnline) => {
  if (!props.kv && isOnline && !wasOnline && retryable.value && lastAction.value && !busy.value) {
    retryLast()
  }
})

function testConnection() {
  clearFlow()
  return run('test', '正在测试连接…', async () => {
    const dav = configuredDav()
    await dav.test()
    if (await rememberConfig('WebDAV 连接成功')) status.value = 'WebDAV 连接成功，配置已保存'
  })
}

function openBackup() {
  clearFlow()
  mode.value = 'backup'
  status.value = '请输入并确认备份主密码'
}

function runBackup() {
  return run('backup', '正在逐个备份账号…', async () => {
    if (master.value.length < 8) throw new Error('主密码至少 8 位')
    if (master.value !== confirmation.value) throw new Error('两次输入的主密码不一致')
    const password = master.value
    master.value = confirmation.value = ''
    const dav = props.kv ? null : configuredDav()
    const emails = await listAppleAccounts()
    const results = props.kv
      ? await backupToKv(emails, loadAppleAccount, password)
      : await backupAccounts(emails, loadAppleAccount, dav, password)
    lastBackup.value = { time: new Date().toISOString(), results }
    mode.value = ''
    const summary = results.length ? `备份完成 · ${summarize(results)}` : '本地没有可备份的账号'
    status.value = summary
    try {
      await writeBackupSetting(lastBackupKey, { time: lastBackup.value.time, results })
    } catch {
      status.value = `${summary} · 保存备份结果失败`
    }
    if (!props.kv) await rememberConfig(status.value)
  })
}

function openRestore(cursor = null) {
  if (!cursor) clearFlow()
  return run(cursor ? 'next' : 'list', '正在读取云端账号…', async () => {
    if (props.kv) {
      const page = await listKvBackups(cursor)
      clearFlow()
      records.value = page.records
      nextCursor.value = page.cursor
    } else {
      records.value = await listBackups(configuredDav())
    }
    mode.value = 'restore'
    const summary = records.value.length ? '云端备份列表已读取'
      : nextCursor.value ? '此页没有可用备份，可继续读取下一页' : '云端没有账号备份'
    status.value = summary
    if (!props.kv) await rememberConfig(summary)
  })
}

function runPreview() {
  return run('preview', '正在解密所选账号…', async () => {
    if (master.value.length < 8) throw new Error('主密码至少 8 位')
    const password = master.value
    master.value = ''
    const { entries, failures } = await previewRestore(
      records.value, new Set(selected.value), password, props.kv ? loadKvBackup : undefined,
    )
    restoreResults.value = failures
    if (!entries.length) {
      status.value = '所选账号均解密失败'
      return
    }
    localEmails.value = new Set(await listAppleAccounts())
    preview.value = entries
    mode.value = 'preview'
    status.value = failures.length ? '部分账号解密失败，请核对可导入的账号' : '所选账号已解密'
  })
}

function runImport() {
  return run('import', '正在导入账号…', async () => {
    const currentEmails = new Set(await listAppleAccounts())
    if (preview.value.some(({ email }) => currentEmails.has(email) && !localEmails.value.has(email))) {
      localEmails.value = currentEmails
      status.value = '本地账号列表已更新，请确认覆盖提示后再次导入'
      return
    }
    const results = await importAccounts(preview.value, account => saveAppleAccount(account, {
      createOnly: !currentEmails.has(account.email),
    }))
    restoreResults.value = [...restoreResults.value, ...results]
    preview.value = []
    mode.value = ''
    const needsLogin = results.some(result => result.ok) ? ' · 请重新登录 Apple 完成验证' : ''
    status.value = `恢复完成 · ${summarize(restoreResults.value)}${needsLogin}`
    emit('restored')
  })
}
</script>

<style scoped>
.backup { padding: var(--space-4); overflow-wrap: anywhere; }
fieldset {
  display: grid;
  gap: var(--space-3);
  min-width: 0;
  margin: 0;
  padding: var(--space-3);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
}
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
/* 勾选项固定在最右，长文件名不挤走勾选框 */
.restore-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  /* iOS 触控行高 ≥ 44px */
  min-height: var(--size-control-md, 44px);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.restore-item:has(button) { display: flex; align-items: center; gap: var(--space-2); }
.restore-item:has(button) .restore-row { flex: 1; min-width: 0; }
.restore-row__text { min-width: 0; overflow-wrap: anywhere; }
.restore-row small { display: block; color: var(--color-text-muted); }
.restore-row__check {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  margin: 0;
  accent-color: var(--color-primary);
}
details { margin-top: var(--space-3); }
summary { cursor: pointer; min-height: var(--size-control-md, 44px); }
.results { padding-inline-start: var(--space-5); margin: var(--space-2) 0; }
</style>

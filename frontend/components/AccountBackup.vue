<template>
  <div class="backup">
    <fieldset :disabled="Boolean(busy) || !loaded">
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

      <div class="actions">
        <MobileButton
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
          @click="openRestore"
        >
          从云端恢复
        </MobileButton>
      </div>

      <p
        v-if="status"
        role="status"
      >
        {{ status }}
      </p>

      <template v-if="mode === 'restore'">
        <p v-if="records.length">
          请选择要恢复的账号（默认不勾选）
        </p>
        <label
          v-for="{ name, file, email, error } in records"
          :key="name"
          class="restore-row"
        >
          <span>
            {{ file?.email || email || name }}
            <small v-if="file">{{ file.region }} · {{ formatTime(file.updatedAt) }}</small>
            <small v-if="error">读取失败 · {{ error }}</small>
          </span>
          <input
            v-if="!error"
            v-model="selected"
            type="checkbox"
            :value="name"
          >
        </label>
      </template>

      <template v-if="mode === 'backup' || (mode === 'restore' && records.some(record => !record.error))">
        <MobileInput
          v-model="master"
          label="备份主密码"
          type="password"
          autocomplete="off"
        >
          <template #label-info>
            <details class="info">
              <summary aria-label="关于备份主密码">
                ⓘ
              </summary>
              <div class="info-bubble">
                至少 8 位，短密码有离线爆破风险<br>
                忘记主密码后无法恢复备份<br>
                主密码仅在当前操作中使用，WebDAV 配置保存在此浏览器
              </div>
            </details>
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
        {{ result.email }} · {{ result.message }}
      </li>
    </ul>
    <details v-if="lastBackup">
      <summary>上次备份 · {{ formatTime(lastBackup.time) }} · {{ summarize(lastBackup.results) }}</summary>
      <ul class="results">
        <li
          v-for="result in lastBackup.results"
          :key="result.email"
        >
          {{ result.email }} · {{ result.message }}
        </li>
      </ul>
      <p v-if="!lastBackup.results.length">
        本地没有可备份的账号
      </p>
    </details>
  </div>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue'
import MobileButton from './MobileButton.vue'
import MobileInput from './MobileInput.vue'
import { backupAccounts, importAccounts, listBackups, previewRestore } from '../utils/accountBackup.js'
import { readBackupSetting, writeBackupSetting } from '../utils/backupSettings.js'
import { listAppleAccounts, loadAppleAccount, saveAppleAccount } from '../utils/credentials.js'
import { createDav, davDefaults } from '../utils/webdav.js'

defineProps({ ready: Boolean })
const emit = defineEmits(['restored'])
const config = reactive({ ...davDefaults })
const loaded = ref(false)
const lastBackup = ref(null)
const status = ref('')
const busy = ref('')
const mode = ref('')
const master = ref('')
const confirmation = ref('')
const records = ref([])
const selected = ref([])
const preview = ref([])
const restoreResults = ref([])
const localEmails = ref(new Set())

onMounted(async () => {
  try {
    Object.assign(config, await readBackupSetting('config'))
    lastBackup.value = await readBackupSetting('lastBackup')
  } catch {
    status.value = '读取本地备份设置失败'
  } finally {
    loaded.value = true
  }
})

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
  busy.value = action
  status.value = pending
  try {
    await operation()
  } catch (error) {
    status.value = error.message || '操作失败'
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
    const dav = configuredDav()
    const emails = await listAppleAccounts()
    const results = await backupAccounts(emails, loadAppleAccount, dav, password)
    lastBackup.value = { time: new Date().toISOString(), results }
    mode.value = ''
    const summary = results.length ? `备份完成 · ${summarize(results)}` : '本地没有可备份的账号'
    status.value = summary
    try {
      await writeBackupSetting('lastBackup', { time: lastBackup.value.time, results })
    } catch {
      status.value = `${summary} · 保存备份结果失败`
    }
    await rememberConfig(status.value)
  })
}

function openRestore() {
  clearFlow()
  return run('list', '正在读取云端账号…', async () => {
    records.value = await listBackups(configuredDav())
    mode.value = 'restore'
    const summary = records.value.length ? '云端备份列表已读取' : '云端目录中没有账号备份'
    status.value = summary
    await rememberConfig(summary)
  })
}

function runPreview() {
  return run('preview', '正在解密所选账号…', async () => {
    if (master.value.length < 8) throw new Error('主密码至少 8 位')
    const password = master.value
    master.value = ''
    const { entries, failures } = await previewRestore(records.value, new Set(selected.value), password)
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
    const results = await importAccounts(preview.value, saveAppleAccount)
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
fieldset { border: 0; padding: 0; margin: 0; min-width: 0; display: grid; gap: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.restore-row { display: flex; align-items: center; gap: var(--space-2); }
.restore-row { justify-content: space-between; padding: var(--space-2) 0; border-bottom: 1px solid var(--color-border); }
.restore-row small { display: block; color: var(--color-text-muted); }
.restore-row input { flex-shrink: 0; }
details { margin-top: var(--space-3); }
summary { cursor: pointer; }
.info { position: relative; margin: 0; }
.info summary { list-style: none; }
.info-bubble {
  position: absolute;
  z-index: 1;
  width: min(230px, 52vw);
  padding: var(--space-2);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-size-caption);
}
.results { padding-inline-start: var(--space-5); margin: var(--space-2) 0; }
</style>

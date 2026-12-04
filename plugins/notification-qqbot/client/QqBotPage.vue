<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { act, errorMessage, query, type Page } from '@auto-mas/plugin-sdk/web/api'
import './management.css'

type Status = { mode: 'qr' | 'manual'; paired: boolean; manual: boolean; direct: boolean; groupCount: number }
type Pairing = { id: string; qrImage: string; expiresAt: string }
type PairingResult = { status: 'waiting' | 'scanned' | 'paired' | 'expired' | 'canceled'; message: string }
const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const status = ref<Status>()
const pairing = ref<Pairing>()
const busy = ref('')
const message = ref('')
const error = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
let loadingStatus: AbortController | undefined
let disposed = false

async function loadStatus() {
  loadingStatus?.abort()
  const request = loadingStatus = new AbortController()
  try {
    const value = await query('notification-qqbot.status', {}, request.signal) as Status
    if (!request.signal.aborted) status.value = value
  } catch (cause) { if (!request.signal.aborted) error.value = errorMessage(cause) }
}

function cancel() {
  clearTimeout(timer)
  const current = pairing.value
  pairing.value = undefined
  if (current) void act('notification-qqbot.cancel', { id: current.id }).catch(() => {})
}

async function poll(current: Pairing) {
  if (pairing.value?.id !== current.id || disposed) return
  if (Date.now() >= Date.parse(current.expiresAt)) {
    cancel()
    message.value = '二维码已过期，请重新生成'
    return
  }
  try {
    const result = await act('notification-qqbot.poll', { id: current.id }) as PairingResult
    if (pairing.value?.id !== current.id || disposed) return
    message.value = result.message
    error.value = ''
    if (result.status === 'waiting' || result.status === 'scanned') {
      timer = setTimeout(() => void poll(current), 2000)
      return
    }
    pairing.value = undefined
    if (result.status === 'paired') {
      await loadStatus()
      emit('changed')
    }
  } catch (cause) {
    if (pairing.value?.id !== current.id || disposed) return
    error.value = errorMessage(cause)
    timer = setTimeout(() => void poll(current), 4000)
  }
}

async function start() {
  if (busy.value) return
  cancel()
  busy.value = 'start'
  error.value = ''
  try {
    const current = await act('notification-qqbot.start') as Pairing
    if (disposed) {
      void act('notification-qqbot.cancel', { id: current.id }).catch(() => {})
      return
    }
    if (!current.qrImage.startsWith('data:image/svg+xml;base64,')) throw new Error('后端返回的二维码格式无效')
    pairing.value = current
    message.value = '请使用手机 QQ 扫描二维码'
    timer = setTimeout(() => void poll(current), 2000)
  } catch (cause) { if (!disposed) error.value = errorMessage(cause) }
  finally { busy.value = '' }
}

async function testSend() {
  if (busy.value) return
  busy.value = 'test'
  error.value = ''
  try { await act('notification-qqbot.test'); ElMessage.success('测试通知已提交') }
  catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = '' }
}

async function unbind() {
  if (busy.value) return
  try { await ElMessageBox.confirm('移除已保存的扫码绑定。需要时可以重新扫码。', '解绑 QQ 官方机器人', { type: 'warning' }) }
  catch { return }
  busy.value = 'unbind'
  error.value = ''
  cancel()
  try {
    await act('notification-qqbot.unbind', { confirmed: true })
    message.value = '已解除扫码绑定'
    await loadStatus()
    emit('changed')
  } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = '' }
}

watch(() => props.refresh, () => void loadStatus())
onMounted(loadStatus)
onBeforeUnmount(() => { disposed = true; loadingStatus?.abort(); cancel() })
</script>

<template>
  <section class="management-panel qqbot-panel" aria-label="QQ 官方机器人">
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
    <p v-if="status">
      当前授权方式：{{ status.mode === 'qr' ? (status.paired ? '已扫码绑定' : '等待扫码绑定') : (status.manual ? '已手动配置' : '等待填写机器人凭据') }}。
      {{ status.direct ? '单聊已启用。' : '' }}群聊接收目标 {{ status.groupCount }} 个。
    </p>
    <p v-if="status?.mode === 'manual'">扫码绑定完成后，可在插件配置中切换授权方式。</p>
    <div class="qqbot-actions">
      <el-button type="primary" :loading="busy === 'start'" :disabled="!!busy" @click="start">
        {{ pairing ? '重新生成二维码' : '扫码绑定' }}
      </el-button>
      <el-button v-if="pairing" :disabled="!!busy" @click="cancel(); message = '已取消扫码'">取消扫码</el-button>
      <el-button v-if="status?.paired" :loading="busy === 'unbind'" :disabled="!!busy" @click="unbind">解绑</el-button>
      <el-button :loading="busy === 'test'" :disabled="!!busy || !status || (status.mode === 'qr' ? !status.paired : !status.manual)" @click="testSend">发送测试通知</el-button>
    </div>
    <img v-if="pairing" class="qqbot-code" :src="pairing.qrImage" alt="QQ 官方机器人绑定二维码" width="224" height="224" />
    <p v-if="message" role="status">{{ message }}</p>
  </section>
</template>

<style scoped>
.qqbot-panel { display: grid; gap: 16px; padding: 20px; }
.qqbot-panel p { margin: 0; }
.qqbot-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.qqbot-actions :deep(.el-button + .el-button) { margin-left: 0; }
.qqbot-code { display: block; max-width: 100%; height: auto; background: white; }
</style>

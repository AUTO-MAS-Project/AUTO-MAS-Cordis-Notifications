import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { CredentialVault, type EncryptedCredential } from '@auto-mas/plugin-sdk/server/community/vault'
import { renderQrSvgDataUrl } from '@auto-mas/plugin-sdk/server/community/qrcode'
import type { Store } from '@auto-mas/plugin-sdk/server/storage'
import { jsonObject, notificationJson, notificationText, NotificationHttpError, postJson } from '../../../../../shared/notifications/channel.ts'
import { NotificationError, type Notification } from '@auto-mas/plugin-sdk/server/notifications/service'

const api = 'https://api.bot.qq.com'
const portal = 'https://q.qq.com'
const collection = 'notification-qqbot'
const bindingId = 'notification-qqbot:pairing'
const validApp = /^\d{1,24}$/u
const validOpenId = /^[\w-]{1,128}$/u

type BotCredentials = { appId: string; clientSecret: string; userOpenId: string }
export type QqConfig = BotCredentials & { mode: 'qr' | 'manual'; direct: boolean; groupOpenIds: string[] }
type Binding = { id: string; secret: EncryptedCredential }
type Session = { id: string; key: Buffer; taskId: string; expires: number; active: AbortController }
type Poll = { status: 'waiting' | 'scanned' | 'paired' | 'expired' | 'canceled'; message: string }

function text(value: unknown) { return typeof value === 'string' ? value.trim() : '' }

function checkBusiness(response: Record<string, unknown>, error: string) {
  for (const field of ['code', 'retcode', 'errcode', 'errno']) {
    const code = response[field]
    if (code !== undefined && code !== 0 && code !== '0') throw new NotificationError(error)
  }
}

function decryptSecret(data: string, key: Buffer) {
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(data) || data.length > 2048) throw new Error()
    const raw = Buffer.from(data, 'base64')
    if (raw.length <= 28) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
    decipher.setAuthTag(raw.subarray(-16))
    const secret = Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString('utf8').trim()
    if (!secret) throw new Error()
    return secret
  } catch { throw new NotificationError('QQ 返回的绑定凭据无法验证，请重新扫码') }
}

export class QqBot {
  private readonly store: Store
  private readonly config: QqConfig
  private readonly vault: CredentialVault
  private readonly request: typeof fetch
  private readonly lifetime = new AbortController()
  private starting?: AbortController
  private current?: Session
  private polling?: { session: Session; result: Promise<Poll> }
  private token?: { appId: string; clientSecret: string; value: string; expires: number }
  private tokenRequest?: { appId: string; clientSecret: string; result: Promise<string> }
  private readonly groupSendAt = new Map<string, number>()

  constructor(dataDir: string, store: Store, config: QqConfig, request: typeof fetch = fetch) {
    this.store = store
    this.vault = new CredentialVault(dataDir, 'plugin')
    this.config = config
    this.request = request
  }

  async credentials() {
    if (this.config.mode === 'manual') return this.config
    const row = this.store.get<Binding>(collection, bindingId)
    if (!row) return undefined
    try { return JSON.parse(await this.vault.reveal(bindingId, row.secret)) as BotCredentials }
    catch { throw new NotificationError('QQ 绑定凭据无法读取，请重新扫码') }
  }

  status() {
    return { mode: this.config.mode, paired: !!this.store.get(collection, bindingId),
      manual: Boolean(this.config.appId && this.config.clientSecret), direct: this.config.direct,
      groupCount: this.config.groupOpenIds.filter(Boolean).length }
  }

  async start() {
    this.cancel()
    this.lifetime.signal.throwIfAborted()
    const starting = this.starting = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, starting.signal])
    const key = randomBytes(32)
    try {
      const response = await this.portal('/lite/create_bind_task', { key: key.toString('base64') }, signal)
      const taskId = text(response.task_id)
      signal.throwIfAborted()
      if (!taskId || taskId.length > 200) throw new NotificationError('QQ 未返回有效的扫码任务')
      const session = this.current = { id: randomUUID(), key, taskId, expires: Date.now() + 300_000, active: new AbortController() }
      const qr = new URL('/qqbot/openclaw/connect.html', portal)
      qr.searchParams.set('task_id', taskId)
      qr.searchParams.set('_wv', '2')
      return { id: session.id, qrImage: renderQrSvgDataUrl(qr.href), expiresAt: new Date(session.expires).toISOString() }
    } finally { if (this.starting === starting) this.starting = undefined }
  }

  async poll(id: string): Promise<Poll> {
    const session = this.current
    if (!session || session.id !== id) return { status: 'canceled', message: '扫码会话已关闭' }
    if (session.expires <= Date.now()) {
      this.cancel(id)
      return { status: 'expired', message: '二维码已过期，请重新生成' }
    }
    if (this.polling?.session === session) return this.polling.result
    const result = this.readPairing(session)
    this.polling = { session, result }
    try { return await result }
    finally { if (this.polling?.result === result) this.polling = undefined }
  }

  cancel(id?: string) {
    if (id && this.current?.id !== id) return
    this.starting?.abort()
    this.current?.active.abort()
    this.current = undefined
  }

  unbind() {
    this.cancel()
    this.token = undefined
    this.store.remove(collection, bindingId)
  }

  async close() {
    this.lifetime.abort()
    this.cancel()
    await Promise.allSettled([this.polling?.result, this.tokenRequest?.result])
  }

  private async portal(path: string, payload: unknown, signal: AbortSignal) {
    const response = await postJson(`${portal}${path}`, payload, signal, { Accept: 'application/json' }, this.request)
    const result = jsonObject(await notificationJson(response))
    checkBusiness(result, 'QQ 拒绝了扫码绑定请求，请重新发起')
    return jsonObject(result.data)
  }

  private async readPairing(session: Session): Promise<Poll> {
    const signal = AbortSignal.any([this.lifetime.signal, session.active.signal])
    const data = await this.portal('/lite/poll_bind_result', { task_id: session.taskId }, signal)
    signal.throwIfAborted()
    if (Number(data.status) === 3 || session.expires <= Date.now()) {
      this.cancel(session.id)
      return { status: 'expired', message: '二维码已过期，请重新生成' }
    }
    if (Number(data.status) === 1) return { status: 'scanned', message: '已扫描，请在手机 QQ 确认' }
    if (Number(data.status) !== 2) return { status: 'waiting', message: '请使用手机 QQ 扫描二维码' }
    const appId = text(data.bot_appid)
    const userOpenId = text(data.user_openid)
    if (!validApp.test(appId) || !validOpenId.test(userOpenId)) throw new NotificationError('QQ 未返回有效的机器人和接收人信息')
    const clientSecret = decryptSecret(text(data.bot_encrypt_secret), session.key)
    const secret = await this.vault.seal(bindingId, JSON.stringify({ appId, userOpenId, clientSecret }))
    signal.throwIfAborted()
    this.store.put<Binding>(collection, { id: bindingId, secret })
    this.token = undefined
    this.cancel(session.id)
    return { status: 'paired', message: 'QQ 官方机器人已绑定，凭据已加密保存' }
  }

  private async accessToken(credentials: BotCredentials) {
    const { appId, clientSecret } = credentials
    if (this.token?.appId === appId && this.token.clientSecret === clientSecret && this.token.expires > Date.now()) return this.token.value
    if (this.tokenRequest?.appId === appId && this.tokenRequest.clientSecret === clientSecret) return this.tokenRequest.result
    const result = (async () => {
      const response = await postJson(`${api}/app/getAppAccessToken`, { appId, clientSecret }, this.lifetime.signal, {}, this.request)
      const data = jsonObject(await notificationJson(response))
      checkBusiness(data, 'QQ 无法验证机器人 AppID 或 ClientSecret')
      const value = text(data.access_token)
      const expires = Number(data.expires_in)
      if (!value || !Number.isFinite(expires) || expires <= 0) throw new NotificationError('QQ 未返回有效的机器人访问凭据')
      this.token = { appId, clientSecret, value, expires: Date.now() + Math.max(0, expires - 60) * 1000 }
      return value
    })()
    this.tokenRequest = { appId, clientSecret, result }
    try { return await result }
    finally { if (this.tokenRequest?.result === result) this.tokenRequest = undefined }
  }

  async send(message: Notification, signal: AbortSignal) {
    const credentials = await this.credentials()
    if (!credentials || !validApp.test(credentials.appId) || !credentials.clientSecret) throw new NotificationError('请扫码绑定 QQ 官方机器人或完成手动配置')
    const targets = [...new Set(this.config.groupOpenIds.map(value => value.trim()).filter(Boolean))].map(id => ({ kind: 'groups', id }))
    if (this.config.direct) targets.unshift({ kind: 'users', id: credentials.userOpenId })
    if (!targets.length || targets.some(target => !validOpenId.test(target.id))) throw new NotificationError('请配置有效的 QQ 用户或群 OpenID 接收目标')
    const characters = Array.from(notificationText(message))
    const content = characters.length > 1500 ? `${characters.slice(0, 1499).join('')}…` : characters.join('')
    const outcomes = await Promise.allSettled(targets.map(async ({ kind, id }) => {
      if (kind === 'groups') {
        const now = Date.now()
        const next = Math.max(now, this.groupSendAt.get(id) ?? 0)
        this.groupSendAt.set(id, next + 3200)
        if (next > now) await wait(next - now, undefined, { signal })
      }
      const send = async (token: string) => {
        const response = await postJson(`${api}/v2/${kind}/${id}/messages`, { msg_type: 0, content }, signal,
          { Authorization: `QQBot ${token}`, 'X-Union-Appid': credentials.appId }, this.request)
        const result = jsonObject(await notificationJson(response))
        checkBusiness(result, 'QQ 拒绝发送消息，请核对目标权限与平台频控')
        if (!text(result.id)) throw new NotificationError('QQ 未返回消息回执')
      }
      const token = await this.accessToken(credentials)
      try { await send(token) }
      catch (error) {
        if (!(error instanceof NotificationHttpError) || error.status !== 401) throw error
        if (this.token?.value === token) this.token = undefined
        await send(await this.accessToken(credentials))
      }
    }))
    const failed = outcomes.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    return 'submitted' as const
  }
}

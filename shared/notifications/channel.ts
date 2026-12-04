import type { Context } from 'cordis'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import { ui, type Feature } from '@auto-mas/plugin-sdk/server/features'
import type { Component } from '@auto-mas/plugin-sdk/server/ui'
import type { SettingsService } from '@auto-mas/plugin-sdk/server/settings'
import { NotificationError, type Notification, type NotificationService, type DeliveryOutcome } from '@auto-mas/plugin-sdk/server/notifications/service'

export const eventFields = {
  task: Schema.boolean().default(true).description('发送任务运行结果'),
  community: Schema.boolean().default(true).description('发送游戏社区签到汇总'),
  failureOnly: Schema.boolean().default(false).description('仅发送包含失败或验证项的通知'),
}

type EventConfig = { task: boolean; community: boolean; failureOnly: boolean }

export function channelFeature<C extends Schema<any, EventConfig>>(options: {
  id: string
  name: string
  description: string
  config: C
  prepare?(ctx: Context, config: ReturnType<C>): void
  available?(config: ReturnType<C>): string | undefined
  send(config: ReturnType<C>, message: Notification, signal: AbortSignal): Promise<DeliveryOutcome>
}): Feature {
  const { id, name, description, config } = options
  return { id, name, description, component: { Config: config, inject: ['mas.notifications'], apply(ctx: Context, current: ReturnType<C>) {
    const notifications = ctx.get('mas.notifications') as NotificationService
    options.prepare?.(ctx, current)
    const unavailable = options.available?.(current)
    notifications.register(ctx, { id, label: name, events: [...current.task ? ['task' as const] : [], ...current.community ? ['community' as const] : []],
      failureOnly: current.failureOnly, send: (message, signal) => {
        if (unavailable) throw new NotificationError(unavailable)
        return options.send(current, message, signal)
      } })
    ctx.inject(['mas.ui'], scope => {
      const action = `${id}.test`
      const components: Component[] = [
        { type: 'choices', title: name, items: [{ label: '配置渠道', description, href: `/plugins?plugin=${id}` }] },
        ...(unavailable ? [{ type: 'text' as const, title: '渠道状态', text: unavailable }] : [
          { type: 'form' as const, title: name, action, fields: [], result: true, submitLabel: '发送测试通知' },
        ]),
      ]
      ui(scope).panel(scope, id, components, {}, { [action]: () => notifications.test(id) })
      scope.inject(['mas.settings'], settingsScope => {
        const settings = settingsScope.get('mas.settings') as SettingsService
        settings.section(settingsScope, 'notifications', { title: '通知', order: 10, components: [
          { type: 'plugin-config', title: name, fixed: { id } },
          ...components.slice(1),
        ] })
      })
    })
  } } }
}

export function notificationText(message: Notification) {
  return `${message.title}\n${message.text}`
}

export function httpAddress(value: string, message = '请配置有效的 HTTP(S) 服务地址') {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new NotificationError(message)
  return url
}

export async function postJson(address: URL | string, payload: unknown, signal: AbortSignal, headers: Record<string, string> = {}, request = fetch) {
  let response: Response
  try {
    response = await request(address, { method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) })
  } catch { throw new NotificationError('连接通知服务失败或超时') }
  if (!response.ok) {
    await response.body?.cancel()
    throw new NotificationHttpError(response.status)
  }
  return response
}

export class NotificationHttpError extends NotificationError {
  readonly status: number

  constructor(status: number) {
    super(`通知服务返回 HTTP ${status}`)
    this.status = status
  }
}

export async function notificationJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new NotificationError('通知服务返回空响应')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 256 * 1024) {
        await reader.cancel()
        throw new NotificationError('通知服务返回的数据过大')
      }
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch (error) {
    if (error instanceof NotificationError) throw error
    throw new NotificationError('通知服务返回无效响应')
  } finally { reader.releaseLock() }
}

export function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

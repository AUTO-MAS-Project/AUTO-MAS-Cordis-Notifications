import type { Context } from 'cordis'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import { text, ui, type Feature, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { eventFields } from '../../../shared/notifications/channel.ts'
import { QqBot } from './lib/notifications/qqbot.ts'
import type { NotificationService, NotificationType } from '@auto-mas/plugin-sdk/server/notifications/service'
import type { SettingsService } from '@auto-mas/plugin-sdk/server/settings'
import type { Component } from '@auto-mas/plugin-sdk/server/ui'

const id = 'notification-qqbot'
const route = '/settings/qqbot'
const appId = Schema.string().description('手动配置的机器人 AppID')
const clientSecret = Schema.string().role('secret').description('手动配置的机器人 ClientSecret')
const Config = Schema.intersect([
  Schema.object({
    mode: Schema.union(['qr', 'manual'] as const).default('qr').description('机器人授权方式'),
    direct: Schema.boolean().default(true).description('发送至 QQ 单聊'),
    userOpenId: Schema.string().default('').description('手动配置单聊目标的用户 OpenID'),
    groupOpenIds: Schema.array(Schema.string()).default([]).description('群聊目标的群 OpenID 列表'),
    ...eventFields,
  }),
  Schema.union([
    Schema.object({ mode: Schema.const('qr').default('qr'), appId: appId.default(''), clientSecret: clientSecret.default('') }),
    Schema.object({ mode: Schema.const('manual').required(), appId: appId.required(), clientSecret: clientSecret.required() }),
  ]),
])

export default function createFeature({ dataDir, database, publish }: FeatureRuntime): Feature {
  return { id, name: 'QQ 官方机器人通知', description: '通过 QQ 官方机器人向单聊或群聊发送通知', component: {
    Config, inject: ['mas.notifications'], apply(ctx: Context, config: ReturnType<typeof Config>) {
      const bot = new QqBot(dataDir, database, config)
      const notifications = ctx.get('mas.notifications') as NotificationService
      const events: NotificationType[] = []
      if (config.task) events.push('task')
      if (config.community) events.push('community')
      ctx.effect(() => () => bot.close())
      notifications.register(ctx, { id, label: 'QQ 官方机器人', events, failureOnly: config.failureOnly,
        send: (message, signal) => bot.send(message, signal) })
      ctx.inject(['mas.ui'], scope => {
        const components: Component[] = [{ type: 'choices', title: 'QQ 官方机器人', items: [
          { label: '管理 QQ 官方机器人', href: route, description: '扫码绑定、查看连接配置或发送测试通知' },
        ] }]
        ui(scope).panel(scope, id, components)
        ui(scope).scope(scope, { id, path: route, title: 'QQ 官方机器人', parent: '/settings', nav: false,
          view: 'builtin:notification-qqbot', links: [{ label: '手动配置及接收目标', href: `/plugins?plugin=${id}` }], components: [],
        }, { 'notification-qqbot.status': () => bot.status() }, {
          'notification-qqbot.start': () => bot.start(),
          'notification-qqbot.poll': async input => {
            const result = await bot.poll(text(input, 'id', '扫码会话'))
            if (result.status === 'paired') publish()
            return result
          },
          'notification-qqbot.cancel': input => bot.cancel(text(input, 'id', '扫码会话')),
          'notification-qqbot.unbind': input => {
            if (input.confirmed !== true) throw new Error('请确认解绑')
            bot.unbind()
            publish()
          },
          'notification-qqbot.test': () => notifications.test(id),
        })
        scope.inject(['mas.settings'], settingsScope => {
          const settings = settingsScope.get('mas.settings') as SettingsService
          settings.section(settingsScope, 'notifications', { title: '通知', order: 10, components: [
            ...components,
            { type: 'plugin-config', title: 'QQ 官方机器人配置', fixed: { id } },
          ] })
        })
      })
    },
  } }
}

import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { channelFeature, eventFields } from '../../../shared/notifications/channel.ts'
import { NotificationError } from '@auto-mas/plugin-sdk/server/notifications/service'

const Config = Schema.object(eventFields)

export default function createFeature({ desktopHost }: FeatureRuntime) {
  return channelFeature({ id: 'notification-windows', name: 'Windows 系统通知',
    description: '在运行 AUTO-MASC 的 Windows 桌面上显示通知', config: Config,
    available: () => process.platform !== 'win32' || !desktopHost?.notify ? '需要由 AUTO-MASC Windows 桌面客户端启动后端' : undefined,
    async send(_config, message) {
      if (!await desktopHost?.notify?.({ title: message.title, body: message.text })) {
        throw new NotificationError('系统未显示通知，请检查 Windows 通知权限及应用安装状态')
      }
      return 'sent'
    },
  })
}

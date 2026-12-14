import type { PlatformConfig, PlatformMatterbridge } from 'matterbridge'
import type { AnsiLogger } from 'matterbridge/logger'

import { SharkPlatform } from './platform.js'

export default function initializePlugin(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig): SharkPlatform {
  return new SharkPlatform(matterbridge, log, config)
}

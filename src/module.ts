import type { PlatformConfig, PlatformMatterbridge } from 'matterbridge'
import type { AnsiLogger } from 'matterbridge/logger'

import { SharkIQMatterPlatform } from './SharkIQMatterPlatform.js'

// Register our platform with Matterbridge.
export default function initializePlugin(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig): SharkIQMatterPlatform {
  return new SharkIQMatterPlatform(matterbridge, log, config)
}

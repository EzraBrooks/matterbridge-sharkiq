// Runtime edits to the config schema the Matterbridge UI renders. Pure.
//
// The login URL is ~600 characters with no spaces, and the UI's log view
// shortens any word over 100 characters to its first and last 20, so the log
// can't deliver it. Instead it goes into a field shown below the "Generate
// login URL" button. The field is a plain textarea, not readOnly: the UI
// renders readOnly fields disabled, and browsers won't select text in those.
// The UI caches schemas, so it shows up after a page reload.

import type { PlatformSchema } from 'matterbridge'

export const LOGIN_URL_FIELD = 'loginUrl'
const AFTER_FIELD = 'generateLoginUrl'

type Properties = Record<string, unknown>

function propertiesOf(schema: PlatformSchema): Properties {
  return typeof schema.properties === 'object' && schema.properties !== null
    ? schema.properties as Properties
    : {}
}

/** The schema with a "Login URL" field holding `url`, placed after the generate button. */
export function withLoginUrl(schema: PlatformSchema, url: string): PlatformSchema {
  const field = {
    'title': 'Login URL',
    'description': 'Copy this URL and open it in a browser on a device WITHOUT the SharkClean app. Sign in, then copy the address of the page it redirects to (it starts with com.sharkninja.shark://) into "Sign in" below.',
    'type': 'string',
    'default': url,
    'ui:widget': 'textarea',
  }
  const properties: Properties = {}
  let placed = false
  for (const [key, value] of Object.entries(propertiesOf(schema))) {
    if (key === LOGIN_URL_FIELD) {
      continue
    }
    properties[key] = value
    if (key === AFTER_FIELD) {
      properties[LOGIN_URL_FIELD] = field
      placed = true
    }
  }
  if (!placed) {
    properties[LOGIN_URL_FIELD] = field
  }
  return { ...schema, properties }
}

/** The schema without the "Login URL" field. */
export function withoutLoginUrl(schema: PlatformSchema): PlatformSchema {
  const properties = {
    ...propertiesOf(schema),
  }
  delete properties[LOGIN_URL_FIELD]
  return { ...schema, properties }
}

// Add seconds to a date
function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1000)
}

// Subtract seconds from a date
function subtractSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() - seconds * 1000)
}

function isValidDate(d: Date): boolean {
  return d instanceof Date && !Number.isNaN(d.getTime())
}

// Safely parse JSON with better error handling
function safeJsonParse(jsonString: string): { success: boolean, data?: any, error?: string } {
  try {
    // Check if input is a string
    if (typeof jsonString !== 'string') {
      return { success: false, error: 'Input is not a string' }
    }

    // Check if string is empty
    if (!jsonString.trim()) {
      return { success: false, error: 'Input is empty' }
    }

    // Check if string looks like HTML (common error response)
    if (jsonString.trim().startsWith('<')) {
      return { success: false, error: 'Input appears to be HTML, not JSON' }
    }

    const parsed = JSON.parse(jsonString)
    return { success: true, data: parsed }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error
        ? error.message
        : 'Unknown parsing error',
    }
  }
}

export { addSeconds, isValidDate, safeJsonParse, subtractSeconds }

/**
 * The largest delay a Node timer can hold, because it is stored in a signed
 * 32-bit integer. Roughly 24.85 days.
 */
export const MAX_TIMER_MS = 2147483647

/**
 * Keep a computed delay inside the range a Node timer can represent.
 *
 * Going over the limit does not throw. Node prints a TimeoutOverflowWarning and
 * quietly sets the delay to 1 ms, so a timer meant to fire in weeks fires a
 * thousand times a second instead - which for a polling loop means hammering
 * the service it polls.
 *
 * Clamping means a delay longer than 24.85 days simply fires at 24.85 days,
 * which for every setting here is early rather than wrong.
 */
export function safeTimerMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 1
  }
  return Math.min(Math.floor(ms), MAX_TIMER_MS)
}

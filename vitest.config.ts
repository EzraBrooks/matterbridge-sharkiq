import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // matterbridge's test-utils use expect/vi as globals.
    globals: true,
  },
})

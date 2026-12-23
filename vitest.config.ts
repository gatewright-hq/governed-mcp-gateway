import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      // Import *.yaml and *.x12 as text, matching wrangler's Text module rule.
      name: 'text-modules',
      transform(code, id) {
        if (id.endsWith('.yaml') || id.endsWith('.x12')) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      // Import *.yaml as text, matching wrangler's Text module rule.
      name: 'yaml-as-text',
      transform(code, id) {
        if (id.endsWith('.yaml')) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});

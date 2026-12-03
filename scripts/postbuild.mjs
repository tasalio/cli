import { writeFile } from 'node:fs/promises';

// dist/cjs needs its own package.json, or Node reads the CommonJS output as ESM ("type": "module").
await writeFile(new URL('../dist/cjs/package.json', import.meta.url), `${JSON.stringify({ type: 'commonjs' })}\n`);

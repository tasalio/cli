import { tasalio } from '@tasalio/cli/vite';

export default { build: { sourcemap: 'hidden' }, plugins: [tasalio({ strict: true })] };

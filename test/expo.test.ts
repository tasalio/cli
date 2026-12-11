import { describe, expect, it } from 'vitest';

import { patchBundlePhase } from '../src/expo.js';

// The phase `expo prebuild` writes.
const EXPO = `if [[ -f "$PODS_ROOT/../.xcode.env" ]]; then
  source "$PODS_ROOT/../.xcode.env"
fi

\`"$NODE_BINARY" --print "require('path').dirname(require.resolve('react-native/package.json')) + '/scripts/react-native-xcode.sh'"\`
`;

describe('the Expo config plugin', () => {
  it("runs React Native's bundle script through ours, once", () => {
    const patched = patchBundlePhase(EXPO)!;
    const line = patched.split('\n').find((l) => l.includes('react-native-xcode.sh'))!;

    expect(line).toMatch(/^\/bin\/sh `"\$NODE_BINARY" --print .*@tasalio\/cli\/package\.json.*tasalio-xcode\.sh'"` `"\$NODE_BINARY" --print .*react-native-xcode\.sh'"`$/);
    expect(patched.startsWith('if [[ -f')).toBe(true);
    expect(patchBundlePhase(patched)).toBe(patched);
  });

  it('says so instead of guessing when the phase is not the usual one', () => {
    expect(patchBundlePhase('echo custom')).toBeNull();
  });
});

describe('the Xcode upload script', () => {
  it.skipIf(process.platform === 'win32')('takes the release an Expo app reports when TASALIO_RELEASE is unset', async () => {
    const { mkdtemp, writeFile, readFile, chmod } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const dir = await mkdtemp(join(tmpdir(), 'tasalio-xcode-'));
    const node = join(dir, 'node');
    await writeFile(node, `#!/bin/sh\necho "$@" > "${join(dir, 'args')}"\n`);
    await chmod(node, 0o755);
    await writeFile(join(dir, 'main.jsbundle.map'), '{}');
    await writeFile(join(dir, 'react-native-xcode.sh'), 'exit 0\n');

    execFileSync('/bin/sh', ['react-native/tasalio-xcode.sh', join(dir, 'react-native-xcode.sh')], {
      env: { PATH: process.env['PATH'], NODE_BINARY: node, CONFIGURATION: 'Release', SOURCEMAP_FILE: join(dir, 'main.jsbundle.map'), EXPO_PUBLIC_TASALIO_RELEASE: 'app@1.2.3', MARKETING_VERSION: '1.2', CURRENT_PROJECT_VERSION: '7' },
    });

    expect(await readFile(join(dir, 'args'), 'utf8')).toContain('--release app@1.2.3');
  });
});

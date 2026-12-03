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

import { createRequire } from 'node:module';
import { join } from 'node:path';

const XCODE = "`\"$NODE_BINARY\" --print \"require('path').dirname(require.resolve('@tasalio/cli/package.json')) + '/react-native/tasalio-xcode.sh'\"`";

export const GRADLE = `apply from: new File(["node", "--print", "require.resolve('@tasalio/cli/package.json')"].execute(null, rootDir).text.trim(), "../react-native/tasalio.gradle")`;

/** The bundle phase's call to React Native's script, run through ours; null when it is not there. */
export function patchBundlePhase(script: string): string | null {
  if (script.includes('tasalio-xcode.sh')) return script;
  const patched = script.replace(/^(\s*)(`[^`\n]*react-native-xcode\.sh[^`\n]*`)/m, `$1/bin/sh ${XCODE} $2`);

  return patched === script ? null : patched;
}

type Mod = (config: unknown, action: (config: { modResults: unknown }) => unknown) => unknown;

/**
 * The Expo config plugin (`"plugins": ["@tasalio/cli"]`): release builds made by `expo prebuild`
 * and EAS Build upload their bundle's source map, on iOS and Android.
 */
export function withTasalioExpo(config: unknown): unknown {
  const plugins = createRequire(join(process.cwd(), 'package.json'))('expo/config-plugins') as { withAppBuildGradle: Mod; withXcodeProject: Mod };

  const android = plugins.withAppBuildGradle(config, (mod) => {
    const gradle = mod.modResults as { contents: string };
    if (!gradle.contents.includes('tasalio.gradle')) gradle.contents += `\n${GRADLE}\n`;

    return mod;
  });

  return plugins.withXcodeProject(android, (mod) => {
    const project = mod.modResults as { hash: { project: { objects: { PBXShellScriptBuildPhase?: Record<string, { shellScript?: string } | string> } } } };
    let found = false;
    for (const phase of Object.values(project.hash.project.objects.PBXShellScriptBuildPhase ?? {})) {
      if (typeof phase !== 'object' || typeof phase.shellScript !== 'string') continue;
      const patched = patchBundlePhase(JSON.parse(phase.shellScript) as string);
      if (patched === null) continue;
      phase.shellScript = JSON.stringify(patched);
      found = true;
    }
    if (!found) console.warn('[tasalio] no "Bundle React Native code and images" phase calls react-native-xcode.sh; add tasalio-xcode.sh by hand (see the README).');

    return mod;
  });
}

export default withTasalioExpo;

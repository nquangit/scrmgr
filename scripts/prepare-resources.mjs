// Builds scrcpy-server from vendor/scrcpy and the Frida scripts from agents/, and copies adb, into src-tauri/resources.
// Port of vendor/scrcpy/server/build_without_gradle.sh, which does not run on Windows.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
if (!sdk) throw new Error('Set ANDROID_HOME to an Android SDK with a platform, build-tools and platform-tools');

const latest = (dir) => {
  const found = readdirSync(join(sdk, dir)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  if (!found) throw new Error(`Nothing installed in ${join(sdk, dir)}`);
  return join(sdk, dir, found);
};
const exe = process.platform === 'win32' ? '.exe' : '';
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const filesIn = (dir, ext) =>
  readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(ext)).map((f) => join(dir, f));

const server = join(root, 'vendor/scrcpy/server');
if (!existsSync(join(server, 'src'))) throw new Error('Run: git submodule update --init');
const version = readFileSync(join(root, 'vendor/scrcpy/meson.build'), 'utf8').match(/version: '([^']+)'/)[1];
const expected = readFileSync(join(root, 'src-tauri/src/session.rs'), 'utf8').match(/SERVER_VERSION: &str = "([^"]+)"/)[1];
if (version !== expected) throw new Error(`Submodule is ${version} but session.rs expects ${expected}`);

const platform = latest('platforms');
const tools = latest('build-tools');
const out = join(root, 'src-tauri/target/server-build');
const gen = join(out, 'gen');
const classes = join(out, 'classes');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(gen, 'com/genymobile/scrcpy'), { recursive: true });
mkdirSync(classes, { recursive: true });
writeFileSync(join(gen, 'com/genymobile/scrcpy/BuildConfig.java'),
  `package com.genymobile.scrcpy;\npublic final class BuildConfig {\n  public static final boolean DEBUG = false;\n  public static final String VERSION_NAME = "${version}";\n}\n`);

// These constants only exist in newer SDK platforms; inlining them lets platform 35 compile the server.
const versionsFile = join(server, 'src/main/java/com/genymobile/scrcpy/AndroidVersions.java');
writeFileSync(join(gen, 'com/genymobile/scrcpy/AndroidVersions.java'), readFileSync(versionsFile, 'utf8')
  .replace('Build.VERSION_CODES.BAKLAVA', '36').replace('Build.VERSION_CODES.CINNAMON_BUN', '37'));

// On Windows aidl only accepts absolute, backslashed inputs.
const aidl = join(tools, `aidl${exe}`);
const aidlDir = join(server, 'src/main/aidl');
run(aidl, [`-o${gen}`, `-I${aidlDir}`, join(aidlDir, 'android/content/IOnPrimaryClipChangedListener.aidl')]);
run(aidl, [`-o${gen}`, `-I${aidlDir}`, '-p', join(platform, 'framework.aidl'), join(aidlDir, 'android/view/IDisplayWindowListener.aidl')]);

const androidJar = join(platform, 'android.jar');
const argFile = (name, lines) => {
  const path = join(out, name);
  writeFileSync(path, lines.map((l) => `"${l.replaceAll('\\', '/')}"`).join('\n'));
  return `@${path}`;
};
const sources = [...filesIn(join(server, 'src/main/java'), '.java').filter((f) => f !== versionsFile), ...filesIn(gen, '.java')];
run('javac', ['-nowarn', '-encoding', 'UTF-8', '-source', '1.8', '-target', '1.8',
  '-bootclasspath', androidJar,
  '-cp', [join(tools, 'core-lambda-stubs.jar'), gen].join(delimiter),
  '-d', classes, argFile('sources.txt', sources)]);

// d8 reads one unquoted argument per line.
const classList = join(out, 'classes.txt');
writeFileSync(classList, filesIn(classes, '.class').join('\n'));
run('java', ['-cp', join(tools, 'lib/d8.jar'), 'com.android.tools.r8.D8', '--release', '--min-api', '21',
  '--classpath', androidJar, '--output', join(out, 'server.zip'), `@${classList}`]);

const resources = join(root, 'src-tauri/resources');
mkdirSync(resources, { recursive: true });
renameSync(join(out, 'server.zip'), join(resources, 'scrcpy-server'));
copyFileSync(join(root, 'vendor/scrcpy/LICENSE'), join(resources, 'scrcpy-LICENSE.txt')); // required to redistribute the server
for (const file of filesIn(join(root, 'agents'), '.ts')) {
  run(process.execPath, [join(root, 'node_modules/frida-compile/dist/cli.js'), file, '-c', '-o', join(resources, `frida-${basename(file, '.ts')}.js`)]);
}
const adbFiles = process.platform === 'win32' ? ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'] : ['adb'];
for (const f of adbFiles) {
  const from = join(sdk, 'platform-tools', f);
  const to = join(resources, f);
  // A running adb daemon locks these files, so leave identical copies alone.
  if (!existsSync(to) || !readFileSync(from).equals(readFileSync(to))) copyFileSync(from, to);
}
console.log(`scrcpy-server ${version}, the Frida scripts and adb are in ${resources}`);

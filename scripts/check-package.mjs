/**
 * Checks the package exactly as npm would deliver it.
 *
 *   npm pack
 *   node scripts/check-package.mjs datalyr-web-<version>.tgz
 *
 * Installs the tarball into an empty project next to the version on npm before it, then:
 * - the files: what must be there is there, and nothing else is
 * - import and require work on this Node, without a browser (server rendering)
 * - types resolve in the three ways TypeScript looks for them, old and new TypeScript
 * - nothing public is gone: methods, their parameters, options and exported names of the
 *   version on npm are all still there. Not compared when the major version is higher.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const TYPESCRIPT = ['4.9.5', '5.9.3'];
const NAME = '@datalyr/web';
const tarball = resolve(process.argv[2] ?? '');
const VERSION = JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' })).version;
const dir = mkdtempSync(join(tmpdir(), 'package-'));
const problems = [];

/** Runs a program in the empty project. Returns its output, or notes the problem. */
function run(what, command, args) {
  try {
    const out = execFileSync(command, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`ok   ${what}`);
    return out;
  } catch (error) {
    problems.push(what);
    console.error(`FAIL ${what}\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
    return '';
  }
}
function check(what, wrong) {
  if (wrong.length === 0) return console.log(`ok   ${what}`);
  problems.push(what);
  console.error(`FAIL ${what}: ${wrong.join(', ')}`);
}

writeFileSync(join(dir, 'package.json'), '{ "name": "empty-project", "private": true }');
execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel', 'error', tarball, `published@npm:${NAME}@<=${VERSION}`,
  ...TYPESCRIPT.map((v) => `typescript-${v}@npm:typescript@${v}`)], { cwd: dir, stdio: 'inherit' });
// TypeScript takes two packages with the same name and version for one: give the old one its own.
const published = join(dir, 'node_modules/published/package.json');
const before = JSON.parse(readFileSync(published, 'utf8'));
writeFileSync(published, JSON.stringify({ ...before, name: 'published' }));
const compare = before.version.split('.')[0] === VERSION.split('.')[0];
console.log(compare ? `Compared with ${before.version}.` : `Not compared with ${before.version}: ${VERSION} may remove things.`);

// ---- files ---------------------------------------------------------------------------
const root = join(dir, 'node_modules', NAME);
const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
  .map((f) => join(f.parentPath ?? f.path, f.name).slice(root.length + 1));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const named = [pkg.main, pkg.module, pkg.types, pkg.unpkg, pkg.jsdelivr, ...Object.values(pkg.exports['.'])].map((f) => f.replace(/^\.\//, ''));
const needed = [...named, 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'dist/datalyr.min.js', 'dist/datalyr.pixels.min.js', 'dist/datalyr.replay.min.js'];
check('every file it needs is there', needed.filter((f) => !files.includes(f)));
check('no other files', files.filter((f) => !/^(package\.json|README\.md|LICENSE|THIRD-PARTY-NOTICES\.md|CHANGELOG\.md|dist\/[\w./-]+\.(js|js\.map|d\.ts))$/.test(f) || /test/.test(f)));
check('installs no other package', Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }));

// ---- Node, no browser ----------------------------------------------------------------
const use = `if (typeof sdk.datalyr.track !== 'function' || sdk.default !== sdk.datalyr) throw new Error('exports: ' + Object.keys(sdk));
sdk.createDatalyrInstance();`;
writeFileSync(join(dir, 'use.mjs'), `import * as sdk from '${NAME}';\n${use}`);
writeFileSync(join(dir, 'use.cjs'), `const sdk = require('${NAME}');\n${use}`);
run(`import on Node ${process.version}`, process.execPath, ['use.mjs']);
run(`require on Node ${process.version}`, process.execPath, ['use.cjs']);

// ---- types ---------------------------------------------------------------------------
writeFileSync(join(dir, 'types.ts'), `
import { datalyr, createDatalyrInstance } from '${NAME}';
import type { DatalyrConfig } from '${NAME}';

const config: DatalyrConfig = { workspaceId: 'example' };
datalyr.init(config);
datalyr.track('signup', { plan: 'pro' });
datalyr.identify('user-1', { email: 'user@example.com' });
createDatalyrInstance().track('signup');
// @ts-expect-error a wrong type is an error, so the types are really read
datalyr.track(5);
`);
if (compare) writeFileSync(join(dir, 'compare.ts'), `
import type * as Now from '${NAME}';
import type * as Before from 'published';

// Everything public that the version on npm has, with types that still fit.
type Public<T> = { [K in keyof T]: T[K] };
declare const now: Public<typeof Now.datalyr>;
export const before: Public<typeof Before.datalyr> = now;
declare const oldConfig: Before.DatalyrConfig;
export const newConfig: Now.DatalyrConfig = oldConfig;
// TypeScript lets a method lose a parameter, and an object an optional key: look at both.
type Old = Public<typeof Before.datalyr>;
type New = Public<typeof Now.datalyr>;
type Changed = { [K in keyof Old]: Old[K] extends (...args: infer A) => unknown
  ? New[K & keyof New] extends (...args: infer B) => unknown ? ([A] extends [B] ? never : K) : K
  : never }[keyof Old];
export const sameParameters: [Changed] extends [never] ? true : Changed = true;
declare const oldOption: keyof Before.DatalyrConfig;
export const sameOptions: keyof Now.DatalyrConfig = oldOption;
`);
if (compare) {
  // Exported names, types included.
  const ts = createRequire(join(dir, 'x.js'))(`typescript-${TYPESCRIPT.at(-1)}`);
  const names = (name) => {
    const file = join(dir, 'node_modules', name, 'dist/index.d.ts');
    const program = ts.createProgram([file], { types: [] });
    const checker = program.getTypeChecker();
    return checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file))).map((s) => s.name);
  };
  const now = names(NAME);
  const old = names('published');
  check(`all ${old.length} exported names are still there`, old.length > 1 ? old.filter((n) => !now.includes(n)) : ['none found']);
}
for (const version of TYPESCRIPT) {
  const ways = [['node', 'es2020'], ['node16', 'node16'], ...(version.startsWith('4') ? [] : [['bundler', 'es2020']])];
  for (const [resolution, module] of ways) {
    run(`types: TypeScript ${version}, moduleResolution ${resolution}`, process.execPath, [`node_modules/typescript-${version}/bin/tsc`,
      '--noEmit', '--strict', '--target', 'es2020', '--lib', 'es2020,dom', '--module', module, '--moduleResolution', resolution, 'types.ts', ...(compare ? ['compare.ts'] : [])]);
  }
}

rmSync(dir, { recursive: true, force: true });
if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s) in the package.`);
  process.exit(1);
}
console.log('\nThe package is fine.');

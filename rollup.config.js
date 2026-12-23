import typescript from '@rollup/plugin-typescript';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import terser from '@rollup/plugin-terser';
import replace from '@rollup/plugin-replace';
import { readFileSync } from 'fs';

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));

const banner = `/**
 * ${pkg.name} v${pkg.version}
 * ${pkg.description}
 * (c) ${new Date().getFullYear()} ${pkg.author}
 * Released under the ${pkg.license} License
 */`;

// terser keeps comments that start with `/*!`: the recorder contains code from others.
const replayBanner = `/*! ${pkg.name} v${pkg.version} replay | contains rrweb, fflate and base64-arraybuffer (MIT) | licenses: https://github.com/datalyr/web/blob/main/THIRD-PARTY-NOTICES.md */`;

// Inject the sdk_version literal from package.json at build time. The
// constant used to be hand-maintained in src/index.ts and drifted (payloads said
// 1.7.4 while the package was 1.7.5) — with the placeholder replaced here it can
// never drift again. Runs BEFORE typescript so the emitted JS (and its sourcemap)
// carries the real version string, which scripts/check-bundle.js then verifies
// against package.json in the deployable bundles.
const injectSdkVersion = () => replace({
  preventAssignment: true,
  values: { __SDK_VERSION__: pkg.version }
});

export default [
  // Browser build (IIFE)
  {
    input: 'src/index.ts',
    output: [
      {
        file: 'dist/datalyr.js',
        format: 'iife',
        name: 'Datalyr',
        banner,
        sourcemap: true
      },
      {
        file: 'dist/datalyr.min.js',
        format: 'iife',
        name: 'Datalyr',
        banner,
        plugins: [terser()],
        sourcemap: true
      }
    ],
    plugins: [
      injectSdkVersion(),
      resolve({
        browser: true,
        preferBuiltins: false
      }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.build.json',
        declaration: false,
        declarationMap: false
      })
    ]
  },
  
  // ESM build
  {
    input: 'src/index.ts',
    output: [
      {
        file: 'dist/datalyr.esm.js',
        format: 'es',
        banner,
        sourcemap: true
      },
      {
        file: 'dist/datalyr.esm.min.js',
        format: 'es',
        banner,
        plugins: [terser()],
        sourcemap: true
      }
    ],
    plugins: [
      injectSdkVersion(),
      resolve({
        browser: true,
        preferBuiltins: false
      }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.build.json',
        declaration: true,
        declarationDir: 'dist',
        declarationMap: true
      })
    ]
  },
  
  // Session replay recorder (dl.replay.<version>.js on the CDN). A separate entry that
  // src/index.ts never imports: replay-loader.ts injects it on demand, so rrweb and
  // fflate stay out of dl.js (scripts/check-bundle.js enforces that).
  {
    input: 'src/replay/recorder.ts',
    // rrweb-snapshot's ESM build inlines postcss (used only by rebuild(), which heat mode
    // never calls) behind an unannotated top-level `requirePostcss()` call; marking it
    // pure lets rollup drop ~25 KB gz of it.
    treeshake: { manualPureFunctions: ['requirePostcss'] },
    output: [
      {
        file: 'dist/datalyr.replay.min.js',
        format: 'iife',
        banner: replayBanner,
        plugins: [terser()],
        sourcemap: true
      }
    ],
    plugins: [
      injectSdkVersion(),
      resolve({
        browser: true,
        preferBuiltins: false
      }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.build.json',
        declaration: false,
        declarationMap: false
      })
    ]
  },

  // Destination pixels (dl.pixels.<version>.js on the CDN): ad-platform browser
  // pixels that run next to a DATALYR server sender (AppLovin, X, LinkedIn).
  // A separate entry src/index.ts never imports: src/destination-pixels.ts injects
  // it only when /container-scripts configures one, so dl.js stays free of it
  // (scripts/check-bundle.js enforces that).
  {
    input: 'src/pixels/index.ts',
    output: [
      {
        file: 'dist/datalyr.pixels.min.js',
        format: 'iife',
        banner,
        plugins: [terser()],
        sourcemap: true
      }
    ],
    plugins: [
      injectSdkVersion(),
      resolve({
        browser: true,
        preferBuiltins: false
      }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.build.json',
        declaration: false,
        declarationMap: false
      })
    ]
  },

  // CommonJS build
  {
    input: 'src/index.ts',
    output: [
      {
        file: 'dist/datalyr.cjs.js',
        format: 'cjs',
        banner,
        sourcemap: true
      }
    ],
    plugins: [
      injectSdkVersion(),
      resolve({
        browser: true,
        preferBuiltins: false
      }),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.build.json',
        declaration: false,
        declarationMap: false
      })
    ]
  }
];
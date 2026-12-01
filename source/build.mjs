import { build } from 'esbuild';
import fs from 'node:fs';
fs.rmSync('dist', { recursive: true, force: true });
for (const d of ['dist/icons/fonts', 'dist/fonts', 'dist/jassub']) fs.mkdirSync(d, { recursive: true });
const common = { bundle: true, minify: true, format: 'esm', target: 'es2022', logLevel: 'warning', external: ['node:*'] };
await build({ ...common, entryPoints: ['src/app.js'], outfile: 'dist/app.js' });
await build({ ...common, entryPoints: ['src/mkv-worker.js'], outfile: 'dist/mkv-worker.js' });
// "desynchronized" canvases are drawn as opaque black on many GPUs and phones, hiding the video
const opaqueFix = { name: 'jassub-transparent', setup(b) {
  b.onLoad({ filter: /jassub[\\/]dist[\\/]worker[\\/]renderers[\\/].*\.js$/ }, a => ({
    contents: fs.readFileSync(a.path, 'utf8').replace(/desynchronized:\s*true/g, 'desynchronized: false'), loader: 'js' }));
} };
await build({ ...common, plugins: [opaqueFix], entryPoints: ['node_modules/jassub/dist/worker/worker.js'], outfile: 'dist/jassub-worker.js' });
if (/desynchronized:(!0|true)/.test(fs.readFileSync('dist/jassub-worker.js', 'utf8'))) throw new Error('desynchronized still on');
const copy = (a, b) => fs.copyFileSync(a, b);
for (const f of ['index.html', 'style.css']) copy('src/' + f, 'dist/' + f);
copy('node_modules/bootstrap-icons/font/bootstrap-icons.min.css', 'dist/icons/bootstrap-icons.min.css');
for (const f of fs.readdirSync('node_modules/bootstrap-icons/font/fonts')) copy('node_modules/bootstrap-icons/font/fonts/' + f, 'dist/icons/fonts/' + f);
for (const f of ['Vazirmatn-Regular.woff2', 'Vazirmatn-Bold.woff2']) copy('node_modules/vazirmatn/fonts/webfonts/' + f, 'dist/fonts/' + f);
for (const f of fs.readdirSync('node_modules/jassub/dist/wasm')) if (/\.(js|wasm)$/.test(f)) copy('node_modules/jassub/dist/wasm/' + f, 'dist/jassub/' + f);
copy('node_modules/jassub/dist/default.woff2', 'dist/jassub/default.woff2');
fs.writeFileSync('dist/.nojekyll', '');

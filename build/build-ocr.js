const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const entry = path.join(__dirname, 'ocr', 'entry.js');
const outfiles = [
  path.join(root, 'js', 'ocr', 'offline-ocr-core.js'),
  path.join(root, 'www', 'js', 'ocr', 'offline-ocr-core.js')
];

Promise.all(outfiles.map((outfile) => esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['chrome100'],
  outfile,
  plugins: [{
    name: 'ort-global',
    setup(build) {
      build.onResolve({ filter: /^onnxruntime-web$/ }, () => ({
        path: path.join(__dirname, 'ocr', 'ort-shim.js')
      }));
    }
  }]
}))).then(() => {
  console.log('offline-ocr-core.js built for js/ and www/');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});

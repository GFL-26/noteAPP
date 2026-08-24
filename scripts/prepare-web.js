'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const www = path.join(root, 'www');

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  fs.cpSync(src, dest, { recursive: true, force: true });
}

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });

for (const name of ['index.html', 'app.html', 'ocr-test.html']) {
  const src = path.join(root, name);
  if (fs.existsSync(src)) {
    copyFile(src, path.join(www, name));
  }
}

copyDir(path.join(root, 'js'), path.join(www, 'js'));

const assets = path.join(root, 'assets');
if (fs.existsSync(assets)) {
  copyDir(assets, path.join(www, 'assets'));
}

console.log('www/ generated from root web source.');

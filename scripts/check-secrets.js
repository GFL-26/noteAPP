'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const patterns = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /(?:api[_-]?key|secret[_-]?key)\s*[:=]\s*['"][A-Za-z0-9_-]{16,}['"]/,
  /(?:access_token|client_secret)\s*[:=]\s*['"][A-Za-z0-9_-]{16,}['"]/,
  /https:\/\/llm-[a-z0-9-]+\.aliyuncs\.com/,
  /https:\/\/[a-z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com/
];

const forbiddenNames = [
  /^资源\.txt$/,
  /(^|[/\\])local\.properties$/,
  /google-services\.json$/,
  /\.(?:apk|aab|keystore|jks|pem|p12|key)$/i
];

function listFiles() {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  return out.split('\0').filter(Boolean);
}

function isBinary(buf) {
  return buf.includes(0);
}

const files = listFiles();
const problems = [];

for (const file of files) {
  for (const rule of forbiddenNames) {
    if (rule.test(file)) {
      problems.push(file + ': forbidden file name');
    }
  }

  const abs = path.resolve(file);
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch (err) {
    continue;
  }
  if (isBinary(buf)) continue;

  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const rule of patterns) {
      const match = lines[i].match(rule);
      if (match) {
        problems.push(file + ':' + (i + 1) + ': potential secret: ' + match[0].slice(0, 60));
      }
    }
  }
}

if (problems.length > 0) {
  console.error('SECURITY CHECK FAILED');
  for (const problem of problems) {
    console.error('  ' + problem);
  }
  process.exit(1);
}

console.log('SECURITY CHECK OK: no secrets or forbidden files found.');

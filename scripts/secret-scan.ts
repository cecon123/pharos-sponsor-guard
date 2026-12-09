#!/usr/bin/env tsx
/**
 * Scans repository files (excluding node_modules, dist, .git, .secrets) for:
 * 1. Recognizable PRIVATE_KEY_*=<64-hex> assignments
 * 2. Any concrete secret values present in local .env or .secrets/*.env
 */

import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const knownSecrets: string[] = [];
function collectSecretsFromFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const val = trimmed.slice(trimmed.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '').replace(/^0x/i, '');
    if (/^[0-9a-f]{64}$/i.test(val)) {
      knownSecrets.push(val.toLowerCase());
    }
  }
}

collectSecretsFromFile(path.join(rootDir, '.env'));
const secretsDir = path.join(rootDir, '.secrets');
if (fs.existsSync(secretsDir)) {
  for (const f of fs.readdirSync(secretsDir)) {
    if (f.endsWith('.env')) collectSecretsFromFile(path.join(secretsDir, f));
  }
}

const PRIVATE_KEY_ASSIGNMENT = /(?:PRIVATE_KEY\w*|SECRET_KEY\w*)\s*[:=]\s*['"]?(?:0x)?[0-9a-f]{64}['"]?/i;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.secrets']);

const violations: string[] = [];
let filesScanned = 0;

function walk(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (entry.name === '.env' || (entry.name.endsWith('.env') && entry.name !== '.env.example')) {
      continue;
    }
    filesScanned++;
    const rel = path.relative(rootDir, full);
    const text = fs.readFileSync(full, 'utf8');
    const lower = text.toLowerCase();

    if (PRIVATE_KEY_ASSIGNMENT.test(text)) {
      violations.push(`${rel}: matched private-key assignment pattern`);
    }
    for (const secret of knownSecrets) {
      if (lower.includes(secret)) {
        violations.push(`${rel}: contains local secret key material`);
      }
    }
  }
}

walk(rootDir);

console.log(
  JSON.stringify(
    {
      passed: violations.length === 0,
      filesScanned,
      localSecretsChecked: knownSecrets.length,
      violations,
    },
    null,
    2,
  ),
);

if (violations.length > 0) {
  process.exit(1);
}

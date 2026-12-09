#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { assertSafeBuildPlan, readJsonFile } from './build-unpacked.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export function buildSafari(rootDir = root) {
  const [plan] = assertSafeBuildPlan([
    { browser: 'safari', sourceDir: 'src/safari', outDir: 'build/safari' },
  ], rootDir);
  const { version } = readJsonFile(path.join(rootDir, 'package.json'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Expected a three-part WebBrain release version');
  }
  const manifest = readJsonFile(path.join(plan.sourcePath, 'manifest.json'));
  manifest.version = version;
  rmSync(plan.outputPath, { recursive: true, force: true });
  cpSync(plan.sourcePath, plan.outputPath, { recursive: true });
  const icons = Object.values(manifest.icons);
  mkdirSync(path.join(plan.outputPath, 'icons'), { recursive: true });
  for (const icon of icons) {
    cpSync(path.join(rootDir, 'src/chrome', icon), path.join(plan.outputPath, icon));
  }
  cpSync(path.join(rootDir, 'src/chrome/LICENSE'), path.join(plan.outputPath, 'LICENSE'));
  writeFileSync(path.join(plan.outputPath, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return plan.outputPath;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(`Safari Web Extension resources: ${buildSafari()}`);
}

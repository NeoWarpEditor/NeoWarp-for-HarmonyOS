#!/usr/bin/env node
/**
 * 精准同步上游 NeoWarp 2.4.0 对四个模块的修改到鸿蒙版 rawfile：
 *   - NeoWarp AI / SOLO（共用 ai-assistant.html 设置页）
 *   - 桌面设置（desktop-settings.html）
 *   - 扩展编辑器（ai-shared.js / ai-panel / extension-editor.*）
 *
 * 原则：
 *   1. 只覆盖上游「实质更新」的源文件，纯换行差异不动；
 *   2. HTML 覆盖后按 prepare_offline.mjs 的规则重新注入 CSP + harmony-bridge.js；
 *   3. 保留鸿蒙定制文件（ai/remote-bridge.js 的离线守卫、assets/nw-core.js 的
 *      openRoute 覆盖、assets/shims/* 的 harmony 适配、harmony-bridge.js 本身）；
 *   4. 刷新 asset-manifest.json 中被修改文件的 sha256。
 *
 * 用法：
 *   node scripts/sync_upstream_modules.mjs --ref /tmp/nw-distweb-ref
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(__dirname, '..');
const OUT = path.join(PROJECT, 'entry/src/main/resources/rawfile/neowarp');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const REF = path.resolve(arg('ref', '/tmp/nw-distweb-ref'));
const DRY = argv.includes('--dry');

const CSP = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:; font-src 'self' data:; " +
  "media-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self' data: blob:; " +
  "object-src 'none'; base-uri 'self'";

/* 上游 2.4.0 相对鸿蒙旧基线「实质更新」的文件（相对 dist-web 根目录） */
const SYNC_FILES = [
  'ai/ai-assistant.html',
  'ai/ai-assistant.css',
  'desktop-settings/desktop-settings.html',
  'extension-editor/ai-shared.js'
];

function sha256 (p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

/** 与 prepare_offline.mjs 完全一致的桥接注入规则 */
function injectHarmony (html, rel) {
  if (html.includes('harmony-bridge.js')) return html;
  const depth = rel.split('/').length - 1;
  const prefix = depth === 0 ? './assets' : '../'.repeat(depth) + 'assets';
  const tags = [
    '<meta http-equiv="Content-Security-Policy" content="' + CSP + '">',
    '<meta name="neowarp-offline" content="harmonyos-api26">',
    '<script src="' + prefix + '/harmony-bridge.js"></script>'
  ].join('\n    ');
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, '    ' + tags + '\n  </head>');
  if (/<body[^>]*>/i.test(html)) return html.replace(/<body([^>]*)>/i, '<head>\n    ' + tags + '\n  </head>\n<body$1>');
  return tags + '\n' + html;
}

const changed = [];
for (const rel of SYNC_FILES) {
  const src = path.join(REF, rel);
  const dst = path.join(OUT, rel);
  if (!fs.existsSync(src)) { console.error('[sync] 参照产物缺失: ' + rel); process.exitCode = 1; continue; }
  let data = fs.readFileSync(src);
  if (rel.endsWith('.html')) {
    data = Buffer.from(injectHarmony(data.toString('utf-8'), rel), 'utf-8');
  }
  if (fs.existsSync(dst) && sha256(dst) === crypto.createHash('sha256').update(data).digest('hex')) {
    console.log('[sync] 无需变更: ' + rel);
    continue;
  }
  if (!DRY) fs.writeFileSync(dst, data);
  changed.push(rel);
  console.log('[sync] ' + (DRY ? '[DRY] 将更新: ' : '已更新: ') + rel + ' (' + data.length + ' B)');
}

/* 刷新 asset-manifest 中被改动文件的 sha256 */
if (!DRY && changed.length) {
  const manifestPath = path.join(OUT, 'asset-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  for (const rel of changed) manifest.files[rel] = sha256(path.join(OUT, rel));
  manifest.generatedAt = Date.now();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  console.log('[sync] asset-manifest.json 已刷新 ' + changed.length + ' 个文件校验值');
}

console.log('[sync] 完成，变更文件数=' + changed.length);

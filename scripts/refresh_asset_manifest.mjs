/**
 * 仅重算 rawfile/neowarp 下所有文件的 SHA-256，回写 asset-manifest.json
 * 的 files / fileCount / generatedAt 字段（version 沿用现有清单）。
 *
 * 刻意不做任何其它事情：不复制文件、不裁剪文件、不改动被哈希对象——
 * 全量重建 Web 资产请走 prepare_offline.mjs；日常只改个别文件后
 * 用本脚本同步清单哈希即可（asset-manifest.json 自身无法自哈希，
 * 保留清单里已有条目）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const RW = path.resolve(new URL('../entry/src/main/resources/rawfile/neowarp', import.meta.url).pathname);
const MANIFEST = path.join(RW, 'asset-manifest.json');

function walk(dir, rel, acc) {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const key = rel ? `${rel}/${name}` : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      walk(full, key, acc);
    } else {
      acc[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  }
  return acc;
}

const prev = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const files = walk(RW, '', {});
// 自哈希不可能成立：沿用既有清单里 asset-manifest.json 的历史条目
const selfHash = prev.files && prev.files['asset-manifest.json'];
if (selfHash) files['asset-manifest.json'] = selfHash;

const next = {
  version: prev.version || '0.0.4',
  generatedAt: Date.now(),
  fileCount: Object.keys(files).length,
  files
};
fs.writeFileSync(MANIFEST, JSON.stringify(next, null, 1) + '\n', 'utf-8');
console.log(`[asset-manifest] ${next.fileCount} files hashed -> ${MANIFEST}`);

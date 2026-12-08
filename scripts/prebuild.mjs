#!/usr/bin/env node
// 构建前置：总是清理旧的原生歌词产物；只有 Capacitor（iOS）包需要 AppIcon。
// Web 构建不访问图片 CDN；iOS 构建在这里按权威头像抓取/复用缓存生成 AppIcon。
import { spawnSync } from 'node:child_process';

function run(script) {
  const result = spawnSync(process.execPath, [script], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run('scripts/sync-native-lyrics.mjs');
if (process.env.DEPLOY_TARGET === 'capacitor') run('scripts/sync-app-icon.mjs');

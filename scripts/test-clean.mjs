/**
 * clean 命令测试：验证构建产物/缓存被删除，且源文件与 node_modules 不受影响。
 * 关键是 branding cache（.cache/brand/avatar.png）必须被清除。
 * 用 --root 指向临时目录，绝不在真实工作树上执行删除。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "clean.mjs");
const root = await mkdtemp(join(tmpdir(), "clean-test-"));

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
async function seed() {
  await mkdir(join(root, ".cache", "brand"), { recursive: true });
  await writeFile(
    join(root, ".cache", "brand", "avatar.png"),
    "branding-cache",
  );
  await mkdir(join(root, "build"), { recursive: true });
  await writeFile(join(root, "build", "index.html"), "build");
  await mkdir(join(root, "cap"), { recursive: true });
  await writeFile(join(root, "cap", "index.html"), "cap");
  await mkdir(join(root, ".svelte-kit"), { recursive: true });
  await writeFile(join(root, ".svelte-kit", "x"), "kit");
  await mkdir(join(root, ".publish-cache"), { recursive: true });
  await writeFile(join(root, ".publish-cache", "x"), "publish");
  await mkdir(join(root, "static"), { recursive: true });
  await writeFile(join(root, "static", "native-lyrics.json"), "legacy");
  await writeFile(join(root, "static", "keep.txt"), "keep");
  await mkdir(join(root, "assets", "brand"), { recursive: true });
  await writeFile(join(root, "assets", "brand", "cover.jpg"), "cover");
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(root, "node_modules", "pkg", "keep.txt"), "deps");
}
function run() {
  return spawnSync(process.execPath, [script, "--root", root], {
    encoding: "utf8",
  });
}

try {
  await seed();
  const first = run();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  for (const target of [
    "build",
    "cap",
    ".svelte-kit",
    ".publish-cache",
    ".cache",
  ]) {
    assert.equal(
      await exists(join(root, target)),
      false,
      target + " should be removed",
    );
  }
  assert.equal(
    await exists(join(root, "static", "native-lyrics.json")),
    false,
    "legacy native lyrics should be removed",
  );
  assert.equal(
    await exists(join(root, "static", "keep.txt")),
    true,
    "static source must survive",
  );
  assert.equal(
    await exists(join(root, "assets", "brand", "cover.jpg")),
    true,
    "brand cover source must survive",
  );
  assert.equal(
    await exists(join(root, "node_modules", "pkg", "keep.txt")),
    true,
    "node_modules must survive",
  );

  await mkdir(join(root, ".cache", "brand"), { recursive: true });
  await writeFile(join(root, ".cache", "brand", "avatar.png"), "regenerated");
  const second = run();
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(
    await exists(join(root, ".cache", "brand", "avatar.png")),
    false,
    "regenerated branding cache must be removed",
  );

  const third = run();
  assert.equal(third.status, 0, "clean must be idempotent");
  assert.equal(
    await exists(join(root, ".cache")),
    false,
    "idempotent clean leaves no cache",
  );

  console.log(
    "clean tests passed: build/cap/.svelte-kit/.publish-cache, branding cache, legacy lyrics; source/deps preserved; idempotent",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}

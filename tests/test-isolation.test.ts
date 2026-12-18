import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { DATA_DIR, RUN_DIR, SETTINGS_PATH } from "../src/config.ts";
import { resolveOutputRoot } from "../src/storage.ts";

const TEMPORARY_ROOTS = [...new Set([tmpdir(), realpathSync(tmpdir()), "/tmp", "/private/tmp"])];

// 文字列の前方一致では、名前が似た隣のフォルダも中にあると判定するため、フォルダの区切りで比べる。
function isInside(parent: string, target: string): boolean {
  const relation = relative(parent, target);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

// 先に読み込まれたテストの設定によらず、録音中の実際の状態ファイルを書き換えないことを確かめる。
test("テストは実際の実行状態・設定・保存先を使わない", async () => {
  for (const path of [RUN_DIR, SETTINGS_PATH, await resolveOutputRoot()]) {
    expect(isInside(DATA_DIR, path)).toBe(false);
    // 環境変数の名前がずれて利用者が別に設定した置き場所を指しても気づけるよう、一時領域の中にあることも確かめる。
    expect(TEMPORARY_ROOTS.some((root) => isInside(root, path))).toBe(true);
  }
});

test("フォルダの区切りで中にあるかを判定する", () => {
  expect(isInside("/work/voice-notes", "/work/voice-notes/run")).toBe(true);
  expect(isInside("/work/voice-notes", "/work/voice-notes")).toBe(true);
  expect(isInside("/work/voice-notes", "/work/voice-notes2/run")).toBe(false);
  expect(isInside("/work/voice-notes", "/work/voice-notes-test-abc/run")).toBe(false);
  expect(isInside("/work/voice-notes", "/work/voice-notes/..hidden")).toBe(true);
});

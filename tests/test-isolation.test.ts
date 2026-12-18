import { expect, test } from "bun:test";
import { DATA_DIR, RUN_DIR, SETTINGS_PATH } from "../src/config.ts";
import { resolveOutputRoot } from "../src/storage.ts";

// 先に読み込まれたテストの設定によらず、録音中の実際の状態ファイルを書き換えないことを確かめる。
test("テストは実際の実行状態・設定・保存先を使わない", async () => {
  expect(RUN_DIR.startsWith(DATA_DIR)).toBe(false);
  expect(SETTINGS_PATH.startsWith(DATA_DIR)).toBe(false);
  expect((await resolveOutputRoot()).startsWith(DATA_DIR)).toBe(false);
});

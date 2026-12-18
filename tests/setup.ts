import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Bunは1回の実行で読み込み済みのコードを複数のテストファイルで使い回し、最初の読み込み時の環境変数で置き場所が決まる。
// 読み込み順によらず実際の録音の状態・設定・記録へ書き込まないよう、どのテストより先に一時フォルダへ向ける。
const testDataRoot = mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "vn-test-"));
process.env.VOICE_NOTE_RUN_DIR = join(testDataRoot, "run");
process.env.VOICE_NOTE_SETTINGS_PATH = join(testDataRoot, "settings.json");
process.env.VOICE_NOTE_SESSIONS_DIR = join(testDataRoot, "sessions");

afterAll(() => {
  rmSync(testDataRoot, { recursive: true, force: true });
});

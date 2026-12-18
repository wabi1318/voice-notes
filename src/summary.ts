import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SUMMARY_PROMPT, SUMMARY_SYSTEM_PROMPT, TITLE_PROMPT } from "./prompts.ts";
import { requireCommand, startCommand, waitForChild, type ChildExit } from "./processes.ts";
import { createPrivateSession, ensurePrivateFile } from "./storage.ts";
import type { AnalysisResult } from "./domain.ts";
import { expandPath } from "./config.ts";

// 発言中の指示から、保存済みの記録、利用者の設定・CLAUDE.md・接続先を使えないようにする。
// --restricted（Claude Code 2.1.348の`claude --help`で確認）は設定ファイルを読まず、--tools ""で全ツールを外し、
// --strict-mcp-configでMCPを読み込まない。CLAUDE.mdを読み込まないことも実際の実行で確かめた。
const SUMMARY_CLAUDE_ARGUMENTS = [
  "--print",
  "--restricted",
  "--tools",
  "",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--output-format",
  "text",
  "--system-prompt",
  SUMMARY_SYSTEM_PROMPT,
] as const;

type ClaudeInputTag = "transcript" | "summary";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localFileTimestamp(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

async function isFile(path: string): Promise<boolean> {
  try {
    const fileStat = await stat(path);
    return fileStat.isFile();
  } catch {
    return false;
  }
}

export function sanitizeTitle(title: string): string {
  if (title.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u).length !== 1) return "";
  const normalizedTitle = title.normalize("NFKC");
  const safeTitle = normalizedTitle
    .replace(/[\\/:\x00-\x1f\x7f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[ .]+|[ .]+$/gu, "");
  return Array.from(safeTitle).slice(0, 40).join("").replace(/[ .]+$/gu, "");
}

const CLAUDE_FAILURE_MESSAGE_MAX_LENGTH = 1_000;

// claude -pは利用上限などの理由を標準出力へ書くため、作業ログで原因を追えるよう標準エラーにも残す。
async function reportClaudeFailure(outputPath: string, exit: ChildExit): Promise<void> {
  const output = await readFile(outputPath, "utf8").catch(() => "");
  const message = Array.from(output.trim()).slice(0, CLAUDE_FAILURE_MESSAGE_MAX_LENGTH).join("");
  const status = exit.code === null ? `シグナル${exit.signal ?? "不明"}` : `終了コード${exit.code}`;
  process.stderr.write(`Claudeが${status}で終了しました${message ? `: ${message}` : ""}\n`);
}

async function* composeClaudeInput(inputPath: string, prompt: string, inputTag: ClaudeInputTag): AsyncGenerator<string | Buffer> {
  yield `${prompt}\n\n<${inputTag}>\n`;
  for await (const chunk of createReadStream(inputPath)) {
    if (Buffer.isBuffer(chunk)) yield chunk;
  }
  yield `\n</${inputTag}>\n`;
}

// Claudeが入力を読み終える前に終了したときに、受け渡し側で起きるエラーの種類。
const INPUT_NOT_DELIVERED_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"]);

async function deliverClaudeInput(
  stdin: Writable,
  inputPath: string,
  prompt: string,
  inputTag: ClaudeInputTag,
): Promise<boolean> {
  try {
    await pipeline(Readable.from(composeClaudeInput(inputPath, prompt, inputTag)), stdin);
    return true;
  } catch (error) {
    // 引数の誤りなどでClaudeが入力を読む前に終了した場合も、終了コードと出力から失敗理由を残す。
    if (isNodeError(error) && error.code !== undefined && INPUT_NOT_DELIVERED_CODES.has(error.code)) return false;
    throw error;
  }
}

export async function runClaude(
  inputPath: string,
  outputPath: string,
  prompt: string,
  inputTag: ClaudeInputTag,
): Promise<boolean> {
  const claudePath = await requireCommand("claude");
  const workingDirectory = await mkdtemp(join(tmpdir(), "voice-note-summary-"));
  // 失敗時のエラー文が修正結果として一覧に出ないよう、一時ファイルへ書き、成功したときだけ結果の名前を付ける。
  const temporaryOutputPath = join(dirname(resolve(outputPath)), `.claude-output-${randomUUID()}.tmp`);
  try {
    // 原文をコマンド引数に載せると他の利用者からプロセス一覧で見えるため、指示と原文はまとめて標準入力で渡す。
    const childProcess = startCommand(
      claudePath,
      SUMMARY_CLAUDE_ARGUMENTS,
      { cwd: workingDirectory, stdio: ["pipe", "pipe", "inherit"] },
    );
    if (childProcess.stdin === null || childProcess.stdout === null) {
      throw new Error("Claudeへ文字起こしを渡せませんでした");
    }
    const exitPromise = waitForChild(childProcess);
    let inputDelivered: boolean;
    try {
      [inputDelivered] = await Promise.all([
        deliverClaudeInput(childProcess.stdin, inputPath, prompt, inputTag),
        pipeline(childProcess.stdout, createWriteStream(temporaryOutputPath, { flags: "wx", mode: 0o600 })),
      ]);
    } catch (error) {
      // 出力先を作れないと標準出力が詰まり、子プロセスが終わらなくなるため止める。
      childProcess.kill("SIGTERM");
      await exitPromise.catch(() => undefined);
      process.stderr.write(`Claudeとの受け渡しに失敗しました: ${describeError(error)}\n`);
      return false;
    }
    const exit = await exitPromise;
    if (exit.code !== 0) {
      await reportClaudeFailure(temporaryOutputPath, exit);
      return false;
    }
    if (!inputDelivered) {
      process.stderr.write("Claudeが入力を最後まで読まずに終了しました\n");
      return false;
    }
    if (!(await isFile(temporaryOutputPath)) || (await stat(temporaryOutputPath)).size === 0) {
      process.stderr.write("Claudeの出力が空でした\n");
      return false;
    }
    // 結果の名前は時刻と乱数で毎回変わるため、直前に確認すれば既存のファイルを上書きしない。
    if (await access(resolve(outputPath)).then(() => true, () => false)) {
      process.stderr.write("Claudeの出力と同じ名前のファイルが既にあります\n");
      return false;
    }
    try {
      // 同じフォルダ内の名前の付け替えは途中の内容が見えず、外付けドライブなどリンクを作れない保存先でも使える。
      await rename(temporaryOutputPath, resolve(outputPath));
    } catch (error) {
      process.stderr.write(`Claudeの出力を保存できませんでした: ${describeError(error)}\n`);
      return false;
    }
    return true;
  } finally {
    await unlink(temporaryOutputPath).catch(() => undefined);
    await rm(workingDirectory, { recursive: true, force: true });
  }
}

async function titleSummary(summaryPath: string, summary: string): Promise<string | undefined> {
  const titleOutputPath = join(dirname(summaryPath), `.title-${randomUUID()}.tmp`);
  try {
    if (!(await runClaude(summaryPath, titleOutputPath, TITLE_PROMPT, "summary"))) return undefined;
    const title = sanitizeTitle((await readFile(titleOutputPath, "utf8")).trim());
    if (!title) return undefined;

    for (let suffix = 1; suffix < 1_000; suffix += 1) {
      const suffixText = suffix === 1 ? "" : `-${suffix}`;
      const titledPath = join(dirname(summaryPath), `summary-${title}${suffixText}.md`);
      try {
        await ensurePrivateFile(titledPath, `# ${title}\n\n${summary}\n`);
      } catch (error) {
        if (isNodeError(error) && error.code === "EEXIST") continue;
        throw error;
      }
      await unlink(summaryPath);
      return titledPath;
    }
    return undefined;
  } finally {
    await unlink(titleOutputPath).catch(() => undefined);
  }
}

export async function analyzeTranscript(rawPath: string, outputRoot?: string): Promise<AnalysisResult> {
  const resolvedRawPath = await realpath(expandPath(rawPath));
  if (!(await isFile(resolvedRawPath)) || (await stat(resolvedRawPath)).size === 0) {
    throw new Error(`文字起こしファイルが空です: ${resolvedRawPath}`);
  }

  const destination = outputRoot === undefined ? dirname(resolvedRawPath) : await createPrivateSession(outputRoot);
  const resultPath = join(destination, `result-${localFileTimestamp(new Date())}-${randomUUID().replaceAll("-", "").slice(0, 8)}.md`);
  process.stderr.write("文字起こし本文をClaudeへ送信し、修正と要約を作成します。\n");
  if (!(await runClaude(resolvedRawPath, resultPath, SUMMARY_PROMPT, "transcript"))) {
    throw new Error(`Claudeの処理が完了しませんでした。原文は残っています: ${resolvedRawPath}`);
  }

  const resultText = await readFile(resultPath, "utf8");
  if (!/^#{1,6}[ \t]+修正した文字起こし[ \t]*$/mu.test(resultText)) {
    throw new Error(`Claudeの出力に必要な節がありません。原文と出力を確認してください: ${resultPath}`);
  }
  const summaryMatch = /^#{1,6}[ \t]+要約[ \t]*$/mu.exec(resultText);
  if (summaryMatch === null) {
    throw new Error(`Claudeの出力に要約がありません。原文と出力を確認してください: ${resultPath}`);
  }
  const summaryStart = summaryMatch.index + summaryMatch[0].length;
  const summary = resultText.slice(summaryStart).trim();
  if (!summary) throw new Error(`Claudeの要約が空です。原文と出力を確認してください: ${resultPath}`);

  let summaryPath = join(destination, "summary.md");
  if (await access(summaryPath).then(() => true).catch(() => false)) {
    summaryPath = join(destination, `summary-${randomUUID().replaceAll("-", "").slice(0, 8)}.md`);
  }
  await ensurePrivateFile(summaryPath, `# 要約\n\n${summary}\n`);
  const titledPath = await titleSummary(summaryPath, summary);
  if (titledPath === undefined) {
    process.stderr.write(`タイトル生成に失敗しました。要約は保存済みです: ${summaryPath}\n`);
    return { result_path: resultPath, summary_path: summaryPath, title_created: false };
  }
  return { result_path: resultPath, summary_path: titledPath, title_created: true };
}

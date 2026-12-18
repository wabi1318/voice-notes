import { randomUUID } from "node:crypto";
import { access, link, lstat, mkdtemp, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createWriteStream } from "node:fs";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SUMMARY_PROMPT, SUMMARY_SYSTEM_PROMPT, TITLE_PROMPT } from "./prompts.ts";
import { ChildForceStoppedError, requireCommand, startCommand, waitForChild, type ChildExit } from "./processes.ts";
import type { ChildProcess } from "node:child_process";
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

// 原文に囲みと同じ閉じタグがあると、その後ろの発言が指示として扱われうるため、無害な表記に置き換える。
// 大文字や空白を変えた書き方も対象にする。分割して読むとタグが境目で切れるため、原文は一度に読む。
export function neutralizeClosingTag(content: string, inputTag: ClaudeInputTag): string {
  return content.replace(new RegExp(`<(\\s*/\\s*${inputTag}\\b)`, "giu"), "&lt;$1");
}

// 録音の異常終了で末尾の文字が欠けても要約できるよう、読めない部分は置換文字に変えて続け、作業ログに残す。
function decodeTranscript(bytes: Buffer, inputPath: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    process.stderr.write(`原文にUTF-8として読めない部分があり、置換文字に変えてClaudeへ渡しました: ${inputPath}\n`);
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function composeClaudeInput(inputPath: string, prompt: string, inputTag: ClaudeInputTag): Promise<Buffer> {
  const content = neutralizeClosingTag(decodeTranscript(await readFile(inputPath), inputPath), inputTag);
  return Buffer.from(`${prompt}\n\n<${inputTag}>\n${content}\n</${inputTag}>\n`, "utf8");
}

// 環境変数のAPIキーはログイン中の契約より優先されるため、送信先・認証・モデル・課金先を変えうるClaude向けの変数を渡さない。
// 契約のログインに使う変数だけは残す。CLAUDE_CONFIG_DIRはログイン情報の置き場所、CLAUDE_CODE_OAUTH_TOKENは`claude setup-token`で作る長期トークン。
const KEPT_CLAUDE_VARIABLES = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);

export function buildClaudeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name]) =>
    KEPT_CLAUDE_VARIABLES.has(name) || !(name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE"))));
}

const CLAUDE_CHECK_TIMEOUT_MS = 10_000;
const MILLISECONDS_PER_SECOND = 1_000;
// 確認でも本番の要約と同じく設定ファイルを読まないよう、ログインの確認にも--restrictedを付ける。
const CLAUDE_AUTH_STATUS_ARGUMENTS = ["--restricted", "auth", "status", "--json"] as const;

async function runClaudeCheck(
  claudePath: string,
  args: readonly string[],
  subject: string,
  timeoutMs: number,
): Promise<Readonly<{ code: number; output: string }>> {
  // 毎回固まる場合は録音をやり直しても同じなので、手元で確かめられるコマンドを案内する。
  const timeoutMessage = `Claude Codeの${subject}の確認が${timeoutMs / MILLISECONDS_PER_SECOND}秒たっても終わりませんでした。`
    + `端末で「claude ${args.join(" ")}」を実行し、応答するか確かめてください`;
  let output = "";
  let exit: ChildExit;
  let timedOut = false;
  let timeoutMark: NodeJS.Timeout | undefined;
  try {
    const childProcess = startCommand(claudePath, args, {
      env: buildClaudeEnvironment(process.env),
      stdio: ["ignore", "pipe", "ignore"],
    });
    // 時間切れの後に別のエラーで終わっても時間切れとして伝えるよう、待ち処理と同じ起点で印を立てる。
    // 起動にかかった時間を含めず、待ち処理より先に予約して同じ時刻なら先に立つようにする。
    timeoutMark = setTimeout(() => {
      timedOut = true;
    }, timeoutMs);
    childProcess.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    exit = await waitForChild(childProcess, timeoutMs);
  } catch (error) {
    // 時間切れのあと通常の停止に応じず強制終了した場合。録音の停止に関する文言が出ないよう言い換える。
    if (error instanceof ChildForceStoppedError) {
      throw new Error(`${timeoutMessage}（応答しなかったため強制終了しました）`, { cause: error });
    }
    if (timedOut) throw new Error(timeoutMessage, { cause: error });
    throw new Error(`Claude Codeの${subject}を確かめられませんでした: ${describeError(error)}`, { cause: error });
  } finally {
    if (timeoutMark !== undefined) clearTimeout(timeoutMark);
  }
  if (exit.timedOut) throw new Error(timeoutMessage);
  if (exit.code === null) {
    throw new Error(`Claude Codeの${subject}の確認中に、Claude Codeが異常終了しました（${exit.signal ?? "原因不明"}）`);
  }
  return { code: exit.code, output };
}

type LoginStatus = "logged-in" | "logged-out" | "unknown";

// 引数の誤りなどで状態を読み取れない場合を、未ログインと取り違えないよう区別する。
function readLoginStatus(statusOutput: string): LoginStatus {
  try {
    const status: unknown = JSON.parse(statusOutput);
    if (typeof status === "object" && status !== null && "loggedIn" in status && typeof status.loggedIn === "boolean") {
      return status.loggedIn ? "logged-in" : "logged-out";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

// 古い版や未ログインのままでは録音を終えてから要約で初めて失敗するため、録音を始める前に確かめる。
export async function verifyClaudeReady(timeoutMs = CLAUDE_CHECK_TIMEOUT_MS): Promise<void> {
  const claudePath = await requireCommand("claude");
  const help = await runClaudeCheck(claudePath, ["--help"], "版", timeoutMs);
  // --restricted-toolsのような別の名前に一致しないよう、後ろが区切りであることも確かめる。
  if (help.code !== 0 || !/(^|\s)--restricted(?=[\s,=]|$)/mu.test(help.output)) {
    throw new Error("Claude Codeが要約に必要な機能（--restricted）に対応していません。2.1.348以降へ更新してください");
  }
  const authentication = await runClaudeCheck(claudePath, CLAUDE_AUTH_STATUS_ARGUMENTS, "ログイン状態", timeoutMs);
  const loginStatus = readLoginStatus(authentication.output);
  // ログイン済みと出しつつ失敗で終わる場合（設定の一部を読めない等）も、録音後に初めて失敗しないよう準備完了と扱わない。
  if (loginStatus === "logged-in" && authentication.code !== 0) {
    throw new Error(`Claude Codeのログイン確認が終了コード${authentication.code}で失敗しました。`
      + `端末で「claude ${CLAUDE_AUTH_STATUS_ARGUMENTS.join(" ")}」を実行して確かめてください`);
  }
  if (loginStatus === "unknown") {
    throw new Error(`Claude Codeのログイン状態を読み取れませんでした（終了コード${authentication.code}）。`
      + `端末で「claude ${CLAUDE_AUTH_STATUS_ARGUMENTS.join(" ")}」を実行して確かめてください`);
  }
  if (loginStatus === "logged-out") {
    throw new Error("Claude Codeにログインしていません。`claude auth login`でログインしてから録音してください");
  }
}

// Claudeが入力を読み終える前に終了したときに、受け渡し側で起きるエラーの種類。
const INPUT_NOT_DELIVERED_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"]);

async function deliverClaudeInput(stdin: Writable, input: Buffer): Promise<boolean> {
  try {
    await pipeline(Readable.from([input]), stdin);
    return true;
  } catch (error) {
    // 引数の誤りなどでClaudeが入力を読む前に終了した場合も、終了コードと出力から失敗理由を残す。
    if (isNodeError(error) && error.code !== undefined && INPUT_NOT_DELIVERED_CODES.has(error.code)) return false;
    throw error;
  }
}

// exFATなどの保存先でリンクを作れないときに返るエラーの種類。
const LINK_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM"]);

// 完成した一時ファイルに結果の名前を付ける。途中の内容が結果の名前で見えないよう、複製ではなく名前を付ける。
async function publishClaudeOutput(temporaryOutputPath: string, outputPath: string): Promise<void> {
  try {
    // リンクは同じ名前があれば失敗するため、確認と名前付けが1回で済み、既存のファイルを上書きしない。
    await link(temporaryOutputPath, outputPath);
    return;
  } catch (error) {
    if (!isNodeError(error) || error.code === undefined || !LINK_UNSUPPORTED_CODES.has(error.code)) throw error;
  }
  // リンクを作れない保存先だけ、同じ名前がないことを確かめてから付け替える。名前は時刻と乱数で毎回変わる。
  // 壊れたシンボリックリンクも既存として扱うため、リンク先をたどらずに確かめる。
  if (await lstat(outputPath).then(() => true, () => false)) {
    throw new Error("同じ名前のファイルが既にあります");
  }
  await rename(temporaryOutputPath, outputPath);
}

// 止める合図を無視されても要約処理が終わるよう、入出力を閉じて合図を送り、猶予のあと強制終了する。
const CLAUDE_STOP_GRACE_MS = 5_000;
// 強制終了しても終了を検知できない場合でも、要約処理を失敗として戻すための待ち時間の上限。
const CLAUDE_STOP_WAIT_LIMIT_MS = 10_000;

export async function stopClaudeProcess(childProcess: ChildProcess, exitPromise: Promise<ChildExit>): Promise<void> {
  childProcess.stdin?.destroy();
  childProcess.stdout?.destroy();
  childProcess.kill("SIGTERM");
  const forceStop = setTimeout(() => {
    if (childProcess.exitCode === null && childProcess.signalCode === null) childProcess.kill("SIGKILL");
  }, CLAUDE_STOP_GRACE_MS);
  let waitLimit: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      exitPromise.then(() => undefined, () => undefined),
      new Promise<void>((resolveWait) => {
        waitLimit = setTimeout(resolveWait, CLAUDE_STOP_WAIT_LIMIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(forceStop);
    if (waitLimit !== undefined) clearTimeout(waitLimit);
  }
}

export async function runClaude(
  inputPath: string,
  outputPath: string,
  prompt: string,
  inputTag: ClaudeInputTag,
): Promise<boolean> {
  const claudePath = await requireCommand("claude");
  let input: Buffer;
  try {
    input = await composeClaudeInput(inputPath, prompt, inputTag);
  } catch (error) {
    process.stderr.write(`Claudeへ渡す原文を読めませんでした: ${describeError(error)}\n`);
    return false;
  }
  const workingDirectory = await mkdtemp(join(tmpdir(), "voice-note-summary-"));
  // 失敗時のエラー文が修正結果として一覧に出ないよう、一時ファイルへ書き、成功したときだけ結果の名前を付ける。
  const temporaryOutputPath = join(dirname(resolve(outputPath)), `.claude-output-${randomUUID()}.tmp`);
  try {
    // 原文をコマンド引数に載せると他の利用者からプロセス一覧で見えるため、指示と原文はまとめて標準入力で渡す。
    const childProcess = startCommand(
      claudePath,
      SUMMARY_CLAUDE_ARGUMENTS,
      { cwd: workingDirectory, env: buildClaudeEnvironment(process.env), stdio: ["pipe", "pipe", "inherit"] },
    );
    const exitPromise = waitForChild(childProcess);
    // 起動の失敗が待つ前に起きても、受け止め先がないまま処理全体が落ちないようにする。
    exitPromise.catch(() => undefined);
    const { stdin, stdout } = childProcess;
    if (stdin === null || stdout === null) {
      await stopClaudeProcess(childProcess, exitPromise);
      process.stderr.write("Claudeへ文字起こしを渡せませんでした\n");
      return false;
    }
    // 片方が失敗したら子プロセスを止め、もう片方も終わるのを待ってから片付ける。
    // 先に一時ファイルを消すと、残った書き込みが後から一時ファイルを作り直して残すため。
    let stopping: Promise<void> | undefined;
    const stopOnFailure = <T>(task: Promise<T>): Promise<T> => task.catch((error: unknown) => {
      stopping ??= stopClaudeProcess(childProcess, exitPromise);
      throw error;
    });
    const [inputResult, outputResult] = await Promise.allSettled([
      stopOnFailure(deliverClaudeInput(stdin, input)),
      stopOnFailure(pipeline(stdout, createWriteStream(temporaryOutputPath, { flags: "wx", mode: 0o600 }))),
    ]);
    if (inputResult.status === "rejected" || outputResult.status === "rejected") {
      await stopping;
      const reason: unknown = inputResult.status === "rejected" ? inputResult.reason : outputResult.status === "rejected" ? outputResult.reason : undefined;
      process.stderr.write(`Claudeとの受け渡しに失敗しました: ${describeError(reason)}\n`);
      return false;
    }
    const inputDelivered = inputResult.value;
    let exit: ChildExit;
    try {
      exit = await exitPromise;
    } catch (error) {
      process.stderr.write(`Claudeを実行できませんでした: ${describeError(error)}\n`);
      return false;
    }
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
    try {
      await publishClaudeOutput(temporaryOutputPath, resolve(outputPath));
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

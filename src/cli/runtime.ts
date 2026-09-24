import type { Command } from 'commander';
import { createClient, type CreateClientResult } from '../core/client.js';
import { toFlomoError } from '../core/errors.js';
import { isCompleteJson } from '../core/onboarding.js';
import { printErrorEnvelope } from './envelope.js';

export interface GlobalOptions {
  dataDir?: string;
  json?: boolean;
  /** 把人类可读文本额外写到 stderr（stdout 恒为 JSON） */
  human?: boolean;
}

export function globalOptions(cmd: Command): GlobalOptions {
  return cmd.optsWithGlobals() as GlobalOptions;
}

/** 是否要求额外的人类可读输出（只影响 stderr）。 */
export function humanMode(globals: GlobalOptions): boolean {
  return globals.human === true;
}

/** 稳定的命令标签：子命令用「父 子」（如 auth login），顶层命令用自身名。 */
export function commandLabel(cmd: Command): string {
  const parent = cmd.parent;
  if (parent?.parent) return `${parent.name()} ${cmd.name()}`;
  return cmd.name();
}

export async function runAction(
  cmd: Command,
  action: (globals: GlobalOptions) => Promise<void>,
): Promise<void> {
  const globals = globalOptions(cmd);
  try {
    await action(globals);
  } catch (error) {
    const flomoError = toFlomoError(error);
    printErrorEnvelope(commandLabel(cmd), flomoError);
    process.exitCode = flomoError.exitCode;
  }
}

export function warnTo(globals: GlobalOptions): (message: string) => void {
  // 告警一律写 stderr：stdout 恒为 JSON，互不干扰
  void globals;
  return (message: string) => {
    process.stderr.write(`! ${message}\n`);
  };
}

export async function withClient(globals: GlobalOptions): Promise<CreateClientResult> {
  return createClient({
    dataDir: globals.dataDir,
    onWarn: warnTo(globals),
  });
}

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 显式等待用户输入（用于 `--import -` / `--context -` 这类明确要求读标准输入的场景）。
 * 与 readStdin 的区别：即使 stdin 是交互式终端也会真的等待，而不是立刻返回空串。
 *
 * - 交互式终端下先打印一行提示，避免看起来像卡住
 * - stopWhenJson 为真且输入已构成完整 JSON 时立即结束，这样"粘贴后回车"即可，
 *   不必记住 Ctrl+Z / Ctrl+D；否则读到 EOF 为止
 */
export async function readStdinUntilEnd(
  options: { stopWhenJson?: boolean; hint?: string } = {},
): Promise<string> {
  const interactive = process.stdin.isTTY === true;
  if (interactive && options.hint) process.stderr.write(`${options.hint}\n`);

  const chunks: string[] = [];
  let text = '';
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    text = chunks.join('');
    if (interactive && options.stopWhenJson === true && isCompleteJson(text)) break;
  }
  return text;
}

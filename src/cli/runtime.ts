import type { Command } from 'commander';
import { createClient, type CreateClientResult } from '../core/client.js';
import { toFlomoError } from '../core/errors.js';
import { printErrorEnvelope } from './envelope.js';

export interface GlobalOptions {
  dataDir?: string;
  json?: boolean;
}

export function globalOptions(cmd: Command): GlobalOptions {
  return cmd.optsWithGlobals() as GlobalOptions;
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
  return (message: string) => {
    if (!globals.json) console.error(`! ${message}`);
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

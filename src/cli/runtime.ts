import type { Command } from 'commander';
import { createClient, type CreateClientResult } from '../core/client.js';
import { toFlomoError } from '../core/errors.js';
import { printError } from './output.js';

export interface GlobalOptions {
  dataDir?: string;
  json?: boolean;
}

export function globalOptions(cmd: Command): GlobalOptions {
  return cmd.optsWithGlobals() as GlobalOptions;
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
    printError(flomoError, Boolean(globals.json));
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

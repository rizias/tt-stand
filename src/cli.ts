#!/usr/bin/env node
import { runCommand } from './cli/runCommand.ts';
import { isUpdateInvocation, optionValue, publicInvocation } from './cli/args.ts';
import { asToolError, failureResponse } from './cli/failure.ts';
import { computeIgnoredFlags, IGNORED_FLAGS_NOTE } from './cli/ignoredFlags.ts';
import { runUpdateCommand } from './commands/update.ts';
import { fallbackJournalDirectory } from './config.ts';
import { ArgumentError, type ToolError } from './errors.ts';
import { currentOrigin, writeJournalEntry } from './journal.ts';
import { resolveActiveProfile } from './profiles.ts';
import type { Profile } from './profile.ts';
import { renderHuman, renderJson, type ToolResponse } from './response.ts';
import { keepInstalledSkillsFresh, packageMeta } from './skills/setup.ts';

function journalTarget(argv: string[], profileName?: string): { directory: string; profileName: string | null } {
  try {
    const config = optionValue(argv, '--config');
    const profile = resolveActiveProfile(config, profileName ?? optionValue(argv, '--profile') ?? null);
    return { directory: profile.journalDirectory, profileName: profile.name };
  } catch {
    return { directory: fallbackJournalDirectory(), profileName: null };
  }
}

type OutputFormat = 'human' | 'json' | 'default';

function outputFormat(argv: string[]): OutputFormat {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  if (flags.includes('--json')) return 'json';
  return flags.includes('--human') ? 'human' : 'default';
}

function sanitizeStderrMessage(message: string): string {
  const singleLine = message.replace(/[\r\n]+/gu, ' ').trim();
  let out = '';
  for (const char of singleLine) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += char;
    }
  }
  return out;
}

function printResponse(response: ToolResponse, format: OutputFormat, error?: ToolError): void {
  if (error instanceof ArgumentError && format !== 'json') {
    process.stderr.write(`tt-stand: ${sanitizeStderrMessage(error.message)}\n`);
  } else {
    process.stdout.write(`${format === 'human' ? renderHuman(response) : renderJson(response)}\n`);
  }
  process.exitCode = response.ok ? 0 : 1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ['--version', '-v', '--v'].includes(argv[0]!)) {
    process.stdout.write(`${packageMeta().version}\n`);
    return;
  }
  if (argv[0] !== 'init') await keepInstalledSkillsFresh();
  const format = outputFormat(argv);
  if (argv.length === 1 && argv[0] === 'update') {
    process.exitCode = runUpdateCommand();
    return;
  }
  const invocation = publicInvocation(argv);
  const at = new Date().toISOString();

  const origin = currentOrigin();
  let selectedProfile: Profile | undefined;

  const attachCommonEcho = (
    response: ToolResponse,
    resolvedProfileName: string | null = null,
  ): Record<string, unknown> => {
    const echo = response.echo as unknown as Record<string, unknown>;
    echo.journalRun = origin.run;
    if (selectedProfile) {
      echo.profile = selectedProfile.name;
    } else if (resolvedProfileName !== null && echo.profile === undefined) {
      echo.profile = resolvedProfileName;
    }
    const ignoredFlags = computeIgnoredFlags(argv);
    echo.ignoredFlags = ignoredFlags;
    echo.ignoredFlagsNote = ignoredFlags.length > 0 ? IGNORED_FLAGS_NOTE : null;
    return echo;
  };

  const finish = (response: ToolResponse, error?: ToolError): void => {
    const preflightMongoFailure = response.echo.command === 'mongo' && response.echo.profile === undefined;
    const target =
      selectedProfile !== undefined
        ? { directory: selectedProfile.journalDirectory, profileName: selectedProfile.name }
        : preflightMongoFailure
          ? { directory: fallbackJournalDirectory(), profileName: null }
          : journalTarget(argv, response.echo.profile);
    const echo = attachCommonEcho(response, target.profileName);
    const profileName = typeof echo.profile === 'string' ? echo.profile : target.profileName;
    const outcome = writeJournalEntry(target.directory, invocation, response, at, origin, profileName);
    if (outcome.failure !== null) echo.journal = outcome.failure;
    printResponse(response, format, error);
  };

  try {
    const response = await runCommand(argv, (profile) => {
      selectedProfile = profile;
    });
    if (response === null) return;
    finish(response);
  } catch (cause) {
    const error = asToolError(cause);
    if (isUpdateInvocation(argv)) {
      const response = failureResponse(error, 'update');
      attachCommonEcho(response);
      printResponse(response, format, error);
      return;
    }
    finish(failureResponse(error, invocation.join(' ')), error);
  }
}

await main();

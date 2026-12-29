/** @fileoverview Startup configuration at the real Node process boundary. @module tests/config/server-config */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const configUrl = new URL('../../src/config/server-config.ts', import.meta.url).href;

/** Read the config in a fresh Node process, stopped by the test's own time limit. */
async function readConfig(
  signal: AbortSignal,
  envFile?: string,
  exportedValue?: string,
): Promise<unknown> {
  const cwd = mkdtempSync(join(tmpdir(), 'nasa-power-config-'));
  try {
    if (envFile !== undefined) writeFileSync(join(cwd, '.env'), envFile);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...(exportedValue === undefined ? {} : { NASA_POWER_DATAFRAME_DROP_ENABLED: exportedValue }),
    };
    const { stdout } = await promisify(execFile)(
      'node',
      [
        '--input-type=module',
        '--eval',
        `const { getServerConfig } = await import(${JSON.stringify(configUrl)}); process.stdout.write(JSON.stringify(getServerConfig()));`,
      ],
      { cwd, env, encoding: 'utf8', signal },
    );
    return JSON.parse(stdout);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('server configuration before application startup', () => {
  it('reads the working-directory .env on the first configuration access', async ({ signal }) => {
    expect(await readConfig(signal, 'NASA_POWER_DATAFRAME_DROP_ENABLED=true\n')).toEqual({
      dataframeDropEnabled: true,
      maxCanvasesPerProcess: 8,
    });
  });

  it('preserves explicitly exported false over a true .env value', async ({ signal }) => {
    expect(await readConfig(signal, 'NASA_POWER_DATAFRAME_DROP_ENABLED=true\n', 'false')).toEqual({
      dataframeDropEnabled: false,
      maxCanvasesPerProcess: 8,
    });
  });

  it('defaults dataframe removal to false when the environment and .env are absent', async ({
    signal,
  }) => {
    expect(await readConfig(signal)).toEqual({
      dataframeDropEnabled: false,
      maxCanvasesPerProcess: 8,
    });
  });
});

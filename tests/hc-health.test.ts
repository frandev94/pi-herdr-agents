import { expect, test } from 'bun:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { registerHcHealth, runError } from '../extensions/hc-health.ts';
import { inboxLabelKey, inboxPathLabelKey } from '../extensions/hc-mailbox.ts';

const coreId = 'a'.repeat(32);
const parent = {
  address: 't1',
  created_ms: 123,
  state: 'live',
  status: { app: 'pi', state: 'blocked' },
};

function load(
  self: { address: string; name?: string; parent?: string | null },
  inboxRoot?: string,
) {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const calls: string[][] = [];
  const labels = inboxRoot && {
    [inboxLabelKey]: '2',
    [inboxPathLabelKey]: join(inboxRoot, coreId, 't1-123').split(sep).join('/'),
  };
  registerHcHealth(
    {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        if (args[0] !== 'get' && args[0] !== 'server') throw new Error(`Unexpected ${args[0]}`);
        const terminal =
          args.at(-1) === self.address ? { ...self, state: 'live' } : { ...parent, labels };
        return {
          stdout: JSON.stringify(args[0] === 'server' ? { core: { id: coreId } } : terminal),
          stderr: '',
          code: 0,
          killed: false,
          truncated: false,
        };
      },
      on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
    } as unknown as Pick<ExtensionAPI, 'exec' | 'on'>,
    self.address,
    inboxRoot,
  );
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event);
  return { emit, calls };
}

async function withInbox(run: (inbox: ReturnType<typeof load>, dir: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'hc-health-inbox-'));
  const inbox = join(root, '.pi', 'herdr-inbox');
  const dir = join(inbox, coreId, 't1-123');
  try {
    await mkdir(dir, { recursive: true });
    await run(load({ address: 't5', name: 'reviewer', parent: 't1' }, inbox), dir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readNotice(dir: string) {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  expect(files).toHaveLength(1);
  return JSON.parse(await readFile(join(dir, files[0]!), 'utf8'));
}

const failed = {
  role: 'assistant',
  stopReason: 'error',
  errorMessage: 'content_filter: the model refused',
};

test('runError reads the last assistant message of a run', () => {
  expect(runError([{ role: 'user' }, failed])).toBe('content_filter: the model refused');
  expect(runError([failed, { role: 'assistant', stopReason: 'stop' }])).toBeUndefined();
  expect(runError([{ role: 'assistant', stopReason: 'error' }])).toContain('without an error');
  expect(runError([])).toBeUndefined();
});

test('a child queues a final model error notice for its blocked parent', async () => {
  await withInbox(async ({ emit }, dir) => {
    await emit('agent_start');
    await emit('agent_end', { messages: [{ role: 'user' }, failed] });
    await emit('agent_settled', { aborted: false });
    expect(await readNotice(dir)).toMatchObject({
      from: 't5',
      mode: 'followUp',
      body: expect.stringContaining(
        't5 (reviewer) stopped with an error and cannot report on its own:\n\ncontent_filter: the model refused',
      ),
    });

    await emit('agent_start');
    await emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'stop' }] });
    await emit('agent_settled', { aborted: false });
    await emit('agent_start');
    await emit('agent_end', { messages: [failed] });
    await emit('agent_settled', { aborted: true });
    expect(await readdir(dir)).toHaveLength(1);
  });
});

test('a child queues a dialog notice for its parent', async () => {
  await withInbox(async ({ emit }, dir) => {
    await emit('ui_prompt_start', { kind: 'confirm', title: 'Trust this project?' });
    const deadline = performance.now() + 1_000;
    while (
      performance.now() < deadline &&
      !(await readdir(dir)).some((name) => name.endsWith('.json'))
    ) {
      await Bun.sleep(10);
    }
    expect(await readNotice(dir)).toMatchObject({
      body: expect.stringContaining(
        't5 (reviewer) is blocked on a confirm dialog: Trust this project?',
      ),
    });
  });
});

test('a root and a child of a remote parent report nothing', async () => {
  for (const parent of [null, 'machine/t1']) {
    const { emit, calls } = load({ address: 't5', parent });
    await emit('agent_end', { messages: [failed] });
    await emit('agent_settled', { aborted: false });
    expect(calls).toEqual([['get', '--json', '--', 't5']]);
  }
});

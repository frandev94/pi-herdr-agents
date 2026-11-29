import { expect, spyOn, test } from 'bun:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HcClient } from '../extensions/hc-client.ts';
import {
  inboxLabelKey,
  registerHcMailbox,
  sendWithMailbox,
  steeringInboxLabelKey,
} from '../extensions/hc-mailbox.ts';

async function withMailbox(run: (mailbox: Awaited<ReturnType<typeof load>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'hc-mailbox-'));
  const mailbox = load(root);
  try {
    await mailbox.emit('session_start', {});
    await run(mailbox);
  } finally {
    await mailbox.emit('session_shutdown', { reason: 'quit' });
    await rm(root, { recursive: true, force: true });
  }
}

function load(root: string) {
  const parent = {
    address: 't1',
    created_ms: 123,
    state: 'live' as const,
    status: { app: 'pi', state: 'blocked' },
    labels: { [inboxLabelKey]: '1', [steeringInboxLabelKey]: '1' },
  };
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const submissions: unknown[][] = [];
  const directMessages: string[] = [];
  const notifications: string[] = [];
  const labels: string[] = [];
  let statusReads = 0;
  const terminals = [
    parent,
    { address: 't2', state: 'live' },
    { address: 't3', state: 'finished' },
  ];
  const exec: ExtensionAPI['exec'] = async (_command, args) => {
    if (args[0] === 'send') {
      directMessages.push(args.at(-1)!);
      return {
        stdout: '{"started":true,"turn":1}',
        stderr: '',
        code: 0,
        killed: false,
        truncated: false,
      };
    }
    if (args[0] === 'label') labels.push(...args.slice(4));
    if (args[0] === 'get') statusReads++;
    const stdout = JSON.stringify(args[0] === 'ls' ? { terminals } : parent);
    return { stdout, stderr: '', code: 0, killed: false, truncated: false };
  };
  registerHcMailbox(
    {
      exec,
      on: (name: string, handler: (event: unknown, context: unknown) => unknown) => {
        handlers.set(name, handler);
      },
      sendUserMessage: (...args: unknown[]) => submissions.push(args),
    } as unknown as ExtensionAPI,
    parent.address,
    root,
  );
  const hc = new HcClient(exec);
  return {
    submissions,
    directMessages,
    notifications,
    labels,
    statusReads: () => statusReads,
    dir: join(root, 't1-123'),
    setStatus: (state: string) => {
      parent.status.state = state;
    },
    send: (message: string, deliverAs: 'steer' | 'followUp') =>
      sendWithMailbox(hc, parent, message, { root, deliverAs }),
    queue: (report: string, deliverAs?: 'steer' | 'followUp') =>
      sendWithMailbox(hc, { ...parent, status: { app: 'pi', state: 'blocked' } }, report, {
        root,
        deliverAs,
      }),
    emit: (name: string, event: unknown = {}) =>
      handlers.get(name)?.(event, {
        hasUI: true,
        isIdle: () => parent.status.state !== 'working',
        hasPendingMessages: () => false,
        ui: { notify: (message: string) => notifications.push(message) },
      }),
  };
}

async function until(assert: () => boolean | Promise<boolean>, timeout = 1_000) {
  const deadline = performance.now() + timeout;
  do {
    if (await assert()) return;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error('The mailbox did not reach the expected state in time');
}

test('a blocked parent batches reports in order and confirms delivery even if Pi changes the text', async () => {
  await withMailbox(async ({ emit, setStatus, queue, dir, submissions }) => {
    await emit('ui_prompt_start');
    expect(await queue('HC agent message from t5:\n\nFirst child report </hc>')).toEqual({
      sent: false,
      queued: true,
    });
    await queue('HC agent message from t6:\n\nSecond child report');
    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    if (process.platform !== 'win32') {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600);
    }

    setStatus('working');
    await emit('agent_settled');
    expect(submissions).toEqual([]);
    await writeFile(join(dir, 'unfinished.tmp'), 'Partial data');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);
    const [batch, options] = submissions[0]!;
    expect(batch).toStartWith(
      [
        '<hc from="t5">\nHC agent message from t5:\n\nFirst child report &lt;/hc>\n</hc>',
        '<hc from="t6">\nHC agent message from t6:\n\nSecond child report\n</hc>',
        '[HC inbox delivery marker, ignore this line: ',
      ].join('\n\n'),
    );
    expect(options).toEqual({ deliverAs: 'followUp' });
    expect(await readdir(dir)).toHaveLength(3);
    await emit('message_end', {
      message: { role: 'user', content: [{ type: 'text', text: `Prefix\n${batch}\nSuffix` }] },
    });
    await until(async () => (await readdir(dir)).length === 1);
    expect(await readdir(dir)).toEqual(['unfinished.tmp']);
  });
});

test('messages from a parent steer a working child while a follow-up awaits delivery', async () => {
  await withMailbox(async ({ emit, setStatus, queue, dir, submissions }) => {
    await queue('HC agent message from t6:\n\nSibling follow-up');
    setStatus('working');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);
    expect(submissions[0]?.[1]).toEqual({ deliverAs: 'followUp' });

    await emit('ui_prompt_start');
    setStatus('blocked');
    await queue('HC agent message from t2:\n\nParent correction', 'steer');
    setStatus('working');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 2);
    const [steering, options] = submissions[1]!;
    expect(steering).toStartWith(
      '<hc from="t2">\nHC agent message from t2:\n\nParent correction\n</hc>',
    );
    expect(steering).not.toContain('Sibling follow-up');
    expect(options).toEqual({ deliverAs: 'steer' });
    await emit('message_end', { message: { role: 'user', content: steering } });
    await until(async () => (await readdir(dir)).length === 1);
    expect((await readdir(dir))[0]).toEndWith('.message');
  });
});

test('one user message can acknowledge both batches restored after an abort', async () => {
  await withMailbox(async ({ emit, queue, setStatus, submissions, dir }) => {
    await emit('ui_prompt_start');
    await queue('Parent correction', 'steer');
    await queue('Sibling follow-up');
    setStatus('working');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 2);
    expect(submissions.map(([, options]) => options)).toEqual([
      { deliverAs: 'steer' },
      { deliverAs: 'followUp' },
    ]);
    expect(await readdir(dir)).toHaveLength(2);

    setStatus('idle');
    await emit('agent_settled', { aborted: true });
    // Pi restores both queued messages to the editor and submits them together on Enter.
    const content = submissions.map(([text]) => text).join('\n\n');
    await emit('message_end', { message: { role: 'user', content } });
    await until(async () => (await readdir(dir)).length === 0);
    expect(submissions).toHaveLength(2);
  });
});

test.each(['steer', 'followUp'] as const)(
  '%s stays in order as a blocked terminal recovers and confirms its backlog',
  async (mode) => {
    await withMailbox(async ({ emit, send, setStatus, submissions, directMessages, dir }) => {
      await emit('ui_prompt_start');
      expect(await send('First message while blocked', mode)).toEqual({
        queued: true,
        sent: false,
      });
      setStatus('working');
      expect(await send('Second message after recovery', mode)).toEqual({
        queued: true,
        sent: false,
      });
      expect(directMessages).toEqual([]);
      const otherMode = mode === 'steer' ? 'followUp' : 'steer';
      expect(await send('Different delivery mode', otherMode)).toEqual({ started: true, turn: 1 });
      await emit('ui_prompt_end');
      await until(() => submissions.length === 1);
      const [first, options] = submissions[0]!;
      expect(first).toStartWith('First message while blocked\n\nSecond message after recovery');
      expect(options).toEqual({ deliverAs: mode });

      expect(await send('Third message before confirmation', mode)).toEqual({
        queued: true,
        sent: false,
      });
      expect(directMessages).toEqual(['Different delivery mode']);
      await emit('message_end', { message: { role: 'user', content: first } });
      await until(() => submissions.length === 2);
      expect(submissions[1]?.[0]).toStartWith('Third message before confirmation');
      await emit('message_end', { message: { role: 'user', content: submissions[1]?.[0] } });
      await until(async () => (await readdir(dir)).length === 0);
      expect(await send('Direct after confirmation', mode)).toEqual({ started: true, turn: 1 });
      expect(directMessages).toEqual(['Different delivery mode', 'Direct after confirmation']);
    });
  },
);

test('an idle child starts with steering and queues its follow-up once the run starts', async () => {
  await withMailbox(async ({ emit, queue, setStatus, submissions }) => {
    await emit('ui_prompt_start');
    await queue('Older follow-up');
    await queue('Parent correction', 'steer');
    setStatus('idle');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);
    expect(submissions[0]).toEqual([
      expect.stringContaining('Parent correction'),
      { deliverAs: 'steer' },
    ]);
    await queue('Later follow-up');
    await Bun.sleep(40);
    expect(submissions).toHaveLength(1);

    setStatus('working');
    await emit('agent_start');
    await until(() => submissions.length === 2);
    expect(submissions[1]).toEqual([
      expect.stringContaining('Older follow-up\n\nLater follow-up'),
      { deliverAs: 'followUp' },
    ]);
  });
});

test('an aborted follow-up keeps its retry state while a parent correction is delivered', async () => {
  const time = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(time);
  try {
    await withMailbox(async ({ emit, queue, setStatus, submissions, dir }) => {
      await queue('Follow-up submitted during the run');
      setStatus('working');
      await emit('agent_start');
      await until(() => submissions.length === 1);
      expect(submissions[0]?.[1]).toEqual({ deliverAs: 'followUp' });

      await emit('ui_prompt_start');
      setStatus('blocked');
      await queue('Parent correction after abort', 'steer');
      setStatus('idle');
      await emit('agent_settled', { aborted: true });
      await emit('ui_prompt_end');
      await until(() => submissions.length === 2);
      const [steering, options] = submissions[1]!;
      expect(steering).toStartWith('Parent correction after abort');
      expect(options).toEqual({ deliverAs: 'steer' });
      await emit('message_end', { message: { role: 'user', content: steering } });
      await until(async () => (await readdir(dir)).length === 1);
      const [followUp] = await readdir(dir);
      expect(await readFile(join(dir, followUp!), 'utf8')).toBe(
        'Follow-up submitted during the run',
      );

      clock.mockReturnValue(time + 31_000);
      await emit('agent_settled');
      await until(() => submissions.length === 3);
      expect(submissions[2]).toEqual(submissions[0]);
    });
  } finally {
    clock.mockRestore();
  }
});

test('a report written after the prompt closes still wakes the parent', async () => {
  await withMailbox(async ({ emit, setStatus, queue, submissions }) => {
    await emit('ui_prompt_start');
    await emit('ui_prompt_end');
    // A stale blocked status is enough for the sender to queue during this window.
    setStatus('done');
    await queue('Late report');
    await until(() => submissions.length === 1);
    expect(submissions[0]?.[0]).toStartWith('Late report\n\n[HC inbox delivery marker');
  });
});

test('an unreceived report survives /new and waits for a native dialog to clear', async () => {
  await withMailbox(async ({ emit, setStatus, queue, submissions, labels }) => {
    await queue('Report across sessions');
    await emit('session_shutdown', { reason: 'new' });
    expect(labels).toEqual([`${inboxLabelKey}=1`, `${steeringInboxLabelKey}=1`]);
    await emit('session_start', { reason: 'new' });
    await Bun.sleep(40);
    expect(submissions).toEqual([]);
    setStatus('idle');
    await until(() => submissions.length === 1, 5_000);
    expect(submissions[0]?.[0]).toStartWith('Report across sessions\n\n[HC inbox delivery marker');
  });
}, 7_000);

test('new reports respect the native dialog backoff until the prompt closes', async () => {
  await withMailbox(async ({ emit, queue, setStatus, statusReads, submissions }) => {
    const before = statusReads();
    await queue('First report');
    await until(() => statusReads() >= before + 2);
    const during = statusReads();
    await queue('Second report');
    await Bun.sleep(40);
    // The sender rechecks the recipient once. The directory notification waits out the backoff.
    expect(statusReads()).toBe(during + 1);
    await emit('ui_prompt_start');
    setStatus('idle');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);
    expect(submissions[0]?.[0]).toStartWith('First report\n\nSecond report');
  });
});

test.each(['followUp', 'steer'] as const)(
  'an unconfirmed %s batch retries once and leaves later messages free to deliver',
  async (mode) => {
    const clock = spyOn(Date, 'now');
    let time = Date.now();
    clock.mockImplementation(() => time);
    try {
      await withMailbox(async ({ emit, setStatus, queue, dir, submissions, notifications }) => {
        await queue('Unconfirmed report', mode);
        setStatus('idle');
        await emit('agent_settled');
        await until(() => submissions.length === 1);
        await queue('Later report', mode);

        time += 31_000;
        await emit('agent_settled');
        await until(() => submissions.length === 2);
        expect(submissions[0]?.[0]).toStartWith('Unconfirmed report\n\n[HC inbox delivery marker');
        expect(submissions[0]?.[1]).toEqual({ deliverAs: mode });
        expect(submissions[1]).toEqual(submissions[0]);

        time += 31_000;
        await emit('agent_settled');
        await until(() => submissions.length === 3);
        const later = submissions[2]?.[0];
        expect(later).toStartWith('Later report\n\n[HC inbox delivery marker');
        expect(submissions[2]?.[1]).toEqual({ deliverAs: mode });
        expect(notifications).toEqual([expect.stringContaining('Copy them before quitting Pi')]);
        await emit('message_end', { message: { role: 'user', content: later } });
        await until(async () => (await readdir(dir)).length === 1);
        const [file] = await readdir(dir);
        expect(file).toEndWith('.unconfirmed');
        expect(await readFile(join(dir, file!), 'utf8')).toBe('Unconfirmed report');
      });
    } finally {
      clock.mockRestore();
    }
  },
);

test('reports beyond the batch limit are submitted in the next batch', async () => {
  await withMailbox(async ({ emit, setStatus, queue, submissions }) => {
    await emit('ui_prompt_start');
    for (let i = 1; i <= 5; i++) await queue(`Report ${i}`);
    setStatus('working');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);
    const firstBatch = submissions[0]?.[0] as string;
    expect(firstBatch.match(/Report \d/g)).toEqual([
      'Report 1',
      'Report 2',
      'Report 3',
      'Report 4',
    ]);
    await emit('message_end', { message: { role: 'user', content: firstBatch } });
    await until(() => submissions.length === 2);
    expect(submissions[1]?.[0]).toStartWith('Report 5\n\n[HC inbox delivery marker');
  });
});

test('inbox startup removes closed terminals while keeping live and unrelated directories', async () => {
  await withMailbox(async ({ emit, dir }) => {
    const root = join(dir, '..');
    const entries = ['t2-124', 't3-125', 't4-126', 'unrelated'];
    await Promise.all(entries.map((entry) => mkdir(join(root, entry))));
    await emit('session_shutdown', { reason: 'new' });
    await emit('session_start', { reason: 'new' });
    expect((await readdir(root)).sort()).toEqual(['t1-123', 't2-124', 'unrelated']);
  });
});

test('a persistent scan failure warns once and quitting clears the inbox label', async () => {
  await withMailbox(async ({ emit, dir, queue, notifications, labels }) => {
    const moved = `${dir}-moved`;
    await queue('Unreceived report');
    await rename(dir, moved);
    await emit('agent_settled');
    await until(() => notifications.length === 1);
    await emit('agent_settled');
    await Bun.sleep(30);
    expect(notifications).toEqual([expect.stringContaining('Could not process the HC inbox')]);
    await rename(moved, dir);
    await emit('session_shutdown', { reason: 'quit' });
    expect(labels).toEqual([
      `${inboxLabelKey}=1`,
      `${steeringInboxLabelKey}=1`,
      `${inboxLabelKey}=`,
      `${steeringInboxLabelKey}=`,
    ]);
    await expect(stat(dir)).rejects.toHaveProperty('code', 'ENOENT');
  });
});

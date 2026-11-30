import { expect, spyOn, test } from 'bun:test';
import {
  type CustomMessageEntryDraft,
  type ExtensionAPI,
  type ExtensionUIContext,
  type SessionBoundaryDraft,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { HcClient } from '../extensions/hc-client.ts';
import {
  hcMessageType,
  inboxLabelKey,
  inboxPathLabelKey,
  registerHcMailbox,
  sendWithMailbox,
} from '../extensions/hc-mailbox.ts';

const coreId = 'a'.repeat(32);
const sender = 't1';
const remoteCoreId = '1234567890abcdef'.repeat(2);
const remoteSender = `${remoteCoreId}/t8`;
const widgetColors = { dim: 90, accent: 36, warning: 33 };
type SetWidgetArgs = Parameters<ExtensionUIContext['setWidget']>;
type WidgetFactory = NonNullable<SetWidgetArgs[1]>;

function load(root: string) {
  const dir = join(root, coreId, 't5-123');
  const inboxPath = dir.split(sep).join('/');
  const terminal = {
    address: 't5',
    parent: sender,
    created_ms: 123,
    state: 'live',
    status: { app: 'pi', state: 'working' },
    labels: { [inboxLabelKey]: '2', [inboxPathLabelKey]: inboxPath },
  };
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  type Submission = Parameters<ExtensionAPI['sendMessage']>;
  const submissions: Submission[] = [];
  const labels: string[] = [];
  let statusReads = 0;
  let statusTimesOut = false;
  let machines: { id: string; name: string }[] = [];
  let machineLookup: 'success' | 'failure' | 'timeout' = 'success';
  let machineReads = 0;
  let idle = false;
  let pendingInput = false;
  let statusGate: Promise<void> | undefined;
  const abort = new AbortController();
  const widgetCalls: SetWidgetArgs[] = [];
  let widget: ReturnType<WidgetFactory> | undefined;
  let renderRequests = 0;
  const tui = {
    requestRender: () => {
      renderRequests++;
    },
  } as Parameters<WidgetFactory>[0];
  const theme = {
    fg: (color: keyof typeof widgetColors, text: string) =>
      `\x1b[${widgetColors[color]}m${text}\x1b[39m`,
  } as Parameters<WidgetFactory>[1];
  const sessionManager = SessionManager.inMemory();
  const context = {
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => pendingInput,
    signal: abort.signal,
    sessionManager,
    ui: {
      setStatus: () => {
        throw new Error('The mailbox indicator must use a widget.');
      },
      setWidget: (...args: SetWidgetArgs) => {
        widgetCalls.push(args);
        widget = args[1]?.(tui, theme);
      },
      notify: (message: string) => {
        throw new Error(message);
      },
    },
  };
  const exec: ExtensionAPI['exec'] = async (command, args, options) => {
    expect(command).toBe('hc');
    let data: unknown;
    switch (args[0]) {
      case 'get':
        expect(args.at(-1)).toBe(terminal.address);
        statusReads++;
        if (statusTimesOut) {
          expect(options?.timeout).toBe(5_000);
          return { stdout: '', stderr: '', code: 0, killed: true, truncated: false };
        }
        await statusGate;
        data = terminal;
        break;
      case 'server':
        data = { core: { id: coreId } };
        break;
      case 'machine':
        expect(args).toEqual(['machine', '--json', 'ls']);
        expect(options?.timeout).toBe(5_000);
        machineReads++;
        if (machineLookup !== 'success') {
          return {
            stdout: '',
            stderr: '',
            code: 1,
            killed: machineLookup === 'timeout',
            truncated: false,
          };
        }
        data = { machines };
        break;
      case 'label':
        labels.push(...args.slice(4));
        data = {};
        break;
      case 'ls':
        data = {
          terminals: [
            terminal,
            { address: 't2', state: 'live' },
            { address: 't3', state: 'finished' },
          ],
        };
        break;
      default:
        throw new Error(`Unexpected ${args[0]}`);
    }
    return { stdout: JSON.stringify(data), stderr: '', code: 0, killed: false, truncated: false };
  };
  registerHcMailbox(
    {
      exec,
      on: (name: string, handler: (event: unknown, context: unknown) => unknown) =>
        handlers.set(name, handler),
      sendMessage: (...args: Submission) => submissions.push(args),
      registerMessageRenderer: () => undefined,
    } as unknown as ExtensionAPI,
    terminal.address,
    root,
    null,
  );
  const hc = new HcClient(exec);
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, context);
  return {
    dir,
    inboxPath,
    handlers,
    labels,
    submissions,
    abort,
    holdStatus: (gate: Promise<void>) => {
      statusGate = gate;
    },
    setIdle: (value: boolean) => {
      idle = value;
    },
    setPendingInput: (value: boolean) => {
      pendingInput = value;
    },
    setState: (state: string) => {
      terminal.status.state = state;
    },
    setApp: (app: string) => {
      terminal.status.app = app;
    },
    widgetCalls,
    renderRequests: () => renderRequests,
    renderWidget: (width = 80) => widget?.render(width) ?? [],
    widgetText: () => {
      const line = widget?.render(80)[0];
      return line === undefined ? undefined : stripTerminalSequences(line);
    },
    statusReads: () => statusReads,
    machineReads: () => machineReads,
    setMachines: (value: typeof machines) => {
      machines = value;
    },
    setMachineLookup: (value: typeof machineLookup) => {
      machineLookup = value;
    },
    setStatusTimeout: (value: boolean) => {
      statusTimesOut = value;
    },
    queue: (body: string, from = 't6') =>
      sendWithMailbox(hc, terminal.address, from, body, { root }),
    receive: async (from: string, fromMachine?: string) => {
      const id = randomUUID();
      const sentAt = Date.now();
      await writeFile(
        join(dir, `${sentAt.toFixed(3)}-${id}.json`),
        JSON.stringify({
          id,
          from,
          fromMachine,
          body: `HC agent message from ${from}:\n\nRemote report`,
          sentAt,
        }),
      );
      return id;
    },
    emit,
    boundary: (name = 'turn_end', event = {}) =>
      emit(name, {
        type: name,
        outcome: 'completed',
        context: { pendingMessages: [] },
        entries: [],
        ...event,
      }) as Promise<{ entries: SessionBoundaryDraft[]; continue: boolean } | undefined>,
    commit: ({ customType, content, display, details }: CustomMessageEntryDraft) =>
      sessionManager.appendCustomMessageEntry(customType, content, display, details),
  };
}

async function withMailbox(run: (mailbox: ReturnType<typeof load>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'hc-mailbox-'));
  const mailbox = load(join(root, '.pi', 'herdr-inbox'));
  try {
    await mailbox.emit('session_start');
    await mailbox.emit('turn_start');
    await run(mailbox);
  } finally {
    await mailbox.emit('session_shutdown', { reason: 'quit' });
    await rm(root, { recursive: true, force: true });
  }
}

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 1_000;
  do {
    if (await condition()) return;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error('The mailbox did not reach the expected state in time.');
}

function draft(id: string, from: string, body: string): CustomMessageEntryDraft {
  return {
    type: 'custom_message',
    customType: hcMessageType,
    content: `<hc from="${from}">\nHC agent message from ${from}:\n\n${body}\n</hc>`,
    display: true,
    details: { hcMessageId: id, from },
  };
}

test.each<{
  case: string;
  name?: string;
  fromMachine?: string;
  lookup?: 'failure' | 'timeout' | 'success';
  label: string;
}>([
  {
    case: 'recipient alias',
    name: 'local.alias',
    fromMachine: 'sender-host',
    label: 'local.alias',
  },
  { case: 'sender name', fromMachine: 'sender-host', label: 'sender-host' },
  { case: 'old mail', label: '12345678' },
  { case: 'invalid sender name', fromMachine: 'sender-host\n', label: '12345678' },
  {
    case: 'control characters',
    name: 'local\x1b[31m',
    fromMachine: 'sender-host',
    label: 'sender-host',
  },
  { case: 'lookup failure', lookup: 'failure', fromMachine: 'sender-host', label: 'sender-host' },
  { case: 'lookup timeout', lookup: 'timeout', label: '12345678' },
])(
  'remote sender uses the expected label with $case',
  async ({ name, fromMachine, lookup = 'success', label }) => {
    await withMailbox(
      async ({ boundary, receive, setMachines, setMachineLookup, machineReads }) => {
        if (name) setMachines([{ id: remoteCoreId, name }]);
        setMachineLookup(lookup);
        const id = await receive(remoteSender, fromMachine);
        const entry = draft(id, remoteSender, 'Remote report');
        expect(await boundary('agent_before_settle')).toEqual({
          entries: [
            {
              ...entry,
              details: {
                hcMessageId: id,
                from: remoteSender,
                fromLabel: `${label}/t8`,
              },
            },
          ],
          continue: true,
        });
        expect(machineReads()).toBe(1);
      },
    );
  },
);

test('machine names are cached and refreshed on a miss after a minute', async () => {
  const now = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  try {
    await withMailbox(
      async ({
        boundary,
        commit,
        emit,
        machineReads,
        receive,
        setIdle,
        setMachines,
        submissions,
      }) => {
        const otherId = 'c'.repeat(32);
        const otherSender = `${otherId}/t9`;
        setMachines([{ id: remoteCoreId, name: 'local-alias' }]);
        for (const from of [remoteSender, otherSender]) {
          const id = await receive(from, 'sender-host');
          const entry = draft(id, from, 'Remote report');
          const fromLabel = from === remoteSender ? 'local-alias/t8' : 'sender-host/t9';
          expect(await boundary('agent_before_settle')).toEqual({
            entries: [{ ...entry, details: { hcMessageId: id, from, fromLabel } }],
            continue: true,
          });
          commit(entry);
        }
        expect(machineReads()).toBe(1);
        clock.mockReturnValue(now + 60_000);
        setMachines([{ id: otherId, name: 'new-alias' }]);
        const cachedId = await receive(remoteSender);
        const cached = draft(cachedId, remoteSender, 'Remote report');
        expect(await boundary('agent_before_settle')).toMatchObject({
          entries: [{ details: { hcMessageId: cachedId, fromLabel: 'local-alias/t8' } }],
        });
        expect(machineReads()).toBe(1);
        commit(cached);
        const id = await receive(otherSender, 'sender-host');
        setIdle(true);
        await emit('agent_settled', { aborted: false });
        expect(machineReads()).toBe(2);
        expect(submissions).toEqual([
          [
            {
              customType: hcMessageType,
              content: draft(id, otherSender, 'Remote report').content,
              display: true,
              details: {
                hcMessageIds: [id],
                hcMessages: [{ id, from: otherSender, fromLabel: 'new-alias/t9' }],
              },
            },
            { triggerTurn: true },
          ],
        ]);
      },
    );
  } finally {
    clock.mockRestore();
  }
});

test('the inbox widget mounts once, updates in place, and clears when empty', async () => {
  await withMailbox(
    async ({ emit, queue, commit, widgetCalls, widgetText, renderWidget, renderRequests }) => {
      expect(widgetCalls).toEqual([]);
      const first = await queue('First report');
      await emit('turn_start');
      expect(widgetCalls).toEqual([
        ['hc-inbox', expect.any(Function), { placement: 'aboveEditor' }],
      ]);
      expect(renderWidget()).toEqual([
        '\x1b[90mHerdr Inbox\x1b[39m \x1b[36m(1)\x1b[39m | \x1b[90mpending\x1b[39m',
      ]);
      const compact = renderWidget(12);
      expect(compact).toHaveLength(1);
      expect(visibleWidth(compact[0]!)).toBe(12);

      const second = await queue('Second report');
      await emit('turn_start');
      expect(widgetText()).toBe('Herdr Inbox (2) | pending');
      expect(renderRequests()).toBe(1);
      await emit('ui_prompt_start');
      expect(widgetText()).toBe('Herdr Inbox (2) | blocked');
      expect(renderWidget()[0]).toEndWith('\x1b[33mblocked\x1b[39m');
      await emit('ui_prompt_end');
      expect(widgetText()).toBe('Herdr Inbox (2) | pending');
      expect(renderRequests()).toBe(3);
      expect(widgetCalls).toHaveLength(1);

      commit(draft(first.id, 't6', 'First report'));
      commit(draft(second.id, 't6', 'Second report'));
      await emit('turn_start');
      expect(renderWidget()).toEqual([]);
      expect(widgetCalls).toHaveLength(2);
      expect(widgetCalls[1]).toEqual(['hc-inbox', undefined]);
      await emit('session_shutdown', { reason: 'quit' });
      expect(widgetCalls).toHaveLength(2);
    },
  );
});

test('queued user input takes priority over mail until the next eligible boundary', async () => {
  await withMailbox(async ({ boundary, dir, queue, setPendingInput, commit, emit }) => {
    const { id } = await queue('Parent correction', sender);
    setPendingInput(true);
    expect(await boundary()).toBeUndefined();
    setPendingInput(false);
    expect(
      await boundary('turn_end', { context: { pendingMessages: [{ role: 'user' }] } }),
    ).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(1);

    const previous = { type: 'custom' as const, customType: 'another-extension' };
    const entry = draft(id, sender, 'Parent correction');
    expect(await boundary('turn_end', { entries: [previous] })).toEqual({
      entries: [previous, entry],
      continue: true,
    });
    expect(await boundary()).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(1);
    commit(entry);
    await emit('turn_start');
    expect(await readdir(dir)).toEqual([]);
  });
});

test('turn_end rechecks queued user input after an in-progress status lookup', async () => {
  await withMailbox(async ({ boundary, queue, holdStatus, setPendingInput, statusReads }) => {
    const { id } = await queue('Parent correction', sender);
    const reads = statusReads();
    const lookup = Promise.withResolvers<void>();
    holdStatus(lookup.promise);
    const result = boundary();
    try {
      await until(() => statusReads() > reads);
      setPendingInput(true);
    } finally {
      lookup.resolve();
    }
    expect(await result).toBeUndefined();
    setPendingInput(false);
    expect(await boundary()).toEqual({
      entries: [draft(id, sender, 'Parent correction')],
      continue: true,
    });
  });
});

test.each(['extension prompt', 'native dialog'])(
  'mail stays queued during a dialog (%s)',
  async (block) => {
    const time = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(time);
    try {
      await withMailbox(
        async ({ boundary, queue, setState, emit, commit, dir, widgetText, statusReads }) => {
          if (block === 'extension prompt') await emit('ui_prompt_start');
          else setState('blocked');
          const report = await queue('Sibling report');
          const correction = await queue('Parent correction', sender);
          const before = statusReads();
          expect(await boundary()).toBeUndefined();
          expect(await boundary('agent_before_settle')).toBeUndefined();
          expect(statusReads() - before).toBe(block === 'extension prompt' ? 0 : 1);
          expect(await readdir(dir)).toHaveLength(2);
          expect(widgetText()).toBe('Herdr Inbox (2) | blocked');

          setState('working');
          if (block === 'extension prompt') await emit('ui_prompt_end');
          else clock.mockReturnValue(time + 2_000);
          expect(widgetText()).toBe('Herdr Inbox (2) | pending');
          const entries = [
            draft(report.id, 't6', 'Sibling report'),
            draft(correction.id, sender, 'Parent correction'),
          ];
          expect(await boundary()).toEqual({ entries, continue: true });
          for (const entry of entries) commit(entry);
          await emit('turn_start');
          expect(widgetText()).toBeUndefined();
        },
      );
    } finally {
      clock.mockRestore();
    }
  },
);

test.each(['turn_end', 'agent_before_settle'])(
  '%s keeps mail queued after a 5-second status timeout and backs off through settlement',
  async (event) => {
    const time = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(time);
    try {
      await withMailbox(
        async ({
          boundary,
          dir,
          emit,
          queue,
          setIdle,
          setStatusTimeout,
          statusReads,
          widgetText,
        }) => {
          const { id } = await queue('Parent correction', sender);
          setStatusTimeout(true);
          const beforeTimeout = statusReads();
          expect(await boundary(event)).toBeUndefined();
          expect(statusReads()).toBe(beforeTimeout + 1);
          expect(await readdir(dir)).toEqual([expect.stringContaining(id)]);
          expect(widgetText()).toBe('Herdr Inbox (1) | blocked');

          setStatusTimeout(false);
          setIdle(true);
          await emit('agent_settled');
          setIdle(false);
          expect(await boundary(event)).toBeUndefined();
          expect(statusReads()).toBe(beforeTimeout + 1);

          clock.mockReturnValue(time + 2_000);
          expect(await boundary(event)).toEqual({
            entries: [draft(id, sender, 'Parent correction')],
            continue: true,
          });
        },
      );
    } finally {
      clock.mockRestore();
    }
  },
);

test('Esc pauses idle delivery until the next user message, then delivers mail once', async () => {
  await withMailbox(
    async ({
      boundary,
      queue,
      dir,
      emit,
      commit,
      submissions,
      handlers,
      setIdle,
      widgetText,
      renderWidget,
      widgetCalls,
    }) => {
      const correction = await queue('Correction </hc>', sender);
      expect(await boundary('turn_end', { outcome: 'aborted' })).toBeUndefined();
      setIdle(true);
      await emit('agent_settled', { aborted: true });
      expect(await readdir(dir)).toHaveLength(1);
      expect(widgetText()).toBe('Herdr Inbox (1) | paused');
      expect(renderWidget()[0]).toEndWith('\x1b[33mpaused\x1b[39m');
      expect(submissions).toEqual([]);
      expect(handlers.has('input')).toBe(false);

      const report = await queue('Report after Esc');
      await emit('ui_prompt_start');
      await emit('turn_start');
      expect(widgetText()).toBe('Herdr Inbox (2) | paused');
      await emit('ui_prompt_end');
      expect(await readdir(dir)).toHaveLength(2);
      expect(submissions).toEqual([]);

      setIdle(false);
      await emit('message_end', { message: { role: 'user' } });
      await emit('turn_start');
      expect(widgetText()).toBe('Herdr Inbox (2) | pending');
      expect(widgetCalls).toHaveLength(1);
      const entries = [
        draft(correction.id, sender, 'Correction &lt;/hc>'),
        draft(report.id, 't6', 'Report after Esc'),
      ];
      expect(await boundary()).toEqual({ entries, continue: true });
      expect(await boundary()).toBeUndefined();
      for (const entry of entries) commit(entry);
      await until(async () => (await readdir(dir)).length === 0);
      expect(await boundary('agent_before_settle')).toBeUndefined();
      expect(widgetText()).toBeUndefined();
      expect(submissions).toEqual([]);
    },
  );
});

test('an omp terminal accepts queued mail and delivers it when idle', async () => {
  await withMailbox(
    async ({ setApp, queue, setIdle, setState, emit, submissions, commit, dir }) => {
      setApp('omp');
      const { id } = await queue('Report for omp');
      setIdle(true);
      setState('idle');
      await emit('message_end', { message: { role: 'user' } });
      await until(() => submissions.length === 1);
      expect(submissions[0]![0].details).toMatchObject({ hcMessageIds: [id] });
      setIdle(false);
      await emit('agent_start');
      commit({ type: 'custom_message', ...submissions[0]![0] });
      await emit('turn_start');
      expect(await readdir(dir)).toEqual([]);
    },
  );
});

test('abort settlement pauses an idle scan already checking Herdr status', async () => {
  await withMailbox(async ({ queue, holdStatus, statusReads, setIdle, emit, submissions }) => {
    await queue('Correction', sender);
    const reads = statusReads();
    const lookup = Promise.withResolvers<void>();
    holdStatus(lookup.promise);
    try {
      setIdle(true);
      await emit('ui_prompt_start');
      await emit('ui_prompt_end');
      await until(() => statusReads() > reads);
      const settled = emit('agent_settled', { aborted: true });
      lookup.resolve();
      await settled;
      expect(submissions).toEqual([]);
    } finally {
      lookup.resolve();
    }
  });
});

test('an aborted signal leaves mail pending at agent_before_settle', async () => {
  await withMailbox(async ({ abort, boundary, dir, queue }) => {
    await queue('Report');
    abort.abort();
    expect(await boundary('agent_before_settle')).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(1);
  });
});

test('startup reconciles committed IDs, prunes stale files, and keeps uncommitted mail across /new', async () => {
  await withMailbox(async ({ queue, commit, emit, dir, inboxPath, boundary, labels }) => {
    const { id } = await queue('Already committed', sender);
    const oldBatch = await queue('Earlier batch');
    const pending = await queue('Still pending');
    await emit('session_shutdown', { reason: 'new' });
    // Reconcile both kinds of session entries written before renderer metadata was added.
    commit({ ...draft(id, sender, 'Already committed'), details: { hcMessageId: id } });
    commit({
      ...draft(oldBatch.id, 't6', 'Earlier batch'),
      details: { hcMessageIds: [oldBatch.id] },
    });
    const stale = ['stale.tmp', '.message.json.a1b2.hc'];
    for (const name of [...stale, 'fresh.tmp']) await writeFile(join(dir, name), 'partial');
    const old = new Date(Date.now() - 11 * 60_000);
    for (const name of stale) await utimes(join(dir, name), old, old);
    const other = ['t2-124', 't3-125', 't4-126', 'unrelated'];
    for (const name of other) await mkdir(join(dir, '..', name));
    await emit('session_start', { reason: 'new' });
    expect((await readdir(dir)).sort()).toEqual([expect.stringContaining(pending.id), 'fresh.tmp']);
    expect((await readdir(join(dir, '..'))).sort()).toEqual(['t2-124', 't5-123', 'unrelated']);
    expect(await boundary()).toEqual({
      entries: [draft(pending.id, 't6', 'Still pending')],
      continue: true,
    });
    await emit('session_shutdown', { reason: 'quit' });
    expect(labels).toEqual([
      `${inboxLabelKey}=2`,
      `${inboxPathLabelKey}=${inboxPath}`,
      `${inboxLabelKey}=2`,
      `${inboxPathLabelKey}=${inboxPath}`,
      `${inboxLabelKey}=`,
      `${inboxPathLabelKey}=`,
    ]);
    await expect(stat(dir)).rejects.toHaveProperty('code', 'ENOENT');
  });
});

test('settlement keeps an idle handoff made after the previous run ended', async () => {
  await withMailbox(async ({ dir, emit, queue, setIdle, submissions, commit }) => {
    await emit('agent_start');
    await queue('Next run', sender);
    // Pi reports idle before it dispatches agent_settled and defers mailbox-triggered runs.
    setIdle(true);
    await emit('ui_prompt_start');
    await emit('ui_prompt_end');
    await until(() => submissions.length === 1);

    await emit('agent_settled', { aborted: false });
    expect(submissions).toHaveLength(1);
    expect(await readdir(dir)).toHaveLength(1);

    setIdle(false);
    await emit('agent_start');
    commit({ type: 'custom_message', ...submissions[0]![0] });
    await emit('turn_start');
    expect(await readdir(dir)).toEqual([]);
  });
});

test('a non-aborted settle starts one idle batch in queue order', async () => {
  await withMailbox(
    async ({ boundary, emit, submissions, setIdle, setState, queue, dir, commit }) => {
      await emit('agent_start');
      const messages = [
        { from: 't6', body: 'First report' },
        { from: sender, body: 'First correction' },
        { from: sender, body: 'Second correction' },
        { from: 't6', body: 'Second report' },
      ];
      const queued = [];
      for (const { from, body } of messages) {
        const { id } = await queue(body, from);
        queued.push({ id, from, body });
      }
      setIdle(true);
      setState('idle');
      await emit('agent_settled', { aborted: false });
      expect(submissions).toHaveLength(1);
      const content = queued
        .map(({ id, from, body }) => draft(id, from, body).content)
        .join('\n\n');
      expect(submissions[0]).toEqual([
        {
          customType: hcMessageType,
          content,
          display: true,
          details: {
            hcMessageIds: queued.map(({ id }) => id),
            hcMessages: queued.map(({ id, from }) => ({ id, from })),
          },
        },
        { triggerTurn: true },
      ]);
      await emit('message_end', { message: { role: 'user' } });
      await emit('turn_start');
      expect(submissions).toHaveLength(1);
      expect(await readdir(dir)).toHaveLength(4);
      if (process.platform !== 'win32') {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        for (const name of await readdir(dir))
          expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
      }
      setIdle(false);
      setState('working');
      await emit('agent_start');
      commit({ type: 'custom_message', ...submissions[0]![0] });
      expect(await boundary()).toBeUndefined();
      expect(await readdir(dir)).toEqual([]);
    },
  );
});

test('an idle handoff dropped by Esc is eligible again after the next user message', async () => {
  await withMailbox(async ({ boundary, emit, submissions, setIdle, queue, dir, commit }) => {
    const first = await queue('First report');
    setIdle(true);
    await emit('message_end', { message: { role: 'user' } });
    await until(() => submissions.length === 1);
    setIdle(false);
    await emit('agent_start');
    const second = await queue('Correction', sender);
    expect(
      await boundary('turn_end', {
        context: { pendingMessages: [{ role: 'custom', ...submissions[0]![0] }] },
      }),
    ).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(2);
    setIdle(true);
    await emit('agent_settled', { aborted: true });
    expect(submissions).toHaveLength(1);
    setIdle(false);
    await emit('agent_start');
    await emit('message_end', { message: { role: 'user' } });
    const entries = [draft(first.id, 't6', 'First report'), draft(second.id, sender, 'Correction')];
    expect(await boundary()).toEqual({ entries, continue: true });
    for (const entry of entries) commit(entry);
    await emit('turn_start');
    expect(await readdir(dir)).toEqual([]);
    expect(await boundary()).toBeUndefined();
  });
});

test('a replacement session can idle-start with mail left paused by Esc', async () => {
  await withMailbox(async ({ queue, setIdle, emit, widgetText, widgetCalls, submissions }) => {
    const { id } = await queue('Paused report');
    setIdle(true);
    await emit('agent_settled', { aborted: true });
    expect(widgetText()).toBe('Herdr Inbox (1) | paused');
    expect(submissions).toEqual([]);
    await emit('session_shutdown', { reason: 'reload' });
    expect(widgetText()).toBeUndefined();
    expect(widgetCalls.at(-1)).toEqual(['hc-inbox', undefined]);
    await emit('session_start', { reason: 'reload' });
    await until(() => submissions.length === 1);
    expect(widgetText()).toBe('Herdr Inbox (1) | pending');
    expect(submissions[0]?.[0].details).toEqual({
      hcMessageIds: [id],
      hcMessages: [{ id, from: 't6' }],
    });
  });
});

test('turn_end delivers older inbox formats and current mail once in queue order', async () => {
  await withMailbox(async ({ boundary, dir, queue, commit, emit }) => {
    const legacyMessage = randomUUID();
    const legacySteer = randomUUID();
    const legacyJson = randomUUID();
    await writeFile(
      join(dir, `1000000000000.000-${legacyMessage}.message`),
      'HC agent message from t6:\n\nLegacy report',
    );
    await writeFile(
      join(dir, `1000000000001.000-${legacySteer}.steer`),
      'HC agent message from t1:\n\nLegacy correction',
    );
    await writeFile(
      join(dir, `1000000000002.000-${legacyJson}.json`),
      JSON.stringify({
        id: legacyJson,
        from: 't7',
        mode: 'followUp',
        body: 'HC agent message from t7:\n\nEarlier child report',
        sentAt: 1_000_000_000_002,
      }),
    );
    const report = await queue('Current report');
    const correction = await queue('Current correction', sender);
    const entries = [
      draft(legacyMessage, 't6', 'Legacy report'),
      draft(legacySteer, sender, 'Legacy correction'),
      draft(legacyJson, 't7', 'Earlier child report'),
      draft(report.id, 't6', 'Current report'),
      draft(correction.id, sender, 'Current correction'),
    ];
    expect(await boundary()).toEqual({ entries, continue: true });
    expect(await readdir(dir)).toHaveLength(entries.length);
    expect(await boundary('agent_before_settle')).toBeUndefined();
    for (const entry of entries) commit(entry);
    await emit('turn_start');
    expect(await readdir(dir)).toEqual([]);
    expect(await boundary()).toBeUndefined();
  });
});

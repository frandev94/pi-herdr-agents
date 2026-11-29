import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canReceive, HcClient, HcError, type Terminal } from './hc-client.ts';
import { hcSender } from './hc-inbox.ts';

export const inboxLabelKey = 'pi-herdr-agents.inbox';
export const steeringInboxLabelKey = 'pi-herdr-agents.inbox-steer';
const inboxLabels = [inboxLabelKey, steeringInboxLabelKey];
const messageSuffix = { steer: '.steer', followUp: '.message' };
const deliveryModes = ['steer', 'followUp'] as const;
type DeliveryMode = (typeof deliveryModes)[number];
const inboxRoot = join(homedir(), '.pi', 'herdr-inbox');
const scanInterval = 2_000;
const maxStatusDelay = 30_000;
const maxBatchReports = 4;
const retryAfter = 30_000;

async function coreInboxRoot(hc: HcClient) {
  const { core } = await hc.command<{ core: { id: string } }>('server', ['status']);
  if (!/^[a-f0-9]{32}$/.test(core.id)) throw new Error('Herdr Core returned an invalid ID.');
  return join(inboxRoot, core.id);
}

async function pruneClosedInboxes(hc: HcClient, root: string, ownInbox: string, address: string) {
  const entries = (await readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && join(root, entry.name) !== ownInbox,
  );
  if (!entries.length) return;
  const { terminals } = await hc.command<{ terminals: { address: string; state: string }[] }>(
    'ls',
    [],
  );
  const live = new Set(
    terminals.filter(({ state }) => state === 'live').map(({ address }) => address),
  );
  if (!live.has(address)) return;
  // A live terminal can keep its address even if its Pi process exits. Keep its inbox for a restart.
  for (const { name } of entries) {
    const terminal = /^([a-zA-Z0-9_-]+)-\d+$/.exec(name)?.[1];
    if (terminal && !live.has(terminal))
      await rm(join(root, name), { recursive: true, force: true });
  }
}

function formatReport(report: string) {
  const sender = hcSender(report);
  if (!sender) return report;
  // Keep embedded tag-like text inside the report's own envelope.
  const body = report.replace(/<\/?hc(?=[\s>])/g, (tag) => `&lt;${tag.slice(1)}`);
  return `<hc from="${sender}">\n${body}\n</hc>`;
}

function inboxPath(root: string, { address, created_ms }: Terminal) {
  if (!/^[a-zA-Z0-9_-]+$/.test(address) || !Number.isSafeInteger(created_ms)) return;
  return join(root, `${address}-${created_ms}`);
}

async function latestQueuedMessage(dir: string, suffix: string) {
  const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  return files
    .filter((file) => file.endsWith(suffix))
    .sort()
    .at(-1);
}

async function enqueueMessage(
  dir: string,
  suffix: string,
  message: string,
  target: string,
  after: string | undefined,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const lastTimestamp = Number(after?.split('-', 1)[0]);
  const now = performance.timeOrigin + performance.now();
  // Account for wall-clock changes between senders so the new file sorts after the backlog.
  const timestamp = Number.isFinite(lastTimestamp) ? Math.max(now, lastTimestamp + 0.001) : now;
  const id = `${timestamp.toFixed(3)}-${randomUUID()}`;
  const temporary = join(dir, `${id}.tmp`);
  try {
    await writeFile(temporary, message, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, join(dir, `${id}${suffix}`));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw new Error(
      `Could not queue a message for ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { queued: true, sent: false } as const;
}

export async function sendWithMailbox(
  hc: HcClient,
  target: Terminal,
  message: string,
  {
    root,
    signal,
    deliverAs = 'followUp',
  }: {
    root?: string;
    signal?: AbortSignal;
    deliverAs?: DeliveryMode;
  } = {},
) {
  if (target.address.includes('/')) return hc.send(target, message);
  const suffix = messageSuffix[deliverAs];
  const writableInbox = async (terminal: Terminal) => {
    if (
      terminal.state !== 'live' ||
      terminal.status?.app !== 'pi' ||
      terminal.labels?.[inboxLabelKey] !== '1' ||
      (deliverAs === 'steer' && terminal.labels[steeringInboxLabelKey] !== '1') ||
      (terminal.status.state !== 'blocked' && !canReceive(terminal))
    ) {
      return;
    }
    root ??= await coreInboxRoot(hc);
    return inboxPath(root, terminal);
  };

  let current = target;
  for (let attempt = 0; ; attempt++) {
    if (canReceive(current)) {
      const dir = await writableInbox(current);
      if (dir) {
        const last = await latestQueuedMessage(dir, suffix);
        if (last) {
          // Files remain until Pi acknowledges the batch. A direct send could overtake it.
          return enqueueMessage(dir, suffix, message, target.address, last, signal);
        }
      }
    }
    try {
      return await hc.send(current, message, { strictStatus: true });
    } catch (error) {
      // Neither a blocked send nor a status mismatch typed any input.
      if (!(error instanceof HcError) || (error.code !== 9 && error.code !== 10)) throw error;
      current = await hc.get(target.address);
      if (current.address !== target.address || current.created_ms !== target.created_ms) {
        throw new Error(
          `The terminal ${target.address} changed before the message could be queued.`,
        );
      }
      // Recheck the backlog before the one permitted direct retry after a status mismatch.
      if (error.code === 10 && attempt === 0 && canReceive(current)) continue;
      const dir = await writableInbox(current);
      if (!dir) throw error;
      const last = await latestQueuedMessage(dir, suffix);
      return enqueueMessage(dir, suffix, message, target.address, last, signal);
    }
  }
}

/** Receive queued messages in the Pi that owns the terminal, across session replacements. */
export function registerHcMailbox(
  pi: Pick<ExtensionAPI, 'exec' | 'on' | 'sendUserMessage'>,
  address: string,
  inboxBase?: string,
) {
  const hc = new HcClient(pi.exec.bind(pi));
  let prompts = 0;
  let mailbox:
    | {
        wake: () => void;
        runChanged: () => void;
        acknowledge: (text: string) => void;
        close: (quit: boolean) => Promise<void>;
      }
    | undefined;

  pi.on('session_start', async (_event, ctx) => {
    if (!ctx.hasUI) return;
    const root = inboxBase ?? (await coreInboxRoot(hc));
    const dir = inboxPath(root, await hc.get(address));
    if (!dir) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });

    let closed = false;
    let running: Promise<void> | undefined;
    let scanAgain = false;
    let reportedScanError = false;
    let statusDelay = scanInterval;
    let checkStatusAfter = 0;
    type Batch = {
      receipt: string;
      text: string;
      files: string[];
      submitted: number;
      accepted: boolean;
      retried: boolean;
    };
    // A follow-up may wait until the end of the run. Steering needs its own receipt.
    const pending = new Map<DeliveryMode, Batch>();
    let starting: Batch | undefined;
    const unavailable = () => closed || prompts > 0;
    const waitingForReceipt = (batch: Batch) =>
      batch.accepted ||
      Date.now() - batch.submitted < retryAfter ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages();
    const drain = async () => {
      // sendUserMessage returns void. Keep the files until Pi confirms the user message arrived.
      for (const [mode, batch] of pending) {
        if (!batch.accepted) continue;
        await Promise.all(batch.files.map((file) => rm(file, { force: true })));
        pending.delete(mode);
      }
      if (unavailable() || Date.now() < checkStatusAfter) return;
      // Give a prompt submitted while idle time to start. Work queued during a run
      // can still await a receipt after abort, but it cannot claim this slot.
      if (ctx.isIdle() && starting && waitingForReceipt(starting)) return;
      const entries = (await readdir(dir)).sort();
      for (const mode of deliveryModes) {
        const previous = pending.get(mode);
        if (previous && waitingForReceipt(previous)) continue;
        const files =
          previous?.files ??
          entries
            .filter((file) => file.endsWith(messageSuffix[mode]))
            .slice(0, maxBatchReports)
            .map((file) => join(dir, file));
        if (!files.length) continue;
        if (unavailable()) return;
        const current = await hc.get(address);
        if (unavailable() || inboxPath(root, current) !== dir) return;
        if (!canReceive(current)) {
          checkStatusAfter = Date.now() + statusDelay;
          statusDelay = Math.min(statusDelay * 2, maxStatusDelay);
          return;
        }
        statusDelay = scanInterval;
        const batch = previous ?? {
          files,
          receipt: `[HC inbox delivery marker, ignore this line: ${randomUUID()}]`,
          text: (await Promise.all(files.map((file) => readFile(file, 'utf8'))))
            .map(formatReport)
            .join('\n\n'),
          submitted: 0,
          accepted: false,
          retried: false,
        };
        if (unavailable() || (previous && waitingForReceipt(previous))) return;
        if (batch.retried) {
          // Set these messages aside so an unconfirmed batch cannot block later messages.
          for (const file of batch.files) {
            const unconfirmed = `${file}.unconfirmed`;
            await rename(file, unconfirmed).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
              // An earlier scan may have moved this file before failing on another one.
              return access(unconfirmed);
            });
          }
          pending.delete(mode);
          scanAgain = true;
          ctx.ui.notify(
            `HC inbox delivery was not confirmed after retrying. Messages are saved as .unconfirmed files in ${dir}. Copy them before quitting Pi normally.`,
            'warning',
          );
          return;
        }
        batch.retried = previous !== undefined;
        batch.submitted = Date.now();
        pending.set(mode, batch);
        if (ctx.isIdle()) starting = batch;
        else scanAgain = true;
        pi.sendUserMessage(`${batch.text}\n\n${batch.receipt}`, { deliverAs: mode });
        return;
      }
    };
    const scan = () => {
      if (closed) return Promise.resolve();
      if (running) {
        scanAgain = true;
        return running;
      }
      running = drain()
        .then(() => {
          reportedScanError = false;
        })
        .catch((error: unknown) => {
          if (closed || reportedScanError) return;
          reportedScanError = true;
          ctx.ui.notify(
            `Could not process the HC inbox: ${error instanceof Error ? error.message : String(error)}`,
            'warning',
          );
        })
        .finally(() => {
          running = undefined;
          if (scanAgain) {
            scanAgain = false;
            void scan();
          }
        });
      return running;
    };
    // Periodic scans cover native Pi dialogs and missed file notifications. Empty scans don't call hc.
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(dir, { persistent: false }, (_event, file) => {
        if (!file || deliveryModes.some((mode) => file.endsWith(messageSuffix[mode]))) void scan();
      });
      watcher.on('error', () => watcher?.close());
    } catch {
      // The periodic scan also works on file systems without a watcher.
    }
    const timer = setInterval(() => void scan(), scanInterval).unref();
    const wake = () => {
      statusDelay = scanInterval;
      checkStatusAfter = 0;
      void scan();
    };
    mailbox = {
      wake,
      runChanged() {
        starting = undefined;
        wake();
      },
      acknowledge(text) {
        // Pi can restore several queued batches into a single editor submission.
        let matched = false;
        for (const batch of pending.values()) {
          if (!text.includes(batch.receipt)) continue;
          batch.accepted = true;
          if (starting === batch) starting = undefined;
          matched = true;
        }
        if (matched) void scan();
      },
      async close(quit) {
        closed = true;
        clearInterval(timer);
        watcher?.close();
        if (quit) {
          try {
            await hc.command('label', ['--', address, ...inboxLabels.map((key) => `${key}=`)]);
          } finally {
            await running;
            await rm(dir, { recursive: true, force: true });
          }
        } else {
          await running;
          for (const batch of pending.values()) {
            if (batch.accepted)
              await Promise.all(batch.files.map((file) => rm(file, { force: true })));
          }
        }
      },
    };
    await hc.command('label', ['--', address, ...inboxLabels.map((key) => `${key}=1`)]);
    void scan();
    await pruneClosedInboxes(hc, root, dir, address).catch((error: unknown) => {
      ctx.ui.notify(
        `Could not clean up closed HC inboxes: ${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    });
  });

  pi.on('ui_prompt_start', () => {
    prompts++;
  });
  pi.on('ui_prompt_end', () => {
    prompts = Math.max(0, prompts - 1);
    mailbox?.wake();
  });
  pi.on('agent_start', () => {
    mailbox?.runChanged();
  });
  pi.on('agent_settled', () => {
    mailbox?.runChanged();
  });
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'user') return;
    const content = message.content;
    mailbox?.acknowledge(
      typeof content === 'string'
        ? content
        : content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
    );
  });
  pi.on('session_shutdown', async ({ reason }) => {
    const previous = mailbox;
    mailbox = undefined;
    prompts = 0;
    await previous?.close(reason === 'quit');
  });
}

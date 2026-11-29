import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { HcClient, HcTimeoutError, type Terminal } from './hc-client.ts';
import {
  globalSenderPattern,
  hcSender,
  isMachineName,
  messagePrefix,
  renderHcMessage,
  type HcMessageMode,
} from './hc-inbox.ts';

export const inboxLabelKey = 'pi-herdr-agents.inbox';
export const inboxPathLabelKey = 'pi-herdr-agents.inbox-path';
export const hcMessageType = 'hc-message';
const inboxVersion = '2';
const inboxRoot = join(homedir(), '.pi', 'herdr-inbox');
const inboxPathPattern =
  /^(?:[a-zA-Z]:)?\/(?:[^/\\\0\r\n]+\/)*\.pi\/herdr-inbox\/([a-f0-9]{32})\/([a-zA-Z0-9_-]+-\d+)$/;
const addressPattern = /^(?:([a-zA-Z0-9_.-]+)\/)?([a-zA-Z0-9_-]+)$/;
const filePattern =
  /^\d+\.\d{3}-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.(json|steer|message)$/;
const scanInterval = 2_000;
const statusTimeout = 5_000;
const machineRefreshInterval = 60_000;
const maxStatusDelay = 30_000;
const staleTempAge = 10 * 60_000;

interface Mail {
  id: string;
  from: string;
  fromMachine?: string;
  mode: HcMessageMode;
  body: string;
  sentAt: number;
}

type PendingMail = Omit<Mail, 'sentAt'>;
type Boundary = TurnEndEvent | AgentBeforeSettleEvent;
type Scan = Boundary | 'idle' | 'ack' | { type: 'settled'; run: number };
export type RemoteMailboxWriter = (
  args: string[],
  json: string,
  signal?: AbortSignal,
) => Promise<void>;

const writeRemoteFile: RemoteMailboxWriter = (args, json, signal) =>
  new Promise((resolve, reject) => {
    let stdinError: Error | undefined;
    const child = execFile('hc', args, { signal, timeout: 30_000 }, (error, _stdout, stderr) => {
      const failure = error ?? stdinError;
      if (failure) reject(new Error(stderr.trim() || failure.message));
      else resolve();
    });
    child.stdin!.on('error', (error) => {
      stdinError = error;
    });
    child.stdin!.end(json);
  });

let lastTimestampMicros = 0;

function terminalInboxName({ created_ms }: Terminal, localAddress: string) {
  if (created_ms === undefined || !Number.isSafeInteger(created_ms) || created_ms < 0) return;
  return `${localAddress}-${created_ms}`;
}

function labelPath(dir: string) {
  return dir.split(sep).join('/');
}

export async function sendWithMailbox(
  hc: HcClient,
  target: string,
  from: string,
  message: string,
  {
    fromMachine,
    root = inboxRoot,
    signal,
    writeRemote = writeRemoteFile,
  }: {
    fromMachine?: string;
    root?: string;
    signal?: AbortSignal;
    writeRemote?: RemoteMailboxWriter;
  } = {},
) {
  const terminal = await hc.get(target);
  const [address, machine, localAddress] = addressPattern.exec(target) ?? [];
  if (address !== target || !localAddress || terminal.address !== target) {
    throw new Error(`Herdr returned a mismatched terminal for ${target}.`);
  }
  if (terminal.state !== 'live' || terminal.status?.app !== 'pi') {
    throw new Error(`${target} is not running Pi. Check its terminal before retrying.`);
  }
  const path = terminal.labels?.[inboxPathLabelKey];
  if (terminal.labels?.[inboxLabelKey] !== inboxVersion || !path) {
    throw new Error(
      `${target} must upgrade pi-herdr-agents and publish its mailbox before it can receive messages.`,
    );
  }
  const [matched, coreId, inboxName] = inboxPathPattern.exec(path) ?? [];
  if (
    matched !== path ||
    !coreId ||
    !inboxName ||
    inboxName !== terminalInboxName(terminal, localAddress) ||
    path.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(
      `${target} reports an invalid or mismatched inbox path. Reload a compatible pi-herdr-agents recipient to publish an absolute path.`,
    );
  }
  const expectedCoreId = machine ? await hc.machineCoreId(machine) : await hc.coreId();
  if (!expectedCoreId) throw new Error(`Herdr Core did not list machine ${machine} for ${target}.`);
  if (coreId !== expectedCoreId) {
    throw new Error(`${target} reports an inbox path with a mismatched Herdr Core ID.`);
  }
  const localDir = join(root, coreId, inboxName);
  if (!machine && path !== labelPath(localDir)) {
    throw new Error(
      `${target} reports an inbox path outside its expected local mailbox directory.`,
    );
  }

  signal?.throwIfAborted();
  lastTimestampMicros = Math.max(
    Math.round((performance.timeOrigin + performance.now()) * 1_000),
    lastTimestampMicros + 1,
  );
  const id = randomUUID();
  const sentAt = lastTimestampMicros / 1_000;
  const json = JSON.stringify({
    id,
    from,
    fromMachine: machine && isMachineName(fromMachine) ? fromMachine : undefined,
    mode: terminal.parent === from ? 'steer' : 'followUp',
    body: `${messagePrefix} ${from}:\n\n${message}`,
    sentAt,
  } satisfies Mail);
  const name = `${sentAt.toFixed(3)}-${id}`;
  try {
    if (machine) {
      await writeRemote(['file', 'write', '--on', machine, `${path}/${name}.json`], json, signal);
    } else {
      const temporary = join(localDir, `${name}.tmp`);
      try {
        await writeFile(temporary, json, { flag: 'wx', mode: 0o600 });
        await rename(temporary, join(localDir, `${name}.json`));
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    }
  } catch (error) {
    throw new Error(
      `Could not queue a message for ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { target, queued: true, id } as const;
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

async function pruneTemporaryFiles(dir: string) {
  const cutoff = Date.now() - staleTempAge;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/(?:\.tmp$|^\..+\.hc$)/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true });
  }
}

function formatReport({ from, body }: PendingMail) {
  const escaped = body.replace(/<\/?hc(?=[\s>])/g, (tag) => `&lt;${tag.slice(1)}`);
  return `<hc from="${from}">\n${escaped}\n</hc>`;
}

async function readMail(
  file: string,
  id: string,
  format: string,
): Promise<PendingMail | undefined> {
  const body = await readFile(file, 'utf8');
  if (format !== 'json') {
    // Files already queued by v0.10.0 still have stable IDs in their names.
    const from = hcSender(body);
    if (from && addressPattern.test(from)) {
      return { id, from, mode: format === 'steer' ? 'steer' : 'followUp', body };
    }
    return;
  }
  let mail: Mail | null;
  try {
    mail = JSON.parse(body);
  } catch {
    return;
  }
  if (
    mail?.id === id &&
    typeof mail.from === 'string' &&
    addressPattern.test(mail.from) &&
    (mail.mode === 'steer' || mail.mode === 'followUp') &&
    typeof mail.body === 'string' &&
    Number.isFinite(mail.sentAt)
  ) {
    return { ...mail, fromMachine: isMachineName(mail.fromMachine) ? mail.fromMachine : undefined };
  }
}

function messageIds(details: unknown): string[] {
  if (!details || typeof details !== 'object') return [];
  if ('hcMessageId' in details && typeof details.hcMessageId === 'string')
    return [details.hcMessageId];
  if ('hcMessageIds' in details && Array.isArray(details.hcMessageIds)) {
    return details.hcMessageIds.filter((id): id is string => typeof id === 'string');
  }
  return [];
}

/** Receive queued messages in the Pi that owns the terminal, across session replacements. */
export function registerHcMailbox(
  pi: Pick<ExtensionAPI, 'exec' | 'on' | 'sendMessage' | 'registerMessageRenderer'>,
  address: string,
  base = inboxRoot,
  watchInbox: typeof watch | null = watch,
) {
  pi.registerMessageRenderer(hcMessageType, renderHcMessage);
  const hc = new HcClient(pi.exec.bind(pi));
  let prompts = 0;
  let idlePaused = false;
  let run = 0;
  let mailbox:
    | {
        scan: (reason: Scan) => Promise<BoundaryResult | undefined>;
        refreshWidget: () => void;
        wake: (resetBackoff?: boolean) => void;
        close: (quit: boolean) => Promise<void>;
      }
    | undefined;

  pi.on('session_start', async (_event, ctx) => {
    if (!ctx.hasUI) return;
    // A replacement session starts unpaused while keeping pending mailbox files.
    idlePaused = false;
    run = 0;
    const coreId = await hc.coreId();
    const terminal = await hc.get(address);
    const inboxName = terminalInboxName(terminal, address);
    if (!/^[a-zA-Z0-9_-]+$/.test(address) || terminal.address !== address || !inboxName) return;
    const root = join(base, coreId);
    const dir = join(root, inboxName);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    let closed = false;
    let tail: Promise<BoundaryResult | undefined> = Promise.resolve(undefined);
    let wakeScheduled = false;
    let reportedScanError = false;
    let statusDelay = scanInterval;
    let checkStatusAfter = 0;
    let lastStatusBlocked = false;
    const inFlight = new Map<string, number>();
    let machineNames = new Map<string, string>();
    let refreshMachinesAfter = 0;

    const refreshMachineNames = async (batch: PendingMail[]) => {
      const now = Date.now();
      if (
        now < refreshMachinesAfter ||
        !batch.some(({ from }) => {
          const id = globalSenderPattern.exec(from)?.[1];
          return id && !machineNames.has(id.toLowerCase());
        })
      )
        return;
      refreshMachinesAfter = now + machineRefreshInterval;
      try {
        const machines = await hc.machines(statusTimeout);
        machineNames = new Map(
          machines
            .filter(({ name }) => isMachineName(name))
            .map(({ id, name }) => [id.toLowerCase(), name]),
        );
      } catch {
        // A name is optional. Keep cached names and fall back for unknown senders.
      }
    };
    const senderDetails = ({ from, fromMachine, mode }: PendingMail) => {
      const remote = globalSenderPattern.exec(from);
      if (!remote) return { from, mode };
      const id = remote[1]!;
      const machineName = machineNames.get(id.toLowerCase()) ?? fromMachine ?? id.slice(0, 8);
      return { from, mode, fromLabel: `${machineName}/${remote[2]}` };
    };

    let pendingCount = 0;
    let shownState: 'paused' | 'blocked' | 'pending' | undefined;
    let requestWidgetRender: (() => void) | undefined;
    const widgetState = () => {
      if (idlePaused) return 'paused';
      if (prompts || (lastStatusBlocked && Date.now() < checkStatusAfter)) return 'blocked';
      return 'pending';
    };
    const updateWidget = (count = pendingCount) => {
      const state = widgetState();
      if (count === pendingCount && state === shownState) return;
      const wasShown = pendingCount > 0;
      pendingCount = count;
      shownState = state;
      if (!count) {
        if (wasShown) ctx.ui.setWidget('hc-inbox', undefined);
        requestWidgetRender = undefined;
      } else if (!wasShown) {
        ctx.ui.setWidget(
          'hc-inbox',
          (tui, theme) => {
            requestWidgetRender = () => tui.requestRender();
            return {
              render(width) {
                const state = widgetState();
                const title = theme.fg('dim', 'Herdr Inbox');
                const count = theme.fg('accent', `(${pendingCount})`);
                const status = theme.fg(state === 'pending' ? 'dim' : 'warning', state);
                return [truncateToWidth(`${title} ${count} | ${status}`, width)];
              },
              invalidate() {},
            };
          },
          { placement: 'aboveEditor' },
        );
      } else {
        requestWidgetRender?.();
      }
    };

    const reconcile = async () => {
      const entries = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && filePattern.test(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (!entries.length) return [];
      const committed = new Set<string>();
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== 'custom_message' || entry.customType !== hcMessageType) continue;
        for (const id of messageIds(entry.details)) {
          committed.add(id);
          inFlight.delete(id);
        }
      }
      return (
        await Promise.all(
          entries.map(async (name) => {
            const [, id, format] = filePattern.exec(name)!;
            const file = join(dir, name);
            if (committed.has(id!)) {
              await rm(file, { force: true });
              return;
            }
            return readMail(file, id!, format!);
          }),
        )
      ).filter((mail) => mail !== undefined);
    };

    const resetBackoff = () => {
      statusDelay = scanInterval;
      checkStatusAfter = 0;
    };
    const scan = (reason: Scan) => {
      // Serialize scans and boundary decisions so only one of them can claim a message.
      tail = tail
        .then(async (): Promise<BoundaryResult | undefined> => {
          if (closed) return;
          const pending = await reconcile();
          if (closed) return;
          updateWidget(pending.length);
          const event = typeof reason === 'object' ? reason : undefined;
          if (event?.type === 'settled') {
            for (const [id, handoffRun] of inFlight) {
              if (handoffRun <= event.run) inFlight.delete(id);
            }
          }
          if (!pending.length || reason === 'ack') return;
          const boundary = event?.type === 'settled' ? undefined : event;
          const eligible = () =>
            !closed &&
            !prompts &&
            !ctx.hasPendingMessages() &&
            (boundary
              ? boundary.outcome === 'completed' &&
                !ctx.signal?.aborted &&
                boundary.context.pendingMessages.every(
                  (message) => message.role === 'custom' && message.customType === hcMessageType,
                )
              : !idlePaused && ctx.isIdle() && !inFlight.size);
          if (!eligible() || Date.now() < checkStatusAfter) return;
          const available = (mode: Mail['mode']) => {
            const messages = pending.filter((mail) => mail.mode === mode);
            // An earlier idle handoff may still be in Pi's internal queue.
            return messages.some((mail) => inFlight.has(mail.id)) ? [] : messages;
          };
          const steers = available('steer');
          const followUps = boundary?.type === 'turn_end' ? [] : available('followUp');
          const batch = boundary ? [...steers, ...followUps] : steers.length ? steers : followUps;
          if (!batch.length) return;
          await refreshMachineNames(batch);
          if (!eligible()) return;
          const current = await hc.get(address, statusTimeout).catch((error: unknown) => {
            if (!(error instanceof HcTimeoutError)) throw error;
            return undefined;
          });
          if (closed) return;
          lastStatusBlocked = !current || current.status?.state === 'blocked';
          if (
            !current ||
            current.address !== address ||
            current.created_ms !== terminal.created_ms ||
            current.state !== 'live' ||
            current.status?.app !== 'pi' ||
            current.status.state === 'blocked'
          ) {
            checkStatusAfter = Date.now() + statusDelay;
            statusDelay = Math.min(statusDelay * 2, maxStatusDelay);
            updateWidget();
            return;
          }
          resetBackoff();
          updateWidget();
          if (!eligible()) return;
          // An idle handoff belongs to the next run even if Pi defers it during settlement.
          const handoffRun = boundary ? run : run + 1;
          for (const mail of batch) inFlight.set(mail.id, handoffRun);
          if (boundary) {
            // The entry is committed after all boundary handlers return. Use the next scan if
            // another extension is still handling the boundary when this check runs.
            setImmediate(() => void scan('ack')).unref();
            return {
              entries: [
                ...boundary.entries,
                ...batch.map((mail) => ({
                  type: 'custom_message' as const,
                  customType: hcMessageType,
                  content: formatReport(mail),
                  display: true,
                  details: { hcMessageId: mail.id, ...senderDetails(mail) },
                })),
              ],
              continue: true,
            };
          }
          pi.sendMessage(
            {
              customType: hcMessageType,
              content: batch.map(formatReport).join('\n\n'),
              display: true,
              details: {
                hcMessageIds: batch.map((mail) => mail.id),
                hcMessages: batch.map((mail) => ({ id: mail.id, ...senderDetails(mail) })),
              },
            },
            { triggerTurn: true, deliverAs: batch[0]!.mode },
          );
        })
        .then((result) => {
          reportedScanError = false;
          return result;
        })
        .catch((error: unknown) => {
          if (closed || reportedScanError) return;
          reportedScanError = true;
          ctx.ui.notify(
            `Could not process the HC inbox: ${error instanceof Error ? error.message : String(error)}`,
            'warning',
          );
          return undefined;
        });
      return tail;
    };
    const wake = (reset = false) => {
      if (closed) return;
      if (reset) resetBackoff();
      updateWidget();
      if (wakeScheduled) return;
      wakeScheduled = true;
      void scan('idle').finally(() => {
        wakeScheduled = false;
      });
    };

    await scan('ack');
    await Promise.all([pruneClosedInboxes(hc, root, dir, address), pruneTemporaryFiles(dir)]).catch(
      (error: unknown) => {
        ctx.ui.notify(
          `Could not clean up HC inboxes: ${error instanceof Error ? error.message : String(error)}`,
          'warning',
        );
      },
    );
    await hc.command('label', [
      '--',
      address,
      `${inboxLabelKey}=${inboxVersion}`,
      `${inboxPathLabelKey}=${labelPath(dir)}`,
    ]);

    // Periodic scans also cover native Pi dialogs and missed file notifications.
    let watcher: FSWatcher | undefined;
    try {
      watcher = watchInbox?.(dir, { persistent: false }, (_event, file) => {
        if (!file || filePattern.test(file)) wake();
      });
      watcher?.on('error', () => watcher?.close());
    } catch {
      // The periodic scan also works on file systems without a watcher.
    }
    const timer = setInterval(wake, scanInterval).unref();
    mailbox = {
      scan,
      refreshWidget: updateWidget,
      wake,
      async close(quit) {
        closed = true;
        clearInterval(timer);
        watcher?.close();
        updateWidget(0);
        if (quit) {
          try {
            await hc.command('label', [
              '--',
              address,
              `${inboxLabelKey}=`,
              `${inboxPathLabelKey}=`,
            ]);
          } finally {
            await tail;
            await rm(dir, { recursive: true, force: true });
          }
        } else {
          await tail;
          await reconcile();
        }
      },
    };
    wake();
  });

  pi.on('ui_prompt_start', () => {
    prompts++;
    mailbox?.refreshWidget();
  });
  pi.on('ui_prompt_end', () => {
    prompts = Math.max(0, prompts - 1);
    mailbox?.wake(true);
  });
  pi.on('agent_start', () => {
    run++;
  });
  pi.on('turn_start', async () => {
    await mailbox?.scan('ack');
  });
  pi.on('turn_end', (event) => mailbox?.scan(event));
  pi.on('agent_before_settle', (event) => mailbox?.scan(event));
  pi.on('agent_settled', async ({ aborted }) => {
    if (aborted) {
      idlePaused = true;
      mailbox?.refreshWidget();
    }
    await mailbox?.scan({ type: 'settled', run });
  });
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'user') return;
    idlePaused = false;
    mailbox?.wake();
  });
  pi.on('session_shutdown', async ({ reason }) => {
    const previous = mailbox;
    mailbox = undefined;
    prompts = 0;
    await previous?.close(reason === 'quit');
  });
}

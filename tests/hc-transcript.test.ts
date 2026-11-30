import { expect, test } from 'bun:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  HcClient,
  sessionFileLabelKey,
  sessionLabelKey,
  type Terminal,
} from '../extensions/hc-client.ts';
import { readTranscript } from '../extensions/hc-transcript.ts';

const terminal: Terminal = {
  address: 't9',
  state: 'live',
  labels: {
    [sessionLabelKey]: 's1',
    [sessionFileLabelKey]: 'C:/Users/u/.omp/agent/sessions/--x--/s1.jsonl',
  },
} as Terminal;

const entries = [
  { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'First' } },
  {
    type: 'message',
    id: 'b',
    parentId: 'a',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
  },
].map((entry) => JSON.stringify(entry));

function fake(lines: string[]) {
  const reads: string[] = [];
  const exec: ExtensionAPI['exec'] = async (_command, args) => {
    const offset = Number(args[args.indexOf('--offset') + 1]);
    const limit = Number(args[args.indexOf('--limit') + 1]);
    reads.push(`--offset ${offset} --limit ${limit}`);
    // A window that never reaches the file start must fail the test, not hang it.
    if (reads.length > 20) throw new Error('runaway reads');
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const data = { text: slice.join('\n') + '\n', first: offset, last: offset + slice.length - 1 };
    return {
      stdout: JSON.stringify({ ...data, lines: lines.length }),
      stderr: '',
      code: 0,
      killed: false,
      truncated: false,
    };
  };
  return { client: new HcClient(exec), reads };
}

const session = (id: string) => JSON.stringify({ type: 'session', id });
const title = '{"type":"title","v":1,"title":"t","pad":"   "}';

test('a Pi session file reads one header line and returns its messages', async () => {
  const { client, reads } = fake([session('s1'), ...entries]);
  const result = await readTranscript(client, terminal, 10);
  expect(result.messages.map(({ role, text }) => [role, text])).toEqual([
    ['user', 'First'],
    ['assistant', 'Answer'],
  ]);
  expect(reads.filter((read) => read.endsWith('--limit 1'))).toEqual(['--offset 1 --limit 1']);
});

test('an omp session file with a title slot reads its header from line 2', async () => {
  const { client, reads } = fake([title, session('s1'), ...entries]);
  const result = await readTranscript(client, terminal, 10);
  expect(result.messages.map(({ role, text }) => [role, text])).toEqual([
    ['user', 'First'],
    ['assistant', 'Answer'],
  ]);
  expect(reads[0]).toBe('--offset 1 --limit 1');
  expect(reads[1]).toBe('--offset 2 --limit 1');
});

test('an omp session file with another session id is rejected', async () => {
  const { client } = fake([title, session('s2'), ...entries]);
  await expect(readTranscript(client, terminal, 10)).rejects.toThrow('does not hold its session');
});

const user = (id: string, parentId: string | null, content: unknown) =>
  JSON.stringify({ type: 'message', id, parentId, message: { role: 'user', content } });
const chain = (count: number) =>
  Array.from({ length: count }, (_, i) => user(`m${i + 1}`, i ? `m${i}` : null, `msg${i + 1}`));
const withFile = (file?: string, session?: string): Terminal =>
  ({
    address: 't9',
    state: 'live',
    labels: {
      ...(session && { [sessionLabelKey]: session }),
      ...(file && { [sessionFileLabelKey]: file }),
    },
  }) as Terminal;
const texts = (result: { messages: { text: string }[] }) => result.messages.map(({ text }) => text);
const offsets = (reads: string[]) => reads.map((read) => Number(/--offset (\d+)/.exec(read)![1]));

test('a header line that is not a session is rejected even with the right id', async () => {
  const { client } = fake([JSON.stringify({ type: 'message', id: 's1' }), ...entries]);
  await expect(readTranscript(client, terminal, 10)).rejects.toThrow('does not hold its session');
});

test('an omp file past the first window grows the window without rereading its header lines', async () => {
  const { client, reads } = fake([title, session('s1'), ...chain(150)]);
  const result = await readTranscript(client, terminal, 200);
  expect(result.messages).toHaveLength(150);
  expect(texts(result)[0]).toBe('msg1');
  expect(texts(result)[149]).toBe('msg150');
  expect(Math.min(...offsets(reads.slice(2)))).toBe(3);
});

test('a Pi file past the first window grows by four and reaches the oldest message', async () => {
  const { client, reads } = fake([session('s1'), ...chain(450)]);
  const result = await readTranscript(client, terminal, 1000);
  expect(result.messages).toHaveLength(450);
  expect(texts(result)[0]).toBe('msg1');
  // header, then windows of 100 and 400 lines, then the rest down to line 2
  expect(reads).toEqual([
    '--offset 1 --limit 1',
    '--offset 352 --limit 100',
    '--offset 52 --limit 300',
    '--offset 2 --limit 50',
  ]);
});

test('an omp file whose parent chain breaks still returns what it found', async () => {
  const { client, reads } = fake([title, session('s1'), user('a', 'ghost', 'Orphan')]);
  const result = await readTranscript(client, terminal, 10);
  expect(texts(result)).toEqual(['Orphan']);
  expect(reads).toEqual(['--offset 1 --limit 1', '--offset 2 --limit 1', '--offset 3 --limit 1']);
});

test('a root entry with a null parent ends the walk without reading further back', async () => {
  const older = Array.from({ length: 50 }, (_, i) => user(`j${i}`, i ? `j${i - 1}` : null, 'old'));
  const branch = Array.from({ length: 92 }, (_, i) =>
    user(`b${i}`, i ? `b${i - 1}` : null, `new${i}`),
  );
  const { client, reads } = fake([session('s1'), ...older, ...branch]);
  const result = await readTranscript(client, terminal, 1000);
  expect(texts(result)[0]).toBe('new0');
  expect(result.messages).toHaveLength(92);
  expect(reads).toHaveLength(2);
});

test.each([
  'C:/x/s1.jsonl.evil',
  '/a/s1.jsonl/x',
  'relative/s1.jsonl',
  'C:/x/s1.json',
  '/a/s1.jsonl\n/b',
])('the path %j is not read', async (file) => {
  const { client, reads } = fake([session('s1'), ...entries]);
  await expect(readTranscript(client, withFile(file, 's1'), 10)).rejects.toThrow(
    'not a Pi or omp session file',
  );
  expect(reads).toEqual([]);
});

test.each(['C:\\Users\\u\\s1.jsonl', '/home/u/s1.jsonl'])('the path %j is read', async (file) => {
  const { client } = fake([session('s1'), ...entries]);
  expect(texts(await readTranscript(client, withFile(file, 's1'), 10))).toEqual([
    'First',
    'Answer',
  ]);
});

test.each([
  ['a session without a file', withFile(undefined, 's1')],
  ['a file without a session', withFile('/a/s1.jsonl')],
  ['neither label', withFile()],
])('%s reports no session file', async (_name, target) => {
  const { client, reads } = fake([session('s1'), ...entries]);
  await expect(readTranscript(client, target, 10)).rejects.toThrow(
    'does not report a session file',
  );
  expect(reads).toEqual([]);
});

test('a one-line range and a header-only file both return', async () => {
  const one = fake([session('s1'), user('a', null, 'Only')]);
  expect(texts(await readTranscript(one.client, terminal, 10))).toEqual(['Only']);
  const none = fake([session('s1')]);
  expect((await readTranscript(none.client, terminal, 10)).messages).toEqual([]);
});

test('limit keeps only the newest messages', async () => {
  const { client } = fake([session('s1'), ...entries]);
  expect(texts(await readTranscript(client, terminal, 1))).toEqual(['Answer']);
});

test('a message of 4000 characters is whole and one of 4001 is cut and flagged', async () => {
  const { client } = fake([
    session('s1'),
    user('a', null, 'x'.repeat(4000)),
    user('b', 'a', 'y'.repeat(4001)),
  ]);
  const [whole, cut] = (await readTranscript(client, terminal, 10)).messages;
  expect(whole).toMatchObject({ text: 'x'.repeat(4000) });
  expect(whole).not.toHaveProperty('truncated');
  expect(cut).toMatchObject({ text: 'y'.repeat(4000), truncated: true });
});

// A peer controls the file, so a cyclic parent chain must end. The walk never yields, so a
// regression would hang the runner: it runs in a child process that is killed after 5 s.
test.each([
  ['an entry that is its own parent', [user('c', 'c', 5)]],
  ["two entries that are each other's parent", [user('a', 'b', 'A'), user('b', 'a', 'B')]],
])(
  '%s ends the walk',
  async (_name, lines) => {
    const url = (file: string) => new URL(`../extensions/${file}`, import.meta.url).href;
    const script = `
    import { HcClient } from ${JSON.stringify(url('hc-client.ts'))};
    import { readTranscript } from ${JSON.stringify(url('hc-transcript.ts'))};
    const lines = ${JSON.stringify([session('s1'), ...lines])};
    const exec = async (_c, args) => {
      const first = Number(args[args.indexOf('--offset') + 1]);
      const slice = lines.slice(first - 1, first - 1 + Number(args[args.indexOf('--limit') + 1]));
      const data = { text: slice.join('\\n') + '\\n', first, last: first + slice.length - 1, lines: lines.length };
      return { stdout: JSON.stringify(data), stderr: '', code: 0, killed: false, truncated: false };
    };
    const t = { address: 't9', state: 'live', labels: { ${JSON.stringify(sessionLabelKey)}: 's1', ${JSON.stringify(sessionFileLabelKey)}: '/a/s1.jsonl' } };
    console.log(JSON.stringify((await readTranscript(new HcClient(exec), t, 1000)).messages.length));
  `;
    const child = Bun.spawn([process.execPath, '-e', script], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5000,
    });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(Number(out)).toBeLessThanOrEqual(2);
  },
  10_000,
);

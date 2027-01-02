import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {beforeEach, describe, it, mock} from 'node:test';

import {errors} from 'appium/driver.js';

import {mockModule} from '../helpers/mock.js';

interface FakeProcess {
  proc: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  sent: Record<string, unknown>[];
  killCalls: number;
  reply: (payload: Record<string, unknown>) => void;
  replyRaw: (line: string) => void;
  waitForSent: (count: number) => Promise<Record<string, unknown>>;
  emitSpawn: () => void;
  emitExit: () => void;
  emitError: (err: Error) => void;
  setWriteError: (err: Error, sync?: boolean) => void;
}

let spawnImpl: () => ChildProcess = () => {
  throw new Error('spawnImpl not set');
};

mockModule('node:child_process', {
  ...(await import('node:child_process')),
  spawn: mock.fn(() => spawnImpl()),
});

const {deleteIESession, getIESession, IESession, registerIESession} = await import('../../lib/ie/session.js');

function createFakeProcess(): FakeProcess {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  const waiters: Array<{count: number; resolve: (msg: Record<string, unknown>) => void}> = [];
  let killCalls = 0;

  let buf = '';
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        sent.push(JSON.parse(line));
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (sent.length >= waiters[i].count) {
            const waiter = waiters.splice(i, 1)[0];
            waiter.resolve(sent[waiter.count - 1]);
          }
        }
      }
      nl = buf.indexOf('\n');
    }
  });

  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.killed = false;
  emitter.exitCode = null;
  emitter.kill = () => {
    killCalls++;
    emitter.killed = true;
    return true;
  };

  return {
    proc: emitter as unknown as ChildProcess,
    stdin,
    stdout,
    sent,
    get killCalls() {
      return killCalls;
    },
    reply: (payload) => stdout.write(`${JSON.stringify(payload)}\n`),
    replyRaw: (line) => stdout.write(`${line}\n`),
    waitForSent: (count) =>
      sent.length >= count
        ? Promise.resolve(sent[count - 1])
        : new Promise((resolve) => {
            waiters.push({count, resolve});
          }),
    emitSpawn: () => queueMicrotask(() => emitter.emit('spawn')),
    emitExit: () => {
      emitter.exitCode = 0;
      emitter.emit('exit', 0, null);
    },
    emitError: (err) => emitter.emit('error', err),
    setWriteError: (err, sync = false) => {
      stdin.write = ((_chunk: unknown, cb?: (e?: Error | null) => void) => {
        if (sync) {
          throw err;
        }
        cb?.(err);
        return false;
      }) as typeof stdin.write;
    },
  };
}

function setupFakeSession(onExit?: (reason: string) => void) {
  const fake = createFakeProcess();
  spawnImpl = () => {
    fake.emitSpawn();
    return fake.proc;
  };
  return {fake, session: new IESession(12345, onExit)};
}

describe('IESession', () => {
  beforeEach(() => {
    spawnImpl = () => {
      throw new Error('spawnImpl not set');
    };
  });

  it('dispatches find and element RPC calls and ignores malformed output', async () => {
    const {fake, session} = setupFakeSession();
    await session.start();
    try {
      const pFind = session.findElement('id', 'a:b.c');
      const req1 = await fake.waitForSent(1);
      assert.deepEqual(req1, {seq: 1, cmd: 'findElementById', hwnd: 12345, value: 'a:b.c'});
      fake.replyRaw('{not json');
      fake.reply({seq: 999, ok: true});
      fake.reply({seq: 1, ok: true, elementId: 'el-1'});
      assert.deepEqual(await pFind, {'element-6066-11e4-a52e-4f735466cecf': 'el-1'});

      const pMulti = session.findElements('xpath', '//div');
      const req2 = await fake.waitForSent(2);
      assert.equal(req2.cmd, 'findElementsByXpath');
      fake.reply({seq: 2, ok: true, elementIds: ['a', 'b']});
      assert.deepEqual(await pMulti, [
        {'element-6066-11e4-a52e-4f735466cecf': 'a'},
        {'element-6066-11e4-a52e-4f735466cecf': 'b'},
      ]);

      const pClick = session.click('el-1');
      await fake.waitForSent(3);
      fake.reply({seq: 3, ok: false, error: 'boom'});
      await assert.rejects(pClick, /boom/);
    } finally {
      session.dispose();
    }
  });

  it('handles document, script, and frame RPC commands', async () => {
    const {fake, session} = setupFakeSession();
    await session.start();
    try {
      const pAttr = session.getAttribute('el-1', 'href');
      await fake.waitForSent(1);
      fake.reply({seq: 1, ok: true, value: null});
      assert.equal(await pAttr, null);

      const pExec = session.execute('return arguments[0]', [42]);
      const req2 = await fake.waitForSent(2);
      assert.equal(req2.args, '[42]');
      fake.reply({seq: 2, ok: true, result: 42});
      assert.equal(await pExec, 42);

      const pFrame = session.switchToFrame(0);
      const req3 = await fake.waitForSent(3);
      assert.equal(req3.cmd, 'switchToFrame');
      assert.equal(req3.value, '0');
      fake.reply({seq: 3, ok: true});
      await pFrame;

      const pTitle = session.getTitle();
      await fake.waitForSent(4);
      fake.reply({seq: 4, ok: true, title: 'Demo'});
      assert.equal(await pTitle, 'Demo');
    } finally {
      session.dispose();
    }
  });

  it('escapes special characters for multi id lookup via CSS attribute selector', async () => {
    const {fake, session} = setupFakeSession();
    await session.start();
    try {
      const p = session.findElements('id', 'a:b.c "d"\\e\n\r\f\0');
      const req = await fake.waitForSent(1);
      assert.equal(req.cmd, 'findElementsCssAll');
      assert.equal(req.value, '[id="a:b.c \\"d\\"\\\\e\\a \\d \\c \\fffd "]');
      fake.reply({seq: 1, ok: true, elementIds: []});
      assert.deepEqual(await p, []);
    } finally {
      session.dispose();
    }
  });

  it('rejects unsupported strategy and sends before start', async () => {
    const {session} = setupFakeSession();
    await assert.rejects(() => session.getTitle(), Error);
    await session.start();
    try {
      await assert.rejects(() => session.findElement('accessibility id', 'btn'), errors.InvalidArgumentError);
    } finally {
      session.dispose();
    }
  });

  it('handles sync and async stdin write errors without leaking pending requests', async () => {
    const {fake, session} = setupFakeSession();
    await session.start();
    try {
      fake.setWriteError(new Error('write boom'), true);
      await assert.rejects(() => session.getTitle(), /write boom/);

      fake.setWriteError(new Error('async boom'), false);
      await assert.rejects(() => session.getUrl(), /async boom/);
    } finally {
      session.dispose();
    }
  });

  it('fires onExit only once for error+exit and ignores dispose after exit', async () => {
    const reasons: string[] = [];
    const {fake, session} = setupFakeSession((reason) => reasons.push(reason));
    await session.start();

    const pending = session.getTitle();
    await fake.waitForSent(1);

    fake.emitError(new Error('pipe broken'));
    fake.emitExit();
    session.dispose();

    await assert.rejects(pending, /pipe broken/);
    assert.equal(reasons.length, 1);
    await assert.rejects(() => session.getUrl(), Error);
  });

  it('rejects pending requests on dispose without calling onExit and makes dispose idempotent', async () => {
    const reasons: string[] = [];
    const {fake, session} = setupFakeSession((reason) => reasons.push(reason));
    await session.start();

    const pending = session.getTitle();
    await fake.waitForSent(1);

    session.dispose();
    session.dispose();

    await assert.rejects(pending, Error);
    assert.equal(fake.killCalls, 1);
    assert.equal(reasons.length, 0);
  });

  it('kills process and stays exited if dispose runs while waiting for spawn', async () => {
    const fake = createFakeProcess();
    spawnImpl = () => fake.proc;
    const session = new IESession(1);

    const startPromise = session.start();
    session.dispose();
    (fake.proc as unknown as EventEmitter).emit('spawn');
    await startPromise;

    assert.equal(fake.killCalls, 2);
    await assert.rejects(() => session.getTitle(), Error);
  });

  it('wraps asynchronous spawn error as UnknownError and clears state', async () => {
    const fake = createFakeProcess();
    spawnImpl = () => {
      queueMicrotask(() => (fake.proc as unknown as EventEmitter).emit('error', new Error('ENOENT')));
      return fake.proc;
    };
    const session = new IESession(1);
    await assert.rejects(() => session.start(), errors.UnknownError);
    await assert.rejects(() => session.getTitle(), Error);
  });

  it('rejects send when process was killed, exited, or stdin destroyed', async () => {
    const {fake, session} = setupFakeSession();
    await session.start();
    fake.stdin.destroy();
    await assert.rejects(() => session.getTitle(), Error);
    session.dispose();
  });

  it('disposes replaced sessions in registerIESession without self-disposing the same instance', async () => {
    const first = setupFakeSession();
    await first.session.start();
    const second = setupFakeSession();
    await second.session.start();

    try {
      registerIESession('sid-test', first.session);
      registerIESession('sid-test', first.session);
      assert.equal(first.fake.killCalls, 0);
      assert.equal(getIESession('sid-test'), first.session);

      registerIESession('sid-test', second.session);
      assert.equal(first.fake.killCalls, 1);
      assert.equal(getIESession('sid-test'), second.session);

      deleteIESession('sid-test');
      assert.equal(second.fake.killCalls, 1);
      assert.throws(() => getIESession('sid-test'), Error);
    } finally {
      first.session.dispose();
      second.session.dispose();
      try {
        deleteIESession('sid-test');
      } catch {
        // already removed
      }
    }
  });
});

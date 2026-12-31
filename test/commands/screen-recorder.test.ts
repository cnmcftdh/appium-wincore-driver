/**
 * Unit tests for ScreenRecorder FFmpeg arguments and process lifecycle.
 */
import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {existsSync, mkdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it, mock} from 'node:test';

import {mockModule} from '../helpers/mock.js';

interface FakeChildProcess extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    write: ReturnType<typeof mock.fn>;
    end: ReturnType<typeof mock.fn>;
  };
  kill: ReturnType<typeof mock.fn>;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function createFakeProcess(): FakeChildProcess {
  const proc = new EventEmitter() as FakeChildProcess;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    write: mock.fn(() => true),
    end: mock.fn(() => {
      proc.stdin.writableEnded = true;
    }),
  });
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = mock.fn((_signal?: NodeJS.Signals | number) => {
    proc.killed = true;
    return true;
  });
  return proc;
}

let spawnImpl: (file: string, args: string[], opts?: childProcess.SpawnOptions) => FakeChildProcess = () =>
  createFakeProcess();

mockModule('node:child_process', {
  ...childProcess,
  spawn: (file: string, args: string[], opts?: childProcess.SpawnOptions) => spawnImpl(file, args, opts),
});

const {ScreenRecorder} = await import('../../lib/commands/screen-recorder.js');

function createHost() {
  return {
    log: {info: mock.fn(), debug: mock.fn(), warn: mock.fn(), error: mock.fn()},
    caps: {ffmpegExecutablePath: process.execPath},
  } as any;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'wincore-recorder-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

describe('ScreenRecorder', () => {
  it('merges custom videoFilter with even-dimensions pad into a single -vf option', async () => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'filtered.mp4');
      let capturedArgs: string[] = [];
      spawnImpl = (_file, args) => {
        capturedArgs = args;
        const proc = createFakeProcess();
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost(), {videoFilter: 'scale=1280:-2'});
      await recorder.start();

      assert.equal(capturedArgs.includes('-filter:v'), false);
      const vfIndex = capturedArgs.indexOf('-vf');
      assert.ok(vfIndex !== -1, 'Expected -vf argument to be present');
      assert.equal(capturedArgs[vfIndex + 1], 'scale=1280:-2,pad=ceil(iw/2)*2:ceil(ih/2)*2');

      const trailingCommaRecorder = new ScreenRecorder(videoPath, createHost(), {videoFilter: 'scale=1280:-2,  '});
      await trailingCommaRecorder.start();
      assert.equal(capturedArgs[capturedArgs.indexOf('-vf') + 1], 'scale=1280:-2,pad=ceil(iw/2)*2:ceil(ih/2)*2');

      const blankFilterRecorder = new ScreenRecorder(videoPath, createHost(), {videoFilter: '   '});
      await blankFilterRecorder.start();
      assert.equal(capturedArgs[capturedArgs.indexOf('-vf') + 1], 'pad=ceil(iw/2)*2:ceil(ih/2)*2');
    });
  });

  it('rejects cleanly when spawn fails and keeps a persistent error listener after spawn', async () => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'spawn-fail.mp4');
      spawnImpl = () => {
        const proc = createFakeProcess();
        queueMicrotask(() => {
          proc.emit('error', Object.assign(new Error('ENOENT'), {code: 'ENOENT'}));
        });
        return proc;
      };

      const failingRecorder = new ScreenRecorder(videoPath, createHost());
      await assert.rejects(failingRecorder.start(), /Cannot start ffmpeg from .*ENOENT/);
      assert.equal((failingRecorder as any)._process, null);

      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const runningRecorder = new ScreenRecorder(videoPath, createHost());
      await runningRecorder.start();
      assert.ok(runningProc);
      assert.doesNotThrow(() => {
        runningProc!.emit('error', new Error('first runtime error'));
        runningProc!.emit('error', new Error('second runtime error'));
      });
    });
  });

  it('treats a process with exitCode set as not running and returns video immediately in stop()', async () => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'already-exited.mp4');
      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost());
      await recorder.start();
      assert.equal(recorder.isRunning(), true);

      runningProc!.exitCode = 0;
      assert.equal(recorder.isRunning(), false);
      assert.equal(await recorder.stop(), videoPath);
      assert.equal(runningProc!.stdin.write.mock.callCount(), 0);
    });
  });

  it('removes the exit listener, kills ffmpeg, and deletes the partial video on stop() timeout', async (t) => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'timeout.mp4');
      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost());
      await recorder.start();
      assert.ok(runningProc);
      const exitListenersBefore = runningProc!.listenerCount('exit');

      t.mock.timers.enable({apis: ['setTimeout']});
      try {
        const stopPromise = recorder.stop();
        t.mock.timers.tick(10_000);

        await assert.rejects(stopPromise, /failed to exit after 10000ms/);
      } finally {
        t.mock.timers.reset();
      }
      assert.equal(runningProc!.listenerCount('exit'), exitListenersBefore);
      assert.equal(runningProc!.kill.mock.callCount(), 1);
      assert.equal(existsSync(videoPath), false);
    });
  });

  it('cleans up timer and exit listener when stdin.write throws synchronously in stop()', async (t) => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'stdin-throw.mp4');
      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost());
      await recorder.start();
      assert.ok(runningProc);
      const exitListenersBefore = runningProc!.listenerCount('exit');
      const clearTimeoutSpy = t.mock.method(globalThis, 'clearTimeout');
      runningProc!.stdin.write.mock.mockImplementation(() => {
        throw new Error('broken pipe');
      });

      await assert.rejects(recorder.stop(), /broken pipe/);
      assert.equal(runningProc!.listenerCount('exit'), exitListenersBefore);
      assert.ok(clearTimeoutSpy.mock.callCount() >= 1);
      assert.equal(existsSync(videoPath), false);
    });
  });

  it('awaits partial video cleanup before rejecting stop() on non-zero exit', async () => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'nonzero-exit.mp4');
      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost());
      await recorder.start();
      assert.ok(runningProc);

      const stopPromise = recorder.stop();
      runningProc!.emit('exit', 1, null);
      await assert.rejects(stopPromise, /exited with error code 1/);
      assert.equal(existsSync(videoPath), false);
    });
  });

  it('rejects stop() cleanly when getVideoPath() fails after exit code 0', async () => {
    await withTempDir(async (dir) => {
      const videoPath = join(dir, 'replaced-with-dir.mp4');
      let runningProc: FakeChildProcess | undefined;
      spawnImpl = () => {
        const proc = createFakeProcess();
        runningProc = proc;
        queueMicrotask(() => {
          proc.emit('spawn');
          writeFileSync(videoPath, 'video');
        });
        return proc;
      };

      const recorder = new ScreenRecorder(videoPath, createHost());
      await recorder.start();
      unlinkSync(videoPath);
      mkdirSync(videoPath);

      const stopPromise = recorder.stop();
      runningProc!.emit('exit', 0, null);
      await assert.rejects(stopPromise, /does not point to a regular file/);
    });
  });
});

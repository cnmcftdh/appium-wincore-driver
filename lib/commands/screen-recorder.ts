import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

import {fs, net, util} from 'appium/support.js';
import {waitForCondition} from 'asyncbox';

import type {FfmpegHost} from '../utils/index.js';
import {getBundledFfmpegPath} from '../utils/index.js';

const RETRY_PAUSE = 300;
const RETRY_TIMEOUT = 5000;
const DEFAULT_TIME_LIMIT = 60 * 10; // 10 minutes
const PROCESS_SHUTDOWN_TIMEOUT = 10 * 1000;
export const DEFAULT_EXT = 'mp4';
const DEFAULT_FPS = 15;
const DEFAULT_PRESET = 'veryfast';
const EVEN_DIMENSIONS_FILTER = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';

export interface ScreenRecorderOptions {
  fps?: number;
  timeLimit?: number;
  preset?: string;
  captureCursor?: boolean;
  captureClicks?: boolean;
  audioInput?: string;
  videoFilter?: string;
}

export interface UploadOptions {
  remotePath?: string;
  user?: string;
  pass?: string;
  method?: string;
  headers?: Record<string, string>;
  fileFieldName?: string;
  formFields?: Array<[string, string]> | Record<string, string>;
}

/**
 * Returns a finished recording either as base64-encoded content, or by uploading it to a
 * remote URL.
 * @param localFile - Path to the local video file.
 * @param remotePath - Optional URL to upload the file to instead of returning it inline.
 * @param uploadOptions - HTTP options for the upload (auth, headers, method, form fields).
 * @returns Base64-encoded video content, or an empty string once the upload has completed.
 */
export async function uploadRecordedMedia(
  localFile: string,
  remotePath?: string,
  uploadOptions: Omit<UploadOptions, 'remotePath'> = {},
): Promise<string> {
  if (!remotePath) {
    return (await util.toInMemoryBase64(localFile)).toString();
  }
  const {user, pass, method, headers, fileFieldName, formFields} = uploadOptions;
  const options: Record<string, unknown> = {
    method: method ?? 'PUT',
    headers,
    fileFieldName,
    formFields,
  };
  if (user && pass) {
    options.auth = {user, pass};
  }
  await net.uploadFile(localFile, remotePath, options as Parameters<typeof net.uploadFile>[2]);
  return '';
}

export class ScreenRecorder {
  private _driver: FfmpegHost;
  private _videoPath: string;
  private _process: ChildProcessWithoutNullStreams | null = null;
  private _fps: number;
  private _audioInput?: string;
  private _captureCursor: boolean;
  private _captureClicks: boolean;
  private _preset: string;
  private _videoFilter?: string;
  private _timeLimit: number;
  private _cleanupPromise: Promise<void> | null = null;

  /**
   * @param videoPath - Local path to write the recording to.
   * @param driver - The owning driver instance, used for logging.
   * @param opts - Recording options (fps, time limit, encoder preset, cursor/click capture, etc).
   */
  constructor(videoPath: string, driver: FfmpegHost, opts: ScreenRecorderOptions = {}) {
    this._driver = driver;
    this._videoPath = videoPath;
    this._fps = opts.fps && opts.fps > 0 ? opts.fps : DEFAULT_FPS;
    this._audioInput = opts.audioInput;
    this._captureCursor = opts.captureCursor ?? false;
    this._captureClicks = opts.captureClicks ?? false;
    this._preset = opts.preset ?? DEFAULT_PRESET;
    this._videoFilter = opts.videoFilter;
    this._timeLimit = opts.timeLimit && opts.timeLimit > 0 ? opts.timeLimit : DEFAULT_TIME_LIMIT;
  }

  /**
   * @returns The path to the recorded video file, or an empty string if it doesn't exist.
   */
  async getVideoPath(): Promise<string> {
    if (!(await fs.exists(this._videoPath))) {
      return '';
    }
    const stat = await fs.stat(this._videoPath);
    if (!stat.isFile()) {
      throw new Error(`The video path '${this._videoPath}' does not point to a regular file and will not be deleted`);
    }
    return this._videoPath;
  }

  /**
   * @returns True if the ffmpeg recording process is currently running.
   */
  isRunning(): boolean {
    return (
      this._process !== null &&
      !this._process.killed &&
      this._process.exitCode === null &&
      this._process.signalCode === null
    );
  }

  private _cleanupPartialVideo(): Promise<void> {
    if (this._cleanupPromise) {
      return this._cleanupPromise;
    }
    const task = (async () => {
      try {
        const videoPath = await this.getVideoPath();
        if (videoPath) {
          await fs.rimraf(videoPath);
        }
      } catch (e) {
        this._driver.log.warn(`Failed to clean up partial screen recording: ${(e as Error).message}`);
      } finally {
        this._cleanupPromise = null;
      }
    })();
    this._cleanupPromise = task;
    return task;
  }

  async _enforceTermination(): Promise<string> {
    if (this.isRunning() && this._process) {
      this._driver.log.debug('Force-stopping the currently running video recording');
      try {
        this._process.kill('SIGKILL');
      } catch {}
    }
    this._process = null;
    await this._cleanupPartialVideo();
    return '';
  }

  /**
   * Spawns the ffmpeg process to start recording the desktop and waits for the output
   * file to appear.
   * @returns Resolves once the recording has started and the output file is confirmed to exist.
   */
  async start(): Promise<void> {
    const ffmpegPath = await getBundledFfmpegPath(this._driver);

    const customVideoFilter =
      typeof this._videoFilter === 'string' ? this._videoFilter.trim().replace(/,+\s*$/, '') : '';
    const videoFilter = customVideoFilter ? `${customVideoFilter},${EVEN_DIMENSIONS_FILTER}` : EVEN_DIMENSIONS_FILTER;

    const args: string[] = [
      '-loglevel',
      'error',
      '-t',
      String(this._timeLimit),
      '-f',
      'gdigrab',
      ...(this._captureCursor ? ['-capture_cursor', '1'] : []),
      ...(this._captureClicks ? ['-capture_mouse_clicks', '1'] : []),
      '-framerate',
      String(this._fps),
      '-i',
      'desktop',
      ...(this._audioInput ? ['-f', 'dshow', '-i', `audio=${this._audioInput}`] : []),
      '-vcodec',
      'libx264',
      '-preset',
      this._preset,
      '-tune',
      'zerolatency',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-fflags',
      'nobuffer',
      '-vf',
      videoFilter,
      this._videoPath,
    ];

    this._driver.log.debug(`Starting ffmpeg: ${util.quote([ffmpegPath, ...args])}`);

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(ffmpegPath, args, {windowsHide: true});
      // Attach immediately so an 'error' event right after 'spawn' never ends Appium
      proc.on('error', (e) => this._driver.log.warn(`ffmpeg process error: ${e.message}`));
      await once(proc, 'spawn');
    } catch (e) {
      throw new Error(`Cannot start ffmpeg from '${ffmpegPath}': ${(e as Error).message}`, {cause: e});
    }

    this._process = proc;

    proc.stdout.on('data', (data: Buffer) => {
      const out = data.toString();
      if (out.trim()) {
        this._driver.log.debug(`[ffmpeg] ${out.trim()}`);
      }
    });

    proc.stderr.on('data', (data: Buffer) => {
      const out = data.toString();
      if (out.trim()) {
        this._driver.log.debug(`[ffmpeg] ${out.trim()}`);
      }
    });

    proc.stdin.on('error', (e) => this._driver.log.debug(`ffmpeg input error: ${e.message}`));

    proc.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this._process === proc) {
        this._process = null;
      }
      if (code === 0) {
        this._driver.log.debug('Screen recording exited without errors');
      } else {
        void this._cleanupPartialVideo();
        this._driver.log.warn(`Screen recording exited with error code ${code}, signal ${signal}`);
      }
    });

    try {
      await waitForCondition(
        async () => {
          if (await this.getVideoPath()) {
            return true;
          }
          if (this._process !== proc || !this.isRunning()) {
            throw new Error('ffmpeg process died unexpectedly');
          }
          return false;
        },
        {waitMs: RETRY_TIMEOUT, intervalMs: RETRY_PAUSE},
      );
    } catch {
      await this._enforceTermination();
      throw new Error(
        `The expected screen record file '${this._videoPath}' does not exist. ` +
          'Check the server log for more details',
      );
    }

    this._driver.log.info(
      `The video recording has started. Will timeout in ${util.pluralize('second', this._timeLimit, true)}`,
    );
  }

  /**
   * Stops the recording gracefully (sending `q` to ffmpeg's stdin) and returns the
   * resulting video path, or force-kills the process if requested.
   * @param force - If true, immediately kill the ffmpeg process and delete the partial
   * video instead of stopping gracefully.
   * @returns The recorded video's path, or an empty string if force-stopped.
   */
  async stop(force = false): Promise<string> {
    if (force) {
      return await this._enforceTermination();
    }

    const proc = this._process;
    if (!proc || !this.isRunning()) {
      this._driver.log.debug('Screen recording is not running. Returning the recent result');
      if (this._cleanupPromise) {
        await this._cleanupPromise;
      }
      return await this.getVideoPath();
    }

    let code: number | null;
    let signal: NodeJS.Signals | null;
    try {
      ({code, signal} = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          proc.off('exit', onExit);
        };
        const onExit = (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
          cleanup();
          resolve({code: exitCode, signal: exitSignal});
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Screen recording has failed to exit after ${PROCESS_SHUTDOWN_TIMEOUT}ms`));
        }, PROCESS_SHUTDOWN_TIMEOUT);

        proc.once('exit', onExit);
        try {
          if (!proc.stdin.destroyed && !proc.stdin.writableEnded) {
            proc.stdin.write('q');
            proc.stdin.end();
          }
        } catch (e) {
          cleanup();
          reject(e);
        }
      }));
    } catch (err) {
      await this._enforceTermination();
      throw err;
    }

    if (code === 0) {
      return await this.getVideoPath();
    }
    if (this._cleanupPromise) {
      await this._cleanupPromise;
    }
    throw new Error(`Screen recording exited with error code ${code}, signal ${signal}`);
  }
}

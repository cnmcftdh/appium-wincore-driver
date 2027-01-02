/* eslint-disable @typescript-eslint/no-non-null-assertion */
import type {ChildProcess} from 'node:child_process';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import type {Interface} from 'node:readline';
import {createInterface} from 'node:readline';

import {errors, W3C_ELEMENT_KEY} from 'appium/driver.js';
import {node} from 'appium/support.js';

import {MODULE_NAME} from '../constants.js';

function bridgeExePath(): string {
  const root = node.getModuleRootSync(MODULE_NAME, import.meta.filename);
  if (!root) {
    throw new Error('Cannot resolve module root');
  }
  return path.join(root, 'iebridge', 'IEBridge.exe');
}

type Pending = {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
};

export class IESession {
  private proc?: ChildProcess;
  private rl?: Interface;
  private pending: Map<number, Pending> = new Map();
  private seq = 0;
  private exited = false;

  constructor(
    private readonly hwnd: number,
    private readonly onExit?: (reason: string) => void,
  ) {}

  /**
   * Starts the bridge process.
   * @returns Resolves once the process runs.
   */
  async start(): Promise<void> {
    const exe = bridgeExePath();
    this.exited = false;
    let proc: ChildProcess;
    try {
      proc = spawn(exe, [], {
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      this.proc = proc;
      await once(proc, 'spawn');
    } catch (e) {
      if (this.proc === proc!) {
        this.proc = undefined;
      }
      throw new errors.UnknownError(`Cannot start IEBridge from '${exe}': ${(e as Error).message}`);
    }

    if (this.exited || this.proc !== proc) {
      proc.kill();
      return;
    }

    this.rl = createInterface({input: proc.stdout!});
    this.rl.on('line', (line) => {
      let resp: Record<string, unknown>;
      try {
        resp = JSON.parse(line);
      } catch {
        return;
      }

      const s = resp.seq as number;
      const cb = this.pending.get(s);
      if (!cb) {
        return;
      }
      this.pending.delete(s);

      if (resp.ok) {
        cb.resolve(resp);
      } else {
        const err = resp.error ?? 'IE_ERROR';
        cb.reject(new Error(typeof err === 'string' ? err : JSON.stringify(err)));
      }
    });

    const handleExit = (reason: string) => {
      if (!this.cleanup(reason)) {
        return;
      }
      this.onExit?.(reason);
    };
    proc.on('exit', () => handleExit('IEBridge process exited'));
    // An 'error' event without a listener would end the whole Appium process
    proc.on('error', (e) => handleExit(`IEBridge process failed: ${e.message}`));
    proc.stdin!.on('error', () => {
      /* reported by the callback of write() */
    });
  }

  private cleanup(reason: string): ChildProcess | undefined {
    if (this.exited) {
      return undefined;
    }
    this.exited = true;
    this.rl?.close();
    this.rl = undefined;
    for (const cb of this.pending.values()) {
      cb.reject(new Error(reason));
    }
    this.pending.clear();
    const proc = this.proc;
    this.proc = undefined;
    return proc;
  }

  private send(cmd: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (
      !this.proc ||
      !this.proc.stdin ||
      this.exited ||
      this.proc.killed ||
      this.proc.exitCode !== null ||
      this.proc.stdin.destroyed
    ) {
      return Promise.reject(new Error(`IEBridge process is not running (cannot send ${cmd})`));
    }
    return new Promise((resolve, reject) => {
      const seq = ++this.seq;
      this.pending.set(seq, {resolve, reject});
      try {
        this.proc!.stdin!.write(JSON.stringify({seq, cmd, hwnd: this.hwnd, ...extra}) + '\n', (e) => {
          if (e && this.pending.delete(seq)) {
            reject(new Error(`Cannot send ${cmd} to IEBridge: ${e.message}`));
          }
        });
      } catch (e) {
        if (this.pending.delete(seq)) {
          reject(new Error(`Cannot send ${cmd} to IEBridge: ${(e as Error).message}`));
        }
      }
    });
  }

  async findElement(strategy: string, value: string): Promise<{[key: string]: string}> {
    const {cmd, value: v} = strategyToCmd(strategy, false, value);
    const r = await this.send(cmd, {value: v});
    return {[W3C_ELEMENT_KEY]: r.elementId as string};
  }

  async findElements(strategy: string, value: string): Promise<Array<{[key: string]: string}>> {
    const {cmd, value: v} = strategyToCmd(strategy, true, value);
    const r = await this.send(cmd, {value: v});
    return (r.elementIds as string[]).map((id) => ({
      [W3C_ELEMENT_KEY]: id,
    }));
  }

  async click(elementId: string): Promise<void> {
    await this.send('click', {elementId});
  }

  async setValue(elementId: string, value: string): Promise<void> {
    await this.send('setValue', {elementId, value});
  }

  async clear(elementId: string): Promise<void> {
    await this.send('clear', {elementId});
  }

  async getText(elementId: string): Promise<string> {
    const r = await this.send('getText', {elementId});
    return r.text as string;
  }

  async getAttribute(elementId: string, name: string): Promise<string | null> {
    const r = await this.send('getAttribute', {elementId, name});
    return (r.value as string | null) ?? null;
  }

  async isDisplayed(elementId: string): Promise<boolean> {
    const r = await this.send('isDisplayed', {elementId});
    return r.value as boolean;
  }

  async isEnabled(elementId: string): Promise<boolean> {
    const r = await this.send('isEnabled', {elementId});
    return r.value as boolean;
  }

  async isSelected(elementId: string): Promise<boolean> {
    const r = await this.send('isSelected', {elementId});
    return r.value as boolean;
  }

  async getTitle(): Promise<string> {
    return (await this.send('getTitle')).title as string;
  }

  async getUrl(): Promise<string> {
    return (await this.send('getUrl')).url as string;
  }

  async getSource(): Promise<string> {
    return (await this.send('getSource')).source as string;
  }

  async navigate(url: string): Promise<void> {
    await this.send('navigate', {value: url});
  }

  async execute(script: string, args: unknown[] = []): Promise<unknown> {
    const r = await this.send('executeScript', {
      script,
      args: JSON.stringify(args),
    });
    return r.result ?? null;
  }

  async switchToFrame(id: number | string): Promise<void> {
    await this.send('switchToFrame', {value: String(id)});
  }

  async switchToFrameByElement(elementId: string): Promise<void> {
    await this.send('switchToFrame', {elementId, value: ''});
  }

  async switchToDefaultContent(): Promise<void> {
    await this.send('switchToDefaultContent');
  }

  clearElements(): void {
    // eslint-disable-next-line promise/prefer-await-to-then
    this.send('clearElements').catch(() => {
      /* best-effort */
    });
  }

  dispose(): void {
    this.cleanup('IEBridge session disposed')?.kill();
  }
}

type CmdSpec = {cmd: string; value: string};

function escapeCssAttributeValue(value: string): string {
  return value.replace(/[\\"\n\r\f\0]/g, (ch) => {
    if (ch === '\\' || ch === '"') {
      return `\\${ch}`;
    }
    if (ch === '\0') {
      return '\\fffd ';
    }
    return `\\${ch.charCodeAt(0).toString(16)} `;
  });
}

function strategyToCmd(strategy: string, multi: boolean, value: string): CmdSpec {
  switch (strategy) {
    case 'id':
      // HTML ids are unique — multi is technically invalid, but we handle it
      // via a quoted CSS attribute selector so special characters remain valid.
      if (multi) {
        return {cmd: 'findElementsCssAll', value: `[id="${escapeCssAttributeValue(value)}"]`};
      }
      return {cmd: 'findElementById', value};
    case 'css selector':
      return {cmd: multi ? 'findElementsCssAll' : 'findElementsByCss', value};
    case 'xpath':
      return {cmd: multi ? 'findElementsByXpath' : 'findElementByXpath', value};
    case 'accessibility id':
    default:
      throw new errors.InvalidArgumentError(`IE bridge does not support strategy: ${strategy}`);
  }
}

const sessions = new Map<string, IESession>();

export function registerIESession(sessionId: string, s: IESession): void {
  const existing = sessions.get(sessionId);
  if (existing && existing !== s) {
    existing.dispose();
  }
  sessions.set(sessionId, s);
}

export function getIESession(sessionId: string): IESession {
  const s = sessions.get(sessionId);
  if (!s) {
    throw new Error(`No IE session: ${sessionId}`);
  }
  return s;
}

export function deleteIESession(sessionId: string): void {
  sessions.get(sessionId)?.dispose();
  sessions.delete(sessionId);
}

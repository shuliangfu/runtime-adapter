/**
 * 终端/标准输出 API 适配模块
 * 提供统一的终端操作接口，兼容 Deno / Bun / Node.js
 */

import { IS_BUN, IS_NODE } from "./detect.ts";
import { $tr } from "./i18n.ts";
import { platform } from "./process-info.ts";
import { getDeno, getProcess } from "./utils.ts";
// 静态导入 Node.js 模块（仅在 Bun 环境下使用）
import * as nodeFs from "node:fs";

/**
 * 检查标准输出是否为终端（TTY）
 * @returns 是否为终端
 */
export function isTerminal(): boolean {
  const deno = getDeno();
  if (deno) {
    return deno.stdout.isTerminal();
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    return process?.stdout?.isTTY ?? false;
  }

  return false;
}

/**
 * 检查标准错误输出是否为终端（TTY）
 * @returns 是否为终端
 */
export function isStderrTerminal(): boolean {
  const deno = getDeno();
  if (deno) {
    return deno.stderr.isTerminal();
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    return process?.stderr?.isTTY ?? false;
  }

  return false;
}

/**
 * 获取标准输出流
 * @returns 标准输出流
 */
export function getStdout(): WritableStream<Uint8Array> {
  const deno = getDeno();
  if (deno) {
    return deno.stdout.writable;
  }

  if (IS_BUN || IS_NODE) {
    // Bun/Node：WritableStream.write 须返回 void | PromiseLike<void>
    return new WritableStream({
      write(chunk) {
        return new Promise<void>((resolve, reject) => {
          const process = getProcess();
          const stdout = process?.stdout;
          if (!stdout) {
            reject(new Error($tr("error.stdoutUnavailable")));
            return;
          }
          stdout.write(chunk, (error: Error | null | undefined) => {
            if (error) reject(error);
            else resolve();
          });
        });
      },
    });
  }

  throw new Error($tr("error.unsupportedRuntime"));
}

/**
 * 获取标准错误输出流
 * @returns 标准错误输出流
 */
export function getStderr(): WritableStream<Uint8Array> {
  const deno = getDeno();
  if (deno) {
    return deno.stderr.writable;
  }

  if (IS_BUN || IS_NODE) {
    return new WritableStream({
      write(chunk) {
        return new Promise<void>((resolve, reject) => {
          const process = getProcess();
          const stderr = process?.stderr;
          if (!stderr) {
            reject(new Error($tr("error.stderrUnavailable")));
            return;
          }
          stderr.write(chunk, (error: Error | null | undefined) => {
            if (error) reject(error);
            else resolve();
          });
        });
      },
    });
  }

  throw new Error($tr("error.unsupportedRuntime"));
}

/**
 * 同步写入标准输出
 * @param data 要写入的数据
 */
export function writeStdoutSync(data: Uint8Array): void {
  const deno = getDeno();
  if (deno) {
    deno.stdout.writeSync(data);
    return;
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    const stdout = process?.stdout;
    if (stdout) {
      // 使用文件描述符 1（标准输出）或 stdout.fd
      const fd = stdout.fd !== undefined ? stdout.fd : 1;
      nodeFs.writeSync(fd, data, 0, data.length);
      return;
    }
    return;
  }

  throw new Error($tr("error.unsupportedRuntime"));
}

/**
 * 读取标准输入
 * @param buffer 缓冲区
 * @returns 读取的字节数或 null（如果到达末尾）
 */
export async function readStdin(
  buffer: Uint8Array,
): Promise<number | null> {
  const deno = getDeno();
  if (deno) {
    // Deno.stdin.readable 是一个 ReadableStream，使用 reader 读取
    const reader = deno.stdin.readable.getReader();
    try {
      const result = await reader.read();
      if (result.done) {
        return null;
      }
      const len = Math.min(result.value.length, buffer.length);
      buffer.set(result.value.subarray(0, len));
      return len;
    } finally {
      reader.releaseLock();
    }
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    const stdin = process?.stdin;
    if (!stdin) {
      return null;
    }
    // Bun 使用 Node.js 兼容的流
    // 【Why】P3：用命名函数 + removeListener，任一回调触发后立即移除另两个，
    // 避免 once 监听器在长生命周期 stdin 流上累积残留（每调用一次 readStdin 漏 1-2 个）。
    return new Promise((resolve) => {
      const dataHandler = (chunk: Uint8Array) => {
        stdin.removeListener("end", endHandler);
        stdin.removeListener("error", errorHandler);
        // chunk 可能是 Buffer 或 Uint8Array
        const data = chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk);
        const len = Math.min(data.length, buffer.length);
        buffer.set(data.subarray(0, len));
        resolve(len);
      };
      const endHandler = () => {
        stdin.removeListener("data", dataHandler);
        stdin.removeListener("error", errorHandler);
        resolve(null);
      };
      const errorHandler = () => {
        stdin.removeListener("data", dataHandler);
        stdin.removeListener("end", endHandler);
        resolve(null);
      };
      stdin.once("data", dataHandler);
      stdin.once("end", endHandler);
      stdin.once("error", errorHandler);
    });
  }

  return null;
}

/**
 * Deno 在 Windows 上没有 cbreak（那是 Unix termios 的 ISIG）。
 * 传入 `{ cbreak: true }` 会抛出 "The operation is not supported"。
 * Windows 控制台的原始模式就是 `setRaw(mode)`，并打开虚拟终端输入，方向键以 ANSI 序列送达。
 */
export function denoRawArgs(
  os: string,
  mode: boolean,
  options?: { cbreak?: boolean },
): [boolean, { cbreak?: boolean }?] {
  if (os === "windows" || options == null) return [mode];
  return [mode, options];
}

/**
 * 设置标准输入为原始模式。
 * Deno、Bun、Node 都走各自的原生 TTY API。
 * 没有控制台句柄（管道、mintty）时返回 false。
 * @param mode 是否启用原始模式
 * @param options Unix 上的 cbreak；Windows 会忽略该字段
 * @returns 是否成功设置
 */
export function setStdinRaw(
  mode: boolean,
  options?: { cbreak?: boolean },
): boolean {
  const deno = getDeno();
  if (deno) {
    const stdin = deno.stdin as unknown as {
      setRaw?: (mode: boolean, options?: { cbreak?: boolean }) => void;
    };
    if (typeof stdin.setRaw !== "function") return false;
    try {
      const args = denoRawArgs(platform(), mode, options);
      if (args.length === 2 && args[1] != null) stdin.setRaw(args[0], args[1]);
      else stdin.setRaw(args[0]);
      return true;
    } catch {
      return false;
    }
  }

  // Node 与 Bun 都提供 stdin.setRawMode（libuv）。Bun 不能再直接返回 false，
  // 否则三个运行时里只有 Bun 的菜单永远退回数字选择。
  if (IS_NODE || IS_BUN) {
    const process = getProcess();
    const stdin = process?.stdin as
      | { isTTY?: boolean; setRawMode?: (mode: boolean) => void }
      | undefined;
    if (stdin?.isTTY && typeof stdin.setRawMode === "function") {
      try {
        stdin.setRawMode(mode);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  return false;
}

/**
 * 同步写入标准错误输出
 * @param data 要写入的数据
 */
export function writeStderrSync(data: Uint8Array): void {
  const deno = getDeno();
  if (deno) {
    deno.stderr.writeSync(data);
    return;
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    const stderr = process?.stderr;
    if (stderr) {
      // 使用文件描述符 2（标准错误输出）或 stderr.fd
      const fd = stderr.fd !== undefined ? stderr.fd : 2;
      nodeFs.writeSync(fd, data, 0, data.length);
      return;
    }
    return;
  }

  throw new Error($tr("error.unsupportedRuntime"));
}

/**
 * 检查标准输入是否为终端
 * @returns 是否为终端
 */
export function isStdinTerminal(): boolean {
  const deno = getDeno();
  if (deno) {
    return deno.stdin.isTerminal();
  }

  if (IS_BUN || IS_NODE) {
    const process = getProcess();
    return process?.stdin?.isTTY ?? false;
  }

  return false;
}

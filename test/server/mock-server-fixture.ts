/**
 * Standalone mock JSON-lines server spawned by `process-errors.test.ts`.
 * Modes: `exit-on-dispose`, `fail-ping`, `fail-ping-hang-dispose`, `ignore-commands`.
 */
const mode = process.argv[2];

function reply(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

let input = '';
process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
  input += chunk;
  const lines = input.split('\n');
  input = lines.pop() ?? '';
  for (const line of lines) {
    if (!line) {
      continue;
    }
    const {id, method} = JSON.parse(line) as {id: number; method: string};
    switch (mode) {
      case 'exit-on-dispose':
        if (method === 'dispose') {
          process.exit(0);
        }
        reply({id, ok: true, result: 'pong', duration_ms: 0});
        break;
      case 'fail-ping':
        if (method === 'debug:ping') {
          reply({
            id,
            error: {code: 'InternalError', message: 'ping failed'},
            duration_ms: 0,
          });
        } else {
          reply({id, ok: true, result: 'ok', duration_ms: 0});
          if (method === 'dispose') {
            process.exit(0);
          }
        }
        break;
      case 'fail-ping-hang-dispose':
        if (method === 'debug:ping') {
          reply({
            id,
            error: {code: 'InternalError', message: 'ping failed'},
            duration_ms: 0,
          });
        }
        // Intentionally ignore 'dispose' and stay alive
        break;
      case 'ignore-commands':
        if (method === 'debug:ping') {
          reply({id, ok: true, result: 'pong', duration_ms: 0});
        }
        // Intentionally ignore other commands and 'dispose'
        break;
      default:
        throw new Error(`Unknown mock server mode: ${String(mode)}`);
    }
  }
});

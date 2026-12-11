const send = new URL('../../src/send.ts', import.meta.url).href;

/** Record submission pacing delays and emit persisted log events alongside fixture events. */
export function sendPacingFixture(): string {
  const source = `
    export async function setTimeout(delay) {
      console.log(JSON.stringify({ event: 'fixture-send-delay', delay, time: Date.now() }));
    }
  `;
  return `
    import sendFs from 'node:fs';
    import { registerHooks, syncBuiltinESMExports as syncSendFs } from 'node:module';
    const append = sendFs.appendFileSync;
    sendFs.appendFileSync = (file, data, ...args) => {
      append(file, data, ...args);
      if (String(file).endsWith('.jsonl')) process.stdout.write(data);
    };
    syncSendFs();
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'node:timers/promises' && context.parentURL === ${JSON.stringify(send)}) {
          return { url: 'fixture:send-pacing', shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === 'fixture:send-pacing') {
          return { format: 'module', source: ${JSON.stringify(source)}, shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
  `;
}

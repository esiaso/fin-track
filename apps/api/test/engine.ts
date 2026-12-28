import { ChildProcess, spawn, spawnSync } from 'child_process';
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';
import { join } from 'path';

export const ENGINE_TOKEN = 'integration-test-engine-token';
const DIR = join(__dirname, '../../intelligence');
const PYTHON = process.env.INTELLIGENCE_PYTHON ?? 'python3';

/** Whether the real Python engine can run here. CI must have it; a developer without Python skips those tests. */
export const enginePresent = () => {
  const ok = spawnSync(PYTHON, ['-c', 'import fastapi, uvicorn, anthropic'], { cwd: DIR }).status === 0;
  if (!ok && process.env.CI) throw new Error(`The intelligence engine cannot start with ${PYTHON}: install apps/intelligence/requirements.txt`);
  return ok;
};

const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); }); });

/** Starts the real engine and points FinTrack at it. */
export async function startEngine(): Promise<ChildProcess> {
  const port = await freePort();
  const p = spawn(PYTHON, ['-m', 'uvicorn', 'fintrack_intelligence.main:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'], { cwd: DIR, stdio: 'inherit', env: { ...process.env, INTELLIGENCE_SERVICE_TOKEN: ENGINE_TOKEN, INTELLIGENCE_LLM_ENABLED: 'false' } });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 400 && p.exitCode === null; i++) {
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) {
      process.env.INTELLIGENCE_URL = url;
      process.env.INTELLIGENCE_SERVICE_TOKEN = ENGINE_TOKEN;
      return p;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error('The intelligence engine did not start');
}

export type Reply = (path: string, body: any) => { status?: number; json: unknown }; // eslint-disable-line @typescript-eslint/no-explicit-any
/** A stand-in engine, to show what FinTrack does with wrong answers. */
export async function fakeEngine(reply: Reply): Promise<Server> {
  const read = async (req: IncomingMessage) => { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); return JSON.parse(Buffer.concat(chunks).toString() || '{}'); };
  const server = createServer(async (req, res) => {
    const r = reply(req.url!, await read(req));
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(r.json));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.INTELLIGENCE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.INTELLIGENCE_SERVICE_TOKEN = ENGINE_TOKEN;
  return server;
}

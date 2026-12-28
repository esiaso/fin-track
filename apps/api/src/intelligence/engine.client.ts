import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { EngineAnomalies, EngineBudget, EngineCashFlow, EngineExplanation } from '@fintrack/shared';
import { DomainError } from '../common/errors';

const unavailable = (msg: string) => new DomainError('INTELLIGENCE_UNAVAILABLE', msg, 503);

/** Calls the Python engine (apps/intelligence). It is private to FinTrack and never reaches the database itself. */
@Injectable()
export class EngineClient {
  get configured(): boolean {
    return !!process.env.INTELLIGENCE_URL && !!process.env.INTELLIGENCE_SERVICE_TOKEN;
  }

  anomalies(body: string) { return this.post('/v1/anomalies', body, EngineAnomalies, 180_000); }
  budget(body: string) { return this.post('/v1/budget', body, EngineBudget, 60_000); }
  cashFlow(body: string) { return this.post('/v1/cash-flow', body, EngineCashFlow, 60_000); }
  explain(body: string) { return this.post('/v1/explanations', body, EngineExplanation, 100_000); }

  private async post<S extends z.ZodTypeAny>(path: string, body: string, schema: S, timeoutMs: number): Promise<z.infer<S>> {
    if (!this.configured) throw unavailable('The intelligence engine is not set up (INTELLIGENCE_URL and INTELLIGENCE_SERVICE_TOKEN)');
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${process.env.INTELLIGENCE_URL!.replace(/\/$/, '')}${path}`, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.INTELLIGENCE_SERVICE_TOKEN}` },
      });
      text = await res.text();
    } catch {
      throw unavailable('The intelligence engine did not answer');
    }
    if (!res.ok) throw unavailable(`The intelligence engine answered ${res.status}: ${text.slice(0, 300)}`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw unavailable('The intelligence engine sent an unreadable answer');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw unavailable(`The intelligence engine sent an unexpected answer (${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message})`);
    return parsed.data;
  }
}

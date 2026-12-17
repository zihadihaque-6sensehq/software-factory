import 'reflect-metadata';
import { Controller, Get, Module, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Request, Response } from 'express';
import { formatDoctor, runDoctor } from '@factory/core';
import { dispatch, type ApiDeps } from './dispatch.js';

let active: ApiDeps | undefined;

function current(): ApiDeps {
  if (!active) throw new Error('api dependencies are not configured');
  return active;
}

async function send(
  res: Response,
  method: string,
  url: string,
  req: RawBodyRequest<Request>,
): Promise<void> {
  const body = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    headers[key] = Array.isArray(value) ? value[0] : value;
  }
  const result = await dispatch(current(), {
    method,
    url,
    headers,
    body,
    remote: req.ip ?? 'nest',
  });
  res.status(result.status).type(result.contentType).send(result.body);
}

@Controller()
class FactoryController {
  @Get('healthz')
  async health(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    await send(res, 'GET', '/healthz', req);
  }

  @Get('metrics')
  async metrics(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    await send(res, 'GET', '/metrics', req);
  }

  @Get('runs')
  async runs(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    await send(res, 'GET', req.originalUrl, req);
  }

  @Post('webhooks/jira')
  async jira(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    await send(res, 'POST', '/webhooks/jira', req);
  }

  @Post('webhooks/github')
  async github(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    await send(res, 'POST', '/webhooks/github', req);
  }
}

@Module({ controllers: [FactoryController] })
class AppModule {}

export async function bootNest(
  deps: ApiDeps,
  probes: Record<string, () => Promise<void>>,
  port: number,
): Promise<{ url: string; close: () => Promise<void> } | { failed: string }> {
  const report = await runDoctor(probes);
  if (!report.ok) return { failed: formatDoctor(report) };
  active = deps;
  const app = await NestFactory.create(AppModule, { rawBody: true, logger: false });
  const host = process.env.HOST?.trim() || '127.0.0.1';
  await app.listen(port, host);
  const url = await app.getUrl();
  return { url, close: () => app.close() };
}

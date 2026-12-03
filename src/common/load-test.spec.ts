import { Controller, Get, type ExecutionContext } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Throttle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Server } from 'node:http';
import request from 'supertest';
import { isLoadTestRequest } from './load-test';

@Controller('orders')
class LimitedController {
  @Get()
  list() {
    return [];
  }

  @Get('shop/queue')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  queue() {
    return [];
  }
}

describe('load test rate-limit access', () => {
  const KEY = 'k'.repeat(40);
  const NOW = Date.parse('2026-12-04T10:00:00Z');
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LOAD_TEST_KEY = KEY;
    process.env.LOAD_TEST_UNTIL = '2026-12-04T11:00:00Z';
  });
  afterEach(() => {
    process.env = { ...saved };
  });
  const allowed = ({
    method = 'GET',
    path = '/orders/shop/queue',
    key = KEY,
    type = 'http',
    now = NOW,
  } = {}) =>
    isLoadTestRequest(
      {
        getType: () => type,
        switchToHttp: () => ({
          getRequest: () => ({
            method,
            path,
            headers: { 'x-load-test-key': key },
          }),
        }),
      } as unknown as ExecutionContext,
      now,
    );

  it('allows only the two tested read endpoints with the right key', () => {
    expect(allowed()).toBe(true);
    expect(allowed({ path: '/orders' })).toBe(true);
    expect(allowed({ key: 'x'.repeat(40) })).toBe(false);
    expect(allowed({ key: '' })).toBe(false);
    expect(allowed({ method: 'POST', path: '/orders' })).toBe(false);
    expect(allowed({ method: 'POST', path: '/auth/login' })).toBe(false);
    expect(allowed({ path: '/admin/login' })).toBe(false);
    expect(allowed({ type: 'ws' })).toBe(false);
  });

  it('skips the real limit for the key holder and nobody else', async () => {
    process.env.LOAD_TEST_UNTIL = new Date(Date.now() + 60_000).toISOString();
    const module = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: 60_000, limit: 2 }],
          skipIf: (context) => isLoadTestRequest(context),
        }),
      ],
      controllers: [LimitedController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    const server = app.getHttpServer() as Server;
    const statuses = async (path: string, key?: string) => {
      const seen: number[] = [];
      for (let index = 0; index < 4; index += 1) {
        const call = request(server).get(path);
        if (key) call.set('X-Load-Test-Key', key);
        seen.push((await call).status);
      }
      return seen;
    };
    for (const path of ['/orders?page=1', '/orders/shop/queue?section=new']) {
      expect(await statuses(path, KEY)).toEqual([200, 200, 200, 200]);
      expect(await statuses(path)).toEqual([200, 200, 429, 429]);
    }
    await app.close();
  });

  it('is off without settings, with a short key, and outside its window', () => {
    expect(allowed({ now: Date.parse('2026-12-04T11:00:00Z') })).toBe(false);
    // An end time far in the future would leave it on, so it is ignored.
    expect(allowed({ now: Date.parse('2026-12-04T08:59:59Z') })).toBe(false);
    process.env.LOAD_TEST_UNTIL = 'soon';
    expect(allowed()).toBe(false);
    delete process.env.LOAD_TEST_UNTIL;
    expect(allowed()).toBe(false);
    process.env.LOAD_TEST_UNTIL = '2026-12-04T11:00:00Z';
    process.env.LOAD_TEST_KEY = 'short';
    expect(allowed({ key: 'short' })).toBe(false);
    delete process.env.LOAD_TEST_KEY;
    expect(allowed({ key: undefined })).toBe(false);
  });
});

/**
 * The preflight a browser sends before a call that carries `X-Tournament-Id`.
 *
 * Every CFS call from a browser is already preflighted (it carries `Authorization`), so the routing header costs no
 * extra round trip, but the preflight must ALLOW it or the browser never sends the call. The app here mounts exactly
 * the options `main.ts` installs.
 */
import { Controller, INestApplication, Post } from '@nestjs/common';
import { buildCorsOptions, TOURNAMENT_ID_HEADER } from './cors';
import { Test } from '@nestjs/testing';
import request from 'supertest';

@Controller('factory')
class ProbeController {
  @Post()
  probe() {
    return { ok: true };
  }
}

async function appWith(rawOrigins: string | undefined): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.enableCors(buildCorsOptions(rawOrigins));
  await app.init();
  return app;
}

const allowedHeadersOf = (res: request.Response) =>
  String(res.headers['access-control-allow-headers'] ?? '')
    .toLowerCase()
    .split(',')
    .map((header) => header.trim());

describe('CORS: the X-Tournament-Id header', () => {
  let app: INestApplication;

  afterEach(async () => {
    await app?.close();
  });

  it('lists the header among the allowed request headers', () => {
    expect(buildCorsOptions(undefined).allowedHeaders).toContain(TOURNAMENT_ID_HEADER);
  });

  it('allows a preflight naming x-tournament-id with authorization (default origins)', async () => {
    app = await appWith(undefined);
    const res = await request(app.getHttpServer())
      .options('/factory')
      .set('Origin', 'https://tmx.example.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type,x-tournament-id');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(allowedHeadersOf(res)).toEqual(expect.arrayContaining(['authorization', 'x-tournament-id']));
  });

  it('allows it for an allowlisted origin and still refuses other origins', async () => {
    app = await appWith('https://tmx.example.test');
    const allowed = await request(app.getHttpServer())
      .options('/factory')
      .set('Origin', 'https://tmx.example.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'x-tournament-id');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://tmx.example.test');
    expect(allowedHeadersOf(allowed)).toContain('x-tournament-id');

    const other = await request(app.getHttpServer())
      .options('/factory')
      .set('Origin', 'https://elsewhere.example.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'x-tournament-id');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('a POST carrying the header reaches the route', async () => {
    app = await appWith(undefined);
    const res = await request(app.getHttpServer())
      .post('/factory')
      .set('Origin', 'https://tmx.example.test')
      .set(TOURNAMENT_ID_HEADER, 'tournament-1')
      .send({});
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
  });
});

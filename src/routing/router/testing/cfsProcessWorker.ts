import { superAdminToken } from 'src/tests/helpers/sessionToken';
import { applyServerKeepAlive } from 'src/common/httpKeepAlive';
import { applyBodyParsers } from 'src/common/bodyParsers';
import { AppModule } from 'src/modules/app/app.module';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';

/**
 * Test support: one CFS process, driven over IPC by a routing spec (entry: cfsProcess.mjs). The whole AppModule is
 * booted as main.ts boots it, with the same body parsers and keep-alive, and listens on an ephemeral loopback port it
 * reports to the spec. Its settings (database, Redis, CFS_OWNER_EPOCH_GRANTS, LOAD_PROFILE_ENABLED) come from the
 * environment the spec forks it with.
 *
 * Commands: `token` signs a super-admin session with this app's own signer; `stop` closes the app and exits.
 */

type CfsCommand = 'token' | 'stop';

async function main() {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  applyBodyParsers(app);
  applyServerKeepAlive(app.getHttpServer());
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;

  process.on('message', async ({ id, command }: { id: number; command: CfsCommand }) => {
    try {
      if (command === 'stop') {
        await app.close();
        process.send?.({ id, result: 'stopped' }, () => process.exit(0));
        return;
      }
      if (command === 'token') return void process.send?.({ id, result: await superAdminToken(app) });
      throw new Error(`unknown command ${command}`);
    } catch (error: any) {
      process.send?.({ id, error: error?.stack ?? String(error) });
    }
  });
  process.send?.({ ready: process.pid, port });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

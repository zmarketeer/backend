import { createApp } from '../../dist/bootstrap.js';
import { enableGracefulShutdown } from '../../dist/shutdown.js';

const app = await createApp({});
enableGracefulShutdown(app, () => {});
await app.listen(0, '127.0.0.1');
const address = app.getHttpServer().address();
console.log('LISTENING ' + address.port);

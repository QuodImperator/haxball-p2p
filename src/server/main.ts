// npm start: builds the client and starts the server (port from PORT, default 8080).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lanOrigins, startServer } from './server.js';

const publicDir = fileURLToPath(new URL('../../public', import.meta.url));
if (!existsSync(`${publicDir}/app.js`)) {
  console.warn('Warning: public/app.js is missing. Start with "npm start" or run "npm run build" first.');
}

const port = Number(process.env.PORT ?? 8080);
const server = await startServer({ port, host: process.env.HOST ?? '0.0.0.0', publicDir });

console.log('\nHaxBall P2P is running.\n');
console.log(`  This computer:   http://localhost:${server.port}`);
for (const origin of lanOrigins(server.port)) console.log(`  Local network:   ${origin}`);
console.log('\nOpen it in a browser, create a room and send the invite link.\n');

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';

const config = loadConfig();
const db = openDb(config.dbFile);
const app = createApp({ config, db });

app.server.listen(config.port, config.host, () => {
  console.log(`${config.shop.name} billing running on http://${config.host}:${config.port}`);
  console.log(`Steadfast: ${app.courier.configured ? 'connected' : 'NOT configured (add keys to .env)'}`);
  app.startPolling();
});

const shutdown = () => {
  app.stop();
  app.server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

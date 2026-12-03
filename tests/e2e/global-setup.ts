import { startServer } from './server.js';

export default async function setup() {
  const { baseURL, stop } = await startServer();
  // Playwright reads this default baseURL in each browser worker.
  process.env.PLAYWRIGHT_TEST_BASE_URL = baseURL;
  return stop;
}

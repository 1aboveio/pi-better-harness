import assert from 'node:assert/strict';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const [message] = await once(process, 'message');
assert.equal(message, 'assigned');
process.disconnect();
const [driver, ...args] = process.argv.slice(2);
process.argv = [process.execPath, driver, ...args];
await import(pathToFileURL(driver).href);

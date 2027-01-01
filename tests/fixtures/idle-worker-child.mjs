import { acquireAttemptLock } from '../../src/textgenhub/webui/chatgpt/lib/attempt-lock.js';

const [sessions, port] = process.argv.slice(2);
// The production release path launches the detached worker.
const lock = acquireAttemptLock(sessions + '.' + port + '.lock');
if (!lock.releaseIfSafe()) process.exitCode = 1;

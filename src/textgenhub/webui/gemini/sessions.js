import path from 'node:path';
import { resolveSession } from '../chatgpt/lib/session-lifecycle.js';

export function sessionsPath() {
  if (process.env.TEXTGENHUB_SESSIONS_FILE) return path.resolve(process.env.TEXTGENHUB_SESSIONS_FILE);
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Local'), 'textgenhub', 'sessions.json')
    : path.join(process.env.HOME || '/tmp', '.local', 'share', 'textgenhub', 'sessions.json');
}
export function selectSession(data, index, sessionId = null) {
  const sessions = data.sessions || [];
  const target = index ?? data.metadata?.last_active_session_index ?? data.default_session ?? sessions[0]?.index;
  return resolveSession(data, target, sessionId);
}

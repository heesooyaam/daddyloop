import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

const maxOriginBytes = 8 * 1024 * 1024;

// On resume Codex can send a retained measurement using the new turn's ID.
// Only an intact local rollout with no previous measurement proves zero origin.
export async function hasUnmeasuredOrigin(path: unknown, threadId: string, turnId: string) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const name = basename(path);
  if (!name.startsWith('rollout-') || !name.endsWith(`-${threadId}.jsonl`)) return false;

  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || !before.size || before.size > maxOriginBytes) return false;
      const buffer = Buffer.alloc(before.size);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const after = await file.stat();
      if (
        bytesRead !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        return false;

      const lines = buffer.toString('utf8').split('\n');
      if (lines.pop() !== '') return false;
      const first = JSON.parse(lines.shift() ?? '');
      if (first.type !== 'session_meta' || first.payload.id !== threadId) return false;
      let foundTurn = false;
      for (const line of lines) {
        const { type, payload } = JSON.parse(line);
        switch (type) {
          case 'event_msg':
            if (payload.type === 'token_count' || payload.type === 'thread_rolled_back')
              return false;
            if (payload.type === 'task_started') {
              if (foundTurn || payload.turn_id !== turnId) return false;
              foundTurn = true;
            }
            break;
          case 'turn_context':
            if (payload.turn_id !== turnId) return false;
            break;
          case 'response_item':
          case 'world_state':
            break;
          default:
            // Includes token_usage_record and compacted. An unrecognized row
            // also leaves the starting counter unconfirmed.
            return false;
        }
      }
      return foundTurn;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

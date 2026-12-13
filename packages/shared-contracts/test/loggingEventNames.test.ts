import { describe, expect, it } from 'vitest';
import { LOCAL_LOG_EVENT_NAMES } from '../src/logging/eventNames';
import { createPinoLogSanitizer, sanitizeLogMessage } from '../src/logging/sanitize';

describe('local production log event registry', () => {
  it('keeps every reviewed static event exact across repeated Pino sanitization', () => {
    const sanitizer = createPinoLogSanitizer({ eventNames: LOCAL_LOG_EVENT_NAMES });
    for (const event of LOCAL_LOG_EVENT_NAMES) {
      expect(sanitizeLogMessage(event, { eventNames: LOCAL_LOG_EVENT_NAMES })).toBe(event);
      const record = JSON.parse(
        sanitizer.hooks.streamWrite(JSON.stringify({ level: 30, msg: event })),
      ) as { msg: string };
      expect(record.msg).toBe(event);
    }
  });

  it('rejects unknown prose and interpolated variants of registered events', () => {
    const options = { eventNames: LOCAL_LOG_EVENT_NAMES };
    for (const message of [
      'UNREGISTERED_PRIVATE_NOVEL',
      'tool:execute private-prompt',
      'desktop main starting C:/Users/private/project',
    ]) {
      expect(sanitizeLogMessage(message, options)).toBe('[content omitted]');
    }
  });
});

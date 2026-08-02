import { parseEnv } from './env';

const valid = {
  DATABASE_URL: 'postgresql://shortly:pw@localhost:5432/shortly?schema=public',
  REDIS_URL: 'redis://localhost:6379',
} satisfies NodeJS.ProcessEnv;

describe('parseEnv', () => {
  it('applies defaults for optional values', () => {
    const env = parseEnv({ ...valid });

    expect(env.NODE_ENV).toBe('development');
    expect(env.API_PORT).toBe(3000);
  });

  it('coerces API_PORT from its string representation', () => {
    const env = parseEnv({ ...valid, API_PORT: '8080' });

    expect(env.API_PORT).toBe(8080);
  });

  it('rejects a port outside the valid range', () => {
    expect(() => parseEnv({ ...valid, API_PORT: '70000' })).toThrow(/API_PORT/);
  });

  it('reports every problem at once rather than one per restart', () => {
    let message = '';
    try {
      parseEnv({ DATABASE_URL: 'not-a-url' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('REDIS_URL');
  });

  it('returns a frozen object so config cannot drift at runtime', () => {
    const env = parseEnv({ ...valid });

    expect(Object.isFrozen(env)).toBe(true);
  });
});

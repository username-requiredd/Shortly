import { Global, Module } from '@nestjs/common';
import type { Env } from './env';
import { parseEnv } from './env';

export const ENV = 'SHORTLY_ENV';

@Global()
@Module({
  providers: [
    {
      provide: ENV,
      useFactory: (): Env => parseEnv(process.env),
    },
  ],
  exports: [ENV],
})
export class EnvModule {}

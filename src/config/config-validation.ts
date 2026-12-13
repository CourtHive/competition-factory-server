import {
  IsDefined,
  IsString,
  IsNumber,
  validateSync,
  MinLength,
  IsEnum,
  IsOptional,
  IsIn,
  Matches,
} from 'class-validator';
import { plainToClass } from 'class-transformer';
import { Environment } from '../common/constants/app';

class EnvironmentVariables {
  // Optional: `APPConfig` defaults it to 8383. Required here, it made every fresh environment set a value
  // the code already had.
  @IsOptional()
  @IsNumber()
  APP_PORT?: number;

  @IsDefined()
  @IsString()
  @MinLength(1)
  APP_NAME?: string;

  @IsDefined()
  @IsString()
  @MinLength(1)
  JWT_SECRET?: string;

  @IsDefined()
  @IsString()
  @IsEnum(Environment)
  NODE_ENV?: string;

  // 'true', 'false' or empty (unset). Anything else ('1', 'yes', 'True') refuses to boot: read loosely, a typo would
  // leave a multi-process deployment broadcasting to one process's sockets only, with nothing to show for it.
  @IsOptional()
  @IsIn(['true', 'false', ''])
  SOCKET_IO_REDIS_ADAPTER?: string;

  @IsOptional()
  // Empty means unset: the cache REDIS_URL is used.
  @Matches(/^(rediss?:\/\/\S+)?$/, { message: 'SOCKET_IO_REDIS_URL must be a redis:// or rediss:// URL' })
  SOCKET_IO_REDIS_URL?: string;
}

export function validateConfig(configuration: Record<string, unknown>) {
  const finalConfig = plainToClass(EnvironmentVariables, configuration, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(finalConfig, { skipMissingProperties: false });

  let index = 0;
  for (const err of errors) {
    for (const constraint of Object.values(err?.constraints || {})) {
      ++index;
      console.log(index, constraint);
    }
    console.log('\n ***** \n');
  }
  if (errors.length) throw new Error('missing valid ENV');

  return finalConfig;
}

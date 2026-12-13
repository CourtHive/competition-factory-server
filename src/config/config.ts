import { StorageConfig } from './app/storage';
import { APPConfig } from './app/config';
import realtime from './app/realtime';
import redis from './cache/redis';

export const configurations = [APPConfig, StorageConfig, realtime, redis];

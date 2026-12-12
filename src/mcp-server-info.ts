// mcp-server-info.ts
import { readBuildInfo } from './build-info.js';

export const SERVER_NAME = 'knowledge-base-server';
export const SERVER_BUILD_INFO = readBuildInfo();
export const SERVER_VERSION = SERVER_BUILD_INFO.version;
